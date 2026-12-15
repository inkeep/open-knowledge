import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { DocumentPath } from '@inkeep/openknowledge-core/document-path';
import { storedDocumentPath } from '@inkeep/openknowledge-core/document-path';
import { CLOUD_BRAIN_STORAGE_QUOTA } from '@inkeep/openknowledge-core/uploads';
import { afterEach, beforeEach, expect, test } from 'vitest';
import { applyLocalBrainMigrations } from '../db/migrate.ts';
import { type NodeBrainDb, openNodeSqliteDb } from '../db/open.ts';
import { createSqliteDocRegistry, type SqliteDocRegistry } from './registry.ts';
import type { UploadReserveRequest } from './uploads/upload-records.ts';

const attribution = { actor: 'tester', session: 'demotion-test', summary: undefined };
const SHA = 'ab'.repeat(32);

let directory: string;
let db: NodeBrainDb;
let registry: SqliteDocRegistry;
let clock: number;

beforeEach(async () => {
  directory = mkdtempSync(join(tmpdir(), 'ok-page-demotion-'));
  clock = 1_000;
  db = openNodeSqliteDb(join(directory, 'project.sqlite'), { now: () => clock });
  await applyLocalBrainMigrations(db);
  registry = await createSqliteDocRegistry({ db, brainId: randomUUID() });
});

afterEach(() => {
  db.close();
  rmSync(directory, { recursive: true, force: true });
});

async function deletedDocument(name: DocumentPath): Promise<string> {
  await registry.create(name, attribution);
  const id = registry.idForPath(name);
  clock += 10;
  const deleted = await registry.delete({ scope: 'doc', path: name, attribution });
  if (!deleted.ok || id === undefined) throw new Error(`delete ${name} failed`);
  clock += 10;
  return id;
}

function reserve(
  folder: string,
  filename: string,
  demotesPage: true | undefined,
): UploadReserveRequest {
  return {
    assertCurrent() {},
    uploadId: randomUUID(),
    now: clock,
    expiresAt: clock + 60_000,
    hardExpiresAt: clock + 600_000,
    declaredSize: 3,
    declaredContentType: 'text/plain',
    declaredExt: 'text',
    mode: 'single',
    partSize: 3,
    partCount: 1,
    uploadedBy: 'principal-owner',
    uploadedVia: undefined,
    idempotencyKey: undefined,
    requestHash: randomUUID(),
    caps: { perMember: 64, perBrain: 512 },
    quota: { limitBytes: CLOUD_BRAIN_STORAGE_QUOTA.limitBytes },
    target: {
      kind: 'create',
      assetId: randomUUID(),
      folder,
      filename,
      intake: 'folder_sync',
      ...(demotesPage === undefined ? {} : { demotesPage }),
      sha256Claim: undefined,
    },
  };
}

async function upload(
  folder: string,
  filename: string,
  demotesPage: true | undefined,
): Promise<string | null> {
  const reserved = await registry.reserveUpload(reserve(folder, filename, demotesPage));
  if (reserved.kind !== 'created') throw new Error(`expected created, got ${reserved.kind}`);
  const committed = await registry.commitUpload({
    assertCurrent() {},
    uploadId: reserved.upload.uploadId,
    digest: { kind: 'sha256', value: SHA },
    storedKey: `assets/sha256-${SHA}.text`,
    byteLength: 3,
    ext: 'text',
    contentType: 'application/octet-stream',
    now: clock,
    declaredSource: 'synced-folder',
    result: () => '{}',
  });
  if (committed.kind !== 'committed') throw new Error(`expected committed, got ${committed.kind}`);
  const row = (
    await db.query<{ demoted_from_doc_id: string | null }>(
      'SELECT demoted_from_doc_id FROM assets WHERE asset_id = ?',
      [reserved.upload.assetId],
    )
  ).rows[0];
  if (row === undefined) throw new Error('the stored file row is missing');
  return row.demoted_from_doc_id;
}

test('a file that demotes a page records the page deleted at its own path', async () => {
  const pageId = await deletedDocument(storedDocumentPath('notes/big.md'));

  expect(await upload('notes', 'big.md', true)).toBe(pageId);
});

test('a file with an uppercase page suffix records the deleted page stored under that exact name', async () => {
  const pageId = await deletedDocument(storedDocumentPath('notes/bigUpper.MD'));

  expect(await upload('notes', 'bigUpper.MD', true)).toBe(pageId);
});

test('the most recently deleted page at that path is the one recorded', async () => {
  await deletedDocument(storedDocumentPath('notes/big.md'));
  const latest = await deletedDocument(storedDocumentPath('notes/big.md'));

  expect(await upload('notes', 'big.md', true)).toBe(latest);
});

test('a file that does not say it demotes a page records none, even with a deleted page at its path', async () => {
  await deletedDocument(storedDocumentPath('notes/big.md'));

  expect(await upload('notes', 'big.md', undefined)).toBeNull();
});

test('a file that demotes a page records none when no page was deleted at its own path', async () => {
  await deletedDocument(storedDocumentPath('other/big.md'));
  await deletedDocument(storedDocumentPath('notes/small.md'));
  await registry.create(storedDocumentPath('notes/big-live.md'), attribution);

  expect(await upload('notes', 'big.md', true)).toBeNull();
  expect(await upload('notes', 'big-live.mdx', true)).toBeNull();
  expect(await upload('notes', 'readme.txt', true)).toBeNull();
});

test('a file that demotes a typed or bare text document records that document lineage', async () => {
  const typed = await deletedDocument(storedDocumentPath('notes/data.json'));
  const bare = await deletedDocument(storedDocumentPath('LICENSE'));

  expect(await upload('notes', 'data.json', true)).toBe(typed);
  expect(await upload('', 'LICENSE', true)).toBe(bare);
});

async function folderSyncUpload(path: string): Promise<string | null> {
  const association = {
    bindingId: randomUUID(),
    batchId: randomUUID(),
    operationId: randomUUID(),
  };
  const request = reserve('', path.slice(path.lastIndexOf('/') + 1), undefined);
  const reserved = await registry.reserveUpload({
    ...request,
    target: {
      kind: 'folder-sync',
      assetId: randomUUID(),
      path,
      filename: path.slice(path.lastIndexOf('/') + 1),
      storedKey: `assets/sha256-${SHA}.text`,
      association,
      sha256Claim: SHA,
    },
  });
  if (reserved.kind !== 'created') throw new Error(`expected created, got ${reserved.kind}`);
  const published = await registry.publishFolderSyncUpload({
    uploadId: reserved.upload.uploadId,
    association,
    target: { kind: 'create', path },
    digest: { kind: 'sha256', value: SHA },
    storedKey: `assets/sha256-${SHA}.text`,
    byteLength: 3,
    ext: 'text',
    contentType: 'application/octet-stream',
    now: clock,
    attribution: { ...attribution, onBehalfOf: null },
    declaredSourceOf: () => 'synced-folder',
    result: () => '{}',
    sql() {},
    complete() {},
  });
  if (published.kind !== 'published') throw new Error(`expected published, got ${published.kind}`);
  const row = (
    await db.query<{ demoted_from_doc_id: string | null }>(
      'SELECT demoted_from_doc_id FROM assets WHERE asset_id = ?',
      [reserved.upload.assetId],
    )
  ).rows[0];
  if (row === undefined) throw new Error('the stored file row is missing');
  return row.demoted_from_doc_id;
}

test('a folder sync file that does not say it demotes a page records none, even with a deleted page at its path', async () => {
  await deletedDocument(storedDocumentPath('notes/big.md'));

  expect(await folderSyncUpload('notes/big.md')).toBeNull();
});
