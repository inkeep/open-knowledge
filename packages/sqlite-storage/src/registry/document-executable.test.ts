import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { boundFolderIdentityForTest } from '@inkeep/openknowledge-server/testing';
import { afterEach, beforeEach, expect, test } from 'vitest';
import { applyLocalBrainMigrations } from '../db/migrate.ts';
import { type NodeBrainDb, openNodeSqliteDb } from '../db/open.ts';
import { observeFolderSyncPath } from '../folder-sync/observe.ts';
import { createSqliteDocRegistry, type SqliteDocRegistry } from './registry.ts';

const attribution = { actor: 'tester', session: 'executable-test', summary: undefined };
const boundFolder = boundFolderIdentityForTest();

let directory: string;
let db: NodeBrainDb;
let registry: SqliteDocRegistry;
let brainId: string;

beforeEach(async () => {
  directory = mkdtempSync(join(tmpdir(), 'ok-document-executable-'));
  db = openNodeSqliteDb(join(directory, 'project.sqlite'));
  await applyLocalBrainMigrations(db);
  brainId = randomUUID();
  registry = await createSqliteDocRegistry({ db, brainId });
});

afterEach(() => {
  db.close();
  rmSync(directory, { recursive: true, force: true });
});

function executableNames(of: SqliteDocRegistry = registry): string[] {
  return of
    .catalogSnapshot()
    .filter((entry) => entry.executable === true)
    .map((entry) => entry.name)
    .sort();
}

async function storedExecutable(name: string): Promise<number | undefined> {
  const id = registry.idForName(name);
  const rows = await db.query<{ executable: number }>(
    'SELECT executable FROM docs WHERE doc_id = ?',
    [id],
  );
  return rows.rows[0]?.executable;
}

test('a created document is not executable until its mode is set, and clearing it reverts', async () => {
  await registry.create('scripts/run', '.md', attribution);
  await registry.create('notes', '.md', attribution);
  expect(executableNames()).toEqual([]);
  expect(await storedExecutable('scripts/run')).toBe(0);

  const generation = registry.getGeneration();
  expect(
    await registry.setExecutable({ name: 'scripts/run', executable: true, boundFolder }),
  ).toEqual({
    ok: true,
    name: 'scripts/run',
    changed: true,
  });
  expect(executableNames()).toEqual(['scripts/run']);
  expect(await storedExecutable('scripts/run')).toBe(1);
  expect(registry.getGeneration()).toBeGreaterThan(generation);

  const settled = registry.getGeneration();
  expect(
    await registry.setExecutable({ name: 'scripts/run', executable: true, boundFolder }),
  ).toEqual({
    ok: true,
    name: 'scripts/run',
    changed: false,
  });
  expect(registry.getGeneration()).toBe(settled);

  expect(
    await registry.setExecutable({ name: 'scripts/run', executable: false, boundFolder }),
  ).toMatchObject({
    ok: true,
    changed: true,
  });
  expect(executableNames()).toEqual([]);
  expect(await storedExecutable('scripts/run')).toBe(0);
});

test('a missing document is refused as not found', async () => {
  expect(await registry.setExecutable({ name: 'absent', executable: true, boundFolder })).toEqual({
    ok: false,
    reason: 'not-found',
  });
});

test('the mode survives a rename, a delete and restore, and a reopened registry', async () => {
  await registry.create('scripts/run', '.md', attribution);
  await registry.setExecutable({ name: 'scripts/run', executable: true, boundFolder });

  expect(
    await registry.rename({ scope: 'doc', from: 'scripts/run', to: 'bin/run', attribution }),
  ).toMatchObject({ ok: true });
  expect(executableNames()).toEqual(['bin/run']);

  const deleted = await registry.delete({ scope: 'doc', name: 'bin/run', attribution });
  if (!deleted.ok || deleted.tombstone === undefined) throw new Error('delete failed');
  expect(executableNames()).toEqual([]);
  expect(
    await registry.restoreDeleted({ tombstone: deleted.tombstone, attribution }),
  ).toMatchObject({ ok: true, state: 'restored' });
  expect(executableNames()).toEqual(['bin/run']);

  const reopened = await createSqliteDocRegistry({ db, brainId });
  expect(executableNames(reopened)).toEqual(['bin/run']);
});

test('a refused authority leaves the mode unchanged', async () => {
  await registry.create('scripts/run', '.md', attribution);
  const revoked = {
    assertCurrent() {
      throw new Error('project access revoked');
    },
  };
  await expect(
    registry.setExecutable({
      name: 'scripts/run',
      executable: true,
      boundFolder,
      authority: revoked,
    }),
  ).rejects.toThrow('project access revoked');
  expect(executableNames()).toEqual([]);
  expect(await storedExecutable('scripts/run')).toBe(0);
});

function importReplacing(path: string, replacesDocument: string) {
  return {
    path,
    sha256: 'ab'.repeat(32),
    ext: '',
    byteLength: 3,
    contentType: 'text/plain',
    replacesDocument,
  };
}

function planReplacing(
  deletedDocs: readonly string[],
  importedAssets: readonly ReturnType<typeof importReplacing>[],
) {
  return registry.planExecCatalog({
    origin: 'exec',
    deletedDocs: [...deletedDocs],
    deletedFolders: [],
    renamedDocs: [],
    createdFolders: [],
    createdDocs: [],
    createdAssets: [],
    importedAssets: [...importedAssets],
    attribution,
  });
}

async function storedFileExecutable(name: string): Promise<number | undefined> {
  const rows = await db.query<{ executable: number }>(
    'SELECT executable FROM assets WHERE name = ? AND deleted_at IS NULL',
    [name],
  );
  return rows.rows[0]?.executable;
}

test('a stored file that replaces a document deleted in the same request keeps its bit, and only one file may take it', async () => {
  await registry.create('scripts/run.sh', '', attribution);
  await registry.setExecutable({ name: 'scripts/run.sh', executable: true, boundFolder });

  expect(() =>
    planReplacing(
      ['scripts/run.sh'],
      [
        importReplacing('scripts/run', 'scripts/run.sh'),
        importReplacing('scripts/again', 'scripts/run.sh'),
      ],
    ),
  ).toThrow('names a replaced document this request does not delete');

  const plan = planReplacing(
    ['scripts/run.sh'],
    [importReplacing('scripts/run', 'scripts/run.sh')],
  );
  if (!plan.ok) throw new Error(`the import planned nothing: ${plan.reason}`);
  await db.transaction((conn) => plan.sql(conn as never));
  plan.settle();
  expect(await storedFileExecutable('run')).toBe(1);
});

test('a stored file that names a replaced document the request does not delete breaks the plan instead of being refused as retryable', async () => {
  await registry.create('scripts/run.sh', '', attribution);

  expect(() => planReplacing([], [importReplacing('scripts/run', 'scripts/run.sh')])).toThrow(
    'names a replaced document this request does not delete',
  );
});

test('a page can replace a text document while its exact bytes become a stored file in one catalog plan', async () => {
  await registry.create('README', '', attribution);
  await registry.setExecutable({ name: 'README', executable: true, boundFolder });
  const oldId = registry.idForName('README');
  const plan = registry.planExecCatalog({
    origin: 'exec',
    deletedDocs: ['README'],
    deletedFolders: [],
    renamedDocs: [],
    createdFolders: [],
    createdDocs: [{ name: 'README', suffix: '.md' }],
    createdAssets: [],
    importedAssets: [importReplacing('README', 'README')],
    attribution,
  });
  if (!plan.ok) throw new Error(`the replacement planned nothing: ${plan.reason}`);
  await db.transaction((conn) => plan.sql(conn as never));
  plan.settle();
  const newId = registry.idForName('README');
  expect(newId).not.toBe(oldId);
  expect(newId).toBeDefined();
  if (newId === undefined) throw new Error('the replacement page has no identity');
  expect(registry.pathForId(newId)).toBe('README.md');
  expect(registry.resolvePath('README')).toEqual({ ok: true, id: newId, name: 'README' });
  expect(registry.resolvePath('README.MD')).toEqual({ ok: true, id: newId, name: 'README' });
  const assets = await db.query<{ assetId: string }>(
    'SELECT asset_id AS assetId FROM assets WHERE name = ? AND deleted_at IS NULL',
    ['README'],
  );
  expect(assets.rows).toHaveLength(1);
  const importedAssetId = assets.rows[0]?.assetId;
  expect(importedAssetId).toBeDefined();
  const physical = await db.transaction((transaction) =>
    observeFolderSyncPath(transaction, brainId, 'README'),
  );
  expect(physical.occupant).toEqual({ kind: 'asset', itemId: importedAssetId });
  const uppercasePage = await db.transaction((transaction) =>
    observeFolderSyncPath(transaction, brainId, 'README.MD'),
  );
  expect(uppercasePage.occupant).toEqual({ kind: 'document', itemId: newId });
  expect(await storedFileExecutable('README')).toBe(1);
});

test('a failed page-over-text transaction leaves the original document and no stored file', async () => {
  await registry.create('README', '', attribution);
  await registry.setExecutable({ name: 'README', executable: true, boundFolder });
  const oldId = registry.idForName('README');
  const plan = registry.planExecCatalog({
    origin: 'exec',
    deletedDocs: ['README'],
    deletedFolders: [],
    renamedDocs: [],
    createdFolders: [],
    createdDocs: [{ name: 'README', suffix: '.md' }],
    createdAssets: [],
    importedAssets: [importReplacing('README', 'README')],
    attribution,
  });
  if (!plan.ok) throw new Error(`the replacement planned nothing: ${plan.reason}`);
  await expect(
    db.transaction((conn) => {
      plan.sql(conn as never);
      throw new Error('injected page-over-text rollback');
    }),
  ).rejects.toThrow('injected page-over-text rollback');
  expect(registry.idForName('README')).toBe(oldId);
  if (oldId === undefined) throw new Error('the original document has no identity');
  expect(registry.pathForId(oldId)).toBe('README');
  expect(registry.resolvePath('README')).toEqual({ ok: true, id: oldId, name: 'README' });
  expect(await storedFileExecutable('README')).toBeUndefined();
  const assets = await db.query<{ count: number }>(
    'SELECT COUNT(*) AS count FROM assets WHERE deleted_at IS NULL',
  );
  expect(assets.rows).toEqual([{ count: 0 }]);
  expect(await storedExecutable('README')).toBe(1);
});
