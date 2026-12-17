import {
  LIFECYCLE_ROOT,
  LINEAGE_EPOCH_KEY,
} from '@inkeep/openknowledge-core/constants/doc-lifecycle';
import type { ScopedStorageScope } from '@inkeep/openknowledge-core/names';
import * as Y from 'yjs';
import {
  canListStoredDatabases,
  openStoredDatabase,
  type StoredDatabaseName,
  storedDatabaseExists,
  storedDatabaseName,
  storedDatabasesWithBase,
} from '@/lib/browser-storage/indexed-db';

const REPLAY_OUTBOX_BASE = 'replay-outbox-v1';
const ENTRY_STORE_NAME = 'entry';
const ENTRY_KEY = 'buffer';

export const REPLAY_OUTBOX_TIMEOUT_MS = 5_000;

const cannotWithdraw = () => false;

export class ReplayOutboxTimeoutError extends Error {
  readonly outcome: Promise<unknown>;
  readonly withdraw: () => boolean;

  constructor(
    operation: string,
    documentPath: string,
    outcome: Promise<unknown>,
    withdraw: () => boolean = cannotWithdraw,
  ) {
    super(
      `[replay-outbox] ${operation} timed out after ${REPLAY_OUTBOX_TIMEOUT_MS}ms: ${documentPath}`,
    );
    this.name = 'ReplayOutboxTimeoutError';
    this.outcome = outcome;
    this.withdraw = withdraw;
  }
}

function withOutboxTimeout<T>(
  operation: string,
  documentPath: string,
  work: Promise<T>,
  withdraw?: () => boolean,
): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => {
      reject(new ReplayOutboxTimeoutError(operation, documentPath, work, withdraw));
    }, REPLAY_OUTBOX_TIMEOUT_MS);
    work.then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      (err: unknown) => {
        clearTimeout(timer);
        reject(err);
      },
    );
  });
}

export interface ReplayOutboxEntry {
  readonly delta: Uint8Array;
  readonly fullState: Uint8Array;
  readonly requireSameLineage?: boolean;
}

export interface ReplayOutboxKey {
  readonly storageScope?: ScopedStorageScope;
  readonly branch: string;
  readonly documentPath: string;
}

export async function listReplayOutboxNames(
  storageScope: ScopedStorageScope,
  branch: string,
): Promise<readonly string[]> {
  return (await storedDatabasesWithBase(REPLAY_OUTBOX_BASE, storageScope)).flatMap(({ tail }) =>
    tail.length === 2 && tail[0] === branch ? [tail[1]] : [],
  );
}

function outboxDbName({
  storageScope,
  branch,
  documentPath,
}: ReplayOutboxKey): StoredDatabaseName | undefined {
  if (storageScope === undefined || !canListStoredDatabases()) return undefined;
  return storedDatabaseName(REPLAY_OUTBOX_BASE, storageScope, [branch, documentPath]);
}

function openOutboxDb(dbName: StoredDatabaseName): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const req = openStoredDatabase(dbName);
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains(ENTRY_STORE_NAME)) {
        db.createObjectStore(ENTRY_STORE_NAME);
      }
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

function storedEntry(value: unknown): ReplayOutboxEntry | null {
  if (value === undefined || value === null) return null;
  const record = value as {
    delta?: unknown;
    fullState?: unknown;
    requireSameLineage?: unknown;
  };
  if (!(record.delta instanceof Uint8Array) || !(record.fullState instanceof Uint8Array)) {
    return null;
  }
  return {
    delta: record.delta,
    fullState: record.fullState,
    ...(record.requireSameLineage === true ? { requireSameLineage: true } : {}),
  };
}

function liveLineageEpoch(fullState: Uint8Array): string | null {
  const scratch = new Y.Doc();
  try {
    Y.applyUpdate(scratch, fullState);
    const epoch = scratch.getMap(LIFECYCLE_ROOT).get(LINEAGE_EPOCH_KEY);
    return typeof epoch === 'string' && epoch.length > 0 ? epoch : null;
  } catch {
    return null;
  } finally {
    scratch.destroy();
  }
}

function sameBytes(a: Uint8Array, b: Uint8Array): boolean {
  return a.length === b.length && a.every((byte, index) => byte === b[index]);
}

function sameEntry(a: ReplayOutboxEntry, b: ReplayOutboxEntry): boolean {
  return (
    (a.requireSameLineage === true) === (b.requireSameLineage === true) &&
    sameBytes(a.delta, b.delta) &&
    sameBytes(a.fullState, b.fullState)
  );
}

export function sameReplayLineage(stored: ReplayOutboxEntry, entry: ReplayOutboxEntry): boolean {
  if (stored.requireSameLineage !== entry.requireSameLineage) return false;
  const epoch = liveLineageEpoch(entry.fullState);
  return epoch !== null && liveLineageEpoch(stored.fullState) === epoch;
}

function mergedInto(stored: ReplayOutboxEntry, entry: ReplayOutboxEntry): ReplayOutboxEntry | null {
  if (!sameReplayLineage(stored, entry)) return null;
  return {
    delta: Y.mergeUpdates([stored.delta, entry.delta]),
    fullState: Y.mergeUpdates([stored.fullState, entry.fullState]),
    ...(entry.requireSameLineage === true ? { requireSameLineage: true } : {}),
  };
}

function mergedWithStored(
  stored: ReplayOutboxEntry | null,
  entry: ReplayOutboxEntry,
): ReplayOutboxEntry {
  return stored === null ? entry : (mergedInto(stored, entry) ?? entry);
}

function storedRecord(entry: ReplayOutboxEntry) {
  return {
    delta: entry.delta,
    fullState: entry.fullState,
    requireSameLineage: entry.requireSameLineage,
  };
}

export async function writeReplayOutboxEntry(
  key: ReplayOutboxKey,
  entry: ReplayOutboxEntry,
): Promise<boolean> {
  const dbName = outboxDbName(key);
  if (dbName === undefined) return false;
  const { documentPath } = key;
  return withOutboxTimeout(
    'write',
    documentPath,
    (async () => {
      const db = await openOutboxDb(dbName);
      try {
        await new Promise<void>((resolve, reject) => {
          const tx = db.transaction(ENTRY_STORE_NAME, 'readwrite');
          const store = tx.objectStore(ENTRY_STORE_NAME);
          const stored = store.get(ENTRY_KEY);
          stored.onsuccess = () => {
            const written = mergedWithStored(storedEntry(stored.result), entry);
            store.put(storedRecord(written), ENTRY_KEY);
            if (typeof tx.commit === 'function') tx.commit();
          };
          tx.oncomplete = () => resolve();
          tx.onerror = () => reject(tx.error);
          tx.onabort = () => reject(tx.error ?? new Error('replay-outbox write aborted'));
        });
        return true;
      } finally {
        db.close();
      }
    })(),
  );
}

export async function returnReplayOutboxEntry(
  key: ReplayOutboxKey,
  entry: ReplayOutboxEntry,
): Promise<boolean> {
  const dbName = outboxDbName(key);
  if (dbName === undefined) return false;
  const { documentPath } = key;
  return withOutboxTimeout(
    'return',
    documentPath,
    (async () => {
      const db = await openOutboxDb(dbName);
      try {
        return await new Promise<boolean>((resolve, reject) => {
          const tx = db.transaction(ENTRY_STORE_NAME, 'readwrite');
          const store = tx.objectStore(ENTRY_STORE_NAME);
          let returned = false;
          const stored = store.get(ENTRY_KEY);
          stored.onsuccess = () => {
            const existing = storedEntry(stored.result);
            const written = existing === null ? entry : mergedInto(existing, entry);
            if (written === null) return;
            store.put(storedRecord(written), ENTRY_KEY);
            returned = true;
          };
          tx.oncomplete = () => resolve(returned);
          tx.onerror = () => reject(tx.error);
          tx.onabort = () => reject(tx.error ?? new Error('replay-outbox return aborted'));
        });
      } finally {
        db.close();
      }
    })(),
  );
}

export async function readReplayOutboxEntry(
  key: ReplayOutboxKey,
): Promise<ReplayOutboxEntry | null> {
  const dbName = outboxDbName(key);
  if (dbName === undefined) return null;
  const { documentPath } = key;
  return withOutboxTimeout(
    'read',
    documentPath,
    (async () => {
      if (!(await storedDatabaseExists(dbName))) return null;
      const db = await openOutboxDb(dbName);
      try {
        const value = await new Promise<unknown>((resolve, reject) => {
          const tx = db.transaction(ENTRY_STORE_NAME, 'readonly');
          const get = tx.objectStore(ENTRY_STORE_NAME).get(ENTRY_KEY);
          get.onsuccess = () => resolve(get.result);
          get.onerror = () => reject(get.error);
        });
        return storedEntry(value);
      } finally {
        db.close();
      }
    })(),
  );
}

export async function consumeReplayOutboxEntry(
  key: ReplayOutboxKey,
  stillWanted: () => boolean = () => true,
  expected?: ReplayOutboxEntry,
): Promise<boolean | ReplayOutboxEntry> {
  const dbName = outboxDbName(key);
  if (dbName === undefined) return false;
  const { documentPath } = key;
  let withdrawn = false;
  let transaction: IDBTransaction | undefined;
  const withdraw = () => {
    if (withdrawn) return true;
    if (transaction !== undefined) {
      try {
        transaction.abort();
      } catch (err: unknown) {
        if (err instanceof DOMException && err.name === 'InvalidStateError') return false;
        throw err;
      }
    }
    withdrawn = true;
    return true;
  };
  return withOutboxTimeout(
    'consume',
    documentPath,
    (async () => {
      if (!(await storedDatabaseExists(dbName))) return false;
      const db = await openOutboxDb(dbName);
      try {
        if (withdrawn || !stillWanted()) return false;
        return await new Promise<boolean | ReplayOutboxEntry>((resolve, reject) => {
          const tx = db.transaction(ENTRY_STORE_NAME, 'readwrite');
          transaction = tx;
          const store = tx.objectStore(ENTRY_STORE_NAME);
          let claimed = false;
          let changed: ReplayOutboxEntry | undefined;
          const stored = store.get(ENTRY_KEY);
          stored.onsuccess = () => {
            const row = storedEntry(stored.result);
            if (expected !== undefined && row !== null && !sameEntry(row, expected)) {
              changed = row;
              tx.abort();
              return;
            }
            claimed = stored.result !== undefined;
          };
          store.delete(ENTRY_KEY);
          tx.oncomplete = () => resolve(claimed);
          tx.onerror = () => {
            if (changed === undefined) reject(tx.error);
          };
          tx.onabort = () => {
            if (changed === undefined)
              reject(tx.error ?? new Error('replay-outbox consume aborted'));
            else resolve(changed);
          };
        });
      } finally {
        db.close();
      }
    })(),
    withdraw,
  );
}
