import { randomUUID } from 'node:crypto';
import type { ScopedStorageScope } from '@inkeep/openknowledge-core/names';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import {
  createdPath,
  createPageRequest,
  createTestServer,
  deletePageRequest,
  movePathRequest,
  seedPoolServerInstanceId,
  type TestServer,
  unloadDocument,
} from '../../tests/integration/test-harness';
import { CollaborationLifecycle } from '../lib/collaboration-lifecycle';
import { setActivityMountList, subscribePoolEviction } from './editor-cache';
import { ProviderPool } from './provider-pool.test-helper';
import { readRecoveredEdits } from './recovered-edits';
import { cloudBrainScope, localBrainScope } from './stored-names.test-helper';

let server: TestServer;
const pools: ProviderPool[] = [];
let offline = false;
const sockets = new Set<WebSocket>();
const NativeWebSocket = globalThis.WebSocket;
let unsubscribe: (() => void) | undefined;

beforeEach(async () => {
  offline = false;
  vi.stubGlobal(
    'WebSocket',
    class extends NativeWebSocket {
      constructor(url: string | URL, protocols?: string | string[]) {
        super(offline ? 'ws://127.0.0.1:1' : url, protocols);
        sockets.add(this);
      }
    },
  );
  server = await createTestServer();
});

afterEach(async () => {
  unsubscribe?.();
  unsubscribe = undefined;
  setActivityMountList([]);
  for (const pool of pools.splice(0)) pool.dispose();
  for (const socket of sockets) socket.close();
  sockets.clear();
  vi.unstubAllGlobals();
  await server?.cleanup();
});

const poolScopes = new WeakMap<ProviderPool, ScopedStorageScope>();

function storage(): ScopedStorageScope {
  return localBrainScope(randomUUID());
}

function recoveryScopeOf(pool: ProviderPool) {
  return { namespace: `cloud-project:${server.port}`, storageScope: poolScopes.get(pool) };
}

async function createPool(
  options: {
    storageScope?: ScopedStorageScope;
    accountId?: string;
    maxSize?: number;
    backgroundSync?: boolean;
    lifecycle?: CollaborationLifecycle;
  } = {},
) {
  const storageScope = options.storageScope ?? storage();
  const pool = new ProviderPool(options.maxSize ?? 3, `${server.wsUrl}/collab`, {
    ...options,
    backgroundSync: options.backgroundSync ?? true,
    storageScope,
    storageNamespace: `cloud-project:${server.port}`,
  });
  poolScopes.set(pool, storageScope);
  pools.push(pool);
  await seedPoolServerInstanceId(server, pool);
  return pool;
}

async function createPage(content?: string) {
  const res = await createPageRequest(server, { path: `pending-${randomUUID()}.md`, content });
  expect(res.ok).toBe(true);
  return createdPath(res);
}

async function open(pool: ProviderPool, documentPath: string) {
  pool.setActivityPaths(new Set([...pool.editorEntries.keys(), documentPath]));
  if (pool.open(documentPath)?.kind !== 'active') throw new Error('expected active entry');
  await expect
    .poll(() => pool.entries.get(documentPath)?.provider.isSynced, { timeout: 5_000 })
    .toBe(true);
  const entry = pool.entries.get(documentPath);
  if (entry?.kind !== 'active') throw new Error('expected synchronized entry');
  await expect.poll(() => entry.persistence?.synced).toBe(true);
  await expect.poll(() => entry.provider.unsyncedChanges).toBe(0);
  return entry;
}

function cutNetwork() {
  offline = true;
  for (const socket of sockets) socket.close();
}

async function serverText(documentPath: string) {
  const resident = server.hocuspocus.documents.get(documentPath);
  if (resident) return resident.getText('source').toString();
  return server.readStoredHead(documentPath);
}

test('cloud prewarms stay local until selected while the foreground document keeps syncing', async () => {
  const pool = await createPool({ maxSize: 14 });
  const foregroundName = await createPage();
  const prewarmNames = await Promise.all(Array.from({ length: 12 }, () => createPage()));
  pool.setVisiblePaths(new Set([foregroundName]));
  const foreground = await open(pool, foregroundName);
  pool.setActive(foregroundName);
  const prewarmed = prewarmNames.map((documentPath) => {
    const entry = pool.prewarm(documentPath);
    if (entry?.kind !== 'active') throw new Error('expected prewarmed entry');
    return entry;
  });
  foreground.provider.document.getText('source').insert(0, 'foreground remains live');
  await expect.poll(() => serverText(foregroundName)).toBe('foreground remains live');
  await expect.poll(() => foreground.provider.unsyncedChanges).toBe(0);
  expect(pool.entries.size).toBe(13);
  expect(prewarmed.every((entry) => !entry.provider.isAttached)).toBe(true);
  expect(
    prewarmNames.filter((documentPath) => server.hocuspocus.documents.has(documentPath)),
  ).toEqual([]);
  expect(server.hocuspocus.documents.get(foregroundName)?.getConnectionsCount()).toBe(1);

  const selected = prewarmed[0];
  if (!selected) throw new Error('expected cached prewarm');
  const selectedDocument = selected.provider.document;
  selectedDocument.getText('source').insert(0, 'edit retained on selection');
  pool.setVisiblePaths(new Set([selected.documentPath]));
  pool.setActive(selected.documentPath);
  pool.setActivityPaths(new Set([selected.documentPath]));
  expect(pool.open(selected.documentPath)).toBe(selected);
  await expect.poll(() => selected.provider.isSynced, { timeout: 5_000 }).toBe(true);
  await expect.poll(() => serverText(selected.documentPath)).toBe('edit retained on selection');
  await expect.poll(() => selected.provider.unsyncedChanges).toBe(0);
  expect(selected.provider.document).toBe(selectedDocument);
  expect(selectedDocument.getText('source').toString()).toBe('edit retained on selection');
  await expect.poll(() => foreground.provider.isAttached).toBe(false);
  await expect
    .poll(() => server.hocuspocus.documents.get(foregroundName)?.getConnectionsCount() ?? 0)
    .toBe(0);
  expect(prewarmed.slice(1).every((entry) => !entry.provider.isAttached)).toBe(true);
  expect(
    prewarmNames.slice(1).filter((documentPath) => server.hocuspocus.documents.has(documentPath)),
  ).toEqual([]);
  expect(server.hocuspocus.documents.get(selected.documentPath)?.getConnectionsCount()).toBe(1);
});

test('cached offline edits drain one background document at a time beside the mounted foreground', async () => {
  const pool = await createPool({ maxSize: 6 });
  const foregroundName = await createPage();
  const backgroundNames = await Promise.all(Array.from({ length: 4 }, () => createPage()));
  const foreground = await open(pool, foregroundName);
  const background = [];
  for (const documentPath of backgroundNames) background.push(await open(pool, documentPath));
  pool.setVisiblePaths(new Set([foregroundName]));
  pool.setActive(foregroundName);
  cutNetwork();
  await expect.poll(() => foreground.syncState).toBe('disconnected');
  await expect
    .poll(() => background.every((entry) => entry.syncState === 'disconnected'))
    .toBe(true);
  await expect
    .poll(() =>
      backgroundNames.every(
        (documentPath) =>
          (server.hocuspocus.documents.get(documentPath)?.getConnectionsCount() ?? 0) === 0,
      ),
    )
    .toBe(true);
  for (const [index, entry] of background.entries()) {
    entry.provider.document.getText('source').insert(0, `offline marker ${index}`);
  }
  pool.setActivityPaths(new Set([foregroundName]));
  expect(background.every((entry) => !entry.provider.isAttached)).toBe(true);
  expect(pool.entries.size).toBe(5);
  let recording = true;
  let maxAttachedBackground = 0;
  let maxConnectedBackground = 0;
  let foregroundStayedAttached = true;
  const drained = new Set<string>();
  const recordAttachments = () => {
    if (!recording) return;
    maxAttachedBackground = Math.max(
      maxAttachedBackground,
      background.filter((entry) => entry.provider.isAttached).length,
    );
    foregroundStayedAttached &&= foreground.provider.isAttached;
  };
  for (const entry of background) entry.provider.on('outgoingMessage', recordAttachments);
  server.hocuspocus.configuration.extensions.push({
    connected: async ({ documentName }) => {
      if (!recording || !backgroundNames.includes(documentName)) return;
      drained.add(documentName);
      maxConnectedBackground = Math.max(
        maxConnectedBackground,
        backgroundNames.reduce(
          (count, documentPath) =>
            count + (server.hocuspocus.documents.get(documentPath)?.getConnectionsCount() ?? 0),
          0,
        ),
      );
    },
  });
  offline = false;
  await pool.session.websocket.connect();
  foreground.provider.document.getText('source').insert(0, 'foreground during drain');
  await expect.poll(() => serverText(foregroundName)).toBe('foreground during drain');
  await expect.poll(() => pool.hasAnyUnsyncedWork(), { timeout: 10_000 }).toBe(false);
  expect(drained).toEqual(new Set(backgroundNames));
  expect(maxAttachedBackground).toBe(1);
  expect(maxConnectedBackground).toBe(1);
  expect(foregroundStayedAttached).toBe(true);
  expect(foreground.provider.isAttached).toBe(true);
  expect(server.hocuspocus.documents.get(foregroundName)?.getConnectionsCount()).toBe(1);
  expect(background.every((entry) => !entry.provider.isAttached)).toBe(true);
  recording = false;
  for (const entry of background) {
    entry.provider.off('outgoingMessage', recordAttachments);
    await pool.closeAndClearPersistence(entry.documentPath, true);
    await expect
      .poll(() => server.hocuspocus.documents.get(entry.documentPath)?.getConnectionsCount() ?? 0)
      .toBe(0);
    await unloadDocument(server, entry.documentPath, { whenLoaded: true });
  }
  for (const [index, documentPath] of backgroundNames.entries()) {
    const reopened = await open(pool, documentPath);
    expect(reopened.provider.document).not.toBe(background[index]?.provider.document);
    expect(reopened.provider.document.getText('source').toString()).toBe(`offline marker ${index}`);
    expect(await serverText(documentPath)).toBe(`offline marker ${index}`);
  }
}, 30_000);

test('offline downloads and pending edits share one background subscription with pending edits first', async () => {
  const pool = await createPool({ accountId: 'account-a', maxSize: 4 });
  const foregroundName = await createPage();
  const pendingName = await createPage();
  const downloadName = await createPage('first offline copy');
  const nextDownloadName = await createPage('next offline copy');
  const foreground = await open(pool, foregroundName);
  const pending = await open(pool, pendingName);
  pool.setVisiblePaths(new Set([foregroundName]));
  pool.setActive(foregroundName);
  pool.setActivityPaths(new Set([foregroundName]));
  await expect.poll(() => pending.provider.isAttached).toBe(false);
  await expect
    .poll(() => server.hocuspocus.documents.get(pendingName)?.getConnectionsCount() ?? 0)
    .toBe(0);
  const downloadGate = Promise.withResolvers<void>();
  const pendingGate = Promise.withResolvers<void>();
  const authenticating = new Set<string>();
  const connected = new Set<string>();
  const backgroundNames = [pendingName, downloadName, nextDownloadName];
  let maxBackgroundConnections = 0;
  server.hocuspocus.configuration.extensions.push({
    onAuthenticate: async ({ documentName }) => {
      authenticating.add(documentName);
      if (documentName === downloadName) await downloadGate.promise;
      if (documentName === pendingName) await pendingGate.promise;
    },
    connected: async ({ documentName }) => {
      if (!backgroundNames.includes(documentName)) return;
      connected.add(documentName);
      maxBackgroundConnections = Math.max(
        maxBackgroundConnections,
        backgroundNames.reduce(
          (count, name) =>
            count + (server.hocuspocus.documents.get(name)?.getConnectionsCount() ?? 0),
          0,
        ),
      );
    },
  });
  const downloading = pool.cacheDocumentForOffline(downloadName, 5_000);
  try {
    await expect.poll(() => authenticating.has(downloadName)).toBe(true);
    expect(pool.entries.get(downloadName)?.provider.isAttached).toBe(true);
    pending.provider.document.getText('source').insert(0, 'edit waiting behind download');
    await expect.poll(() => pool.hasAnyUnsyncedWork()).toBe(true);
    foreground.provider.document.getText('source').insert(0, 'foreground during background work');
    await expect.poll(() => serverText(foregroundName)).toBe('foreground during background work');
    await new Promise((resolve) => setTimeout(resolve, 350));
    expect(pending.provider.isAttached).toBe(false);
    expect(authenticating.has(pendingName)).toBe(false);
    await expect(pool.cacheDocumentForOffline(nextDownloadName)).resolves.toBe('deferred');
    expect(pool.entries.has(nextDownloadName)).toBe(false);

    downloadGate.resolve();
    await expect(downloading).resolves.toBe('cached');
    await expect.poll(() => authenticating.has(pendingName)).toBe(true);
    expect(pool.entries.has(downloadName)).toBe(false);
    expect(pending.provider.isAttached).toBe(true);
    await expect(pool.cacheDocumentForOffline(nextDownloadName)).resolves.toBe('deferred');
    expect(pool.entries.has(nextDownloadName)).toBe(false);

    pendingGate.resolve();
    await expect.poll(() => serverText(pendingName)).toBe('edit waiting behind download');
    await expect.poll(() => pool.hasAnyUnsyncedWork()).toBe(false);
    expect(pending.provider.isAttached).toBe(false);
    const source = pending.provider.document.getText('source');
    source.insert(source.length, ' and prioritized before the next download');
    await expect(pool.cacheDocumentForOffline(nextDownloadName)).resolves.toBe('deferred');
    await expect.poll(() => serverText(pendingName)).toBe(source.toString());
    await expect.poll(() => pool.hasAnyUnsyncedWork()).toBe(false);
    await expect(pool.cacheDocumentForOffline(nextDownloadName, 5_000)).resolves.toBe('cached');
    expect(connected).toEqual(new Set(backgroundNames));
    expect(maxBackgroundConnections).toBe(1);
    expect(foreground.provider.isAttached).toBe(true);
    const copies = await pool.listLocalCopies();
    expect(copies).toContain(downloadName);
    expect(copies).toContain(nextDownloadName);
  } finally {
    downloadGate.resolve();
    pendingGate.resolve();
    await Promise.allSettled([downloading]);
  }
}, 30_000);

test('another tab holding a fresh pending-edit lease does not starve an unrelated offline download', async () => {
  const sharedStorage = storage();
  const pendingName = await createPage();
  const downloadName = await createPage('cached while another tab owns its edit');
  const owner = await createPool({ accountId: 'account-a', storageScope: sharedStorage });
  const editing = await open(owner, pendingName);
  owner.setActive(pendingName);
  owner.session.detach(editing.provider);
  editing.provider.document.getText('source').insert(0, 'edit owned by another tab');
  expect(owner.hasAnyUnsyncedWork()).toBe(true);
  const downloader = await createPool({ accountId: 'account-a', storageScope: sharedStorage });
  try {
    expect(downloader.hasAnyUnsyncedWork()).toBe(true);
    await expect(downloader.cacheDocumentForOffline(downloadName, 5_000)).resolves.toBe('cached');
    expect(await downloader.listLocalCopies()).toContain(downloadName);
    expect(downloader.entries.has(pendingName)).toBe(false);
    expect(editing.provider.isAttached).toBe(false);
    expect(editing.provider.document.getText('source').toString()).toBe(
      'edit owned by another tab',
    );
    expect(await serverText(pendingName)).not.toContain('edit owned by another tab');
    expect(downloader.hasAnyUnsyncedWork()).toBe(true);
  } finally {
    owner.session.attach(editing.provider);
  }
  await expect.poll(() => serverText(pendingName)).toBe('edit owned by another tab');
  await expect.poll(() => owner.hasAnyUnsyncedWork()).toBe(false);
  await expect.poll(() => downloader.hasAnyUnsyncedWork()).toBe(false);
});

test('renaming a pending document transfers its background sync work to the destination', async () => {
  const pool = await createPool();
  const from = await createPage();
  const to = `renamed-${randomUUID()}.md`;
  const source = await open(pool, from);
  pool.setActive(from);
  cutNetwork();
  await expect.poll(() => source.syncState).toBe('disconnected');
  source.provider.document.getText('source').insert(0, 'offline rename edit');
  const redirected = vi.fn(async () => {
    await pool.renameAndClearPersistence(from, to);
    pool.open(to);
    pool.setActive(to);
  });
  pool.setOnRenameRedirect(() => void redirected());
  const response = await movePathRequest(server, {
    kind: 'file',
    fromPath: from,
    toPath: to,
  });
  expect(response.ok).toBe(true);
  offline = false;
  await pool.session.websocket.connect();
  await expect.poll(() => serverText(to), { timeout: 5_000 }).toBe('offline rename edit');
  await expect.poll(() => pool.hasPendingReplay(), { timeout: 5_000 }).toBe(false);
  expect(await readRecoveredEdits(recoveryScopeOf(pool))).toEqual([]);
  await expect.poll(() => pool.hasAnyUnsyncedWork(), { timeout: 5_000 }).toBe(false);
  expect(redirected).toHaveBeenCalledOnce();
  expect(pool.has(from)).toBe(false);
});

test('deleting a pending document stops background sync from reopening it', async () => {
  const pool = await createPool();
  const documentPath = await createPage();
  const source = await open(pool, documentPath);
  pool.setActive(documentPath);
  cutNetwork();
  await expect.poll(() => source.syncState).toBe('disconnected');
  source.provider.document.getText('source').insert(0, 'offline edit before delete');
  const deleted = vi.fn(async () => {
    await pool.closeAndClearPersistence(documentPath, false, 'document-deleted');
  });
  pool.setOnDocDeleted(() => void deleted());
  const response = await deletePageRequest(server, documentPath);
  expect(response.ok).toBe(true);
  offline = false;
  await source.provider.connect();
  await expect
    .poll(() => readRecoveredEdits(recoveryScopeOf(pool)), {
      timeout: 5_000,
    })
    .toContainEqual(
      expect.objectContaining({ documentPath, markdown: 'offline edit before delete' }),
    );
  await expect.poll(() => pool.hasAnyUnsyncedWork(), { timeout: 5_000 }).toBe(false);
  await new Promise((resolve) => setTimeout(resolve, 1_500));
  expect(deleted).toHaveBeenCalledOnce();
  expect(pool.has(documentPath)).toBe(false);
});

test('a visible provider reconnect flushes a hidden offline edit, then suspends it without reconnecting clean hidden documents', async () => {
  const pool = await createPool();
  const x = await createPage();
  const y = await createPage();
  const cleanName = await createPage();
  const hidden = await open(pool, x);
  const visible = await open(pool, y);
  const clean = await open(pool, cleanName);
  unsubscribe = subscribePoolEviction(pool);
  setActivityMountList([x, y, cleanName]);
  pool.setActive(y);
  cutNetwork();
  await expect.poll(() => visible.syncState).toBe('disconnected');
  await expect.poll(() => hidden.syncState).toBe('disconnected');
  await expect.poll(() => clean.syncState).toBe('disconnected');
  await new Promise((resolve) => setTimeout(resolve, 1_500));
  hidden.provider.document.getText('source').insert(0, 'hidden offline edit');
  setActivityMountList([y]);
  await expect
    .poll(() => hidden.provider.configuration.websocketProvider.status)
    .toBe('disconnected');
  expect(await serverText(x)).not.toContain('hidden offline edit');
  expect(hidden.provider.isAttached).toBe(false);
  const cleanConnect = vi.spyOn(clean.provider, 'attach');
  offline = false;
  await visible.provider.configuration.websocketProvider.connect();
  await expect.poll(() => serverText(x), { timeout: 5_000 }).toContain('hidden offline edit');
  await expect.poll(() => hidden.syncState).toBe('suspended');
  expect(hidden.provider.unsyncedChanges).toBe(0);
  expect(hidden.provider.isAttached).toBe(false);
  expect(cleanConnect).not.toHaveBeenCalled();
  expect(hidden.observerCleanup).toBeNull();
  await expect.poll(() => pool.hasAnyUnsyncedWork()).toBe(false);
  setActivityMountList([x, y]);
  await expect.poll(() => hidden.syncState).toBe('synced');
  expect(hidden.observerCleanup).not.toBeNull();
});

test.each([undefined, 'account-a'])(
  'pending IndexedDB edits flush after a new pool starts without reopening the document (account %s)',
  async (accountId) => {
    const sharedStorage = storage();
    const x = await createPage();
    const y = await createPage();
    const first = await createPool({ storageScope: sharedStorage, accountId });
    const entry = await open(first, x);
    first.setActive(x);
    cutNetwork();
    await expect.poll(() => entry.syncState).toBe('disconnected');
    entry.provider.document.getText('source').insert(0, 'persisted offline edit');
    await first.prepareForNavigation();
    first.dispose();
    expect(await serverText(x)).not.toContain('persisted offline edit');
    const second = await createPool({ storageScope: sharedStorage, accountId, maxSize: 2 });
    let backgroundWasEligible = false;
    let wasPrewarmed = false;
    second.setOnChange(() => {
      if (second.entries.get(x)?.backgroundOnly) {
        wasPrewarmed = true;
        backgroundWasEligible ||= second.editorEntries.has(x);
      }
    });
    second.setActivityPaths(new Set([y]));
    expect(second.hasAnyUnsyncedWork()).toBe(true);
    const visible = second.open(y);
    if (!visible) throw new Error('expected visible entry');
    second.setActive(y);
    offline = false;
    await visible.provider.configuration.websocketProvider.connect();
    await expect.poll(() => serverText(x), { timeout: 5_000 }).toContain('persisted offline edit');
    await expect.poll(() => second.entries.has(x)).toBe(false);
    expect(wasPrewarmed).toBe(true);
    expect(backgroundWasEligible).toBe(false);
    expect(second.entries.size).toBeLessThanOrEqual(2);
    await expect.poll(() => second.hasAnyUnsyncedWork()).toBe(false);
  },
);

test('background draining never evicts a document with pending edits to load a persisted document', async () => {
  const sharedStorage = storage();
  const x = await createPage();
  const y = await createPage();
  const first = await createPool({ storageScope: sharedStorage });
  const persisted = await open(first, x);
  first.setActive(x);
  cutNetwork();
  await expect.poll(() => persisted.syncState).toBe('disconnected');
  persisted.provider.document.getText('source').insert(0, 'persisted pending');
  await first.prepareForNavigation();
  first.dispose();
  const second = await createPool({ storageScope: sharedStorage, maxSize: 1 });
  second.setActivityPaths(new Set([y]));
  const resident = second.open(y);
  if (!resident) throw new Error('expected resident');
  resident.provider.document.getText('source').insert(0, 'resident pending');
  await new Promise((resolve) => setTimeout(resolve, 600));
  expect(second.entries.size).toBe(1);
  expect(second.entries.get(y)).toBe(resident);
  expect(second.entries.has(x)).toBe(false);
  offline = false;
  await expect.poll(() => serverText(y), { timeout: 5_000 }).toContain('resident pending');
  await expect.poll(() => serverText(x), { timeout: 5_000 }).toContain('persisted pending');
  expect(second.entries.size).toBeLessThanOrEqual(1);
});

test('local pools retain their existing hidden-provider behavior', async () => {
  const pool = await createPool({ backgroundSync: false });
  const x = await createPage();
  const entry = await open(pool, x);
  cutNetwork();
  await expect.poll(() => entry.syncState).toBe('disconnected');
  entry.provider.document.getText('source').insert(0, 'local pending');
  pool.session.detach(entry.provider);
  pool.setActivityPaths(new Set());
  offline = false;
  await new Promise((resolve) => setTimeout(resolve, 600));
  expect(await serverText(x)).not.toContain('local pending');
  expect(entry.provider.isAttached).toBe(false);
});

test('a fully suspended cloud window drains its edits without an online event or visible provider', async () => {
  const lifecycle = new CollaborationLifecycle({ graceMs: 5 });
  lifecycle.setEnabled(true);
  const pool = await createPool({ lifecycle });
  const x = await createPage();
  const entry = await open(pool, x);
  pool.setActive(x);
  pool.setActivityPaths(new Set([x]));
  cutNetwork();
  await expect.poll(() => entry.syncState).toBe('disconnected');
  await new Promise((resolve) => setTimeout(resolve, 1_500));
  entry.provider.document.getText('source').insert(0, 'suspended offline edit');
  lifecycle.setHidden(true);
  await expect.poll(() => lifecycle.isSuspended).toBe(true);
  offline = false;
  await expect.poll(() => serverText(x), { timeout: 5_000 }).toContain('suspended offline edit');
  await expect.poll(() => entry.syncState).toBe('suspended');
  expect(entry.provider.configuration.websocketProvider.shouldConnect).toBe(false);
  expect(entry.observerCleanup).toBeNull();
  await expect.poll(() => pool.hasAnyUnsyncedWork()).toBe(false);
  lifecycle.setHidden(false);
  await expect.poll(() => entry.syncState).toBe('synced');
});

test('lifecycle resume reconnects mounted cloud documents while clean hidden documents stay suspended', async () => {
  const lifecycle = new CollaborationLifecycle({ graceMs: 5 });
  lifecycle.setEnabled(true);
  const pool = await createPool({ lifecycle });
  const x = await createPage();
  const y = await createPage();
  const hidden = await open(pool, x);
  const visible = await open(pool, y);
  pool.setActive(y);
  pool.setActivityPaths(new Set([y]));
  lifecycle.setHidden(true);
  await expect.poll(() => lifecycle.isSuspended).toBe(true);
  const cleanConnect = vi.spyOn(hidden.provider, 'attach');
  lifecycle.setHidden(false);
  await expect.poll(() => visible.syncState).toBe('synced');
  expect(cleanConnect).not.toHaveBeenCalled();
  expect(hidden.syncState).toBe('suspended');
  pool.setActivityPaths(new Set([x, y]));
  await expect.poll(() => hidden.syncState).toBe('synced');
});

test('persisted pending documents are isolated by account', async () => {
  const brainId = randomUUID();
  const x = await createPage();
  const first = await createPool({
    storageScope: cloudBrainScope('account-a', brainId),
    accountId: 'account-a',
  });
  const entry = await open(first, x);
  first.setActive(x);
  cutNetwork();
  await expect.poll(() => entry.syncState).toBe('disconnected');
  entry.provider.document.getText('source').insert(0, 'account a pending');
  await first.prepareForNavigation();
  first.dispose();
  const other = await createPool({
    storageScope: cloudBrainScope('account-b', brainId),
    accountId: 'account-b',
  });
  expect(other.hasAnyUnsyncedWork()).toBe(false);
  expect(other.entries.size).toBe(0);
  const returned = await createPool({
    storageScope: cloudBrainScope('account-a', brainId),
    accountId: 'account-a',
  });
  expect(returned.hasAnyUnsyncedWork()).toBe(true);
});

test('a hidden offline deletion is uploaded without reopening the document', async () => {
  const pool = await createPool();
  const x = await createPage();
  const y = await createPage();
  const hidden = await open(pool, x);
  const visible = await open(pool, y);
  pool.setActive(x);
  hidden.provider.document.getText('source').insert(0, 'remove this offline');
  await expect.poll(() => hidden.provider.unsyncedChanges).toBe(0);
  await expect.poll(() => serverText(x)).toContain('remove this offline');
  cutNetwork();
  await expect.poll(() => hidden.syncState).toBe('disconnected');
  await new Promise((resolve) => setTimeout(resolve, 1_500));
  const source = hidden.provider.document.getText('source');
  source.delete(0, source.length);
  pool.setActive(y);
  pool.session.detach(hidden.provider);
  pool.setActivityPaths(new Set([y]));
  offline = false;
  await visible.provider.configuration.websocketProvider.connect();
  await expect.poll(() => serverText(x), { timeout: 5_000 }).toBe('');
  await expect.poll(() => hidden.syncState).toBe('suspended');
});

test('a background-only prewarm becomes eligible for an editor when the user opens it', async () => {
  const pool = await createPool();
  const x = await createPage();
  const entry = pool.prewarm(x, true);
  if (!entry) throw new Error('expected background entry');
  await expect.poll(() => entry.persistence?.synced).toBe(true);
  expect(entry.hasSynced).toBe(false);
  expect(entry.provider.isAttached).toBe(false);
  expect(pool.editorEntries.has(x)).toBe(false);
  expect(entry.observerCleanup).toBeNull();
  pool.setActivityPaths(new Set([x]));
  expect(pool.open(x)).toBe(entry);
  expect(pool.editorEntries.has(x)).toBe(true);
  expect(entry.backgroundOnly).toBe(false);
  await expect.poll(() => entry.hasSynced).toBe(true);
  expect(entry.provider.isAttached).toBe(true);
});

test('background sync does not reconnect a document the server refused as too old', async () => {
  const pool = await createPool();
  const x = await createPage();
  const entry = await open(pool, x);
  entry.provider.emit('authenticationFailed', { reason: 'client-outdated' });
  await expect.poll(() => entry.provider.isAttached).toBe(false);
  const attach = vi.spyOn(pool.session, 'attach');
  entry.provider.document.getText('source').insert(0, 'edit made after the refusal');
  await expect.poll(() => pool.hasAnyUnsyncedWork()).toBe(true);
  await new Promise((resolve) => setTimeout(resolve, 1_500));
  expect(attach).not.toHaveBeenCalledWith(entry.provider);
  expect(await serverText(x)).not.toContain('edit made after the refusal');
});
