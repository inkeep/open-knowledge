import { randomUUID } from 'node:crypto';
import { LINEAGE_EPOCH_KEY } from '@inkeep/openknowledge-core';
import { parseHocuspocusAuthToken } from '@inkeep/openknowledge-server';
import { afterEach, expect, test, vi } from 'vitest';
import { ProviderPool } from './provider-pool.test-helper';
import { readRecoveredEdits } from './recovered-edits';
import { cloudBrainScope } from './stored-names.test-helper';
import { __resetSyncPromiseCache, syncPromise } from './sync-promise';

vi.mock('./recovered-edits-notice', () => ({
  showRecoveredEdit: vi.fn(),
  showRecoveryFailure: vi.fn(),
}));

vi.mock('@/lib/cloud-connection', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/cloud-connection')>()),
  cloudConnection: () => 'offline',
}));

vi.mock('@/lib/cloud-connection-copy', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/cloud-connection-copy')>()),
  isCloudBrain: () => true,
}));

const namespace = 'https://cloud.example.com/projects/offline-open';
const pools: ProviderPool[] = [];

function createPool(serverInstanceId: string | null, accountId = 'account-a') {
  const pool = new ProviderPool(3, 'ws://localhost:1/collab', {
    accountId,
    storageNamespace: namespace,
  });
  pools.push(pool);
  pool.setTabIdentity({ principalId: accountId, tabSessionId: randomUUID() });
  if (serverInstanceId !== null) pool.setExpectedServerInstanceId(serverInstanceId);
  return pool;
}

async function cacheWhileOnline(documentPath: string, text: string) {
  const pool = createPool('server-one');
  const entry = pool.open(documentPath);
  if (entry?.kind !== 'active') throw new Error('expected active entry');
  entry.observerCleanup = () => {};
  entry.provider.document.getMap('lifecycle').set(LINEAGE_EPOCH_KEY, 'lineage-one');
  entry.provider.document.getText('source').insert(0, text);
  entry.provider.unsyncedChanges = 0;
  entry.provider.emit('synced', { state: true });
  await expect.poll(() => entry.persistence).not.toBeNull();
  await entry.persistence?.whenSynced;
  await entry.persistence?.flushFullState();
  pool.dispose();
}

function closeBeforeSync(entry: { provider: { emit: (event: string, data: unknown) => void } }) {
  entry.provider.emit('close', { event: { code: 1006, reason: 'offline', wasClean: false } });
}

afterEach(() => {
  __resetSyncPromiseCache();
  for (const pool of pools.splice(0)) pool.dispose();
});

test('a pool that never reaches the server opens the saved copy and claims its lineage', async () => {
  const documentPath = `offline-${randomUUID()}`;
  await cacheWhileOnline(documentPath, 'saved on this device');

  const offline = createPool(null);
  const entry = offline.open(documentPath);
  if (entry?.kind !== 'active') throw new Error('expected active entry');
  expect(entry.persistence).not.toBeNull();
  expect(parseHocuspocusAuthToken(await entry.provider.getToken())?.expectedDocLineageEpoch).toBe(
    'lineage-one',
  );

  const opened = syncPromise(documentPath, entry.provider);
  closeBeforeSync(entry);
  await expect(opened).resolves.toBeUndefined();
  expect(entry.provider.document.getText('source').toString()).toBe('saved on this device');
});

test('viewing a saved copy offline is not an unsent edit, but typing is', async () => {
  const documentPath = `offline-${randomUUID()}`;
  await cacheWhileOnline(documentPath, 'viewed only');
  const offline = createPool(null);
  const entry = offline.open(documentPath);
  if (entry?.kind !== 'active') throw new Error('expected active entry');
  const opened = syncPromise(documentPath, entry.provider);
  closeBeforeSync(entry);
  await opened;
  const scope = { namespace, accountId: 'account-a', storageScope: cloudBrainScope('account-a') };

  await offline.preservePendingEdits(documentPath);
  expect(await readRecoveredEdits(scope)).toEqual([]);

  entry.provider.document.getText('source').insert(0, 'typed offline, ');
  await offline.preservePendingEdits(documentPath);
  await vi.waitFor(async () =>
    expect((await readRecoveredEdits(scope)).map((edit) => edit.markdown)).toContain(
      'typed offline, viewed only',
    ),
  );
});

test('a saved copy from another account is never opened', async () => {
  const documentPath = `offline-${randomUUID()}`;
  await cacheWhileOnline(documentPath, 'account a only');
  const other = createPool(null, 'account-b');
  const entry = other.open(documentPath);
  if (entry?.kind !== 'active') throw new Error('expected active entry');
  expect(entry.persistence).toBeNull();
  const opened = syncPromise(documentPath, entry.provider);
  closeBeforeSync(entry);
  await expect(opened).rejects.toThrow();
  expect(entry.provider.document.getText('source').toString()).toBe('');
});

test('a document never opened on this device is not available offline', async () => {
  const offline = createPool(null);
  const documentPath = `offline-${randomUUID()}`;
  const entry = offline.open(documentPath);
  if (entry?.kind !== 'active') throw new Error('expected active entry');
  expect(entry.persistence).toBeNull();
  const opened = syncPromise(documentPath, entry.provider);
  closeBeforeSync(entry);
  await expect(opened).rejects.toThrow();
});
