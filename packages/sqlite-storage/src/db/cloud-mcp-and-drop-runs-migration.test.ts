import { expect, onTestFinished, test } from 'vitest';
import { applyLocalBrainMigrations } from './migrate.ts';
import { openNodeSqliteDb } from './open.ts';

test('a new brain never has the run tables', async () => {
  const db = openNodeSqliteDb(':memory:');
  onTestFinished(() => db.close());
  await applyLocalBrainMigrations(db);

  const tables = await db.query(
    "SELECT name FROM sqlite_master WHERE name IN ('agent_runs', 'browser_runs', 'runs') OR sql LIKE '%REFERENCES `runs`%'",
  );
  expect(tables.rows).toEqual([]);
});
