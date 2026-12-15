import { randomUUID } from 'node:crypto';
import type { DocumentPath } from '@inkeep/openknowledge-core/document-path';
import { storedDocumentPath } from '@inkeep/openknowledge-core/document-path';
import {
  type CollaborationPersistence,
  type DocId,
  setRuntimeLoggerFactory,
} from '@inkeep/openknowledge-server/storage-runtime';
import { afterEach, beforeEach, describe, expect, test } from 'vitest';
import * as Y from 'yjs';
import { NULL_ARCHIVE } from '../archive/archive.ts';
import { applyLocalBrainMigrations } from '../db/migrate.ts';
import { type NodeBrainDb, openNodeSqliteDb } from '../db/open.ts';
import { SqliteHistoryStore } from '../history/history-store.ts';
import { UpdateAppender } from '../persistence/append.ts';
import { KeyframeWriter } from '../persistence/keyframe.ts';
import { insertKeyframe } from '../persistence/payloads.ts';
import { createSqlitePersistence } from '../persistence/persistence.ts';
import { replayContiguous, replayDocState } from '../persistence/replay.ts';
import { createSqliteDocRegistry, type SqliteDocRegistry } from '../registry/registry.ts';
import { insertUpdateFixture } from './append.test-helper.ts';
import { ArchivedReadGate } from './archived-reads.ts';
import { readLogBlock } from './log-state.ts';

interface LogRecord {
  readonly level: string;
  readonly data: unknown;
  readonly message: string;
}

interface Fixture {
  readonly name: DocumentPath;
  readonly docId: DocId;
  readonly epoch: string;
  readonly head: number;
  readonly firstMissingSeq: number;
}

const WORDS = ['one ', 'two ', 'three ', 'four ', 'five ', 'six ', 'seven '];

let db: NodeBrainDb;
let registry: SqliteDocRegistry;
let appender: UpdateAppender;
let brainId: string;
let records: LogRecord[];
const residents: Y.Doc[] = [];

beforeEach(async ({ onTestFinished }) => {
  db = openNodeSqliteDb(':memory:');
  await applyLocalBrainMigrations(db);
  brainId = randomUUID();
  registry = await createSqliteDocRegistry({ db, brainId });
  appender = new UpdateAppender({ db, fence: { assertFenceTokenSync: () => undefined } });
  records = [];
  const runtimeLoggers = setRuntimeLoggerFactory(() => ({
    error: (data, message) => records.push({ level: 'error', data, message }),
    warn: (data, message) => records.push({ level: 'warn', data, message }),
    info: (data, message) => records.push({ level: 'info', data, message }),
    debug: (data, message) => records.push({ level: 'debug', data, message }),
  }));
  onTestFinished(() => {
    setRuntimeLoggerFactory(runtimeLoggers);
  });
});

afterEach(() => {
  for (const doc of residents.splice(0)) doc.destroy();
  appender.destroy();
  db.close();
});

function eventsNamed(event: string): unknown[] {
  return records
    .map((record) => record.data)
    .filter(
      (data) =>
        typeof data === 'object' && data !== null && 'event' in data && data.event === event,
    );
}

function gapEvents(): unknown[] {
  return eventsNamed('doclog.seq-gap');
}

async function createdDoc(
  name: DocumentPath,
): Promise<{ readonly docId: DocId; readonly epoch: string }> {
  const created = await registry.create(name);
  if (!created.ok) throw new Error(`create ${name} failed: ${created.reason}`);
  const epoch = registry.currentEpochForPath(name);
  if (epoch === undefined) throw new Error(`no epoch for ${name}`);
  return { docId: created.id, epoch };
}

function wordUpdates(words: readonly string[]): Uint8Array[] {
  const source = new Y.Doc();
  const updates = words.map((word) => {
    const before = Y.encodeStateVector(source);
    source.getText('source').insert(source.getText('source').length, word);
    return Y.encodeStateAsUpdate(source, before);
  });
  source.destroy();
  return updates;
}

async function storeRows(
  doc: { readonly docId: DocId; readonly epoch: string },
  rows: readonly (readonly [seq: number, bytes: Uint8Array])[],
): Promise<void> {
  await db.transaction((tx) => {
    for (const [seq, bytes] of rows)
      insertUpdateFixture(tx, {
        docId: doc.docId,
        epoch: doc.epoch,
        seq,
        bytes,
        principal: 'principal',
        session: 'writer',
        brainId,
        actorTimestamp: seq,
        summary: null,
      });
  });
}

async function deletedRowFixture(): Promise<Fixture> {
  const doc = await createdDoc(storedDocumentPath('deleted-row.md'));
  await storeRows(
    doc,
    wordUpdates(WORDS).map((bytes, index) => [index + 1, bytes] as const),
  );
  await db.query('DELETE FROM doc_updates WHERE doc_id = ? AND epoch = ? AND seq = 4', [
    doc.docId,
    doc.epoch,
  ]);
  return { name: storedDocumentPath('deleted-row.md'), ...doc, head: 7, firstMissingSeq: 4 };
}

async function latestOnlyFixture(): Promise<Fixture> {
  const doc = await createdDoc(storedDocumentPath('latest-only.md'));
  const collapsed = new Y.Doc();
  collapsed.getText('source').insert(0, WORDS.join(''));
  await storeRows(doc, [[7, Y.encodeStateAsUpdate(collapsed)]]);
  collapsed.destroy();
  return { name: storedDocumentPath('latest-only.md'), ...doc, head: 7, firstMissingSeq: 1 };
}

async function importedGapFixture(): Promise<Fixture> {
  const doc = await createdDoc(storedDocumentPath('imported-gap.md'));
  const updates = wordUpdates(WORDS);
  await storeRows(
    doc,
    updates.flatMap((bytes, index) => (index === 3 ? [] : [[index + 1, bytes] as const])),
  );
  const snapshot = new Y.Doc();
  await replayDocState(db, snapshot, doc.docId, doc.epoch, 7);
  const bytes = Y.encodeStateAsUpdate(snapshot);
  snapshot.destroy();
  await db.transaction((tx) =>
    insertKeyframe(tx, { docId: doc.docId, epoch: doc.epoch, uptoSeq: 7, bytes }),
  );
  return { name: storedDocumentPath('imported-gap.md'), ...doc, head: 7, firstMissingSeq: 4 };
}

async function missingHeadRowsFixture(): Promise<Fixture> {
  const doc = await createdDoc(storedDocumentPath('missing-head-rows.md'));
  await storeRows(
    doc,
    wordUpdates(WORDS).map((bytes, index) => [index + 1, bytes] as const),
  );
  await db.query('DELETE FROM doc_updates WHERE doc_id = ? AND epoch = ? AND seq >= 6', [
    doc.docId,
    doc.epoch,
  ]);
  return { name: storedDocumentPath('missing-head-rows.md'), ...doc, head: 7, firstMissingSeq: 6 };
}

const GAP_FIXTURES = [
  ['a deleted row', deletedRowFixture],
  ['missing rows at the head', missingHeadRowsFixture],
  ['the latest-only shape', latestOnlyFixture],
  ['an imported gap under a head keyframe', importedGapFixture],
] as const;

type LoadPayload = Parameters<
  NonNullable<CollaborationPersistence['extension']['onLoadDocument']>
>[0];

async function load(persistence: CollaborationPersistence, name: DocumentPath): Promise<Y.Doc> {
  const document = new Y.Doc();
  residents.push(document);
  await persistence.extension.onLoadDocument?.({
    document,
    documentName: name,
  } as unknown as LoadPayload);
  return document;
}

function writingPersistence(keyframeWriter?: KeyframeWriter): CollaborationPersistence {
  return createSqlitePersistence({
    archivedReads: new ArchivedReadGate(),
    archive: NULL_ARCHIVE,
    db,
    registry,
    write: { appender, brainId, ...(keyframeWriter ? { keyframeWriter } : {}) },
  });
}

function blockOf(fixture: Fixture) {
  return db.transaction((tx) => readLogBlock(tx, fixture.docId, fixture.epoch), {
    mode: 'deferred',
  });
}

function keyframeSeqs(fixture: Fixture): Promise<number[]> {
  return db
    .query<{ upto_seq: number }>(
      'SELECT upto_seq FROM doc_keyframes WHERE doc_id = ? AND epoch = ? ORDER BY upto_seq',
      [fixture.docId, fixture.epoch],
    )
    .then(({ rows }) => rows.map((row) => Number(row.upto_seq)));
}

async function appendWords(fixture: Fixture, words: readonly string[]): Promise<void> {
  const source = new Y.Doc();
  await replayDocState(db, source, fixture.docId, fixture.epoch);
  for (const word of words) {
    const before = Y.encodeStateVector(source);
    source.getText('source').insert(source.getText('source').length, word);
    await appender.append({
      epoch: fixture.epoch,
      bytes: Y.encodeStateAsUpdate(source, before),
      metadata: {
        actor: 'agent-exec',
        session: 'writer',
        onBehalfOf: 'principal',
        workspace: brainId,
        doc: fixture.docId,
        timestamp: Date.now(),
        summary: undefined,
      },
    });
  }
  source.destroy();
}

describe('replay across a missing seq', () => {
  test.each(GAP_FIXTURES)(
    'a replay that meets %s refuses and names the first missing seq instead of partial state',
    async (_shape, build) => {
      const fixture = await build();
      const target = new Y.Doc();
      const replay = await replayContiguous(db, target, fixture.docId, fixture.epoch, 6);
      expect(replay).toEqual({
        ok: false,
        reason: 'gap',
        firstMissingSeq: fixture.firstMissingSeq,
      });
      expect(target.getText('source').toString()).toBe('');
      target.destroy();
    },
  );

  test('a replay whose base keyframe sits above the gap reaches its target', async () => {
    const fixture = await importedGapFixture();
    const target = new Y.Doc();
    const replay = await replayContiguous(db, target, fixture.docId, fixture.epoch, 7);
    expect(replay).toEqual({ ok: true, rows: 0, seq: 7 });
    target.destroy();
  });

  test('a contiguous log replays to its target in full', async () => {
    const doc = await createdDoc(storedDocumentPath('contiguous.md'));
    await storeRows(
      doc,
      wordUpdates(WORDS).map((bytes, index) => [index + 1, bytes] as const),
    );
    const target = new Y.Doc();
    const replay = await replayContiguous(db, target, doc.docId, doc.epoch, 6);
    expect(replay).toEqual({ ok: true, rows: 6, seq: 6 });
    expect(target.getText('source').toString()).toBe(WORDS.slice(0, 6).join(''));
    target.destroy();
  });
});

describe('loading a document whose log is missing a seq', () => {
  test.each(GAP_FIXTURES)(
    'a document with %s loads, emits one gap event and is blocked with cause gap',
    async (_shape, build) => {
      const fixture = await build();
      const tolerant = new Y.Doc();
      await replayDocState(db, tolerant, fixture.docId, fixture.epoch);

      const document = await load(writingPersistence(), fixture.name);

      expect(document.getText('source').toString()).toBe(tolerant.getText('source').toString());
      expect(gapEvents()).toEqual([
        {
          event: 'doclog.seq-gap',
          docId: fixture.docId,
          epoch: fixture.epoch,
          firstMissingSeq: fixture.firstMissingSeq,
          source: 'load',
        },
      ]);
      expect(await blockOf(fixture)).toBe('gap');
      tolerant.destroy();
    },
  );

  test('a seq-contiguous log with only a causal hole is not blocked, and the causal detector still reports it', async () => {
    const doc = await createdDoc(storedDocumentPath('causal-hole.md'));
    const [first, , third] = wordUpdates(['alpha ', 'bravo ', 'charlie ']);
    if (!first || !third) throw new Error('missing causal atoms');
    await storeRows(doc, [
      [1, first],
      [2, third],
    ]);

    const document = await load(writingPersistence(), storedDocumentPath('causal-hole.md'));

    expect(document.getText('source').toString()).toBe('alpha ');
    expect(gapEvents()).toEqual([]);
    expect(
      await db.transaction((tx) => readLogBlock(tx, doc.docId, doc.epoch), { mode: 'deferred' }),
    ).toBeNull();
    expect(records.map((record) => record.message)).toContain(
      'cloud load: durable log replayed to a causal gap; investigate before restart',
    );
  });

  test('a gap-blocked document still accepts edits after it loads', async () => {
    const fixture = await deletedRowFixture();
    await load(writingPersistence(), fixture.name);

    await appendWords(fixture, ['eight ']);

    const stored = new Y.Doc();
    const replayed = await replayDocState(db, stored, fixture.docId, fixture.epoch);
    expect(replayed.seq).toBe(fixture.head + 1);
    expect(stored.getText('source').toString()).toContain('eight ');
    stored.destroy();
  });
});

describe('keyframes for a document whose log is missing a seq', () => {
  test('a resident gap-blocked document gets no cadence keyframe above the gap', async () => {
    const fixture = await importedGapFixture();
    const keyframeWriter = new KeyframeWriter({ db, cadence: 2 });
    await load(writingPersistence(keyframeWriter), fixture.name);
    const before = await keyframeSeqs(fixture);

    await appendWords(fixture, ['eight ', 'nine ']);
    const outcome = await keyframeWriter.recordAppend({
      docId: fixture.docId,
      epoch: fixture.epoch,
      count: 2,
      bytes: 0,
    });

    expect(outcome).toEqual({ written: false, reason: 'gap-blocked' });
    expect(await keyframeSeqs(fixture)).toEqual(before);
  });

  test('a gap-blocked document that is not resident gets no scratch keyframe above the gap', async () => {
    const fixture = await importedGapFixture();
    await load(writingPersistence(), fixture.name);
    const before = await keyframeSeqs(fixture);
    const keyframeWriter = new KeyframeWriter({ db, cadence: 2 });

    await appendWords(fixture, ['eight ', 'nine ']);
    const outcome = await keyframeWriter.recordAppend({
      docId: fixture.docId,
      epoch: fixture.epoch,
      count: 2,
      bytes: 0,
    });

    expect(outcome).toEqual({ written: false, reason: 'gap-blocked' });
    expect(await keyframeSeqs(fixture)).toEqual(before);
  });

  test('a scratch keyframe that meets a gap is refused and blocks the document', async () => {
    const fixture = await deletedRowFixture();
    const keyframeWriter = new KeyframeWriter({ db, cadence: 2 });

    const outcome = await keyframeWriter.recordAppend({
      docId: fixture.docId,
      epoch: fixture.epoch,
      count: 1,
      bytes: 0,
    });

    expect(outcome).toEqual({ written: false, reason: 'gap-blocked' });
    expect(await keyframeSeqs(fixture)).toEqual([]);
    expect(await blockOf(fixture)).toBe('gap');
    expect(gapEvents()).toEqual([
      {
        event: 'doclog.seq-gap',
        docId: fixture.docId,
        epoch: fixture.epoch,
        firstMissingSeq: 4,
        source: 'keyframe',
      },
    ]);
  });
});

describe('history over a log that is missing a seq', () => {
  test('a version read that would cross the gap is unreadable, with one refused-read event naming the first missing seq', async () => {
    const fixture = await deletedRowFixture();
    const store = new SqliteHistoryStore({
      archivedReads: new ArchivedReadGate(),
      archive: NULL_ARCHIVE,
      db,
      registry,
    });

    const read = await store.readVersionContent({
      doc: fixture.name,
      version: `${fixture.epoch}.6`,
    });

    expect(read).toEqual({ ok: false, reason: 'version-unreadable', cause: 'gap' });
    expect(eventsNamed('doclog.version-read-refused')).toEqual([
      {
        event: 'doclog.version-read-refused',
        docId: fixture.docId,
        epoch: fixture.epoch,
        seq: 6,
        read: 'entry',
        cause: 'unreadable-gap',
        firstMissingSeq: 4,
      },
    ]);
  });

  test('an edit above a later gap reads from a keyframe at its exact seq', async () => {
    const fixture = await deletedRowFixture();
    const keyframeText = WORDS.join('');
    const keyframe = new Y.Doc();
    keyframe.getText('source').insert(0, keyframeText);
    const bytes = Y.encodeStateAsUpdate(keyframe);
    keyframe.destroy();
    await db.transaction((tx) =>
      insertKeyframe(tx, { docId: fixture.docId, epoch: fixture.epoch, uptoSeq: 7, bytes }),
    );
    const store = new SqliteHistoryStore({
      archivedReads: new ArchivedReadGate(),
      archive: NULL_ARCHIVE,
      db,
      registry,
    });

    const read = await store.readVersionContent({
      doc: fixture.name,
      version: `${fixture.epoch}.7`,
    });

    expect(read).toMatchObject({ ok: true, content: keyframeText });
    expect(eventsNamed('doclog.version-read-refused')).toEqual([]);
  });

  test('a version below the gap still reads', async () => {
    const fixture = await deletedRowFixture();
    const store = new SqliteHistoryStore({
      archivedReads: new ArchivedReadGate(),
      archive: NULL_ARCHIVE,
      db,
      registry,
    });

    const read = await store.readVersionContent({
      doc: fixture.name,
      version: `${fixture.epoch}.3`,
    });

    expect(read).toMatchObject({ ok: true, content: WORDS.slice(0, 3).join('') });
  });
});
