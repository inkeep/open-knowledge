import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { storedDocumentPath } from '@inkeep/openknowledge-core/document-path';
import type { EntitlementLimitName } from '@inkeep/openknowledge-core/public-api';
import {
  type ExecCatalogRequest,
  StorageLimitReachedError,
} from '@inkeep/openknowledge-server/storage-runtime';
import { afterEach, beforeEach, expect, test } from 'vitest';
import { applyLocalBrainMigrations } from '../db/migrate.ts';
import { type NodeBrainDb, openNodeSqliteDb } from '../db/open.ts';
import { createSqliteDocRegistry, type SqliteDocRegistry } from './registry.ts';

const attribution = { actor: 'tester', session: 'workspace-storage-gate', summary: undefined };

let directory: string;
let db: NodeBrainDb;
let registry: SqliteDocRegistry;
const over = new Set<EntitlementLimitName>();

beforeEach(async () => {
  directory = mkdtempSync(join(tmpdir(), 'ok-workspace-storage-gate-'));
  db = openNodeSqliteDb(join(directory, 'project.sqlite'));
  await applyLocalBrainMigrations(db);
  over.clear();
  registry = await createSqliteDocRegistry({
    db,
    brainId: randomUUID(),
    workspaceStorage: {
      limits: () => ({
        documentStorage: over.has('documentStorage') ? 'over' : 'within',
        assetStorage: over.has('assetStorage') ? 'over' : 'within',
      }),
    },
  });
});

afterEach(() => {
  db.close();
  rmSync(directory, { recursive: true, force: true });
});

async function commitExec(change: Partial<ExecCatalogRequest>): Promise<void> {
  const plan = registry.planExecCatalog({
    origin: 'exec',
    deletedDocs: [],
    deletedFolders: [],
    renamedDocs: [],
    createdFolders: [],
    createdDocs: [],
    createdAssets: [],
    attribution,
    ...change,
  });
  if (!plan.ok) throw new Error(`the exec change planned nothing: ${plan.reason}`);
  await db.transaction((conn) => plan.sql(conn as never));
  plan.settle();
}

const imported = (path: string) => ({
  path,
  sha256: 'cd'.repeat(32),
  ext: 'png',
  byteLength: 3,
  contentType: 'image/png',
});

async function storeImage(): Promise<void> {
  const created = await registry.createAsset({
    folder: 'img',
    filename: 'photo.png',
    ext: 'png',
    sha256: 'ab'.repeat(32),
    byteLength: 3,
    contentType: 'image/png',
    uploadedBy: 'tester',
    uploadedVia: 'workspace-storage-gate',
    now: new Date(10),
  });
  expect(created).toMatchObject({ ok: true });
}

function refusedFor(limit: EntitlementLimitName) {
  return expect.objectContaining({ name: 'StorageLimitReachedError', limit });
}

test('while the workspace is over its limit for files an exec command that imports or copies a file stores nothing, and a page it creates still lands', async () => {
  await storeImage();
  over.add('assetStorage');

  await expect(commitExec({ importedAssets: [imported('img/imported.png')] })).rejects.toEqual(
    refusedFor('assetStorage'),
  );
  await expect(
    commitExec({ createdAssets: [{ from: 'img/photo.png', to: 'img/copy.png' }] }),
  ).rejects.toBeInstanceOf(StorageLimitReachedError);
  expect(registry.resolveAssetPath('img/imported.png')).toBeUndefined();
  expect(registry.resolveAssetPath('img/copy.png')).toBeUndefined();

  await commitExec({ createdDocs: [storedDocumentPath('notes.md')] });
  expect(registry.idForPath(storedDocumentPath('notes.md'))).toBeDefined();
});

test('while the workspace is over its limit for pages an exec command that creates a page stores nothing, and a file it imports still lands', async () => {
  over.add('documentStorage');

  await expect(commitExec({ createdDocs: [storedDocumentPath('notes.md')] })).rejects.toEqual(
    refusedFor('documentStorage'),
  );
  expect(registry.idForPath(storedDocumentPath('notes.md'))).toBeUndefined();

  await commitExec({ importedAssets: [imported('img/imported.png')] });
  expect(registry.resolveAssetPath('img/imported.png')).toBeDefined();
});

test('once the workspace is back within its limits the same exec changes land', async () => {
  await storeImage();
  over.add('assetStorage');
  over.add('documentStorage');
  await expect(commitExec({ importedAssets: [imported('img/imported.png')] })).rejects.toEqual(
    refusedFor('assetStorage'),
  );

  over.clear();
  await commitExec({
    createdDocs: [storedDocumentPath('notes.md')],
    createdAssets: [{ from: 'img/photo.png', to: 'img/copy.png' }],
    importedAssets: [imported('img/imported.png')],
  });
  expect(registry.idForPath(storedDocumentPath('notes.md'))).toBeDefined();
  expect(registry.resolveAssetPath('img/copy.png')).toBeDefined();
  expect(registry.resolveAssetPath('img/imported.png')).toBeDefined();
});
