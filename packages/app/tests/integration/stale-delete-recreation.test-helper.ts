import { randomUUID } from 'node:crypto';
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Document, Extension } from '@hocuspocus/server';
import { DocumentContentSchema, ForwardLinksSuccessSchema } from '@inkeep/openknowledge-core';
import { expect, vi } from 'vitest';
import { identifiedLineageOfLoadedDoc } from '../../../server/src/doc-lineage-guard.ts';
import { resetMetrics } from '../../../server/src/metrics.ts';
import * as parcelSubscription from '../../../server/src/parcel-subscription.ts';
import { readListedDocumentNames } from '../brain-listing.test-helper';
import { runTeardownPhases } from '../stress/_helpers/teardown-fs.ts';
import {
  createPageRequest,
  createTestClient,
  createTestServer,
  deletePageRequest,
  fetchDocumentContent,
  fetchForwardLinks,
  postToHost,
  recheckLocalFiles,
  type TestClient,
  type TestServer,
} from './test-harness.ts';

export const ORIGINAL = '# Original page\n\nOld body.\n';
export const RECREATED = '# Recreated page\n\nNew body with [target](target.md).\n';

export async function startDeletionScenario(
  registerCleanup: (cleanup: () => Promise<void>) => void,
) {
  resetMetrics();
  const documentPath = `deletion-${randomUUID()}.md`;
  const contentDir = realpathSync(mkdtempSync(join(tmpdir(), 'ok-stale-delete-')));
  const filePath = join(contentDir, documentPath);
  const followers = Promise.withResolvers<void>();
  const clients = new Set<TestClient>();
  const admittedDocuments = new WeakMap<TestClient, Document | undefined>();
  const closedClients = new WeakSet<TestClient>();
  let server: TestServer | undefined;
  let rawTail = Promise.resolve();
  let sawDelete = false;

  const subscribe = parcelSubscription.subscribeParcel;
  const subscriptionSpy = vi
    .spyOn(parcelSubscription, 'subscribeParcel')
    .mockImplementation((parcel, dir, onEvents, options, platform) =>
      subscribe(
        parcel,
        dir,
        (error, events) => {
          if (dir !== contentDir) return onEvents(error, events);
          const selected =
            !sawDelete &&
            events.some((event) => event.type === 'delete' && event.path === filePath);
          const follower = sawDelete;
          if (selected) sawDelete = true;
          const work = rawTail.then(async () => {
            if (follower) await followers.promise;
            await onEvents(error, events);
          });
          rawTail = work;
          return work;
        },
        options,
        platform,
      ),
    );

  registerCleanup(async () => {
    followers.resolve();
    await runTeardownPhases(
      () => rawTail,
      ...Array.from(clients, (client) => () => client.cleanup()),
      async () => {
        await server?.cleanup();
      },
      () => subscriptionSpy.mockRestore(),
      () => rmSync(contentDir, { recursive: true, force: true }),
    );
  });

  writeFileSync(filePath, ORIGINAL, { flag: 'wx' });
  writeFileSync(join(contentDir, 'target.md'), '# Target\n', { flag: 'wx' });
  server = await createTestServer({ contentDir });
  const running = server;

  const post = (route: string, body: unknown) => postToHost(running.baseUrl, route, body);

  const open = async (options: { createOnStoreBacked?: boolean } = {}) => {
    const client = await createTestClient(running.port, documentPath, {
      resetOnCleanup: false,
      ...options,
    });
    clients.add(client);
    admittedDocuments.set(client, running.hocuspocus.documents.get(documentPath));
    client.provider.on('close', () => closedClients.add(client));
    return client;
  };

  const close = async (client: TestClient) => {
    await client.cleanup();
    clients.delete(client);
  };

  const create = async () => {
    expect((await createPageRequest(running, { path: documentPath })).status).toBe(201);
    const client = await open();
    const response = await post('/api/agent-write-md', {
      documentPath,
      markdown: RECREATED,
      position: 'replace',
      agentId: 'deletion-test',
    });
    expect(response.status).toBe(200);
    await expect.poll(() => client.ytext.toString()).toBe(RECREATED);
    return client;
  };

  const finishDeletion = () => recheckLocalFiles(running);

  const snapshot = async (client?: TestClient) => {
    const resident = running.hocuspocus.documents.get(documentPath);
    const listedNames = await readListedDocumentNames(running.baseUrl);
    const linksResponse = await fetchForwardLinks(running.baseUrl, documentPath);
    expect([200, 404]).toContain(linksResponse.status);
    const forwardLinks =
      linksResponse.status === 404
        ? null
        : ForwardLinksSuccessSchema.parse(await linksResponse.json()).items.flatMap((link) =>
            link.kind === 'document' ? [link.target] : [],
          );
    return {
      disk: existsSync(filePath) ? readFileSync(filePath, 'utf-8') : null,
      residentPresent:
        resident !== undefined &&
        (client === undefined || resident === admittedDocuments.get(client)),
      residentContent: resident?.getText('source').toString() ?? null,
      lifecycleStatus: resident?.getMap('lifecycle').get('status') ?? null,
      clientContent: client?.ytext.toString() ?? null,
      clientLifecycleStatus: client?.doc.getMap('lifecycle').get('status') ?? null,
      clientClosed: client !== undefined && closedClients.has(client),
      listed: listedNames.includes(documentPath),
      forwardLinks,
    };
  };

  const lineage = () => running.readLineage(documentPath);

  const lineageCommitted = (from: ReturnType<typeof lineage>) => {
    const committed = Promise.withResolvers<NonNullable<ReturnType<typeof lineage>>>();
    const check = () => {
      try {
        const current = lineage();
        if (
          current !== undefined &&
          (current.docId !== from?.docId || current.epoch !== from?.epoch)
        )
          committed.resolve(current);
      } catch (error) {
        committed.reject(error);
      }
    };
    let subscribed = true;
    const unsubscribeOnce = running.onRegistryChange(check);
    const unsubscribe = () => {
      if (!subscribed) return;
      subscribed = false;
      unsubscribeOnce();
    };
    registerCleanup(async () => unsubscribe());
    check();
    return committed.promise.finally(unsubscribe);
  };

  const loadedLineages = (client: TestClient) => {
    const resident = running.hocuspocus.documents.get(documentPath);
    return {
      resident: resident === undefined ? undefined : identifiedLineageOfLoadedDoc(resident),
      client: identifiedLineageOfLoadedDoc(client.doc),
    };
  };

  const nextConnectAttempt = () => {
    const attempted = Promise.withResolvers<void>();
    const extensions = running.hocuspocus.configuration.extensions;
    const witness: Extension = {
      async onConnect({ documentName }) {
        if (documentName === documentPath) attempted.resolve();
      },
    };
    extensions.push(witness);
    return attempted.promise.finally(() => {
      const index = extensions.indexOf(witness);
      if (index !== -1) extensions.splice(index, 1);
    });
  };

  return {
    server: running,
    documentPath,
    open,
    lineage,
    lineageCommitted,
    loadedLineages,
    nextConnectAttempt,
    clientClosed: (client: TestClient) => closedClients.has(client),
    close,
    create,
    snapshot,
    finishDeletion,
    releaseFollowers: followers.resolve,
    async deleteThroughApi() {
      expect((await deletePageRequest(running, documentPath)).status).toBe(200);
    },
    deleteExternally: () => unlinkSync(filePath),
    async readDocument() {
      const response = await fetchDocumentContent(running.baseUrl, documentPath);
      expect(response.status).toBe(200);
      return DocumentContentSchema.parse(await response.json());
    },
  };
}
