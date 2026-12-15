import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, test } from 'vitest';
import { applyLocalBrainMigrations } from './migrate.ts';
import { applyMigrationBundle } from './migration-bundle.ts';
import { migrations } from './migrations.generated.ts';
import { type NodeBrainDb, openNodeSqliteDb } from './open.ts';

const BRAIN_DROPPED_CUSTODY_TABLES = [
  'asset_drain_mark',
  'asset_hold',
  'asset_owed_end',
  'asset_upload',
  'asset_upload_limits',
  'staging_copy',
];

const KEPT_CUSTODY_TABLES = [
  'asset_alias',
  'asset_custody',
  'asset_divergence',
  'asset_link',
  'base_content',
  'conflict_record',
  'doc_mapping',
  'doc_status',
  'echo_marker',
  'incident_history',
  'notice',
  'page_demotion',
  'pending_op',
  'quarantine',
  'recovery_version',
  'replica',
  'symlink_custody',
  'tombstone',
];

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
