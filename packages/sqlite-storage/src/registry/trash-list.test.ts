import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { CLOUD_TRASH_LIFETIME_MS } from '@inkeep/openknowledge-core';
import type { DocumentPath } from '@inkeep/openknowledge-core/document-path';
import { storedDocumentPath } from '@inkeep/openknowledge-core/document-path';
import { afterEach, beforeEach, expect, test } from 'vitest';
import { applyLocalBrainMigrations } from '../db/migrate.ts';
import { type NodeBrainDb, openNodeSqliteDb } from '../db/open.ts';
import { createSqliteDocRegistry, type SqliteDocRegistry } from './registry.ts';

const attribution = { actor: 'tester', session: 'trash-list-test', summary: undefined };
const T0 = 1_800_000_000_000;

let directory: string;
let db: NodeBrainDb;
let registry: SqliteDocRegistry;
let now = T0;

beforeEach(async () => {
  now = T0;
  directory = mkdtempSync(join(tmpdir(), 'ok-trash-list-'));
  db = openNodeSqliteDb(join(directory, 'project.sqlite'), { now: () => now });
  await applyLocalBrainMigrations(db);
  registry = await createSqliteDocRegistry({
    db,
    brainId: randomUUID(),
    trashLifetimeMs: CLOUD_TRASH_LIFETIME_MS,
  });
});

afterEach(() => {
  db.close();
  rmSync(directory, { recursive: true, force: true });
});

async function page(name: DocumentPath): Promise<void> {
  const created = await registry.create(name, attribution);
  if (!created.ok) throw new Error(`create ${name} failed`);
}

async function upload(folder: string, filename: string, byteLength: number): Promise<void> {
  const created = await registry.createAsset({
    folder,
    filename,
    ext: '.png',
    sha256: 'ab'.repeat(32),
    byteLength,
    contentType: 'image/png',
    uploadedBy: 'tester',
    uploadedVia: attribution.session,
    now: new Date(now),
  });
  if (!created.ok) throw new Error(`upload ${filename} failed: ${created.reason}`);
}

async function remove(
  target:
    | { readonly scope: 'doc'; readonly path: DocumentPath }
    | { readonly scope: 'subtree'; readonly path: string },
  permanent?: true,
) {
  const result = await registry.delete({
    ...target,
    attribution,
    ...(permanent ? { permanent } : {}),
  });
  if (!result.ok || result.tombstone === undefined) throw new Error(`delete ${target.path} failed`);
  return result.tombstone;
}

async function folder(name: string): Promise<void> {
  const created = await registry.createFolder({ path: name, attribution });
  if (!created.ok) throw new Error(`folder ${name} failed`);
}

function at(time: number): void {
  now = time;
}

test('a folder delete is one entry holding everything deleted with it', async () => {
  await page(storedDocumentPath('trip/notes.md'));
  await page(storedDocumentPath('trip/days/monday.mdx'));
  await upload('trip', 'map.png', 300);
  at(T0 + 10);

  const tombstone = await remove({ scope: 'subtree', path: 'trip' });
  if (tombstone.scope !== 'subtree') throw new Error('a folder delete answered a page tombstone');

  expect(await registry.listTrash()).toEqual([
    {
      id: `folder:${tombstone.folderId}:${tombstone.deletedAt}`,
      kind: 'folder',
      path: 'trip',
      deletedAt: tombstone.deletedAt,
      expiresAt: tombstone.deletedAt + CLOUD_TRASH_LIFETIME_MS,
      bytes: 300,
      fileCount: 3,
    },
  ]);
});

test('a page and an attachment deleted on their own are entries named by their paths', async () => {
  await page(storedDocumentPath('notes/plan.md'));
  await page(storedDocumentPath('notes/idea.mdx'));
  await upload('notes', 'map.png', 300);
  at(T0 + 10);
  await remove({ scope: 'doc', path: storedDocumentPath('notes/plan.md') });
  at(T0 + 20);
  await remove({ scope: 'doc', path: storedDocumentPath('notes/idea.mdx') });
  at(T0 + 30);
  const deleted = await registry.deleteAssetRecord({ path: 'notes/map.png', attribution });
  if (!deleted.ok) throw new Error('asset delete failed');

  const entries = await registry.listTrash();

  expect(
    entries.map(({ kind, path, deletedAt, fileCount }) => ({
      kind,
      path,
      deletedAt,
      fileCount,
    })),
  ).toEqual([
    { kind: 'asset', path: 'notes/map.png', deletedAt: T0 + 30, fileCount: 1 },
    { kind: 'file', path: 'notes/idea.mdx', deletedAt: T0 + 20, fileCount: 1 },
    { kind: 'file', path: 'notes/plan.md', deletedAt: T0 + 10, fileCount: 1 },
  ]);
  expect(entries.map(({ bytes }) => bytes)).toEqual([300, 0, 0]);
  expect(entries.map((entry) => entry.id.split(':')[0])).toEqual(['asset', 'doc', 'doc']);
});

test('an empty folder that is deleted is an entry', async () => {
  await folder('empty');
  at(T0 + 10);

  await remove({ scope: 'subtree', path: 'empty' });

  expect(
    (await registry.listTrash()).map(({ kind, path, fileCount }) => ({
      kind,
      path,
      fileCount,
    })),
  ).toEqual([{ kind: 'folder', path: 'empty', fileCount: 0 }]);
});

test('a page deleted before its folder stays its own entry', async () => {
  await page(storedDocumentPath('trip/notes.md'));
  await page(storedDocumentPath('trip/plan.md'));
  at(T0 + 10);
  await remove({ scope: 'doc', path: storedDocumentPath('trip/plan.md') });
  at(T0 + 20);
  await remove({ scope: 'subtree', path: 'trip' });

  expect(
    (await registry.listTrash()).map(({ kind, path, fileCount }) => ({
      kind,
      path,
      fileCount,
    })),
  ).toEqual([
    { kind: 'folder', path: 'trip', fileCount: 1 },
    { kind: 'file', path: 'trip/plan.md', fileCount: 1 },
  ]);
});

test('an entry shows the current name of a folder renamed after the delete', async () => {
  await page(storedDocumentPath('drafts/plan.md'));
  await page(storedDocumentPath('drafts/kept.md'));
  at(T0 + 10);
  await remove({ scope: 'doc', path: storedDocumentPath('drafts/plan.md') });

  const renamed = await registry.rename({
    scope: 'subtree',
    from: 'drafts',
    to: 'archive',
    attribution,
  });
  expect(renamed.ok).toBe(true);

  expect((await registry.listTrash()).map((entry) => entry.path)).toEqual(['archive/plan.md']);
});

test('restoring and deleting again replaces the old entry with a new one', async () => {
  await page(storedDocumentPath('plan.md'));
  at(T0 + 10);
  const first = await remove({ scope: 'doc', path: storedDocumentPath('plan.md') });
  const [before] = await registry.listTrash();
  expect(await registry.restoreDeleted({ tombstone: first, attribution })).toMatchObject({
    ok: true,
  });
  at(T0 + 20);
  await remove({ scope: 'doc', path: storedDocumentPath('plan.md') });

  const after = await registry.listTrash();

  expect(after).toHaveLength(1);
  expect(after[0]?.deletedAt).toBe(T0 + 20);
  expect(after[0]?.id).not.toBe(before?.id);
});

test('permanent deletes and entries past their lifetime are not in the trash', async () => {
  await page(storedDocumentPath('gone.md'));
  await page(storedDocumentPath('old.md'));
  await page(storedDocumentPath('fresh.md'));
  at(T0 + 10);
  await remove({ scope: 'doc', path: storedDocumentPath('gone.md') }, true);
  await remove({ scope: 'doc', path: storedDocumentPath('old.md') });
  at(T0 + 20);
  await remove({ scope: 'doc', path: storedDocumentPath('fresh.md') });

  at(T0 + 10 + CLOUD_TRASH_LIFETIME_MS);

  expect((await registry.listTrash()).map((entry) => entry.path)).toEqual(['fresh.md']);
});

test.each(['list', 'empty'])('can %s trash with a page 1030 folders deep', async (action) => {
  const path = storedDocumentPath(`first/${'f/'.repeat(1028)}last/notes.md`);
  await page(path);
  await remove({ scope: 'doc', path });

  if (action === 'list') {
    expect((await registry.listTrash()).map((entry) => entry.path)).toEqual([path]);
  } else {
    expect(await registry.emptyTrash({})).toEqual({ removed: 1 });
    expect(await registry.listTrash()).toEqual([]);
  }
});

test('a stored parent cycle has no trash path to the root', async () => {
  const path = storedDocumentPath('a/b/notes.md');
  await page(path);
  await remove({ scope: 'doc', path });
  expect((await registry.listTrash()).map((entry) => entry.path)).toEqual([path]);
  await db.query(`UPDATE folders SET parent_folder_id =
    (SELECT folder_id FROM folders WHERE name = 'b') WHERE name = 'a'`);

  await expect(registry.listTrash()).rejects.toThrow('Folder has no path to the brain root');
  await expect(registry.emptyTrash({})).rejects.toThrow('Folder has no path to the brain root');
});
