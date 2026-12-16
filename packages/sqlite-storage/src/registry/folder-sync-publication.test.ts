import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { storedDocumentPath } from '@inkeep/openknowledge-core/document-path';
import { CLOUD_BRAIN_STORAGE_QUOTA } from '@inkeep/openknowledge-core/uploads';
import { afterEach, beforeEach, expect, test } from 'vitest';
import { applyLocalBrainMigrations } from '../db/migrate.ts';
import { type NodeBrainDb, openNodeSqliteDb } from '../db/open.ts';
import { createSqliteDocRegistry, type SqliteDocRegistry } from './registry.ts';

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

async function publishNewAsset(path: string, sha256: string) {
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
      assetId: randomUUID(),
      path,
      filename: path,
      storedKey,
      association,
      sha256Claim: sha256,
    },
  });
  expect(reserved).toMatchObject({ kind: 'created', path });
  return registry.publishFolderSyncUpload({
    uploadId,
    association,
    target: { kind: 'create', path },
    digest: { kind: 'sha256', value: sha256 },
    storedKey,
    byteLength: 3,
    ext: 'png',
    contentType: 'image/png',
    now: 11,
    attribution,
    declaredSourceOf: () => 'synced-folder',
    result: () => 'published',
    sql() {},
    complete() {},
  });
}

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
