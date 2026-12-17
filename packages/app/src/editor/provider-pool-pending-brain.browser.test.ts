import { MessageType } from '@hocuspocus/provider';
import { LINEAGE_EPOCH_KEY } from '@inkeep/openknowledge-core';
import { parseCloudServer } from '@inkeep/openknowledge-core/names';
import {
  createEncoder,
  toUint8Array,
  writeVarString,
  writeVarUint,
  writeVarUint8Array,
} from 'lib0/encoding';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { messageYjsSyncStep2 } from 'y-protocols/sync';
import * as Y from 'yjs';
import { installClients } from '@/lib/data/clients/installed-clients';
import { createWebClients } from '@/lib/data/clients/web-clients';
import { listPendingWriting } from '@/lib/pending-brain-recovery';
import { writeAccountBoundCopy } from './account-bound-copy-io';
import { clientPersistenceDbName, UNKNOWN_BRANCH_SENTINEL } from './client-persistence';
import {
  markPendingDocuments,
  movePendingDocumentRecord,
  pendingDocumentsRecord,
} from './pending-document-sync';
import {
  announceDraftChange,
  beginPendingDraftDiscard,
  beginPendingDraftMove,
  draftsInPendingMoves,
  notePendingDraftCopied,
  PendingDraftCopyKeptError,
  PendingDraftMoveUnrecordedError,
  recordsPendingDraftMoves,
  withPendingDrafts,
} from './pending-draft-moves';
import { ProviderPool } from './provider-pool.test-helper';
import { readRecoveredEdits } from './recovered-edits';
import { cloudBrainScope, TEST_CLOUD_SERVER } from './stored-names.test-helper';
import { __resetSyncPromiseCache, PreSyncDisconnectError, syncPromise } from './sync-promise';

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

const ACCOUNT = 'account-a';
const WRITING = 'Written before setup finished';
const pools: ProviderPool[] = [];

type ActiveEntry = Extract<NonNullable<ReturnType<ProviderPool['open']>>, { kind: 'active' }>;

function newBrain(): string {
  return crypto.randomUUID();
}

function draftScope(brain: string) {
  return { accountId: ACCOUNT, storageScope: cloudBrainScope(ACCOUNT, brain) };
}

function brainName(brain: string, base: string): string {
  return `ok@${encodeURIComponent(TEST_CLOUD_SERVER)}/a/${ACCOUNT}/b/${brain}:${base}`;
}

function syncRecord(brain: string) {
  return pendingDocumentsRecord(cloudBrainScope(ACCOUNT, brain), UNKNOWN_BRANCH_SENTINEL);
}

function announced(brain: string, base: string): StorageEvent {
  const key = brainName(brain, base);
  return new StorageEvent('storage', {
    key,
    newValue: window.localStorage.getItem(key),
    storageArea: window.localStorage,
  });
}

function createPool(
  namespace: string,
  pendingBrains: ReadonlySet<string>,
  {
    serverKnown = false,
    clearDataTimeoutMs,
  }: { serverKnown?: boolean; clearDataTimeoutMs?: number } = {},
) {
  const pool = new ProviderPool(10, 'ws://127.0.0.1:1/collab', {
    ...(clearDataTimeoutMs === undefined ? {} : { clearDataTimeoutMs }),
    accountId: ACCOUNT,
    storageNamespace: namespace,
    storageScope: cloudBrainScope(ACCOUNT, namespace),
    backgroundSync: true,
    isPendingBrain: (brain) => pendingBrains.has(brain),
  });
  pools.push(pool);
  pool.setTabIdentity({ principalId: ACCOUNT, tabSessionId: crypto.randomUUID() });
  if (serverKnown) pool.setExpectedServerInstanceId('server-one');
  else pool.session.withdrawIdentity();
  return pool;
}

function activeEntry(entry: ReturnType<ProviderPool['open']>): ActiveEntry {
  if (entry?.kind !== 'active') throw new Error('expected an active pool entry');
  return entry;
}

function write(entry: ActiveEntry, text: string) {
  const paragraph = new Y.XmlElement('paragraph');
  paragraph.insert(0, [new Y.XmlText(text)]);
  entry.provider.document.getXmlFragment('default').insert(0, [paragraph]);
}

function writtenText(entry: ActiveEntry): string {
  return entry.provider.document.getXmlFragment('default').toDOM().textContent ?? '';
}

function localDatabaseName(namespace: string, documentPath: string): string {
  return (
    clientPersistenceDbName({
      ...draftScope(namespace),
      branch: UNKNOWN_BRANCH_SENTINEL,
      serverInstanceId: '',
      documentPath,
    }) ?? expect.unreachable('a Cloud brain names its copies')
  );
}

interface StoredCopy {
  readonly text: string;
  readonly lineage: unknown;
}

async function storedText(namespace: string, documentPath: string): Promise<string> {
  return (await storedCopy(namespace, documentPath)).text;
}

async function storedCopy(namespace: string, documentPath: string): Promise<StoredCopy> {
  const name = localDatabaseName(namespace, documentPath);
  if (!(await indexedDB.databases()).some((database) => database.name === name))
    return { text: '', lineage: undefined };
  const db = await new Promise<IDBDatabase>((resolve, reject) => {
    const request = indexedDB.open(name);
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
  try {
    if (!db.objectStoreNames.contains('updates')) return { text: '', lineage: undefined };
    const rows = await new Promise<Uint8Array[]>((resolve, reject) => {
      const request = db.transaction('updates').objectStore('updates').getAll();
      request.onsuccess = () => resolve(request.result as Uint8Array[]);
      request.onerror = () => reject(request.error);
    });
    const doc = new Y.Doc();
    for (const row of rows) Y.applyUpdate(doc, row);
    const copy = {
      text: doc.getXmlFragment('default').toDOM().textContent ?? '',
      lineage: doc.getMap('lifecycle').get(LINEAGE_EPOCH_KEY),
    };
    doc.destroy();
    return copy;
  } finally {
    db.close();
  }
}

async function storedState(namespace: string, documentPath: string): Promise<Uint8Array | null> {
  const name = localDatabaseName(namespace, documentPath);
  if (!(await indexedDB.databases()).some((database) => database.name === name)) return null;
  const db = await new Promise<IDBDatabase>((resolve, reject) => {
    const request = indexedDB.open(name);
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
  try {
    const rows = await new Promise<Uint8Array[]>((resolve, reject) => {
      const request = db.transaction('updates').objectStore('updates').getAll();
      request.onsuccess = () => resolve(request.result as Uint8Array[]);
      request.onerror = () => reject(request.error);
    });
    const doc = new Y.Doc();
    for (const row of rows) Y.applyUpdate(doc, row);
    const state = Y.encodeStateAsUpdate(doc);
    doc.destroy();
    return state;
  } finally {
    db.close();
  }
}

async function hasLocalDatabase(namespace: string, documentPath: string): Promise<boolean> {
  const name = localDatabaseName(namespace, documentPath);
  return (await indexedDB.databases()).some((database) => database.name === name);
}

function syncRecordNames(namespace: string): string[] {
  const key = brainName(namespace, `pending-documents-v1:${UNKNOWN_BRANCH_SENTINEL}`);
  return Object.keys(JSON.parse(window.localStorage.getItem(key) ?? '{}')).sort();
}

async function writeWhilePending(namespace: string, documentPath: string) {
  const pool = createPool(namespace, new Set([namespace]));
  const entry = activeEntry(pool.open(documentPath));
  await syncPromise(documentPath, entry.provider);
  write(entry, WRITING);
  await vi.waitFor(async () => expect(await storedText(namespace, documentPath)).toBe(WRITING));
  pool.dispose();
  __resetSyncPromiseCache();
}

function receiveFromServer(entry: ActiveEntry, documentPath: string) {
  entry.observerCleanup = () => {};
  const server = new Y.Doc();
  Y.applyUpdate(server, Y.encodeStateAsUpdate(entry.provider.document));
  server.getMap('lifecycle').set(LINEAGE_EPOCH_KEY, 'lineage-minted-by-server');
  const encoder = createEncoder();
  writeVarString(encoder, documentPath);
  writeVarUint(encoder, MessageType.Sync);
  writeVarUint(encoder, messageYjsSyncStep2);
  writeVarUint8Array(encoder, Y.encodeStateAsUpdate(server));
  server.destroy();
  entry.provider.onMessage(new MessageEvent('message', { data: toUint8Array(encoder).buffer }));
  entry.provider.unsyncedChanges = 0;
  entry.provider.emit('synced', { state: true });
}

beforeEach(() => {
  installClients(
    createWebClients({
      cloudServer: parseCloudServer(TEST_CLOUD_SERVER) ?? expect.unreachable('the server parses'),
      onSignedIn: () => {},
    }),
  );
});

afterEach(() => {
  vi.restoreAllMocks();
  __resetSyncPromiseCache();
  for (const pool of pools.splice(0)) pool.dispose();
  window.localStorage.clear();
});

test('a page never synced opens from this device without the server while its Brain is being set up', async () => {
  const brain = newBrain();
  const documentPath = `page-${crypto.randomUUID()}`;
  const pool = createPool(brain, new Set([brain]));

  const entry = activeEntry(pool.open(documentPath));

  await expect(syncPromise(documentPath, entry.provider)).resolves.toBeUndefined();
  write(entry, WRITING);
  await vi.waitFor(async () => expect(await storedText(brain, documentPath)).toBe(WRITING));
});

test('writing in a Brain being set up survives a reload and still waits to sync', async () => {
  const brain = newBrain();
  const documentPath = `page-${crypto.randomUUID()}`;
  await writeWhilePending(brain, documentPath);

  const reloaded = createPool(brain, new Set([brain]));
  const entry = activeEntry(reloaded.open(documentPath));

  await expect(syncPromise(documentPath, entry.provider)).resolves.toBeUndefined();
  expect(writtenText(entry)).toBe(WRITING);
  expect(reloaded.documentPathsWithPendingEdits()).toContain(documentPath);
  expect(reloaded.hasUnsavedWork()).toBe(true);
});

test('clearing a reloaded page of a Brain being set up keeps its writing as a recovered edit', async () => {
  const brain = newBrain();
  const documentPath = `page-${crypto.randomUUID()}`;
  await writeWhilePending(brain, documentPath);
  const reloaded = createPool(brain, new Set([brain]));
  const entry = activeEntry(reloaded.open(documentPath));
  await syncPromise(documentPath, entry.provider);
  expect(writtenText(entry)).toBe(WRITING);

  await reloaded.closeAndClearPersistence(documentPath);

  const recovered = (await readRecoveredEdits({ namespace: brain, ...draftScope(brain) })).filter(
    (edit) => edit.documentPath === documentPath,
  );
  expect(recovered.map((edit) => edit.markdown.trim())).toEqual([WRITING]);
});

test('a page never synced still needs the server when its own Brain is not being set up', async () => {
  const brain = newBrain();
  const documentPath = `page-${crypto.randomUUID()}`;
  const pool = createPool(brain, new Set([newBrain()]));

  const entry = activeEntry(pool.open(documentPath));

  expect(entry.persistence).toBeNull();
  await expect(syncPromise(documentPath, entry.provider)).rejects.toBeInstanceOf(
    PreSyncDisconnectError,
  );
});

test('once the Brain is ready, its first sync keeps the writing stored on this device', async () => {
  const brain = newBrain();
  const documentPath = `page-${crypto.randomUUID()}`;
  const pool = createPool(brain, new Set([brain]));
  const entry = activeEntry(pool.open(documentPath));
  await syncPromise(documentPath, entry.provider);
  write(entry, WRITING);
  await vi.waitFor(async () => expect(await storedText(brain, documentPath)).toBe(WRITING));

  receiveFromServer(entry, documentPath);

  await vi.waitFor(async () =>
    expect(await storedCopy(brain, documentPath)).toEqual({
      text: WRITING,
      lineage: 'lineage-minted-by-server',
    }),
  );
  expect(pool.peek(documentPath)).toBe(entry);
  expect(writtenText(entry)).toBe(WRITING);
});

test('once the Brain is ready, a reload adopts the writing stored on this device without its pending record', async () => {
  const brain = newBrain();
  const documentPath = `page-${crypto.randomUUID()}`;
  await writeWhilePending(brain, documentPath);

  const ready = createPool(brain, new Set(), { serverKnown: true });
  const entry = activeEntry(ready.open(documentPath));

  await vi.waitFor(() => expect(entry.persistence).not.toBeNull());
  await vi.waitFor(() => expect(writtenText(entry)).toBe(WRITING));
  expect(await storedText(brain, documentPath)).toBe(WRITING);
});

test('a page this device has synced keeps the usual rule for opening without the server while its Brain is being set up', async () => {
  const brain = newBrain();
  const documentPath = `page-${crypto.randomUUID()}`;
  const viewed = createPool(brain, new Set(), { serverKnown: true });
  const entry = activeEntry(viewed.open(documentPath));
  viewed.setActive(documentPath);
  receiveFromServer(entry, documentPath);
  expect(entry.hasSynced).toBe(true);
  viewed.dispose();
  __resetSyncPromiseCache();

  const reloaded = createPool(brain, new Set([brain]));
  const reopened = activeEntry(reloaded.open(documentPath));

  await expect(syncPromise(documentPath, reopened.provider)).rejects.toBeInstanceOf(
    PreSyncDisconnectError,
  );
});

test('renaming a draft while its Brain is being set up moves its saved writing byte for byte and its sync record to the new name only', async () => {
  const brain = newBrain();
  const pool = createPool(brain, new Set([brain]));
  const entry = activeEntry(pool.open('untitled'));
  await syncPromise('untitled', entry.provider);
  write(entry, WRITING);
  entry.provider.document.getMap('lifecycle').set(LINEAGE_EPOCH_KEY, 'lineage-of-the-draft');
  await vi.waitFor(async () => expect(await storedText(brain, 'untitled')).toBe(WRITING));
  await vi.waitFor(() => expect(syncRecordNames(brain)).toEqual(['untitled']));
  const before = Y.encodeStateAsUpdate(entry.provider.document);
  const recordsAtRetarget: string[][] = [];
  const targetsAtRetarget: Promise<Uint8Array | null>[] = [];

  await pool.renamePendingDraft('untitled', 'ideas', () => {
    recordsAtRetarget.push(syncRecordNames(brain));
    targetsAtRetarget.push(storedState(brain, 'ideas'));
  });

  expect(await storedState(brain, 'ideas')).toEqual(before);
  expect(await storedCopy(brain, 'ideas')).toEqual({
    text: WRITING,
    lineage: 'lineage-of-the-draft',
  });
  expect(await hasLocalDatabase(brain, 'untitled')).toBe(false);
  expect(syncRecordNames(brain)).toEqual(['ideas']);
  expect(pool.documentPathsWithPendingEdits()).toEqual(['ideas']);
  expect(recordsAtRetarget).toEqual([['ideas']]);
  expect(await Promise.all(targetsAtRetarget)).toEqual([before]);
  const reopened = activeEntry(pool.open('ideas'));
  await syncPromise('ideas', reopened.provider);
  expect(writtenText(reopened)).toBe(WRITING);
});

test('renaming a draft that is not open moves the copy saved on this device', async () => {
  const brain = newBrain();
  await writeWhilePending(brain, 'untitled');
  const pool = createPool(brain, new Set([brain]));

  await pool.renamePendingDraft('untitled', 'Untitled', () => {});

  expect(await storedText(brain, 'Untitled')).toBe(WRITING);
  expect(await hasLocalDatabase(brain, 'untitled')).toBe(false);
  expect(syncRecordNames(brain)).toEqual(['Untitled']);
});

test('deleting a draft while its Brain is being set up leaves no copy, no sync record and no recovered edit', async () => {
  const brain = newBrain();
  const pool = createPool(brain, new Set([brain]));
  const entry = activeEntry(pool.open('untitled'));
  await syncPromise('untitled', entry.provider);
  write(entry, WRITING);
  await vi.waitFor(async () => expect(await storedText(brain, 'untitled')).toBe(WRITING));
  await vi.waitFor(() => expect(syncRecordNames(brain)).toEqual(['untitled']));

  await pool.discardPendingDraft('untitled');

  expect(await hasLocalDatabase(brain, 'untitled')).toBe(false);
  expect(syncRecordNames(brain)).toEqual([]);
  expect(pool.documentPathsWithPendingEdits()).toEqual([]);
  expect(pool.peek('untitled')).toBeNull();
  const recovered = (await readRecoveredEdits({ namespace: brain, ...draftScope(brain) })).filter(
    (edit) => edit.documentPath === 'untitled',
  );
  expect(recovered).toEqual([]);
});

async function cutOffRename(brain: string, phase: 'started' | 'copied'): Promise<void> {
  await writeWhilePending(brain, 'untitled');
  const scope = draftScope(brain);
  const move = {
    branch: UNKNOWN_BRANCH_SENTINEL,
    fromDocumentPath: 'untitled',
    toDocumentPath: 'ideas',
  };
  const written = await storedState(brain, 'untitled');
  if (written === null) throw new Error('expected the draft to be stored');
  beginPendingDraftMove(scope, move);
  await writeAccountBoundCopy(
    { ...scope, branch: UNKNOWN_BRANCH_SENTINEL, documentPath: 'ideas' },
    written,
  );
  movePendingDocumentRecord(syncRecord(brain), 'untitled', 'ideas');
  if (phase === 'copied') notePendingDraftCopied(scope, move);
  expect(await hasLocalDatabase(brain, 'untitled')).toBe(true);
  expect(await hasLocalDatabase(brain, 'ideas')).toBe(true);
}

test('a rename cut off after its new copy was complete is finished the first time its Brain is opened after it became ready', async () => {
  const brain = newBrain();
  await cutOffRename(brain, 'copied');

  createPool(brain, new Set(), { serverKnown: true });

  await vi.waitFor(() => expect(recordsPendingDraftMoves(draftScope(brain))).toBe(false));
  expect(await hasLocalDatabase(brain, 'untitled')).toBe(false);
  expect(await storedText(brain, 'ideas')).toBe(WRITING);
  expect(syncRecordNames(brain)).toEqual(['ideas']);
});

test('a rename cut off before its new copy was complete is undone the first time its Brain is opened', async () => {
  const brain = newBrain();
  await cutOffRename(brain, 'started');

  createPool(brain, new Set([brain]));

  await vi.waitFor(() => expect(recordsPendingDraftMoves(draftScope(brain))).toBe(false));
  expect(await hasLocalDatabase(brain, 'ideas')).toBe(false);
  expect(await storedText(brain, 'untitled')).toBe(WRITING);
  expect(syncRecordNames(brain)).toEqual(['untitled']);
});

function refuseWrite(keyPart: string, nth: number): void {
  let seen = 0;
  const setItem = Storage.prototype.setItem;
  vi.spyOn(Storage.prototype, 'setItem').mockImplementation(function (
    this: Storage,
    key: string,
    value: string,
  ) {
    if (key.includes(keyPart) && ++seen === nth)
      throw new DOMException('the device refused the write', 'QuotaExceededError');
    setItem.call(this, key, value);
  });
}

async function holdOpen(namespace: string, documentPath: string): Promise<IDBDatabase> {
  return new Promise<IDBDatabase>((resolve, reject) => {
    const request = indexedDB.open(localDatabaseName(namespace, documentPath));
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
}

function withStorageListeners(create: () => ProviderPool) {
  const listeners: Array<(event?: Event) => void> = [];
  const add = globalThis.addEventListener.bind(globalThis);
  const spy = vi
    .spyOn(globalThis, 'addEventListener')
    .mockImplementation((type: string, listener, options) => {
      if (type === 'storage' && typeof listener === 'function') listeners.push(listener);
      add(type, listener, options);
    });
  try {
    return { pool: create(), listeners };
  } finally {
    spy.mockRestore();
  }
}

test('a draft move whose completed copy cannot be recorded is undone, leaving the old name to sync', async () => {
  const brain = newBrain();
  await writeWhilePending(brain, 'untitled');
  refuseWrite(':pending-draft-moves-v1', 2);
  const pool = createPool(brain, new Set([brain]));
  const retargets: string[] = [];

  await expect(
    pool.renamePendingDraft('untitled', 'ideas', () => retargets.push('ideas')),
  ).rejects.toBeInstanceOf(PendingDraftMoveUnrecordedError);

  expect(retargets).toEqual([]);
  expect(await hasLocalDatabase(brain, 'ideas')).toBe(false);
  expect(await storedText(brain, 'untitled')).toBe(WRITING);
  expect(syncRecordNames(brain)).toEqual(['untitled']);
  expect(recordsPendingDraftMoves(draftScope(brain))).toBe(false);
});

test('a renamed draft whose old copy cannot be cleared says so and keeps both names taken, syncs under its new name, and the move is finished in the same session once the old copy can be cleared', async () => {
  const brain = newBrain();
  const scope = draftScope(brain);
  await writeWhilePending(brain, 'untitled');
  const pool = createPool(brain, new Set([brain]), { clearDataTimeoutMs: 300 });
  const held = await holdOpen(brain, 'untitled');

  await expect(pool.renamePendingDraft('untitled', 'ideas', () => {})).rejects.toBeInstanceOf(
    PendingDraftCopyKeptError,
  );

  expect(await storedText(brain, 'ideas')).toBe(WRITING);
  expect(syncRecordNames(brain)).toEqual(['ideas']);
  expect([...draftsInPendingMoves(scope)].sort()).toEqual(['ideas', 'untitled']);
  pool.setExpectedServerInstanceId('server-one');
  await vi.waitFor(() => expect(pool.peek('ideas')).not.toBeNull());
  await vi.waitFor(() => expect(writtenText(activeEntry(pool.peek('ideas')))).toBe(WRITING));
  expect([...draftsInPendingMoves(scope)].sort()).toEqual(['ideas', 'untitled']);
  held.close();
  await vi.waitFor(() => expect(recordsPendingDraftMoves(scope)).toBe(false));
  expect(await hasLocalDatabase(brain, 'untitled')).toBe(false);
  expect(syncRecordNames(brain)).toEqual(['ideas']);
});

test('a deleted draft whose copy cannot be cleared at once no longer syncs or is listed as writing, and its copy is cleared in the same session once it can be', async () => {
  const brain = newBrain();
  const scope = draftScope(brain);
  await writeWhilePending(brain, 'untitled');
  const pool = createPool(brain, new Set([brain]), { clearDataTimeoutMs: 300 });
  const held = await holdOpen(brain, 'untitled');

  await expect(pool.discardPendingDraft('untitled')).rejects.toBeInstanceOf(
    PendingDraftCopyKeptError,
  );

  expect(syncRecordNames(brain)).toEqual([]);
  expect(await hasLocalDatabase(brain, 'untitled')).toBe(true);
  expect(await listPendingWriting(ACCOUNT, brain)).toEqual([]);
  held.close();
  await vi.waitFor(async () => expect(await hasLocalDatabase(brain, 'untitled')).toBe(false));
  await vi.waitFor(() => expect(recordsPendingDraftMoves(scope)).toBe(false));
});

test.each([
  {
    change: 'a rename cut off before its new copy was complete',
    held: 'ideas',
    leave: (brain: string) => cutOffRename(brain, 'started'),
  },
  {
    change: 'a rename whose old copy is still to be cleared',
    held: 'untitled',
    leave: async (brain: string, pool: ProviderPool) => {
      await cutOffRename(brain, 'copied');
      const renamed = activeEntry(pool.open('ideas'));
      pool.setActive('ideas');
      await syncPromise('ideas', renamed.provider);
      write(renamed, ' and more under the new name');
      markPendingDocuments(syncRecord(brain), ['untitled']);
    },
  },
  {
    change: 'a deletion whose copy is still to be cleared',
    held: 'untitled',
    leave: async (brain: string) => {
      await writeWhilePending(brain, 'untitled');
      beginPendingDraftDiscard(draftScope(brain), {
        branch: UNKNOWN_BRANCH_SENTINEL,
        documentPath: 'untitled',
      });
    },
  },
])(
  'while $change waits to be settled, the draft name it holds does not sync once its Brain is ready, and the next draft does',
  async ({ held, leave }) => {
    const brain = newBrain();
    const pool = createPool(brain, new Set([brain]));
    await leave(brain, pool);
    markPendingDocuments(syncRecord(brain), ['notes']);
    expect(syncRecordNames(brain)).toContain(held);

    pool.setExpectedServerInstanceId('server-one');

    await vi.waitFor(() => expect(pool.peek('notes')).not.toBeNull());
    expect(pool.peek(held)).toBeNull();
  },
);

test('a draft move left behind by a tab that went away is settled by another open tab once the drafts lock is free', async () => {
  const brain = newBrain();
  const scope = draftScope(brain);
  await writeWhilePending(brain, 'untitled');
  const written = await storedState(brain, 'untitled');
  if (written === null) throw new Error('expected the draft to be stored');
  createPool(brain, new Set([brain]));
  const move = {
    branch: UNKNOWN_BRANCH_SENTINEL,
    fromDocumentPath: 'untitled',
    toDocumentPath: 'ideas',
  };
  const tabGone = Promise.withResolvers<void>();
  const movedInGoneTab = Promise.withResolvers<void>();

  const goneTab = withPendingDrafts(scope, async () => {
    beginPendingDraftMove(scope, move);
    window.dispatchEvent(announced(brain, 'pending-draft-moves-v1'));
    await writeAccountBoundCopy(
      { ...scope, branch: UNKNOWN_BRANCH_SENTINEL, documentPath: 'ideas' },
      written,
    );
    movePendingDocumentRecord(syncRecord(brain), 'untitled', 'ideas');
    movedInGoneTab.resolve();
    await tabGone.promise;
  });
  await movedInGoneTab.promise;
  expect(recordsPendingDraftMoves(scope)).toBe(true);
  tabGone.resolve();
  await goneTab;

  await vi.waitFor(() => expect(recordsPendingDraftMoves(scope)).toBe(false));
  expect(await hasLocalDatabase(brain, 'ideas')).toBe(false);
  expect(await storedText(brain, 'untitled')).toBe(WRITING);
  expect(syncRecordNames(brain)).toEqual(['untitled']);
});

test('another tab with the old name open closes it, follows the change and moves on a sync record it wrote under the old name', async () => {
  const brain = newBrain();
  await writeWhilePending(brain, 'untitled');
  const renaming = createPool(brain, new Set([brain]));
  const { pool: other, listeners } = withStorageListeners(() =>
    createPool(brain, new Set([brain])),
  );
  const otherEntry = activeEntry(other.open('untitled'));
  await syncPromise('untitled', otherEntry.provider);
  const changes: unknown[] = [];
  other.setOnDraftChangedElsewhere((change) => changes.push(change));

  const renamed = renaming.renamePendingDraft('untitled', 'ideas', () => {});
  await vi.waitFor(() => expect(syncRecordNames(brain)).toEqual(['ideas']));
  write(otherEntry, ' and more from the other tab');
  expect(syncRecordNames(brain)).toEqual(['ideas', 'untitled']);
  const change = announced(brain, 'pending-draft-change-v1');
  for (const listener of listeners) listener(change);
  await renamed;

  expect(changes).toEqual([
    { fromDocumentPath: 'untitled', toDocumentPath: 'ideas', wasActive: false },
  ]);
  expect(other.peek('untitled')).toBeNull();
  expect(await hasLocalDatabase(brain, 'untitled')).toBe(false);
  expect(syncRecordNames(brain)).toEqual(['ideas']);
});

test('two draft deletions announced before another tab reads the first both reach that tab and drop their sync records', async () => {
  const brain = newBrain();
  const scope = draftScope(brain);
  await writeWhilePending(brain, 'untitled');
  await writeWhilePending(brain, 'ideas');
  expect(syncRecordNames(brain)).toEqual(['ideas', 'untitled']);
  const other = createPool(brain, new Set([brain]));
  const changes: unknown[] = [];
  other.setOnDraftChangedElsewhere((change) => changes.push(change));
  announceDraftChange(scope, { fromDocumentPath: 'untitled', toDocumentPath: null });
  const first = announced(brain, 'pending-draft-change-v1');
  announceDraftChange(scope, { fromDocumentPath: 'ideas', toDocumentPath: null });
  const second = announced(brain, 'pending-draft-change-v1');

  for (const event of [first, second]) window.dispatchEvent(event);

  expect(changes).toEqual([
    { fromDocumentPath: 'untitled', toDocumentPath: null, wasActive: false },
    { fromDocumentPath: 'ideas', toDocumentPath: null, wasActive: false },
  ]);
  expect(syncRecordNames(brain)).toEqual([]);
});

function refuseReadingSyncRecords(): void {
  const getItem = Storage.prototype.getItem;
  vi.spyOn(Storage.prototype, 'getItem').mockImplementation(function (this: Storage, key: string) {
    if (key.includes('pending-documents-v1'))
      throw new DOMException('The operation is insecure.', 'SecurityError');
    return getItem.call(this, key);
  });
}

test.each([
  { change: 'deletes', toDocumentPath: null, waiting: ['ideas'] },
  { change: 'renames', toDocumentPath: 'plan', waiting: ['ideas', 'plan'] },
])(
  'a draft that another tab $change no longer waits here under its old name while the browser refuses to read the sync record',
  async ({ toDocumentPath, waiting }) => {
    const brain = newBrain();
    await writeWhilePending(brain, 'untitled');
    await writeWhilePending(brain, 'ideas');
    const other = createPool(brain, new Set([brain]));
    expect(other.documentPathsUncommitted()).toEqual(['ideas', 'untitled']);
    const reported: string[][] = [];
    other.addUnsyncedWorkListener(() => reported.push(other.documentPathsUncommitted()));
    refuseReadingSyncRecords();

    announceDraftChange(draftScope(brain), { fromDocumentPath: 'untitled', toDocumentPath });
    window.dispatchEvent(announced(brain, 'pending-draft-change-v1'));

    expect(reported.at(-1)).toEqual(waiting);
    expect(other.documentPathsUncommitted()).toEqual(waiting);
  },
);

test('a disposed pool stops listening for draft changes and ignores a late call', () => {
  const brain = newBrain();
  const { pool, listeners } = withStorageListeners(() => createPool(brain, new Set([brain])));
  const changes: unknown[] = [];
  pool.setOnDraftChangedElsewhere((change) => changes.push(change));
  const removed: unknown[] = [];
  const remove = globalThis.removeEventListener.bind(globalThis);
  const spy = vi
    .spyOn(globalThis, 'removeEventListener')
    .mockImplementation((type: string, listener, options) => {
      if (type === 'storage') removed.push(listener);
      remove(type, listener, options);
    });
  try {
    pool.dispose();
  } finally {
    spy.mockRestore();
  }
  const scope = draftScope(brain);
  announceDraftChange(scope, { fromDocumentPath: 'untitled', toDocumentPath: 'ideas' });
  const late = announced(brain, 'pending-draft-change-v1');

  for (const listener of listeners) {
    expect(removed).toContain(listener);
    expect(() => listener(late)).not.toThrow();
  }
  expect(changes).toEqual([]);
});

function reportDraftChanges(pool: ProviderPool, brain: string) {
  const reports: Array<{ change: unknown; recorded: string[] }> = [];
  pool.setOnDraftChange((change) => reports.push({ change, recorded: syncRecordNames(brain) }));
  return reports;
}

test('renaming a draft reports the new name before its sync record moves', async () => {
  const brain = newBrain();
  await writeWhilePending(brain, 'untitled');
  const pool = createPool(brain, new Set([brain]));
  const reports = reportDraftChanges(pool, brain);

  await pool.renamePendingDraft('untitled', 'ideas', () => {});

  expect(reports).toEqual([
    { change: { fromDocumentPath: 'untitled', toDocumentPath: 'ideas' }, recorded: ['untitled'] },
  ]);
});

test('a rename undone because its completed copy cannot be recorded reports the name moving back', async () => {
  const brain = newBrain();
  await writeWhilePending(brain, 'untitled');
  refuseWrite(':pending-draft-moves-v1', 2);
  const pool = createPool(brain, new Set([brain]));
  const reports = reportDraftChanges(pool, brain);

  await expect(pool.renamePendingDraft('untitled', 'ideas', () => {})).rejects.toBeInstanceOf(
    PendingDraftMoveUnrecordedError,
  );

  expect(reports).toEqual([
    { change: { fromDocumentPath: 'untitled', toDocumentPath: 'ideas' }, recorded: ['untitled'] },
    { change: { fromDocumentPath: 'ideas', toDocumentPath: 'untitled' }, recorded: ['ideas'] },
  ]);
});

test('a rename announced by another tab is reported', () => {
  const brain = newBrain();
  const pool = createPool(brain, new Set([brain]));
  const reports = reportDraftChanges(pool, brain);
  announceDraftChange(draftScope(brain), { fromDocumentPath: 'untitled', toDocumentPath: 'ideas' });

  window.dispatchEvent(announced(brain, 'pending-draft-change-v1'));

  expect(reports.map(({ change }) => change)).toEqual([
    { fromDocumentPath: 'untitled', toDocumentPath: 'ideas' },
  ]);
});

test('a deletion another tab left unannounced in the journal is reported before its sync record is dropped', async () => {
  const brain = newBrain();
  const scope = draftScope(brain);
  await writeWhilePending(brain, 'untitled');
  const pool = createPool(brain, new Set([brain]));
  const reports = reportDraftChanges(pool, brain);
  beginPendingDraftDiscard(scope, { branch: UNKNOWN_BRANCH_SENTINEL, documentPath: 'untitled' });

  window.dispatchEvent(announced(brain, 'pending-draft-moves-v1'));

  await vi.waitFor(() => expect(recordsPendingDraftMoves(scope)).toBe(false));
  expect(reports).toEqual([
    { change: { fromDocumentPath: 'untitled', toDocumentPath: null }, recorded: ['untitled'] },
  ]);
  expect(syncRecordNames(brain)).toEqual([]);
});

test('a rename another tab left unannounced in the journal is reported when it is finished', async () => {
  const brain = newBrain();
  const scope = draftScope(brain);
  await writeWhilePending(brain, 'untitled');
  const written = await storedState(brain, 'untitled');
  if (written === null) throw new Error('expected the draft to be stored');
  const pool = createPool(brain, new Set([brain]));
  const reports = reportDraftChanges(pool, brain);
  const move = {
    branch: UNKNOWN_BRANCH_SENTINEL,
    fromDocumentPath: 'untitled',
    toDocumentPath: 'ideas',
  };
  beginPendingDraftMove(scope, move);
  await writeAccountBoundCopy(
    { ...scope, branch: UNKNOWN_BRANCH_SENTINEL, documentPath: 'ideas' },
    written,
  );
  movePendingDocumentRecord(syncRecord(brain), 'untitled', 'ideas');
  notePendingDraftCopied(scope, move);

  window.dispatchEvent(announced(brain, 'pending-draft-moves-v1'));

  await vi.waitFor(() => expect(recordsPendingDraftMoves(scope)).toBe(false));
  expect(reports.map(({ change }) => change)).toEqual([
    { fromDocumentPath: 'untitled', toDocumentPath: 'ideas' },
  ]);
});
