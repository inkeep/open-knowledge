import { expect, test } from 'vitest';
import { applyLocalBrainMigrations } from '../db/migrate.ts';
import { openNodeSqliteDb } from '../db/open.ts';
import { brainImportCatalogEntries } from './export.ts';

test('exports 130000 siblings in folder ID order after both root folders', async ({
  onTestFinished,
}) => {
  const db = openNodeSqliteDb(':memory:');
  onTestFinished(() => db.close());
  await applyLocalBrainMigrations(db);
  await db.query("INSERT INTO brains (brain_id, name) VALUES ('brain', 'Brain')");
  await db.query(`INSERT INTO folders (folder_id, brain_id, name)
    VALUES ('parent', 'brain', 'Parent'), ('other', 'brain', 'Other')`);
  await db.query(`WITH RECURSIVE children(n) AS (
    SELECT 1 UNION ALL SELECT n + 1 FROM children WHERE n < 130000
  ) INSERT INTO folders (folder_id, brain_id, parent_folder_id, name)
    SELECT printf('%06d', n), 'brain', 'parent', 'child-' || n FROM children`);

  const names = [];
  for await (const { table, row } of brainImportCatalogEntries(db)) {
    if (table === 'folders') names.push(row.name);
  }

  expect(names).toEqual([
    'Other',
    'Parent',
    ...Array.from({ length: 130_000 }, (_, i) => `child-${i + 1}`),
  ]);
});
