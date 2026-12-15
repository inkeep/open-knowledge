import { randomUUID } from 'node:crypto';
import { parseDocId } from '@inkeep/openknowledge-server/storage-runtime';
import { afterEach, beforeEach, expect, test } from 'vitest';
import { applyLocalBrainMigrations } from '../db/migrate.ts';
import { type NodeBrainDb, openNodeSqliteDb } from '../db/open.ts';
import { pruneKeyframeBatch } from './keyframe-retention.ts';

const KIB = 1024;
const MIB = 1024 * KIB;

let db: NodeBrainDb;
const brain = randomUUID();
const docId = parseDocId(randomUUID());
const epoch = randomUUID();

beforeEach(async () => {
  db = openNodeSqliteDb(':memory:');
  await applyLocalBrainMigrations(db);
  await db.transaction((tx) => {
    tx.query('INSERT INTO brains (brain_id, name) VALUES (?, ?)', [brain, 'Project']);
    tx.query('INSERT INTO docs (doc_id, brain_id, name, current_epoch) VALUES (?, ?, ?, ?)', [
      docId,
      brain,
      'doc.md',
      epoch,
    ]);
  });
});

afterEach(() => {
  db.close();
});

interface Seeded {
  readonly seq: number;
  readonly logBytes: number;
  readonly totalBytes?: number;
}

async function seed(headLogBytes: number, keyframes: readonly Seeded[]): Promise<void> {
  await db.transaction((tx) => {
    tx.query('INSERT INTO doc_log_state (doc_id, epoch, head_seq, log_bytes) VALUES (?, ?, ?, ?)', [
      docId,
      epoch,
      Math.max(...keyframes.map((keyframe) => keyframe.seq)),
      headLogBytes,
    ]);
    for (const keyframe of keyframes) {
      const total = keyframe.totalBytes ?? 10 * KIB;
      tx.query(
        `INSERT INTO doc_keyframes (doc_id, epoch, upto_seq, bytes0, total_bytes, chunk_count, log_bytes)
         VALUES (?, ?, ?, x'00', ?, 1, ?)`,
        [docId, epoch, keyframe.seq, total, Math.round(keyframe.logBytes)],
      );
    }
  });
}

async function keptSeqs(): Promise<number[]> {
  for (;;) {
    const batch = await pruneKeyframeBatch(db, { docId, epoch });
    if (batch.deletedKeyframes === 0) break;
  }
  return (
    await db.query<{ upto_seq: number }>(
      'SELECT upto_seq FROM doc_keyframes WHERE doc_id = ? ORDER BY upto_seq',
      [docId],
    )
  ).rows.map((row) => Number(row.upto_seq));
}

const SMALL_STATE_LOG: readonly Seeded[] = [
  { seq: 10, logBytes: 0 },
  { seq: 20, logBytes: 1 * MIB },
  { seq: 25, logBytes: 6.2 * MIB },
  { seq: 30, logBytes: 7.6 * MIB },
  { seq: 40, logBytes: 7.7 * MIB },
  { seq: 50, logBytes: 8.1 * MIB },
  { seq: 60, logBytes: 9.9 * MIB },
  { seq: 70, logBytes: 10 * MIB },
];

test('retention keeps the first keyframe of each block within 2T + B of the head and drops the rest', async () => {
  await seed(10 * MIB, SMALL_STATE_LOG);

  expect(await keptSeqs()).toEqual([10, 30, 50, 60, 70]);
});

test('the block size and window follow the newest keyframe size', async () => {
  await seed(10 * MIB, [
    ...SMALL_STATE_LOG.slice(0, -1),
    { seq: 70, logBytes: 10 * MIB, totalBytes: 300 * KIB },
  ]);

  expect(await keptSeqs()).toEqual([10, 25, 30, 50, 60, 70]);
});

test('a keyframe a prune attempt is cutting at survives retention', async () => {
  await seed(10 * MIB, SMALL_STATE_LOG);
  await db.query(
    'INSERT INTO doc_prune_attempts (doc_id, epoch, through_seq, started_at) VALUES (?, ?, 40, 1)',
    [docId, epoch],
  );

  expect(await keptSeqs()).toEqual([10, 30, 40, 50, 60, 70]);
});

test('a blocked document releases its copy lock', async () => {
  await seed(10 * MIB, SMALL_STATE_LOG);
  await db.query(
    'INSERT INTO doc_prune_attempts (doc_id, epoch, through_seq, started_at) VALUES (?, ?, 40, 1)',
    [docId, epoch],
  );
  await db.query("UPDATE doc_log_state SET block_cause = 'gap' WHERE doc_id = ?", [docId]);

  expect(await keptSeqs()).toEqual([10, 30, 50, 60, 70]);
});
