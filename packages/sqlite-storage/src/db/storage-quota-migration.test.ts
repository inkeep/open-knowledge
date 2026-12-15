import { expect, onTestFinished, test } from 'vitest';
import { applyLocalBrainMigrations } from './migrate.ts';
import { openNodeSqliteDb } from './open.ts';
import {
  committedAssetBytes,
  storedObjects,
} from './storage-quota-backfill-scenario.test-helper.ts';

test('a new brain starts with nothing stored', async () => {
  const db = openNodeSqliteDb(':memory:');
  onTestFinished(() => db.close());
  await applyLocalBrainMigrations(db);
  await db.query("INSERT INTO brains (brain_id, name) VALUES ('p', 'p')");

  expect(await storedObjects(db, ['p'])).toEqual([]);
  expect(await committedAssetBytes(db)).toEqual({ p: 0 });
});
