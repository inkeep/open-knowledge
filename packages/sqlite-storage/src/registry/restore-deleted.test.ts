import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { storedDocumentPath } from '@inkeep/openknowledge-core/document-path';
import type { DocTombstone } from '@inkeep/openknowledge-server/storage-runtime';
import { afterEach, beforeEach, expect, test } from 'vitest';
import { applyLocalBrainMigrations } from '../db/migrate.ts';
import { type NodeBrainDb, openNodeSqliteDb } from '../db/open.ts';
import { SqliteNamespaceRepository } from '../namespace/repository.ts';
import { createSqliteDocRegistry, type SqliteDocRegistry } from './registry.ts';

const attribution = { actor: 'tester', session: 'restore-test', summary: undefined };

let directory: string;
let db: NodeBrainDb;
let registry: SqliteDocRegistry;
let repository: SqliteNamespaceRepository;
let brainId: string;
let clock: () => number;

beforeEach(async () => {
  directory = mkdtempSync(join(tmpdir(), 'ok-restore-deleted-'));
  clock = Date.now;
  db = openNodeSqliteDb(join(directory, 'project.sqlite'), { now: () => clock() });
  await applyLocalBrainMigrations(db);
  brainId = randomUUID();
  registry = await createSqliteDocRegistry({ db, brainId });
  repository = new SqliteNamespaceRepository(db, brainId);
});

afterEach(() => {
  db.close();
  rmSync(directory, { recursive: true, force: true });
});

async function deleteSubtree(name: string): Promise<DocTombstone> {
  const result = await registry.delete({ scope: 'subtree', path: name, attribution });
  if (!result.ok || result.tombstone === undefined) throw new Error(`delete ${name} failed`);
  return result.tombstone;
}

async function childNames(path: string): Promise<string[]> {
  const listing = await repository.listFiles({
    folder: path === '' ? null : { path },
    recursive: false,
  });
  return listing.rows.map((row) => row.path.slice(row.path.lastIndexOf('/') + 1)).sort();
}

test('restoring a deleted folder brings back its folders and pages under the same ids', async () => {
  await registry.create(storedDocumentPath('trip/notes.md'), attribution);
  await registry.create(storedDocumentPath('trip/days/monday.md'), attribution);
  await registry.create(storedDocumentPath('kept.md'), attribution);
  const notesId = registry.idForPath(storedDocumentPath('trip/notes.md'));
  const mondayId = registry.idForPath(storedDocumentPath('trip/days/monday.md'));

  const tombstone = await deleteSubtree('trip');
  expect(registry.list()).toEqual(['kept.md']);

  const restored = await registry.restoreDeleted({ tombstone, attribution });
  expect(restored).toEqual({
    ok: true,
    restored: [
      { id: mondayId, path: 'trip/days/monday.md' },
      { id: notesId, path: 'trip/notes.md' },
    ],
    state: 'restored',
  });
  expect([...registry.list()].sort()).toEqual(['kept.md', 'trip/days/monday.md', 'trip/notes.md']);
  expect(await childNames('')).toEqual(['kept.md', 'trip']);
  expect(await childNames('trip')).toEqual(['days', 'notes.md']);
  expect(await childNames('trip/days')).toEqual(['monday.md']);
});

test('a page deleted before its folder stays deleted when the folder comes back', async () => {
  await registry.create(storedDocumentPath('trip/notes.md'), attribution);
  await registry.create(storedDocumentPath('trip/draft.md'), attribution);
  await registry.create(storedDocumentPath('trip/days/monday.md'), attribution);
  await registry.create(storedDocumentPath('trip/days/tuesday.md'), attribution);
  clock = () => 1_800_000_000_000;
  const earlier = await registry.delete({
    scope: 'doc',
    path: storedDocumentPath('trip/draft.md'),
    attribution,
  });
  expect(earlier.ok).toBe(true);
  await deleteSubtree('trip/days');
  const tombstone = await deleteSubtree('trip');

  expect(await registry.restoreDeleted({ tombstone, attribution })).toMatchObject({
    ok: true,
    restored: [{ path: 'trip/notes.md' }],
  });
  expect(registry.list()).toEqual(['trip/notes.md']);
});

test('a subfolder deleted before its folder stays deleted when the folder comes back', async () => {
  await registry.create(storedDocumentPath('trip/notes.md'), attribution);
  await registry.create(storedDocumentPath('trip/days/monday.md'), attribution);
  clock = () => 1_800_000_000_000;
  await deleteSubtree('trip/days');
  const tombstone = await deleteSubtree('trip');

  expect(await registry.restoreDeleted({ tombstone, attribution })).toMatchObject({
    ok: true,
    restored: [{ path: 'trip/notes.md' }],
  });
  expect(registry.list()).toEqual(['trip/notes.md']);
  expect(await childNames('trip')).toEqual(['notes.md']);
});

test('an image deleted before its folder stays deleted when the folder comes back', async () => {
  await registry.create(storedDocumentPath('trip/notes.md'), attribution);
  const image = await registry.createAsset({
    folder: 'trip',
    filename: 'map.png',
    ext: '.png',
    sha256: 'ab'.repeat(32),
    byteLength: 3,
    contentType: 'image/png',
    uploadedBy: 'tester',
    uploadedVia: 'restore-test',
    now: new Date(10),
  });
  expect(image.ok).toBe(true);
  clock = () => 1_800_000_000_000;
  expect(await registry.deleteAssetRecord({ path: 'trip/map.png', attribution })).toMatchObject({
    ok: true,
  });
  const tombstone = await deleteSubtree('trip');

  expect(await registry.restoreDeleted({ tombstone, attribution })).toMatchObject({
    ok: true,
    restored: [{ path: 'trip/notes.md' }],
  });
  expect(await childNames('trip')).toEqual(['notes.md']);
});

test('a page restores beside a live page that shares its stem under another extension', async () => {
  await registry.create(storedDocumentPath('notes.md'), attribution);
  const deleted = await registry.delete({
    scope: 'doc',
    path: storedDocumentPath('notes.md'),
    attribution,
  });
  if (!deleted.ok || deleted.tombstone === undefined) throw new Error('delete failed');
  await registry.create(storedDocumentPath('notes.mdx'), attribution);

  expect(
    await registry.restoreDeleted({ tombstone: deleted.tombstone, attribution }),
  ).toMatchObject({
    ok: true,
    state: 'restored',
    restored: [{ path: 'notes.md' }],
  });
  expect([...registry.list()].sort()).toEqual(['notes.md', 'notes.mdx']);
});

test('a page restores alone and refuses when its folder is gone or its name is taken', async () => {
  await registry.create(storedDocumentPath('trip/notes.md'), attribution);
  const deleted = await registry.delete({
    scope: 'doc',
    path: storedDocumentPath('trip/notes.md'),
    attribution,
  });
  if (!deleted.ok || deleted.tombstone === undefined) throw new Error('delete failed');
  const page = deleted.tombstone;

  await registry.create(storedDocumentPath('trip/notes.md'), attribution);
  expect(await registry.restoreDeleted({ tombstone: page, attribution })).toEqual({
    ok: false,
    reason: 'duplicate',
  });

  const folder = await deleteSubtree('trip');
  expect(await registry.restoreDeleted({ tombstone: page, attribution })).toEqual({
    ok: false,
    reason: 'parent-deleted',
  });

  expect(await registry.restoreDeleted({ tombstone: folder, attribution })).toMatchObject({
    ok: true,
  });
  expect(registry.list()).toEqual(['trip/notes.md']);
});

test('a restore whose action authority is no longer current is refused and restores nothing', async () => {
  await registry.create(storedDocumentPath('trip/notes.md'), attribution);
  const tombstone = await deleteSubtree('trip');
  const revoked = {
    assertCurrent() {
      throw new Error('project access revoked');
    },
  };

  await expect(
    registry.restoreDeleted({ tombstone, attribution, authority: revoked }),
  ).rejects.toThrow('project access revoked');
  expect(registry.list()).toEqual([]);

  expect(await registry.restoreDeleted({ tombstone, attribution })).toMatchObject({
    ok: true,
    state: 'restored',
  });
  expect(registry.list()).toEqual(['trip/notes.md']);
});

test('a folder whose name was reused refuses until the name is free again', async () => {
  await registry.create(storedDocumentPath('trip/notes.md'), attribution);
  const tombstone = await deleteSubtree('trip');
  await registry.createFolder({ path: 'trip', attribution });
  expect(await registry.restoreDeleted({ tombstone, attribution })).toEqual({
    ok: false,
    reason: 'duplicate',
  });

  await deleteSubtree('trip');
  expect(await registry.restoreDeleted({ tombstone, attribution })).toMatchObject({
    ok: true,
    restored: [{ path: 'trip/notes.md' }],
  });
});

test('restoring again after a restore succeeds without a second event', async () => {
  await registry.create(storedDocumentPath('trip/notes.md'), attribution);
  await registry.create(storedDocumentPath('solo.md'), attribution);
  const folder = await deleteSubtree('trip');
  const deleted = await registry.delete({
    scope: 'doc',
    path: storedDocumentPath('solo.md'),
    attribution,
  });
  if (!deleted.ok || deleted.tombstone === undefined) throw new Error('delete failed');
  const page = deleted.tombstone;

  for (const tombstone of [folder, page]) {
    const first = await registry.restoreDeleted({ tombstone, attribution });
    expect(first).toMatchObject({ ok: true, state: 'restored' });
    expect(await registry.restoreDeleted({ tombstone, attribution })).toEqual({
      ...first,
      state: 'already-live',
    });
  }
  expect([...registry.list()].sort()).toEqual(['solo.md', 'trip/notes.md']);
  const events = await db.query<{ op: string }>(
    "SELECT op FROM catalog_events WHERE op = 'restore'",
  );
  expect(events.rows).toHaveLength(2);
});

test('a tombstone that a later delete replaced is stale, not missing', async () => {
  clock = () => 1_800_000_000_000;
  await registry.create(storedDocumentPath('trip/notes.md'), attribution);
  await registry.create(storedDocumentPath('solo.md'), attribution);
  const folder = await deleteSubtree('trip');
  const deleted = await registry.delete({
    scope: 'doc',
    path: storedDocumentPath('solo.md'),
    attribution,
  });
  if (!deleted.ok || deleted.tombstone === undefined) throw new Error('delete failed');
  const page = deleted.tombstone;
  await registry.restoreDeleted({ tombstone: folder, attribution });
  await registry.restoreDeleted({ tombstone: page, attribution });
  clock = () => 1_800_000_000_001;
  await deleteSubtree('trip');
  await registry.delete({ scope: 'doc', path: storedDocumentPath('solo.md'), attribution });

  for (const tombstone of [folder, page]) {
    expect(await registry.restoreDeleted({ tombstone, attribution })).toEqual({
      ok: false,
      reason: 'stale',
    });
  }
  expect(registry.list()).toEqual([]);
});

test('restores record a restore event naming the path', async () => {
  await registry.create(storedDocumentPath('trip/notes.md'), attribution);
  const tombstone = await deleteSubtree('trip');
  await registry.restoreDeleted({ tombstone, attribution });
  const events = await db.query<{ op: string; to_name: string | null }>(
    "SELECT op, to_name FROM catalog_events WHERE op = 'restore'",
  );
  expect(events.rows).toEqual([{ op: 'restore', to_name: 'trip' }]);
});
