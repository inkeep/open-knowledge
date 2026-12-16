import { FolderSyncOperationSchema } from '@inkeep/openknowledge-core/public-api';
import { foldCatalogName } from '@inkeep/openknowledge-server/storage-runtime';
import { afterEach, describe, expect, test } from 'vitest';
import { checkFolderSyncGuards } from '../../../server/src/folder-sync/guards.ts';
import { parentResourceOf, pathVersion } from '../../../server/src/folder-sync/versions.ts';
import type { BrainTransaction } from '../db/contract.ts';
import { applyLocalBrainMigrations } from '../db/migrate.ts';
import { type BrainDb, openNodeSqliteDb } from '../db/open.ts';
import { splitPath } from '../registry/catalog/names.ts';
import { createSqliteFolderSyncStore } from './store.ts';

const BRAIN = '12345678-1234-4234-8234-123456789012';
const opened: BrainDb[] = [];

afterEach(() => {
  for (const db of opened.splice(0)) db.close();
});

interface Layout {
  readonly folders: readonly string[];
  readonly files?: readonly string[];
}

async function brainWith({ folders, files = [] }: Layout): Promise<BrainDb> {
  const db = openNodeSqliteDb(':memory:');
  opened.push(db);
  await applyLocalBrainMigrations(db);
  await db.query('INSERT INTO brains (brain_id, name) VALUES (?, ?)', [BRAIN, 'Project']);
  const folderIds = new Map<string, string>();
  const parentIdOf = (path: string) => {
    const { parentPath } = splitPath(path);
    return parentPath === '' ? null : (folderIds.get(parentPath) ?? null);
  };
  for (const path of folders) {
    const folderId = `folder-${folderIds.size + 1}`;
    const { leaf } = splitPath(path);
    await db.query(
      `INSERT INTO folders (folder_id, brain_id, parent_folder_id, name, name_fold)
       VALUES (?, ?, ?, ?, ?)`,
      [folderId, BRAIN, parentIdOf(path), leaf, foldCatalogName(leaf)],
    );
    folderIds.set(path, folderId);
  }
  for (const [index, path] of files.entries()) {
    const { leaf } = splitPath(path);
    await db.query(
      `INSERT INTO docs (doc_id, brain_id, parent_folder_id, name, name_fold, current_epoch)
       VALUES (?, ?, ?, ?, ?, 'epoch')`,
      [`doc-${index + 1}`, BRAIN, parentIdOf(path), leaf, foldCatalogName(leaf)],
    );
  }
  return db;
}

function storeOf(db: BrainDb) {
  return createSqliteFolderSyncStore(db, BRAIN, { assertFenceTokenSync: () => undefined });
}

async function pageCreate(db: BrainDb, path: string, createsFolders: readonly string[]) {
  const observed = await db.transaction((tx) => storeOf(db).catalog.path(tx, path));
  return FolderSyncOperationSchema.parse({
    operationId: 'create',
    kind: 'document_create',
    dependsOn: [],
    guards: [],
    path,
    destination: {
      resource: { kind: 'path', path, parent: parentResourceOf(path, observed) },
      predicate: 'absent',
      expected: { kind: 'snapshot', version: pathVersion(BRAIN, observed) },
    },
    effects: { createsFolders },
    content: { digest: `sha256:${'a'.repeat(64)}`, length: 4 },
  });
}

async function checkPageCreate(db: BrainDb, path: string, createsFolders: readonly string[]) {
  const operation = await pageCreate(db, path, createsFolders);
  const store = storeOf(db);
  return db.transaction((tx) => {
    let queries = 0;
    const counted: BrainTransaction = {
      query<R>(text: string, params?: readonly unknown[]) {
        queries += 1;
        return tx.query<R>(text, params);
      },
      nested: (body) => tx.nested(body),
      wrote: (entity) => tx.wrote(entity),
    };
    const failure = checkFolderSyncGuards(
      {
        projectId: BRAIN,
        catalog: store.catalog,
        fence: store.fence,
        bindingId: 'binding',
        batchId: 'batch',
        referenceDigests: new Map(),
      },
      counted,
      operation,
    );
    return { failure, queries };
  });
}

function nestedFolders(depth: number): string[] {
  return Array.from({ length: depth }, (_, index) =>
    Array.from({ length: index + 1 }, (_, level) => `level${level + 1}`).join('/'),
  );
}

describe('checking where a new page lands', () => {
  test.each([
    { shape: 'every folder above it exists', newFolders: 0 },
    { shape: 'the two folders right above it are new', newFolders: 2 },
  ])(
    'takes work that at most doubles when the page sits twice as deep, when $shape',
    async ({ newFolders }) => {
      const costAt = async (depth: number) => {
        const folders = nestedFolders(depth);
        const db = await brainWith({ folders: folders.slice(0, depth - newFolders) });
        const target = `${folders.at(-1)}/page.md`;
        return checkPageCreate(db, target, folders.slice(depth - newFolders));
      };

      const shallow = await costAt(64);
      const deep = await costAt(128);

      expect(shallow.failure).toBeUndefined();
      expect(deep.failure).toBeUndefined();
      expect(shallow.queries).toBeGreaterThan(0);
      expect(deep.queries).toBeLessThanOrEqual(2 * shallow.queries);
    },
  );

  test.each([
    {
      when: 'every folder above it exists and none is listed as new',
      layout: { folders: ['a', 'a/b'] },
      target: 'a/b/page.md',
      createsFolders: [],
      outcome: undefined,
    },
    {
      when: 'the missing folders above it are all listed as new',
      layout: { folders: ['a'] },
      target: 'a/b/c/page.md',
      createsFolders: ['a/b', 'a/b/c'],
      outcome: undefined,
    },
    {
      when: 'the new folders above it share a name with an existing folder beside them',
      layout: { folders: ['a', 'a/c'] },
      target: 'a/b/c/page.md',
      createsFolders: ['a/b', 'a/b/c'],
      outcome: undefined,
    },
    {
      when: 'a file holds the name of a folder above it',
      layout: { folders: ['a', 'a/b'], files: ['a/b/notes.txt'] },
      target: 'a/b/notes.txt/page.md',
      createsFolders: ['a/b/notes.txt'],
      outcome: 'destination_conflict',
    },
    {
      when: 'a missing folder above it is not listed as new',
      layout: { folders: ['a'] },
      target: 'a/b/c/page.md',
      createsFolders: ['a/b/c'],
      outcome: 'parent_changed',
    },
    {
      when: 'an existing folder above it is listed as new',
      layout: { folders: ['a', 'a/b'] },
      target: 'a/b/page.md',
      createsFolders: ['a'],
      outcome: 'parent_changed',
    },
    {
      when: 'a listed folder that exists sits above a file holding a folder name',
      layout: { folders: ['a'], files: ['a/notes.txt'] },
      target: 'a/notes.txt/c/page.md',
      createsFolders: ['a', 'a/notes.txt/c'],
      outcome: 'parent_changed',
    },
    {
      when: 'a file holding a folder name sits above an unlisted missing folder',
      layout: { folders: ['a'], files: ['a/notes.txt'] },
      target: 'a/notes.txt/c/d/page.md',
      createsFolders: ['a/notes.txt/c/d'],
      outcome: 'destination_conflict',
    },
  ])('reports $outcome when $when', async ({ layout, target, createsFolders, outcome }) => {
    const db = await brainWith(layout);

    const { failure } = await checkPageCreate(db, target, createsFolders);

    expect(failure).toBe(outcome);
  });
});
