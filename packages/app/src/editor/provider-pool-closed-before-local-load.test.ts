import { randomUUID } from 'node:crypto';
import { LINEAGE_EPOCH_KEY } from '@inkeep/openknowledge-core';
import { forceCloseDatabase } from 'fake-indexeddb';
import { afterEach, expect, onTestFinished, test, vi } from 'vitest';
import * as Y from 'yjs';
import { getBrainScopeSignal, switchBrainScope } from '@/lib/brain-scope';
import {
  ClientPersistenceClosedByBrowserError,
  clientPersistenceDbName,
  UNKNOWN_BRANCH_SENTINEL,
} from './client-persistence';
import { ProviderPool } from './provider-pool.test-helper';
import { RecoveryPreservationError } from './recovered-edits';
import { showRecoveryFailure } from './recovered-edits-notice';
import { currentRecoveryFailure, reportRecoveryFailure } from './recovery-failure';
import { cloudBrainScope } from './stored-names.test-helper';
import { __resetSyncPromiseCache } from './sync-promise';

vi.mock('./recovered-edits-notice', () => ({
  showRecoveredEdit: vi.fn(),
  showRecoveryFailure: vi.fn(),
}));

const namespace = 'https://cloud.example.com/projects/closed-before-local-load';
const ACCOUNT = 'account-a';
const pools: ProviderPool[] = [];

type ActiveEntry = Extract<NonNullable<ReturnType<ProviderPool['open']>>, { kind: 'active' }>;
type Observed<T> =
  | { readonly status: 'pending' }
  | { readonly status: 'resolved'; readonly value: T }
  | { readonly status: 'rejected'; readonly reason: unknown };

function createPool() {
  const pool = new ProviderPool(10, 'ws://127.0.0.1:1/collab', {
    accountId: ACCOUNT,
    storageNamespace: namespace,
  });
  pools.push(pool);
  pool.setTabIdentity({ principalId: ACCOUNT, tabSessionId: randomUUID() });
  pool.setExpectedServerInstanceId('server-one');
  return pool;
}

function activeEntry(entry: ReturnType<ProviderPool['open']>): ActiveEntry {
  if (entry?.kind !== 'active') throw new Error('expected an active pool entry');
  return entry;
}

function receivePageFromServer(entry: ActiveEntry, text: string) {
  entry.observerCleanup = () => {};
  entry.provider.document.getMap('lifecycle').set(LINEAGE_EPOCH_KEY, 'lineage-one');
  entry.provider.document.getText('source').insert(0, text);
  entry.provider.unsyncedChanges = 0;
  entry.provider.emit('synced', { state: true });
}

async function saveOnThisDevice(documentPath: string, text: string) {
  const pool = createPool();
  const entry = activeEntry(pool.open(documentPath));
  receivePageFromServer(entry, text);
  await expect.poll(() => entry.persistence).not.toBeNull();
  await entry.persistence?.whenSynced;
  await entry.persistence?.flushFullState();
  pool.dispose();
}

function destroyEditorOnEvict(pool: ProviderPool, documentPath: string, entry: ActiveEntry) {
  pool.onEvict((evicted) => {
    if (evicted !== documentPath) return;
    entry.provider.destroy();
    entry.provider.document.destroy();
  });
}

function localDatabaseName(documentPath: string): string {
  const name = clientPersistenceDbName({
    accountId: ACCOUNT,
    storageScope: cloudBrainScope(ACCOUNT),
    branch: UNKNOWN_BRANCH_SENTINEL,
    serverInstanceId: 'server-one',
    documentPath,
  });
  if (name === undefined) throw new Error('expected a local copy name');
  return name;
}

function openLocalDatabase(documentPath: string): Promise<IDBDatabase> {
  return new Promise<IDBDatabase>((resolve, reject) => {
    const request = indexedDB.open(localDatabaseName(documentPath));
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
}

async function afterLocalCopyWrites(documentPath: string): Promise<void> {
  await new Promise<void>((resolve) => setTimeout(resolve, 0));
  const db = await openLocalDatabase(documentPath);
  await new Promise<void>((resolve, reject) => {
    const tx = db.transaction('updates', 'readwrite');
    tx.oncomplete = () => resolve();
    tx.onabort = () => reject(tx.error);
  }).finally(() => db.close());
}

async function storedText(documentPath: string): Promise<string> {
  const db = await openLocalDatabase(documentPath);
  try {
    const rows = await new Promise<Uint8Array[]>((resolve, reject) => {
      const request = db.transaction('updates').objectStore('updates').getAll();
      request.onsuccess = () => resolve(request.result as Uint8Array[]);
      request.onerror = () => reject(request.error);
    });
    const stored = new Y.Doc();
    try {
      for (const row of rows) Y.applyUpdate(stored, row);
      return stored.getText('source').toString();
    } finally {
      stored.destroy();
    }
  } finally {
    db.close();
  }
}

function failingOpenRequest(): IDBOpenDBRequest {
  const request = {
    error: new DOMException(
      'Internal error opening backing store for indexedDB.open.',
      'UnknownError',
    ),
    onerror: null as ((event: { target: unknown }) => void) | null,
    onsuccess: null,
    onupgradeneeded: null,
    onblocked: null,
  };
  queueMicrotask(() => request.onerror?.({ target: request }));
  return request as unknown as IDBOpenDBRequest;
}

function failLocalDatabaseOpens(documentPath: string): { readonly stop: () => void } {
  const dbName = localDatabaseName(documentPath);
  const realOpen = indexedDB.open.bind(indexedDB);
  const openSpy = vi
    .spyOn(indexedDB, 'open')
    .mockImplementation((name, version) =>
      name === dbName ? failingOpenRequest() : realOpen(name, version),
    );
  onTestFinished(() => openSpy.mockRestore());
  return { stop: () => openSpy.mockRestore() };
}

async function openPageWhoseLocalCopyFailsToOpen(documentPath: string) {
  const pool = createPool();
  const entry = activeEntry(pool.open(documentPath));
  receivePageFromServer(entry, 'Saved line.\n');
  await expect.poll(() => entry.persistence).not.toBeNull();
  await expect(entry.persistence?.whenSynced).rejects.toMatchObject({
    message: expect.stringContaining('Internal error opening backing store'),
  });
  return { pool, entry };
}

function captureLocalDatabaseConnections(documentPath: string): readonly IDBDatabase[] {
  const dbName = localDatabaseName(documentPath);
  const realOpen = indexedDB.open.bind(indexedDB);
  const connections: IDBDatabase[] = [];
  const openSpy = vi.spyOn(indexedDB, 'open').mockImplementation((name, version) => {
    const request = realOpen(name, version);
    if (name === dbName)
      request.addEventListener('success', () => connections.push(request.result));
    return request;
  });
  onTestFinished(() => openSpy.mockRestore());
  return connections;
}

async function openSavedPageWhoseLocalCopyConnectionCloses(
  documentPath: string,
  serverSync: 'received' | 'not-yet',
) {
  await saveOnThisDevice(documentPath, 'Saved line.\n');
  const connections = captureLocalDatabaseConnections(documentPath);
  const pool = createPool();
  const entry = activeEntry(pool.open(documentPath));
  if (serverSync === 'received') receivePageFromServer(entry, 'Saved line.\n');
  await expect.poll(() => entry.persistence).not.toBeNull();
  await expect(entry.persistence?.whenSynced).resolves.toBe('loaded');
  expect(connections).toHaveLength(1);
  await Promise.all(
    connections.map((connection) => {
      const closed = new Promise<void>((resolve) =>
        connection.addEventListener('close', () => resolve(), { once: true }),
      );
      // @ts-expect-error fake-indexeddb 6.2.5 types the parameter as the IDBDatabase constructor, not a connection
      forceCloseDatabase(connection);
      return closed;
    }),
  );
  return { pool, entry };
}

function observe<T>(promise: Promise<T>): { readonly current: Observed<T> } {
  const observed: { current: Observed<T> } = { current: { status: 'pending' } };
  promise.then(
    (value) => {
      observed.current = { status: 'resolved', value };
    },
    (reason: unknown) => {
      observed.current = { status: 'rejected', reason };
    },
  );
  return observed;
}

function pageTooLargeForTheRestartBuffer(): string {
  const restartBufferBytes = 1024 * 1024;
  const line = 'Server line.\n';
  return line.repeat(Math.ceil(restartBufferBytes / line.length) + 1);
}

function captureRecoveryEvents(): (event: string) => Record<string, unknown>[] {
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
  onTestFinished(() => warn.mockRestore());
  return (event) =>
    warn.mock.calls
      .map(([line]: unknown[]) => line)
      .filter(
        (line): line is string => typeof line === 'string' && line.includes(`"event":"${event}"`),
      )
      .map((line) => JSON.parse(line) as Record<string, unknown>);
}

afterEach(() => {
  __resetSyncPromiseCache();
  vi.mocked(showRecoveryFailure).mockClear();
  for (const pool of pools.splice(0)) pool.dispose();
});

test('closing a page with unsent edits before its local copy loads saves them without reporting a failure', async () => {
  const documentPath = `page-${randomUUID()}`;
  await saveOnThisDevice(documentPath, 'Saved line.\n');
  const pool = createPool();
  const entry = activeEntry(pool.open(documentPath));
  destroyEditorOnEvict(pool, documentPath, entry);
  expect(entry.persistence?.synced).toBe(false);

  entry.provider.document.getText('source').insert(0, 'Unsent line.\n');
  pool.close(documentPath);
  await afterLocalCopyWrites(documentPath);

  expect(await storedText(documentPath)).toContain('Unsent line.\n');
  expect(showRecoveryFailure).not.toHaveBeenCalled();
});

test('the navigation save finishes without a failure when a page closes before its local copy loads', async () => {
  const documentPath = `page-${randomUUID()}`;
  await saveOnThisDevice(documentPath, 'Saved line.\n');
  const pool = createPool();
  const entry = activeEntry(pool.open(documentPath));
  destroyEditorOnEvict(pool, documentPath, entry);
  expect(entry.persistence?.synced).toBe(false);

  const saving = observe(pool.prepareForNavigation());
  pool.close(documentPath);
  await afterLocalCopyWrites(documentPath);

  expect(saving.current).toEqual({ status: 'resolved', value: undefined });
});

test('an offline download whose page closes before its local copy loads frees the download slot', async () => {
  const closedPage = `page-${randomUUID()}`;
  const nextPage = `page-${randomUUID()}`;
  await saveOnThisDevice(closedPage, 'Closed page.\n');
  await saveOnThisDevice(nextPage, 'Next page.\n');
  const pool = createPool();
  const closed = activeEntry(pool.prewarm(closedPage, true));
  receivePageFromServer(closed, 'Closed page.\n');
  expect(closed.persistence?.synced).toBe(false);

  const downloading = observe(pool.cacheDocumentForOffline(closedPage));
  pool.close(closedPage);
  await afterLocalCopyWrites(closedPage);

  expect.soft(downloading.current).toMatchObject({ status: 'resolved' });
  receivePageFromServer(activeEntry(pool.prewarm(nextPage, true)), 'Next page.\n');
  expect(await pool.cacheDocumentForOffline(nextPage)).toBe('cached');
});

test('the navigation save finishes for a page with no unsent edits whose local copy could not open', async () => {
  const documentPath = `page-${randomUUID()}`;
  await saveOnThisDevice(documentPath, 'Saved line.\n');
  failLocalDatabaseOpens(documentPath);
  const { pool } = await openPageWhoseLocalCopyFailsToOpen(documentPath);

  await expect(pool.prepareForNavigation()).resolves.toBeUndefined();
});

test('the navigation save fails for a page with unsent edits when its local copy cannot be written', async () => {
  const documentPath = `page-${randomUUID()}`;
  await saveOnThisDevice(documentPath, 'Saved line.\n');
  const opens = failLocalDatabaseOpens(documentPath);
  const { pool, entry } = await openPageWhoseLocalCopyFailsToOpen(documentPath);
  entry.provider.document.getText('source').insert(0, 'Unsent line.\n');
  entry.provider.unsyncedChanges = 1;

  await expect(pool.prepareForNavigation()).rejects.toMatchObject({
    message: expect.stringContaining('Internal error opening backing store'),
  });
  opens.stop();
  pool.dispose();
  await afterLocalCopyWrites(documentPath);
  expect(await storedText(documentPath)).toContain('Unsent line.\n');
});

test('clearing a page with no unsent edits after its local copy failed to open reports no failure', async () => {
  const documentPath = `page-${randomUUID()}`;
  await saveOnThisDevice(documentPath, 'Saved line.\n');
  const opens = failLocalDatabaseOpens(documentPath);
  const { pool } = await openPageWhoseLocalCopyFailsToOpen(documentPath);
  opens.stop();

  await expect(pool.closeAndClearPersistence(documentPath, true)).resolves.toBeUndefined();
  expect(showRecoveryFailure).not.toHaveBeenCalled();
});

test('renaming a page with no unsent edits after its local copy failed to open finishes', async () => {
  const documentPath = `page-${randomUUID()}`;
  await saveOnThisDevice(documentPath, 'Saved line.\n');
  const opens = failLocalDatabaseOpens(documentPath);
  const { pool } = await openPageWhoseLocalCopyFailsToOpen(documentPath);
  opens.stop();

  await expect(
    pool.renameAndClearPersistence(documentPath, `page-${randomUUID()}`),
  ).resolves.toBeUndefined();
  expect(showRecoveryFailure).not.toHaveBeenCalled();
});

test('a synced page too large for the restart buffer, cleared for a server restart before its local copy loads, reports no backfill failure', async () => {
  const documentPath = `page-${randomUUID()}`;
  await saveOnThisDevice(documentPath, 'Saved line.\n');
  const recoveryEvents = captureRecoveryEvents();
  const pool = createPool();
  const entry = activeEntry(pool.open(documentPath));
  const persistence = entry.persistence;
  receivePageFromServer(entry, pageTooLargeForTheRestartBuffer());
  expect(entry.hasSynced).toBe(true);
  expect(persistence?.synced).toBe(false);

  entry.provider.emit('authenticationFailed', { reason: 'server-instance-mismatch' });
  await pool.awaitMismatchSettled();

  await expect(persistence?.whenSynced).resolves.toBe('ended-before-load');
  expect(recoveryEvents('ok-client-cache-epoch-mismatch')).toMatchObject([{ documentPath }]);
  expect(recoveryEvents('ok-client-persistence-attach-failed')).toEqual([]);
  expect((await indexedDB.databases()).map(({ name }) => name)).not.toContain(
    localDatabaseName(documentPath),
  );
});

test('clearing a page with nothing unsent whose stored copy cannot be read keeps the copy without a notice', async () => {
  const documentPath = `page-${randomUUID()}`;
  await saveOnThisDevice(documentPath, 'Saved line.\n');
  const opens = failLocalDatabaseOpens(documentPath);
  const { pool } = await openPageWhoseLocalCopyFailsToOpen(documentPath);
  const recoveryEvents = captureRecoveryEvents();

  await expect(pool.closeAndClearPersistence(documentPath, true)).resolves.toBeUndefined();

  expect(showRecoveryFailure).not.toHaveBeenCalled();
  expect(pool.has(documentPath)).toBe(false);
  expect(recoveryEvents('ok-client-stored-copy-unreadable')).toMatchObject([{ documentPath }]);
  opens.stop();
  expect(await storedText(documentPath)).toBe('Saved line.\n');
});

test('clearing a page with unsent edits whose stored copy cannot be read still warns and keeps the copy', async () => {
  const documentPath = `page-${randomUUID()}`;
  await saveOnThisDevice(documentPath, 'Saved line.\n');
  const opens = failLocalDatabaseOpens(documentPath);
  const { pool, entry } = await openPageWhoseLocalCopyFailsToOpen(documentPath);
  entry.provider.document.getText('source').insert(0, 'Unsent line.\n');
  entry.provider.unsyncedChanges = 1;

  await expect(pool.closeAndClearPersistence(documentPath, true)).rejects.toBeInstanceOf(
    RecoveryPreservationError,
  );

  expect(showRecoveryFailure).toHaveBeenCalled();
  opens.stop();
  expect(await storedText(documentPath)).toBe('Saved line.\n');
  pool.dispose();
  await afterLocalCopyWrites(documentPath);
});

test('clearing a page with nothing unsent whose stored copy cannot be read keeps its earlier recovery failure reported', async () => {
  const documentPath = `page-${randomUUID()}`;
  await saveOnThisDevice(documentPath, 'Saved line.\n');
  const opens = failLocalDatabaseOpens(documentPath);
  const { pool } = await openPageWhoseLocalCopyFailsToOpen(documentPath);
  captureRecoveryEvents();
  onTestFinished(() => switchBrainScope({ brainPath: null }));
  reportRecoveryFailure(documentPath, getBrainScopeSignal());

  await expect(pool.closeAndClearPersistence(documentPath, true)).resolves.toBeUndefined();

  expect(currentRecoveryFailure()).not.toBeNull();
  opens.stop();
});

test('the navigation save finishes for a server-saved page after the browser closes its local copy connection', async () => {
  const documentPath = `page-${randomUUID()}`;
  const { pool } = await openSavedPageWhoseLocalCopyConnectionCloses(documentPath, 'received');

  await expect(pool.prepareForNavigation()).resolves.toBeUndefined();
});

test('the navigation save fails for unsent edits after the browser closes their local copy connection', async () => {
  const documentPath = `page-${randomUUID()}`;
  const { pool, entry } = await openSavedPageWhoseLocalCopyConnectionCloses(
    documentPath,
    'received',
  );
  entry.provider.document.getText('source').insert(0, 'Unsent line.\n');
  entry.provider.unsyncedChanges = 1;

  await expect(pool.prepareForNavigation()).rejects.toBeInstanceOf(
    ClientPersistenceClosedByBrowserError,
  );
});

test('the navigation save fails when a page with unsent edits closes during it and its local copy cannot be written', async () => {
  const documentPath = `page-${randomUUID()}`;
  const { pool, entry } = await openSavedPageWhoseLocalCopyConnectionCloses(
    documentPath,
    'received',
  );
  entry.provider.document.getText('source').insert(0, 'Unsent line.\n');
  entry.provider.unsyncedChanges = 1;

  const saving = pool.prepareForNavigation();
  pool.close(documentPath);

  await expect(saving).rejects.toBeInstanceOf(ClientPersistenceClosedByBrowserError);
});

test('the navigation save fails for a page the server has not confirmed after the browser closes its local copy connection', async () => {
  const documentPath = `page-${randomUUID()}`;
  const { pool, entry } = await openSavedPageWhoseLocalCopyConnectionCloses(
    documentPath,
    'not-yet',
  );
  expect(entry.hasSynced).toBe(false);
  expect(entry.provider.document.getText('source').toString()).toBe('Saved line.\n');
  expect(pool.documentPathsWithPendingEdits()).toEqual([]);

  await expect(pool.prepareForNavigation()).rejects.toBeInstanceOf(
    ClientPersistenceClosedByBrowserError,
  );
});
