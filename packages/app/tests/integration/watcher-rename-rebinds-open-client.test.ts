import { renameSync } from 'node:fs';
import { join } from 'node:path';
import { getMetrics } from '@inkeep/openknowledge-server';
import { afterAll, beforeAll, describe, expect, test } from 'vitest';
import {
  BODY_HEADING_COUNT,
  getHeadings,
  NEW_DOC,
  OLD_DOC,
  seedRenameFixtureContentDir,
} from './rename-rebinding.test-helper.ts';
import {
  awaitFileWatcherIndexed,
  CLIENT_FORCED_CLOSE_REASON,
  createTestClient,
  createTestServer,
  pollUntil,
  readTestDoc,
  type TestClient,
  type TestServer,
} from './test-harness.ts';

function lifecycleStatus(server: TestServer, docName: string): unknown {
  return server.hocuspocus.documents.get(docName)?.getMap('lifecycle').get('status');
}

async function attachClient(server: TestServer, docName: string) {
  const client = await createTestClient(server.port, docName, { skipInvariantWatcher: true });
  const closeEvents: Array<{ event?: { code?: number; reason?: string } }> = [];
  const authFailures: string[] = [];
  client.provider.on('close', (event: { event?: { code?: number; reason?: string } }) => {
    closeEvents.push(event);
  });
  client.provider.on('authenticationFailed', ({ reason }: { reason: string }) => {
    authFailures.push(reason);
  });
  return { client, closeEvents, authFailures };
}

describe('an external (git-sync/watcher) move rebinds the open tab (PRD-8486)', () => {
  let server: TestServer;
  let oldClient: TestClient | undefined;
  let newClient: TestClient | undefined;
  let reboundClient: TestClient | undefined;

  beforeAll(async () => {
    server = await createTestServer({
      contentDir: seedRenameFixtureContentDir('ok-watcher-rename-'),
    });
    await awaitFileWatcherIndexed(server, OLD_DOC);
    await pollUntil(async () => (await getHeadings(server.port, OLD_DOC)).status === 200, 15_000);
  }, 60_000);

  afterAll(async () => {
    await oldClient?.cleanup().catch(() => {});
    await newClient?.cleanup().catch(() => {});
    await reboundClient?.cleanup().catch(() => {});
    await server?.cleanup().catch(() => {});
  });

  test('a raw on-disk move disconnects the open client and redirects it to the new docName', async () => {
    const attached = await attachClient(server, OLD_DOC);
    oldClient = attached.client;
    const { closeEvents, authFailures } = attached;

    const before = await getHeadings(server.port, OLD_DOC);
    expect(before.status).toBe(200);
    expect((before.body.items as unknown[]).length).toBe(BODY_HEADING_COUNT);
    expect(oldClient.provider.isSynced).toBe(true);
    expect(oldClient.provider.isAuthenticated).toBe(true);

    renameSync(join(server.contentDir, `${OLD_DOC}.md`), join(server.contentDir, `${NEW_DOC}.md`));

    await pollUntil(async () => (await getHeadings(server.port, NEW_DOC)).status === 200, 30_000);
    await pollUntil(async () => closeEvents.length > 0, 20_000, 100, 'a server-driven close');

    const first = closeEvents[0];
    expect(first.event?.reason).toBeTruthy();
    expect(first.event?.reason).not.toBe(CLIENT_FORCED_CLOSE_REASON);
    expect(oldClient.provider.isAuthenticated).toBe(false);

    await oldClient.provider.sendToken();
    await pollUntil(async () => authFailures.length > 0, 30_000, 100, 'an auth rejection');
    expect(authFailures[0]).toBe(`rename-redirect:${NEW_DOC}`);

    const after = await getHeadings(server.port, OLD_DOC);
    expect(after.status).toBe(404);
    expect(after.body).toEqual({
      defined: true,
      code: 'NOT_FOUND',
      message: `Document not found: ${OLD_DOC} was renamed to ${NEW_DOC}.md. Read it at its new path.`,
      data: { resource: 'document', type: 'urn:openknowledge:error:doc-not-found' },
    });

    const newOk = await getHeadings(server.port, NEW_DOC);
    expect(newOk.status).toBe(200);
  }, 120_000);

  test('moving the document back does not trap the rebound client in a redirect cycle', async () => {
    const attached = await attachClient(server, NEW_DOC);
    newClient = attached.client;
    const { closeEvents, authFailures } = attached;
    expect(newClient.provider.isAuthenticated).toBe(true);

    renameSync(join(server.contentDir, `${NEW_DOC}.md`), join(server.contentDir, `${OLD_DOC}.md`));

    await pollUntil(async () => (await getHeadings(server.port, OLD_DOC)).status === 200, 30_000);
    await pollUntil(async () => closeEvents.length > 0, 20_000, 100, 'a server-driven close');
    expect(newClient.provider.isAuthenticated).toBe(false);

    await newClient.provider.sendToken();
    await pollUntil(async () => authFailures.length > 0, 30_000, 100, 'an auth rejection');
    expect(authFailures[0]).toBe(`rename-redirect:${OLD_DOC}`);
    expect(getMetrics().removalRedirectChainCycles).toBe(0);

    expect(lifecycleStatus(server, OLD_DOC)).toBeUndefined();

    reboundClient = await createTestClient(server.port, OLD_DOC, { skipInvariantWatcher: true });
    await pollUntil(
      () => reboundClient?.ytext.toString().includes('# Liveblocks') ?? false,
      15_000,
      100,
      'the reopened document to sync',
    );

    const marker = 'Written after the move back.';
    reboundClient.ytext.insert(reboundClient.ytext.length, `\n${marker}\n`);
    await pollUntil(
      () => readTestDoc(server.contentDir, OLD_DOC).includes(marker),
      20_000,
      100,
      'the post-move-back write to reach disk',
    );
  }, 120_000);
});
