import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, test } from 'vitest';
import { DEFAULT_SEAL_THRESHOLDS } from '../doclog/archive-settings.ts';
import { applySealThresholds } from '../doclog/seal-thresholds.ts';
import { seedLogDocuments } from './doc-log-state-scenario.test-helper.ts';
import { applyLocalBrainMigrations } from './migrate.ts';
import { type NodeBrainDb, openNodeSqliteDb } from './open.ts';

const dirs: string[] = [];
const handles: NodeBrainDb[] = [];

afterEach(() => {
  for (const handle of handles.splice(0)) handle.close();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function freshDb(): NodeBrainDb {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'ok-doc-log-state-')));
  dirs.push(dir);
  const db = openNodeSqliteDb(join(dir, 'project.sqlite'));
  handles.push(db);
  return db;
}

test('a fresh brain database starts with no stored heads', async () => {
  const db = freshDb();
  await applyLocalBrainMigrations(db);

  expect((await db.query('SELECT * FROM doc_log_state')).rows).toEqual([]);
});

test('a new brain has no update log session index and keeps the seal clock on its own indexes and triggers', async () => {
  const db = freshDb();
  await applyLocalBrainMigrations(db);
  const names = async (type: string, table: string) =>
    (
      await db.query<{ name: string }>(
        `SELECT name FROM sqlite_master WHERE type = ? AND tbl_name = ? AND sql IS NOT NULL ORDER BY name`,
        [type, table],
      )
    ).rows.map((row) => row.name);

  expect(await names('index', 'doc_updates')).toEqual([]);
  expect(await names('index', 'doc_log_state')).toEqual([
    'doc_log_state_block_retry_at_idx',
    'doc_log_state_park_retry_at_idx',
    'doc_log_state_pending_since_idx',
    'doc_log_state_seal_due_at_idx',
    'doc_log_state_seal_failed_at_idx',
  ]);
  expect(await names('trigger', 'doc_log_state')).toEqual([
    'brain_feed_log_head_insert',
    'brain_feed_log_head_update',
    'doc_log_state_seal_due_insert',
    'doc_log_state_seal_due_update',
  ]);
  expect(await names('trigger', 'docs')).toContain('doc_log_state_seal_due_doc_change');
});

test('a populated brain puts nothing on the seal clock until the thresholds are applied, then every live pending document', async () => {
  const db = freshDb();
  await applyLocalBrainMigrations(db);
  await seedLogDocuments(db);
  await db.query(
    `INSERT INTO doc_log_state (doc_id, epoch, head_seq, pending_bytes, pending_since, last_edit_at) VALUES
       ('doc-a', 'epoch-a1', 3, 6, 10, 12),
       ('doc-a', 'epoch-a2', 2, 4, 20, 21),
       ('doc-b', 'epoch-b1', 5, 13, 30, 34),
       ('doc-d', 'epoch-d1', 1, 2, 40, 40)`,
  );
  const clock = async () =>
    (
      await db.query<{ doc_id: string; epoch: string; seal_due_at: number | null }>(
        'SELECT doc_id, epoch, seal_due_at FROM doc_log_state ORDER BY doc_id, epoch',
      )
    ).rows.map((row) => [row.doc_id, row.epoch, row.seal_due_at]);

  expect(await clock()).toEqual([
    ['doc-a', 'epoch-a1', null],
    ['doc-a', 'epoch-a2', null],
    ['doc-b', 'epoch-b1', null],
    ['doc-d', 'epoch-d1', null],
  ]);

  await db.transaction((tx) => applySealThresholds(tx, DEFAULT_SEAL_THRESHOLDS));

  const maxWait = DEFAULT_SEAL_THRESHOLDS.maxWaitMs;
  expect(await clock()).toEqual([
    ['doc-a', 'epoch-a1', null],
    ['doc-a', 'epoch-a2', 20 + maxWait],
    ['doc-b', 'epoch-b1', 30 + maxWait],
    ['doc-d', 'epoch-d1', null],
  ]);
});
