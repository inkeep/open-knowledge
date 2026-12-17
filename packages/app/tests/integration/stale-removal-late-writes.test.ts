import type { Extension } from '@hocuspocus/server';
import { afterEach, expect, test } from 'vitest';
import { messageYjsUpdate } from 'y-protocols/sync';
import * as Y from 'yjs';
import { ProviderPool } from '../../src/editor/provider-pool.test-helper';
import { localBrainScope } from '../../src/editor/stored-names.test-helper';
import { runTeardownPhases } from '../stress/_helpers/teardown-fs.ts';
import { startDeletionScenario } from './stale-delete-recreation.test-helper.ts';
import {
  createPageRequest,
  postToHost,
  seedPoolServerInstanceId,
  type TestClient,
  type TestServer,
} from './test-harness.ts';

const cleanups: Array<() => Promise<void> | void> = [];
const registerCleanup = (cleanup: () => Promise<void> | void) => {
  cleanups.push(cleanup);
};

afterEach(async () => {
  await runTeardownPhases(...cleanups.splice(0).reverse());
});

const LATE_EDIT = 'LATE-EDIT-FROM-THE-DELETED-PAGE';

function holdFirstUpdateFrame(server: TestServer, documentPath: string) {
  const reached = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const handled = Promise.withResolvers<void>();
  let heldConnection: unknown;
  const extension: Extension = {
    async beforeSync({ documentName, type, connection }) {
      if (
        documentName !== documentPath ||
        type !== messageYjsUpdate ||
        heldConnection !== undefined
      )
        return;
      heldConnection = connection;
      reached.resolve();
      await release.promise;
    },
    async afterHandleMessage({ connection }) {
      if (heldConnection !== undefined && connection === heldConnection) handled.resolve();
    },
  };
  const extensions = server.hocuspocus.configuration.extensions;
  extensions.unshift(extension);
  registerCleanup(() => {
    const index = extensions.indexOf(extension);
    if (index !== -1) extensions.splice(index, 1);
  });
  registerCleanup(() => release.resolve());
  return {
    reached: reached.promise,
    handled: handled.promise,
    release: () => release.resolve(),
  };
}

type OpenedConnection = Awaited<ReturnType<TestServer['hocuspocus']['openDirectConnection']>>;

function holdFirstSessionOpen(server: TestServer, documentPath: string) {
  const { hocuspocus } = server;
  const open = hocuspocus.openDirectConnection;
  const reached = Promise.withResolvers<OpenedConnection>();
  const release = Promise.withResolvers<void>();
  const disconnected = Promise.withResolvers<void>();
  let held = false;
  hocuspocus.openDirectConnection = async (name, context) => {
    const connection = await open.call(hocuspocus, name, context);
    const opensSession = typeof context === 'object' && context !== null && 'session_id' in context;
    if (name !== documentPath || held || !opensSession) return connection;
    held = true;
    const disconnect = connection.disconnect.bind(connection);
    connection.disconnect = (options) => {
      disconnected.resolve();
      return disconnect(options);
    };
    reached.resolve(connection);
    await release.promise;
    return connection;
  };
  registerCleanup(() => {
    hocuspocus.openDirectConnection = open;
  });
  registerCleanup(() => release.resolve());
  return {
    reached: reached.promise,
    disconnected: disconnected.promise,
    release: () => release.resolve(),
  };
}

function holdFirstUnload(server: TestServer, documentPath: string) {
  const reached = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  let held = false;
  const extension: Extension = {
    async beforeUnloadDocument({ documentName }) {
      if (documentName !== documentPath || held) return;
      held = true;
      reached.resolve();
      await release.promise;
    },
  };
  const extensions = server.hocuspocus.configuration.extensions;
  extensions.push(extension);
  registerCleanup(() => {
    const index = extensions.indexOf(extension);
    if (index !== -1) extensions.splice(index, 1);
  });
  registerCleanup(() => release.resolve());
  return { reached: reached.promise, release: () => release.resolve() };
}

function openPoolTab(server: TestServer, documentPath: string, backgroundSync: boolean) {
  const url = `ws://127.0.0.1:${server.port}/collab`;
  const options = backgroundSync
    ? {
        backgroundSync: true,
        storageScope: localBrainScope(crypto.randomUUID()),
        storageNamespace: `stale-removal:${server.port}`,
      }
    : {};
  const pool = new ProviderPool(3, url, options);
  registerCleanup(() => pool.dispose());
  return seedPoolServerInstanceId({ port: server.port }, pool).then(() => {
    pool.open(documentPath);
    pool.setActive(documentPath);
    const entry = pool.getActive();
    if (entry?.kind !== 'active') throw new Error('the tab opened without an active entry');
    return entry;
  });
}

function typeLateEdit(client: TestClient): void {
  client.doc.transact(() => {
    client.ytext.insert(client.ytext.length, `\n${LATE_EDIT}\n`);
  });
}

function holdsStructsFrom(document: Y.Doc, clientId: number): boolean {
  return Y.decodeUpdate(Y.encodeStateAsUpdate(document)).structs.some(
    (struct) => struct.id.client === clientId,
  );
}

test('a frame from a deleted page with no recreation is refused and the page is not recreated', async () => {
  const scenario = await startDeletionScenario(registerCleanup);
  const original = await scenario.open();
  const frame = holdFirstUpdateFrame(scenario.server, scenario.documentPath);
  typeLateEdit(original);
  await frame.reached;
  scenario.deleteExternally();
  await scenario.finishDeletion();
  expect(scenario.lineage()).toBeUndefined();

  frame.release();
  await frame.handled;
  await scenario.finishDeletion();

  expect(scenario.lineage()).toBeUndefined();
  expect(await scenario.snapshot()).toMatchObject({ disk: null, listed: false });
});

test('an update the old page sent before its close never lands in the recreated page', async () => {
  const scenario = await startDeletionScenario(registerCleanup);
  const original = await scenario.open();
  const lateWriter = original.doc.clientID;
  const originalLineage = scenario.lineage();
  const frame = holdFirstUpdateFrame(scenario.server, scenario.documentPath);
  typeLateEdit(original);
  await frame.reached;
  scenario.deleteExternally();
  await scenario.finishDeletion();
  expect(scenario.lineage()).toBeUndefined();
  const created = await createPageRequest(scenario.server, { path: scenario.documentPath });
  expect(created.ok, await created.text()).toBe(true);
  const replacement = scenario.lineage();
  expect(replacement?.docId).toEqual(expect.any(String));
  expect(replacement?.docId).not.toBe(originalLineage?.docId);

  frame.release();
  await frame.handled;
  await scenario.finishDeletion();
  const fresh = await scenario.open({ createOnStoreBacked: false });
  const resident = scenario.server.hocuspocus.documents.get(scenario.documentPath);
  if (resident === undefined) throw new Error('the recreated page did not load for its reader');

  expect(holdsStructsFrom(resident, lateWriter)).toBe(false);
  expect(holdsStructsFrom(fresh.doc, lateWriter)).toBe(false);
  expect(fresh.ytext.toString()).not.toContain(LATE_EDIT);
  expect(scenario.lineage()).toEqual(replacement);
});

test('an agent session opened before its page was deleted is refused at install and never writes into the recreated page', async () => {
  const scenario = await startDeletionScenario(registerCleanup);
  const originalLineage = scenario.lineage();
  const sessionOpen = holdFirstSessionOpen(scenario.server, scenario.documentPath);
  const writing = postToHost(scenario.server, '/api/agent-write-md', {
    documentPath: scenario.documentPath,
    markdown: LATE_EDIT,
    position: 'replace',
    agentId: 'opened-before-deletion',
  });
  registerCleanup(async () => {
    await writing.catch(() => undefined);
  });
  const opened = await sessionOpen.reached;
  const lateWriter = opened.document?.clientID;
  expect(lateWriter).toEqual(expect.any(Number));

  const unload = holdFirstUnload(scenario.server, scenario.documentPath);
  scenario.deleteExternally();
  await unload.reached;
  const replacementCommitted = scenario.lineageCommitted(originalLineage);
  const created = await createPageRequest(scenario.server, { path: scenario.documentPath });
  expect(created.ok, await created.text()).toBe(true);
  const replacement = await replacementCommitted;
  expect(replacement.docId).not.toBe(originalLineage?.docId);

  sessionOpen.release();
  const first = await Promise.race([
    sessionOpen.disconnected.then(() => 'refused at install' as const),
    writing.then((response) => `answered ${response.status}` as const),
  ]);
  expect(first).toBe('refused at install');
  unload.release();

  const response = await writing;
  expect(response.status).toBe(429);
  expect(response.headers.get('retry-after')).toBe('1');
  expect(await response.json()).toMatchObject({ code: 'BRAIN_BUSY' });
  await scenario.finishDeletion();
  const fresh = await scenario.open({ createOnStoreBacked: false });
  const resident = scenario.server.hocuspocus.documents.get(scenario.documentPath);
  if (resident === undefined) throw new Error('the recreated page did not load for its reader');

  expect(scenario.lineage()).toEqual(replacement);
  expect(holdsStructsFrom(resident, lateWriter ?? -1)).toBe(false);
  expect(fresh.ytext.toString()).not.toContain(LATE_EDIT);
});

async function poolTabFrameRefusedAfterDeletion(backgroundSync: boolean): Promise<void> {
  const scenario = await startDeletionScenario(registerCleanup);
  const attached = scenario.nextConnectAttempt();
  const tab = await openPoolTab(scenario.server, scenario.documentPath, backgroundSync);
  await expect.poll(() => tab.provider.isSynced, { timeout: 10_000 }).toBe(true);
  await attached;
  const frame = holdFirstUpdateFrame(scenario.server, scenario.documentPath);
  tab.provider.document.transact(() => {
    tab.provider.document.getText('source').insert(0, `${LATE_EDIT}\n`);
  });
  await frame.reached;
  scenario.deleteExternally();
  await scenario.finishDeletion();
  expect(scenario.lineage()).toBeUndefined();

  frame.release();
  await frame.handled;
  await scenario.finishDeletion();

  expect(scenario.lineage()).toBeUndefined();
  expect(await scenario.snapshot()).toMatchObject({ disk: null, listed: false });
}

test('a pool tab by default attaches and delivers a frame typed into its page, and that frame is refused once the page is deleted under it', () =>
  poolTabFrameRefusedAfterDeletion(false));

test('a pool tab with background sync configured attaches and delivers a frame typed into its page, and that frame is refused once the page is deleted under it', () =>
  poolTabFrameRefusedAfterDeletion(true));
