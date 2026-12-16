import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { storedDocumentPath } from '@inkeep/openknowledge-core/document-path';
import { CLOUD_BRAIN_STORAGE_QUOTA } from '@inkeep/openknowledge-core/uploads';
import { boundFolderIdentityForTest } from '@inkeep/openknowledge-server/testing';
import { afterEach, beforeEach, expect, test } from 'vitest';
import { applyLocalBrainMigrations } from '../db/migrate.ts';
import { type NodeBrainDb, openNodeSqliteDb } from '../db/open.ts';
import { createSqliteDocRegistry, type SqliteDocRegistry } from './registry.ts';
import type {
  FolderSyncUploadPublicationResult,
  FolderSyncUploadTarget,
  UploadFolderSyncAssociation,
} from './uploads/upload-records.ts';

const SHA = 'ab'.repeat(32);
const attribution = {
  actor: 'tester',
  session: 'folder-sync-publication',
  summary: undefined,
  onBehalfOf: null,
};

let directory: string;
let db: NodeBrainDb;
let registry: SqliteDocRegistry;

beforeEach(async () => {
  directory = mkdtempSync(join(tmpdir(), 'ok-folder-sync-publication-'));
  db = openNodeSqliteDb(join(directory, 'project.sqlite'));
  await applyLocalBrainMigrations(db);
  registry = await createSqliteDocRegistry({ db, brainId: randomUUID() });
});

afterEach(() => {
  db.close();
  rmSync(directory, { recursive: true, force: true });
});

test.each([
  ['occupied.md/nested.md', 'destination-taken'],
  ['aux/nested.md', 'name-refused'],
] as const)('folder sync publication refuses %s as %s', async (targetPath, kind) => {
  expect(await registry.create(storedDocumentPath('occupied.md'), attribution)).toMatchObject({
    ok: true,
  });
  const association = {
    bindingId: randomUUID(),
    batchId: randomUUID(),
    operationId: randomUUID(),
  };
  const uploadId = randomUUID();
  const reserved = await registry.reserveUpload({
    assertCurrent() {},
    uploadId,
    now: 10,
    expiresAt: 20,
    hardExpiresAt: 30,
    declaredSize: 3,
    declaredContentType: 'text/plain',
    declaredExt: 'text',
    mode: 'single',
    partSize: 3,
    partCount: 1,
    uploadedBy: 'tester',
    uploadedVia: 'folder-sync-publication',
    idempotencyKey: undefined,
    requestHash: 'request-hash',
    caps: { perMember: 64, perBrain: 512 },
    quota: { limitBytes: CLOUD_BRAIN_STORAGE_QUOTA.limitBytes },
    target: {
      kind: 'folder-sync',
      assetId: randomUUID(),
      path: targetPath,
      filename: 'nested.md',
      storedKey: `assets/sha256-${SHA}.text`,
      association,
      sha256Claim: SHA,
    },
  });
  expect(reserved).toMatchObject({ kind: 'created', path: targetPath });

  await expect(
    registry.publishFolderSyncUpload({
      uploadId,
      association,
      target: { kind: 'create', path: targetPath },
      digest: { kind: 'sha256', value: SHA },
      storedKey: `assets/sha256-${SHA}.text`,
      byteLength: 3,
      ext: 'text',
      contentType: 'application/octet-stream',
      now: 11,
      attribution,
      declaredSourceOf: () => 'synced-folder',
      result: () => 'published',
      sql() {},
      complete() {},
    }),
  ).resolves.toEqual({ kind });
  expect(registry.lookupForLoad(storedDocumentPath('occupied.md'))).toBeDefined();
  expect(registry.resolveAssetPath(targetPath)).toBeUndefined();
});

interface StagedUpload {
  readonly uploadId: string;
  readonly association: UploadFolderSyncAssociation;
  readonly storedKey: string;
  readonly sha256: string;
}

async function stage(
  path: string,
  sha256: string,
  assetId: string = randomUUID(),
): Promise<StagedUpload> {
  const association = {
    bindingId: randomUUID(),
    batchId: randomUUID(),
    operationId: randomUUID(),
  };
  const uploadId = randomUUID();
  const storedKey = `assets/sha256-${sha256}.png`;
  const reserved = await registry.reserveUpload({
    assertCurrent() {},
    uploadId,
    now: 10,
    expiresAt: 20,
    hardExpiresAt: 30,
    declaredSize: 3,
    declaredContentType: 'image/png',
    declaredExt: 'png',
    mode: 'single',
    partSize: 3,
    partCount: 1,
    uploadedBy: 'tester',
    uploadedVia: 'folder-sync-publication',
    idempotencyKey: undefined,
    requestHash: `request-${uploadId}`,
    caps: { perMember: 64, perBrain: 512 },
    quota: { limitBytes: CLOUD_BRAIN_STORAGE_QUOTA.limitBytes },
    target: {
      kind: 'folder-sync',
      assetId,
      path,
      filename: path,
      storedKey,
      association,
      sha256Claim: sha256,
    },
  });
  expect(reserved).toMatchObject({ kind: 'created', path });
  return { uploadId, association, storedKey, sha256 };
}

function publish(staged: StagedUpload, target: FolderSyncUploadTarget, executable?: boolean) {
  return registry.publishFolderSyncUpload({
    uploadId: staged.uploadId,
    association: staged.association,
    target,
    digest: { kind: 'sha256', value: staged.sha256 },
    storedKey: staged.storedKey,
    byteLength: 3,
    ext: 'png',
    contentType: 'image/png',
    now: 11,
    attribution,
    declaredSourceOf: () => 'synced-folder',
    result: () => 'published',
    ...(executable === undefined
      ? {}
      : { executable: { executable, boundFolder: boundFolderIdentityForTest() } }),
    sql() {},
    complete() {},
  });
}

async function publishNewAsset(path: string, sha256: string, executable?: boolean) {
  return publish(await stage(path, sha256), { kind: 'create', path }, executable);
}

async function plantLegacyBit(staged: StagedUpload, executable: 0 | 1): Promise<void> {
  await db.query('UPDATE uploads SET executable = ? WHERE upload_id = ?', [
    executable,
    staged.uploadId,
  ]);
  const planted = await db.query<{ executable: number | null }>(
    'SELECT executable FROM uploads WHERE upload_id = ?',
    [staged.uploadId],
  );
  expect(planted.rows).toEqual([{ executable }]);
}

async function bitsOf(published: FolderSyncUploadPublicationResult) {
  if (published.kind !== 'published') throw new Error(`publication refused: ${published.kind}`);
  const { assetId } = published.record;
  const row = (
    await db.query<{ executable: number }>(
      'SELECT executable FROM assets WHERE asset_id = ? AND deleted_at IS NULL',
      [assetId],
    )
  ).rows[0];
  return {
    returned: published.record.executable,
    resolved: registry.resolveAssetId(assetId)?.executable,
    stored: row?.executable,
  };
}

function agreeing(executable: boolean) {
  return { returned: executable, resolved: executable, stored: executable ? 1 : 0 };
}

async function storedFile(path: string, sha256: string, executable: boolean) {
  const published = await publishNewAsset(path, sha256, executable);
  expect(await bitsOf(published)).toEqual(agreeing(executable));
  if (published.kind !== 'published') throw new Error(`publication refused: ${published.kind}`);
  return published.record.assetId;
}

test.each([
  [true, 0],
  [false, 1],
] as const)(
  'a folder sync update that omits the executable bit keeps the replaced file bit %s when the staged upload row holds %s',
  async (executable, legacy) => {
    const assetId = await storedFile('run.png', 'ab'.repeat(32), executable);
    const staged = await stage('run.png', 'cd'.repeat(32), assetId);
    await plantLegacyBit(staged, legacy);

    expect(await bitsOf(await publish(staged, { kind: 'update', assetId }))).toEqual(
      agreeing(executable),
    );
  },
);

test('a folder sync create that omits the executable bit is not executable when the staged upload row holds 1', async () => {
  const staged = await stage('new.png', 'ab'.repeat(32));
  await plantLegacyBit(staged, 1);

  expect(await bitsOf(await publish(staged, { kind: 'create', path: 'new.png' }))).toEqual(
    agreeing(false),
  );
});

test.each([
  [true, 0],
  [false, 1],
] as const)(
  'a folder sync create carrying executable %s applies it when the staged upload row holds %s',
  async (executable, legacy) => {
    const staged = await stage('new.png', 'ab'.repeat(32));
    await plantLegacyBit(staged, legacy);

    expect(
      await bitsOf(await publish(staged, { kind: 'create', path: 'new.png' }, executable)),
    ).toEqual(agreeing(executable));
  },
);

test.each([
  [true, 0],
  [false, 1],
] as const)(
  'a folder sync update carrying executable %s applies it over the opposite bit when the staged upload row holds %s',
  async (executable, legacy) => {
    const assetId = await storedFile('run.png', 'ab'.repeat(32), !executable);
    const staged = await stage('run.png', 'cd'.repeat(32), assetId);
    await plantLegacyBit(staged, legacy);

    expect(await bitsOf(await publish(staged, { kind: 'update', assetId }, executable))).toEqual(
      agreeing(executable),
    );
  },
);

test('folder sync publication refuses a name that folds onto a stored attachment name as a Mac disk folds ß onto ss', async () => {
  expect(await publishNewAsset('Straße.png', 'cd'.repeat(32))).toMatchObject({
    kind: 'published',
  });

  await expect(publishNewAsset('strasse.png', 'ef'.repeat(32))).resolves.toEqual({
    kind: 'destination-taken',
  });
  expect(registry.resolveAssetPath('Straße.png')).toBeDefined();
  expect(registry.resolveAssetPath('strasse.png')).toBeUndefined();
});
