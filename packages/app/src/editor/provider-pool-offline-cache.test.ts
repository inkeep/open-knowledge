import { randomUUID } from 'node:crypto';
import { LINEAGE_EPOCH_KEY } from '@inkeep/openknowledge-core';
import { afterEach, expect, test, vi } from 'vitest';
import { CollaborationLifecycle } from '@/lib/collaboration-lifecycle';
import { PendingDocumentSync } from './pending-document-sync';
import { ProviderPool } from './provider-pool.test-helper';
import { __resetSyncPromiseCache } from './sync-promise';

vi.mock('./recovered-edits-notice', () => ({
  showRecoveredEdit: vi.fn(),
  showRecoveryFailure: vi.fn(),
}));

const namespace = 'https://cloud.example.com/projects/offline-cache';
const pools: ProviderPool[] = [];

function createPool(
  accountId = 'account-a',
  serverInstanceId: string | null = 'server-one',
  options: { backgroundSync?: boolean; maxSize?: number } = {},
) {
  const pool = new ProviderPool(options.maxSize ?? 3, 'ws://localhost:1/collab', {
    accountId,
    backgroundSync: options.backgroundSync ?? false,
    storageNamespace: namespace,
  });
  pools.push(pool);
  pool.setTabIdentity({ principalId: accountId, tabSessionId: randomUUID() });
  if (serverInstanceId !== null) pool.setExpectedServerInstanceId(serverInstanceId);
  return pool;
}

function syncFromServer(pool: ProviderPool, documentPath: string, text: string) {
  const entry = pool.entries.get(documentPath);
  if (entry?.kind !== 'active') throw new Error('expected active entry');
  entry.provider.document.getMap('lifecycle').set(LINEAGE_EPOCH_KEY, 'lineage-one');
  entry.provider.document.getText('source').insert(0, text);
  entry.provider.unsyncedChanges = 0;
  entry.provider.emit('synced', { state: true });
}

afterEach(() => {
  __resetSyncPromiseCache();
  for (const pool of pools.splice(0)) pool.dispose();
});

test('a document downloaded in the background is saved on the device and closed again', async () => {
  const documentPath = `cache-${randomUUID()}`;
  const pool = createPool();

  const result = pool.cacheDocumentForOffline(documentPath);
  await expect.poll(() => pool.entries.get(documentPath)?.kind).toBe('active');
  expect(pool.entries.get(documentPath)?.backgroundOnly).toBe(true);
  expect(pool.editorEntries.has(documentPath)).toBe(false);
  syncFromServer(pool, documentPath, 'downloaded ahead of time');

  await expect(result).resolves.toBe('cached');
  expect(pool.entries.has(documentPath)).toBe(false);
  expect(await pool.listLocalCopies()).toContain(documentPath);

  const offline = createPool('account-a', null);
  const entry = offline.open(documentPath);
  if (entry?.kind !== 'active') throw new Error('expected active entry');
  await expect
    .poll(() => entry.provider.document.getText('source').toString())
    .toBe('downloaded ahead of time');
});

test('a document already open in the editor is left alone', async () => {
  const pool = createPool();
  const documentPath = `open-${randomUUID()}`;
  const entry = pool.open(documentPath);
  if (entry?.kind !== 'active') throw new Error('expected active entry');

  await expect(pool.cacheDocumentForOffline(documentPath)).resolves.toBe('skipped');
  expect(pool.entries.get(documentPath)).toBe(entry);
});

test('only one offline download holds a live background subscription at a time', async () => {
  const pool = createPool('account-a', 'server-one', {
    maxSize: 1,
    backgroundSync: true,
  });
  const first = `first-${randomUUID()}`;
  const second = `second-${randomUUID()}`;
  const downloading = pool.cacheDocumentForOffline(first);
  await Promise.resolve();
  expect(pool.entries.get(first)?.provider.isAttached).toBe(true);
  const deferred = pool.cacheDocumentForOffline(second, 200);
  syncFromServer(pool, first, 'first cached page');
  try {
    await expect(deferred).resolves.toBe('deferred');
    await expect(downloading).resolves.toBe('cached');
    expect(pool.entries.has(second)).toBe(false);
  } finally {
    if (pool.entries.has(second)) syncFromServer(pool, second, 'second cached page');
    await Promise.allSettled([downloading, deferred]);
  }
});

test('a download reacquires a background entry released during pending admission', async () => {
  const pool = createPool('account-a', 'server-one', { backgroundSync: true });
  const documentPath = `released-${randomUUID()}`;
  const released = pool.prewarm(documentPath, true);
  const admission = vi
    .spyOn(PendingDocumentSync.prototype, 'reservePendingDrain')
    .mockImplementationOnce(() => {
      pool.close(documentPath);
      return false;
    });
  try {
    const downloading = pool.cacheDocumentForOffline(documentPath, 300);
    const current = pool.entries.get(documentPath);
    const started = current?.kind;
    if (current) syncFromServer(pool, documentPath, 'download after pending acknowledgement');
    const result = await downloading;
    expect(started).toBe('active');
    expect(current).not.toBe(released);
    expect(result).toBe('cached');
  } finally {
    admission.mockRestore();
  }
});

test('a promoted Cloud download releases its subscription after navigation without discarding its cache', async () => {
  const pool = createPool('account-a', 'server-one', { backgroundSync: true });
  const documentPath = `promoted-${randomUUID()}`;
  const downloading = pool.cacheDocumentForOffline(documentPath);
  const entry = pool.open(documentPath);
  if (entry?.kind !== 'active') throw new Error('expected promoted entry');
  pool.setActivityPaths(new Set([documentPath]));
  await Promise.resolve();
  expect(entry.provider.isAttached).toBe(true);
  pool.setActivityPaths(new Set());
  expect(entry.provider.isAttached).toBe(true);
  syncFromServer(pool, documentPath, 'download completed after navigation');
  await expect(downloading).resolves.toBe('cached');
  expect(pool.entries.get(documentPath)).toBe(entry);
  expect(entry.provider.isAttached).toBe(false);
  expect(entry.provider.document.getText('source').toString()).toBe(
    'download completed after navigation',
  );
});

test('a Cloud download retries a retained entry after an incomplete handshake times out', async () => {
  const pool = createPool('account-a', 'server-one', { backgroundSync: true });
  const documentPath = `retry-${randomUUID()}`;
  const first = pool.cacheDocumentForOffline(documentPath, 100);
  const entry = pool.entries.get(documentPath);
  if (entry?.kind !== 'active') throw new Error('expected downloading entry');
  entry.provider.unsyncedChanges = 1;
  await expect(first).resolves.toBe('failed');
  expect(pool.entries.get(documentPath)).toBe(entry);
  expect(entry.provider.isAttached).toBe(false);

  const retry = pool.cacheDocumentForOffline(documentPath, 300);
  const reattached = entry.provider.isAttached;
  syncFromServer(pool, documentPath, 'downloaded after reconnect');
  const result = await retry;
  expect(reattached).toBe(true);
  expect(result).toBe('cached');
  expect(pool.entries.has(documentPath)).toBe(false);
});

test('a document opened in the editor while it downloads stays open after the download', async () => {
  const pool = createPool();
  const documentPath = `opened-${randomUUID()}`;
  const result = pool.cacheDocumentForOffline(documentPath);
  await expect.poll(() => pool.entries.get(documentPath)?.kind).toBe('active');
  const opened = pool.open(documentPath);
  syncFromServer(pool, documentPath, 'opened while downloading');

  await expect(result).resolves.toBe('cached');
  expect(pool.entries.get(documentPath)).toBe(opened);
});

test('a download that never syncs fails and releases its connection', async () => {
  const pool = createPool();
  const documentPath = `stalled-${randomUUID()}`;

  await expect(pool.cacheDocumentForOffline(documentPath, 300)).resolves.toBe('failed');
  expect(pool.entries.has(documentPath)).toBe(false);
  expect(await pool.listLocalCopies()).not.toContain(documentPath);
});

test('a hidden tab puts a background download off instead of skipping it', async () => {
  const pool = createPool();
  const suspended = vi.spyOn(CollaborationLifecycle.prototype, 'isSuspended', 'get');
  suspended.mockReturnValue(true);
  try {
    await expect(pool.cacheDocumentForOffline(`hidden-${randomUUID()}`)).resolves.toBe('deferred');
  } finally {
    suspended.mockRestore();
  }
});

test('a pool without a signed-in account downloads nothing', async () => {
  const pool = new ProviderPool(3, 'ws://localhost:1/collab', {
    storageNamespace: namespace,
  });
  pools.push(pool);

  await expect(pool.cacheDocumentForOffline(`local-${randomUUID()}`)).resolves.toBe('skipped');
  expect(pool.entries.size).toBe(0);
  expect((await pool.listLocalCopies()).size).toBe(0);
});

test('saved copies belonging to another account are not listed', async () => {
  const documentPath = `other-${randomUUID()}`;
  const other = createPool('account-b');
  const result = other.cacheDocumentForOffline(documentPath);
  await expect.poll(() => other.entries.get(documentPath)?.kind).toBe('active');
  syncFromServer(other, documentPath, 'someone else');
  await expect(result).resolves.toBe('cached');
  expect(await other.listLocalCopies()).toContain(documentPath);

  expect(await createPool('account-a').listLocalCopies()).not.toContain(documentPath);
});

test('documents saved by one window stay saved when another window on the brain saves one too', async () => {
  const downloader = createPool();
  const other = createPool();

  async function cacheIn(pool: ProviderPool, documentPath: string) {
    const result = pool.cacheDocumentForOffline(documentPath);
    await expect.poll(() => pool.entries.get(documentPath)?.kind).toBe('active');
    syncFromServer(pool, documentPath, documentPath);
    await expect(result).resolves.toBe('cached');
  }

  const early = `early-${randomUUID()}`;
  await cacheIn(other, early);
  const downloaded = Array.from({ length: 5 }, (_, index) => `downloaded-${index}-${randomUUID()}`);
  for (const documentPath of downloaded) await cacheIn(downloader, documentPath);
  const synced = `synced-${randomUUID()}`;
  await cacheIn(other, synced);

  const fresh = await createPool().listLocalCopies();
  for (const documentPath of [early, ...downloaded, synced]) expect(fresh).toContain(documentPath);
  const seenByOther = await other.listLocalCopies();
  for (const documentPath of downloaded) expect(seenByOther).toContain(documentPath);
});
