import {
  LIFECYCLE_ROOT,
  LINEAGE_EPOCH_KEY,
} from '@inkeep/openknowledge-core/constants/doc-lifecycle';
import type { ScopedStorageScope } from '@inkeep/openknowledge-core/names';
import { sha256Hex } from '@inkeep/openknowledge-core/uploads';
import { IndexeddbPersistence } from 'y-indexeddb';
import * as Y from 'yjs';
import {
  canListStoredDatabases,
  deleteStoredDatabase,
  indexedDbAvailable,
  openStoredDatabase,
  type StoredDatabaseName,
  storedDatabaseExists,
  storedDatabaseName,
  storedDatabasesWithBase,
  storedDocumentCopy,
} from '@/lib/browser-storage/indexed-db';
import { mark } from '@/lib/perf';
import { isSystemDoc } from './is-system-doc';
import { lineageEpochEntries } from './server-sync-update';

const DOCUMENT_COPY_BASE = 'ydoc-v1';

const UPDATES_STORE_NAME = 'updates';
const CUSTOM_STORE_NAME = 'custom';
export const SERVER_SNAPSHOT_HASH_KEY = 'server-content-sha256';

export function documentContentHash(doc: Y.Doc): Promise<string> {
  return sha256Hex(
    new TextEncoder().encode(
      JSON.stringify([
        doc.getMap(LIFECYCLE_ROOT).get(LINEAGE_EPOCH_KEY) ?? null,
        doc.getText('source').toString(),
        doc.getXmlFragment('default').toString(),
      ]),
    ),
  );
}

function instrumentationDisabled(): boolean {
  return import.meta.env?.PROD === true;
}

export const UNKNOWN_BRANCH_SENTINEL = '_unknown_';

export function isClientPersistenceOrigin(origin: unknown): boolean {
  return origin instanceof IndexeddbPersistence;
}

type LocalCopyLoad = 'loaded' | 'ended-before-load';

export type FullStateFlush = 'loaded-into-document' | 'stored-only';

class ClientPersistenceClearedError extends Error {
  constructor(dbName: string) {
    super(`client persistence ${dbName} was cleared, so its local copy is not written`);
    this.name = 'ClientPersistenceClearedError';
  }
}

export class ClientPersistenceClosedByBrowserError extends Error {
  constructor(dbName: string) {
    super(
      `client persistence ${dbName} was closed by the browser, so its local copy is not written`,
    );
    this.name = 'ClientPersistenceClosedByBrowserError';
  }
}

export class ClientPersistenceLineageMismatchError extends Error {
  readonly storedEpoch: string;
  readonly liveEpoch: string;

  constructor(dbName: string, storedEpoch: string, liveEpoch: string) {
    super(
      `client persistence ${dbName} holds lineage ${storedEpoch}, not ${liveEpoch}, so its local copy is not written`,
    );
    this.name = 'ClientPersistenceLineageMismatchError';
    this.storedEpoch = storedEpoch;
    this.liveEpoch = liveEpoch;
  }
}

export interface ClientPersistenceProvider {
  readonly whenSynced: Promise<LocalCopyLoad>;
  readonly synced: boolean;
  destroy(): Promise<void>;
  clearData(): Promise<void>;
  flushFullState(): Promise<FullStateFlush>;
  storeUpdate(update: Uint8Array, serverContentHash?: Promise<string>): Promise<void>;
  recordServerSnapshot?(snapshot: Uint8Array): Promise<void>;
}

interface CreateClientPersistenceArgs extends PeekStoredLineageEpochArgs {
  readonly storageScope: ScopedStorageScope;
  readonly doc: Y.Doc;
  readonly serverSnapshot?: Uint8Array;
}

type DatabaseLoad =
  | { readonly kind: 'loaded' }
  | { readonly kind: 'ended' }
  | { readonly kind: 'failed'; readonly error: unknown };

class ClientPersistenceImpl implements ClientPersistenceProvider {
  private readonly _idb: IndexeddbPersistence;
  private readonly _dbName: StoredDatabaseName;
  private readonly _databaseLoad: Promise<DatabaseLoad>;
  private _cleared = false;
  private _closedByAnotherTab = false;
  private _closedByBrowser = false;
  readonly whenSynced: Promise<LocalCopyLoad>;

  constructor(args: CreateClientPersistenceArgs) {
    const { serverInstanceId, documentPath, doc } = args;
    if (
      args.accountId === undefined &&
      (typeof serverInstanceId !== 'string' || serverInstanceId.length === 0)
    ) {
      throw new Error(
        'createClientPersistence: serverInstanceId is required and must be non-empty',
      );
    }
    const dbName = clientPersistenceDbName(args);
    if (dbName === undefined)
      throw new Error('createClientPersistence: the storage scope names no brain or file');
    this._dbName = dbName;
    const start = instrumentationDisabled() ? 0 : performance.now();
    this._idb = storedDocumentCopy(this._dbName, doc);
    void this._idb._db.then(
      (db) => {
        db.addEventListener('versionchange', () => {
          this._closedByAnotherTab = true;
        });
        db.addEventListener('close', () => {
          this._closedByBrowser = true;
        });
      },
      () => undefined,
    );
    this._databaseLoad = this._idb.whenSynced.then(
      (): DatabaseLoad => ({ kind: 'loaded' }),
      (error: unknown): DatabaseLoad =>
        this._idb._destroyed ? { kind: 'ended' } : { kind: 'failed', error },
    );
    this.whenSynced = this._databaseLoad.then(async (load): Promise<LocalCopyLoad> => {
      if (load.kind === 'failed') throw load.error;
      if (load.kind === 'ended') return 'ended-before-load';
      if (args.serverSnapshot !== undefined) {
        await this.recordServerSnapshot(args.serverSnapshot);
      }
      if (!instrumentationDisabled()) {
        const end = performance.now();
        mark(
          'ok/pool/idb-whensynced',
          { documentPath, durationMs: Math.round((end - start) * 1000) / 1000 },
          { startTime: start, duration: end - start },
        );
      }
      return 'loaded';
    });
  }

  get synced(): boolean {
    return this._idb.synced;
  }

  async recordServerSnapshot(snapshot: Uint8Array): Promise<void> {
    const load = await this._databaseLoad;
    if (load.kind === 'failed') throw load.error;
    if (load.kind === 'ended') return;
    const serverDoc = new Y.Doc();
    try {
      Y.applyUpdate(serverDoc, snapshot);
      const hash = await documentContentHash(serverDoc);
      if (this._idb._destroyed || this._closedByAnotherTab) return;
      await this._idb.set(SERVER_SNAPSHOT_HASH_KEY, hash);
    } finally {
      serverDoc.destroy();
    }
  }

  async destroy(): Promise<void> {
    const start = instrumentationDisabled() ? 0 : performance.now();
    try {
      await this._idb.destroy();
    } finally {
      if (!instrumentationDisabled()) {
        const end = performance.now();
        mark(
          'ok/pool/idb-destroy',
          { dbName: this._dbName, durationMs: Math.round((end - start) * 1000) / 1000 },
          { startTime: start, duration: end - start },
        );
      }
    }
  }

  async flushFullState(): Promise<FullStateFlush> {
    if (this._idb.db === null && !this._idb._destroyed) await this._databaseLoad;
    if (this._cleared) throw new ClientPersistenceClearedError(this._dbName);
    const db = this._idb._destroyed || this._closedByAnotherTab ? null : this._idb.db;
    if (db === null) {
      const fullState = Y.encodeStateAsUpdate(this._idb.doc);
      await this.writeThroughOwnConnection((updates, stored) => {
        const folded = updates.add(Y.mergeUpdates([...stored, fullState]));
        folded.onsuccess = () => updates.delete(IDBKeyRange.upperBound(folded.result, true));
      });
      return 'stored-only';
    }
    if (this._closedByBrowser) throw new ClientPersistenceClosedByBrowserError(this._dbName);
    const idb = this._idb;
    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction(UPDATES_STORE_NAME, 'readwrite');
      const store = tx.objectStore(UPDATES_STORE_NAME);
      const getAllReq = store.getAll();
      getAllReq.onerror = () =>
        reject(getAllReq.error ?? new Error('flushFullState getAll failed'));
      getAllReq.onsuccess = () => {
        try {
          const rows = getAllReq.result as Uint8Array[];
          const conflict = versionConflict(rows, idb.doc);
          if (conflict !== null) {
            reject(
              new ClientPersistenceLineageMismatchError(
                this._dbName,
                conflict.stored,
                conflict.live,
              ),
            );
            tx.abort();
            return;
          }
          Y.transact(
            idb.doc,
            () => {
              for (const row of rows) Y.applyUpdate(idb.doc, row);
            },
            idb,
            false,
          );
          const addReq = store.add(Y.encodeStateAsUpdate(idb.doc));
          addReq.onerror = () => reject(addReq.error ?? new Error('flushFullState add failed'));
          addReq.onsuccess = () => {
            store.delete(IDBKeyRange.upperBound(addReq.result, true));
            if (typeof tx.commit === 'function') tx.commit();
          };
        } catch (err) {
          reject(err instanceof Error ? err : new Error(String(err)));
          try {
            tx.abort();
          } catch {}
        }
      };
      tx.oncomplete = () => resolve();
      tx.onabort = () => reject(tx.error ?? new Error('flushFullState transaction aborted'));
    });
    return 'loaded-into-document';
  }

  async storeUpdate(update: Uint8Array, serverContentHash?: Promise<string>): Promise<void> {
    if (this._cleared) return;
    await this.writeThroughOwnConnection((updates) => updates.add(update), serverContentHash);
  }

  private async writeThroughOwnConnection(
    write: (updates: IDBObjectStore, stored: Uint8Array[]) => void,
    serverContentHash?: Promise<string>,
  ): Promise<void> {
    const db = await openStoreDatabase(this._dbName);
    try {
      const hash = await serverContentHash;
      await new Promise<void>((resolve, reject) => {
        const tx = db.transaction([UPDATES_STORE_NAME, CUSTOM_STORE_NAME], 'readwrite');
        const updates = tx.objectStore(UPDATES_STORE_NAME);
        const stored = updates.getAll();
        stored.onsuccess = () => {
          const rows = stored.result as Uint8Array[];
          const conflict = versionConflict(rows, this._idb.doc);
          if (conflict !== null) {
            reject(
              new ClientPersistenceLineageMismatchError(
                this._dbName,
                conflict.stored,
                conflict.live,
              ),
            );
            tx.abort();
            return;
          }
          write(updates, rows);
          if (hash !== undefined) {
            tx.objectStore(CUSTOM_STORE_NAME).put(hash, SERVER_SNAPSHOT_HASH_KEY);
          }
        };
        tx.oncomplete = () => resolve();
        tx.onerror = () => reject(tx.error ?? new Error('storeUpdate transaction failed'));
        tx.onabort = () => reject(tx.error ?? new Error('storeUpdate transaction aborted'));
      });
    } finally {
      db.close();
    }
  }

  async clearData(): Promise<void> {
    this._cleared = true;
    const start = instrumentationDisabled() ? 0 : performance.now();
    try {
      await this._idb.destroy();
      const dbName = this._dbName;
      await new Promise<void>((resolve, reject) => {
        const req = deleteStoredDatabase(dbName);
        req.onsuccess = () => resolve();
        req.onerror = () => reject(req.error);
        req.onblocked = () => {
          console.warn(JSON.stringify({ event: 'ok-client-persistence-clear-blocked', dbName }));
        };
      });
    } finally {
      if (!instrumentationDisabled()) {
        const end = performance.now();
        mark(
          'ok/pool/idb-cleardata',
          { dbName: this._dbName, durationMs: Math.round((end - start) * 1000) / 1000 },
          { startTime: start, duration: end - start },
        );
      }
    }
  }
}

export function createClientPersistence(
  args: CreateClientPersistenceArgs,
): ClientPersistenceProvider {
  return new ClientPersistenceImpl(args);
}

export interface PeekStoredLineageEpochArgs {
  readonly storageScope?: ScopedStorageScope;
  readonly accountId?: string;
  readonly branch: string;
  readonly serverInstanceId: string;
  readonly documentPath: string;
}

export function clientPersistenceDbName(
  args: PeekStoredLineageEpochArgs,
): StoredDatabaseName | undefined {
  if (args.storageScope === undefined) return undefined;
  return storedDatabaseName(
    DOCUMENT_COPY_BASE,
    args.storageScope,
    args.accountId === undefined
      ? [args.branch, args.serverInstanceId, args.documentPath]
      : [args.branch, args.documentPath],
  );
}

export interface AccountBoundCopy {
  readonly storageScope: ScopedStorageScope;
  readonly accountId: string;
  readonly branch: string;
  readonly documentPath: string;
}

function isAccountBoundTail(tail: readonly string[]): tail is readonly [string, string] {
  return tail.length === 2;
}

export async function listAccountBoundCopies(
  storageScope: ScopedStorageScope,
  accountId: string,
): Promise<readonly AccountBoundCopy[]> {
  return (await storedDatabasesWithBase(DOCUMENT_COPY_BASE, storageScope))
    .flatMap(({ tail }) => {
      if (!isAccountBoundTail(tail)) return [];
      const [branch, documentPath] = tail;
      return isSystemDoc(documentPath) ? [] : [{ storageScope, accountId, branch, documentPath }];
    })
    .sort(
      (a, b) => a.documentPath.localeCompare(b.documentPath) || a.branch.localeCompare(b.branch),
    );
}

export async function listDocumentCopyNames(
  storageScope: ScopedStorageScope,
  branch: string,
  serverInstanceId?: string,
): Promise<readonly string[]> {
  return (await storedDatabasesWithBase(DOCUMENT_COPY_BASE, storageScope)).flatMap(({ tail }) => {
    if (tail[0] !== branch) return [];
    if (serverInstanceId === undefined) return isAccountBoundTail(tail) ? [tail[1]] : [];
    return tail.length === 3 && tail[1] === serverInstanceId ? [tail[2]] : [];
  });
}

function openStoreDatabase(dbName: StoredDatabaseName): Promise<IDBDatabase> {
  return new Promise<IDBDatabase>((resolve, reject) => {
    const req = openStoredDatabase(dbName);
    req.onupgradeneeded = () => {
      const created = req.result;
      if (!created.objectStoreNames.contains(UPDATES_STORE_NAME)) {
        created.createObjectStore(UPDATES_STORE_NAME, { autoIncrement: true });
      }
      if (!created.objectStoreNames.contains(CUSTOM_STORE_NAME)) {
        created.createObjectStore(CUSTOM_STORE_NAME);
      }
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

export async function peekStoredLineageEpoch(
  args: PeekStoredLineageEpochArgs,
): Promise<string | null> {
  const dbName = clientPersistenceDbName(args);
  if (dbName === undefined || !indexedDbAvailable()) return null;
  if (canListStoredDatabases() && !(await storedDatabaseExists(dbName))) return null;
  const db = await openStoreDatabase(dbName);
  try {
    if (!db.objectStoreNames.contains(UPDATES_STORE_NAME)) return null;
    const updates = await new Promise<Uint8Array[]>((resolve, reject) => {
      const tx = db.transaction(UPDATES_STORE_NAME, 'readonly');
      const getAll = tx.objectStore(UPDATES_STORE_NAME).getAll();
      getAll.onsuccess = () => resolve(getAll.result as Uint8Array[]);
      getAll.onerror = () => reject(getAll.error);
    });
    return lineageEpochOfRows(updates);
  } finally {
    db.close();
  }
}

function lineageEpochOf(doc: Y.Doc): string | null {
  const epoch = doc.getMap(LIFECYCLE_ROOT).get(LINEAGE_EPOCH_KEY);
  return typeof epoch === 'string' && epoch.length > 0 ? epoch : null;
}

function versionConflict(
  rows: readonly Uint8Array[],
  doc: Y.Doc,
): { readonly stored: string; readonly live: string } | null {
  const live = lineageEpochOf(doc);
  if (live === null) return null;
  for (const row of rows) {
    for (const { epoch, id } of lineageEpochEntries(row)) {
      if (epoch === live || Y.getState(doc.store, id.client) > id.clock) continue;
      return { stored: epoch, live };
    }
  }
  return null;
}

function lineageEpochOfRows(rows: readonly Uint8Array[]): string | null {
  if (rows.length === 0) return null;
  const scratch = new Y.Doc();
  try {
    Y.transact(scratch, () => {
      for (const row of rows) Y.applyUpdate(scratch, row);
    });
    return lineageEpochOf(scratch);
  } finally {
    scratch.destroy();
  }
}

export function captureStateVector(doc: Y.Doc): Uint8Array {
  return Y.encodeStateVector(doc);
}

export function computeUnsyncedUpdate(doc: Y.Doc, lastAckedSV: Uint8Array | null): Uint8Array {
  return lastAckedSV === null
    ? Y.encodeStateAsUpdate(doc)
    : Y.encodeStateAsUpdate(doc, lastAckedSV);
}

export function mergeStateVectors(a: Uint8Array | null, b: Uint8Array | null): Uint8Array | null {
  if (a === null) return b;
  if (b === null) return a;
  const mapA = Y.decodeStateVector(a);
  const mapB = Y.decodeStateVector(b);
  const merged = new Map<number, number>();
  for (const [clientID, clock] of mapA) merged.set(clientID, clock);
  for (const [clientID, clock] of mapB) {
    const existing = merged.get(clientID);
    if (existing === undefined || clock > existing) {
      merged.set(clientID, clock);
    }
  }
  return Y.encodeStateVector(merged);
}
