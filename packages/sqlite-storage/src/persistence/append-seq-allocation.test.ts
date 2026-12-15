import { randomUUID } from 'node:crypto';
import { parseDocId, StaleStagedWriteError } from '@inkeep/openknowledge-server/storage-runtime';
import { afterEach, beforeEach, expect, test } from 'vitest';
import * as Y from 'yjs';
import { applyLocalBrainMigrations } from '../db/migrate.ts';
import { type NodeBrainDb, openNodeSqliteDb } from '../db/open.ts';
import { PAYLOAD_CHUNK_BYTES } from '../db/storage-limits.ts';
import { insertUpdateFixture } from '../doclog/append.test-helper.ts';
import { appendLogUpdate, appendLogUpdates } from '../doclog/append.ts';
import { highestLogSeqs, storedLogHeads } from '../doclog/log-heads.test-helper.ts';
import { EMPTY_LOG_HEAD, readLogHead } from '../doclog/log-state.ts';
import { type AppendInput, UpdateAppender } from './append.ts';

let db: NodeBrainDb;
let appender: UpdateAppender;
let source: Y.Doc;
const brain = randomUUID();
const doc = parseDocId(randomUUID());
const epoch = randomUUID();

beforeEach(async () => {
  db = openNodeSqliteDb(':memory:');
  await applyLocalBrainMigrations(db);
  source = new Y.Doc();
  appender = new UpdateAppender({ db, fence: { assertFenceTokenSync: () => undefined } });
  await db.transaction((tx) => {
    tx.query('INSERT INTO brains (brain_id, name) VALUES (?, ?)', [brain, 'Project']);
    tx.query('INSERT INTO docs (doc_id, brain_id, name, current_epoch) VALUES (?, ?, ?, ?)', [
      doc,
      brain,
      'doc.md',
      epoch,
    ]);
  });
});

afterEach(() => {
  appender.destroy();
  source.destroy();
  db.close();
});

function nextUpdate(text: string): Uint8Array {
  const state = Y.encodeStateVector(source);
  source.getText('source').insert(source.getText('source').length, text);
  return Y.encodeStateAsUpdate(source, state);
}

function update(text: string): AppendInput {
  return {
    epoch,
    bytes: nextUpdate(text),
    metadata: {
      actor: 'agent-exec',
      session: 'writer',
      onBehalfOf: 'principal',
      workspace: brain,
      doc,
      timestamp: Date.now(),
      summary: 'Edit file',
    },
  };
}

async function append(text: string) {
  return appender.append(update(text), 'fail-fast');
}

async function deleteLogRows(): Promise<void> {
  await db.query('DELETE FROM doc_updates WHERE doc_id = ? AND epoch = ?', [doc, epoch]);
}

async function directInsertAtHead(text: string): Promise<number> {
  return db.transaction((tx) => {
    const head =
      tx.query<{ seq: number }>(
        'SELECT COALESCE(MAX(seq), 0) AS seq FROM doc_updates WHERE doc_id = ? AND epoch = ?',
        [doc, epoch],
      ).rows[0]?.seq ?? 0;
    insertUpdateFixture(tx, {
      docId: doc,
      epoch,
      seq: head + 1,
      bytes: nextUpdate(text),
      principal: 'file-system',
      session: 'filesync:test',
      brainId: brain,
      actorTimestamp: Date.now(),
    });
    return head + 1;
  });
}

test('an append after a direct filesync insert takes the next seq instead of colliding', async () => {
  expect(await append('# one\n')).toMatchObject({ firstSeq: 1, lastSeq: 1 });
  expect(await directInsertAtHead('two\n')).toBe(2);
  expect(await append('three\n')).toMatchObject({ firstSeq: 3, lastSeq: 3 });
  expect(await directInsertAtHead('four\n')).toBe(4);
  expect(await directInsertAtHead('five\n')).toBe(5);
  expect(await append('six\n')).toMatchObject({ firstSeq: 6, lastSeq: 6 });
  const seqs = (
    await db.query<{ seq: number }>(
      'SELECT seq FROM doc_updates WHERE doc_id = ? AND epoch = ? ORDER BY seq',
      [doc, epoch],
    )
  ).rows.map((row) => Number(row.seq));
  expect(seqs).toEqual([1, 2, 3, 4, 5, 6]);
});

test('a batch append after a direct filesync insert continues the sequence', async () => {
  await append('# one\n');
  await directInsertAtHead('two\n');
  const results = await appender.appendBatch(
    [
      {
        epoch,
        bytes: nextUpdate('three\n'),
        metadata: {
          actor: 'agent-exec',
          session: 'writer',
          onBehalfOf: 'principal',
          workspace: brain,
          doc,
          timestamp: Date.now(),
          summary: 'Edit file',
        },
      },
      {
        epoch,
        bytes: nextUpdate('four\n'),
        metadata: {
          actor: 'agent-exec',
          session: 'writer',
          onBehalfOf: 'principal',
          workspace: brain,
          doc,
          timestamp: Date.now(),
          summary: 'Edit file',
        },
      },
    ],
    'fail-fast',
  );
  expect(results).toMatchObject({ firstSeq: 3, lastSeq: 4 });
});

test('appends keep allocating above the stored head after the rows below it are deleted', async () => {
  await append('# one\n');
  await append('two\n');
  await append('three\n');
  await deleteLogRows();

  expect(await append('four\n')).toMatchObject({ firstSeq: 4, lastSeq: 4 });
  expect(await storedLogHeads(db)).toEqual([{ doc, epoch, head: 4 }]);
});

test('a staged write checks its expected head against the stored head, not the rows that remain', async () => {
  await append('# one\n');
  await append('two\n');
  await append('three\n');
  await deleteLogRows();

  await expect(
    appender.appendAtomic([update('stale\n')], undefined, undefined, [{ doc, epoch, seq: 2 }]),
  ).rejects.toBeInstanceOf(StaleStagedWriteError);
  expect(
    await appender.appendAtomic([update('fresh\n')], undefined, undefined, [
      { doc, epoch, seq: 3 },
    ]),
  ).toMatchObject([{ doc, epoch, firstSeq: 4, lastSeq: 4 }]);
});

test('a document with no rows reads the one empty log head, and a staged write based on it lands at seq 1', async () => {
  expect(await db.transaction((tx) => readLogHead(tx, doc, epoch))).toBe(EMPTY_LOG_HEAD);
  await expect(
    appender.appendAtomic([update('# one\n')], undefined, undefined, [{ doc, epoch, seq: -1 }]),
  ).rejects.toBeInstanceOf(StaleStagedWriteError);
  expect(
    await appender.appendAtomic([update('# one\n')], undefined, undefined, [
      { doc, epoch, seq: EMPTY_LOG_HEAD },
    ]),
  ).toMatchObject([{ firstSeq: 1, lastSeq: 1 }]);
});

test('racing appends from two appenders take unique, contiguous seqs', async () => {
  const other = new UpdateAppender({ db, fence: { assertFenceTokenSync: () => undefined } });
  try {
    const results = await Promise.all(
      Array.from({ length: 24 }, (_, i) =>
        (i % 2 === 0 ? appender : other).appendBatch(
          [update(`line ${i}a\n`), update(`line ${i}b\n`)],
          'fail-fast',
        ),
      ),
    );
    const seqs = results.flatMap((result) => [result.firstSeq, result.lastSeq]);
    expect(seqs.toSorted((a, b) => Number(a) - Number(b))).toEqual(
      Array.from({ length: 48 }, (_, i) => i + 1),
    );
    expect(await storedLogHeads(db)).toEqual(await highestLogSeqs(db));
    expect(await storedLogHeads(db)).toEqual([{ doc, epoch, head: 48 }]);
  } finally {
    other.destroy();
  }
});

test('an empty log append does not create log state or write bookkeeping', async () => {
  expect(
    await db.transaction((tx) =>
      appendLogUpdates(tx, {
        docId: doc,
        epoch,
        updates: [],
        maxBoundParameters: db.maxBoundParameters,
      }),
    ),
  ).toEqual({ rows: 0, bytes: 0, firstSeq: null, lastSeq: null });
  expect((await db.query('SELECT * FROM doc_log_state')).rows).toEqual([]);
  expect((await db.query('SELECT * FROM recent_writes')).rows).toEqual([]);
});

test.each(['scalar', 'batch'] as const)(
  '%s append rolls back rows, overflow bytes, head and recent writes when content bookkeeping fails',
  async (mode) => {
    const before = (await db.query('SELECT content_modified_at FROM docs WHERE doc_id = ?', [doc]))
      .rows;
    await db.query(`CREATE TRIGGER reject_content BEFORE UPDATE OF content_modified_at ON docs
      BEGIN SELECT RAISE(ABORT, 'content bookkeeping failed'); END`);
    const input = {
      bytes: new Uint8Array(PAYLOAD_CHUNK_BYTES + 1).fill(42),
      principal: 'owner',
      actor: 'agent',
      session: 'writer',
      brainId: brain,
      actorTimestamp: Date.now(),
      command: { hash: 'command-hash' },
    };
    await expect(
      db.transaction((tx) =>
        mode === 'scalar'
          ? appendLogUpdate(tx, { ...input, docId: doc, epoch })
          : appendLogUpdates(tx, {
              docId: doc,
              epoch,
              updates: [input],
              maxBoundParameters: db.maxBoundParameters,
            }),
      ),
    ).rejects.toThrow('content bookkeeping failed');
    for (const table of ['doc_updates', 'doc_update_chunks', 'doc_log_state', 'recent_writes'])
      expect((await db.query(`SELECT * FROM ${table}`)).rows).toEqual([]);
    expect(
      (await db.query('SELECT content_modified_at FROM docs WHERE doc_id = ?', [doc])).rows,
    ).toEqual(before);
  },
);
