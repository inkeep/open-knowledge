import { expect, onTestFinished, test } from 'vitest';
import { applyLocalBrainMigrations } from './migrate.ts';
import { type NodeBrainDb, openNodeSqliteDb } from './open.ts';

async function columns(db: NodeBrainDb, table: string): Promise<string[]> {
  return (await db.query<{ name: string }>(`PRAGMA table_info(${table})`)).rows.map(
    (row) => row.name,
  );
}

test('a new brain stores only current identity fields and projects document renames', async () => {
  const db = openNodeSqliteDb(':memory:');
  onTestFinished(() => db.close());
  await applyLocalBrainMigrations(db);

  expect(await columns(db, 'brain_identity_state')).toEqual([
    'singleton',
    'revision',
    'snapshot_hash',
    'suspended',
  ]);
  expect(await columns(db, 'project_sessions')).toEqual([]);
  expect(await columns(db, 'docs')).not.toContain('search_admission');
  expect(await columns(db, 'assets')).not.toContain('last_seen_at');

  await db.query("INSERT INTO brains (brain_id, name) VALUES ('p', 'Brain')");
  await db.query(
    `INSERT INTO local_projection_bindings
       (binding_id, brain_id, generation, binding_epoch, state, root_path)
     VALUES ('b', 'p', 'g', 1, 'active', '/fixture')`,
  );
  await db.query(
    "INSERT INTO docs (doc_id, brain_id, name, current_epoch) VALUES ('d', 'p', 'plan.md', 'e')",
  );
  await db.query("UPDATE docs SET name = 'renamed.md' WHERE doc_id = 'd'");
  expect(
    (
      await db.query(
        "SELECT rel_path, path_revision FROM local_projection_obligations WHERE doc_id = 'd' ORDER BY operation_id",
      )
    ).rows,
  ).toEqual([
    { rel_path: 'plan.md', path_revision: 1 },
    { rel_path: 'renamed.md', path_revision: 2 },
  ]);
  expect(
    (
      await db.query<{ name: string; sql: string }>(
        "SELECT name, sql FROM sqlite_master WHERE type = 'trigger' AND name IN ('local_projection_create', 'local_projection_doc_change', 'local_projection_content', 'local_projection_folder_change') ORDER BY name",
      )
    ).rows.map(({ name, sql }) => ({
      name,
      gated: sql.includes('WHEN EXISTS (SELECT 1 FROM local_projection_bindings)'),
    })),
  ).toEqual([
    { name: 'local_projection_content', gated: true },
    { name: 'local_projection_create', gated: true },
    { name: 'local_projection_doc_change', gated: true },
    { name: 'local_projection_folder_change', gated: true },
  ]);
  expect((await db.query('PRAGMA foreign_key_check')).rows).toEqual([]);
});
