import { storageNameBase } from '@inkeep/openknowledge-core/names';
import { isHighVolumeEntry, type LocalDiagnosticEntry } from './diagnostic-entry';

export interface RecordingBounds {
  readonly maxBytes: number;
  readonly maxAgeMs: number;
  readonly highVolumeMaxAgeMs: number;
}

export interface RecordingSummary {
  readonly entries: number;
  readonly bytes: number;
  readonly oldestAt: number | null;
}

interface StoredEntry {
  readonly at: number;
  readonly until: number;
  readonly bytes: number;
  readonly entry: LocalDiagnosticEntry;
}

interface Totals {
  readonly entries: number;
  readonly bytes: number;
}

const ENTRIES = 'entries';
const TOTALS = 'totals';
const BY_TIME = 'at';
const BY_EXPIRY = 'until';
const RECORDING_VERSION = 2;
const TOTALS_KEY = 'all';
const NO_TOTALS: Totals = { entries: 0, bytes: 0 };

function settled<T>(request: IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
}

function committed(transaction: IDBTransaction): Promise<void> {
  const done = new Promise<void>((resolve, reject) => {
    transaction.oncomplete = () => resolve();
    transaction.onabort = () =>
      reject(transaction.error ?? new DOMException('The transaction was aborted', 'AbortError'));
  });
  done.catch(() => undefined);
  return done;
}

function eachCursor(
  request: IDBRequest<IDBCursorWithValue | null>,
  visit: (cursor: IDBCursorWithValue) => boolean,
): Promise<void> {
  return new Promise((resolve, reject) => {
    request.onsuccess = () => {
      const cursor = request.result;
      if (cursor === null || !visit(cursor)) resolve();
      else cursor.continue();
    };
    request.onerror = () => reject(request.error);
  });
}

function openRecording(name: string): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const request = indexedDB.open(name, RECORDING_VERSION);
    request.onupgradeneeded = () => {
      const database = request.result;
      for (const store of [ENTRIES, TOTALS])
        if (database.objectStoreNames.contains(store)) database.deleteObjectStore(store);
      const entries = database.createObjectStore(ENTRIES, { autoIncrement: true });
      entries.createIndex(BY_TIME, 'at');
      entries.createIndex(BY_EXPIRY, 'until');
      database.createObjectStore(TOTALS);
    };
    request.onsuccess = () => {
      const database = request.result;
      database.onversionchange = () => database.close();
      resolve(database);
    };
    request.onerror = () => reject(request.error);
  });
}

async function recordingExists(name: string): Promise<boolean> {
  const databases = await indexedDB.databases();
  return databases.some((database) => database.name === name);
}

async function withRecording<T>(
  name: string,
  absent: T,
  read: (database: IDBDatabase) => Promise<T>,
): Promise<T> {
  if (!(await recordingExists(name))) return absent;
  const database = await openRecording(name);
  try {
    return await read(database);
  } finally {
    database.close();
  }
}

const encoder = new TextEncoder();

export interface SizedEntry {
  readonly entry: LocalDiagnosticEntry;
  readonly bytes: number;
}

export function sizedEntry(entry: LocalDiagnosticEntry): SizedEntry {
  return { entry, bytes: encoder.encode(JSON.stringify(entry)).byteLength };
}

export async function appendToRecording(
  name: string,
  entries: readonly SizedEntry[],
  bounds: RecordingBounds,
  now: number,
): Promise<void> {
  const stored: StoredEntry[] = entries.map(({ entry, bytes }) => ({
    at: entry.at,
    until: entry.at + (isHighVolumeEntry(entry) ? bounds.highVolumeMaxAgeMs : bounds.maxAgeMs),
    bytes,
    entry,
  }));
  const database = await openRecording(name);
  try {
    const transaction = database.transaction([ENTRIES, TOTALS], 'readwrite');
    const done = committed(transaction);
    const store = transaction.objectStore(ENTRIES);
    const totalsStore = transaction.objectStore(TOTALS);
    const before = (await settled<Totals | undefined>(totalsStore.get(TOTALS_KEY))) ?? NO_TOTALS;
    let count = before.entries;
    let bytes = before.bytes;
    for (const item of stored) {
      store.add(item);
      count += 1;
      bytes += item.bytes;
    }
    const kept = await evict(store, { entries: count, bytes }, bounds, now);
    totalsStore.put(kept, TOTALS_KEY);
    await done;
  } finally {
    database.close();
  }
}

function expired(now: number): IDBKeyRange {
  return IDBKeyRange.upperBound(now, true);
}

function isLive(item: StoredEntry, now: number): boolean {
  return item.until >= now;
}

function recentEnough(bounds: RecordingBounds, now: number): IDBKeyRange {
  return IDBKeyRange.lowerBound(now - bounds.maxAgeMs);
}

async function evict(
  store: IDBObjectStore,
  totals: Totals,
  bounds: RecordingBounds,
  now: number,
): Promise<Totals> {
  let { entries, bytes } = totals;
  const drop = (cursor: IDBCursorWithValue) => {
    const { bytes: dropped } = cursor.value as StoredEntry;
    cursor.delete();
    entries -= 1;
    bytes -= dropped;
  };
  await eachCursor(store.index(BY_EXPIRY).openCursor(expired(now)), (cursor) => {
    drop(cursor);
    return true;
  });
  if (bytes > bounds.maxBytes)
    await eachCursor(store.index(BY_TIME).openCursor(), (cursor) => {
      drop(cursor);
      return bytes > bounds.maxBytes;
    });
  return { entries, bytes };
}

async function pruneRecording(name: string, bounds: RecordingBounds, now: number): Promise<void> {
  const remaining = await withRecording(name, 0, async (database) => {
    const transaction = database.transaction([ENTRIES, TOTALS], 'readwrite');
    const done = committed(transaction);
    const totalsStore = transaction.objectStore(TOTALS);
    const before = (await settled<Totals | undefined>(totalsStore.get(TOTALS_KEY))) ?? NO_TOTALS;
    const kept = await evict(transaction.objectStore(ENTRIES), before, bounds, now);
    totalsStore.put(kept, TOTALS_KEY);
    await done;
    return kept.entries;
  });
  if (remaining === 0) await deleteRecording(name);
}

function recordingsNamed(databases: readonly IDBDatabaseInfo[], base: string): string[] {
  return databases.flatMap(({ name }) =>
    name !== undefined && storageNameBase(name) === base ? [name] : [],
  );
}

export interface RecordingFailure {
  readonly name: string;
  readonly error: unknown;
}

export async function pruneRecordingsNamed(
  base: string,
  bounds: RecordingBounds,
  now: number,
): Promise<RecordingFailure[]> {
  const failures = await Promise.all(
    recordingsNamed(await indexedDB.databases(), base).map((name) =>
      pruneRecording(name, bounds, now).then(
        (): RecordingFailure[] => [],
        (error: unknown): RecordingFailure[] => [{ name, error }],
      ),
    ),
  );
  return failures.flat();
}

export function readRecording(
  name: string,
  bounds: RecordingBounds,
  now: number,
): Promise<LocalDiagnosticEntry[]> {
  return withRecording(name, [], async (database) => {
    const transaction = database.transaction(ENTRIES, 'readonly');
    const kept = await settled<StoredEntry[]>(
      transaction.objectStore(ENTRIES).index(BY_TIME).getAll(recentEnough(bounds, now)),
    );
    return kept.flatMap((item) => (isLive(item, now) ? [item.entry] : []));
  });
}

export function readNewest(
  name: string,
  bounds: RecordingBounds,
  now: number,
  limit: number,
): Promise<LocalDiagnosticEntry[]> {
  return withRecording(name, [], async (database) => {
    const newestFirst: LocalDiagnosticEntry[] = [];
    await eachCursor(
      database
        .transaction(ENTRIES, 'readonly')
        .objectStore(ENTRIES)
        .index(BY_TIME)
        .openCursor(recentEnough(bounds, now), 'prev'),
      (cursor) => {
        const item = cursor.value as StoredEntry;
        if (isLive(item, now)) newestFirst.push(item.entry);
        return newestFirst.length < limit;
      },
    );
    return newestFirst.reverse();
  });
}

export function summarizeRecording(
  name: string,
  bounds: RecordingBounds,
  now: number,
): Promise<RecordingSummary> {
  const empty: RecordingSummary = { entries: 0, bytes: 0, oldestAt: null };
  return withRecording(name, empty, async (database) => {
    const transaction = database.transaction([ENTRIES, TOTALS], 'readonly');
    const entriesStore = transaction.objectStore(ENTRIES);
    const totals =
      (await settled<Totals | undefined>(transaction.objectStore(TOTALS).get(TOTALS_KEY))) ??
      NO_TOTALS;
    let entries = totals.entries;
    let bytes = totals.bytes;
    await eachCursor(entriesStore.index(BY_EXPIRY).openCursor(expired(now)), (cursor) => {
      entries -= 1;
      bytes -= (cursor.value as StoredEntry).bytes;
      return true;
    });
    let oldestAt: number | null = null;
    await eachCursor(
      entriesStore.index(BY_TIME).openCursor(recentEnough(bounds, now)),
      (cursor) => {
        const item = cursor.value as StoredEntry;
        if (isLive(item, now)) oldestAt = item.at;
        return oldestAt === null;
      },
    );
    return { entries, bytes, oldestAt };
  });
}

export function deleteRecording(name: string): Promise<void> {
  return new Promise((resolve, reject) => {
    const request = indexedDB.deleteDatabase(name);
    request.onsuccess = () => resolve();
    request.onerror = () => reject(request.error);
  });
}

export async function deleteRecordingsNamed(base: string): Promise<void> {
  await Promise.all(recordingsNamed(await indexedDB.databases(), base).map(deleteRecording));
}
