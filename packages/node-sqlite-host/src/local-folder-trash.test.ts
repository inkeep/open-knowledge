import { randomBytes } from 'node:crypto';
import {
  access,
  chmod,
  lstat,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  realpath,
  rm,
  symlink,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { SESSION_ID_HEADER, SESSION_NAME_HEADER } from '@inkeep/openknowledge-core/public-api';
import { LOCAL_HOST_SANDBOX_MARKER } from '@inkeep/openknowledge-core/server';
import { DEFAULT_DIAGNOSTICS_RECORD } from '@inkeep/openknowledge-core/settings';
import { connectFetchMcpClient, waitWithinTestBudget } from '@inkeep/openknowledge-server/testing';
import { afterEach, beforeEach, describe, expect, test } from 'vitest';
import {
  fileActionsByPath,
  type PathKind,
} from '../../server/src/file-actions-by-path.test-helper.ts';
import { asCli } from './connection-type.test-helper.ts';
import { fetchBrainListing } from './files-listing.test-helper.ts';
import { type LocalFolderHost, startLocalFolderHost } from './local-folder.ts';
import { writeDocumentAt } from './write-document.test-helper.ts';

const DAY_MS = 24 * 60 * 60 * 1000;
const notesV1 = '# Notes v1\n\n![Map](map.png)\n';

interface TrashListing {
  items: {
    id: string;
    kind: string;
    path: string;
    bytes: number | null;
    fileCount: number;
    deletedAt: string;
    expiresAt: string;
  }[];
  nextCursor: string | null;
  retentionDays: number;
}

function lifetimeOf(entry: { deletedAt: string; expiresAt: string } | undefined): number {
  return Date.parse(entry?.expiresAt ?? '') - Date.parse(entry?.deletedAt ?? '');
}

describe('the OK trash in a local brain', () => {
  let root: string;
  let folder: string;
  let stateRoot: string;
  let server: LocalFolderHost | undefined;
  const map = Buffer.from(
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==',
    'base64',
  );
  const beach = randomBytes(10_000);
  const scan = randomBytes(777);

  beforeEach(async () => {
    root = await realpath(await mkdtemp(join(tmpdir(), 'ok-local-trash-')));
    await writeFile(join(root, LOCAL_HOST_SANDBOX_MARKER), '');
    folder = join(root, 'notes');
    stateRoot = join(root, 'state');
    await mkdir(join(folder, '.openknowledge'), { recursive: true });
    await writeFile(join(folder, '.openknowledge/config.yml'), '');
    await mkdir(join(folder, 'trip/photos'), { recursive: true });
    await writeFile(join(folder, 'trip/notes.md'), '# Notes v1\n\n![Map](map.png)\n');
    await writeFile(join(folder, 'trip/map.png'), map);
    await writeFile(join(folder, 'trip/photos/beach.jpg'), beach);
    await mkdir(join(folder, 'kept'));
    await writeFile(join(folder, 'kept/page.md'), '# Page\n');
    await writeFile(join(folder, 'kept/scan.pdf'), scan);
    server = await startLocalFolderHost({
      diagnosticsRecord: DEFAULT_DIAGNOSTICS_RECORD,
      contentDir: folder,
      brainDir: folder,
      stateRoot,
      authorityRegistryPath: join(root, 'authority', 'registry.sqlite'),
      skillsHome: join(root, 'home'),
    });
  }, 60000);

  afterEach(async () => {
    await server?.close();
    server = undefined;
    await rm(root, { recursive: true, force: true });
  });

  const url = (path: string) => `${server?.url}${path}`;
  const v1 = (route: string) => `/v1/brains/local/${route}`;
  const send = async (
    method: 'POST' | 'DELETE',
    path: string,
    body: unknown,
    headers: Record<string, string> = {},
  ) => {
    const response = await fetch(url(path), {
      method,
      headers: {
        'openknowledge-connection-type': 'cli',
        'content-type': 'application/json',
        ...headers,
      },
      body: JSON.stringify(body),
    });
    return { status: response.status, body: await response.json() };
  };
  const post = (path: string, body: unknown) => send('POST', path, body);
  const writePage = async (documentPath: string, markdown: string) => {
    const response = await writeDocumentAt(
      url('/v1/brains/local'),
      `${documentPath}.md`,
      { content: markdown, mode: 'replace' },
      {
        headers: { [SESSION_NAME_HEADER]: 'trash-test', [SESSION_ID_HEADER]: 'trash-test' },
      },
    );
    return { status: response.status, body: await response.json() };
  };
  const fileActions = fileActionsByPath(async (method, path, body) => {
    const response = await fetch(url(v1(path)), {
      method,
      headers: { 'openknowledge-connection-type': 'cli', 'content-type': 'application/json' },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    const text = await response.text();
    return { status: response.status, body: text.length === 0 ? undefined : JSON.parse(text) };
  });
  const deletePath = (request: {
    kind: PathKind;
    path: string;
    permanent?: boolean;
    includeDeleted?: boolean;
  }) => fileActions.delete(request);
  const deletedDocumentIds = (body: { deleted?: { kind: string; documentId?: string }[] }) =>
    (body.deleted ?? []).flatMap((item) => (item.kind === 'document' ? [item.documentId] : []));
  const restore = (id: string) => post(v1(`trash/${encodeURIComponent(id)}/restore`), {});
  const emptyTrash = () => send('DELETE', v1('trash'), {});
  const listTrash = async (): Promise<TrashListing> =>
    (await fetch(url(v1('trash')), { headers: { 'openknowledge-connection-type': 'cli' } })).json();
  const documentId = async (documentPath: string): Promise<string> => {
    const response = await fetch(
      url(v1(`documents/lookup?${new URLSearchParams({ path: `${documentPath}.md` })}`)),
      { headers: { 'openknowledge-connection-type': 'cli' } },
    );
    const body = await response.json();
    expect(response.status, JSON.stringify(body)).toBe(200);
    return body.id;
  };
  const listedById = (id: string) =>
    fetch(url(v1(`documents/${encodeURIComponent(id)}/versions?limit=50`)), {
      headers: { 'openknowledge-connection-type': 'cli' },
    });
  const versionById = (id: string, version: string) =>
    fetch(url(v1(`documents/${encodeURIComponent(id)}/versions/${encodeURIComponent(version)}`)), {
      headers: { 'openknowledge-connection-type': 'cli' },
    });
  const historyById = async (id: string): Promise<string[]> => {
    const response = await listedById(id);
    const body = await response.json();
    expect(response.status, JSON.stringify(body)).toBe(200);
    return (body.items as { version: string }[]).map((entry) => entry.version);
  };
  const history = async (documentPath: string): Promise<string[]> =>
    historyById(await documentId(documentPath));
  const sidebar = async (): Promise<string[]> =>
    (await fetchBrainListing(url(''), { recursive: false })).items
      .map((entry) => `${entry.kind}:${entry.path}`)
      .sort();
  const gone = (path: string) =>
    expect(access(join(folder, path))).rejects.toMatchObject({ code: 'ENOENT' });

  const storedAttachments = async (count: number): Promise<string[]> => {
    const root = join(stateRoot, 'brains', server?.localBrain.project.projectId ?? '', 'trash');
    const stored = async () =>
      Object.fromEntries(
        await Promise.all(
          (await readdir(root).catch(() => [])).map(async (entry) => [
            (await readdir(join(root, entry)))[0] ?? '',
            join(root, entry),
          ]),
        ),
      ) as Record<string, string>;
    await waitWithinTestBudget(
      `the trash holding ${count} attachments`,
      async () => {
        await server?.localBrain.files.reconcile();
        return Object.keys(await stored()).length === count;
      },
      { timeoutMs: 30_000 },
    );
    return Object.keys(await stored()).sort();
  };
  const storedAttachment = async (leaf: string): Promise<string> => {
    const root = join(stateRoot, 'brains', server?.localBrain.project.projectId ?? '', 'trash');
    for (const entry of await readdir(root))
      if ((await readdir(join(root, entry))).includes(leaf)) return join(root, entry, leaf);
    throw new Error(`No stored copy of ${leaf}`);
  };

  const images = (): string[] =>
    (server?.localBrain.storage.docRegistry.folderGraph() ?? [])
      .flatMap((entry) => (entry.assets ?? []).map((asset) => asset.path))
      .sort();

  test('a deleted folder comes back with its pages, their history and its files byte-exact', async () => {
    const [notesV1Version] = await history('trip/notes');
    expect(notesV1Version).toEqual(expect.any(String));
    const notesV2 = '# Notes v2\n\n![Map](map.png)\n';
    const written = await writePage('trip/notes', notesV2);
    expect(written.status).toBe(200);
    await server?.localBrain.files.reconcile();
    const notesId = await documentId('trip/notes');
    const versionsBefore = await historyById(notesId);
    expect(versionsBefore[0]).not.toBe(notesV1Version);
    const listedBefore = await sidebar();
    expect(images()).toEqual(['kept/scan.pdf', 'trip/map.png', 'trip/photos/beach.jpg']);

    await server?.runtime.maintenance;
    const deleted = await deletePath({ kind: 'folder', path: 'trip', includeDeleted: true });
    expect(deleted.status, JSON.stringify(deleted.body)).toBe(200);
    expect(deletedDocumentIds(deleted.body)).toEqual([notesId]);
    const entryId = deleted.body.trashEntry.id as string;
    expect(entryId).toEqual(expect.any(String));
    expect(await storedAttachments(2)).toEqual(['beach.jpg', 'map.png']);
    await gone('trip');
    expect(await historyById(notesId)).toEqual(versionsBefore);
    expect(images()).toEqual(['kept/scan.pdf']);

    const listing = await listTrash();
    expect(listing).toMatchObject({
      retentionDays: 30,
      nextCursor: null,
      items: [
        {
          id: entryId,
          kind: 'folder',
          path: 'trip',
          bytes: map.length + beach.length + notesV2.length,
          fileCount: 3,
        },
      ],
    });
    expect(lifetimeOf(listing.items[0])).toBe(30 * DAY_MS);
    const trashRoot = join(
      stateRoot,
      'brains',
      server?.localBrain.project.projectId ?? '',
      'trash',
    );
    expect(await readFile(await storedAttachment('map.png'))).toEqual(map);

    const restored = await restore(entryId);
    expect(restored.status, JSON.stringify(restored.body)).toBe(200);
    expect(restored.body).toMatchObject({
      entry: { id: entryId, path: 'trip' },
      restoredPath: 'trip',
    });
    expect(await readFile(join(folder, 'trip/notes.md'), 'utf8')).toBe(notesV2);
    expect(await readFile(join(folder, 'trip/map.png'))).toEqual(map);
    expect(await readFile(join(folder, 'trip/photos/beach.jpg'))).toEqual(beach);
    await server?.localBrain.files.reconcile();
    expect(images()).toEqual(['kept/scan.pdf', 'trip/map.png', 'trip/photos/beach.jpg']);
    const served = await fetch(url('/trip/map.png'), {
      headers: { 'openknowledge-connection-type': 'cli' },
    });
    expect(served.status).toBe(200);
    expect(Buffer.from(await served.arrayBuffer())).toEqual(map);
    const versionsAfter = await history('trip/notes');
    expect(versionsAfter).toHaveLength(versionsBefore.length);
    expect(versionsAfter.at(-1)).toBe(versionsBefore.at(-1));
    expect(await sidebar()).toEqual(listedBefore);
    expect(await listTrash()).toMatchObject({ items: [], nextCursor: null });
    expect(await readdir(trashRoot)).toEqual([]);
    await expect(server?.localBrain.files.reconcile()).resolves.toMatchObject({
      conflicts: [],
      namespaceChanges: [],
    });
    expect(await restore(entryId)).toMatchObject({
      status: 200,
      body: { restoredPath: 'trip', filesMissing: false },
    });

    const rolledBack = await post(
      v1(
        `documents/${encodeURIComponent(await documentId('trip/notes'))}/versions/${encodeURIComponent(notesV1Version ?? '')}/restore`,
      ),
      {},
    );
    expect(rolledBack.status, JSON.stringify(rolledBack.body)).toBe(200);
    await server?.localBrain.files.reconcile();
    expect(await readFile(join(folder, 'trip/notes.md'), 'utf8')).toBe(
      '# Notes v1\n\n![Map](map.png)\n',
    );
  }, 60000);

  test('holding a folder for a delete waits for an image sync pass that is already running', async () => {
    const lane = server?.localBrain.assets;
    if (!lane) throw new Error('the project has no image catalog');
    const order: string[] = [];
    const pass = lane.reconcile().then(() => order.push('pass ended'));
    const release = await lane.hold('trip');
    order.push('held');
    await pass;
    release();
    expect(order).toEqual(['pass ended', 'held']);
  });

  test('a deleted page comes back, and a folder restored into a taken name lands under the first free name', async () => {
    const pageDocumentId = await documentId('kept/page');
    const page = await deletePath({ kind: 'file', path: 'kept/page.md' });
    expect(page.status, JSON.stringify(page.body)).toBe(200);
    expect(page.body).toMatchObject({ document: { id: pageDocumentId, path: 'kept/page.md' } });
    await server?.settleProjection(5000);
    await gone('kept/page.md');
    const listing = await listTrash();
    expect(listing).toMatchObject({
      retentionDays: 30,
      items: [
        { id: page.body.trashEntry.id, kind: 'document', path: 'kept/page.md', fileCount: 1 },
      ],
    });
    expect(lifetimeOf(listing.items[0])).toBe(30 * DAY_MS);

    expect(await restore(page.body.trashEntry.id)).toMatchObject({
      status: 200,
      body: { restoredPath: 'kept/page.md' },
    });
    await server?.settleProjection(5000);
    expect(await readFile(join(folder, 'kept/page.md'), 'utf8')).toBe('# Page\n');
    expect(await history('kept/page')).not.toEqual([]);

    const folderDelete = await deletePath({ kind: 'folder', path: 'trip' });
    expect(folderDelete.status).toBe(200);
    expect(await fileActions.createFolder({ path: 'trip' })).toMatchObject({ status: 201 });
    expect(await restore(folderDelete.body.trashEntry.id)).toMatchObject({
      status: 200,
      body: { restoredPath: 'trip-1' },
    });
    await server?.settleProjection(5000);
    expect(await readFile(join(folder, 'trip-1/notes.md'), 'utf8')).toBe(notesV1);
    expect(await history('trip-1/notes')).not.toEqual([]);
    expect((await listTrash()).items).toEqual([]);
    await expect(server?.localBrain.files.reconcile()).resolves.toMatchObject({
      conflicts: [],
      namespaceChanges: [],
    });
  }, 60000);

  test('an attachment whose folder above its own is now a link row comes back in the folder the link points to', async () => {
    await server?.opening;
    await writeFile(join(folder, 'trip/photos/caption.md'), '# Caption\n');
    await server?.localBrain.files.reconcile();
    const asset = await deletePath({ kind: 'asset', path: 'trip/photos/beach.jpg' });
    expect(asset.status, JSON.stringify(asset.body)).toBe(200);
    await gone('trip/photos/beach.jpg');
    await mkdir(join(folder, 'elsewhere/photos'), { recursive: true });
    await rm(join(folder, 'trip'), { recursive: true });
    await symlink('elsewhere', join(folder, 'trip'));
    await server?.localBrain.files.reconcile();
    expect(server?.localBrain.storage.docRegistry.symlinkAt?.('trip')).toBeDefined();

    const restored = await restore(asset.body.trashEntry.id);
    expect(restored, JSON.stringify(restored.body)).toMatchObject({
      status: 200,
      body: { restoredPath: 'elsewhere/photos/beach.jpg', filesMissing: false },
    });
    expect(await readFile(join(folder, 'elsewhere/photos/beach.jpg'))).toEqual(beach);
    await gone('beach.jpg');
    expect((await lstat(join(folder, 'trip'))).isSymbolicLink()).toBe(true);
    expect(await readdir(trashRoot())).toEqual([]);
  }, 60000);

  test('emptying the trash deletes what it holds for good', async () => {
    const deleted = await deletePath({ kind: 'folder', path: 'trip' });
    expect(deleted.status).toBe(200);
    expect(await emptyTrash()).toMatchObject({ status: 200, body: { removed: 1 } });
    expect(await listTrash()).toMatchObject({ items: [], nextCursor: null });
    expect(await restore(deleted.body.trashEntry.id)).toMatchObject({
      status: 404,
    });
    expect(await server?.settleProjection(5000)).toBe(true);
    await gone('trip');
  }, 60000);

  const deleteForGood = (id: string) => send('DELETE', v1(`trash/${encodeURIComponent(id)}`), {});

  test('deleting one entry for good ends it, erases its page once settled, and leaves the other entry', async () => {
    const notesId = await documentId('trip/notes');
    const trip = await deletePath({ kind: 'folder', path: 'trip' });
    const kept = await deletePath({ kind: 'folder', path: 'kept' });
    expect([trip.status, kept.status]).toEqual([200, 200]);
    const tripId: string = trip.body.trashEntry.id;
    const keptId: string = kept.body.trashEntry.id;
    expect((await listedById(notesId)).status).toBe(200);

    expect(await deleteForGood(tripId)).toMatchObject({
      status: 200,
      body: { id: tripId, kind: 'folder', path: 'trip', fileCount: 3 },
    });

    expect((await listTrash()).items.map(({ id }) => id)).toEqual([keptId]);
    expect(await restore(tripId)).toMatchObject({ status: 404 });
    await waitWithinTestBudget(
      'the erase of the folder deleted for good',
      async () => (await listedById(notesId)).status === 404,
      { timeoutMs: 30_000 },
    );
    await gone('trip');
    expect(await restore(keptId)).toMatchObject({
      status: 200,
      body: { restoredPath: 'kept' },
    });
    await server?.settleProjection(5000);
    expect(await readFile(join(folder, 'kept/page.md'), 'utf8')).toBe('# Page\n');
    expect(await history('kept/page')).not.toEqual([]);
  }, 60000);

  test('the list counts every entry across its pages only when asked', async () => {
    for (const request of [
      { kind: 'file', path: 'kept/page.md' },
      { kind: 'asset', path: 'kept/scan.pdf' },
      { kind: 'asset', path: 'trip/photos/beach.jpg' },
    ] as const)
      expect((await deletePath(request)).status).toBe(200);

    const counts: unknown[] = [];
    const listed: string[] = [];
    let cursor: string | null = null;
    do {
      const query = new URLSearchParams({ limit: '2', includeTotalCount: 'true' });
      if (cursor !== null) query.set('cursor', cursor);
      const page: TrashListing & { totalCount?: number } = await (
        await fetch(url(v1(`trash?${query}`)), {
          headers: { 'openknowledge-connection-type': 'cli' },
        })
      ).json();
      counts.push(page.totalCount);
      listed.push(...page.items.map(({ id }) => id));
      cursor = page.nextCursor;
    } while (cursor !== null);

    expect(listed).toHaveLength(3);
    expect(counts).toEqual([3, 3]);
    expect(await listTrash()).not.toHaveProperty('totalCount');
    expect(
      await (
        await fetch(url(v1('trash?includeTotalCount=false')), {
          headers: { 'openknowledge-connection-type': 'cli' },
        })
      ).json(),
    ).not.toHaveProperty('totalCount');
  }, 60000);

  test('deleting an entry for good answers not found when it was never held, stale once restored, and not found once it is erased', async () => {
    const page = await deletePath({ kind: 'file', path: 'kept/page.md' });
    const asset = await deletePath({ kind: 'asset', path: 'kept/scan.pdf' });
    expect([page.status, asset.status]).toEqual([200, 200]);
    const pageId: string = page.body.trashEntry.id;
    const assetId: string = asset.body.trashEntry.id;

    expect(await deleteForGood('never-held')).toMatchObject({
      status: 404,
      body: { code: 'NOT_FOUND' },
    });
    expect(await restore(pageId)).toMatchObject({ status: 200 });
    expect(await deleteForGood(pageId)).toMatchObject({ status: 409 });
    await server?.settleProjection(5000);
    expect(await readFile(join(folder, 'kept/page.md'), 'utf8')).toBe('# Page\n');

    expect(await deleteForGood(assetId)).toMatchObject({ status: 200 });
    await waitWithinTestBudget(
      'the erase of the attachment deleted for good',
      async () => (await deleteForGood(assetId)).status === 404,
      { timeoutMs: 30_000 },
    );
    expect(await listTrash()).toMatchObject({ items: [] });
  }, 60000);

  test('the list, an entry read and a restore refuse a connection type the server does not take', async () => {
    const page = await deletePath({ kind: 'file', path: 'kept/page.md' });
    const pageId: string = page.body.trashEntry.id;
    const unaccepted = { 'openknowledge-connection-type': 'spaceship' };

    const listed = await fetch(url(v1('trash')), { headers: unaccepted });
    const entry = await fetch(url(v1(`trash/${encodeURIComponent(pageId)}`)), {
      headers: unaccepted,
    });
    const restored = await fetch(url(v1(`trash/${encodeURIComponent(pageId)}/restore`)), {
      method: 'POST',
      headers: { ...unaccepted, 'content-type': 'application/json' },
      body: '{}',
    });

    expect({ list: listed.status, entry: entry.status, restore: restored.status }).toEqual({
      list: 400,
      entry: 400,
      restore: 400,
    });
    expect((await listTrash()).items.map(({ id }) => id)).toEqual([pageId]);
  }, 60000);

  test('the list and an entry read accept a malformed session ID, and a restore refuses it', async () => {
    const page = await deletePath({ kind: 'file', path: 'kept/page.md' });
    const pageId: string = page.body.trashEntry.id;
    const malformed = asCli({ headers: { 'openknowledge-session-id': 'bad connection' } });

    const listed = await fetch(url(v1('trash')), malformed);
    const entry = await fetch(url(v1(`trash/${encodeURIComponent(pageId)}`)), malformed);
    const restored = await fetch(
      url(v1(`trash/${encodeURIComponent(pageId)}/restore`)),
      asCli({
        method: 'POST',
        headers: {
          'openknowledge-session-id': 'bad connection',
          'content-type': 'application/json',
        },
        body: '{}',
      }),
    );

    expect({
      list: listed.status,
      listed: (await listed.json()).items.map(({ id }: { id: string }) => id),
      entry: entry.status,
      restore: restored.status,
    }).toEqual({ list: 200, listed: [pageId], entry: 200, restore: 400 });
    expect((await listTrash()).items.map(({ id }) => id)).toEqual([pageId]);
  }, 60000);

  test('the list and a restore answer the callers the server admits and refuse a file page', async () => {
    const page = await deletePath({ kind: 'file', path: 'kept/page.md' });
    const pageId: string = page.body.trashEntry.id;
    const listed = async (origin?: string) => {
      const response = await fetch(
        url(v1('trash')),
        asCli(origin === undefined ? {} : { headers: { origin } }),
      );
      return { status: response.status, body: await response.json() };
    };

    expect(await listed()).toMatchObject({ status: 200, body: { items: [{ id: pageId }] } });
    expect(await listed(new URL(url('')).origin)).toMatchObject({
      status: 200,
      body: { items: [{ id: pageId }] },
    });
    expect(await listed('file://')).toMatchObject({ status: 403 });

    const fromFilePage = await fetch(url(v1(`trash/${encodeURIComponent(pageId)}/restore`)), {
      method: 'POST',
      headers: {
        'openknowledge-connection-type': 'cli',
        origin: 'file://',
        'content-type': 'application/json',
      },
      body: '{}',
    });
    expect(fromFilePage.status).toBe(403);
    expect((await listTrash()).items.map(({ id }) => id)).toEqual([pageId]);
  }, 60000);

  test('an agent deletes one entry for good with the trash tool, and its list then holds only the other entry', async () => {
    const trip = await deletePath({ kind: 'folder', path: 'trip' });
    const page = await deletePath({ kind: 'file', path: 'kept/page.md' });
    const client = await connectFetchMcpClient(url('/brain-mcp'), fetch);
    try {
      expect((await client.listTools()).tools.map(({ name }) => name)).toContain('trash');
      const removed = await client.callTool({
        name: 'trash',
        arguments: { op: { kind: 'delete', entryId: trip.body.trashEntry.id } },
      });
      expect(removed.isError).not.toBe(true);
      expect(removed.structuredContent).toMatchObject({
        id: trip.body.trashEntry.id,
        path: 'trip',
      });
      const listed = await client.callTool({ name: 'trash', arguments: { op: { kind: 'list' } } });
      expect(listed.structuredContent).toMatchObject({
        items: [{ id: page.body.trashEntry.id }],
      });
      expect((listed.structuredContent as { items: unknown[] }).items).toHaveLength(1);
    } finally {
      await client.close();
    }
  }, 60000);

  test('a deleted page answers its history by its document ID until the trash is emptied', async () => {
    const written = await writePage('kept/page', '# Page v2\n');
    expect(written.status).toBe(200);
    expect(
      await fileActions.move({
        kind: 'file',
        fromPath: 'kept/page.md',
        toPath: 'kept/memo.md',
      }),
    ).toMatchObject({ status: 200 });
    await server?.localBrain.files.reconcile();
    const id = await documentId('kept/memo');
    const versions = await historyById(id);
    expect(versions.filter((version) => version.startsWith('r.'))).toHaveLength(1);
    expect(versions.length).toBeGreaterThanOrEqual(2);

    const deleted = await deletePath({ kind: 'file', path: 'kept/memo.md' });
    expect(deleted.status, JSON.stringify(deleted.body)).toBe(200);
    expect(await historyById(id)).toEqual(versions);
    for (const version of versions) expect((await versionById(id, version)).status).toBe(200);

    expect(await emptyTrash()).toMatchObject({ status: 200, body: { removed: 1 } });
    expect((await listedById(id)).status).toBe(404);
    for (const version of versions) expect((await versionById(id, version)).status).toBe(404);
  }, 60000);

  const trashRoot = () =>
    join(stateRoot, 'brains', server?.localBrain.project.projectId ?? '', 'trash');

  test.skipIf(process.platform === 'win32' || process.getuid?.() === 0)(
    'a folder delete whose attachments the trash cannot take yet leaves them where they are, and its restore returns every file',
    async () => {
      const versionsBefore = await history('trip/notes');
      await mkdir(trashRoot(), { recursive: true });
      await chmod(trashRoot(), 0o500);
      const notesId = await documentId('trip/notes');
      let deleted: Awaited<ReturnType<typeof deletePath>>;
      try {
        deleted = await deletePath({ kind: 'folder', path: 'trip', includeDeleted: true });
        await server?.localBrain.files.reconcile();
        await server?.localBrain.files.reconcile();
        expect(await readFile(join(folder, 'trip/map.png'))).toEqual(map);
        expect(await readFile(join(folder, 'trip/photos/beach.jpg'))).toEqual(beach);
        expect(await readdir(trashRoot())).toEqual([]);
      } finally {
        await chmod(trashRoot(), 0o700);
      }
      expect(deleted.status, JSON.stringify(deleted.body)).toBe(200);
      expect(deletedDocumentIds(deleted.body)).toEqual([notesId]);

      expect(await restore(deleted.body.trashEntry.id)).toMatchObject({
        status: 200,
        body: { restoredPath: 'trip', filesMissing: false },
      });
      await server?.settleProjection(5000);
      expect(await history('trip/notes')).toEqual(versionsBefore);
      expect(await readFile(join(folder, 'trip/notes.md'), 'utf8')).toBe(notesV1);
      expect(await readFile(join(folder, 'trip/map.png'))).toEqual(map);
      expect(await readFile(join(folder, 'trip/photos/beach.jpg'))).toEqual(beach);
      expect(await listTrash()).toMatchObject({ items: [], nextCursor: null });
    },
    60000,
  );

  test('a permanent delete erases what it deletes and keeps nothing in the trash', async () => {
    const notesId = await documentId('trip/notes');
    const folderDelete = await deletePath({
      kind: 'folder',
      path: 'trip',
      permanent: true,
      includeDeleted: true,
    });
    expect(folderDelete).toMatchObject({ status: 200 });
    expect(folderDelete.body).toMatchObject({ folder: { path: 'trip' }, trashEntry: null });
    expect(deletedDocumentIds(folderDelete.body)).toEqual([notesId]);
    const assetDelete = await deletePath({
      kind: 'asset',
      path: 'kept/scan.pdf',
      permanent: true,
    });
    expect(assetDelete).toMatchObject({ status: 200 });
    expect(assetDelete.body).toMatchObject({ asset: { path: 'kept/scan.pdf' }, trashEntry: null });
    await gone('trip');
    await gone('kept/scan.pdf');
    expect(await listTrash()).toMatchObject({ items: [], nextCursor: null });
    expect(await readdir(trashRoot()).catch(() => [])).toEqual([]);
  }, 60000);

  test.skipIf(process.platform === 'win32' || process.getuid?.() === 0)(
    'a restore whose file move failed says its files are missing, and a retried restore finishes the move',
    async () => {
      const deleted = await deletePath({ kind: 'folder', path: 'trip' });
      const entryId = deleted.body.trashEntry.id as string;
      await chmod(folder, 0o555);
      let failed: Awaited<ReturnType<typeof restore>>;
      try {
        failed = await restore(entryId);
      } finally {
        await chmod(folder, 0o755);
      }
      expect(failed, JSON.stringify(failed.body)).toMatchObject({
        status: 200,
        body: { restoredPath: 'trip', filesMissing: true },
      });
      expect(await history('trip/notes')).not.toEqual([]);
      expect((await listTrash()).items).toEqual([]);

      const retried = await restore(entryId);
      expect(retried, JSON.stringify(retried.body)).toMatchObject({
        status: 200,
        body: { restoredPath: 'trip', filesMissing: false },
      });
      await server?.settleProjection(5000);
      expect(await readFile(join(folder, 'trip/notes.md'), 'utf8')).toBe(notesV1);
      expect(await readFile(join(folder, 'trip/map.png'))).toEqual(map);
      expect(await readFile(join(folder, 'trip/photos/beach.jpg'))).toEqual(beach);
      expect(await listTrash()).toMatchObject({ items: [], nextCursor: null });
      await expect(server?.localBrain.files.reconcile()).resolves.toMatchObject({
        conflicts: [],
        namespaceChanges: [],
      });
    },
    60000,
  );

  test('a restore says so when the files it recorded are no longer in the trash', async () => {
    const deleted = await deletePath({ kind: 'folder', path: 'trip' });
    const entryId = deleted.body.trashEntry.id as string;
    await storedAttachments(2);
    await rm(dirname(await storedAttachment('map.png')), { recursive: true });

    const restored = await restore(entryId);
    expect(restored, JSON.stringify(restored.body)).toMatchObject({
      status: 200,
      body: { restoredPath: 'trip', filesMissing: true },
    });
    expect(await readFile(join(folder, 'trip/notes.md'), 'utf8')).toBe(notesV1);
    expect(await history('trip/notes')).not.toEqual([]);
    await gone('trip/map.png');
    expect(await listTrash()).toMatchObject({ items: [] });
  }, 60000);

  test('a page whose folder was deleted comes back in the nearest folder that is still there', async () => {
    const page = await deletePath({ kind: 'file', path: 'kept/page.md' });
    const folderDelete = await deletePath({ kind: 'folder', path: 'kept' });
    expect(folderDelete.status, JSON.stringify(folderDelete.body)).toBe(200);
    expect((await listTrash()).items).toHaveLength(2);

    expect(await restore(page.body.trashEntry.id)).toMatchObject({
      status: 200,
      body: { restoredPath: 'page.md' },
    });
    await server?.settleProjection(5000);
    expect(await readFile(join(folder, 'page.md'), 'utf8')).toBe('# Page\n');
    expect(await history('page')).not.toEqual([]);
    expect(await restore(folderDelete.body.trashEntry.id)).toMatchObject({ status: 200 });
  }, 60000);
});
