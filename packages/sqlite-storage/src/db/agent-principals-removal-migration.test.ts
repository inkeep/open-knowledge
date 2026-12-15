import { expect, onTestFinished, test } from 'vitest';
import { applyLocalBrainMigrations } from './migrate.ts';
import { openNodeSqliteDb } from './open.ts';

test('a new brain starts with no principals', async () => {
  const db = openNodeSqliteDb(':memory:');
  onTestFinished(() => db.close());
  await applyLocalBrainMigrations(db);

  expect(
    (await db.query('SELECT principal_id, display_name, display_email, source FROM principals'))
      .rows,
  ).toEqual([]);
});
