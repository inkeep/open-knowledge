import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { storedDocumentPath } from '@inkeep/openknowledge-core/document-path';
import { CLOUD_BRAIN_STORAGE_QUOTA } from '@inkeep/openknowledge-core/uploads';
import { afterEach, beforeEach, describe, expect, test } from 'vitest';
import { applyLocalBrainMigrations } from '../db/migrate.ts';
import { type NodeBrainDb, openNodeSqliteDb } from '../db/open.ts';
import { createSqliteDocRegistry, type SqliteDocRegistry } from './registry.ts';

const attribution = { actor: 'tester', session: 'delete-expected-id-test', summary: undefined };

let directory: string;
let db: NodeBrainDb;
let registry: SqliteDocRegistry;

beforeEach(async () => {
  directory = mkdtempSync(join(tmpdir(), 'ok-registry-delete-expected-id-'));
  db = openNodeSqliteDb(join(directory, 'project.sqlite'));
  await applyLocalBrainMigrations(db);
  registry = await createSqliteDocRegistry({ db, brainId: randomUUID() });
});

afterEach(() => {
  db.close();
  rmSync(directory, { recursive: true, force: true });
});

function storeAsset(folder: string, filename: string, marker: number) {
  return registry.createAsset({
    folder,
    filename,
    ext: 'png',
    sha256: marker.toString(16).padStart(64, '0'),
    byteLength: 1,
    contentType: 'image/png',
    uploadedBy: 'tester',
    uploadedVia: 'delete-expected-id-test',
    now: new Date(10),
  });
}

async function holdUpload(filename: string, expiresAt: number) {
  const assetId = randomUUID();
  const reserved = await registry.reserveUpload({
    assertCurrent() {},
    uploadId: randomUUID(),
    now: 10,
    expiresAt,
    hardExpiresAt: expiresAt + 1,
    declaredSize: 1,
    declaredContentType: 'image/png',
    declaredExt: 'png',
    mode: 'single',
    partSize: 1,
    partCount: 1,
    uploadedBy: 'tester',
    uploadedVia: 'delete-expected-id-test',
    idempotencyKey: undefined,
    requestHash: 'request-hash',
    caps: { perMember: 64, perBrain: 512 },
    quota: { limitBytes: CLOUD_BRAIN_STORAGE_QUOTA.limitBytes },
    target: { kind: 'create', assetId, folder: 'img', filename, sha256Claim: undefined },
  });
  expect(reserved).toMatchObject({ kind: 'created' });
  return assetId;
}

describe('a delete or move that names the item it expects at the path', () => {
  test('refuses a document that took the path after the expected one moved away, and keeps it', async () => {
    expect(await registry.create(storedDocumentPath('page.md'), attribution)).toMatchObject({
      ok: true,
    });
    const first = registry.idForPath(storedDocumentPath('page.md'));
    expect(
      await registry.rename({
        scope: 'doc',
        from: storedDocumentPath('page.md'),
        to: storedDocumentPath('moved.md'),
        attribution,
      }),
    ).toMatchObject({ ok: true });
    expect(await registry.create(storedDocumentPath('page.md'), attribution)).toMatchObject({
      ok: true,
    });
    const second = registry.idForPath(storedDocumentPath('page.md'));
    expect(second).not.toBe(first);

    const outcome = await registry.delete({
      scope: 'doc',
      path: storedDocumentPath('page.md'),
      attribution,
      permanent: true,
      expectedId: first,
    });

    expect(outcome).toEqual({ ok: false, reason: 'not-found' });
    expect(registry.idForPath(storedDocumentPath('page.md'))).toBe(second);
    expect(registry.idForPath(storedDocumentPath('moved.md'))).toBe(first);
  });

  test('deletes the document when the path still holds the expected one', async () => {
    expect(await registry.create(storedDocumentPath('page.md'), attribution)).toMatchObject({
      ok: true,
    });
    const id = registry.idForPath(storedDocumentPath('page.md'));

    const outcome = await registry.delete({
      scope: 'doc',
      path: storedDocumentPath('page.md'),
      attribution,
      permanent: true,
      expectedId: id,
    });

    expect(outcome).toMatchObject({ ok: true, deleted: [{ id, path: 'page.md' }] });
    expect(registry.idForPath(storedDocumentPath('page.md'))).toBeUndefined();
  });

  test('refuses a folder subtree whose folder is not the expected one, and keeps its documents', async () => {
    expect(await registry.createFolder({ path: 'trip', attribution })).toEqual({ ok: true });
    expect(await registry.create(storedDocumentPath('trip/notes.md'), attribution)).toMatchObject({
      ok: true,
    });
    const notes = registry.idForPath(storedDocumentPath('trip/notes.md'));

    const outcome = await registry.delete({
      scope: 'subtree',
      path: 'trip',
      attribution,
      permanent: true,
      expectedId: 'a-folder-that-moved-away',
    });

    expect(outcome).toEqual({ ok: false, reason: 'not-found' });
    expect(registry.idForPath(storedDocumentPath('trip/notes.md'))).toBe(notes);
  });

  test('refuses to delete a skill folder whose required document disappeared', async () => {
    const path = '.agents/skills/writer';
    const manifest = storedDocumentPath(`${path}/SKILL.md`);
    const guide = storedDocumentPath(`${path}/guide.md`);
    expect(await registry.create(manifest, attribution)).toMatchObject({ ok: true });
    expect(await registry.create(guide, attribution)).toMatchObject({ ok: true });
    expect(await registry.delete({ scope: 'doc', path: manifest, attribution })).toMatchObject({
      ok: true,
    });
    const remove = () =>
      registry.delete({ scope: 'subtree', path, requiredDocument: manifest, attribution });
    expect(await remove()).toEqual({ ok: false, reason: 'not-found' });
    expect(registry.idForPath(guide)).toBeDefined();
    expect(await registry.create(manifest, attribution)).toMatchObject({ ok: true });
    expect(await remove()).toMatchObject({ ok: true });
    expect(registry.idForPath(guide)).toBeUndefined();
  });

  test('an asset delete checks the current tag in the same write turn and keeps the file on failure', async () => {
    expect(await storeAsset('img', 'logo.png', 1)).toMatchObject({ ok: true });
    const path = 'img/logo.png';
    const kept = registry.resolveAssetPath(path);
    const refusal = new Error('Unexpected asset version');
    await expect(
      registry.deleteAssetRecord({
        path,
        attribution,
        beforeDelete: (current) => {
          expect(current).toMatchObject({
            state: 'complete',
            etag: `"sha256-${'1'.padStart(64, '0')}"`,
          });
          throw refusal;
        },
      }),
    ).rejects.toBe(refusal);
    expect(registry.resolveAssetPath(path)).toEqual(kept);
  });

  test('refuses an asset that is not the expected one, and keeps it', async () => {
    expect(await storeAsset('img', 'logo.png', 1)).toMatchObject({ ok: true });
    const kept = registry.resolveAssetPath('img/logo.png');
    expect(kept).toBeDefined();

    const outcome = await registry.deleteAssetRecord({
      path: 'img/logo.png',
      attribution,
      permanent: true,
      expectedAssetId: 'an-asset-that-moved-away',
    });

    expect(outcome).toEqual({ ok: false, reason: 'not-found' });
    expect(registry.resolveAssetPath('img/logo.png')).toEqual(kept);
  });

  test('refuses to move a document that took the path after the expected one moved away', async () => {
    expect(await registry.create(storedDocumentPath('page.md'), attribution)).toMatchObject({
      ok: true,
    });
    const first = registry.idForPath(storedDocumentPath('page.md'));
    expect(
      await registry.rename({
        scope: 'doc',
        from: storedDocumentPath('page.md'),
        to: storedDocumentPath('moved.md'),
        attribution,
      }),
    ).toMatchObject({ ok: true });
    expect(await registry.create(storedDocumentPath('page.md'), attribution)).toMatchObject({
      ok: true,
    });
    const second = registry.idForPath(storedDocumentPath('page.md'));

    const outcome = await registry.rename({
      scope: 'doc',
      from: storedDocumentPath('page.md'),
      to: storedDocumentPath('elsewhere.md'),
      attribution,
      expectedId: first,
    });

    expect(outcome).toEqual({ ok: false, reason: 'not-found' });
    expect(registry.idForPath(storedDocumentPath('page.md'))).toBe(second);
    expect(registry.idForPath(storedDocumentPath('elsewhere.md'))).toBeUndefined();
  });

  test('refuses to move a folder that is not the expected one', async () => {
    expect(await registry.createFolder({ path: 'trip', attribution })).toEqual({ ok: true });
    expect(await registry.create(storedDocumentPath('trip/notes.md'), attribution)).toMatchObject({
      ok: true,
    });
    const notes = registry.idForPath(storedDocumentPath('trip/notes.md'));

    const outcome = await registry.rename({
      scope: 'subtree',
      from: 'trip',
      to: 'voyage',
      attribution,
      expectedId: 'a-folder-that-moved-away',
    });

    expect(outcome).toEqual({ ok: false, reason: 'not-found' });
    expect(registry.idForPath(storedDocumentPath('trip/notes.md'))).toBe(notes);
  });

  test('refuses to move an asset that is not the expected one', async () => {
    expect(await storeAsset('img', 'logo.png', 3)).toMatchObject({ ok: true });
    const kept = registry.resolveAssetPath('img/logo.png');

    const outcome = await registry.renameAssetRecord({
      fromPath: 'img/logo.png',
      toPath: 'img/other.png',
      attribution,
      expectedAssetId: 'an-asset-that-moved-away',
    });

    expect(outcome).toEqual({ ok: false, reason: 'not-found' });
    expect(registry.resolveAssetPath('img/logo.png')).toEqual(kept);
    expect(registry.resolveAssetPath('img/other.png')).toBeUndefined();
  });

  test('refuses to remove a symlink that is not the expected one, and keeps it', async () => {
    expect(await registry.create(storedDocumentPath('kept/target.md'), attribution)).toMatchObject({
      ok: true,
    });
    expect(
      await registry.createSymlink({ path: 'link.md', target: 'kept/target.md', attribution }),
    ).toMatchObject({ ok: true });

    const outcome = await registry.removeSymlink({
      path: 'link.md',
      attribution,
      expectedSymlinkId: 'a-link-that-moved-away',
    });

    expect(outcome).toEqual({ ok: false, reason: 'not-found' });
    expect(registry.symlinkAt('link.md')).toBeDefined();
  });

  test('refuses to duplicate an asset that is not the expected one', async () => {
    expect(await storeAsset('img', 'logo.png', 4)).toMatchObject({ ok: true });

    const outcome = await registry.duplicateAssetRecord({
      path: 'img/logo.png',
      attribution,
      expectedAssetId: 'an-asset-that-moved-away',
    });

    expect(outcome).toEqual({ ok: false, reason: 'not-found' });
  });
});

describe('a move, copy or delete that names a held upload by its ID', () => {
  test('answers that the active upload is still uploading for a move, a copy and a delete', async () => {
    const assetId = await holdUpload('held.png', Date.now() + 60_000);

    expect(
      await registry.renameAssetRecord({
        fromPath: 'img/held.png',
        toPath: 'img/moved.png',
        attribution,
        expectedAssetId: assetId,
      }),
    ).toEqual({ ok: false, reason: 'uploading' });
    expect(
      await registry.duplicateAssetRecord({
        path: 'img/held.png',
        attribution,
        expectedAssetId: assetId,
      }),
    ).toEqual({ ok: false, reason: 'uploading' });
    expect(
      await registry.deleteAssetRecord({
        path: 'img/held.png',
        attribution,
        permanent: true,
        expectedAssetId: assetId,
      }),
    ).toEqual({ ok: false, reason: 'uploading' });
    expect(registry.resolveUploadEntry('img/held.png')).toEqual({ state: 'uploading' });
  });

  test('discards an unfinished upload and frees its name', async () => {
    const assetId = await holdUpload('held.png', 11);
    const stale = new Error('No matching tag');
    await expect(
      registry.deleteAssetRecord({
        path: 'img/held.png',
        attribution,
        permanent: true,
        expectedAssetId: assetId,
        beforeDelete: () => {
          throw stale;
        },
      }),
    ).rejects.toBe(stale);

    const outcome = await registry.deleteAssetRecord({
      path: 'img/held.png',
      attribution,
      permanent: true,
      expectedAssetId: assetId,
    });

    expect(outcome).toEqual({ ok: true, path: 'img/held.png' });
    expect(registry.resolveUploadEntry('img/held.png')).toBeUndefined();
  });

  test('refuses a held upload whose ID is not the expected one, and keeps it', async () => {
    await holdUpload('held.png', Date.now() + 60_000);

    expect(
      await registry.deleteAssetRecord({
        path: 'img/held.png',
        attribution,
        permanent: true,
        expectedAssetId: 'an-upload-that-moved-away',
      }),
    ).toEqual({ ok: false, reason: 'not-found' });
    expect(
      await registry.renameAssetRecord({
        fromPath: 'img/held.png',
        toPath: 'img/moved.png',
        attribution,
        expectedAssetId: 'an-upload-that-moved-away',
      }),
    ).toEqual({ ok: false, reason: 'not-found' });
    expect(registry.resolveUploadEntry('img/held.png')).toEqual({ state: 'uploading' });
  });
});
