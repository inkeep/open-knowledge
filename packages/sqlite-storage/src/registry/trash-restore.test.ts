import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { CLOUD_TRASH_LIFETIME_MS } from '@inkeep/openknowledge-core';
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

async function page(name: string, suffix: '.md' | '.mdx' = '.md'): Promise<void> {
  const created = await registry.create(name, suffix, attribution);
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

async function deletePage(name: string, permanent?: true): Promise<void> {
  const deleted = await registry.delete({
    scope: 'doc',
    name,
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
    await page('plan');
    const id = registry.idForName('plan');

    expect(await restore(`doc:${id}:${timestamp}`)).toEqual({ ok: false, reason: 'not-found' });
    expect(registry.idForName('plan')).toBe(id);
  },
);

test('a trashed page comes back at its path under the same id and leaves the trash', async () => {
  await page('notes/plan');
  const id = registry.idForName('notes/plan');
  await deletePage('notes/plan');
  const entryId = await trashOnly();

  expect(await restore(entryId)).toMatchObject({
    ok: true,
    state: 'restored',
    restoredPath: 'notes/plan.md',
    entry: { id: entryId, kind: 'file', path: 'notes/plan.md' },
    restoredDocs: [{ id, name: 'notes/plan' }],
  });
  expect(registry.idForName('notes/plan')).toBe(id);
  expect(await registry.listTrash()).toEqual([]);
});

test('a page whose name was taken comes back as the first free numbered name', async () => {
  await page('plan');
  await deletePage('plan');
  const entryId = await trashOnly();
  await page('plan');
  await page('plan-1', '.mdx');

  expect(await restore(entryId)).toMatchObject({ ok: true, restoredPath: 'plan-2.md' });
  expect([...registry.list()].sort()).toEqual(['plan', 'plan-1', 'plan-2']);
});

test('a page comes back numbered when a folder holds its file name', async () => {
  await page('plan');
  await deletePage('plan');
  const entryId = await trashOnly();
  expect(await registry.createFolder({ name: 'plan.md', attribution })).toEqual({ ok: true });

  expect(await restore(entryId)).toMatchObject({ ok: true, restoredPath: 'plan-1.md' });
});

test('a page refuses when every numbered name is taken, and changes nothing', async () => {
  await page('plan');
  await deletePage('plan');
  const entryId = await trashOnly();
  await page('plan');
  for (let n = 1; n <= 99; n += 1) await page(`plan-${n}`);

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
  await page('plan');
  await deletePage('plan');
  const entryId = await trashOnly();
  expect(await restore(entryId)).toMatchObject({ ok: true, state: 'restored' });
  const moved = await registry.rename({ scope: 'doc', from: 'plan', to: 'kept', attribution });
  expect(moved.ok).toBe(true);

  expect(await restore(entryId)).toMatchObject({
    ok: true,
    state: 'already-live',
    restoredPath: 'kept.md',
  });
});

test('an entry restored and deleted again is stale', async () => {
  await page('plan');
  await deletePage('plan');
  const first = await trashOnly();
  expect(await restore(first)).toMatchObject({ ok: true });
  now = T0 + 10;
  await deletePage('plan');

  expect(await restore(first)).toEqual({ ok: false, reason: 'stale' });
  expect(await registry.listTrash()).toHaveLength(1);
});

test('a permanent delete, an expired entry and an unknown or malformed id are not found', async () => {
  await page('gone');
  await page('old');
  const goneId = registry.idForName('gone');
  await deletePage('gone', true);
  await deletePage('old');
  const oldEntry = await trashOnly();
  now = T0 + CLOUD_TRASH_LIFETIME_MS;

  expect(await restore(`doc:${goneId}:${T0}`)).toEqual({ ok: false, reason: 'not-found' });
  expect(await restore(oldEntry)).toEqual({ ok: false, reason: 'not-found' });
  expect(await restore(`doc:${randomUUID()}:${T0}`)).toEqual({ ok: false, reason: 'not-found' });
  expect(await restore('not-an-entry')).toEqual({ ok: false, reason: 'not-found' });
  expect(registry.list()).toEqual([]);
});

async function deleteFolder(name: string): Promise<void> {
  const deleted = await registry.delete({ scope: 'subtree', name, attribution });
  if (!deleted.ok) throw new Error(`delete ${name} failed`);
}

test('a trashed folder comes back with everything deleted with it, under the same ids', async () => {
  await page('trip/notes');
  await page('trip/days/monday');
  const assetId = await upload('trip', 'map.png');
  const notes = registry.idForName('trip/notes');
  const monday = registry.idForName('trip/days/monday');
  await deleteFolder('trip');
  const entryId = await trashOnly();

  expect(await restore(entryId)).toMatchObject({
    ok: true,
    state: 'restored',
    restoredPath: 'trip',
    entry: { id: entryId, kind: 'folder', path: 'trip', fileCount: 3 },
    restoredDocs: [
      { id: monday, name: 'trip/days/monday' },
      { id: notes, name: 'trip/notes' },
    ],
  });
  expect([...registry.list()].sort()).toEqual(['trip/days/monday', 'trip/notes']);
  expect(registry.resolveAssetPath('trip/map.png')?.assetId).toBe(assetId);
  expect(await registry.listTrash()).toEqual([]);
});

test('an empty trashed folder comes back', async () => {
  expect(await registry.createFolder({ name: 'empty', attribution })).toEqual({ ok: true });
  await deleteFolder('empty');
  const entryId = await trashOnly();

  expect(await restore(entryId)).toMatchObject({ ok: true, restoredPath: 'empty' });
  expect(await registry.listTrash()).toEqual([]);
});

test('a folder restore leaves a page deleted before it in the trash', async () => {
  await page('trip/notes');
  await page('trip/plan');
  await deletePage('trip/plan');
  now = T0 + 10;
  await deleteFolder('trip');
  const folderEntry = (await registry.listTrash()).find((entry) => entry.kind === 'folder');
  if (folderEntry === undefined) throw new Error('no folder entry');

  expect(await restore(folderEntry.id)).toMatchObject({ ok: true, restoredPath: 'trip' });
  expect(registry.list()).toEqual(['trip/notes']);
  expect((await registry.listTrash()).map((entry) => entry.path)).toEqual(['trip/plan.md']);
});

test('a folder whose name a live folder took comes back numbered instead of merging', async () => {
  await page('trip/notes');
  await deleteFolder('trip');
  const entryId = await trashOnly();
  await page('trip/other');

  expect(await restore(entryId)).toMatchObject({ ok: true, restoredPath: 'trip-1' });
  expect([...registry.list()].sort()).toEqual(['trip-1/notes', 'trip/other']);
});

test('a skill folder whose name is taken is refused and changes nothing', async () => {
  await page('.agents/skills/tidy/SKILL');
  await deleteFolder('.agents/skills/tidy');
  const entryId = await trashOnly();
  await page('.agents/skills/tidy/SKILL');

  expect(await restore(entryId)).toEqual({ ok: false, reason: 'name-taken' });
  expect(registry.list()).toEqual(['.agents/skills/tidy/SKILL']);
  expect(await registry.listTrash()).toHaveLength(1);
});

async function deleteFolderAt(name: string): Promise<number> {
  const deleted = await registry.delete({ scope: 'subtree', name, attribution });
  if (!deleted.ok || deleted.tombstone === undefined) throw new Error(`delete ${name} failed`);
  return deleted.tombstone.deletedAt;
}

async function trashPaths(): Promise<string[]> {
  return (await registry.listTrash()).map((entry) => entry.path).sort();
}

test('an item deleted with its folder has no entry of its own: restoring it is not found, and the folder entry brings everything back', async () => {
  await page('trip/notes');
  await page('trip/plan');
  const mapId = await upload('trip', 'map.png');
  const notes = registry.idForName('trip/notes');
  const deletedAt = await deleteFolderAt('trip');
  const folderEntry = await trashOnly();

  expect(await restore(`doc:${notes}:${deletedAt}`)).toEqual({ ok: false, reason: 'not-found' });
  expect(await restore(`asset:${mapId}:${deletedAt}`)).toEqual({ ok: false, reason: 'not-found' });
  expect(registry.list()).toEqual([]);
  expect(await trashPaths()).toEqual(['trip']);

  expect(await restore(folderEntry)).toMatchObject({ ok: true, restoredPath: 'trip' });
  expect([...registry.list()].sort()).toEqual(['trip/notes', 'trip/plan']);
  expect(registry.resolveAssetPath('trip/map.png')?.assetId).toBe(mapId);
  expect(await registry.listTrash()).toEqual([]);
});

test('a page deleted before its folders comes back at the top level when every folder above it is in the trash, and the folders stay there', async () => {
  await page('a/b/page');
  await page('a/other');
  await deletePage('a/b/page');
  now = T0 + 10;
  await deleteFolderAt('a');
  const pageEntry = (await registry.listTrash()).find((entry) => entry.kind === 'file');
  if (pageEntry === undefined) throw new Error('no page entry');

  expect(await restore(pageEntry.id)).toMatchObject({ ok: true, restoredPath: 'page.md' });
  expect(registry.list()).toEqual(['page']);
  expect(await trashPaths()).toEqual(['a']);

  const folderEntry = await trashOnly();
  expect(await restore(folderEntry)).toMatchObject({ ok: true, restoredPath: 'a' });
  expect([...registry.list()].sort()).toEqual(['a/other', 'page']);
});

test('a folder entry comes back with the links that were deleted with it', async () => {
  await page('trip/notes');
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
  await page('a/b/inner');
  await page('a/other');
  const inner = registry.idForName('a/b/inner');
  await deleteFolderAt('a/b');
  now = T0 + 10;
  await deleteFolderAt('a');
  const childEntry = (await registry.listTrash()).find((entry) => entry.path === 'a/b');
  if (childEntry === undefined) throw new Error('no a/b entry');

  expect(await restore(childEntry.id)).toMatchObject({
    ok: true,
    state: 'restored',
    restoredPath: 'b',
    restoredDocs: [{ id: inner, name: 'b/inner' }],
  });
  expect(registry.list()).toEqual(['b/inner']);
  expect(
    (await registry.listTrash()).map(({ kind, path, fileCount }) => ({ kind, path, fileCount })),
  ).toEqual([{ kind: 'folder', path: 'a', fileCount: 1 }]);
});

test('a page whose folder is in the trash comes back in the nearest live folder above it, numbered if its name is taken', async () => {
  await page('home/trip/plan');
  await page('home/plan');
  await deletePage('home/trip/plan');
  now = T0 + 10;
  await deleteFolderAt('home/trip');
  const pageEntry = (await registry.listTrash()).find((entry) => entry.kind === 'file');
  if (pageEntry === undefined) throw new Error('no page entry');

  expect(await restore(pageEntry.id)).toMatchObject({ ok: true, restoredPath: 'home/plan-1.md' });
  expect([...registry.list()].sort()).toEqual(['home/plan', 'home/plan-1']);
  expect(await trashPaths()).toEqual(['home/trip']);
});

test('an item goes into a live folder that took its folder name, and the deleted folder stays in the trash', async () => {
  await page('trip/plan');
  await page('trip/notes');
  await deletePage('trip/plan');
  now = T0 + 10;
  await deleteFolderAt('trip');
  const pageEntry = (await registry.listTrash()).find((entry) => entry.kind === 'file');
  if (pageEntry === undefined) throw new Error('no page entry');
  await page('trip/fresh');

  expect(await restore(pageEntry.id)).toMatchObject({ ok: true, restoredPath: 'trip/plan.md' });
  expect([...registry.list()].sort()).toEqual(['trip/fresh', 'trip/plan']);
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
  await page('trip/notes');
  const notes = registry.idForName('trip/notes');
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
  await page('plan');
  await deletePage('plan');
  const entryId = await trashOnly();
  expect(await deleteForGood(entryId)).toMatchObject({ ok: true, state: 'deleted' });

  expect(await deleteForGood(entryId)).toMatchObject({
    ok: true,
    state: 'already-deleted',
    entry: { id: entryId, path: 'plan.md' },
  });
});

test('delete for good takes whole entries only, and refuses an entry restored since', async () => {
  await page('trip/notes');
  const notes = registry.idForName('trip/notes');
  const deletedAt = await deleteFolderAt('trip');
  const entryId = await trashOnly();

  expect(await deleteForGood(`doc:${notes}:${deletedAt}`)).toEqual({
    ok: false,
    reason: 'not-found',
  });
  expect(await restore(entryId)).toMatchObject({ ok: true });
  expect(await deleteForGood(entryId)).toEqual({ ok: false, reason: 'stale' });
  expect(await deleteForGood('not-an-entry')).toEqual({ ok: false, reason: 'not-found' });
  expect(registry.list()).toEqual(['trip/notes']);
});

test('a delete answers the trash entry it made, and a permanent delete answers none', async () => {
  await page('plan');
  await page('trip/notes');
  await upload('', 'map.png');
  await page('gone');

  const pageDelete = await registry.delete({ scope: 'doc', name: 'plan', attribution });
  const folderDelete = await registry.delete({ scope: 'subtree', name: 'trip', attribution });
  const assetDelete = await registry.deleteAssetRecord({ path: 'map.png', attribution });
  const permanent = await registry.delete({
    scope: 'doc',
    name: 'gone',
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
  await page('plan');
  await deletePage('plan');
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
  const created = await registry.create('cfg/gh/hosts.yml', '', attribution);
  if (!created.ok) throw new Error('create hosts.yml failed');
  await deletePage('cfg/gh/hosts.yml');
  const entryId = await trashOnly();
  await renameFolder('cfg', '.config');

  expect(await restore(entryId)).toEqual({ ok: false, reason: 'secret-path' });
  expect(registry.list()).toEqual([]);
});

test('deleting a folder entry for good also ends the entries deleted earlier inside it', async () => {
  await page('trip/notes');
  await page('trip/day/plan');
  await page('trip/kept');
  const notes = registry.idForName('trip/notes');
  await deletePage('trip/notes');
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
  await page('trip/notes');
  await page('trip/kept');
  const notes = registry.idForName('trip/notes');
  await deletePage('trip/notes');
  now += 1_000;

  const deleted = await registry.delete({
    scope: 'subtree',
    name: 'trip',
    attribution,
    permanent: true,
  });

  expect(deleted).toMatchObject({ ok: true });
  expect(await registry.listTrash()).toEqual([]);
  expect(await restore(`doc:${notes}:${T0}`)).toEqual({ ok: false, reason: 'not-found' });
  expect(registry.folderGraph().map((node) => node.path)).not.toContain('trip');
});
