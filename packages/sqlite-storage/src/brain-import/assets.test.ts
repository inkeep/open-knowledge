import { randomUUID } from 'node:crypto';
import { afterEach, expect, test } from 'vitest';
import { applyLocalBrainMigrations } from '../db/migrate.ts';
import { type NodeBrainDb, openNodeSqliteDb } from '../db/open.ts';
import {
  committedAssetBytes,
  storedObjects,
} from '../db/storage-quota-backfill-scenario.test-helper.ts';
import { listAssetVersions } from '../registry/catalog/asset-versions.test-helper.ts';
import { insertImportedAsset, parseImportedAssetPath } from './assets.ts';

const SHA_A = 'a'.repeat(64);
const SHA_B = 'b'.repeat(64);
const opened: NodeBrainDb[] = [];

afterEach(() => {
  for (const db of opened.splice(0)) db.close();
});

async function brainDb(): Promise<{ db: NodeBrainDb; brainId: string }> {
  const db = openNodeSqliteDb(':memory:');
  opened.push(db);
  await applyLocalBrainMigrations(db);
  const brainId = randomUUID();
  await db.query('INSERT INTO brains (brain_id, name) VALUES (?, ?)', [brainId, 'Cloud']);
  return { db, brainId };
}

function asset(path: string, sha256 = SHA_A) {
  return {
    path,
    sha256,
    ext: 'png',
    byteLength: 10,
    contentType: 'image/png',
    uploadedBy: 'owner',
  };
}

test('an imported asset keeps its exact name, reuses existing folders and creates missing ones', async () => {
  const { db, brainId } = await brainDb();
  const now = () => 1_700_000_000_000;
  await db.query(
    "INSERT INTO folders (folder_id, brain_id, parent_folder_id, name, name_fold) VALUES ('f-guides', ?, NULL, 'guides', 'guides')",
    [brainId],
  );
  const first = await db.transaction((tx) =>
    insertImportedAsset(tx, asset('guides/images/image.png'), { brainId, now }),
  );
  expect(first).toMatchObject({ ok: true, path: 'guides/images/image.png', created: true });
  const rows = (
    await db.query<{
      name: string;
      parent: string | null;
      uploaded_via: string;
      executable: number;
      scan_verdict: string;
    }>(
      `SELECT a.name AS name, f.name AS parent, a.uploaded_via AS uploaded_via,
         a.executable AS executable, a.scan_verdict AS scan_verdict
         FROM assets a JOIN folders f ON f.folder_id = a.parent_folder_id`,
    )
  ).rows;
  expect(rows).toEqual([
    {
      name: 'image.png',
      parent: 'images',
      uploaded_via: 'local-import',
      executable: 0,
      scan_verdict: 'not-scanned',
    },
  ]);
  const images = (
    await db.query<{ parent_folder_id: string | null }>(
      "SELECT parent_folder_id FROM folders WHERE name = 'images'",
    )
  ).rows;
  expect(images).toEqual([{ parent_folder_id: 'f-guides' }]);

  const repeated = await db.transaction((tx) =>
    insertImportedAsset(tx, asset('guides/images/image.png'), { brainId, now }),
  );
  expect(repeated).toMatchObject({ ok: true, created: false });
  if (!first.ok || !repeated.ok) throw new Error('expected imported assets');
  expect(repeated.assetId).toBe(first.assetId);
  expect(
    await db.transaction((tx) =>
      insertImportedAsset(tx, asset('guides/images/IMAGE.png', SHA_B), { brainId, now }),
    ),
  ).toEqual({ ok: false, reason: 'name-taken' });
  const events = (
    await db.query<{ op: string; to_name: string; session: string }>(
      'SELECT op, to_name, session FROM catalog_events WHERE asset_id IS NOT NULL',
    )
  ).rows;
  expect(events).toEqual([
    { op: 'create', to_name: 'guides/images/image.png', session: 'local-import' },
  ]);
});

test('an imported file lists exactly one uploaded version, and importing the same bytes at its name again adds none', async () => {
  const { db, brainId } = await brainDb();
  const now = () => 1_700_000_000_000;
  const first = await db.transaction((tx) =>
    insertImportedAsset(tx, asset('guides/image.png'), { brainId, now }),
  );
  const repeated = await db.transaction((tx) =>
    insertImportedAsset(tx, asset('guides/image.png'), { brainId, now }),
  );
  if (!first.ok || !repeated.ok) throw new Error('expected imported assets');
  expect(repeated.created).toBe(false);

  const versions = await db.transaction((tx) =>
    listAssetVersions(tx, { assetId: first.assetId, limit: 10 }),
  );
  expect(versions.items).toEqual([
    expect.objectContaining({
      assetId: first.assetId,
      seq: 1,
      sha256: SHA_A,
      digestKind: 'sha256',
      partSize: null,
      storedKey: `assets/sha256-${SHA_A}.png`,
      ext: 'png',
      contentType: 'image/png',
      byteLength: 10,
      name: 'image.png',
      executable: false,
      scanVerdict: 'not-scanned',
      source: 'upload',
      session: 'local-import',
      createdAt: now(),
      restoredFromSeq: null,
    }),
  ]);
});

test('a seal that fails after importing a file leaves neither the file nor its version', async () => {
  const { db, brainId } = await brainDb();
  const now = () => 1_700_000_000_000;
  await expect(
    db.transaction((tx) => {
      const inserted = insertImportedAsset(tx, asset('guides/image.png'), { brainId, now });
      expect(inserted).toMatchObject({ ok: true, created: true });
      throw new Error('the seal failed after its attachments');
    }),
  ).rejects.toThrow('the seal failed after its attachments');

  const counts = (
    await db.query<{ assets: number; versions: number }>(
      'SELECT (SELECT count(*) FROM assets) AS assets, (SELECT count(*) FROM asset_versions) AS versions',
    )
  ).rows;
  expect(counts).toEqual([{ assets: 0, versions: 0 }]);
});

test('a sealed import counts each distinct imported object once toward the brain’s stored bytes', async () => {
  const { db, brainId } = await brainDb();
  const now = () => 1_700_000_000_000;
  const inserted = await db.transaction((tx) =>
    [
      asset('guides/a.png'),
      asset('guides/copy-of-a.png'),
      asset('other/b.png', SHA_B),
      asset('guides/a.png'),
    ].map((input) => insertImportedAsset(tx, input, { brainId, now })),
  );
  expect(inserted.map((result) => result.ok && result.created)).toEqual([true, true, true, false]);
  expect(await storedObjects(db, [brainId])).toEqual([
    { brain_id: brainId, stored_key: `assets/sha256-${SHA_A}.png`, byte_length: 10 },
    { brain_id: brainId, stored_key: `assets/sha256-${SHA_B}.png`, byte_length: 10 },
  ]);
  expect(await committedAssetBytes(db)).toEqual({ [brainId]: 20 });
});

test.each([
  ['a backslash', 'a\\b.png'],
  ['a trailing space', 'trailing.png '],
  ['a trailing tab', 'trailing.png\t'],
  ['a Windows device name', 'docs/con.png'],
  ['a control character', 'docs/bell\u0007.png'],
  ['a DEL character', 'docs/del\u007f.png'],
  ['two dots inside a name', 'docs/a..b.png'],
])('an imported attachment path with %s is stored as given', (_label, path) => {
  expect(parseImportedAssetPath(path)).toMatchObject({ ok: true, path });
});

test('invalid imported asset paths are refused before anything is written', () => {
  expect(parseImportedAssetPath('')).toEqual({ ok: false, reason: 'invalid-path' });
  expect(parseImportedAssetPath('/abs.png')).toEqual({ ok: false, reason: 'invalid-path' });
  expect(parseImportedAssetPath('a/../b.png')).toEqual({ ok: false, reason: 'invalid-path' });
  expect(parseImportedAssetPath('a//b.png')).toEqual({ ok: false, reason: 'invalid-path' });
  expect(parseImportedAssetPath('a/b\u0000.png')).toEqual({ ok: false, reason: 'invalid-path' });
  expect(parseImportedAssetPath('Untitled.png')).toMatchObject({ ok: true, leaf: 'Untitled.png' });
  expect(parseImportedAssetPath('Photos/Image.PNG')).toMatchObject({
    ok: true,
    foldKey: 'Photos/image.png',
  });
});
