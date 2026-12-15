import { CLOUD_TRASH_LIFETIME_MS } from '@inkeep/openknowledge-core';
import { afterEach, describe, expect, test, vi } from 'vitest';
import { RestoreArchivedError } from '../doclog/cleanup-restore.ts';
import { openSealFixture, type SealFixture } from '../doclog/seal.test-helper.ts';
import { sqlRestoreAsset } from './catalog/statements.ts';

const T0 = 1_800_000_000_000;
const attribution = { actor: 'tester', session: 'asset-restore-deadline', summary: undefined };

let now = T0;
let fixture: SealFixture;

async function open(): Promise<void> {
  now = T0;
  fixture = await openSealFixture({
    now: () => now,
    deletedDocCleanup: true,
    trashLifetimeMs: CLOUD_TRASH_LIFETIME_MS,
  });
}

afterEach(() => {
  fixture.close();
});

async function count(sql: string, params: readonly unknown[]): Promise<number> {
  const [row] = await fixture.db.transaction(
    (tx) => tx.query<{ n: number }>(sql, [...params]).rows,
  );
  return Number(row?.n);
}

describe('an attachment past its trash window cannot be restored by the restore write', () => {
  test('the asset restore statement refuses an expired attachment under the host option and leaves it deleted', async () => {
    await open();
    const created = await fixture.registry.createAsset({
      folder: 'pics',
      filename: 'map.png',
      ext: 'png',
      sha256: 'a1'.repeat(32),
      byteLength: 3,
      contentType: 'image/png',
      uploadedBy: 'tester',
      uploadedVia: attribution.session,
      now: new Date(now),
    });
    if (!created.ok) throw new Error('upload failed');
    const deleted = await fixture.registry.deleteAssetRecord({ path: 'pics/map.png', attribution });
    if (!deleted.ok || deleted.tombstone === undefined) throw new Error('delete failed');
    const tombstone = deleted.tombstone;
    const restoreAt = (at: number, deletedDocCleanup: boolean) =>
      fixture.db.transaction((tx) =>
        sqlRestoreAsset(
          {
            brainId: fixture.brainId,
            now: () => at,
            ...(deletedDocCleanup ? { deletedDocCleanup: true } : {}),
          },
          tx,
          {
            tombstone,
            parentFolderId: null,
            name: 'map.png',
            nameFold: 'map.png',
            path: 'map.png',
            attribution,
          },
        ),
      );

    await expect(restoreAt(T0 + CLOUD_TRASH_LIFETIME_MS, true)).rejects.toBeInstanceOf(
      RestoreArchivedError,
    );
    expect(
      await count('SELECT COUNT(*) AS n FROM assets WHERE asset_id = $1 AND deleted_at IS NULL', [
        created.record.assetId,
      ]),
    ).toBe(0);
  });

  test('the trash restore answers not found for an attachment whose window ended', async () => {
    await open();
    const created = await fixture.registry.createAsset({
      folder: 'pics',
      filename: 'map.png',
      ext: 'png',
      sha256: 'a1'.repeat(32),
      byteLength: 3,
      contentType: 'image/png',
      uploadedBy: 'tester',
      uploadedVia: attribution.session,
      now: new Date(now),
    });
    if (!created.ok) throw new Error('upload failed');
    const deleted = await fixture.registry.deleteAssetRecord({ path: 'pics/map.png', attribution });
    if (!deleted.ok || deleted.trashEntryId === undefined) throw new Error('delete failed');
    now += CLOUD_TRASH_LIFETIME_MS;

    const restored = await fixture.registry.catalogTrash?.()?.restore({
      entryId: deleted.trashEntryId,
      attribution,
    });

    expect(restored).toEqual({ ok: false, reason: 'not-found' });
  });

  test('the trash restore answers not found when the window ends between its read and its write', async () => {
    await open();
    const created = await fixture.registry.createAsset({
      folder: 'pics',
      filename: 'map.png',
      ext: 'png',
      sha256: 'a1'.repeat(32),
      byteLength: 3,
      contentType: 'image/png',
      uploadedBy: 'tester',
      uploadedVia: attribution.session,
      now: new Date(now),
    });
    if (!created.ok) throw new Error('upload failed');
    const deleted = await fixture.registry.deleteAssetRecord({ path: 'pics/map.png', attribution });
    if (!deleted.ok || deleted.trashEntryId === undefined || deleted.tombstone === undefined)
      throw new Error('delete failed');
    const deadline = deleted.tombstone.deletedAt + CLOUD_TRASH_LIFETIME_MS;
    now = deadline - 1;
    const transaction = fixture.db.transaction.bind(fixture.db);
    vi.spyOn(fixture.db, 'transaction').mockImplementation(async (fn, options) => {
      const result = await transaction(fn, options);
      if (options?.mode === 'deferred') now = deadline;
      return result;
    });

    const restored = await fixture.registry.catalogTrash?.()?.restore({
      entryId: deleted.trashEntryId,
      attribution,
    });

    expect(restored).toEqual({ ok: false, reason: 'not-found' });
    expect(
      await count('SELECT COUNT(*) AS n FROM assets WHERE asset_id = $1 AND deleted_at IS NULL', [
        created.record.assetId,
      ]),
    ).toBe(0);
  });
});
