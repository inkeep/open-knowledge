import { MessageType } from '@hocuspocus/provider';
import { LINEAGE_EPOCH_KEY } from '@inkeep/openknowledge-core';
import {
  createEncoder,
  toUint8Array,
  writeVarString,
  writeVarUint,
  writeVarUint8Array,
} from 'lib0/encoding';
import { afterEach, expect, test, vi } from 'vitest';
import { messageYjsSyncStep2 } from 'y-protocols/sync';
import * as Y from 'yjs';
import { clientPersistenceDbName, UNKNOWN_BRANCH_SENTINEL } from './client-persistence';
import { ProviderPool } from './provider-pool.test-helper';
import { readRecoveredEdits } from './recovered-edits';
import { showRecoveredEdit } from './recovered-edits-notice';
import { cloudBrainScope } from './stored-names.test-helper';
import { __resetSyncPromiseCache, syncPromise } from './sync-promise';

vi.mock('./recovered-edits-notice', () => ({
  showRecoveredEdit: vi.fn(),
  showRecoveryFailure: vi.fn(),
}));

vi.mock('@/lib/cloud-connection-copy', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/cloud-connection-copy')>()),
  isCloudBrain: () => true,
}));

const namespace = 'https://cloud.example.com/projects/offline-copy';
const ACCOUNT = 'account-a';
const SERVER_INSTANCE = 'server-one';
const PAGE = '# Saved page\n\nParagraph one.\n\nParagraph two.\n';
const pools: ProviderPool[] = [];

type ActiveEntry = Extract<NonNullable<ReturnType<ProviderPool['open']>>, { kind: 'active' }>;

function localDatabaseName(documentPath: string): string {
  return (
    clientPersistenceDbName({
      accountId: ACCOUNT,
      storageScope: cloudBrainScope(ACCOUNT),
      branch: UNKNOWN_BRANCH_SENTINEL,
      serverInstanceId: SERVER_INSTANCE,
      documentPath,
    }) ?? expect.unreachable('a Cloud brain names its copies')
  );
}

async function holdDatabaseCreation(name: string): Promise<() => Promise<void>> {
  let released = false;
  const creating = Promise.withResolvers<void>();
  const opened = new Promise<IDBDatabase>((resolve, reject) => {
    const request = indexedDB.open(name, 1);
    request.onupgradeneeded = () => {
      const updates = request.result.createObjectStore('updates', { autoIncrement: true });
      request.result.createObjectStore('custom');
      const keepCreating = () => {
        if (!released) updates.count().onsuccess = keepCreating;
      };
      keepCreating();
      creating.resolve();
    };
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
  await creating.promise;
  return async () => {
    released = true;
    (await opened).close();
  };
}

function createPool(serverInstanceId: string | null) {
  const pool = new ProviderPool(10, 'ws://127.0.0.1:1/collab', {
    accountId: ACCOUNT,
    storageNamespace: namespace,
    ...(serverInstanceId === null ? {} : { peekStoredLineageEpoch: async () => null }),
  });
  pools.push(pool);
  pool.setTabIdentity({ principalId: ACCOUNT, tabSessionId: crypto.randomUUID() });
  if (serverInstanceId !== null) pool.setExpectedServerInstanceId(serverInstanceId);
  return pool;
}

function activeEntry(entry: ReturnType<ProviderPool['open']>): ActiveEntry {
  if (entry?.kind !== 'active') throw new Error('expected an active pool entry');
  return entry;
}

function receivePageFromServer(entry: ActiveEntry) {
  entry.observerCleanup = () => {};
  entry.provider.document.getMap('lifecycle').set(LINEAGE_EPOCH_KEY, 'lineage-one');
  entry.provider.document.getText('source').insert(0, PAGE);
  entry.provider.unsyncedChanges = 0;
  entry.provider.emit('synced', { state: true });
}

function receivePageFrameFromServer(entry: ActiveEntry, documentPath: string) {
  entry.observerCleanup = () => {};
  const server = new Y.Doc();
  server.getMap('lifecycle').set(LINEAGE_EPOCH_KEY, 'lineage-one');
  server.getText('source').insert(0, PAGE);
  const encoder = createEncoder();
  writeVarString(encoder, documentPath);
  writeVarUint(encoder, MessageType.Sync);
  writeVarUint(encoder, messageYjsSyncStep2);
  writeVarUint8Array(encoder, Y.encodeStateAsUpdate(server));
  server.destroy();
  entry.provider.onMessage(new MessageEvent('message', { data: toUint8Array(encoder).buffer }));
  entry.provider.unsyncedChanges = 0;
  if (!entry.hasSynced) entry.provider.emit('synced', { state: true });
}

async function closeBeforeLocalCopyIsCreated(edit?: string) {
  const documentPath = `page-${crypto.randomUUID()}`;
  const releaseDatabase = await holdDatabaseCreation(localDatabaseName(documentPath));
  const online = createPool(SERVER_INSTANCE);
  try {
    const viewed = activeEntry(online.open(documentPath));
    online.onEvict((evicted) => {
      if (evicted === documentPath) viewed.provider.document.destroy();
    });
    expect(viewed.persistence).toBeNull();
    receivePageFrameFromServer(viewed, documentPath);
    await vi.waitFor(() => expect(viewed.persistence).not.toBeNull());
    expect(viewed.persistence?.synced).toBe(false);
    expect(viewed.provider.document.getText('source').toString()).toBe(PAGE);
    if (edit !== undefined) {
      viewed.provider.document.getText('source').insert(0, edit);
      expect(viewed.provider.unsyncedChanges).toBeGreaterThan(0);
    }
    online.close(documentPath);
  } finally {
    await releaseDatabase();
  }
  await vi.waitFor(async () => expect(await storedUpdateCount(documentPath)).toBeGreaterThan(0));
  return { online, documentPath };
}

async function recoveredMarkdown(documentPath: string): Promise<string[]> {
  return (
    await readRecoveredEdits({
      namespace,
      accountId: ACCOUNT,
      storageScope: cloudBrainScope(ACCOUNT),
    })
  )
    .filter((edit) => edit.documentPath === documentPath)
    .map((edit) => edit.markdown);
}

async function storedUpdateCount(documentPath: string): Promise<number> {
  const db = await new Promise<IDBDatabase>((resolve, reject) => {
    const request = indexedDB.open(localDatabaseName(documentPath));
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
  try {
    if (!db.objectStoreNames.contains('updates')) return 0;
    return await new Promise<number>((resolve, reject) => {
      const request = db.transaction('updates').objectStore('updates').count();
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error);
    });
  } finally {
    db.close();
  }
}

afterEach(() => {
  __resetSyncPromiseCache();
  for (const pool of pools.splice(0)) pool.dispose();
});

test('a page closed while this device was still creating its local copy opens offline', async () => {
  const documentPath = `page-${crypto.randomUUID()}`;
  const releaseDatabase = await holdDatabaseCreation(localDatabaseName(documentPath));
  const online = createPool(SERVER_INSTANCE);
  try {
    const viewed = activeEntry(online.open(documentPath));
    online.onEvict((evicted) => {
      if (evicted === documentPath) viewed.provider.document.destroy();
    });
    expect(viewed.persistence).toBeNull();
    receivePageFromServer(viewed);
    await vi.waitFor(() => expect(viewed.persistence).not.toBeNull());
    expect(viewed.persistence?.synced).toBe(false);

    online.close(documentPath);
  } finally {
    await releaseDatabase();
  }
  await storedUpdateCount(documentPath);

  const offline = createPool(null);
  expect(await offline.listLocalCopies()).toContain(documentPath);
  const reopened = activeEntry(offline.open(documentPath));
  const opened = syncPromise(documentPath, reopened.provider);
  reopened.provider.emit('close', { event: { code: 1006, reason: 'offline', wasClean: false } });

  await expect(opened).resolves.toBeUndefined();
  expect(reopened.provider.document.getText('source').toString()).toBe(PAGE);
  expect(await storedUpdateCount(documentPath)).toBeGreaterThan(0);
});

test('clearing a page that was only viewed before its local copy existed saves no recovered edit', async () => {
  const { online, documentPath } = await closeBeforeLocalCopyIsCreated();

  await online.closeAndClearPersistence(documentPath);

  expect(await recoveredMarkdown(documentPath)).toEqual([]);
  expect(showRecoveredEdit).not.toHaveBeenCalledWith(
    expect.anything(),
    expect.objectContaining({ documentPath }),
  );
});

test('clearing a page edited before its local copy existed still saves the unsent edit', async () => {
  const { online, documentPath } = await closeBeforeLocalCopyIsCreated('Unsent line.\n\n');

  await online.closeAndClearPersistence(documentPath);

  expect(await recoveredMarkdown(documentPath)).toEqual([`Unsent line.\n\n${PAGE}`]);
  expect(showRecoveredEdit).toHaveBeenCalledWith(
    expect.anything(),
    expect.objectContaining({ documentPath, markdown: `Unsent line.\n\n${PAGE}` }),
  );
});
