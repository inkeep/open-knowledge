import { randomUUID } from 'node:crypto';
import type { DocumentPath } from '@inkeep/openknowledge-core/document-path';
import { storedDocumentPath } from '@inkeep/openknowledge-core/document-path';
import type { DocId } from '@inkeep/openknowledge-server/storage-runtime';
import { afterEach, beforeEach, expect, test } from 'vitest';
import * as Y from 'yjs';
import { NULL_ARCHIVE } from '../archive/archive.ts';
import type { BrainTransaction } from '../db/contract.ts';
import { applyLocalBrainMigrations } from '../db/migrate.ts';
import { type NodeBrainDb, openNodeSqliteDb } from '../db/open.ts';
import { insertUpdateFixture } from '../doclog/append.test-helper.ts';
import { ArchivedReadGate } from '../doclog/archived-reads.ts';
import { createSqliteDocRegistry, type SqliteDocRegistry } from '../registry/registry.ts';
import { insertKeyframe } from './payloads.ts';
import { createSqlitePersistence } from './persistence.ts';
import { replayDocStateInTransaction } from './replay.ts';
import { readStoredStateSize } from './stored-state-size.ts';

interface Segment {
  readonly docId: DocId;
  readonly epoch: string;
}

let db: NodeBrainDb;
let registry: SqliteDocRegistry;
let brainId: string;

beforeEach(async () => {
  db = openNodeSqliteDb(':memory:');
  await applyLocalBrainMigrations(db);
  brainId = randomUUID();
  registry = await createSqliteDocRegistry({ db, brainId });
});

afterEach(() => {
  db.close();
});

async function createdSegment(name: DocumentPath): Promise<Segment> {
  const created = await registry.create(name);
  if (!created.ok) throw new Error(`create ${name} failed: ${created.reason}`);
  const epoch = registry.currentEpochForPath(created.path);
  if (epoch === undefined) throw new Error(`no epoch for ${name}`);
  return { docId: created.id, epoch };
}

interface History {
  readonly updates: readonly Uint8Array[];
  readonly stateAfter: readonly Uint8Array[];
}

function typedHistory(words: readonly string[]): History {
  const source = new Y.Doc();
  const updates: Uint8Array[] = [];
  const stateAfter: Uint8Array[] = [];
  for (const word of words) {
    const before = Y.encodeStateVector(source);
    source.getText('source').insert(source.getText('source').length, word);
    updates.push(Y.encodeStateAsUpdate(source, before));
    stateAfter.push(Y.encodeStateAsUpdate(source));
  }
  source.destroy();
  return { updates, stateAfter };
}

async function storeUpdates(
  segment: Segment,
  updates: readonly Uint8Array[],
  firstSeq = 1,
): Promise<void> {
  await db.transaction((tx) => {
    updates.forEach((bytes, index) => {
      insertUpdateFixture(tx, {
        docId: segment.docId,
        epoch: segment.epoch,
        seq: firstSeq + index,
        bytes,
        principal: 'principal',
        session: 'writer',
        brainId,
        actorTimestamp: firstSeq + index,
        summary: null,
      });
    });
  });
}

async function storeKeyframe(segment: Segment, uptoSeq: number, bytes: Uint8Array): Promise<void> {
  await db.transaction((tx) => {
    insertKeyframe(tx, { docId: segment.docId, epoch: segment.epoch, uptoSeq, bytes });
  });
}

function byteSum(rows: readonly Uint8Array[]): number {
  return rows.reduce((total, row) => total + row.byteLength, 0);
}

function sizeOf(segment: Segment, throughSeq = Number.MAX_SAFE_INTEGER) {
  return db.transaction((tx) => readStoredStateSize(tx, segment.docId, segment.epoch, throughSeq), {
    mode: 'deferred',
  });
}

const WORDS = ['alpha ', 'beta ', 'gamma ', 'delta ', 'epsilon ', 'zeta '];

test('a document with a keyframe counts the keyframe and only the updates after it', async () => {
  const segment = await createdSegment(storedDocumentPath('keyframe-and-tail.md'));
  const history = typedHistory(WORDS);
  await storeUpdates(segment, history.updates);
  const keyframe = history.stateAfter[3];
  if (keyframe === undefined) throw new Error('fixture has no fourth state');
  await storeKeyframe(segment, 4, keyframe);

  const tail = history.updates.slice(4);
  expect(await sizeOf(segment)).toEqual({
    keyframe: { uptoSeq: 4, bytes: keyframe.byteLength },
    tailRows: tail.length,
    tailBytes: byteSum(tail),
    storedBytes: keyframe.byteLength + byteSum(tail),
  });
});

test('a document with no keyframe counts every update from the start', async () => {
  const segment = await createdSegment(storedDocumentPath('updates-only.md'));
  const history = typedHistory(WORDS);
  await storeUpdates(segment, history.updates);

  expect(await sizeOf(segment)).toEqual({
    keyframe: undefined,
    tailRows: history.updates.length,
    tailBytes: byteSum(history.updates),
    storedBytes: byteSum(history.updates),
  });
});

test('a bound below the head uses the latest keyframe at or below it and stops at the bound', async () => {
  const segment = await createdSegment(storedDocumentPath('bounded.md'));
  const history = typedHistory(WORDS);
  await storeUpdates(segment, history.updates);
  const early = history.stateAfter[1];
  const late = history.stateAfter[4];
  if (early === undefined || late === undefined) throw new Error('fixture is too short');
  await storeKeyframe(segment, 2, early);
  await storeKeyframe(segment, 5, late);

  const between = history.updates.slice(2, 4);
  expect(await sizeOf(segment, 4)).toEqual({
    keyframe: { uptoSeq: 2, bytes: early.byteLength },
    tailRows: between.length,
    tailBytes: byteSum(between),
    storedBytes: early.byteLength + byteSum(between),
  });
});

test('the size read and a rebuild read the same rows', async () => {
  const segment = await createdSegment(storedDocumentPath('agrees-with-replay.md'));
  const history = typedHistory(WORDS);
  await storeUpdates(segment, history.updates);
  const keyframe = history.stateAfter[2];
  if (keyframe === undefined) throw new Error('fixture has no third state');
  await storeKeyframe(segment, 3, keyframe);

  const { size, replayed, text } = await db.transaction(
    (tx) => {
      const doc = new Y.Doc();
      try {
        const replayed = replayDocStateInTransaction(tx, doc, segment.docId, segment.epoch);
        return {
          size: readStoredStateSize(tx, segment.docId, segment.epoch, Number.MAX_SAFE_INTEGER),
          replayed,
          text: doc.getText('source').toString(),
        };
      } finally {
        doc.destroy();
      }
    },
    { mode: 'deferred' },
  );

  expect(text).toBe(WORDS.join(''));
  expect(size.tailRows).toBe(replayed.rows);
  expect(size.keyframe?.uptoSeq).toBe(3);
  expect(size.storedBytes).toBe(keyframe.byteLength + byteSum(history.updates.slice(3)));
});

test("a document's size counts none of another document's rows or an earlier epoch's", async () => {
  const segment = await createdSegment(storedDocumentPath('measured.md'));
  const other = await createdSegment(storedDocumentPath('neighbour.md'));
  const history = typedHistory(WORDS);
  const otherHistory = typedHistory([...WORDS, ...WORDS]);
  const otherKeyframe = otherHistory.stateAfter[8];
  if (otherKeyframe === undefined) throw new Error('fixture has no ninth state');
  await storeUpdates(other, otherHistory.updates);
  await storeKeyframe(other, 9, otherKeyframe);
  await storeUpdates({ docId: segment.docId, epoch: 'earlier-epoch' }, otherHistory.updates);
  await storeUpdates(segment, history.updates);

  expect(await sizeOf(segment)).toEqual({
    keyframe: undefined,
    tailRows: history.updates.length,
    tailBytes: byteSum(history.updates),
    storedBytes: byteSum(history.updates),
  });
});

test('the size read never selects a stored payload', async () => {
  const segment = await createdSegment(storedDocumentPath('no-payload-read.md'));
  const history = typedHistory(WORDS);
  await storeUpdates(segment, history.updates);
  const keyframe = history.stateAfter[2];
  if (keyframe === undefined) throw new Error('fixture has no third state');
  await storeKeyframe(segment, 3, keyframe);

  const statements: string[] = [];
  const size = await db.transaction(
    (tx) => {
      const recording: BrainTransaction = {
        query: (text, params) => {
          statements.push(text);
          return tx.query(text, params);
        },
        nested: (body) => tx.nested(body),
        wrote: (entity) => tx.wrote(entity),
      };
      return readStoredStateSize(recording, segment.docId, segment.epoch, Number.MAX_SAFE_INTEGER);
    },
    { mode: 'deferred' },
  );

  expect(size.tailRows).toBe(WORDS.length - 3);
  expect(statements.length).toBeGreaterThan(0);
  for (const statement of statements) {
    expect(statement).not.toMatch(/\bbytes0\b/);
    expect(statement).not.toMatch(/_chunks\b/);
  }
});

function storedSizeThroughPersistence(name: DocumentPath) {
  const persistence = createSqlitePersistence({
    archivedReads: new ArchivedReadGate(),
    archive: NULL_ARCHIVE,
    db,
    registry,
  });
  if (persistence.readStoredStateSize === undefined)
    throw new Error('persistence has no stored size reader');
  return persistence.readStoredStateSize(name);
}

test('the persistence reports the stored size of a page it knows by name', async () => {
  const segment = await createdSegment(storedDocumentPath('known-page.md'));
  const history = typedHistory(WORDS);
  await storeUpdates(segment, history.updates);
  const keyframe = history.stateAfter[1];
  if (keyframe === undefined) throw new Error('fixture has no second state');
  await storeKeyframe(segment, 2, keyframe);

  const tail = history.updates.slice(2);
  expect(await storedSizeThroughPersistence(storedDocumentPath('known-page.md'))).toEqual({
    keyframe: { uptoSeq: 2, bytes: keyframe.byteLength },
    tailRows: tail.length,
    tailBytes: byteSum(tail),
    storedBytes: keyframe.byteLength + byteSum(tail),
  });
});

test('the persistence reports no stored size for a page it has never stored', async () => {
  await createdSegment(storedDocumentPath('some-other-page.md'));

  expect(
    await storedSizeThroughPersistence(storedDocumentPath('never-created.md')),
  ).toBeUndefined();
});
