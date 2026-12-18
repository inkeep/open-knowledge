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

const attribution = { actor: 'tester', session: 'trash-restore-test', summary: undefined };
const T0 = 1_800_000_000_000;

let directory: string;
let db: NodeBrainDb;
let registry: SqliteDocRegistry;
let now = T0;

beforeEach(async () => {
  now = T0;
  directory = mkdtempSync(join(tmpdir(), 'ok-trash-restore-'));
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

async function upload(folder: string, filename: string): Promise<string> {
  const created = await registry.createAsset({
    folder,
    filename,
    ext: '.png',
    sha256: 'ab'.repeat(32),
    byteLength: 3,
    contentType: 'image/png',
    uploadedBy: 'tester',
    uploadedVia: attribution.session,
    now: new Date(now),
  });
  if (!created.ok) throw new Error(`upload ${filename} failed: ${created.reason}`);
  return created.record.assetId;
}

async function trashOnly(): Promise<string> {
  const entries = await registry.listTrash();
  if (entries.length !== 1) throw new Error(`expected one trash entry, saw ${entries.length}`);
  const [entry] = entries;
  if (entry === undefined) throw new Error('no trash entry');
  return entry.id;
}

async function deletePage(name: DocumentPath, permanent?: true): Promise<void> {
  const deleted = await registry.delete({
    scope: 'doc',
    path: name,
    attribution,
    ...(permanent ? { permanent } : {}),
  });
  if (!deleted.ok) throw new Error(`delete ${name} failed`);
}

async function deleteAsset(path: string): Promise<void> {
  const deleted = await registry.deleteAssetRecord({ path, attribution });
  if (!deleted.ok) throw new Error(`delete ${path} failed`);
}

function restore(entryId: string) {
  return registry.restoreTrashEntry({ entryId, attribution });
}

test.each(['8640000000000001', '99999999999999999999'])(
  'restoring a live page with an out-of-range timestamp %s is not found',
  async (timestamp) => {
    await page(storedDocumentPath('plan.md'));
    const id = registry.idForPath(storedDocumentPath('plan.md'));

    expect(await restore(`doc:${id}:${timestamp}`)).toEqual({ ok: false, reason: 'not-found' });
    expect(registry.idForPath(storedDocumentPath('plan.md'))).toBe(id);
  },
);

test('a trashed page comes back at its path under the same id and leaves the trash', async () => {
  await page(storedDocumentPath('notes/plan.md'));
  const id = registry.idForPath(storedDocumentPath('notes/plan.md'));
  await deletePage(storedDocumentPath('notes/plan.md'));
  const entryId = await trashOnly();

  expect(await restore(entryId)).toMatchObject({
    ok: true,
    state: 'restored',
    restoredPath: 'notes/plan.md',
    entry: { id: entryId, kind: 'file', path: 'notes/plan.md' },
    restoredDocs: [{ id, path: 'notes/plan.md' }],
  });
  expect(registry.idForPath(storedDocumentPath('notes/plan.md'))).toBe(id);
  expect(await registry.listTrash()).toEqual([]);
});

test('a page whose name was taken comes back as the first free numbered name', async () => {
  await page(storedDocumentPath('plan.md'));
  await deletePage(storedDocumentPath('plan.md'));
  const entryId = await trashOnly();
  await page(storedDocumentPath('plan.md'));
  await page(storedDocumentPath('plan-1.mdx'));

  expect(await restore(entryId)).toMatchObject({ ok: true, restoredPath: 'plan-2.md' });
  expect([...registry.list()].sort()).toEqual(['plan-1.mdx', 'plan-2.md', 'plan.md']);
});

test('a page comes back numbered when a folder holds its file name', async () => {
  await page(storedDocumentPath('plan.md'));
  await deletePage(storedDocumentPath('plan.md'));
  const entryId = await trashOnly();
  expect(await registry.createFolder({ path: 'plan.md', attribution })).toEqual({ ok: true });

  expect(await restore(entryId)).toMatchObject({ ok: true, restoredPath: 'plan-1.md' });
});

test('a page refuses when every numbered name is taken, and changes nothing', async () => {
  await page(storedDocumentPath('plan.md'));
  await deletePage(storedDocumentPath('plan.md'));
  const entryId = await trashOnly();
  await page(storedDocumentPath('plan.md'));
  for (let n = 1; n <= 99; n += 1) await page(storedDocumentPath(`plan-${n}.md`));

  expect(await restore(entryId)).toEqual({ ok: false, reason: 'name-taken' });
  expect(await registry.listTrash()).toHaveLength(1);
});

test('a trashed attachment comes back, numbered when its name was taken', async () => {
  const assetId = await upload('photos', 'map.png');
  await deleteAsset('photos/map.png');
  const entryId = await trashOnly();
  await upload('photos', 'map.png');

  expect(await restore(entryId)).toMatchObject({
    ok: true,
    state: 'restored',
    restoredPath: 'photos/map-1.png',
    entry: { id: entryId, kind: 'asset', path: 'photos/map.png' },
  });
  expect(registry.resolveAssetPath('photos/map-1.png')?.assetId).toBe(assetId);
  expect(await registry.listTrash()).toEqual([]);
});

test('retrying a restore that already landed answers where the item is now', async () => {
  await page(storedDocumentPath('plan.md'));
  await deletePage(storedDocumentPath('plan.md'));
  const entryId = await trashOnly();
  expect(await restore(entryId)).toMatchObject({ ok: true, state: 'restored' });
  const moved = await registry.rename({
    scope: 'doc',
    from: storedDocumentPath('plan.md'),
    to: storedDocumentPath('kept.md'),
    attribution,
  });
  expect(moved.ok).toBe(true);

  expect(await restore(entryId)).toMatchObject({
    ok: true,
    state: 'already-live',
    restoredPath: 'kept.md',
  });
});

test('an entry restored and deleted again is stale', async () => {
  await page(storedDocumentPath('plan.md'));
  await deletePage(storedDocumentPath('plan.md'));
  const first = await trashOnly();
  expect(await restore(first)).toMatchObject({ ok: true });
  now = T0 + 10;
  await deletePage(storedDocumentPath('plan.md'));

  expect(await restore(first)).toEqual({ ok: false, reason: 'stale' });
  expect(await registry.listTrash()).toHaveLength(1);
});

test('a permanent delete, an expired entry and an unknown or malformed id are not found', async () => {
  await page(storedDocumentPath('gone.md'));
  await page(storedDocumentPath('old.md'));
  const goneId = registry.idForPath(storedDocumentPath('gone.md'));
  await deletePage(storedDocumentPath('gone.md'), true);
  await deletePage(storedDocumentPath('old.md'));
  const oldEntry = await trashOnly();
  now = T0 + CLOUD_TRASH_LIFETIME_MS;

  expect(await restore(`doc:${goneId}:${T0}`)).toEqual({ ok: false, reason: 'not-found' });
  expect(await restore(oldEntry)).toEqual({ ok: false, reason: 'not-found' });
  expect(await restore(`doc:${randomUUID()}:${T0}`)).toEqual({ ok: false, reason: 'not-found' });
  expect(await restore('not-an-entry')).toEqual({ ok: false, reason: 'not-found' });
  expect(registry.list()).toEqual([]);
});

async function deleteFolder(name: string): Promise<void> {
  const deleted = await registry.delete({ scope: 'subtree', path: name, attribution });
  if (!deleted.ok) throw new Error(`delete ${name} failed`);
}

test('a trashed folder comes back with everything deleted with it, under the same ids', async () => {
  await page(storedDocumentPath('trip/notes.md'));
  await page(storedDocumentPath('trip/days/monday.md'));
  const assetId = await upload('trip', 'map.png');
  const notes = registry.idForPath(storedDocumentPath('trip/notes.md'));
  const monday = registry.idForPath(storedDocumentPath('trip/days/monday.md'));
  await deleteFolder('trip');
  const entryId = await trashOnly();

  expect(await restore(entryId)).toMatchObject({
    ok: true,
    state: 'restored',
    restoredPath: 'trip',
    entry: { id: entryId, kind: 'folder', path: 'trip', fileCount: 3 },
    restoredDocs: [
      { id: monday, path: 'trip/days/monday.md' },
      { id: notes, path: 'trip/notes.md' },
    ],
  });
  expect([...registry.list()].sort()).toEqual(['trip/days/monday.md', 'trip/notes.md']);
  expect(registry.resolveAssetPath('trip/map.png')?.assetId).toBe(assetId);
  expect(await registry.listTrash()).toEqual([]);
});

test('an empty trashed folder comes back', async () => {
  expect(await registry.createFolder({ path: 'empty', attribution })).toEqual({ ok: true });
  await deleteFolder('empty');
  const entryId = await trashOnly();

  expect(await restore(entryId)).toMatchObject({ ok: true, restoredPath: 'empty' });
  expect(await registry.listTrash()).toEqual([]);
});

test('a folder restore leaves a page deleted before it in the trash', async () => {
  await page(storedDocumentPath('trip/notes.md'));
  await page(storedDocumentPath('trip/plan.md'));
  await deletePage(storedDocumentPath('trip/plan.md'));
  now = T0 + 10;
  await deleteFolder('trip');
  const folderEntry = (await registry.listTrash()).find((entry) => entry.kind === 'folder');
  if (folderEntry === undefined) throw new Error('no folder entry');

  expect(await restore(folderEntry.id)).toMatchObject({ ok: true, restoredPath: 'trip' });
  expect(registry.list()).toEqual(['trip/notes.md']);
  expect((await registry.listTrash()).map((entry) => entry.path)).toEqual(['trip/plan.md']);
});

test('a folder whose name a live folder took comes back numbered instead of merging', async () => {
  await page(storedDocumentPath('trip/notes.md'));
  await deleteFolder('trip');
  const entryId = await trashOnly();
  await page(storedDocumentPath('trip/other.md'));

  expect(await restore(entryId)).toMatchObject({ ok: true, restoredPath: 'trip-1' });
  expect([...registry.list()].sort()).toEqual(['trip-1/notes.md', 'trip/other.md']);
});

test('a skill folder whose name is taken is refused and changes nothing', async () => {
  await page(storedDocumentPath('.agents/skills/tidy/SKILL.md'));
  await deleteFolder('.agents/skills/tidy');
  const entryId = await trashOnly();
  await page(storedDocumentPath('.agents/skills/tidy/SKILL.md'));

  expect(await restore(entryId)).toEqual({ ok: false, reason: 'name-taken' });
  expect(registry.list()).toEqual(['.agents/skills/tidy/SKILL.md']);
  expect(await registry.listTrash()).toHaveLength(1);
});

async function deleteFolderAt(name: string): Promise<number> {
  const deleted = await registry.delete({ scope: 'subtree', path: name, attribution });
  if (!deleted.ok || deleted.tombstone === undefined) throw new Error(`delete ${name} failed`);
  return deleted.tombstone.deletedAt;
}

async function trashPaths(): Promise<string[]> {
  return (await registry.listTrash()).map((entry) => entry.path).sort();
}

test('an item deleted with its folder has no entry of its own: restoring it is not found, and the folder entry brings everything back', async () => {
  await page(storedDocumentPath('trip/notes.md'));
  await page(storedDocumentPath('trip/plan.md'));
  const mapId = await upload('trip', 'map.png');
  const notes = registry.idForPath(storedDocumentPath('trip/notes.md'));
  const deletedAt = await deleteFolderAt('trip');
  const folderEntry = await trashOnly();

  expect(await restore(`doc:${notes}:${deletedAt}`)).toEqual({ ok: false, reason: 'not-found' });
  expect(await restore(`asset:${mapId}:${deletedAt}`)).toEqual({ ok: false, reason: 'not-found' });
  expect(registry.list()).toEqual([]);
  expect(await trashPaths()).toEqual(['trip']);

  expect(await restore(folderEntry)).toMatchObject({ ok: true, restoredPath: 'trip' });
  expect([...registry.list()].sort()).toEqual(['trip/notes.md', 'trip/plan.md']);
  expect(registry.resolveAssetPath('trip/map.png')?.assetId).toBe(mapId);
  expect(await registry.listTrash()).toEqual([]);
});

test('a page deleted before its folders comes back at the top level when every folder above it is in the trash, and the folders stay there', async () => {
  await page(storedDocumentPath('a/b/page.md'));
  await page(storedDocumentPath('a/other.md'));
  await deletePage(storedDocumentPath('a/b/page.md'));
  now = T0 + 10;
  await deleteFolderAt('a');
  const pageEntry = (await registry.listTrash()).find((entry) => entry.kind === 'file');
  if (pageEntry === undefined) throw new Error('no page entry');

  expect(await restore(pageEntry.id)).toMatchObject({ ok: true, restoredPath: 'page.md' });
  expect(registry.list()).toEqual(['page.md']);
  expect(await trashPaths()).toEqual(['a']);

  const folderEntry = await trashOnly();
  expect(await restore(folderEntry)).toMatchObject({ ok: true, restoredPath: 'a' });
  expect([...registry.list()].sort()).toEqual(['a/other.md', 'page.md']);
});

test('a folder entry comes back with the links that were deleted with it', async () => {
  await page(storedDocumentPath('trip/notes.md'));
  expect(
    await registry.createSymlink({ path: 'trip/alias.md', target: 'notes.md', attribution }),
  ).toMatchObject({ ok: true });
  await deleteFolderAt('trip');
  expect(registry.symlinkAt('trip/alias.md')).toBeUndefined();
  const [entry] = await registry.listTrash();
  if (entry === undefined) throw new Error('no trip entry');

  expect(await restore(entry.id)).toMatchObject({ ok: true, restoredPath: 'trip' });
  expect(registry.symlinkAt('trip/alias.md')).toMatchObject({ target: 'notes.md' });
});

test('a folder deleted before its parent comes back at the top level with its contents when the parent is in the trash, and the parent stays there', async () => {
  await page(storedDocumentPath('a/b/inner.md'));
  await page(storedDocumentPath('a/other.md'));
  const inner = registry.idForPath(storedDocumentPath('a/b/inner.md'));
  await deleteFolderAt('a/b');
  now = T0 + 10;
  await deleteFolderAt('a');
  const childEntry = (await registry.listTrash()).find((entry) => entry.path === 'a/b');
  if (childEntry === undefined) throw new Error('no a/b entry');

  expect(await restore(childEntry.id)).toMatchObject({
    ok: true,
    state: 'restored',
    restoredPath: 'b',
    restoredDocs: [{ id: inner, path: 'b/inner.md' }],
  });
  expect(registry.list()).toEqual(['b/inner.md']);
  expect(
    (await registry.listTrash()).map(({ kind, path, fileCount }) => ({ kind, path, fileCount })),
  ).toEqual([{ kind: 'folder', path: 'a', fileCount: 1 }]);
});

test('a page whose folder is in the trash comes back in the nearest live folder above it, numbered if its name is taken', async () => {
  await page(storedDocumentPath('home/trip/plan.md'));
  await page(storedDocumentPath('home/plan.md'));
  await deletePage(storedDocumentPath('home/trip/plan.md'));
  now = T0 + 10;
  await deleteFolderAt('home/trip');
  const pageEntry = (await registry.listTrash()).find((entry) => entry.kind === 'file');
  if (pageEntry === undefined) throw new Error('no page entry');

  expect(await restore(pageEntry.id)).toMatchObject({ ok: true, restoredPath: 'home/plan-1.md' });
  expect([...registry.list()].sort()).toEqual(['home/plan-1.md', 'home/plan.md']);
  expect(await trashPaths()).toEqual(['home/trip']);
});

test('an item goes into a live folder that took its folder name, and the deleted folder stays in the trash', async () => {
  await page(storedDocumentPath('trip/plan.md'));
  await page(storedDocumentPath('trip/notes.md'));
  await deletePage(storedDocumentPath('trip/plan.md'));
  now = T0 + 10;
  await deleteFolderAt('trip');
  const pageEntry = (await registry.listTrash()).find((entry) => entry.kind === 'file');
  if (pageEntry === undefined) throw new Error('no page entry');
  await page(storedDocumentPath('trip/fresh.md'));

  expect(await restore(pageEntry.id)).toMatchObject({ ok: true, restoredPath: 'trip/plan.md' });
  expect([...registry.list()].sort()).toEqual(['trip/fresh.md', 'trip/plan.md']);
  expect(
    (await registry.listTrash()).map(({ kind, path, fileCount }) => ({ kind, path, fileCount })),
  ).toEqual([{ kind: 'folder', path: 'trip', fileCount: 1 }]);
});

test('an attachment deleted before its folder comes back, into a live folder that took the name', async () => {
  const mapId = await upload('photos', 'map.png');
  await deleteAsset('photos/map.png');
  now = T0 + 10;
  await deleteFolderAt('photos');
  const assetEntry = (await registry.listTrash()).find((entry) => entry.kind === 'asset');
  if (assetEntry === undefined) throw new Error('no attachment entry');
  await upload('photos', 'map.png');

  expect(await restore(assetEntry.id)).toMatchObject({
    ok: true,
    restoredPath: 'photos/map-1.png',
  });
  expect(registry.resolveAssetPath('photos/map-1.png')?.assetId).toBe(mapId);
  expect(await trashPaths()).toEqual(['photos']);
});

test('an attachment deleted before its folder comes back in the nearest live folder, and the folder stays in the trash', async () => {
  const mapId = await upload('photos/2026', 'map.png');
  await deleteAsset('photos/2026/map.png');
  now = T0 + 10;
  await deleteFolderAt('photos');
  const assetEntry = (await registry.listTrash()).find((entry) => entry.kind === 'asset');
  if (assetEntry === undefined) throw new Error('no attachment entry');

  expect(await restore(assetEntry.id)).toMatchObject({ ok: true, restoredPath: 'map.png' });
  expect(registry.resolveAssetPath('map.png')?.assetId).toBe(mapId);
  expect(await trashPaths()).toEqual(['photos']);
});

function deleteForGood(entryId: string) {
  return registry.deleteTrashEntryForGood({ entryId });
}

test('deleting a folder entry for good takes everything in it out of the trash for good', async () => {
  await page(storedDocumentPath('trip/notes.md'));
  const notes = registry.idForPath(storedDocumentPath('trip/notes.md'));
  const deletedAt = await deleteFolderAt('trip');
  const entryId = await trashOnly();
  now = T0 + 5;

  expect(await deleteForGood(entryId)).toMatchObject({
    ok: true,
    state: 'deleted',
    entry: { id: entryId, kind: 'folder', path: 'trip' },
  });
  expect(await registry.listTrash()).toEqual([]);
  expect(await restore(entryId)).toEqual({ ok: false, reason: 'not-found' });
  expect(await restore(`doc:${notes}:${deletedAt}`)).toEqual({ ok: false, reason: 'not-found' });
});

test('a retried delete for good answers the entry again', async () => {
  await page(storedDocumentPath('plan.md'));
  await deletePage(storedDocumentPath('plan.md'));
  const entryId = await trashOnly();
  expect(await deleteForGood(entryId)).toMatchObject({ ok: true, state: 'deleted' });

  expect(await deleteForGood(entryId)).toMatchObject({
    ok: true,
    state: 'already-deleted',
    entry: { id: entryId, path: 'plan.md' },
  });
});

test('delete for good takes whole entries only, and refuses an entry restored since', async () => {
  await page(storedDocumentPath('trip/notes.md'));
  const notes = registry.idForPath(storedDocumentPath('trip/notes.md'));
  const deletedAt = await deleteFolderAt('trip');
  const entryId = await trashOnly();

  expect(await deleteForGood(`doc:${notes}:${deletedAt}`)).toEqual({
    ok: false,
    reason: 'not-found',
  });
  expect(await restore(entryId)).toMatchObject({ ok: true });
  expect(await deleteForGood(entryId)).toEqual({ ok: false, reason: 'stale' });
  expect(await deleteForGood('not-an-entry')).toEqual({ ok: false, reason: 'not-found' });
  expect(registry.list()).toEqual(['trip/notes.md']);
});

test('a delete answers the trash entry it made, and a permanent delete answers none', async () => {
  await page(storedDocumentPath('plan.md'));
  await page(storedDocumentPath('trip/notes.md'));
  await upload('', 'map.png');
  await page(storedDocumentPath('gone.md'));

  const pageDelete = await registry.delete({
    scope: 'doc',
    path: storedDocumentPath('plan.md'),
    attribution,
  });
  const folderDelete = await registry.delete({ scope: 'subtree', path: 'trip', attribution });
  const assetDelete = await registry.deleteAssetRecord({ path: 'map.png', attribution });
  const permanent = await registry.delete({
    scope: 'doc',
    path: storedDocumentPath('gone.md'),
    attribution,
    permanent: true,
  });

  const listed = (await registry.listTrash()).map((entry) => entry.id).sort();
  const answered = [pageDelete, folderDelete, assetDelete].map((result) =>
    result.ok ? result.trashEntryId : undefined,
  );
  expect([...answered].sort()).toEqual(listed);
  expect(permanent.ok && permanent.trashEntryId).toBeUndefined();
});

test('a retried restore answers the entry with where the item is now', async () => {
  await page(storedDocumentPath('plan.md'));
  await deletePage(storedDocumentPath('plan.md'));
  const entryId = await trashOnly();
  expect(await restore(entryId)).toMatchObject({ ok: true, state: 'restored' });

  expect(await restore(entryId)).toMatchObject({
    ok: true,
    state: 'already-live',
    entry: { id: entryId, kind: 'file', path: 'plan.md', fileCount: 1 },
  });
});

async function renameFolder(from: string, to: string): Promise<void> {
  const renamed = await registry.rename({ scope: 'subtree', from, to, attribution });
  if (!renamed.ok) throw new Error(`rename ${from} failed: ${renamed.reason}`);
}

test('a folder entry that would bring a file back at a credentials path is refused and changes nothing', async () => {
  await upload('cfg/gh', 'hosts.yml');
  await deleteFolderAt('cfg/gh');
  const entryId = await trashOnly();
  await renameFolder('cfg', '.config');

  expect(await restore(entryId)).toEqual({ ok: false, reason: 'secret-path' });
  expect(registry.resolveAssetPath('.config/gh/hosts.yml')).toBeUndefined();
  expect(await trashPaths()).toEqual(['.config/gh']);
});

test('a text document that would come back at a credentials path is refused', async () => {
  const created = await registry.create(storedDocumentPath('cfg/gh/hosts.yml'), attribution);
  if (!created.ok) throw new Error('create hosts.yml failed');
  await deletePage(storedDocumentPath('cfg/gh/hosts.yml'));
  const entryId = await trashOnly();
  await renameFolder('cfg', '.config');

  expect(await restore(entryId)).toEqual({ ok: false, reason: 'secret-path' });
  expect(registry.list()).toEqual([]);
});

test('deleting a folder entry for good also ends the entries deleted earlier inside it', async () => {
  await page(storedDocumentPath('trip/notes.md'));
  await page(storedDocumentPath('trip/day/plan.md'));
  await page(storedDocumentPath('trip/kept.md'));
  const notes = registry.idForPath(storedDocumentPath('trip/notes.md'));
  await deletePage(storedDocumentPath('trip/notes.md'));
  now += 1_000;
  await deleteFolderAt('trip/day');
  const dayEntry = (await registry.listTrash()).find((entry) => entry.path === 'trip/day')?.id;
  if (dayEntry === undefined) throw new Error('no trip/day entry');
  now += 1_000;
  await deleteFolderAt('trip');
  const tripEntry = (await registry.listTrash()).find((entry) => entry.path === 'trip');
  if (tripEntry === undefined) throw new Error('no trip entry');

  expect(await registry.deleteTrashEntryForGood({ entryId: tripEntry.id })).toMatchObject({
    ok: true,
    state: 'deleted',
  });

  expect(await registry.listTrash()).toEqual([]);
  expect(await restore(`doc:${notes}:${T0}`)).toEqual({ ok: false, reason: 'not-found' });
  expect(await restore(dayEntry)).toEqual({
    ok: false,
    reason: 'not-found',
  });
  expect(registry.folderGraph().map((node) => node.path)).not.toContain('trip');
});

test('a folder deleted for good at once also ends the entries still inside it', async () => {
  await page(storedDocumentPath('trip/notes.md'));
  await page(storedDocumentPath('trip/kept.md'));
  const notes = registry.idForPath(storedDocumentPath('trip/notes.md'));
  await deletePage(storedDocumentPath('trip/notes.md'));
  now += 1_000;

  const deleted = await registry.delete({
    scope: 'subtree',
    path: 'trip',
    attribution,
    permanent: true,
  });

  expect(deleted).toMatchObject({ ok: true });
  expect(await registry.listTrash()).toEqual([]);
  expect(await restore(`doc:${notes}:${T0}`)).toEqual({ ok: false, reason: 'not-found' });
  expect(registry.folderGraph().map((node) => node.path)).not.toContain('trip');
});

test('restores a page under the nearest live folder above 1029 deleted folders', async () => {
  const path = storedDocumentPath(`keep/remove/${'f/'.repeat(1028)}notes.md`);
  await page(path);
  await deletePage(path);
  const entryId = await trashOnly();
  now = T0 + 10;
  await deleteFolder('keep/remove');

  expect(await restore(entryId)).toMatchObject({ ok: true, restoredPath: 'keep/notes.md' });
  expect(registry.list()).toEqual(['keep/notes.md']);
});
