import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { CLOUD_BRAIN_STORAGE_QUOTA } from '@inkeep/openknowledge-core/uploads';
import { afterEach, beforeEach, expect, test } from 'vitest';
import { applyLocalBrainMigrations } from '../db/migrate.ts';
import { type NodeBrainDb, openNodeSqliteDb } from '../db/open.ts';
import { assetEtagOf } from './asset-records.ts';
import { createSqliteDocRegistry, type SqliteDocRegistry } from './registry.ts';
import type { UploadReserveRequest } from './uploads/upload-records.ts';

const attribution = { actor: 'tester', session: 'file-fields-test', summary: undefined };
const SHA = { first: 'ab'.repeat(32), second: 'cd'.repeat(32), third: 'ef'.repeat(32) } as const;

let directory: string;
let db: NodeBrainDb;
let registry: SqliteDocRegistry;
let brainId: string;

beforeEach(async () => {
  directory = mkdtempSync(join(tmpdir(), 'ok-asset-file-fields-'));
  db = openNodeSqliteDb(join(directory, 'project.sqlite'));
  await applyLocalBrainMigrations(db);
  brainId = randomUUID();
  registry = await createSqliteDocRegistry({ db, brainId });
});

afterEach(() => {
  db.close();
  rmSync(directory, { recursive: true, force: true });
});

async function createImage(filename: string, sha256: string): Promise<void> {
  const created = await registry.createAsset({
    folder: 'scripts',
    filename,
    ext: 'png',
    sha256,
    byteLength: 3,
    contentType: 'image/png',
    uploadedBy: 'tester',
    uploadedVia: 'file-fields-test',
    now: new Date(10),
  });
  expect(created).toMatchObject({ ok: true, deduped: false });
}

async function storedFileFields(path: string) {
  const name = path.split('/').pop();
  const row = (
    await db.query<{ executable: number; scan_verdict: string }>(
      'SELECT executable, scan_verdict FROM assets WHERE name = ? AND deleted_at IS NULL',
      [name],
    )
  ).rows[0];
  const record = registry.resolveAssetPath(path);
  const listed = registry
    .folderGraph()
    .flatMap((node) => node.assets ?? [])
    .find((asset) => asset.path === path);
  return {
    stored: row,
    record: record && { executable: record.executable, scanVerdict: record.scanVerdict },
    listed: listed && { executable: listed.executable, scanVerdict: listed.scanVerdict },
  };
}

function fields(executable: boolean, scanVerdict: 'not-scanned' | 'flagged') {
  return {
    stored: { executable: executable ? 1 : 0, scan_verdict: scanVerdict },
    record: { executable, scanVerdict },
    listed: { executable, scanVerdict },
  };
}

async function reopen(): Promise<void> {
  registry = await createSqliteDocRegistry({ db, brainId });
}

async function uploadWithLegacyBit(
  target: UploadReserveRequest['target'],
  sha256: string,
  legacy: 0 | 1,
): Promise<boolean> {
  const uploadId = randomUUID();
  const reserved = await registry.reserveUpload({
    assertCurrent() {},
    uploadId,
    now: 10,
    expiresAt: 60_000,
    hardExpiresAt: 600_000,
    declaredSize: 4,
    declaredContentType: 'image/png',
    declaredExt: 'png',
    mode: 'single',
    partSize: 4,
    partCount: 1,
    uploadedBy: 'tester',
    uploadedVia: 'file-fields-test',
    idempotencyKey: undefined,
    requestHash: randomUUID(),
    caps: { perMember: 64, perBrain: 512 },
    quota: { limitBytes: CLOUD_BRAIN_STORAGE_QUOTA.limitBytes },
    target,
  });
  expect(reserved).toMatchObject({ kind: 'created' });
  await db.query('UPDATE uploads SET executable = ? WHERE upload_id = ?', [legacy, uploadId]);
  const planted = await db.query<{ executable: number | null }>(
    'SELECT executable FROM uploads WHERE upload_id = ?',
    [uploadId],
  );
  expect(planted.rows).toEqual([{ executable: legacy }]);
  const committed = await registry.commitUpload({
    assertCurrent() {},
    uploadId,
    digest: { kind: 'sha256', value: sha256 },
    storedKey: `assets/sha256-${sha256}.png`,
    byteLength: 4,
    ext: 'png',
    contentType: 'image/png',
    now: 11,
    declaredSource: 'upload',
    result: () => '{}',
  });
  if (committed.kind !== 'committed') throw new Error(`the upload was refused: ${committed.kind}`);
  return committed.record.executable;
}

test('an uploaded new file is not executable when its upload row holds 1', async () => {
  expect(
    await uploadWithLegacyBit(
      {
        kind: 'create',
        assetId: randomUUID(),
        folder: 'scripts',
        filename: 'run.png',
        sha256Claim: undefined,
      },
      SHA.first,
      1,
    ),
  ).toBe(false);
  expect(await storedFileFields('scripts/run.png')).toEqual(fields(false, 'not-scanned'));
});

test.each([
  [true, 0],
  [false, 1],
] as const)(
  'an upload replacing a file keeps the replaced file bit %s when its upload row holds %s',
  async (executable, legacy) => {
    await createImage('run.png', SHA.first);
    if (executable) {
      await db.query("UPDATE assets SET executable = 1 WHERE name = 'run.png'");
      await reopen();
    }
    const current = registry.resolveAssetPath('scripts/run.png');
    if (current === undefined) throw new Error('the file is not listed');
    expect(current.executable).toBe(executable);

    expect(
      await uploadWithLegacyBit(
        { kind: 'replace', assetId: current.assetId, expectedEtag: assetEtagOf(current) },
        SHA.second,
        legacy,
      ),
    ).toBe(executable);
    expect(await storedFileFields('scripts/run.png')).toEqual(fields(executable, 'not-scanned'));
  },
);

test('a file created through the registry records no executable bit and a not-scanned verdict', async () => {
  await createImage('run.png', SHA.first);

  expect(await storedFileFields('scripts/run.png')).toEqual(fields(false, 'not-scanned'));
});

test('an asset an exec command imports records no executable bit and a not-scanned verdict', async () => {
  const plan = registry.planExecCatalog({
    origin: 'exec',
    deletedDocs: [],
    deletedFolders: [],
    renamedDocs: [],
    createdFolders: [],
    createdDocs: [],
    createdAssets: [],
    importedAssets: [
      {
        path: 'scripts/imported.png',
        sha256: SHA.second,
        ext: 'png',
        byteLength: 3,
        contentType: 'image/png',
      },
    ],
    attribution,
  });
  if (!plan.ok) throw new Error(`the import planned nothing: ${plan.reason}`);
  await db.transaction((conn) => plan.sql(conn as never));
  plan.settle();

  expect(await storedFileFields('scripts/imported.png')).toEqual(fields(false, 'not-scanned'));
});

test('a flagged executable file keeps both through a reopen and a rename, and its duplicate keeps the verdict but is not executable', async () => {
  await createImage('run.png', SHA.first);
  await db.query(
    "UPDATE assets SET executable = 1, scan_verdict = 'flagged' WHERE name = 'run.png'",
  );

  await reopen();
  expect(await storedFileFields('scripts/run.png')).toEqual(fields(true, 'flagged'));

  expect(
    await registry.renameAssetRecord({
      fromPath: 'scripts/run.png',
      toPath: 'scripts/start.png',
      attribution,
    }),
  ).toMatchObject({ ok: true });
  expect(await storedFileFields('scripts/start.png')).toEqual(fields(true, 'flagged'));

  const copy = await registry.duplicateAssetRecord({ path: 'scripts/start.png', attribution });
  if (!copy.ok) throw new Error(`the duplicate was refused: ${copy.reason}`);
  expect(await storedFileFields(copy.path)).toEqual(fields(false, 'flagged'));
  expect(await storedFileFields('scripts/start.png')).toEqual(fields(true, 'flagged'));

  await reopen();
  expect(await storedFileFields(copy.path)).toEqual(fields(false, 'flagged'));
});

test('replacing a flagged executable file with new bytes keeps the bit and resets the verdict', async () => {
  await createImage('run.png', SHA.first);
  await db.query(
    "UPDATE assets SET executable = 1, scan_verdict = 'flagged' WHERE name = 'run.png'",
  );
  await reopen();
  const current = registry.resolveAssetPath('scripts/run.png');
  if (current === undefined) throw new Error('the file is not listed');

  expect(
    await registry.replaceAsset({
      assetId: current.assetId,
      expectedSha256: SHA.first,
      sha256: SHA.third,
      ext: 'png',
      byteLength: 4,
      contentType: 'image/png',
      replacedBy: 'tester',
      replacedVia: 'file-fields-test',
    }),
  ).toMatchObject({ kind: 'replaced', record: { executable: true, scanVerdict: 'not-scanned' } });
  expect(await storedFileFields('scripts/run.png')).toEqual(fields(true, 'not-scanned'));

  await reopen();
  expect(await storedFileFields('scripts/run.png')).toEqual(fields(true, 'not-scanned'));
});

test('replacing a file with new bytes credits the new version to whoever replaced it', async () => {
  await createImage('chart.png', SHA.first);
  const current = registry.resolveAssetPath('scripts/chart.png');
  if (current === undefined) throw new Error('the file is not listed');

  expect(
    await registry.replaceAsset({
      assetId: current.assetId,
      expectedSha256: SHA.first,
      sha256: SHA.second,
      ext: 'png',
      byteLength: 4,
      contentType: 'image/png',
      replacedBy: 'editor',
      replacedVia: 'editor-session',
    }),
  ).toMatchObject({ kind: 'replaced' });

  const credited = await db.query<{ uploaded_by: string; uploaded_via: string | null }>(
    "SELECT uploaded_by, uploaded_via FROM assets WHERE name = 'chart.png' AND deleted_at IS NULL",
  );
  expect(credited.rows).toEqual([{ uploaded_by: 'editor', uploaded_via: 'editor-session' }]);
});
