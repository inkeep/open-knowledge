import { afterEach, expect, test } from 'vitest';
import { CUSTODY_TIME_NAMES } from './custody-time-names.test-helper.ts';
import { applyLocalBrainMigrations } from './migrate.ts';
import { applyMigrationBundle } from './migration-bundle.ts';
import { migrations } from './migrations.generated.ts';
import { type NodeBrainDb, openNodeSqliteDb } from './open.ts';

const RENAMED_TABLES = [
  'asset_alias',
  'asset_custody',
  'asset_divergence',
  'asset_link',
  'doc_mapping',
  'doc_status',
  'incident_history',
  'page_demotion',
];

const CONSTRAINED_VALUES: Readonly<Record<string, unknown>> = {
  'asset_link.removing': 1,
};

const CUSTODY_TIME_NAMES_MIGRATION = migrations.findIndex((migration) =>
  migration.sql.some((statement) => statement.includes('TO `not_linked_since`')),
);

const handles: NodeBrainDb[] = [];

afterEach(() => {
  for (const handle of handles.splice(0)) handle.close();
});

async function brainBeforeRename(): Promise<NodeBrainDb> {
  const db = openNodeSqliteDb(':memory:');
  handles.push(db);
  await applyMigrationBundle(db, migrations.slice(0, CUSTODY_TIME_NAMES_MIGRATION));
  return db;
}

async function seedEveryColumn(db: NodeBrainDb): Promise<void> {
  let next = 1_790_000_000_001;
  for (const table of RENAMED_TABLES) {
    const columns = (
      await db.query<{ name: string; type: string }>(
        'SELECT name, type FROM pragma_table_info(?) ORDER BY cid',
        [table],
      )
    ).rows;
    for (const page of ['first', 'second']) {
      const values = columns.map(({ name, type }) => {
        const constrained = CONSTRAINED_VALUES[`${table}.${name}`];
        if (constrained !== undefined) return constrained;
        next += 1;
        return /INT/i.test(type) ? next : `${table}.${name}.${page}`;
      });
      await db.query(
        `INSERT INTO ${table} (${columns.map(({ name }) => name).join(', ')})
         VALUES (${columns.map(() => '?').join(', ')})`,
        values,
      );
    }
  }
}

async function storedRows(
  db: NodeBrainDb,
  tables: readonly string[] = RENAMED_TABLES,
): Promise<Record<string, Record<string, unknown>[]>> {
  const rows: Record<string, Record<string, unknown>[]> = {};
  for (const table of tables)
    rows[table] = (
      await db.query(`SELECT rowid AS stored_rowid, * FROM ${table} ORDER BY rowid`)
    ).rows;
  return rows;
}

test('a brain with folder custody keeps every row and value when its time columns take their new names', async () => {
  const db = await brainBeforeRename();
  await seedEveryColumn(db);
  const before = await storedRows(db);
  const renamed = Object.fromEntries(
    Object.entries(before).map(([table, rows]) => [
      table,
      rows.map((row) =>
        Object.fromEntries(
          Object.entries(row).map(([column, value]) => [
            CUSTODY_TIME_NAMES[column] ?? column,
            value,
          ]),
        ),
      ),
    ]),
  );

  await applyMigrationBundle(db, migrations.slice(0, CUSTODY_TIME_NAMES_MIGRATION + 1));
  expect(Object.values(renamed).every((rows) => rows.length === 2)).toBe(true);
  expect(await storedRows(db)).toEqual(renamed);

  const upgraded = {
    asset_custody: renamed.asset_custody,
    doc_mapping: renamed.doc_mapping,
    doc_status: renamed.doc_status,
    incident_history: renamed.incident_history,
  };
  await applyLocalBrainMigrations(db);
  expect(await storedRows(db, Object.keys(upgraded))).toEqual(upgraded);
  await applyLocalBrainMigrations(db);
  expect(await storedRows(db, Object.keys(upgraded))).toEqual(upgraded);
});

test('the rename leaves no millisecond suffix on a folder custody column and drops no table', async () => {
  const db = await brainBeforeRename();
  const objects =
    "SELECT type, name FROM sqlite_master WHERE name NOT GLOB 'sqlite_*' ORDER BY type, name";
  const before = (await db.query(objects)).rows;

  await applyMigrationBundle(db, migrations.slice(0, CUSTODY_TIME_NAMES_MIGRATION + 1));

  expect((await db.query(objects)).rows).toEqual(before);
  for (const table of RENAMED_TABLES) {
    const columns = (
      await db.query<{ name: string }>('SELECT name FROM pragma_table_info(?)', [table])
    ).rows.map(({ name }) => name);
    expect(columns.filter((name) => name.endsWith('_ms'))).toEqual([]);
  }
});
