import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { CLOUD_TRASH_LIFETIME_MS } from '@inkeep/openknowledge-core';
import type { DocumentPath } from '@inkeep/openknowledge-core/document-path';
import { storedDocumentPath } from '@inkeep/openknowledge-core/document-path';
import {
  namespaceCaseRanks,
  namespaceNaturalKey,
  namespaceSortExtension,
} from '@inkeep/openknowledge-core/namespace/order';
import { CLOUD_BRAIN_STORAGE_QUOTA } from '@inkeep/openknowledge-core/uploads';
import type { StoredFileRow } from '@inkeep/openknowledge-server/storage-runtime';
import { afterEach, beforeEach, describe, expect, test } from 'vitest';
import {
  createFileListing,
  createListingRevisionReader,
  type FileItemOptions,
  type FileListingQuery,
  fileItemsOf,
  type ListedFileEntry,
} from '../../../server/src/file-listing.ts';
import { applyLocalBrainMigrations } from '../db/migrate.ts';
import { type NodeBrainDb, openNodeSqliteDb } from '../db/open.ts';
import { insertUpdateFixture } from '../doclog/append.test-helper.ts';
import { createSqliteDocRegistry, type SqliteDocRegistry } from '../registry/registry.ts';
import { DirectoryNotFoundError, SqliteNamespaceRepository } from './repository.ts';
import { DOCUMENT_CONTENT_MODIFIED_RESOLUTION_MS } from './revisions.ts';

const attribution = { actor: 'tester', session: 'namespace-test', summary: undefined };

let directory: string;
let db: NodeBrainDb;
let registry: SqliteDocRegistry;
let repository: SqliteNamespaceRepository;
let brainId: string;
let statements: string[];

beforeEach(async () => {
  directory = mkdtempSync(join(tmpdir(), 'ok-namespace-repository-'));
  statements = [];
  db = openNodeSqliteDb(join(directory, 'project.sqlite'), {
    interceptor: (text) => statements.push(text),
  });
  await applyLocalBrainMigrations(db);
  brainId = randomUUID();
  registry = await createSqliteDocRegistry({
    db,
    brainId,
    trashLifetimeMs: CLOUD_TRASH_LIFETIME_MS,
  });
  repository = new SqliteNamespaceRepository(db, brainId, registry);
});

afterEach(() => {
  db.close();
  rmSync(directory, { recursive: true, force: true });
});

async function createDoc(path: DocumentPath): Promise<string> {
  const created = await registry.create(path, attribution);
  if (!created.ok) throw new Error(`doc setup failed: ${created.reason}`);
  return created.id;
}

async function createImage(folder: string, filename: string): Promise<string> {
  const asset = await registry.createAsset({
    folder,
    filename,
    ext: 'png',
    sha256: 'ab'.repeat(32),
    byteLength: 3,
    contentType: 'image/png',
    uploadedBy: 'tester',
    uploadedVia: 'namespace-test',
    now: new Date(10),
  });
  if (!asset.ok) throw new Error(`asset setup failed: ${asset.reason}`);
  return asset.record.assetId;
}

async function reserveHeldUpload(filename: string, declaredExt: string): Promise<string> {
  const assetId = randomUUID();
  const reserved = await registry.reserveUpload({
    assertCurrent() {},
    uploadId: randomUUID(),
    now: 10,
    expiresAt: 60_010,
    hardExpiresAt: 600_010,
    declaredSize: 7,
    declaredContentType: 'application/octet-stream',
    declaredExt,
    mode: 'single',
    partSize: 7,
    partCount: 1,
    uploadedBy: 'tester',
    uploadedVia: undefined,
    idempotencyKey: undefined,
    requestHash: randomUUID(),
    caps: { perMember: 64, perBrain: 512 },
    quota: { limitBytes: CLOUD_BRAIN_STORAGE_QUOTA.limitBytes },
    target: { kind: 'create', assetId, folder: '', filename, sha256Claim: undefined },
  });
  if (reserved.kind !== 'created') throw new Error(`upload setup failed: ${reserved.kind}`);
  return assetId;
}

async function link(path: string, target: string): Promise<string> {
  const created = await registry.createSymlink({ path, target, attribution });
  if (!created.ok) throw new Error(`link setup failed: ${created.reason}`);
  return created.record.symlinkId;
}

async function folderId(path: string): Promise<string> {
  const folder = await repository.fileAtPath('folder', path);
  if (folder?.kind !== 'folder') throw new Error(`no folder at ${path}`);
  return folder.id;
}

function paths(rows: readonly StoredFileRow[]): string[] {
  return rows.map((row) => row.path).sort();
}

function rowAt(rows: readonly StoredFileRow[], path: string): StoredFileRow {
  const row = rows.find((candidate) => candidate.path === path);
  if (row === undefined) throw new Error(`no row at ${path}`);
  return row;
}

async function rootRevision(): Promise<number> {
  return (await repository.listFiles({ folder: null, recursive: false })).folderRevision;
}

describe('SqliteNamespaceRepository', () => {
  test('lists the entries directly inside the brain root by default, one row per kind', async () => {
    await registry.createFolder({ path: 'guides', attribution });
    await registry.createFolder({ path: 'empty', attribution });
    const pageId = await createDoc(storedDocumentPath('guides/setup.md'));
    const introId = await createDoc(storedDocumentPath('intro.mdx'));
    const csvId = await createDoc(storedDocumentPath('data.csv'));
    const notesId = await createDoc(storedDocumentPath('notes.md'));
    const imageId = await createImage('', 'logo.png');
    const uploadingId = await reserveHeldUpload('clip.mp4', 'mp4');
    const linkId = await link('start.md', 'notes.md');

    const listing = await repository.listFiles({ folder: null, recursive: false });

    expect(listing).toMatchObject({ folderId: null, folderPath: '' });
    expect(paths(listing.rows)).toEqual([
      'clip.mp4',
      'data.csv',
      'empty',
      'guides',
      'intro.mdx',
      'logo.png',
      'notes.md',
      'start.md',
    ]);
    expect(rowAt(listing.rows, 'guides')).toMatchObject({ kind: 'folder', hasChildren: true });
    expect(rowAt(listing.rows, 'empty')).toMatchObject({ kind: 'folder', hasChildren: false });
    expect(rowAt(listing.rows, 'intro.mdx')).toMatchObject({
      kind: 'document',
      id: introId,
      executable: false,
    });
    expect(rowAt(listing.rows, 'notes.md')).toMatchObject({
      kind: 'document',
      id: notesId,
    });
    expect(rowAt(listing.rows, 'data.csv')).toMatchObject({
      kind: 'document',
      id: csvId,
    });
    expect(rowAt(listing.rows, 'logo.png')).toMatchObject({
      kind: 'asset',
      state: 'complete',
      id: imageId,
      size: 3,
      assetClass: 'png',
      contentType: 'image/png',
      sha256: 'ab'.repeat(32),
      etag: expect.stringMatching(/.+/),
      executable: false,
    });
    expect(rowAt(listing.rows, 'clip.mp4')).toMatchObject({
      kind: 'asset',
      state: 'uploading',
      id: uploadingId,
      size: 7,
      assetClass: 'mp4',
    });
    expect(rowAt(listing.rows, 'start.md')).toMatchObject({
      kind: 'symlink',
      id: linkId,
      linkTarget: 'notes.md',
      resolved: { kind: 'document', id: notesId },
    });
    expect(listing.rows.some((row) => row.id === pageId)).toBe(false);
  });

  test('lists an upload that ended before it completed as an asset in the unfinished state', async () => {
    const assetId = await reserveHeldUpload('clip.mp4', 'mp4');
    await db.query("UPDATE uploads SET state = 'unfinished' WHERE asset_id = ?", [assetId]);

    const listing = await repository.listFiles({ folder: null, recursive: false });

    expect(listing.rows).toEqual([
      expect.objectContaining({
        kind: 'asset',
        id: assetId,
        state: 'unfinished',
        path: 'clip.mp4',
      }),
    ]);
    expect(await repository.fileById('asset', assetId)).toMatchObject({ state: 'unfinished' });
  });

  test('keeps a folder with the root index key separate from the brain root', async () => {
    await db.query(
      `INSERT INTO folders(folder_id, brain_id, parent_folder_id, name)
       VALUES ('~root', ?, NULL, 'imported'), ('child', ?, '~root', 'nested')`,
      [brainId, brainId],
    );
    const imageId = await createImage('', 'inside.png');
    await db.query(`UPDATE assets SET parent_folder_id = '~root' WHERE asset_id = ?`, [imageId]);
    const root = await repository.listFiles({ folder: null, recursive: false });
    const folder = await repository.listFiles({ folder: { id: '~root' }, recursive: false });
    expect(paths(root.rows)).toEqual(['imported']);
    expect(paths(folder.rows)).toEqual(['imported/inside.png', 'imported/nested']);
    expect(await repository.fileAtPath('asset', 'imported/inside.png')).toMatchObject({
      id: imageId,
      path: 'imported/inside.png',
    });
    expect(await repository.fileAtPath('asset', 'inside.png')).toBeUndefined();
  });

  test('lists a folder by its ID or its path with the full paths of what it holds', async () => {
    await createDoc(storedDocumentPath('guides/deep/setup.md'));
    await createImage('guides/deep', 'map.png');
    await createDoc(storedDocumentPath('other/page.md'));
    const deep = await folderId('guides/deep');

    const byId = await repository.listFiles({ folder: { id: deep }, recursive: false });
    const byPath = await repository.listFiles({
      folder: { path: 'guides/deep' },
      recursive: false,
    });

    expect(byId).toMatchObject({ folderId: deep, folderPath: 'guides/deep' });
    expect(paths(byId.rows)).toEqual(['guides/deep/map.png', 'guides/deep/setup.md']);
    expect(rowAt(byId.rows, 'guides/deep/setup.md')).toMatchObject({
      kind: 'document',
    });
    expect(byPath).toEqual(byId);
  });

  test('refuses a folder that does not exist or was deleted', async () => {
    await registry.createFolder({ path: 'gone', attribution });
    const gone = await folderId('gone');
    await registry.delete({ scope: 'subtree', path: 'gone', attribution });

    for (const folder of [
      { id: gone },
      { id: `fld_${randomUUID()}` },
      { path: 'gone' },
      { path: 'never/there' },
    ])
      await expect(repository.listFiles({ folder, recursive: false })).rejects.toBeInstanceOf(
        DirectoryNotFoundError,
      );
  });

  test('lists everything under a folder when recursive, leaving out the folder itself and everything outside it', async () => {
    await createDoc(storedDocumentPath('guides/setup.md'));
    await createDoc(storedDocumentPath('guides/deep/notes.md'));
    await createImage('guides/deep', 'map.png');
    await link('guides/start.md', 'setup.md');
    await createDoc(storedDocumentPath('other/page.md'));
    await createDoc(storedDocumentPath('top.md'));

    const guides = await repository.listFiles({ folder: { path: 'guides' }, recursive: true });
    const root = await repository.listFiles({ folder: null, recursive: true });

    expect(paths(guides.rows)).toEqual([
      'guides/deep',
      'guides/deep/map.png',
      'guides/deep/notes.md',
      'guides/setup.md',
      'guides/start.md',
    ]);
    expect(rowAt(guides.rows, 'guides/deep/notes.md')).toMatchObject({
      kind: 'document',
    });
    expect(paths(root.rows)).toEqual([
      'guides',
      'guides/deep',
      'guides/deep/map.png',
      'guides/deep/notes.md',
      'guides/setup.md',
      'guides/start.md',
      'other',
      'other/page.md',
      'top.md',
    ]);
  });

  test('answers the folder revision with its rows, the one a revision read gives, and moves it when a child is added', async () => {
    await registry.createFolder({ path: 'guides', attribution });
    const guides = await folderId('guides');
    const before = await repository.listFiles({ folder: { id: guides }, recursive: false });
    expect((await repository.readRevisions([guides])).revisions).toEqual([before.folderRevision]);

    await createDoc(storedDocumentPath('guides/setup.md'));
    const after = await repository.listFiles({ folder: { id: guides }, recursive: false });

    expect(after.folderRevision).toBeGreaterThan(before.folderRevision);
    expect((await repository.readRevisions([guides])).revisions).toEqual([after.folderRevision]);
    expect(paths(after.rows)).toEqual(['guides/setup.md']);
  });

  test('reads folder revisions in request order and answers null for a deleted or unknown folder', async () => {
    await registry.createFolder({ path: 'kept', attribution });
    await registry.createFolder({ path: 'gone', attribution });
    const kept = await folderId('kept');
    const gone = await folderId('gone');
    const unknown = `fld_${randomUUID()}`;
    const before = await repository.readRevisions([gone, kept, unknown]);
    expect(before.revisions[0]).toEqual(expect.any(Number));
    expect(before.revisions[2]).toBeNull();

    await createDoc(storedDocumentPath('kept/page.md'));
    await registry.delete({ scope: 'subtree', path: 'gone', attribution });
    const after = await repository.readRevisions([gone, kept, unknown]);

    expect(after.revisions[0]).toBeNull();
    expect(after.revisions[1]).toBeGreaterThan(before.revisions[1] ?? Number.POSITIVE_INFINITY);
    expect(after.revisions[2]).toBeNull();
  });

  test('distinguishes a missing revision from a folder in another brain and preserves duplicates', async () => {
    await db.query("INSERT INTO brains(brain_id, name) VALUES ('other', 'other')");
    await db.query(
      `INSERT INTO folders(folder_id, brain_id, name)
       VALUES ('empty', ?, 'empty'), ('foreign', 'other', 'foreign')`,
      [brainId],
    );
    const { revisions } = await repository.readRevisions(['empty', 'foreign', 'empty']);
    expect(revisions).toEqual([0, null, 0]);
  });

  test('lists a folder reached through a link under its real path', async () => {
    await createDoc(storedDocumentPath('guides/setup.md'));
    const guides = await folderId('guides');
    await link('shortcut', 'guides');

    const listing = await repository.listFiles({ folder: { path: 'shortcut' }, recursive: false });

    expect(listing).toMatchObject({ folderId: guides, folderPath: 'guides' });
    expect(paths(listing.rows)).toEqual(['guides/setup.md']);
    expect(await repository.fileAtPath('folder', 'shortcut')).toMatchObject({
      kind: 'folder',
      id: guides,
      path: 'guides',
    });
  });

  test('reads a folder, asset and link by ID with their full paths, and nothing for another kind or a deleted entry', async () => {
    await registry.createFolder({ path: 'img', attribution });
    const img = await folderId('img');
    const imageId = await createImage('img', 'logo.png');
    const uploadingId = await reserveHeldUpload('clip.mp4', 'mp4');
    const linkId = await link('img/alias.png', 'logo.png');

    expect(await repository.fileById('folder', img)).toMatchObject({
      kind: 'folder',
      path: 'img',
      hasChildren: true,
    });
    expect(await repository.fileById('asset', imageId)).toMatchObject({
      kind: 'asset',
      state: 'complete',
      path: 'img/logo.png',
    });
    expect(await repository.fileById('asset', uploadingId)).toMatchObject({
      kind: 'asset',
      state: 'uploading',
      path: 'clip.mp4',
    });
    expect(await repository.fileById('symlink', linkId)).toMatchObject({
      kind: 'symlink',
      path: 'img/alias.png',
      linkTarget: 'logo.png',
      resolved: { kind: 'asset', id: imageId },
    });
    expect(await repository.fileById('folder', imageId)).toBeUndefined();
    expect(await repository.fileById('asset', img)).toBeUndefined();

    expect(await registry.deleteAssetRecord({ path: 'img/logo.png', attribution })).toMatchObject({
      ok: true,
    });
    expect(await repository.fileById('asset', imageId)).toBeUndefined();
  });

  test('reads a folder or an asset at a path, following a link to an asset, and nothing at the root or a document path', async () => {
    const imageId = await createImage('img', 'logo.png');
    await createDoc(storedDocumentPath('img/readme.md'));
    await link('logo-link.png', 'img/logo.png');
    await link('img/alias.png', 'logo.png');
    const uploadingId = await reserveHeldUpload('clip.mp4', 'mp4');

    expect(await repository.fileAtPath('folder', '')).toBeUndefined();
    expect(await repository.fileAtPath('folder', 'img')).toMatchObject({
      kind: 'folder',
      path: 'img',
    });
    expect(await repository.fileAtPath('asset', 'img/logo.png')).toMatchObject({
      kind: 'asset',
      id: imageId,
      path: 'img/logo.png',
    });
    expect(await repository.fileAtPath('asset', 'img/LOGO.png')).toMatchObject({ id: imageId });
    expect(await repository.fileAtPath('asset', 'logo-link.png')).toMatchObject({
      kind: 'asset',
      id: imageId,
      path: 'img/logo.png',
    });
    expect(await repository.fileAtPath('asset', 'img/ALIAS.png')).toMatchObject({
      kind: 'asset',
      id: imageId,
      path: 'img/logo.png',
    });
    expect(await repository.fileAtPath('asset', 'clip.mp4')).toMatchObject({
      id: uploadingId,
      state: 'uploading',
    });
    expect(await repository.fileAtPath('folder', 'img/readme.md')).toBeUndefined();
    expect(await repository.fileAtPath('asset', 'img/readme.md')).toBeUndefined();
    expect(await repository.fileAtPath('asset', 'img/missing.png')).toBeUndefined();
  });

  test('reads an asset at a path only in its own folder, matching its name in any case', async () => {
    const topId = await createImage('', 'top.png');
    const logoId = await createImage('img', 'logo.png');

    expect(await repository.fileAtPath('asset', 'top.png')).toMatchObject({
      kind: 'asset',
      state: 'complete',
      id: topId,
      path: 'top.png',
    });
    expect(await repository.fileAtPath('asset', 'TOP.png')).toMatchObject({ id: topId });
    expect(await repository.fileAtPath('asset', 'img/logo.png')).toMatchObject({ id: logoId });
    expect(await repository.fileAtPath('asset', 'missing.png')).toBeUndefined();
    expect(await repository.fileAtPath('asset', 'logo.png')).toBeUndefined();
    expect(await repository.fileAtPath('asset', 'img/top.png')).toBeUndefined();
  });

  test('reads nothing at the path of a deleted asset', async () => {
    const topId = await createImage('', 'top.png');
    const logoId = await createImage('img', 'logo.png');
    expect(await repository.fileAtPath('asset', 'top.png')).toMatchObject({ id: topId });
    expect(await repository.fileAtPath('asset', 'img/logo.png')).toMatchObject({ id: logoId });

    expect(await registry.deleteAssetRecord({ path: 'top.png', attribution })).toMatchObject({
      ok: true,
    });
    expect(await registry.deleteAssetRecord({ path: 'img/logo.png', attribution })).toMatchObject({
      ok: true,
    });

    expect(await repository.fileAtPath('asset', 'top.png')).toBeUndefined();
    expect(await repository.fileAtPath('asset', 'img/logo.png')).toBeUndefined();
  });

  test('resolves a working link to what it reaches and a broken link to null', async () => {
    const notesId = await createDoc(storedDocumentPath('notes.md'));
    await registry.createFolder({ path: 'guides', attribution });
    const guides = await folderId('guides');
    await link('start.md', 'notes.md');
    await link('later.md', 'not-yet.md');
    await link('shortcut', 'guides');

    const listing = await repository.listFiles({ folder: null, recursive: false });

    expect(rowAt(listing.rows, 'start.md')).toMatchObject({
      resolved: { kind: 'document', id: notesId },
    });
    expect(rowAt(listing.rows, 'shortcut')).toMatchObject({
      resolved: { kind: 'folder', id: guides },
    });
    expect(rowAt(listing.rows, 'later.md')).toMatchObject({ resolved: null });

    expect(
      await registry.delete({ scope: 'doc', path: storedDocumentPath('notes.md'), attribution }),
    ).toMatchObject({
      ok: true,
    });
    const afterDelete = await repository.listFiles({ folder: null, recursive: false });
    expect(rowAt(afterDelete.rows, 'start.md')).toMatchObject({ resolved: null });
  });

  test('answers the time each entry was added, as its record stores it', async () => {
    await registry.createFolder({ path: 'Folder2', attribution });
    await createDoc(storedDocumentPath('file2.md'));
    await createImage('', 'asset3.png');
    await reserveHeldUpload('clip.mp4', 'mp4');
    await link('alias.md', 'file2.md');
    const stored = [
      ['folders', 'Folder2', 1_700_000_000_002],
      ['docs', 'file2.md', 1_700_000_000_004],
      ['assets', 'asset3.png', 1_700_000_000_005],
      ['uploads', 'clip.mp4', 1_700_000_000_006],
      ['symlinks', 'alias.md', 1_700_000_000_007],
    ] as const;
    for (const [table, name, createdAt] of stored)
      await db.query(`UPDATE ${table} SET created_at = ? WHERE name = ?`, [createdAt, name]);

    const listing = await repository.listFiles({ folder: null, recursive: false });

    expect(
      Object.fromEntries(listing.rows.map((row) => [`${row.kind} ${row.path}`, row.createdAt])),
    ).toEqual({
      'folder Folder2': 1_700_000_000_002,
      'document file2.md': 1_700_000_000_004,
      'asset asset3.png': 1_700_000_000_005,
      'asset clip.mp4': 1_700_000_000_006,
      'symlink alias.md': 1_700_000_000_007,
    });
  });

  test('keeps the time an entry was added when it is renamed or moved', async () => {
    await registry.createFolder({ path: 'Folder2', attribution });
    await createDoc(storedDocumentPath('file2.md'));
    await createImage('', 'asset3.png');
    await db.query('UPDATE docs SET created_at = ? WHERE name = ?', [
      1_700_000_000_010,
      'file2.md',
    ]);
    await db.query('UPDATE assets SET created_at = ? WHERE name = ?', [
      1_700_000_000_011,
      'asset3.png',
    ]);
    expect(
      await registry.rename({
        scope: 'doc',
        from: storedDocumentPath('file2.md'),
        to: storedDocumentPath('Folder2/notes.md'),
        attribution,
      }),
    ).toMatchObject({ ok: true });
    expect(
      await registry.renameAssetRecord({
        fromPath: 'asset3.png',
        toPath: 'Folder2/diagram.png',
        attribution,
      }),
    ).toMatchObject({ ok: true });

    const listing = await repository.listFiles({ folder: { path: 'Folder2' }, recursive: false });

    expect(
      listing.rows
        .map((row) => [row.path, row.createdAt])
        .sort(([a], [b]) => String(a).localeCompare(String(b))),
    ).toEqual([
      ['Folder2/diagram.png', 1_700_000_000_011],
      ['Folder2/notes.md', 1_700_000_000_010],
    ]);
  });

  test('answers the durable content-modified time of a document as its update time', async () => {
    const old = await createDoc(storedDocumentPath('old.md'));
    const row = (
      await db.query<{ current_epoch: string; content_modified_at: number }>(
        'SELECT current_epoch, content_modified_at FROM docs WHERE doc_id = ?',
        [old],
      )
    ).rows[0];
    if (row === undefined) throw new Error('doc state missing');
    const edited = Number(row.content_modified_at) + 60_000;
    await db.transaction((tx) =>
      insertUpdateFixture(tx, {
        docId: old,
        epoch: row.current_epoch,
        seq: 1,
        bytes: new Uint8Array([1]),
        principal: 'tester',
        session: 'namespace-test',
        brainId,
        actorTimestamp: edited,
      }),
    );

    const listing = await repository.listFiles({ folder: null, recursive: false });

    expect(rowAt(listing.rows, 'old.md')).toMatchObject({ updatedAt: edited });
  });

  test('coalesces content-modified revision bumps inside the resolution window', async () => {
    const created = await createDoc(storedDocumentPath('busy.md'));
    const state = async () =>
      (
        await db.query<{ current_epoch: string; content_modified_at: number }>(
          'SELECT current_epoch, content_modified_at FROM docs WHERE doc_id = ?',
          [created],
        )
      ).rows[0];
    const append = async (seq: number, actorTimestamp: number) => {
      const row = await state();
      if (row === undefined) throw new Error('doc state missing');
      await db.transaction((tx) =>
        insertUpdateFixture(tx, {
          docId: created,
          epoch: row.current_epoch,
          seq,
          bytes: new Uint8Array([seq]),
          principal: 'tester',
          session: 'namespace-test',
          brainId,
          actorTimestamp,
        }),
      );
    };
    const start = (await state())?.content_modified_at ?? 0;
    const before = await rootRevision();
    await append(1, start + DOCUMENT_CONTENT_MODIFIED_RESOLUTION_MS - 1);
    expect(await rootRevision()).toBe(before);
    await append(2, start + DOCUMENT_CONTENT_MODIFIED_RESOLUTION_MS);
    expect(await rootRevision()).toBe(before + 1);
    expect((await state())?.content_modified_at).toBe(
      start + DOCUMENT_CONTENT_MODIFIED_RESOLUTION_MS,
    );
  });

  test('resolves each folder path segment through the live sibling-name index', async () => {
    await registry.createFolder({ path: 'outer', attribution });
    await registry.createFolder({ path: 'outer/inner', attribution });
    statements.length = 0;
    await repository.listFiles({ folder: { path: 'outer/inner' }, recursive: false });
    const lookups = [
      ...new Set(statements.filter((text) => text.includes('SELECT folder_id FROM folders'))),
    ];
    expect(lookups).toHaveLength(1);
    const plan = await db.query<{ detail: string }>(`EXPLAIN QUERY PLAN ${lookups[0]}`, [
      brainId,
      '~root',
      null,
      'outer',
    ]);
    expect(plan.rows.map((row) => row.detail).join('\n')).toContain(
      'USING INDEX folders_brain_parent_name_live_unique',
    );
  });

  test('looks up a file by path through the sibling-name index of each table in a folder of many entries, with or without planner statistics', async () => {
    for (let n = 0; n < 16; n += 1) {
      await createImage('', `top-${n}.png`);
      await link(`top-link-${n}.png`, `top-${n}.png`);
      await reserveHeldUpload(`clip-${n}.mp4`, 'mp4');
    }
    const plans = async () => {
      statements.length = 0;
      expect(await repository.fileAtPath('asset', 'missing.png')).toBeUndefined();
      const lookups = statements.filter((text) =>
        /FROM (assets|uploads|symlinks) WHERE/.test(text),
      );
      return Promise.all(
        lookups.map(async (text) =>
          (
            await db.query<{ detail: string }>(`EXPLAIN QUERY PLAN ${text}`, [
              brainId,
              '~root',
              null,
              'missing.png',
            ])
          ).rows.map((row) => row.detail),
        ),
      );
    };
    const indexed = [
      [
        'SEARCH assets USING INDEX assets_brain_parent_name_fold_live_unique (brain_id=? AND <expr>=? AND name_fold=?)',
      ],
      [
        'SEARCH uploads USING INDEX uploads_brain_parent_name_fold_held_unique (brain_id=? AND <expr>=? AND name_fold=?)',
      ],
      [
        'SEARCH symlinks USING INDEX symlinks_brain_parent_name_fold_live_unique (brain_id=? AND <expr>=? AND name_fold=?)',
      ],
    ];

    expect(await plans()).toEqual(indexed);
    await db.query('ANALYZE');
    expect(await plans()).toEqual(indexed);
  });

  test('lists entries under their current names after a rename, a restore and a held upload', async () => {
    await createImage('', 'report.pdf');
    await createDoc(storedDocumentPath('zeta.txt'));
    await createImage('', 'image.bmp');
    expect(
      await registry.renameAssetRecord({
        fromPath: 'report.pdf',
        toPath: 'report.zip',
        attribution,
      }),
    ).toMatchObject({ ok: true });
    expect(
      await registry.rename({
        scope: 'doc',
        from: storedDocumentPath('zeta.txt'),
        to: storedDocumentPath('zeta.json'),
        attribution,
      }),
    ).toMatchObject({ ok: true });
    const deleted = await registry.deleteAssetRecord({ path: 'image.bmp', attribution });
    if (!deleted.ok || deleted.trashEntryId === undefined) throw new Error('delete setup failed');
    expect(paths((await repository.listFiles({ folder: null, recursive: false })).rows)).toEqual([
      'report.zip',
      'zeta.json',
    ]);
    expect(
      await registry.restoreTrashEntry({ entryId: deleted.trashEntryId, attribution }),
    ).toMatchObject({ ok: true });
    await reserveHeldUpload('clip.mp4', 'mp4');

    expect(paths((await repository.listFiles({ folder: null, recursive: false })).rows)).toEqual([
      'clip.mp4',
      'image.bmp',
      'report.zip',
      'zeta.json',
    ]);
  });

  test('moving a document advances both folder revisions and keeps its ID', async () => {
    await registry.createFolder({ path: 'from', attribution });
    await registry.createFolder({ path: 'to', attribution });
    const created = await createDoc(storedDocumentPath('from/page.md'));
    const fromId = await folderId('from');
    const toId = await folderId('to');
    const list = (id: string) => repository.listFiles({ folder: { id }, recursive: false });
    const beforeFrom = await list(fromId);
    const beforeTo = await list(toId);

    await registry.rename({
      scope: 'doc',
      from: storedDocumentPath('from/page.md'),
      to: storedDocumentPath('to/page.md'),
      attribution,
    });
    const afterFrom = await list(fromId);
    const afterTo = await list(toId);

    expect(afterFrom.rows).toEqual([]);
    expect(afterTo.rows).toEqual([
      expect.objectContaining({ kind: 'document', id: created, path: 'to/page.md' }),
    ]);
    expect(afterFrom.folderRevision).toBeGreaterThan(beforeFrom.folderRevision);
    expect(afterTo.folderRevision).toBeGreaterThan(beforeTo.folderRevision);
  });

  test('an exec move, copy and delete of an asset advance the folder revisions a listing is bound to', async () => {
    await registry.createFolder({ path: 'from', attribution });
    await registry.createFolder({ path: 'to', attribution });
    const assetId = await createImage('from', 'logo.png');
    const fromId = await folderId('from');
    const toId = await folderId('to');
    const list = async (id: string) =>
      paths((await repository.listFiles({ folder: { id }, recursive: false })).rows);
    const commit = (request: Partial<Parameters<SqliteDocRegistry['runExecCommit']>[1]>) =>
      registry.runExecCommit(
        async (plan) => {
          if (!plan.ok) throw new Error(`exec plan refused: ${plan.reason}`);
          await db.transaction((conn) => plan.sql(conn as never));
          plan.settle();
        },
        {
          deletedDocs: [],
          deletedFolders: [],
          renamedDocs: [],
          createdFolders: [],
          createdDocs: [],
          createdAssets: [],
          attribution,
          ...request,
        },
      );

    const beforeMove = await repository.readRevisions([fromId, toId]);
    await commit({ renamedAssets: [{ from: 'from/logo.png', to: 'to/logo.png' }] });
    const afterMove = await repository.readRevisions([fromId, toId]);
    expect(await list(fromId)).toEqual([]);
    expect(await repository.fileById('asset', assetId)).toMatchObject({ path: 'to/logo.png' });
    expect(afterMove.revisions[0]).toBeGreaterThan(beforeMove.revisions[0] ?? Number.NaN);
    expect(afterMove.revisions[1]).toBeGreaterThan(beforeMove.revisions[1] ?? Number.NaN);

    await commit({ createdAssets: [{ from: 'to/logo.png', to: 'to/copy.png' }] });
    const afterCopy = await repository.readRevisions([toId]);
    expect(await list(toId)).toEqual(['to/copy.png', 'to/logo.png']);
    expect(afterCopy.revisions[0]).toBeGreaterThan(afterMove.revisions[1] ?? Number.NaN);

    await commit({ deletedAssets: ['to/copy.png'] });
    const afterDelete = await repository.readRevisions([toId]);
    expect(await list(toId)).toEqual(['to/logo.png']);
    expect(afterDelete.revisions[0]).toBeGreaterThan(afterCopy.revisions[0] ?? Number.NaN);
  });

  test.each(['.cursor/skills/target', 'custom/target', 'docs'])(
    'native skill companion copies and renames preserve opaque markdown only within verified skills: %s',
    async (targetRoot) => {
      const sourceRoot = '.agents/skills/source';
      await registry.create(storedDocumentPath(`${sourceRoot}/SKILL.md`), attribution);
      const asset = await registry.createAsset({
        folder: `${sourceRoot}/references`,
        filename: 'raw.md',
        ext: 'skillfile',
        sha256: 'cd'.repeat(32),
        byteLength: 3,
        contentType: 'application/octet-stream',
        uploadedBy: 'tester',
        uploadedVia: 'namespace-test',
        now: new Date(10),
      });
      if (!asset.ok) throw new Error(`asset setup failed: ${asset.reason}`);
      const commit = (request: Partial<Parameters<SqliteDocRegistry['runExecCommit']>[1]>) =>
        registry.runExecCommit(
          async (plan) => {
            if (!plan.ok) return plan;
            await db.transaction((conn) => plan.sql(conn as never));
            plan.settle();
            return { ok: true };
          },
          {
            deletedDocs: [],
            deletedFolders: [],
            renamedDocs: [],
            createdFolders: [],
            createdDocs: [],
            createdAssets: [],
            attribution,
            ...request,
          },
        );
      const from = `${sourceRoot}/references/raw.md`;
      const to = `${targetRoot}/references/raw.md`;
      expect(await commit({ createdAssets: [{ from, to }] })).toMatchObject({
        ok: false,
        reason: 'page-extension',
      });
      expect(
        await commit({
          createdDocs: [storedDocumentPath(`${targetRoot}/SKILL.md`)],
          createdAssets: [{ from, to }],
        }),
      ).toEqual({ ok: true });
      const copied = await db.query<{ ext: string; sha256: string; byte_length: number }>(
        "SELECT ext, sha256, byte_length FROM assets WHERE name = 'raw.md' AND deleted_at IS NULL",
      );
      expect(copied.rows).toHaveLength(2);
      expect(
        copied.rows.every(
          (row) =>
            row.ext === 'skillfile' && row.sha256 === 'cd'.repeat(32) && row.byte_length === 3,
        ),
      ).toBe(true);
      expect(
        await commit({ renamedAssets: [{ from: to, to: `${targetRoot}/references/moved.mdx` }] }),
      ).toEqual({ ok: true });
      for (const destination of ['outside/raw.md', `${targetRoot}/SKILL.md`]) {
        expect(await commit({ createdAssets: [{ from, to: destination }] })).toMatchObject({
          ok: false,
          reason: 'page-extension',
        });
      }
      expect(
        await commit({
          deletedDocs: [storedDocumentPath(`${targetRoot}/SKILL.md`)],
          createdAssets: [{ from, to }],
        }),
      ).toMatchObject({ ok: false, reason: 'page-extension' });
      const ordinary = await registry.createAsset({
        folder: sourceRoot,
        filename: 'ordinary.png',
        ext: 'png',
        sha256: 'ab'.repeat(32),
        byteLength: 3,
        contentType: 'image/png',
        uploadedBy: 'tester',
        uploadedVia: 'namespace-test',
        now: new Date(10),
      });
      expect(ordinary.ok).toBe(true);
      expect(
        await commit({ createdAssets: [{ from: `${sourceRoot}/ordinary.png`, to }] }),
      ).toMatchObject({ ok: false, reason: 'page-extension' });
    },
  );

  test('a folder import keeps a text-named script inside a verified skill as a skill file', async () => {
    await registry.create(storedDocumentPath('.agents/skills/example/SKILL.md'), attribution);
    const importAt = (path: string, ext: string) =>
      registry.runExecCommit(
        async (plan) => {
          if (!plan.ok) return plan;
          await db.transaction((conn) => plan.sql(conn as never));
          plan.settle();
          return { ok: true };
        },
        {
          deletedDocs: [],
          deletedFolders: [],
          renamedDocs: [],
          createdFolders: [],
          createdDocs: [],
          createdAssets: [],
          importedAssets: [
            {
              path,
              sha256: 'cd'.repeat(32),
              ext,
              byteLength: 3,
              contentType: 'application/octet-stream',
            },
          ],
          attribution,
        },
      );

    expect(await importAt('.agents/skills/example/scripts/helper.py', 'skillfile')).toEqual({
      ok: true,
    });
    expect(registry.resolveAssetPath('.agents/skills/example/scripts/helper.py')).toBeDefined();
    expect(await importAt('outside/helper.py', 'skillfile')).toMatchObject({
      ok: false,
      reason: 'page-extension',
    });
    expect(await importAt('.agents/skills/example/scripts/other.py', 'text')).toMatchObject({
      ok: false,
      reason: 'page-extension',
    });
  });
});

function byFullPath(query: FileListingQuery) {
  const scalar = (a: string | number, b: string | number) => (a < b ? -1 : a > b ? 1 : 0);
  const bytes = (a: string, b: string) => Buffer.compare(Buffer.from(a), Buffer.from(b));
  const key = (item: ListedFileEntry) => {
    const name = item.path.slice(item.path.lastIndexOf('/') + 1);
    const ranks = namespaceCaseRanks(name);
    const primary =
      query.sortBy === 'size'
        ? 'size' in item
          ? item.size
          : undefined
        : query.sortBy === 'updatedAt'
          ? Date.parse(item.updatedAt)
          : query.sortBy === 'extension'
            ? namespaceSortExtension(name).toLowerCase()
            : 0;
    return {
      group:
        query.group === 'none'
          ? 0
          : Number((item.kind === 'folder') !== (query.group === 'folders')),
      primary,
      name,
      rank:
        query.nameOrder === 'upper'
          ? ranks.upperRank
          : query.nameOrder === 'lower'
            ? ranks.lowerRank
            : 0,
    };
  };
  return (a: ListedFileEntry, b: ListedFileEntry) => {
    const x = key(a);
    const y = key(b);
    return (
      x.group - y.group ||
      Number(x.primary === undefined) - Number(y.primary === undefined) ||
      (query.sortOrder === 'asc' ? 1 : -1) *
        (scalar(x.primary ?? 0, y.primary ?? 0) ||
          x.rank - y.rank ||
          (query.nameOrder === 'unicode'
            ? 0
            : Buffer.compare(namespaceNaturalKey(x.name), namespaceNaturalKey(y.name))) ||
          bytes(x.name, y.name) ||
          bytes(a.path, b.path) ||
          scalar(a.id, b.id))
    );
  };
}

const recursiveQuery: FileListingQuery = {
  folder: null,
  recursive: true,
  sortBy: 'name',
  group: 'none',
  nameOrder: 'natural',
  sortOrder: 'asc',
  limit: 3,
  cursor: undefined,
  kinds: undefined,
  ifNoneMatch: undefined,
  includeDownloadLink: false,
  includeTotalCount: true,
};

test('every recursive page matches full path byte order at root, by ID and through a link', async () => {
  await registry.createFolder({ path: 'tree', attribution });
  await link('shortcut', 'tree');
  await createImage('tree', 'File10.png');
  await createImage('tree', 'file2.png');
  await createDoc(storedDocumentPath('tree/b.md'));
  await reserveHeldUpload('clip.mp4', 'mp4');
  const tree = await folderId('tree');
  const siblings = ['a', 'a-b', 'a.md', 'a0', 'é', 'e\u0301', '�', '😀', '𝔸'];
  await db.transaction((tx) => {
    function insert(id: string, parent: string | null, name: string) {
      tx.query(
        'INSERT INTO folders(folder_id,brain_id,parent_folder_id,name,created_at,content_modified_at) VALUES(?,?,?,?,1,1)',
        [id, brainId, parent, name],
      );
    }
    for (const name of siblings) {
      insert(name, tree, name);
      insert(`child-${name}`, name, 'x');
    }
    insert('inner', 'a', 'b');
    insert('deep', 'inner', 'x');
    insert('~root', null, 'imported');
    insert('nested', '~root', 'nested');
    tx.query(
      "INSERT INTO docs(doc_id,brain_id,parent_folder_id,name,current_epoch,created_at) VALUES('0',?,?,'a','epoch',1)",
      [brainId, tree],
    );
  });
  const options: FileItemOptions = {
    pageExists: () => false,
    stats: {
      statStoredHeads: async (paths) =>
        new Map(paths.map((path) => [path, { size: 5, modifiedAt: 1 }])),
    },
  };
  const listing = createFileListing({
    ...options,
    namespace: repository,
    revision: createListingRevisionReader(() => 'r'),
  });
  const listed = (await repository.listFiles({ folder: null, recursive: true })).rows;
  const all = (await fileItemsOf(options, listed, false)).map((item, i) => {
    const row = listed[i];
    return 'historyBytes' in row ? { ...item, historyBytes: row.historyBytes } : item;
  });
  expect(all.filter((item) => item.path === 'tree/a')).toHaveLength(2);
  expect(all.map((item) => item.path)).toContain('imported/nested');
  for (const folder of [null, { id: tree }, { path: 'shortcut' }]) {
    const scoped = all.filter((item) => folder === null || item.path.startsWith('tree/'));
    for (const sortBy of ['name', 'extension', 'size', 'updatedAt'] as const)
      for (const group of ['none', 'files', 'folders'] as const)
        for (const nameOrder of ['natural', 'upper', 'lower', 'unicode'] as const)
          for (const sortOrder of ['asc', 'desc'] as const) {
            const query = { ...recursiveQuery, folder, sortBy, group, nameOrder, sortOrder };
            const expected = scoped.toSorted(byFullPath(query));
            let cursor: string | undefined;
            for (let offset = 0; offset < expected.length; offset += query.limit) {
              const result = await listing.list({ ...query, cursor });
              if (result.kind !== 'page') throw new Error('expected a page');
              expect(result.page.items, JSON.stringify(query)).toEqual(
                expected.slice(offset, offset + query.limit),
              );
              expect(result.page.totalCount).toBe(expected.length);
              expect(result.page.folderRevision).toBeNull();
              expect(result.page.nextCursor === null).toBe(offset + query.limit >= expected.length);
              cursor = result.page.nextCursor ?? undefined;
            }
          }
  }
});

test('walks 2048 levels through filtered folders and omits disconnected branches', async () => {
  await db.transaction((tx) => {
    let parent: string | null = null;
    for (let i = 0; i < 2048; i++) {
      tx.query("INSERT INTO folders(folder_id,brain_id,parent_folder_id,name) VALUES(?,?,?,'a')", [
        String(i),
        brainId,
        parent,
      ]);
      parent = String(i);
    }
    tx.query(
      "INSERT INTO folders(folder_id,brain_id,name) VALUES('cycle',?,'loop'),('gone',?,'removed')",
      [brainId, brainId],
    );
    tx.query("UPDATE folders SET parent_folder_id='cycle' WHERE folder_id='cycle'");
    tx.query("UPDATE folders SET deleted_at=1 WHERE folder_id='gone'");
    for (const id of [parent, 'cycle', 'gone']) {
      tx.query(
        "INSERT INTO docs(doc_id,brain_id,parent_folder_id,name,current_epoch) VALUES(?,?,?,'x','e')",
        [`doc${id}`, brainId, id],
      );
    }
  });
  const listing = createFileListing({ namespace: repository, pageExists: () => false });
  const answer = await listing.list({ ...recursiveQuery, kinds: ['document'] });
  expect(answer).toMatchObject({
    kind: 'page',
    page: { items: [{ path: `${'a/'.repeat(2048)}x` }], totalCount: 1, nextCursor: null },
  });
});

test('resolves only page links and reuses one scan for concurrent selectors of the same folder', async () => {
  await createDoc(storedDocumentPath('notes/a.md'));
  await link('notes/b.md', 'a.md');
  await link('notes/c.md', 'a.md');
  await link('alias', 'notes');
  const id = await folderId('notes');
  const resolved: string[] = [];
  const namespace = new SqliteNamespaceRepository(db, brainId, {
    symlinkResolution(path) {
      resolved.push(path);
      return registry.symlinkResolution(path);
    },
  });
  const listing = createFileListing({
    namespace,
    pageExists: () => false,
    revision: createListingRevisionReader(() => '1'),
  });
  const query = { ...recursiveQuery, limit: 1 };
  statements.length = 0;
  const [first, last] = await Promise.all([
    listing.list({ ...query, folder: { id } }),
    listing.list({ ...query, folder: { path: 'alias' }, sortOrder: 'desc' }),
  ]);
  expect(first).toMatchObject({ page: { items: [{ path: 'notes/a.md' }] } });
  expect(last).toMatchObject({
    page: { items: [{ path: 'notes/c.md', resolved: { kind: 'document' } }] },
  });
  expect(resolved).toEqual(['notes/c.md']);
  expect(statements.filter((sql) => /FROM docs\b/.test(sql))).toHaveLength(1);
});

test('a child of the literal root-key folder cannot be selected as a root folder', async () => {
  await db.query(
    `INSERT INTO folders(folder_id, brain_id, parent_folder_id, name)
     VALUES ('~root', ?, NULL, 'imported'), ('sub', ?, '~root', 'nested'), ('leaf', ?, 'sub', 'file')`,
    [brainId, brainId, brainId],
  );
  await db.query(
    `INSERT INTO symlinks(symlink_id, brain_id, parent_folder_id, name, name_fold, target, target_kind)
     VALUES ('shortcut', ?, '~root', 'shortcut', 'shortcut', 'imported/nested', 'folder')`,
    [brainId],
  );
  const listing = createFileListing({ namespace: repository, pageExists: () => false });
  const byPath = (path: string) => listing.list({ ...recursiveQuery, folder: { path } });
  expect(await byPath('imported/nested')).toMatchObject({
    page: { items: [{ path: 'imported/nested/file' }] },
  });
  expect(
    await listing.list({ ...recursiveQuery, folder: { path: 'imported' }, kinds: ['symlink'] }),
  ).toMatchObject({
    page: { items: [{ path: 'imported/shortcut', linkTarget: 'imported/nested' }] },
  });
  await expect(byPath('nested')).rejects.toThrow(DirectoryNotFoundError);
  await expect(byPath('shortcut')).rejects.toThrow(DirectoryNotFoundError);
});

test('a snapshot continuation serves each document and link as it stood when the snapshot was taken', async () => {
  await createDoc(storedDocumentPath('a.md'));
  const b = await createDoc(storedDocumentPath('b.md'));
  await link('c.md', 'a.md');
  let replaced = false;
  const namespace = new SqliteNamespaceRepository(db, brainId, {
    symlinkResolution: (path) => (replaced ? null : registry.symlinkResolution(path)),
  });
  const listing = createFileListing({
    namespace,
    pageExists: () => false,
    stats: {
      async statStoredHeads(names) {
        return new Map(
          names.map((name) => [
            name,
            {
              size: replaced ? 99 : 1,
              modifiedAt: 1,
              title: replaced ? 'Replacement' : 'Original',
              version: { epoch: replaced ? 'two' : 'one', seq: 1 },
            },
          ]),
        );
      },
    },
  });
  const first = await listing.list({ ...recursiveQuery, limit: 1 });
  if (first.kind !== 'page' || first.page.nextCursor === null) throw new Error('expected a cursor');
  replaced = true;
  const rest = await listing.list({ ...recursiveQuery, limit: 2, cursor: first.page.nextCursor });
  if (rest.kind !== 'page') throw new Error('expected a page');
  expect(rest.page.items).toMatchObject([
    { id: b, path: 'b.md', title: 'Original', size: 1, version: 'one.1' },
    { path: 'c.md', linkTarget: 'a.md', resolved: { kind: 'document' } },
  ]);
});

test('a held link keeps the resolution read with its target when the link moves while documents are read', async () => {
  const a = await createDoc(storedDocumentPath('a.md'));
  await link('b.md', 'a.md');
  let moved = false;
  const namespace = new SqliteNamespaceRepository(db, brainId, {
    symlinkResolution: (path) => (moved ? null : registry.symlinkResolution(path)),
  });
  const listing = createFileListing({
    namespace,
    pageExists: () => false,
    stats: {
      async statStoredHeads(names) {
        moved = true;
        return new Map(
          names.map((name) => [
            name,
            { size: 1, modifiedAt: 1, title: 'A', version: { epoch: 'one', seq: 1 } },
          ]),
        );
      },
    },
  });
  const first = await listing.list({ ...recursiveQuery, limit: 1 });
  if (first.kind !== 'page' || first.page.nextCursor === null) throw new Error('expected a cursor');
  expect(moved).toBe(true);
  const rest = await listing.list({ ...recursiveQuery, limit: 1, cursor: first.page.nextCursor });
  if (rest.kind !== 'page') throw new Error('expected a page');
  expect(rest.page.items).toMatchObject([
    { path: 'b.md', linkTarget: 'a.md', resolved: { kind: 'document', documentId: a } },
  ]);
});

test('a single folder with more siblings than one read batch lists every one of them', async () => {
  const names = Array.from({ length: 513 }, (_, i) => `n${String(i).padStart(3, '0')}`);
  await db.transaction((tx) => {
    for (const name of names) {
      tx.query(
        'INSERT INTO folders(folder_id, brain_id, parent_folder_id, name) VALUES(?,?,NULL,?)',
        [`folder-${name}`, brainId, name],
      );
      tx.query(
        "INSERT INTO docs(doc_id,brain_id,parent_folder_id,name,current_epoch) VALUES(?,?,NULL,?,'e')",
        [`doc-${name}`, brainId, `${name}.md`],
      );
    }
  });
  const listed = await repository.listFiles({ folder: null, recursive: false });
  expect(paths(listed.rows)).toEqual([...names, ...names.map((name) => `${name}.md`)].sort());
});

test('directory lookup bounds reads by path length on a deep miss and a backtracking link', async () => {
  const base = 'a/'.repeat(1000);
  const prefix = 'a/'.repeat(2046);
  expect(await registry.createFolder({ path: `${prefix}a`, attribution })).toEqual({ ok: true });
  const id = await folderId(`${base}a`);
  await link(`${base}Alias`, `${'a/../'.repeat(600)}a`);

  statements.length = 0;
  expect(await repository.resolveDirectory(`${prefix}z`)).toBeUndefined();
  const selects = () => statements.filter((sql) => /^\s*SELECT/i.test(sql)).length;
  const miss = selects();
  statements.length = 0;
  expect(await repository.resolveDirectory(`${base}ALIAS`)).toEqual({ folderId: id });
  expect(miss).toBeGreaterThan(0);
  expect(selects()).toBeGreaterThan(0);
  expect.soft(miss).toBeLessThanOrEqual(2 * 2047);
  expect(selects()).toBeLessThanOrEqual(2 * (1001 + 601));
});

test('directory links keep exact folder spelling and reject missing and circular targets', async () => {
  await registry.createFolder({ path: 'Real/Child', attribution });
  const child = await folderId('Real/Child');
  await link('Alias', 'missing/../Real');
  const broken = await link('broken', 'missing');
  expect(await repository.resolveDirectory('alias/Child')).toEqual({ folderId: child });
  expect(await repository.resolveDirectory('alias/child')).toBeUndefined();
  expect(await repository.resolveDirectory('broken/../Real')).toBeUndefined();
  await db.query("UPDATE symlinks SET target = 'broken' WHERE symlink_id = ?", [broken]);
  expect(await repository.resolveDirectory('broken')).toBeUndefined();
});

test('deep listings resolve shared chains through forty hops and see later target changes', async () => {
  const base = 'a/'.repeat(1000);
  expect(await registry.createFolder({ path: `${base}a`, attribution })).toEqual({ ok: true });
  const target = { kind: 'folder', id: await folderId(`${base}a`) };
  const walk = 'a/../'.repeat(600);
  for (let i = 39; i > 0; i--) {
    await link(`${base}L${i}`, walk + (i === 39 ? 'a' : `L${i + 1}`));
  }
  for (let i = 0; i < 20; i++) await link(`${base}X${i}`, 'L1');
  expect(registry.symlinkResolution(`${base}L1`)).toEqual(target);
  const folder = { path: base.slice(0, -1) };
  const listed = async () => {
    const { rows } = await repository.listFiles({ folder, recursive: false });
    return rows.filter((row) => row.kind === 'symlink').map((row) => row.resolved);
  };
  expect(await listed()).toEqual(Array(59).fill(target));
  expect(
    await registry.repointSymlink({ path: `${base}L39`, target: 'missing', attribution }),
  ).toMatchObject({ ok: true });
  expect(await listed()).toEqual(Array(59).fill(null));
});
