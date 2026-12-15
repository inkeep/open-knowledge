import { createHash, randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { CLOUD_TRASH_LIFETIME_MS } from '@inkeep/openknowledge-core';
import { TEXT_ASSET_CLASS } from '@inkeep/openknowledge-core/asset-type';
import { type DocumentPath, storedDocumentPath } from '@inkeep/openknowledge-core/document-path';
import type { AssetTombstone, DocTombstone } from '@inkeep/openknowledge-server/storage-runtime';
import { afterEach, expect, test } from 'vitest';
import { applyLocalBrainMigrations } from '../db/migrate.ts';
import { type NodeBrainDb, openNodeSqliteDb } from '../db/open.ts';
import { assetEtagOf } from './asset-records.ts';
import { createSqliteDocRegistry, type SqliteDocRegistry } from './registry.ts';

const attribution = { actor: 'tester', session: 'trash-lifetime-test', summary: undefined };
const T0 = 1_800_000_000_000;

const handles: { readonly db: NodeBrainDb; readonly directory: string }[] = [];
let now = T0;

afterEach(() => {
  for (const { db, directory } of handles.splice(0)) {
    db.close();
    rmSync(directory, { recursive: true, force: true });
  }
  now = T0;
});

async function open(options: { readonly cloud: boolean }): Promise<{
  readonly db: NodeBrainDb;
  readonly registry: SqliteDocRegistry;
}> {
  const directory = mkdtempSync(join(tmpdir(), 'ok-trash-lifetime-'));
  const db = openNodeSqliteDb(join(directory, 'project.sqlite'), { now: () => now });
  handles.push({ db, directory });
  await applyLocalBrainMigrations(db);
  const registry = await createSqliteDocRegistry({
    db,
    brainId: randomUUID(),
    ...(options.cloud ? { trashLifetimeMs: CLOUD_TRASH_LIFETIME_MS } : {}),
  });
  return { db, registry };
}

interface TrashColumns {
  readonly name: string;
  readonly deleted_at: number | null;
  readonly restorable_until: number | null;
}

async function rows(db: NodeBrainDb, table: 'docs' | 'folders' | 'assets') {
  return (
    await db.query<TrashColumns>(
      `SELECT name, deleted_at, restorable_until FROM ${table} ORDER BY name`,
    )
  ).rows;
}

async function upload(registry: SqliteDocRegistry, folder: string, filename: string) {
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
}

async function deleteDoc(
  registry: SqliteDocRegistry,
  target:
    | { readonly scope: 'doc'; readonly path: DocumentPath }
    | { readonly scope: 'subtree'; readonly path: string },
  permanent?: true,
): Promise<DocTombstone> {
  const result = await registry.delete({
    ...target,
    attribution,
    ...(permanent ? { permanent } : {}),
  });
  if (!result.ok || result.tombstone === undefined) throw new Error(`delete ${target.path} failed`);
  return result.tombstone;
}

async function deleteAsset(
  registry: SqliteDocRegistry,
  path: string,
  permanent?: true,
): Promise<AssetTombstone> {
  const result = await registry.deleteAssetRecord({
    path,
    attribution,
    ...(permanent ? { permanent } : {}),
  });
  if (!result.ok || result.tombstone === undefined) throw new Error(`delete ${path} failed`);
  return result.tombstone;
}

test('on Cloud, a page delete keeps the page restorable for the trash lifetime from its delete time', async () => {
  const { db, registry } = await open({ cloud: true });
  await registry.create(storedDocumentPath('plan.md'), attribution);
  now = T0 + 5;

  await deleteDoc(registry, { scope: 'doc', path: storedDocumentPath('plan.md') });

  expect(await rows(db, 'docs')).toEqual([
    { name: 'plan.md', deleted_at: T0 + 5, restorable_until: T0 + 5 + CLOUD_TRASH_LIFETIME_MS },
  ]);
});

test('on Cloud, a folder delete stamps the folder, its subfolders, pages and attachments with one lifetime', async () => {
  const { db, registry } = await open({ cloud: true });
  await registry.create(storedDocumentPath('trip/notes.md'), attribution);
  await registry.create(storedDocumentPath('trip/days/monday.md'), attribution);
  await upload(registry, 'trip', 'map.png');
  now = T0 + 7;

  const tombstone = await deleteDoc(registry, { scope: 'subtree', path: 'trip' });

  const until = tombstone.deletedAt + CLOUD_TRASH_LIFETIME_MS;
  const stamped = { deleted_at: tombstone.deletedAt, restorable_until: until };
  expect(await rows(db, 'docs')).toEqual([
    { name: 'monday.md', ...stamped },
    { name: 'notes.md', ...stamped },
  ]);
  expect(await rows(db, 'folders')).toEqual([
    { name: 'days', ...stamped },
    { name: 'trip', ...stamped },
  ]);
  expect(await rows(db, 'assets')).toEqual([{ name: 'map.png', ...stamped }]);
});

test('on Cloud, an attachment delete keeps it restorable for the trash lifetime', async () => {
  const { db, registry } = await open({ cloud: true });
  await upload(registry, '', 'map.png');
  now = T0 + 9;

  await deleteAsset(registry, 'map.png');

  expect(await rows(db, 'assets')).toEqual([
    { name: 'map.png', deleted_at: T0 + 9, restorable_until: T0 + 9 + CLOUD_TRASH_LIFETIME_MS },
  ]);
});

test('on Cloud, every delete into the trash answers when its entry expires, as its rows record it', async () => {
  const { db, registry } = await open({ cloud: true });
  await registry.create(storedDocumentPath('plan.md'), attribution);
  await registry.create(storedDocumentPath('trip/notes.md'), attribution);
  await upload(registry, '', 'map.png');
  now = T0 + 11;

  const page = await registry.delete({
    scope: 'doc',
    path: storedDocumentPath('plan.md'),
    attribution,
  });
  const folder = await registry.delete({ scope: 'subtree', path: 'trip', attribution });
  const attachment = await registry.deleteAssetRecord({ path: 'map.png', attribution });

  const recorded = async (table: 'docs' | 'folders' | 'assets', name: string) =>
    (await rows(db, table)).find((row) => row.name === name)?.restorable_until;
  expect(page.ok && page.trashEntryExpiresAt).toBe(await recorded('docs', 'plan.md'));
  expect(folder.ok && folder.trashEntryExpiresAt).toBe(await recorded('folders', 'trip'));
  expect(attachment.ok && attachment.trashEntryExpiresAt).toBe(await recorded('assets', 'map.png'));
  expect(page.ok && page.trashEntryExpiresAt).toBe(T0 + 11 + CLOUD_TRASH_LIFETIME_MS);
});

test('a permanent delete on Cloud answers no trash entry expiry', async () => {
  const { registry } = await open({ cloud: true });
  await registry.create(storedDocumentPath('plan.md'), attribution);

  const page = await registry.delete({
    scope: 'doc',
    path: storedDocumentPath('plan.md'),
    attribution,
    permanent: true,
  });

  expect(page.ok).toBe(true);
  expect(page.ok && page.trashEntryExpiresAt).toBeUndefined();
});

test('a permanent delete on Cloud leaves pages, folders and attachments outside the trash', async () => {
  const { db, registry } = await open({ cloud: true });
  await registry.create(storedDocumentPath('plan.md'), attribution);
  await registry.create(storedDocumentPath('trip/notes.md'), attribution);
  await upload(registry, '', 'map.png');

  await deleteDoc(registry, { scope: 'doc', path: storedDocumentPath('plan.md') }, true);
  await deleteDoc(registry, { scope: 'subtree', path: 'trip' }, true);
  await deleteAsset(registry, 'map.png', true);

  const untils = [
    ...(await rows(db, 'docs')),
    ...(await rows(db, 'folders')),
    ...(await rows(db, 'assets')),
  ].map((row) => [row.name, row.deleted_at !== null, row.restorable_until]);
  expect(untils).toEqual([
    ['notes.md', true, null],
    ['plan.md', true, null],
    ['trip', true, null],
    ['map.png', true, null],
  ]);
});

test('a local brain keeps no Cloud trash lifetime on any delete', async () => {
  const { db, registry } = await open({ cloud: false });
  await registry.create(storedDocumentPath('plan.md'), attribution);
  await registry.create(storedDocumentPath('trip/notes.md'), attribution);
  await upload(registry, '', 'map.png');

  await deleteDoc(registry, { scope: 'doc', path: storedDocumentPath('plan.md') });
  await deleteDoc(registry, { scope: 'subtree', path: 'trip' });
  await deleteAsset(registry, 'map.png');

  const untils = [
    ...(await rows(db, 'docs')),
    ...(await rows(db, 'folders')),
    ...(await rows(db, 'assets')),
  ].map((row) => [row.name, row.deleted_at !== null, row.restorable_until]);
  expect(untils).toEqual([
    ['notes.md', true, null],
    ['plan.md', true, null],
    ['trip', true, null],
    ['map.png', true, null],
  ]);
});

test('turning a stored file into a page leaves the replaced file outside the trash', async () => {
  const { db, registry } = await open({ cloud: true });
  const text = '{}';
  const created = await registry.createAsset({
    folder: '',
    filename: 'config.json',
    ext: TEXT_ASSET_CLASS,
    sha256: createHash('sha256').update(text).digest('hex'),
    byteLength: 2,
    contentType: 'text/plain; charset=utf-8',
    uploadedBy: 'tester',
    uploadedVia: attribution.session,
    now: new Date(now),
  });
  if (!created.ok) throw new Error(`config.json was not stored: ${created.reason}`);
  const record = registry.resolveAssetPath(created.record.path);
  if (record === undefined) throw new Error('config.json is not a live stored file');

  const swapped = await registry.swapAssetForDocument({
    path: 'config.json',
    expectedEtag: assetEtagOf(record),
    text,
    attribution,
  });

  expect(swapped).toMatchObject({ ok: true });
  expect(await rows(db, 'assets')).toEqual([
    { name: 'config.json', deleted_at: expect.any(Number), restorable_until: null },
  ]);
});

test('restoring a page, a folder or an attachment takes it out of the trash', async () => {
  const { db, registry } = await open({ cloud: true });
  await registry.create(storedDocumentPath('plan.md'), attribution);
  await registry.create(storedDocumentPath('trip/days/monday.md'), attribution);
  await upload(registry, 'trip', 'map.png');
  await upload(registry, '', 'logo.png');

  const page = await deleteDoc(registry, { scope: 'doc', path: storedDocumentPath('plan.md') });
  const folder = await deleteDoc(registry, { scope: 'subtree', path: 'trip' });
  const asset = await registry.deleteAssetRecord({ path: 'logo.png', attribution });
  if (!asset.ok || asset.trashEntryId === undefined) throw new Error('delete logo.png failed');
  expect(await registry.restoreDeleted({ tombstone: page, attribution })).toMatchObject({
    ok: true,
  });
  expect(await registry.restoreDeleted({ tombstone: folder, attribution })).toMatchObject({
    ok: true,
  });
  expect(
    await registry.restoreTrashEntry({ entryId: asset.trashEntryId, attribution }),
  ).toMatchObject({ ok: true });

  const live = { deleted_at: null, restorable_until: null };
  expect(await rows(db, 'docs')).toEqual([
    { name: 'monday.md', ...live },
    { name: 'plan.md', ...live },
  ]);
  expect(await rows(db, 'folders')).toEqual([
    { name: 'days', ...live },
    { name: 'trip', ...live },
  ]);
  expect(await rows(db, 'assets')).toEqual([
    { name: 'logo.png', ...live },
    { name: 'map.png', ...live },
  ]);
});
