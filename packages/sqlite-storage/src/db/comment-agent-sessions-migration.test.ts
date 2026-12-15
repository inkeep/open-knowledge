import { expect, onTestFinished, test } from 'vitest';
import { applyLocalBrainMigrations } from './migrate.ts';
import { openNodeSqliteDb } from './open.ts';

test('a fresh brain database has no comment agent sessions table', async () => {
  const db = openNodeSqliteDb(':memory:');
  onTestFinished(() => db.close());
  await applyLocalBrainMigrations(db);

  const objects = await db.query(
    "SELECT name FROM sqlite_master WHERE tbl_name = 'comment_agent_sessions' OR name LIKE 'comment_agent_sessions%'",
  );
  expect(objects.rows).toEqual([]);
});
