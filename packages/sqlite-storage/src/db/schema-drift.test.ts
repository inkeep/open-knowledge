import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import {
  type DrizzleSQLiteSnapshotJSON,
  generateSQLiteDrizzleJson,
  generateSQLiteMigration,
} from 'drizzle-kit/api';
import { getViewConfig, SQLiteSyncDialect } from 'drizzle-orm/sqlite-core';
import { afterEach, expect, test } from 'vitest';
import * as linkTablesSchema from './link-tables-schema.ts';
import { applyLocalBrainMigrations } from './migrate.ts';
import { type NodeBrainDb, openNodeSqliteDb } from './open.ts';
import * as schema from './schema.ts';

const MIGRATIONS = fileURLToPath(new URL('../../drizzle', import.meta.url));

const handles: NodeBrainDb[] = [];

afterEach(() => {
  for (const handle of handles.splice(0)) handle.close();
});

function latestSnapshot(): DrizzleSQLiteSnapshotJSON {
  const journal = JSON.parse(readFileSync(`${MIGRATIONS}/meta/_journal.json`, 'utf8')) as {
    entries: Array<{ idx: number }>;
  };
  const latest = journal.entries.at(-1);
  if (latest === undefined) throw new Error('the migration journal is empty');
  const file = `${MIGRATIONS}/meta/${String(latest.idx).padStart(4, '0')}_snapshot.json`;
  return JSON.parse(readFileSync(file, 'utf8')) as DrizzleSQLiteSnapshotJSON;
}

test('the declared schema matches the latest migration snapshot, so generating adds nothing', async () => {
  const snapshot = latestSnapshot();
  const declared = await generateSQLiteDrizzleJson({ ...schema, ...linkTablesSchema }, snapshot.id);
  expect(await generateSQLiteMigration(snapshot, declared)).toEqual([]);
});

test('the declared candidates view is the view the migrations created', async () => {
  const db = openNodeSqliteDb(':memory:');
  handles.push(db);
  await applyLocalBrainMigrations(db);
  const { query } = getViewConfig(schema.localProjectionCandidates);
  if (query === undefined) throw new Error('the candidates view has no declared definition');
  const created = await db.query<{ sql: string }>(
    "SELECT sql FROM sqlite_master WHERE type = 'view' AND name = 'local_projection_candidates'",
  );
  expect(created.rows).toEqual([
    {
      sql: `CREATE VIEW local_projection_candidates AS\n${new SQLiteSyncDialect().sqlToQuery(query).sql}`,
    },
  ]);
});
