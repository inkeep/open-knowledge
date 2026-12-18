import { mkdtemp, rm, symlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  createPublicApiClient,
  knownRows,
  type PublicApiClient,
} from '@inkeep/openknowledge-core/public-api';
import type { FileEntry, FilePage, ListedFile } from '@inkeep/openknowledge-core/schemas/api';
import { type BrainRuntime, createBrainRuntime } from '@inkeep/openknowledge-server/brain-runtime';
import { ARCHIVE_OFF } from '@inkeep/openknowledge-sqlite-storage/archive/archive-mode';
import {
  applyMigrationBundle,
  createBrainStorageProviders,
  migrations,
  openNodeSqliteDb,
} from '@inkeep/openknowledge-sqlite-storage/node-storage';
import { afterAll, afterEach, beforeAll, describe, expect, test, vi } from 'vitest';
import {
  call,
  type FolderHostSandbox,
  fileActions,
  makeFolderHostSandbox,
} from './folder-host-rig.test-helper.ts';
import { localTokenResolver } from './token-resolver.ts';

const SETTLED = { timeout: 20_000, interval: 100 };
const PNG = `\x89PNG\r\n\x1a\n${'p'.repeat(52)}`;

type ListQuery = NonNullable<Parameters<PublicApiClient['brains']['files']['list']>[0]['query']>;

function pageOf(answer: Awaited<ReturnType<PublicApiClient['brains']['files']['list']>>): FilePage {
  if (answer.status !== 200)
    throw new Error(`expected a page, the listing answered ${answer.status}`);
  return answer.body;
}

async function listPage(api: PublicApiClient, brainId: string, query: ListQuery = {}) {
  return pageOf(await api.brains.files.list({ params: { brainId }, query }));
}

async function listAll(api: PublicApiClient, brainId: string, query: ListQuery = {}) {
  const items: ListedFile[] = [];
  let cursor: string | undefined;
  do {
    const page = await listPage(api, brainId, {
      ...query,
      ...(cursor === undefined ? {} : { cursor }),
    });
    items.push(...knownRows(page.items));
    cursor = page.nextCursor ?? undefined;
  } while (cursor !== undefined);
  return items;
}

const pathsOf = (items: readonly FileEntry[]) => knownRows(items).map((item) => item.path);

function withoutListingFields(row: ListedFile): ListedFile {
  if (!('historyBytes' in row)) return row;
  const { historyBytes: _historyBytes, ...item } = row;
  return item;
}

function entryAt(items: readonly ListedFile[], path: string): ListedFile {
  const found = items.find((item) => item.path === path);
  if (found === undefined) throw new Error(`nothing listed at ${path}`);
  return found;
}

const ROOT_FILES = {
  'Banana.md': 'b'.repeat(10),
  'data.csv': 'c'.repeat(20),
  'apple.md': 'a'.repeat(30),
  'file10.md': 'd'.repeat(40),
  'file2.md': 'e'.repeat(50),
  'logo.png': PNG,
  'guides/setup.md': '# Setup\n',
  'guides/deep/inner.md': '# Inner\n',
};

const ROOT_PATHS = [
  'apple.md',
  'Banana.md',
  'broken.md',
  'data.csv',
  'empty',
  'file2.md',
  'file10.md',
  'guides',
  'logo.png',
  'setup-link.md',
  'shortcut',
];

describe('/files on a local folder host', () => {
  let sandbox: FolderHostSandbox;
  let api: PublicApiClient;
  let url: string;
  let brainId: string;
  let root: ListedFile[];

  beforeAll(async () => {
    sandbox = await makeFolderHostSandbox(ROOT_FILES);
    await symlink('guides', join(sandbox.folder, 'shortcut'));
    await symlink('guides/setup.md', join(sandbox.folder, 'setup-link.md'));
    await symlink('missing.md', join(sandbox.folder, 'broken.md'));
    const host = await sandbox.start();
    url = host.url;
    brainId = host.localBrain.project.projectId;
    api = createPublicApiClient({
      validation: 'full',
      origin: url,
      connection: { connectionType: 'cli' },
    });
    expect((await fileActions(host).createFolder({ path: 'empty' })).status).toBe(201);
    root = await vi.waitFor(async () => {
      const items = await listAll(api, brainId);
      expect(pathsOf(items)).toEqual(ROOT_PATHS);
      expect(pathsOf(await listAll(api, brainId, { recursive: true }))).toEqual(
        expect.arrayContaining(['guides/setup.md', 'guides/deep/inner.md']),
      );
      return items;
    }, SETTLED);
  }, 60_000);

  afterAll(async () => {
    await sandbox?.close();
  });

  test('the root is listed by default in natural name order, kept out of every cache and with no ETag', async () => {
    const response = await fetch(`${url}/v1/brains/${brainId}/files`, {
      headers: { 'openknowledge-connection-type': 'cli' },
    });
    expect(response.status).toBe(200);
    expect(response.headers.get('cache-control')).toBe('no-store');
    expect(response.headers.get('etag')).toBeNull();
    const page = (await response.json()) as FilePage;
    expect(pathsOf(page.items)).toEqual(ROOT_PATHS);
    expect(page.nextCursor).toBeNull();
    expect(page.folderRevision).toEqual(expect.any(String));
    expect(page).not.toHaveProperty('totalCount');
  });

  test('kind keeps one kind or several', async () => {
    expect(pathsOf(await listAll(api, brainId, { kind: ['folder'] }))).toEqual(['empty', 'guides']);
    expect(pathsOf(await listAll(api, brainId, { kind: ['symlink'] }))).toEqual([
      'broken.md',
      'setup-link.md',
      'shortcut',
    ]);
    expect(pathsOf(await listAll(api, brainId, { kind: ['document', 'asset'] }))).toEqual([
      'apple.md',
      'Banana.md',
      'data.csv',
      'file2.md',
      'file10.md',
      'logo.png',
    ]);
  });

  test('a folder is selected by ID, by path, or through a link to it, and its items carry their real paths', async () => {
    const guides = entryAt(root, 'guides');
    const byId = await listAll(api, brainId, { folderId: guides.id });
    expect(pathsOf(byId)).toEqual(['guides/deep', 'guides/setup.md']);
    expect(await listAll(api, brainId, { folderPath: 'guides' })).toEqual(byId);
    expect(await listAll(api, brainId, { folderPath: 'shortcut' })).toEqual(byId);
    expect(await listAll(api, brainId, { folderPath: '' })).toEqual(root);
  });

  test('both selectors answer 400, a missing folder 404, and an empty folder lists nothing', async () => {
    const guides = entryAt(root, 'guides');
    await expect(
      api.brains.files.list({
        params: { brainId },
        query: { folderId: guides.id, folderPath: 'guides' },
      }),
    ).rejects.toMatchObject({ code: 'BAD_REQUEST' });
    for (const query of [{ folderPath: 'gone' }, { folderPath: 'apple.md' }]) {
      await expect(
        api.brains.files.list({ params: { brainId }, query }),
        query.folderPath,
      ).rejects.toMatchObject({
        code: 'NOT_FOUND',
        data: { resource: 'folder' },
      });
    }
    const empty = await listPage(api, brainId, { folderPath: 'empty', includeTotalCount: true });
    expect(empty).toMatchObject({ items: [], nextCursor: null, totalCount: 0 });
  });

  test('recursive lists everything under the selected folder but not the folder, and a kind filter still looks inside folders it leaves out', async () => {
    expect(pathsOf(await listAll(api, brainId, { folderPath: 'guides', recursive: true }))).toEqual(
      ['guides/deep', 'guides/deep/inner.md', 'guides/setup.md'],
    );
    const documents = await listAll(api, brainId, { recursive: true, kind: ['document'] });
    expect(pathsOf(documents)).toEqual(
      expect.arrayContaining(['apple.md', 'guides/setup.md', 'guides/deep/inner.md']),
    );
    expect(documents.every((item) => item.kind === 'document')).toBe(true);
    const page = await listPage(api, brainId, { recursive: true, limit: 1 });
    expect(page.folderRevision).toBeNull();
  });

  test('nameOrder compares names naturally, upper first, lower first or by bytes', async () => {
    const documents = (nameOrder: ListQuery['nameOrder']) =>
      listAll(api, brainId, { kind: ['document'], nameOrder }).then(pathsOf);
    expect(await documents('natural')).toEqual([
      'apple.md',
      'Banana.md',
      'data.csv',
      'file2.md',
      'file10.md',
    ]);
    expect(await documents('upper')).toEqual([
      'Banana.md',
      'apple.md',
      'data.csv',
      'file2.md',
      'file10.md',
    ]);
    expect(await documents('lower')).toEqual([
      'apple.md',
      'data.csv',
      'file2.md',
      'file10.md',
      'Banana.md',
    ]);
    expect(await documents('unicode')).toEqual([
      'Banana.md',
      'apple.md',
      'data.csv',
      'file10.md',
      'file2.md',
    ]);
  });

  test.each([
    ['sortBy', ['name', 'extension', 'updatedAt', 'size', 'sizeWithHistory']],
    ['sortOrder', ['asc', 'desc']],
  ] as const)('reports the allowed values for unsupported %s', async (field, allowed) => {
    const response = await fetch(`${url}/v1/brains/${brainId}/files?${field}=invalid`, {
      headers: { 'openknowledge-connection-type': 'cli' },
    });
    expect(response.status).toBe(400);
    expect(await response.json()).toMatchObject({
      code: 'UNSUPPORTED_SORT',
      data: { field, allowed },
    });
  });

  test('sortBy extension orders by extension, then by name, and sortOrder reverses it', async () => {
    const byExtension = await listAll(api, brainId, {
      kind: ['document', 'asset'],
      sortBy: 'extension',
    });
    expect(pathsOf(byExtension)).toEqual([
      'data.csv',
      'apple.md',
      'Banana.md',
      'file2.md',
      'file10.md',
      'logo.png',
    ]);
    const reversed = await listAll(api, brainId, {
      kind: ['document', 'asset'],
      sortBy: 'extension',
      sortOrder: 'desc',
    });
    expect(pathsOf(reversed)).toEqual(pathsOf(byExtension).reverse());
  });

  test('sortBy size puts entries without a size last in both directions', async () => {
    const sizeless = ['broken.md', 'empty', 'guides', 'setup-link.md', 'shortcut'];
    const ascending = await listAll(api, brainId, { sortBy: 'size' });
    expect(pathsOf(ascending)).toEqual([
      'Banana.md',
      'data.csv',
      'apple.md',
      'file10.md',
      'file2.md',
      'logo.png',
      ...sizeless,
    ]);
    const descending = await listAll(api, brainId, { sortBy: 'size', sortOrder: 'desc' });
    expect(pathsOf(descending)).toEqual([
      'logo.png',
      'file2.md',
      'file10.md',
      'apple.md',
      'data.csv',
      'Banana.md',
      ...[...sizeless].reverse(),
    ]);
  });

  test('group puts folders first or last, and descending order never moves the groups', async () => {
    const others = ROOT_PATHS.filter((path) => path !== 'empty' && path !== 'guides');
    expect(pathsOf(await listAll(api, brainId, { group: 'folders' }))).toEqual([
      'empty',
      'guides',
      ...others,
    ]);
    expect(pathsOf(await listAll(api, brainId, { group: 'files' }))).toEqual([
      ...others,
      'empty',
      'guides',
    ]);
    expect(pathsOf(await listAll(api, brainId, { group: 'folders', sortOrder: 'desc' }))).toEqual([
      'guides',
      'empty',
      ...[...others].reverse(),
    ]);
    expect(pathsOf(await listAll(api, brainId, { group: 'files', sortOrder: 'desc' }))).toEqual([
      ...[...others].reverse(),
      'guides',
      'empty',
    ]);
    expect(pathsOf(await listAll(api, brainId, { group: 'none', sortOrder: 'desc' }))).toEqual(
      [...ROOT_PATHS].reverse(),
    );
  });

  test('limit pages the listing and includeTotalCount counts the whole listing on every page', async () => {
    const pages: FilePage[] = [];
    let cursor: string | undefined;
    do {
      const page = await listPage(api, brainId, {
        limit: 4,
        includeTotalCount: true,
        ...(cursor === undefined ? {} : { cursor }),
      });
      pages.push(page);
      cursor = page.nextCursor ?? undefined;
    } while (cursor !== undefined);
    expect(pages.map((page) => page.items.length)).toEqual([4, 4, 3]);
    expect(pages.map((page) => page.totalCount)).toEqual([11, 11, 11]);
    expect(pages.flatMap((page) => pathsOf(page.items))).toEqual(ROOT_PATHS);
  });

  test('includeDownloadLink gives each asset a null link on a local server', async () => {
    const [asset] = await listAll(api, brainId, { kind: ['asset'], includeDownloadLink: true });
    expect(asset).toMatchObject({
      kind: 'asset',
      path: 'logo.png',
      status: 'complete',
      link: null,
      expiresAt: null,
    });
    const [plain] = await listAll(api, brainId, { kind: ['asset'] });
    expect(plain).not.toHaveProperty('link');
  });

  test('a cursor sent with other filters answers cursor_mismatch, and one the server did not issue answers 400', async () => {
    const first = await listPage(api, brainId, { limit: 2 });
    const cursor = first.nextCursor ?? undefined;
    expect(cursor).toBeDefined();
    await expect(
      api.brains.files.list({ params: { brainId }, query: { limit: 2, cursor, group: 'folders' } }),
    ).rejects.toMatchObject({ code: 'CURSOR_MISMATCH' });
    expect(await listPage(api, brainId, { limit: 2, cursor })).toMatchObject({
      items: [{ path: 'broken.md' }, { path: 'data.csv' }],
    });
    for (const forged of ['not-a-cursor', 'f1.e30']) {
      const refused = await api.brains.files
        .list({ params: { brainId }, query: { limit: 2, cursor: forged } })
        .then(
          () => undefined,
          (error: unknown) => error,
        );
      expect(refused, forged).toMatchObject({ code: 'BAD_REQUEST' });
      expect(refused, forged).not.toHaveProperty('data.reason');
    }
  });

  test('each single read answers the same item as its /files row', async () => {
    const apple = entryAt(root, 'apple.md');
    expect(apple).toMatchObject({ kind: 'document', brainId });
    expect(apple).toMatchObject({ historyBytes: expect.any(Number) });
    expect(await api.brains.documents.get({ brainId, documentId: apple.id })).toEqual(
      withoutListingFields(apple),
    );
    const guides = entryAt(root, 'guides');
    expect(guides).toMatchObject({ kind: 'folder', hasChildren: true });
    expect(entryAt(root, 'empty')).toMatchObject({ kind: 'folder', hasChildren: false });
    expect(await api.brains.folders.get({ brainId, folderId: guides.id })).toEqual(guides);
    expect(await api.brains.folders.lookup({ brainId, path: 'guides' })).toEqual(guides);
    const deep = entryAt(await listAll(api, brainId, { folderPath: 'guides' }), 'guides/deep');
    expect(await api.brains.folders.lookup({ brainId, path: 'guides/deep' })).toEqual(deep);
    expect(await api.brains.folders.lookup({ brainId, path: 'shortcut' })).toEqual(guides);
    expect(await api.brains.folders.lookup({ brainId, path: 'shortcut/deep' })).toEqual(deep);
  });

  test('every kind names the brain that holds it by its ID, also when the request names the brain by the local alias', async () => {
    expect(brainId).not.toBe('local');
    const byAlias = await listAll(api, 'local', { recursive: true });
    expect(new Set(byAlias.map((item) => item.kind))).toEqual(
      new Set(['document', 'asset', 'folder', 'symlink']),
    );
    for (const item of byAlias) expect(item, item.path).toMatchObject({ brainId });
    expect(byAlias).toEqual(await listAll(api, brainId, { recursive: true }));
    const guides = entryAt(byAlias, 'guides');
    expect(await api.brains.folders.get({ brainId: 'local', folderId: guides.id })).toEqual(guides);
    expect(await api.brains.folders.lookup({ brainId: 'local', path: 'guides' })).toEqual(guides);
    const shortcut = entryAt(byAlias, 'shortcut');
    expect(await api.brains.symlinks.get({ brainId: 'local', symlinkId: shortcut.id })).toEqual(
      shortcut,
    );
  });

  test('a folder lookup refuses an empty path and answers 404 for a path that holds no folder, a link to a document included', async () => {
    const empty = await fetch(`${url}/v1/brains/${brainId}/folders/lookup?path=`, {
      headers: { 'openknowledge-connection-type': 'cli' },
    });
    expect(empty.status).toBe(400);
    for (const path of ['apple.md', 'gone', 'setup-link.md'])
      await expect(api.brains.folders.lookup({ brainId, path }), path).rejects.toMatchObject({
        code: 'NOT_FOUND',
        data: { resource: 'folder' },
      });
  });

  test('a link reads as its row, naming what it reaches now, or null when it is broken', async () => {
    const setup = entryAt(await listAll(api, brainId, { folderPath: 'guides' }), 'guides/setup.md');
    const guides = entryAt(root, 'guides');
    const working = entryAt(root, 'setup-link.md');
    expect(working).toMatchObject({
      kind: 'symlink',
      linkTarget: 'guides/setup.md',
      resolved: { kind: 'document', documentId: setup.id },
    });
    expect(await api.brains.symlinks.get({ brainId, symlinkId: working.id })).toEqual(working);
    const folderLink = entryAt(root, 'shortcut');
    expect(folderLink).toMatchObject({ resolved: { kind: 'folder', folderId: guides.id } });
    expect(await api.brains.symlinks.get({ brainId, symlinkId: folderLink.id })).toEqual(
      folderLink,
    );
    const broken = entryAt(root, 'broken.md');
    expect(broken).toMatchObject({ kind: 'symlink', linkTarget: 'missing.md', resolved: null });
    expect(await api.brains.symlinks.get({ brainId, symlinkId: broken.id })).toEqual(broken);
  });
});

describe('/files consistency on a local folder host', () => {
  let sandbox: FolderHostSandbox;
  let api: PublicApiClient;
  let brainId: string;
  let host: Awaited<ReturnType<FolderHostSandbox['start']>>;

  beforeAll(async () => {
    sandbox = await makeFolderHostSandbox({
      'pages/one.md': '# One\n',
      'pages/two.md': '# Two\n',
      'pages/three.md': '# Three\n',
      'other/a.md': '# A\n',
    });
    host = await sandbox.start();
    brainId = host.localBrain.project.projectId;
    api = createPublicApiClient({
      validation: 'full',
      origin: host.url,
      connection: { connectionType: 'cli' },
    });
    await vi.waitFor(async () => {
      expect(pathsOf(await listAll(api, brainId, { folderPath: 'pages' }))).toHaveLength(3);
      expect(pathsOf(await listAll(api, brainId, { folderPath: 'other' }))).toHaveLength(1);
    }, SETTLED);
  }, 60_000);

  afterAll(async () => {
    await sandbox?.close();
  });

  async function created(path: string, content = '# New\n') {
    const response = await api.brains.documents.create({ brainId, path, content });
    expect(response).toMatchObject({ document: { path } });
  }

  test('a folder page cursor answers 412 listing_changed once the folder changed', async () => {
    const first = await listPage(api, brainId, { folderPath: 'pages', limit: 1 });
    const cursor = first.nextCursor ?? undefined;
    expect(cursor).toBeDefined();
    expect(await listPage(api, brainId, { folderPath: 'pages', limit: 1, cursor })).toMatchObject({
      items: [{ path: 'pages/three.md' }],
    });
    await created('pages/four.md');
    await expect(
      api.brains.files.list({
        params: { brainId },
        query: { folderPath: 'pages', limit: 1, cursor },
      }),
    ).rejects.toMatchObject({
      code: 'LISTING_CHANGED',
    });
  });

  test('a recursive listing continues from the snapshot its first page took, whatever was written since', async () => {
    const first = await listPage(api, brainId, { recursive: true, limit: 2 });
    const before = await listAll(api, brainId, { recursive: true });
    await created('other/later.md');
    const rest: ListedFile[] = [];
    let cursor = first.nextCursor ?? undefined;
    while (cursor !== undefined) {
      const page = await listPage(api, brainId, { recursive: true, limit: 2, cursor });
      rest.push(...knownRows(page.items));
      cursor = page.nextCursor ?? undefined;
    }
    expect(pathsOf([...first.items, ...rest])).toEqual(pathsOf(before));
    expect(pathsOf(await listAll(api, brainId, { recursive: true }))).toContain('other/later.md');
  });

  test('a recursive cursor whose snapshot is no longer held answers 412 listing_changed', async () => {
    const first = await listPage(api, brainId, { recursive: true, limit: 1 });
    const cursor = first.nextCursor ?? undefined;
    expect(cursor).toBeDefined();
    for (let index = 0; index < 8; index += 1) {
      const other = await listPage(api, brainId, {
        recursive: true,
        limit: 1,
        sortOrder: index % 2 === 0 ? 'desc' : 'asc',
      });
      expect(other.nextCursor).not.toBeNull();
    }
    await expect(
      api.brains.files.list({ params: { brainId }, query: { recursive: true, limit: 1, cursor } }),
    ).rejects.toMatchObject({ code: 'LISTING_CHANGED' });
  });

  test('a folder page carries the revision folders/revisions answers for it, which moves when a child is added and is null once the folder is gone', async () => {
    expect((await fileActions(host).createFolder({ path: 'watched' })).status).toBe(201);
    const folder = await api.brains.folders.lookup({ brainId, path: 'watched' });
    const revisionNow = async () =>
      (await api.brains.folders.revisions.get({ brainId, folderIds: [folder.id] })).items;
    const empty = await listPage(api, brainId, { folderId: folder.id });
    expect(await revisionNow()).toEqual([{ folderId: folder.id, revision: empty.folderRevision }]);

    await created('watched/child.md');
    const filled = await listPage(api, brainId, { folderId: folder.id });
    expect(pathsOf(filled.items)).toEqual(['watched/child.md']);
    expect(filled.folderRevision).not.toBe(empty.folderRevision);
    expect(await revisionNow()).toEqual([{ folderId: folder.id, revision: filled.folderRevision }]);

    expect((await call(host, 'DELETE', `folders/${encodeURIComponent(folder.id)}`)).status).toBe(
      200,
    );
    expect(await revisionNow()).toEqual([{ folderId: folder.id, revision: null }]);
  });

  test('sortBy updatedAt orders by when each entry last changed, newest first when descending', async () => {
    await created('timeline/zeta.md', '# Zeta\n');
    const zetaWritten = Date.now();
    await vi.waitFor(() => expect(Date.now()).toBeGreaterThan(zetaWritten + 1));
    await created('timeline/alpha.md', '# Alpha\n');
    const ascending = await listAll(api, brainId, { folderPath: 'timeline', sortBy: 'updatedAt' });
    expect(pathsOf(ascending)).toEqual(['timeline/zeta.md', 'timeline/alpha.md']);
    expect(Date.parse(ascending[0]?.updatedAt ?? '')).toBeLessThan(
      Date.parse(ascending[1]?.updatedAt ?? ''),
    );
    expect(
      pathsOf(
        await listAll(api, brainId, {
          folderPath: 'timeline',
          sortBy: 'updatedAt',
          sortOrder: 'desc',
        }),
      ),
    ).toEqual(['timeline/alpha.md', 'timeline/zeta.md']);
  });
});

const BRAIN_ID = '72345678-1234-4234-8234-123456789012';
const TOKEN = 'files-listing-secret';

describe('/files with a listing revision, as OpenKnowledge Cloud serves it', () => {
  const cleanups: Array<() => Promise<void>> = [];

  afterEach(async () => {
    for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
  });

  async function startRevisionedBrain(): Promise<BrainRuntime> {
    const directory = await mkdtemp(join(tmpdir(), 'ok-files-listing-'));
    const db = openNodeSqliteDb(join(directory, 'project.sqlite'));
    cleanups.push(async () => {
      db.close();
      await rm(directory, { recursive: true, force: true });
    });
    await applyMigrationBundle(db, migrations);
    let writes = 0;
    db.onWrites(() => {
      writes += 1;
    });
    const storage = await createBrainStorageProviders({
      archive: ARCHIVE_OFF,
      db,
      brainId: BRAIN_ID,
      holderId: BRAIN_ID,
    });
    const runtime = await createBrainRuntime({
      websiteTransport: { fetch: globalThis.fetch },
      projectId: BRAIN_ID,
      acceptLocalAlias: true,
      storage,
      serverInstanceId: BRAIN_ID,
      maxResidentDocuments: 64,
      principalResolver: localTokenResolver(TOKEN, 'listing-person'),
      storageWriteSequence: () => writes,
    });
    cleanups.push(() => runtime.destroy());
    return runtime;
  }

  function send(runtime: BrainRuntime, path: string, init: RequestInit = {}): Promise<Response> {
    return Promise.resolve(
      runtime.httpApi(
        new Request(`http://project.test/v1/brains/local/${path}`, {
          ...init,
          headers: {
            'openknowledge-connection-type': 'cli',
            authorization: `Bearer ${TOKEN}`,
            ...init.headers,
          },
        }),
      ),
    );
  }

  async function createDocument(runtime: BrainRuntime, path: string) {
    const response = await send(runtime, 'documents', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ path, content: `# ${path}\n` }),
    });
    expect(response.status, await response.clone().text()).toBe(201);
  }

  async function seeded() {
    const runtime = await startRevisionedBrain();
    for (const path of ['a.md', 'b.md', 'c.md', 'notes/d.md']) await createDocument(runtime, path);
    return runtime;
  }

  test('a first page carries an ETag that answers 304 with no body until the listing changes', async () => {
    const runtime = await seeded();
    const first = await send(runtime, 'files?recursive=true');
    expect(first.status).toBe(200);
    expect(first.headers.get('cache-control')).toBe('no-store');
    const etag = first.headers.get('etag');
    expect(etag).toMatch(/^".+"$/);
    expect(pathsOf(((await first.json()) as FilePage).items)).toEqual([
      'a.md',
      'b.md',
      'c.md',
      'notes/d.md',
      'notes',
    ]);

    const unchanged = await send(runtime, 'files?recursive=true', {
      headers: { 'if-none-match': etag ?? '' },
    });
    expect(unchanged.status).toBe(304);
    expect(unchanged.headers.get('etag')).toBe(etag);
    expect(unchanged.headers.get('cache-control')).toBe('no-store');
    expect(await unchanged.text()).toBe('');

    const otherListing = await send(runtime, 'files', { headers: { 'if-none-match': etag ?? '' } });
    expect(otherListing.status).toBe(200);

    await createDocument(runtime, 'e.md');
    const changed = await send(runtime, 'files?recursive=true', {
      headers: { 'if-none-match': etag ?? '' },
    });
    expect(changed.status).toBe(200);
    const newEtag = changed.headers.get('etag');
    expect(newEtag).toMatch(/^".+"$/);
    expect(newEtag).not.toBe(etag);
    expect(pathsOf(((await changed.json()) as FilePage).items)).toContain('e.md');
  });

  test('If-None-Match is ignored on a page with a cursor, and a listing with download links carries no ETag', async () => {
    const runtime = await seeded();
    const first = await send(runtime, 'files?recursive=true&limit=2');
    const etag = first.headers.get('etag') ?? '';
    const { nextCursor } = (await first.json()) as FilePage;
    expect(nextCursor).not.toBeNull();
    const next = await send(
      runtime,
      `files?recursive=true&limit=2&cursor=${encodeURIComponent(nextCursor ?? '')}`,
      {
        headers: { 'if-none-match': etag },
      },
    );
    expect(next.status).toBe(200);
    expect(pathsOf(((await next.json()) as FilePage).items)).toEqual(['c.md', 'notes/d.md']);

    const linked = await send(runtime, 'files?recursive=true&includeDownloadLink=true', {
      headers: { 'if-none-match': etag },
    });
    expect(linked.status).toBe(200);
    expect(linked.headers.get('etag')).toBeNull();
  });

  test('a recursive cursor answers 412 listing_changed once anything in the brain changed', async () => {
    const runtime = await seeded();
    const first = (await (await send(runtime, 'files?recursive=true&limit=2')).json()) as FilePage;
    const next = `files?recursive=true&limit=2&cursor=${encodeURIComponent(first.nextCursor ?? '')}`;
    expect((await send(runtime, next)).status).toBe(200);
    await createDocument(runtime, 'notes/later.md');
    const refused = await send(runtime, next);
    expect(refused.status).toBe(412);
    expect(await refused.json()).toMatchObject({
      code: 'LISTING_CHANGED',
    });
  });
});
