import { expect, onTestFinished, test } from 'vitest';
import { applyLocalBrainMigrations } from './migrate.ts';
import { openNodeSqliteDb } from './open.ts';

test('files default to not scanned and non-executable', async () => {
  const db = openNodeSqliteDb(':memory:');
  onTestFinished(() => db.close());
  await applyLocalBrainMigrations(db);

  const seededAssets = [
    { assetId: 'live-image', name: 'photo.png', ext: 'png', deletedAt: null },
    { assetId: 'live-skill-file', name: 'run.sh', ext: 'skillfile', deletedAt: null },
    { assetId: 'tombstoned-pdf', name: 'old.pdf', ext: 'pdf', deletedAt: 7 },
  ] as const;
  await db.query("INSERT INTO brains (brain_id, name) VALUES ('p', 'Brain')");
  for (const [index, asset] of seededAssets.entries()) {
    await db.query(
      `INSERT INTO assets (asset_id, brain_id, parent_folder_id, name, name_fold, ext, sha256,
         byte_length, content_type, uploaded_by, deleted_at)
       VALUES (?, 'p', NULL, ?, ?, ?, ?, 3, 'application/octet-stream', 'principal', ?)`,
      [
        asset.assetId,
        asset.name,
        asset.name,
        asset.ext,
        String(index + 1).repeat(64),
        asset.deletedAt,
      ],
    );
  }
  expect(
    (await db.query('SELECT asset_id, ext, executable, scan_verdict FROM assets ORDER BY asset_id'))
      .rows,
  ).toEqual([
    { asset_id: 'live-image', ext: 'png', executable: 0, scan_verdict: 'not-scanned' },
    { asset_id: 'live-skill-file', ext: 'skillfile', executable: 0, scan_verdict: 'not-scanned' },
    { asset_id: 'tombstoned-pdf', ext: 'pdf', executable: 0, scan_verdict: 'not-scanned' },
  ]);
});
