import { expect, onTestFinished, test } from 'vitest';
import { applyLocalBrainMigrations } from './migrate.ts';
import { openNodeSqliteDb } from './open.ts';

test('a new brain enforces the upload uniqueness constraints', async () => {
  const db = openNodeSqliteDb(':memory:');
  onTestFinished(() => db.close());
  await applyLocalBrainMigrations(db);
  const uploadIndexes = (
    await db.query<{ name: string; unique: number }>("PRAGMA index_list('uploads')")
  ).rows
    .filter((row) => row.unique === 1)
    .map((row) => row.name)
    .sort();
  expect(uploadIndexes).toEqual([
    'sqlite_autoindex_uploads_1',
    'uploads_brain_parent_name_fold_held_unique',
    'uploads_brain_principal_key_unique',
    'uploads_part_token_hash_unique',
    'uploads_superseded_part_token_hash_unique',
  ]);
});

test('the held-name index refuses a second live reservation of one name and frees it once the first ends', async () => {
  const db = openNodeSqliteDb(':memory:');
  onTestFinished(() => db.close());
  await applyLocalBrainMigrations(db);
  await db.query("INSERT INTO brains (brain_id, name) VALUES ('p', 'p')");
  const insert = (uploadId: string, state: string) =>
    db.query(
      `INSERT INTO uploads (upload_id, brain_id, asset_id, state, mode, declared_size,
         declared_content_type, declared_ext, name, name_fold, part_size, part_count, uploaded_by,
         created_at, last_progress_at, expires_at, hard_expires_at)
       VALUES (?, 'p', ?, ?, 'single', 1, 'image/png', 'png', 'Photo.png', 'photo.png', 1, 1,
         'principal', 0, 0, 1, 1)`,
      [uploadId, `asset-${uploadId}`, state],
    );
  await insert('u1', 'unfinished');
  await expect(insert('u2', 'uploading')).rejects.toThrow(/UNIQUE constraint failed/);
  await db.query("UPDATE uploads SET state = 'discarded' WHERE upload_id = 'u1'");
  await insert('u3', 'uploading');
  expect((await db.query('SELECT upload_id, state FROM uploads ORDER BY upload_id')).rows).toEqual([
    { upload_id: 'u1', state: 'discarded' },
    { upload_id: 'u3', state: 'uploading' },
  ]);
});
