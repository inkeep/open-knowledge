import { Buffer } from 'node:buffer';
import type { DocumentPath } from '@inkeep/openknowledge-core/document-path';
import { storedDocumentPath } from '@inkeep/openknowledge-core/document-path';
import type { VersionContentResult } from '@inkeep/openknowledge-server/storage-runtime';
import { afterEach, beforeEach, expect, onTestFinished, test, vi } from 'vitest';
import * as Y from 'yjs';
import {
  type Archive,
  type ArchiveGetResult,
  type ArchiveStore,
  NULL_ARCHIVE,
} from '../archive/archive.ts';
import { FaultInjectingArchive } from '../archive/fault-injecting-archive.ts';
import { SqliteHistoryStore } from '../history/history-store.ts';
import { encodeSqliteVersionId } from '../history/version-id.ts';
import { createSqlitePersistence } from '../persistence/persistence.ts';
import { replayDocState } from '../persistence/replay.ts';
import { copyAnchor } from './archive-anchor.ts';
import { DEFAULT_ARCHIVE_SEAL_SETTINGS, sealArchive } from './archive-seal.ts';
import { DEFAULT_ARCHIVE_WRITER_SETTINGS } from './archive-writer.ts';
import { ArchivedReadGate } from './archived-reads.ts';
import { LOG_GAP_EVENT } from './gaps.ts';
import { writeLogKeyframe, writeReplayedKeyframe } from './keyframes.ts';
import {
  appendEdit,
  createSealDoc,
  openSealFixture,
  type SealDoc,
  type SealFixture,
} from './seal.test-helper.ts';

const T0 = Date.UTC(2026, 9, 13, 9, 0, 0);
const REFUSED_READ = 'doclog.version-read-refused';

let fixture: SealFixture;

beforeEach(async () => {
  fixture = await openSealFixture();
});

afterEach(() => {
  fixture.close();
});

function historyOver(
  archive: ArchiveStore = fixture.archive,
  archivedReads = new ArchivedReadGate(),
): SqliteHistoryStore {
  return new SqliteHistoryStore({
    db: fixture.db,
    registry: fixture.registry,
    fence: { assertFenceTokenSync: () => undefined },
    archive,
    archivedReads,
  });
}

function text(doc: SealDoc): string {
  return doc.source.getText('source').toString();
}

async function writeLines(doc: SealDoc, lines: readonly string[], actor = 'agent-one') {
  for (const line of lines) {
    await appendEdit(
      fixture,
      doc,
      (source) => {
        const target = source.getText('source');
        target.insert(target.length, line);
      },
      { actor, session: `session-${actor}`, at: T0 + text(doc).length },
    );
  }
}

async function seal(doc: SealDoc, packTargetBytes?: number): Promise<void> {
  const run = await sealArchive({
    db: fixture.db,
    archive: fixture.archive,
    leaseKey: fixture.brainId,
    docId: doc.docId,
    epoch: doc.epoch,
    now: () => T0,
    settings:
      packTargetBytes === undefined
        ? DEFAULT_ARCHIVE_SEAL_SETTINGS
        : {
            ...DEFAULT_ARCHIVE_SEAL_SETTINGS,
            writer: { ...DEFAULT_ARCHIVE_WRITER_SETTINGS, packTargetBytes },
          },
  });
  if (run.outcome !== 'committed') throw new Error(`seal: ${run.outcome}`);
}

async function anchorAt(doc: SealDoc, seq: number): Promise<void> {
  await fixture.db.transaction((tx) => {
    writeReplayedKeyframe(tx, doc.docId, doc.epoch, seq);
    tx.query(
      `INSERT INTO doc_prune_attempts (doc_id, epoch, through_seq, starts, unfinished_starts, started_at)
       VALUES (?, ?, ?, 1, 1, ?)
       ON CONFLICT (doc_id, epoch) DO UPDATE SET through_seq = excluded.through_seq, started_at = excluded.started_at`,
      [doc.docId, doc.epoch, seq, seq],
    );
  });
  const copied = await copyAnchor({
    db: fixture.db,
    archive: fixture.archive,
    attempt: {
      brainId: fixture.brainId,
      docId: doc.docId,
      epoch: doc.epoch,
      archiveTimeline: 'timeline',
      seq,
      plannedAt: seq,
    },
    inFlight: 3,
  });
  if (!copied.ok) throw new Error(`anchor ${seq}: ${copied.outcome}`);
  await fixture.db.query('DELETE FROM doc_prune_attempts WHERE doc_id = ?', [doc.docId]);
}

async function pruneThrough(
  doc: SealDoc,
  through: number,
  options: { readonly keepBaseKeyframe: boolean },
): Promise<void> {
  const base = new Y.Doc();
  await replayDocState(fixture.db, base, doc.docId, doc.epoch, through);
  const bytes = Y.encodeStateAsUpdate(base);
  base.destroy();
  await fixture.db.transaction((tx) => {
    const position = [doc.docId, doc.epoch, through];
    tx.query('DELETE FROM doc_update_chunks WHERE doc_id = ? AND epoch = ? AND seq <= ?', position);
    const [last] = tx.query<{ session: string; actor_timestamp: number }>(
      'SELECT session, actor_timestamp FROM doc_updates WHERE doc_id = ? AND epoch = ? AND seq = ?',
      position,
    ).rows;
    tx.query('DELETE FROM doc_updates WHERE doc_id = ? AND epoch = ? AND seq <= ?', position);
    tx.query(
      'DELETE FROM doc_keyframe_chunks WHERE doc_id = ? AND epoch = ? AND upto_seq <= ?',
      position,
    );
    tx.query(
      'DELETE FROM doc_keyframes WHERE doc_id = ? AND epoch = ? AND upto_seq <= ?',
      position,
    );
    if (options.keepBaseKeyframe) {
      writeLogKeyframe(tx, { docId: doc.docId, epoch: doc.epoch, uptoSeq: through, bytes });
    }
    tx.query(
      `UPDATE doc_log_state SET truncated_through = ?, truncated_session = ?,
         truncated_actor_timestamp = ? WHERE doc_id = ? AND epoch = ?`,
      [through, last?.session ?? null, last?.actor_timestamp ?? null, doc.docId, doc.epoch],
    );
  });
}

async function readAll(
  store: SqliteHistoryStore,
  name: DocumentPath,
  versions: readonly string[],
): Promise<Map<string, VersionContentResult>> {
  const reads = new Map<string, VersionContentResult>();
  for (const version of versions) {
    reads.set(version, await store.readVersionContent({ doc: name, version }));
  }
  return reads;
}

interface CountingArchive extends ArchiveStore {
  readonly gets: () => number;
  readonly keys: string[];
}

function countingArchive(
  inner: ArchiveStore,
  answer: (key: string, got: ArchiveGetResult) => ArchiveGetResult | Promise<ArchiveGetResult> = (
    _key,
    got,
  ) => got,
): CountingArchive {
  const keys: string[] = [];
  return {
    state: 'on',
    put: (key, bytes, metadata, options) => inner.put(key, bytes, metadata, options),
    head: (key) => inner.head(key),
    get: async (key, range) => {
      keys.push(key);
      return answer(key, await inner.get(key, range));
    },
    gets: () => keys.length,
    keys,
  };
}

interface History {
  readonly doc: SealDoc;
  readonly name: DocumentPath;
  readonly versions: readonly string[];
  readonly prunable: number;
}

async function sealedHistory(name: DocumentPath): Promise<History> {
  const doc = await createSealDoc(fixture, name);
  const write = async (lines: readonly string[]) => {
    for (const line of lines) {
      const seq = doc.updates.length + 1;
      await writeLines(doc, [line], `agent-${seq % 3}`);
    }
  };
  await write(['a'.repeat(700), 'b'.repeat(700), 'c'.repeat(700)]);
  await seal(doc);
  await write([' four', ' five', ' six']);
  await seal(doc, 30);
  await write([' seven', ' eight', ' nine']);
  await seal(doc, 30);
  await write([' ten', ' eleven', ' twelve']);
  await seal(doc);
  await write([' thirteen', ' fourteen', ' fifteen']);
  await seal(doc, 30);
  await write([' sixteen', ' seventeen']);
  await anchorAt(doc, 6);
  await anchorAt(doc, 12);
  const entries = doc.updates.map((_, index) => encodeSqliteVersionId(doc.epoch, index + 1));
  return { doc, name, versions: entries, prunable: 15 };
}

async function rowsObjectHolding(doc: SealDoc, seq: number): Promise<string> {
  const row = (
    await fixture.db.query<{ object_key: string }>(
      `SELECT object_key FROM doc_archive_objects
        WHERE doc_id = ? AND epoch = ? AND kind = 'rows' AND from_seq <= ? AND through_seq >= ?`,
      [doc.docId, doc.epoch, seq, seq],
    )
  ).rows[0];
  if (row === undefined) throw new Error(`no rows object holds ${seq}`);
  return row.object_key;
}

test('an edit whose rows left the live log reads back exactly as it did before', async () => {
  const doc = await createSealDoc(fixture, storedDocumentPath('tracer.md'));
  await writeLines(doc, ['one ', 'two ', 'three ']);
  await seal(doc);
  const store = historyOver();
  const versions = [1, 2, 3].map((seq) => encodeSqliteVersionId(doc.epoch, seq));
  const before = await readAll(store, storedDocumentPath('tracer.md'), versions);
  expect(before.get(versions[2] ?? '')).toMatchObject({ ok: true, content: 'one two three ' });

  await pruneThrough(doc, 3, { keepBaseKeyframe: false });

  expect(await readAll(store, storedDocumentPath('tracer.md'), versions)).toEqual(before);
});

test('every edit of a sealed, pruned document reads back as it did, from empty or an anchor', async () => {
  const history = await sealedHistory(storedDocumentPath('anchored.md'));
  const archive = countingArchive(fixture.archive);
  const store = historyOver(archive);
  const before = await readAll(store, history.name, history.versions);
  expect(archive.gets()).toBe(0);

  await pruneThrough(history.doc, history.prunable, { keepBaseKeyframe: false });

  const after = await readAll(store, history.name, history.versions);
  expect(after).toEqual(before);
  expect(archive.gets()).toBeGreaterThan(0);
  expect(after.get(encodeSqliteVersionId(history.doc.epoch, 2))).toMatchObject({
    ok: true,
    content: `${'a'.repeat(700)}${'b'.repeat(700)}`,
  });
  expect(after.get(encodeSqliteVersionId(history.doc.epoch, 17))).toMatchObject({
    ok: true,
    content: text(history.doc),
  });
  expect(fixture.eventsNamed(REFUSED_READ)).toEqual([]);
});

test('a version at or above the truncation point reads from its base keyframe and never touches the archive', async () => {
  const history = await sealedHistory(storedDocumentPath('based.md'));
  const archive = countingArchive(fixture.archive);
  const store = historyOver(archive);
  const local = [7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 17].map((seq) =>
    encodeSqliteVersionId(history.doc.epoch, seq),
  );
  const before = await readAll(store, history.name, local);

  await pruneThrough(history.doc, 6, { keepBaseKeyframe: true });

  expect(await readAll(store, history.name, local)).toEqual(before);
  expect(archive.gets()).toBe(0);
});

test('concurrent archived reads of one document return identical content', async () => {
  const history = await sealedHistory(storedDocumentPath('concurrent.md'));
  const burst = [...history.versions, ...history.versions];
  const store = historyOver(fixture.archive, new ArchivedReadGate(burst.length));
  await pruneThrough(history.doc, history.prunable, { keepBaseKeyframe: false });
  const sequential = await readAll(store, history.name, history.versions);

  const concurrent = await Promise.all(
    burst.map(async (version) => ({
      version,
      read: await store.readVersionContent({ doc: history.name, version }),
    })),
  );

  for (const { version, read } of concurrent) expect(read).toEqual(sequential.get(version));
});

function holdingArchive(inner: ArchiveStore) {
  const released = Promise.withResolvers<void>();
  const firstArrived = Promise.withResolvers<void>();
  const archive: ArchiveStore = {
    state: 'on',
    put: (key, bytes, metadata, options) => inner.put(key, bytes, metadata, options),
    head: (key) => inner.head(key),
    get: async (key, range) => {
      firstArrived.resolve();
      await released.promise;
      return inner.get(key, range);
    },
  };
  return { archive, firstArrived: firstArrived.promise, release: released.resolve };
}

function persistenceOver(
  archive: Archive = fixture.archive,
  archivedReads = new ArchivedReadGate(),
) {
  return createSqlitePersistence({
    db: fixture.db,
    registry: fixture.registry,
    archive,
    archivedReads,
  });
}

async function replayedAt(
  archive: Archive,
  name: DocumentPath,
  at?: { readonly epoch: string; readonly seq: number },
  archivedReads?: ArchivedReadGate,
) {
  const replay = persistenceOver(archive, archivedReads).replayStoredState;
  if (!replay) throw new Error('the sqlite persistence replays no stored state');
  const into = new Y.Doc();
  try {
    const result = await replay(name, into, at);
    return {
      result,
      text: into.getText('source').toString(),
      stateVector: Buffer.from(Y.encodeStateVector(into)).toString('base64'),
    };
  } finally {
    into.destroy();
  }
}

test('an archived read past the cap this brain holds is refused as saturated while the cap is held, and admitted once a read finishes', async () => {
  const history = await sealedHistory(storedDocumentPath('saturated.md'));
  await pruneThrough(history.doc, history.prunable, { keepBaseKeyframe: true });
  const held = holdingArchive(fixture.archive);
  const archivedReads = new ArchivedReadGate(1);
  const store = historyOver(held.archive, archivedReads);
  const version = encodeSqliteVersionId(history.doc.epoch, 8);
  const at = { epoch: history.doc.epoch, seq: 8 };
  const admitted = store.readVersionContent({ doc: history.name, version });
  await held.firstArrived;

  const saturated = { ok: false, reason: 'unavailable', cause: 'archive-reads-saturated' };
  expect(await store.readVersionContent({ doc: history.name, version })).toEqual(saturated);
  expect((await replayedAt(held.archive, history.name, at, archivedReads)).result).toEqual(
    saturated,
  );
  expect(fixture.eventsNamed(REFUSED_READ)).toEqual([
    expect.objectContaining({
      docId: history.doc.docId,
      seq: 8,
      read: 'entry',
      cause: 'saturated',
    }),
    expect.objectContaining({ docId: history.doc.docId, seq: 8, read: 'base', cause: 'saturated' }),
  ]);

  held.release();
  const content = await admitted;
  expect(content).toMatchObject({
    ok: true,
    content: `${'a'.repeat(700)}${'b'.repeat(700)}${'c'.repeat(700)} four five six seven eight`,
  });
  expect(await store.readVersionContent({ doc: history.name, version })).toEqual(content);
});

test('an archived read whose objects each answer slowly is refused as unavailable once the read budget passes, and frees its permit', async () => {
  const history = await sealedHistory(storedDocumentPath('slow.md'));
  await pruneThrough(history.doc, history.prunable, { keepBaseKeyframe: true });
  let slow = true;
  const archive = countingArchive(fixture.archive, (_key, got) => {
    if (slow) vi.setSystemTime(Date.now() + 59_000);
    return got;
  });
  const store = historyOver(archive, new ArchivedReadGate(1));
  const request = { doc: history.name, version: encodeSqliteVersionId(history.doc.epoch, 11) };
  vi.useFakeTimers({ toFake: ['Date'] });
  let realClock = false;
  const useRealClock = () => {
    if (realClock) return;
    realClock = true;
    vi.useRealTimers();
  };
  onTestFinished(useRealClock);
  try {
    expect(await store.readVersionContent(request)).toEqual({
      ok: false,
      reason: 'unavailable',
      cause: 'archive-unreachable',
    });
  } finally {
    useRealClock();
  }
  expect(fixture.eventsNamed(REFUSED_READ)).toEqual([
    expect.objectContaining({ seq: 11, cause: 'unavailable' }),
  ]);

  slow = false;
  expect(await store.readVersionContent(request)).toMatchObject({
    ok: true,
    content: `${'a'.repeat(700)}${'b'.repeat(700)}${'c'.repeat(700)} four five six seven eight nine ten eleven`,
  });
});

test('an unreachable archive refuses the read as unavailable without content', async () => {
  const history = await sealedHistory(storedDocumentPath('outage.md'));
  await pruneThrough(history.doc, history.prunable, { keepBaseKeyframe: false });
  const outage = new FaultInjectingArchive(fixture.archive);
  outage.failNext(100);
  const version = encodeSqliteVersionId(history.doc.epoch, 8);

  expect(await historyOver(outage).readVersionContent({ doc: history.name, version })).toEqual({
    ok: false,
    reason: 'unavailable',
    cause: 'archive-unreachable',
  });
  expect(fixture.eventsNamed(REFUSED_READ)).toEqual([
    expect.objectContaining({ docId: history.doc.docId, seq: 8, cause: 'unavailable' }),
  ]);
});

function flipLastByte(got: ArchiveGetResult): ArchiveGetResult {
  if (!got.ok) return got;
  const bytes = got.bytes.slice();
  bytes[bytes.length - 1] = (bytes.at(-1) ?? 0) ^ 1;
  return { ...got, bytes };
}

const DAMAGE = [
  {
    damage: 'the object holding it is missing from the archive',
    cause: 'digest',
    archive:
      (target: string) =>
      (key: string, got: ArchiveGetResult): ArchiveGetResult =>
        key === target ? { ok: false, reason: 'not-found' } : got,
  },
  {
    damage: 'the object holding it has a flipped bit',
    cause: 'digest',
    archive: (target: string) => (key: string, got: ArchiveGetResult) =>
      key === target ? flipLastByte(got) : got,
  },
  {
    damage: 'its receipt records another checksum',
    cause: 'digest',
    records: (target: string) =>
      `UPDATE doc_archive_objects SET sha256 = '${'0'.repeat(64)}' WHERE object_key = '${target}'`,
  },
  {
    damage: 'the receipt of the object holding it is missing',
    cause: 'gap',
    records: (target: string) => `DELETE FROM doc_archive_objects WHERE object_key = '${target}'`,
  },
] as const;

test.each(DAMAGE)('a version whose $damage is refused as unreadable ($cause)', async (damage) => {
  const history = await sealedHistory(storedDocumentPath('damaged.md'));
  await pruneThrough(history.doc, history.prunable, { keepBaseKeyframe: false });
  const target = await rowsObjectHolding(history.doc, 10);
  if ('records' in damage) await fixture.db.query(damage.records(target));
  const archive = countingArchive(
    fixture.archive,
    'archive' in damage ? damage.archive(target) : undefined,
  );
  const version = encodeSqliteVersionId(history.doc.epoch, 10);

  expect(await historyOver(archive).readVersionContent({ doc: history.name, version })).toEqual({
    ok: false,
    reason: 'version-unreadable',
    cause: damage.cause,
  });
  expect(fixture.eventsNamed(REFUSED_READ)).toEqual([
    expect.objectContaining({ seq: 10, cause: `unreadable-${damage.cause}` }),
  ]);
  expect(
    await historyOver().readVersionContent({
      doc: history.name,
      version: encodeSqliteVersionId(history.doc.epoch, 5),
    }),
  ).toMatchObject({ ok: true });
});

test('an anchor missing a fragment receipt is passed over for an older anchor or the empty start', async () => {
  const history = await sealedHistory(storedDocumentPath('anchor-lost.md'));
  await pruneThrough(history.doc, history.prunable, { keepBaseKeyframe: false });
  const store = historyOver();
  const version = encodeSqliteVersionId(history.doc.epoch, 14);
  const before = await store.readVersionContent({ doc: history.name, version });
  await fixture.db.query(
    "DELETE FROM doc_archive_objects WHERE kind = 'fragment' AND payload_type = 'keyframe' AND from_seq = 12",
  );

  expect(await store.readVersionContent({ doc: history.name, version })).toEqual(before);
});

test('an uploaded object its seal never committed is ignored by reads', async () => {
  const doc = await createSealDoc(fixture, storedDocumentPath('uncommitted.md'));
  await writeLines(doc, ['one ', 'two ', 'three ']);
  await expect(
    sealArchive({
      db: fixture.db,
      archive: fixture.archive,
      leaseKey: fixture.brainId,
      docId: doc.docId,
      epoch: doc.epoch,
      now: () => T0,
      onStep: (step) => {
        if (step === 'uploaded') throw new Error('reset after upload');
      },
    }),
  ).rejects.toThrow('reset after upload');
  expect(fixture.archive.keys()).toHaveLength(1);
  await writeLines(doc, ['four ']);
  await fixture.db.transaction((tx) => {
    tx.query('DELETE FROM doc_update_chunks WHERE doc_id = ? AND seq <= 3', [doc.docId]);
    tx.query('DELETE FROM doc_updates WHERE doc_id = ? AND seq <= 3', [doc.docId]);
  });
  const archive = countingArchive(fixture.archive);
  const store = historyOver(archive);

  expect(
    await store.readVersionContent({
      doc: storedDocumentPath('uncommitted.md'),
      version: encodeSqliteVersionId(doc.epoch, 3),
    }),
  ).toEqual({ ok: false, reason: 'not-found' });
  expect(
    await store.readVersionContent({
      doc: storedDocumentPath('uncommitted.md'),
      version: encodeSqliteVersionId(doc.epoch, 4),
    }),
  ).toEqual({ ok: false, reason: 'version-unreadable', cause: 'gap' });
  expect(archive.gets()).toBe(0);
});

test('an editing period that continues below the cut lists from the cut up and names the archived version at the cut as its parent', async () => {
  const doc = await createSealDoc(fixture, storedDocumentPath('parented.md'));
  for (const [index, line] of [
    'one ',
    'two ',
    'three ',
    'four ',
    'five ',
    'six ',
    'seven ',
    'eight ',
  ].entries()) {
    await writeLines(doc, [line], `agent-${index % 2}`);
  }
  await seal(doc);
  const store = historyOver();
  const parent = encodeSqliteVersionId(doc.epoch, 4);
  const before = await store.readVersionContent({
    doc: storedDocumentPath('parented.md'),
    version: parent,
  });

  await pruneThrough(doc, 4, { keepBaseKeyframe: false });

  const listing = await store.listHistory({
    doc: storedDocumentPath('parented.md'),
    offset: 0,
    limit: 10,
  });
  expect(listing.entries.map((entry) => [entry.version, entry.startedAt, entry.endedAt])).toEqual([
    [
      encodeSqliteVersionId(doc.epoch, 8),
      new Date(T0 + 'one two three four '.length).toISOString(),
      new Date(T0 + 'one two three four five six seven '.length).toISOString(),
    ],
  ]);
  expect(listing.entries[0].contributors).toEqual([{ createdBy: null, actor: null }]);
  expect(listing.hasMore).toBe(false);
  expect(listing.entries[0].previousVersion).toBe(parent);
  expect(
    await store.readVersionContent({ doc: storedDocumentPath('parented.md'), version: parent }),
  ).toEqual(before);
});

test('a seq missing above the archived range is unreadable, naming the first seq nothing holds', async () => {
  const doc = await createSealDoc(fixture, storedDocumentPath('holed.md'));
  await writeLines(doc, ['one ', 'two ', 'three ']);
  await seal(doc);
  await writeLines(doc, ['four ', 'five ', 'six ', 'seven ']);
  await fixture.db.transaction((tx) => {
    tx.query('DELETE FROM doc_update_chunks WHERE doc_id = ? AND seq IN (2, 5, 6)', [doc.docId]);
    tx.query('DELETE FROM doc_updates WHERE doc_id = ? AND seq IN (2, 5, 6)', [doc.docId]);
  });
  const archive = countingArchive(fixture.archive);

  expect(
    await historyOver(archive).readVersionContent({
      doc: storedDocumentPath('holed.md'),
      version: encodeSqliteVersionId(doc.epoch, 7),
    }),
  ).toEqual({ ok: false, reason: 'version-unreadable', cause: 'gap' });
  expect(fixture.eventsNamed(REFUSED_READ)).toEqual([
    expect.objectContaining({ seq: 7, cause: 'unreadable-gap', firstMissingSeq: 5 }),
  ]);
  expect(archive.gets()).toBe(0);
  expect(
    await historyOver(archive).readVersionContent({
      doc: storedDocumentPath('holed.md'),
      version: encodeSqliteVersionId(doc.epoch, 4),
    }),
  ).toMatchObject({ ok: true, content: 'one two three four ' });
});

async function replayEverySeq(archive: Archive, history: History) {
  const replays = [];
  for (let seq = 1; seq <= history.doc.updates.length; seq++) {
    replays.push(await replayedAt(archive, history.name, { epoch: history.doc.epoch, seq }));
  }
  return replays;
}

test('a base version whose rows left the live log replays from the archive into the same state it had before', async () => {
  const history = await sealedHistory(storedDocumentPath('based-exec.md'));
  const archive = countingArchive(fixture.archive);
  const before = await replayEverySeq(archive, history);
  expect(archive.gets()).toBe(0);
  expect(before[1]).toMatchObject({
    result: { ok: true, version: { epoch: history.doc.epoch, seq: 2 } },
    text: `${'a'.repeat(700)}${'b'.repeat(700)}`,
  });

  await pruneThrough(history.doc, history.prunable, { keepBaseKeyframe: true });

  expect(await replayEverySeq(archive, history)).toEqual(before);
  expect(archive.gets()).toBeGreaterThan(0);
  const reads = archive.gets();
  expect(await replayedAt(archive, history.name)).toEqual(before.at(-1));
  expect(archive.gets()).toBe(reads);
  expect(fixture.eventsNamed(REFUSED_READ)).toEqual([]);
});

test('an archived base the archive cannot serve is refused as unavailable, without content', async () => {
  const history = await sealedHistory(storedDocumentPath('based-outage.md'));
  await pruneThrough(history.doc, history.prunable, { keepBaseKeyframe: true });
  const outage = new FaultInjectingArchive(fixture.archive);
  outage.failNext(100);

  expect(
    await replayedAt(outage, history.name, { epoch: history.doc.epoch, seq: 8 }),
  ).toMatchObject({
    result: { ok: false, reason: 'unavailable', cause: 'archive-unreachable' },
    text: '',
  });
  expect(fixture.eventsNamed(REFUSED_READ)).toEqual([
    expect.objectContaining({
      docId: history.doc.docId,
      seq: 8,
      read: 'base',
      cause: 'unavailable',
    }),
  ]);
});

test('an archived base whose object is missing is refused as unreadable', async () => {
  const history = await sealedHistory(storedDocumentPath('based-missing.md'));
  await pruneThrough(history.doc, history.prunable, { keepBaseKeyframe: true });
  const target = await rowsObjectHolding(history.doc, 9);
  const missing = countingArchive(fixture.archive, (key, got) =>
    key === target ? { ok: false, reason: 'not-found' } : got,
  );

  expect(
    (await replayedAt(missing, history.name, { epoch: history.doc.epoch, seq: 9 })).result,
  ).toEqual({ ok: false, reason: 'version-unreadable', cause: 'digest' });
  expect(fixture.eventsNamed(REFUSED_READ)).toEqual([
    expect.objectContaining({ seq: 9, read: 'base', cause: 'unreadable-digest' }),
  ]);
});

test('a base on a host with no archive whose log lost an unarchived seq still replays what the log holds', async () => {
  const doc = await createSealDoc(fixture, storedDocumentPath('based-holed.md'));
  await writeLines(doc, ['one ', 'two ', 'three ']);
  await fixture.db.transaction((tx) => {
    tx.query('DELETE FROM doc_update_chunks WHERE doc_id = ? AND seq = 2', [doc.docId]);
    tx.query('DELETE FROM doc_updates WHERE doc_id = ? AND seq = 2', [doc.docId]);
  });

  expect(
    await replayedAt(NULL_ARCHIVE, storedDocumentPath('based-holed.md'), {
      epoch: doc.epoch,
      seq: 3,
    }),
  ).toMatchObject({
    result: { ok: true, version: { epoch: doc.epoch, seq: 3 } },
    text: 'one ',
  });
  expect(fixture.eventsNamed(REFUSED_READ)).toEqual([]);
  expect(fixture.eventsNamed(LOG_GAP_EVENT)).toEqual([
    {
      event: LOG_GAP_EVENT,
      docId: doc.docId,
      epoch: doc.epoch,
      firstMissingSeq: 2,
      source: 'base',
    },
  ]);
});

test('a base of a document the registry does not know is not found', async () => {
  expect(
    (await replayedAt(fixture.archive, storedDocumentPath('never-created.md'))).result,
  ).toEqual({
    ok: false,
    reason: 'not-found',
  });
});
