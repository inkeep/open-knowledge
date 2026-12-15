import { expect, onTestFinished, test } from 'vitest';
import { applyLocalBrainMigrations } from './migrate.ts';
import { openNodeSqliteDb } from './open.ts';

test('a new custody settlement has no cloud spelling', async () => {
  const db = openNodeSqliteDb(':memory:');
  onTestFinished(() => db.close());
  await applyLocalBrainMigrations(db);

  await db.query(
    'INSERT INTO asset_custody (workspace_id, asset_id, rel_path, rel_path_fold, sha256, byte_length, seq) VALUES (?, ?, ?, ?, ?, ?, ?)',
    ['ws', 'asset', 'Photo.png', 'photo.png', 'a'.repeat(64), 3, 1],
  );
  expect((await db.query('SELECT cloud_path FROM asset_custody')).rows).toEqual([
    { cloud_path: null },
  ]);
});
