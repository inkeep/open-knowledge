import { mkdtemp, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { applyLocalBrainMigrations as applyLocalProjectMigrations } from '@inkeep/openknowledge-sqlite-storage/db/migrate';
import { openNodeSqliteDb } from '@inkeep/openknowledge-sqlite-storage/db/open';
import { expect, onTestFinished, test } from 'vitest';
import { BASE_SEQS_TEXT } from './file-sync.ts';

test('a pass reads every base sequence number from an index, without reading the stored bytes', async () => {
  const dir = await realpath(await mkdtemp(join(tmpdir(), 'ok-filesync-base-scan-')));
  const db = openNodeSqliteDb(join(dir, 'project.sqlite'));
  onTestFinished(async () => {
    db.close();
    await rm(dir, { recursive: true, force: true });
  });
  await applyLocalProjectMigrations(db);

  const plan = await db.query<{ detail: string }>(`EXPLAIN QUERY PLAN ${BASE_SEQS_TEXT}`, [
    'workspace',
  ]);

  expect(plan.rows.map((row) => row.detail)).toEqual([
    'SEARCH base_content USING COVERING INDEX idx_base_content_seq (workspace_id=?)',
  ]);
});
