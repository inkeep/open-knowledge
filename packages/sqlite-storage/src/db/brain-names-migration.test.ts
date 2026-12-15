import { expect, onTestFinished, test } from 'vitest';
import { localSearchMigrations } from './local-search-migrations.generated.ts';
import { shippedLocalSearchMigrations } from './local-search-upgrade.test-helper.ts';
import { applyLocalBrainMigrations } from './migrate.ts';
import { openNodeSqliteDb } from './open.ts';

test('a new database runs the search overlay against the renamed brains table', async () => {
  const db = openNodeSqliteDb(':memory:');
  onTestFinished(() => db.close());
  await applyLocalBrainMigrations(db);
  await db.query("INSERT INTO brains (brain_id, name, search_initialized) VALUES ('b', 'B', 1)");

  expect(localSearchMigrations.migrations.map((migration) => migration.hash)).toEqual(
    shippedLocalSearchMigrations.migrations.map((migration) => migration.hash),
  );
  expect(
    localSearchMigrations.migrations
      .flatMap((migration) => migration.sql)
      .some((statement) => /\bprojects\b/.test(statement)),
  ).toBe(false);
  expect((await db.query('SELECT count(*) AS n FROM __local_search_migrations')).rows).toEqual([
    { n: localSearchMigrations.migrations.length },
  ]);
});
