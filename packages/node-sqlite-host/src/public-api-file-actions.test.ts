import { rename, symlink } from 'node:fs/promises';
import { join } from 'node:path';
import { ASSET_RENAME_REFERENCE_CEILING } from '@inkeep/openknowledge-core';
import {
  createPublicApiClient,
  knownRows,
  type PublicApiClient,
} from '@inkeep/openknowledge-core/public-api';
import type { ListedFile } from '@inkeep/openknowledge-core/schemas/api';
import { afterAll, assert, beforeAll, describe, expect, onTestFinished, test, vi } from 'vitest';
import { type FolderHostSandbox, makeFolderHostSandbox } from './folder-host-rig.test-helper.ts';
import type { LocalFolderHost } from './local-folder.ts';

const SETTLED = { timeout: 20_000, interval: 100 };
const PNG = `\x89PNG\r\n\x1a\n${'p'.repeat(52)}`;

const FILES = {
  'index.md': '# Index\n\n[Plan](notes/plan.md)\n\n![Logo](img/logo.png)\n',
  'notes/plan.md': '# Plan\n',
  'conditional/draft.md': '# Draft\n',
  'img/logo.png': PNG,
  'copies/source.md': '# Source\n',
  'copies/pic.png': PNG,
  'trip/notes.md': '# Trip\n\n[Index](../index.md)\n',
  'trip/map.png': PNG,
  'trip/days/day1.md': '# Day 1\n',
  'gone/once.md': '# Once\n',
  'binned/old.md': '# Old\n',
  'binned/older.png': PNG,
  'binned/deeper/oldest.md': '# Oldest\n',
  'links/days/day1.md': '# Day 1\n',
  'links/departing.md': '# Departing\n',
  'kept/target.md': '# Target\n',
};

function withoutListingFields(row: ListedFile): ListedFile {
  if (!('historyBytes' in row)) return row;
  const { historyBytes: _historyBytes, ...item } = row;
  return item;
}

async function listAll(api: PublicApiClient, brainId: string): Promise<ListedFile[]> {
  const items: ListedFile[] = [];
  let cursor: string | undefined;
  do {
    const answer = await api.brains.files.list({
      params: { brainId },
      query: { recursive: true, limit: 5000, ...(cursor === undefined ? {} : { cursor }) },
    });
    if (answer.status !== 200) throw new Error(`the listing answered ${answer.status}`);
    items.push(...knownRows(answer.body.items).map(withoutListingFields));
    cursor = answer.body.nextCursor ?? undefined;
  } while (cursor !== undefined);
  return items;
}

async function linksReady(
  url: string,
  brainId: string,
  wait: { timeout: number; interval: number } = SETTLED,
): Promise<void> {
  await vi.waitFor(async () => {
    const graph = await fetch(`${url}/v1/brains/${brainId}/links/graph`, {
      headers: { 'openknowledge-connection-type': 'cli' },
    });
    expect(graph.status, await graph.clone().text()).toBe(200);
  }, wait);
}

function entryAt<Kind extends ListedFile['kind']>(
  items: readonly ListedFile[],
  kind: Kind,
  path: string,
): Extract<ListedFile, { kind: Kind }> {
  const found = items.find((item) => item.path === path);
  if (found?.kind !== kind) throw new Error(`no ${kind} is listed at ${path}`);
  return found as Extract<ListedFile, { kind: Kind }>;
}

describe('file actions by ID on a local folder host', () => {
  let sandbox: FolderHostSandbox;
  let host: LocalFolderHost;
  let api: PublicApiClient;
  let url: string;
  let brainId: string;
  let listed: ListedFile[];

  const send = (method: string, path: string, body?: unknown) =>
    fetch(`${url}/v1/brains/${brainId}/${path}`, {
      method,
      headers: { 'content-type': 'application/json', 'openknowledge-connection-type': 'cli' },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });

  beforeAll(async () => {
    sandbox = await makeFolderHostSandbox(FILES);
    await symlink('kept/target.md', join(sandbox.folder, 'target-link.md'));
    await symlink('day1.md', join(sandbox.folder, 'links/days/latest.md'));
    host = await sandbox.start();
    url = host.url;
    brainId = host.localBrain.project.projectId;
    api = createPublicApiClient({
      connection: { connectionType: 'cli' },
      validation: 'full',
      origin: url,
    });
    listed = await vi.waitFor(async () => {
      const items = await listAll(api, brainId);
      expect(items.map((item) => item.path)).toEqual(
        expect.arrayContaining([...Object.keys(FILES), 'target-link.md', 'links/days/latest.md']),
      );
      return items;
    }, SETTLED);
    await linksReady(url, brainId);
  }, 60_000);

  afterAll(async () => {
    await sandbox?.close();
  });

  test('a document moved by ID keeps its ID, answers its read, and the page linking it is rewritten', async () => {
    const plan = entryAt(listed, 'document', 'notes/plan.md');
    const index = entryAt(listed, 'document', 'index.md');

    const moved = await api.brains.documents.move({
      params: { brainId, documentId: plan.id },
      body: { path: 'notes/roadmap.md' },
    });

    expect(moved.document).toMatchObject({
      kind: 'document',
      id: plan.id,
      brainId,
      path: 'notes/roadmap.md',
    });
    expect(await api.brains.documents.get({ brainId, documentId: plan.id })).toEqual(
      moved.document,
    );
    expect(moved.links.incomplete).toBeNull();
    expect(moved.links.skipped).toEqual([]);
    expect(moved.links.rewritten).toEqual([
      { document: expect.objectContaining({ id: index.id, path: 'index.md' }), rewrites: 1 },
    ]);
    const content = await api.brains.documents.content.get({ brainId, documentId: index.id });
    expect(content.content).toContain('[Plan](notes/roadmap.md)');
  });

  test('a local document tag protects a move and remains valid for a permanent delete after the move', async () => {
    const { id } = entryAt(listed, 'document', 'conditional/draft.md');
    const params = { brainId, documentId: id };
    const { etag } = await api.brains.documents.content.get(params);
    const target = `${url}/v1/brains/${brainId}/documents/${id}`;
    const headers = { 'content-type': 'application/json', 'openknowledge-connection-type': 'cli' };
    const move = (tag: string) =>
      fetch(`${target}/move`, {
        method: 'POST',
        headers: { ...headers, 'if-match': tag },
        body: JSON.stringify({ path: 'conditional/final.md' }),
      });
    const remove = (tag: string) =>
      fetch(`${target}?permanent=true`, {
        method: 'DELETE',
        headers: { ...headers, 'if-match': tag },
      });
    expect((await move('"stale"')).status).toBe(412);
    expect((await api.brains.documents.get(params)).path).toBe('conditional/draft.md');
    expect((await move(etag)).status).toBe(200);
    expect((await remove('"stale"')).status).toBe(412);
    expect((await api.brains.documents.get(params)).path).toBe('conditional/final.md');
    expect((await remove(etag)).status).toBe(200);
  });

  test('an ID of another kind, or of nothing, answers 404 for that kind and changes nothing', async () => {
    const trip = entryAt(listed, 'folder', 'trip');
    const plan = entryAt(listed, 'document', 'index.md');
    const logo = entryAt(listed, 'asset', 'img/logo.png');

    const documentWithFolderId = await send(
      'POST',
      `documents/${encodeURIComponent(trip.id)}/move`,
      { path: 'elsewhere.md' },
    );
    expect(documentWithFolderId.status).toBe(404);
    expect(await documentWithFolderId.json()).toMatchObject({ data: { resource: 'document' } });

    const folderWithDocumentId = await send('DELETE', `folders/${encodeURIComponent(plan.id)}`);
    expect(folderWithDocumentId.status).toBe(404);
    expect(await folderWithDocumentId.json()).toMatchObject({ data: { resource: 'folder' } });

    const assetWithFolderId = await send('DELETE', `assets/${encodeURIComponent(trip.id)}`);
    expect(assetWithFolderId.status).toBe(404);
    expect(await assetWithFolderId.json()).toMatchObject({ data: { resource: 'asset' } });

    const symlinkWithAssetId = await send('DELETE', `symlinks/${encodeURIComponent(logo.id)}`);
    expect(symlinkWithAssetId.status).toBe(404);
    expect(await symlinkWithAssetId.json()).toMatchObject({ data: { resource: 'symlink' } });

    const missing = await send('POST', 'folders/no-such-folder/duplicate', {});
    expect(missing.status).toBe(404);

    const after = await listAll(api, brainId);
    expect(after).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ id: trip.id, kind: 'folder' }),
        expect.objectContaining({ id: plan.id, kind: 'document' }),
        expect.objectContaining({ id: logo.id, kind: 'asset' }),
      ]),
    );
  });

  test('a document and an asset duplicated by ID answer 201 with a new item under a free name', async () => {
    const source = entryAt(listed, 'document', 'copies/source.md');
    const pic = entryAt(listed, 'asset', 'copies/pic.png');

    const document = await send('POST', `documents/${encodeURIComponent(source.id)}/duplicate`, {});
    expect(document.status).toBe(201);
    const copy = (await document.json()) as ListedFile;
    expect(copy).toMatchObject({ kind: 'document', brainId });
    expect(copy.id).not.toBe(source.id);
    expect(copy.path).not.toBe(source.path);
    expect(copy.path.startsWith('copies/')).toBe(true);
    const {
      title: _title,
      size: _size,
      version: _version,
      updatedAt: _updatedAt,
      ...stable
    } = copy as Extract<ListedFile, { kind: 'document' }>;
    expect(await api.brains.documents.get({ brainId, documentId: copy.id })).toMatchObject(stable);

    const asset = await api.brains.assets.duplicate({
      params: { brainId, assetId: pic.id },
      body: {},
    });
    expect(asset).toMatchObject({ kind: 'asset', brainId, status: 'complete' });
    expect(asset.id).not.toBe(pic.id);
    expect(asset.path.startsWith('copies/')).toBe(true);
    expect((await listAll(api, brainId)).find((item) => item.id === asset.id)).toEqual(asset);
  });

  test('a deleted document answers as it was with its trash entry, a repeat answers 404, and restoring the entry brings back the same ID', async () => {
    const once = entryAt(listed, 'document', 'gone/once.md');
    const before = await api.brains.documents.get({ brainId, documentId: once.id });

    const deleted = await api.brains.documents.delete({
      params: { brainId, documentId: once.id },
    });

    expect(deleted.document).toEqual(before);
    assert(deleted.trashEntry?.kind === 'document');
    expect(deleted.trashEntry.path).toBe('gone/once.md');
    expect([Buffer.byteLength(FILES['gone/once.md']), null]).toContain(deleted.trashEntry.bytes);
    const entryId = deleted.trashEntry.id;
    const afterHeadSweep = { ...deleted.trashEntry, bytes: null };
    const firstRead = await api.brains.trash.get({ brainId, entryId });
    expect([deleted.trashEntry, afterHeadSweep]).toContainEqual(firstRead);

    const repeat = await send('DELETE', `documents/${encodeURIComponent(once.id)}`);
    expect(repeat.status).toBe(404);
    const secondRead = await api.brains.trash.get({ brainId, entryId });
    expect([firstRead, afterHeadSweep]).toContainEqual(secondRead);

    await api.brains.trash.restore({ brainId, entryId });
    expect(await api.brains.documents.get({ brainId, documentId: once.id })).toMatchObject({
      id: once.id,
      path: 'gone/once.md',
    });
  });

  test('a delete by the ID of a document since deleted and recreated at the same path answers 404 and leaves the new one', async () => {
    const created = await send('POST', 'documents', { path: 'again/page.md', content: '# One\n' });
    expect(created.status).toBe(201);
    const { document: first } = (await created.json()) as { document: ListedFile };
    expect(
      (await send('DELETE', `documents/${encodeURIComponent(first.id)}?permanent=true`)).status,
    ).toBe(200);
    const recreated = await send('POST', 'documents', {
      path: 'again/page.md',
      content: '# Two\n',
    });
    expect(recreated.status).toBe(201);
    const { document: second } = (await recreated.json()) as { document: ListedFile };
    expect(second.id).not.toBe(first.id);

    const stale = await send('DELETE', `documents/${encodeURIComponent(first.id)}`);

    expect(stale.status).toBe(404);
    expect(await api.brains.documents.get({ brainId, documentId: second.id })).toMatchObject({
      id: second.id,
      path: 'again/page.md',
    });
  });

  test('a permanent delete answers a null trash entry and leaves nothing in the trash', async () => {
    const created = await send('POST', 'documents', { path: 'forgone.md', content: '# Gone\n' });
    const { document } = (await created.json()) as { document: ListedFile };

    const deleted = await api.brains.documents.delete({
      params: { brainId, documentId: document.id },
      query: { permanent: true },
    });

    expect(deleted).toEqual({
      document: expect.objectContaining({ id: document.id }),
      trashEntry: null,
    });
    const trash = await api.brains.trash.list({ brainId });
    expect(trash.items).not.toContainEqual(expect.objectContaining({ path: 'forgone.md' }));
  });

  test('a folder is created by path and answers its folder item, and an occupied path answers 409', async () => {
    const created = await send('POST', 'folders', { path: 'made/here' });
    expect(created.status).toBe(201);
    const folder = (await created.json()) as ListedFile;
    expect(folder).toMatchObject({
      kind: 'folder',
      brainId,
      path: 'made/here',
      hasChildren: false,
    });
    expect(await api.brains.folders.get({ brainId, folderId: folder.id })).toEqual(folder);

    const again = await send('POST', 'folders', { path: 'made/here' });
    expect(again.status).toBe(409);
  });

  test('includeMoved reports the items and paths at the move, even when children or the folder move around it', async () => {
    const folder = entryAt(listed, 'folder', 'links');
    const link = entryAt(listed, 'symlink', 'links/days/latest.md');
    const renamed = entryAt(listed, 'document', 'links/days/day1.md');
    const departing = entryAt(listed, 'document', 'links/departing.md');
    const { application } = host.runtime;
    const rename = application.renameDocuments;
    assert.isDefined(rename);
    application.renameDocuments = vi.fn(rename).mockImplementationOnce(async (request) => {
      await api.brains.documents.move({
        params: { brainId, documentId: renamed.id },
        body: { path: 'links/days/renamed.md' },
      });
      const result = await rename(request);
      await api.brains.documents.move({
        params: { brainId, documentId: departing.id },
        body: { path: 'outside.md' },
      });
      await api.brains.folders.move({
        params: { brainId, folderId: folder.id },
        body: { path: 'elsewhere' },
      });
      return result;
    });
    onTestFinished(() => {
      application.renameDocuments = rename;
    });
    const move = await api.brains.folders.move({
      params: { brainId, folderId: folder.id },
      query: { includeMoved: true },
      body: { path: 'archive' },
    });
    const after = await listAll(api, brainId);
    expect(entryAt(after, 'symlink', 'elsewhere/days/latest.md').id).toBe(link.id);
    expect(entryAt(after, 'document', 'outside.md').id).toBe(departing.id);
    expect(move.folder.path).toBe('archive');
    expect(move.moved).toContainEqual({
      fromPath: 'links/days/renamed.md',
      file: expect.objectContaining({ id: renamed.id, path: 'archive/days/renamed.md' }),
    });
    expect(move.moved).toContainEqual({
      fromPath: departing.path,
      file: expect.objectContaining({ id: departing.id, path: 'archive/departing.md' }),
    });
    expect(move.moved).toContainEqual({
      fromPath: link.path,
      file: expect.objectContaining({
        kind: 'symlink',
        id: link.id,
        path: 'archive/days/latest.md',
      }),
    });
  });

  test('a failed includeMoved listing still reports that the folder move committed', async () => {
    const folder = await api.brains.folders.create({
      params: { brainId },
      body: { path: 'receipt' },
    });
    const listing = vi
      .spyOn(host.localBrain.storage.namespaceRepository, 'listFiles')
      .mockRejectedValueOnce(new Error('Listing unavailable'));
    onTestFinished(() => listing.mockRestore());
    const response = await send('POST', `folders/${folder.id}/move?includeMoved=true`, {
      path: 'moved',
    });
    expect(response.status).toBe(503);
    expect(await response.json()).toMatchObject({
      code: 'STORAGE_ERROR',
      data: { committed: true },
    });
    expect(await api.brains.folders.get({ brainId, folderId: folder.id })).toMatchObject({
      path: 'moved',
    });
  });

  test('a folder moved by ID keeps every ID inside it, and includeMoved lists each folder, document and asset with its path before', async () => {
    const trip = entryAt(listed, 'folder', 'trip');
    const inside = ['trip/notes.md', 'trip/map.png', 'trip/days', 'trip/days/day1.md'].map((path) =>
      listed.find((item) => item.path === path),
    );

    const answer = await send(
      'POST',
      `folders/${encodeURIComponent(trip.id)}/move?includeMoved=true`,
      { path: 'journeys/trip' },
    );
    expect(answer.status, await answer.clone().text()).toBe(200);
    const moved = (await answer.json()) as {
      folder: ListedFile;
      moved: { fromPath: string; file: ListedFile }[];
      links: unknown;
    };

    expect(moved.folder).toMatchObject({ id: trip.id, path: 'journeys/trip', kind: 'folder' });
    expect(await api.brains.folders.get({ brainId, folderId: trip.id })).toEqual(moved.folder);
    expect(moved.moved.map(({ fromPath, file }) => [fromPath, file.id, file.path]).sort()).toEqual(
      inside.map((item) => [item?.path, item?.id, `journeys/${item?.path}`]).sort(),
    );
    const after = await listAll(api, brainId);
    for (const { file } of moved.moved)
      expect(after.find((item) => item.id === file.id)).toMatchObject({
        id: file.id,
        kind: file.kind,
        path: file.path,
        brainId,
        createdAt: file.createdAt,
      });

    const back = await api.brains.folders.move({
      params: { brainId, folderId: trip.id },
      body: { path: 'trip' },
    });
    expect(back.folder.path).toBe('trip');
    expect(back).not.toHaveProperty('moved');
  });

  test('a folder duplicated by ID answers its copy, and includeCreated lists every item the copy made as its read answers it', async () => {
    const trip = entryAt(listed, 'folder', 'trip');

    const answer = await send(
      'POST',
      `folders/${encodeURIComponent(trip.id)}/duplicate?includeCreated=true`,
      {},
    );
    expect(answer.status, await answer.clone().text()).toBe(201);
    const copy = (await answer.json()) as { folder: ListedFile; created: ListedFile[] };

    expect(copy.folder).toMatchObject({ kind: 'folder', brainId });
    expect(copy.folder.id).not.toBe(trip.id);
    const prefix = `${copy.folder.path}/`;
    expect(copy.created.map((item) => item.path.slice(prefix.length)).sort()).toEqual([
      'days',
      'days/day1.md',
      'map.png',
      'notes.md',
    ]);
    const originalIds = new Set(listed.map((item) => item.id));
    expect(copy.created.filter((item) => originalIds.has(item.id))).toEqual([]);
    for (const item of copy.created)
      if (item.kind !== 'document')
        expect((await listAll(api, brainId)).find((listed) => listed.id === item.id)).toEqual(item);

    const plain = await api.brains.folders.duplicate({
      params: { brainId, folderId: trip.id },
      body: {},
    });
    expect(plain).not.toHaveProperty('created');
  });

  test('a folder deleted by ID lists in deleted every folder, document and asset it held, and restoring its entry brings back the same IDs', async () => {
    const binned = entryAt(listed, 'folder', 'binned');
    const held = listed.filter(
      (item) => item.path.startsWith('binned/') && item.kind !== 'symlink',
    );
    expect(held.length).toBe(4);

    const answer = await send(
      'DELETE',
      `folders/${encodeURIComponent(binned.id)}?includeDeleted=true`,
    );
    expect(answer.status, await answer.clone().text()).toBe(200);
    const deleted = (await answer.json()) as {
      folder: ListedFile;
      trashEntry: { id: string; kind: string; path: string };
      deleted: Record<string, string>[];
    };

    expect(deleted.folder).toEqual(binned);
    expect(deleted.trashEntry).toMatchObject({ kind: 'folder', path: 'binned' });
    expect(
      deleted.deleted.sort((a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b))),
    ).toEqual(
      held
        .map((item) =>
          item.kind === 'document'
            ? { kind: 'document', documentId: item.id }
            : item.kind === 'asset'
              ? { kind: 'asset', assetId: item.id }
              : { kind: 'folder', folderId: item.id },
        )
        .sort((a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b))),
    );
    expect((await send('GET', `folders/${encodeURIComponent(binned.id)}`)).status).toBe(404);

    await api.brains.trash.restore({ brainId, entryId: deleted.trashEntry.id });
    const restored = await vi.waitFor(async () => {
      const items = await listAll(api, brainId);
      expect(items.map((item) => item.path)).toEqual(
        expect.arrayContaining(['binned', ...held.map((item) => item.path)]),
      );
      return items;
    }, SETTLED);
    expect(entryAt(restored, 'folder', 'binned').id).toBe(binned.id);
    for (const item of held)
      expect(restored.find((entry) => entry.path === item.path)?.id).toBe(item.id);
  });

  test('an asset moved by ID keeps its ID and the page embedding it is rewritten', async () => {
    const logo = entryAt(listed, 'asset', 'img/logo.png');
    const index = entryAt(listed, 'document', 'index.md');

    const moved = await api.brains.assets.move({
      params: { brainId, assetId: logo.id },
      body: { path: 'img/brand.png' },
    });

    expect(moved.asset).toMatchObject({
      kind: 'asset',
      id: logo.id,
      path: 'img/brand.png',
      brainId,
    });
    expect(moved.links.rewritten).toEqual([
      { document: expect.objectContaining({ id: index.id }), rewrites: 1 },
    ]);
    const content = await api.brains.documents.content.get({ brainId, documentId: index.id });
    expect(content.content).toContain('![Logo](img/brand.png)');
  });

  test('a deleted asset answers as it was with its trash entry, and restoring the entry brings back the same ID', async () => {
    const asset = await api.brains.assets.duplicate({
      params: { brainId, assetId: entryAt(listed, 'asset', 'copies/pic.png').id },
      body: {},
    });

    const deleted = await api.brains.assets.delete({ params: { brainId, assetId: asset.id } });

    expect(deleted.asset).toEqual(asset);
    expect(deleted.trashEntry).toMatchObject({ kind: 'asset', path: asset.path });
    expect((await send('DELETE', `assets/${encodeURIComponent(asset.id)}`)).status).toBe(404);
    assert(deleted.trashEntry?.kind === 'asset');
    await api.brains.trash.restore({ brainId, entryId: deleted.trashEntry.id });
    const restored = await vi.waitFor(async () => {
      const found = (await listAll(api, brainId)).find((item) => item.path === asset.path);
      expect(found).toBeDefined();
      return found;
    }, SETTLED);
    expect(restored?.id).toBe(asset.id);
  });

  test('a link is deleted by its ID, never what it points to, and has no move or duplicate', async () => {
    const link = entryAt(listed, 'symlink', 'target-link.md');
    const target = entryAt(listed, 'document', 'kept/target.md');

    expect(
      (await send('POST', `symlinks/${encodeURIComponent(link.id)}/move`, { path: 'x.md' })).status,
    ).toBe(404);
    expect(
      (await send('POST', `symlinks/${encodeURIComponent(link.id)}/duplicate`, {})).status,
    ).toBe(404);

    const deleted = await api.brains.symlinks.delete({ params: { brainId, symlinkId: link.id } });

    expect(deleted).toEqual(link);
    expect((await send('GET', `symlinks/${encodeURIComponent(link.id)}`)).status).toBe(404);
    expect(await api.brains.documents.get({ brainId, documentId: target.id })).toMatchObject({
      id: target.id,
      path: 'kept/target.md',
    });
  });
});

describe('IDs after a rename made on disk in a local folder brain', () => {
  let sandbox: FolderHostSandbox;

  afterAll(async () => {
    await sandbox?.close();
  });

  test('an ID from before the rename reaches the renamed item at its new path or answers 404, never another item', async () => {
    sandbox = await makeFolderHostSandbox({
      'disk/page.md': '# Page\n',
      'disk/pic.png': PNG,
      'disk/sub/inner.md': '# Inner\n',
    });
    const host = await sandbox.start();
    const brainId = host.localBrain.project.projectId;
    const api = createPublicApiClient({
      connection: { connectionType: 'cli' },
      validation: 'full',
      origin: host.url,
    });
    const before = await vi.waitFor(async () => {
      const items = await listAll(api, brainId);
      expect(items.map((item) => item.path).sort()).toEqual([
        'disk',
        'disk/page.md',
        'disk/pic.png',
        'disk/sub',
        'disk/sub/inner.md',
      ]);
      return items;
    }, SETTLED);
    const renamed: Readonly<Record<string, string>> = {
      'disk/page.md': 'disk/renamed.md',
      'disk/pic.png': 'disk/pic2.png',
      'disk/sub': 'disk/sub2',
      'disk/sub/inner.md': 'disk/sub2/inner.md',
    };

    await rename(join(sandbox.folder, 'disk/page.md'), join(sandbox.folder, 'disk/renamed.md'));
    await rename(join(sandbox.folder, 'disk/pic.png'), join(sandbox.folder, 'disk/pic2.png'));
    await rename(join(sandbox.folder, 'disk/sub'), join(sandbox.folder, 'disk/sub2'));
    const after = await vi.waitFor(async () => {
      const items = await listAll(api, brainId);
      expect(items.map((item) => item.path).sort()).toEqual([
        'disk',
        'disk/pic2.png',
        'disk/renamed.md',
        'disk/sub2',
        'disk/sub2/inner.md',
      ]);
      return items;
    }, SETTLED);

    for (const item of before) {
      const now = renamed[item.path] ?? item.path;
      const reached = after.find((entry) => entry.id === item.id);
      if (reached !== undefined) {
        expect(reached, item.path).toMatchObject({ kind: item.kind, path: now });
        continue;
      }
      const segment = {
        document: 'documents',
        asset: 'assets',
        folder: 'folders',
        symlink: 'symlinks',
      }[item.kind];
      const read = await fetch(
        `${host.url}/v1/brains/${brainId}/${segment}/${encodeURIComponent(item.id)}`,
        { headers: { 'openknowledge-connection-type': 'cli' } },
      );
      expect(read.status, item.path).toBe(404);
    }
  }, 60_000);
});

describe('an asset move refused for the pages that link it', () => {
  let sandbox: FolderHostSandbox;

  afterAll(async () => {
    await sandbox?.close();
  });

  test(`moving an asset that more than ${ASSET_RENAME_REFERENCE_CEILING} pages link answers 409 RENAME_TOO_MANY_DOCUMENTS on /v1 and moves nothing`, async () => {
    const budgetEnd = Date.now() + 105_000;
    const remaining = (phase: string) => {
      const left = budgetEnd - Date.now();
      if (left <= 0) throw new Error(`the test budget ran out before ${phase} started`);
      return left;
    };
    const linking = ASSET_RENAME_REFERENCE_CEILING + 1;
    sandbox = await makeFolderHostSandbox({
      'img/logo.png': PNG,
      ...Object.fromEntries(
        Array.from({ length: linking }, (_, index) => [
          `p/${index + 1}.md`,
          `# Page ${index + 1}\n\n![Logo](../img/logo.png)\n`,
        ]),
      ),
    });
    const host = await sandbox.start();
    const brainId = host.localBrain.project.projectId;
    const api = createPublicApiClient({
      connection: { connectionType: 'cli' },
      validation: 'full',
      origin: host.url,
    });
    const logo = await vi.waitFor(
      async () => {
        const items = await listAll(api, brainId);
        expect(items.filter((item) => item.kind === 'document')).toHaveLength(linking);
        return entryAt(items, 'asset', 'img/logo.png');
      },
      { timeout: Math.min(60_000, remaining('the listing poll')), interval: 250 },
    );
    await linksReady(host.url, brainId, {
      timeout: remaining('the link graph poll'),
      interval: 250,
    });

    const refused = await fetch(
      `${host.url}/v1/brains/${brainId}/assets/${encodeURIComponent(logo.id)}/move`,
      {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'openknowledge-connection-type': 'cli' },
        body: JSON.stringify({ path: 'brand/logo.png' }),
      },
    );

    expect(refused.status).toBe(409);
    expect(await refused.json()).toMatchObject({ code: 'RENAME_TOO_MANY_DOCUMENTS' });
    const after = await listAll(api, brainId);
    expect(entryAt(after, 'asset', 'img/logo.png').id).toBe(logo.id);
  }, 120_000);
});

const OPTION_FILES = {
  'dup/doc-a.md': '# Doc A\n',
  'dup/doc-b.md': '# Doc B\n',
  'dup/pic-a.png': PNG,
  'dup/pic-b.png': PNG,
  'dup/fold-a/x.md': '# X\n',
  'dup/fold-b/y.md': '# Y\n',
  'mv/doc-a.md': '# Move A\n',
  'mv/doc-b.md': '# Move B\n',
  'mv/pic-a.png': PNG,
  'mv/pic-b.png': PNG,
  'mv/fold-a/x.md': '# X\n',
  'mv/fold-b/y.md': '# Y\n',
  'sum/doc.md': '# Summary\n',
  'sum/copy.md': '# Copy\n',
  'sum/pic.png': PNG,
  'sum/copy.png': PNG,
  'sum/fold/x.md': '# X\n',
  'sum/copy-fold/x.md': '# X\n',
  'perm/fold/z.md': '# Z\n',
  'perm/pic.png': PNG,
};

const ROUTE_SEGMENTS = { document: 'documents', asset: 'assets', folder: 'folders' } as const;

describe('keys, summaries and delete options of file actions by ID on a local folder host', () => {
  let sandbox: FolderHostSandbox;
  let host: Awaited<ReturnType<FolderHostSandbox['start']>>;
  let api: PublicApiClient;
  let brainId: string;

  const send = async (method: string, path: string, body?: unknown) => {
    const response = await fetch(`${host.url}/v1/brains/${brainId}/${path}`, {
      method,
      headers: { 'content-type': 'application/json', 'openknowledge-connection-type': 'cli' },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    return { status: response.status, body: (await response.json()) as Record<string, unknown> };
  };

  const summaries = async () =>
    (
      await host.localBrain.project.db.query<{ summary: string }>(
        'SELECT summary FROM catalog_events WHERE summary IS NOT NULL',
        [],
      )
    ).rows.map(({ summary }) => summary);

  beforeAll(async () => {
    sandbox = await makeFolderHostSandbox(OPTION_FILES);
    host = await sandbox.start();
    brainId = host.localBrain.project.projectId;
    api = createPublicApiClient({
      connection: { connectionType: 'cli' },
      validation: 'full',
      origin: host.url,
    });
    await vi.waitFor(async () => {
      const items = await listAll(api, brainId);
      expect(items.map((item) => item.path)).toEqual(
        expect.arrayContaining(Object.keys(OPTION_FILES)),
      );
    }, SETTLED);
    await linksReady(host.url, brainId);
  }, 60_000);

  afterAll(async () => {
    await sandbox?.close();
  });

  test.each([
    { action: 'duplicate', kind: 'document', from: 'dup/doc-a.md', other: 'dup/doc-b.md' },
    { action: 'duplicate', kind: 'asset', from: 'dup/pic-a.png', other: 'dup/pic-b.png' },
    { action: 'duplicate', kind: 'folder', from: 'dup/fold-a', other: 'dup/fold-b' },
    { action: 'move', kind: 'document', from: 'mv/doc-a.md', other: 'mv/doc-b.md' },
    { action: 'move', kind: 'asset', from: 'mv/pic-a.png', other: 'mv/pic-b.png' },
    { action: 'move', kind: 'folder', from: 'mv/fold-a', other: 'mv/fold-b' },
  ] as const)(
    'the $kind $action repeated with its key answers the first answer and changes nothing more, and its key sent for another $kind is refused',
    async ({ action, kind, from, other }) => {
      const before = await listAll(api, brainId);
      const first = entryAt(before, kind, from);
      const second = entryAt(before, kind, other);
      const body = {
        ...(action === 'move' ? { path: from.replace(/([^/]+)$/, 'renamed-$1') } : {}),
        idempotencyKey: crypto.randomUUID(),
      };
      const route = (id: string) => `${ROUTE_SEGMENTS[kind]}/${encodeURIComponent(id)}/${action}`;

      const answered = await send('POST', route(first.id), body);
      const repeated = await send('POST', route(first.id), body);
      const reused = await send('POST', route(second.id), body);

      expect(answered.status, JSON.stringify(answered.body)).toBe(action === 'move' ? 200 : 201);
      expect(repeated).toEqual(answered);
      expect(reused).toMatchObject({
        status: 409,
        body: { code: 'IDEMPOTENCY_KEY_REUSED' },
      });
      const after = await listAll(api, brainId);
      const known = new Set(before.map((item) => item.id));
      const item = (
        action === 'duplicate' && kind !== 'folder' ? answered.body : answered.body[kind]
      ) as ListedFile;
      expect(
        after.filter((entry) => entry.kind === kind && !known.has(entry.id)).map(({ id }) => id),
      ).toEqual(action === 'move' ? [] : [item.id]);
      expect(entryAt(after, kind, other).id).toBe(second.id);
    },
  );

  test('a folder create repeated with its key answers the first folder, and the key sent with another path is refused', async () => {
    const idempotencyKey = crypto.randomUUID();

    const answered = await send('POST', 'folders', { path: 'made/keyed', idempotencyKey });
    const repeated = await send('POST', 'folders', { path: 'made/keyed', idempotencyKey });
    const reused = await send('POST', 'folders', { path: 'made/other', idempotencyKey });

    expect(answered.status).toBe(201);
    expect(repeated).toEqual(answered);
    expect(reused).toMatchObject({
      status: 409,
      body: { code: 'IDEMPOTENCY_KEY_REUSED' },
    });
    expect((await listAll(api, brainId)).map((item) => item.path)).not.toContain('made/other');
  });

  test.each([
    { action: 'move', kind: 'document', from: 'sum/doc.md', to: 'sum/doc-moved.md' },
    { action: 'duplicate', kind: 'document', from: 'sum/copy.md' },
    { action: 'move', kind: 'asset', from: 'sum/pic.png', to: 'sum/pic-moved.png' },
    { action: 'duplicate', kind: 'asset', from: 'sum/copy.png' },
    { action: 'move', kind: 'folder', from: 'sum/fold', to: 'sum/fold-moved' },
    { action: 'duplicate', kind: 'folder', from: 'sum/copy-fold' },
  ] as const)(
    'the $kind $action records its summary in the brain history',
    async ({ action, kind, from, ...target }) => {
      const item = entryAt(await listAll(api, brainId), kind, from);
      const summary = `Summary of the ${kind} ${action}`;

      const answered = await send(
        'POST',
        `${ROUTE_SEGMENTS[kind]}/${encodeURIComponent(item.id)}/${action}`,
        { ...('to' in target ? { path: target.to } : {}), summary },
      );

      expect(answered.status, JSON.stringify(answered.body)).toBe(action === 'move' ? 200 : 201);
      expect(await summaries()).toContain(summary);
    },
  );

  test('a folder create records its summary in the brain history', async () => {
    const summary = 'Summary of the folder create';

    const answered = await send('POST', 'folders', { path: 'sum/new-folder', summary });

    expect(answered.status).toBe(201);
    expect(await summaries()).toContain(summary);
  });

  test.each([
    { kind: 'folder', path: 'perm/fold' },
    { kind: 'asset', path: 'perm/pic.png' },
  ] as const)(
    'a permanent $kind delete answers the $kind as it was with a null trash entry, and leaves nothing in the trash',
    async ({ kind, path }) => {
      const item = entryAt(await listAll(api, brainId), kind, path);

      const answered = await send(
        'DELETE',
        `${ROUTE_SEGMENTS[kind]}/${encodeURIComponent(item.id)}?permanent=true`,
      );

      expect(answered).toEqual({ status: 200, body: { [kind]: item, trashEntry: null } });
      const trash = await api.brains.trash.list({ brainId });
      expect(trash.items).not.toContainEqual(expect.objectContaining({ path: path }));
    },
  );
});
