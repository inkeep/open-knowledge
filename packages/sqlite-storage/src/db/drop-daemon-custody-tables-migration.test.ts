import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, test } from 'vitest';
import { applyLocalBrainMigrations } from './migrate.ts';
import { applyMigrationBundle } from './migration-bundle.ts';
import { migrations } from './migrations.generated.ts';
import { type NodeBrainDb, openNodeSqliteDb } from './open.ts';

const BRAIN_DROPPED_CUSTODY_TABLES = [
  'asset_alias',
  'asset_divergence',
  'asset_drain_mark',
  'asset_hold',
  'asset_link',
  'asset_owed_end',
  'asset_upload',
  'asset_upload_limits',
  'page_demotion',
  'staging_copy',
];

const KEPT_CUSTODY_TABLES = [
  'asset_custody',
  'base_content',
  'conflict_record',
  'doc_mapping',
  'doc_status',
  'echo_marker',
  'incident_history',
  'notice',
  'pending_op',
  'quarantine',
  'recovery_version',
  'replica',
  'symlink_custody',
  'tombstone',
];

const ASSET_COPIES_DROP = migrations.findIndex((migration) =>
  migration.sql.some((statement) => statement.includes('DROP TABLE `asset_link`')),
);

const dirs: string[] = [];
const handles: NodeBrainDb[] = [];

afterEach(() => {
  for (const handle of handles.splice(0)) handle.close();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function openBrain(): NodeBrainDb {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'ok-drop-daemon-custody-tables-')));
  dirs.push(dir);
  const db = openNodeSqliteDb(join(dir, 'project.sqlite'));
  handles.push(db);
  return db;
}

async function tablesAmong(db: NodeBrainDb, names: readonly string[]): Promise<string[]> {
  const rows = await db.query<{ name: string }>(
    `SELECT name FROM sqlite_master WHERE type = 'table' AND name IN (${names.map(() => '?').join(', ')}) ORDER BY name`,
    [...names],
  );
  return rows.rows.map((row) => row.name);
}

test('a new brain, built from the checkpoint or by replaying every migration, has none of the daemon-only custody tables', async () => {
  const fromCheckpoint = openBrain();
  await applyLocalBrainMigrations(fromCheckpoint);
  const replayed = openBrain();
  await applyMigrationBundle(replayed, migrations);

  for (const db of [fromCheckpoint, replayed]) {
    expect(await tablesAmong(db, KEPT_CUSTODY_TABLES)).toEqual(KEPT_CUSTODY_TABLES);
    expect(await tablesAmong(db, BRAIN_DROPPED_CUSTODY_TABLES)).toEqual([]);
  }
});

test('an upgraded brain with rows in its asset alias, divergence, link and demotion copies drops those tables and keeps its asset custody', async () => {
  expect(ASSET_COPIES_DROP).toBeGreaterThan(0);
  const db = openBrain();
  await applyMigrationBundle(db, migrations.slice(0, ASSET_COPIES_DROP));
  await db.query(
    `INSERT INTO asset_custody (workspace_id, asset_id, rel_path, rel_path_fold, sha256, byte_length, seq)
     VALUES ('ws', 'asset-1', 'a.png', 'a.png', 'sha', 3, 1)`,
  );
  await db.query(
    `INSERT INTO asset_alias (workspace_id, rel_path_fold, rel_path, asset_id, sha256, inode, size, file_modified_at)
     VALUES ('ws', 'b.png', 'b.png', 'asset-1', 'sha', 8, 3, 1)`,
  );
  await db.query(
    `INSERT INTO asset_divergence (workspace_id, asset_id, local_sha256, sibling_rel_path, cloud_sha256, cause, created_at)
     VALUES ('ws', 'asset-1', 'sha', 'a (1).png', 'cloud-sha', 'edit', 1)`,
  );
  await db.query(
    `INSERT INTO asset_link (workspace_id, rel_path_fold, rel_path, doc_name, created_at, local_fold, local_path, sha256)
     VALUES ('ws', 'a.png', 'a.png', 'notes/plan.md', 1, 'a.png', 'a.png', 'sha')`,
  );
  await db.query(
    `INSERT INTO page_demotion (workspace_id, rel_path_fold, rel_path, created_at)
     VALUES ('ws', 'notes/old.md', 'notes/old.md', 1)`,
  );

  await applyLocalBrainMigrations(db);

  expect(await tablesAmong(db, BRAIN_DROPPED_CUSTODY_TABLES)).toEqual([]);
  expect(await tablesAmong(db, KEPT_CUSTODY_TABLES)).toEqual(KEPT_CUSTODY_TABLES);
  expect((await db.query('SELECT asset_id, rel_path, sha256 FROM asset_custody')).rows).toEqual([
    { asset_id: 'asset-1', rel_path: 'a.png', sha256: 'sha' },
  ]);
});
