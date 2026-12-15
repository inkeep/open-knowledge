import { expect, onTestFinished, test } from 'vitest';
import type { BrainQueryable } from './contract.ts';
import { applyLocalBrainMigrations } from './migrate.ts';
import { openNodeSqliteDb } from './open.ts';

async function countsOf(db: BrainQueryable) {
  const count = async (table: string) =>
    Number((await db.query<{ n: number }>(`SELECT COUNT(*) AS n FROM ${table}`)).rows[0]?.n);
  return {
    doc_seal_attempts: await count('doc_seal_attempts'),
    doc_prune_attempts: await count('doc_prune_attempts'),
    doc_archive_objects: await count('doc_archive_objects'),
    archive_pacing: await count('archive_pacing'),
    archive_prune_state: await count('archive_prune_state'),
  };
}

async function v1ArchiveStorage(db: BrainQueryable) {
  const tables = await db.query<{ name: string }>(
    "SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'doc_segments'",
  );
  const columns = await db.query<{ name: string }>(
    "SELECT name FROM pragma_table_info('doc_log_state') WHERE name IN ('prune_verified_through', 'archive_checked_through')",
  );
  return [...tables.rows, ...columns.rows].map(({ name }) => name);
}

test('a new brain has empty archive tables and no v1 archive storage', async () => {
  const db = openNodeSqliteDb(':memory:');
  onTestFinished(() => db.close());
  await applyLocalBrainMigrations(db);
  expect(await v1ArchiveStorage(db)).toEqual([]);
  expect(await countsOf(db)).toEqual({
    doc_seal_attempts: 0,
    doc_prune_attempts: 0,
    doc_archive_objects: 0,
    archive_pacing: 0,
    archive_prune_state: 0,
  });
});
