import { DOCUMENT_OPEN_BYTE_LIMIT } from '@inkeep/openknowledge-core';
import { storedDocumentPath } from '@inkeep/openknowledge-core/document-path';
import {
  declaredSortValues,
  FILE_SORT_FIELDS,
  publicApiContract,
} from '@inkeep/openknowledge-core/public-api';
import type { FileEntry } from '@inkeep/openknowledge-core/schemas/api';
import { describe, expect, onTestFinished, test, vi } from 'vitest';
import { walkEverySort } from '../../../test-support/sort-walk.test-helper.ts';
import {
  CursorMismatchError,
  createFileListing,
  createListingRevisionReader,
  type DownloadLink,
  type FileItemOptions,
  type FileListing,
  type FileListingAnswer,
  type FileListingOptions,
  type FileListingQuery,
  fileItemsOf,
  InvalidListingCursorError,
  ListingChangedError,
} from './file-listing.ts';
import { fileTreeOf } from './storage/file-tree.test-helper.ts';
import type {
  StoredAssetRow,
  StoredDocumentRow,
  StoredFileHistory,
  StoredFileTree,
  StoredFolderRow,
  StoredHeadStat,
  StoredListedFileRow,
  StoredSymlinkRow,
  StoredUploadRow,
} from './storage/providers.ts';

const CREATED = Date.UTC(2026, 0, 1);
const EDITED = Date.UTC(2026, 5, 1);

function parentOf(path: string): string | null {
  const cut = path.lastIndexOf('/');
  return cut < 0 ? null : `folder:${path.slice(0, cut)}`;
}

function folder(path: string, hasChildren = false): StoredFolderRow {
  return {
    kind: 'folder',
    id: `folder:${path}`,
    parentFolderId: parentOf(path),
    path,
    createdAt: CREATED,
    updatedAt: CREATED,
    hasChildren,
  };
}

function page(
  path: string,
  executable = false,
  historyBytes = 0,
): StoredDocumentRow & StoredFileHistory {
  return {
    kind: 'document',
    id: `doc:${path}`,
    parentFolderId: parentOf(path),
    path: storedDocumentPath(path),
    createdAt: CREATED,
    updatedAt: CREATED,
    executable,
    historyBytes,
  };
}

function asset(
  path: string,
  fields: Partial<
    Pick<
      StoredAssetRow & StoredFileHistory,
      'id' | 'size' | 'assetClass' | 'updatedAt' | 'historyBytes'
    >
  > = {},
): StoredAssetRow & StoredFileHistory {
  return {
    kind: 'asset',
    id: fields.id ?? `asset:${path}`,
    parentFolderId: parentOf(path),
    path,
    createdAt: CREATED,
    updatedAt: fields.updatedAt ?? CREATED,
    state: 'complete',
    size: fields.size ?? 10,
    assetClass: fields.assetClass ?? 'png',
    contentType: 'application/octet-stream',
    sha256: `sha:${path}`,
    etag: `etag:${path}`,
    executable: false,
    historyBytes: fields.historyBytes ?? 0,
  };
}

function upload(
  path: string,
  state: StoredUploadRow['state'],
  fields: Partial<Pick<StoredUploadRow, 'id' | 'size'>> = {},
): StoredUploadRow & StoredFileHistory {
  return {
    kind: 'asset',
    id: fields.id ?? `upload:${path}`,
    parentFolderId: parentOf(path),
    path,
    createdAt: CREATED,
    updatedAt: CREATED,
    state,
    size: fields.size ?? 4,
    assetClass: 'png',
    historyBytes: 0,
  };
}

function link(path: string, linkTarget: string, resolved: StoredSymlinkRow['resolved']) {
  return {
    kind: 'symlink',
    id: `link:${path}`,
    parentFolderId: parentOf(path),
    path,
    createdAt: CREATED,
    updatedAt: CREATED,
    linkTarget,
    resolved,
  } satisfies StoredSymlinkRow;
}

const QUERY: FileListingQuery = {
  kinds: undefined,
  folder: null,
  recursive: false,
  sortBy: 'name',
  sortOrder: 'asc',
  group: 'none',
  nameOrder: 'natural',
  cursor: undefined,
  limit: 50,
  includeTotalCount: false,
  includeDownloadLink: false,
  ifNoneMatch: undefined,
};

interface Store {
  rows: readonly StoredListedFileRow[];
  folderId: string | null;
  folderRevision: number;
  reads: number;
  failingReads: number;
}

function storeOf(rows: readonly StoredListedFileRow[]): {
  readonly store: Store;
  readonly namespace: FileListingOptions['namespace'];
} {
  const store: Store = { rows, folderId: null, folderRevision: 1, reads: 0, failingReads: 0 };
  return {
    store,
    namespace: {
      resolveDirectory: async () => ({ folderId: store.folderId }),
      listFileTree: async ({ recursive }): Promise<StoredFileTree> => {
        store.reads += 1;
        if (store.failingReads > 0) {
          store.failingReads -= 1;
          throw new Error('the namespace read failed');
        }
        return fileTreeOf({
          rows: store.rows.filter((row) => recursive || row.parentFolderId === store.folderId),
          folderId: store.folderId,
          folderPath: store.folderId?.slice('folder:'.length) ?? '',
          folderRevision: store.folderRevision,
        });
      },
    },
  };
}

function listingOf(
  rows: readonly StoredListedFileRow[],
  options: Partial<Omit<FileListingOptions, 'namespace'>> = {},
): { readonly store: Store; readonly listing: FileListing } {
  const { store, namespace } = storeOf(rows);
  return {
    store,
    listing: createFileListing({ pageExists: () => false, ...options, namespace }),
  };
}

function pageOf(answer: FileListingAnswer) {
  if (answer.kind !== 'page') throw new Error('expected a page, the listing answered unchanged');
  return answer.page;
}

async function listPage(listing: FileListing, query: Partial<FileListingQuery> = {}) {
  return pageOf(await listing.list({ ...QUERY, ...query }));
}

async function listAll(listing: FileListing, query: Partial<FileListingQuery> = {}) {
  const items: FileEntry[] = [];
  let cursor: string | undefined;
  do {
    const answered = await listPage(listing, { ...query, cursor });
    items.push(...answered.items);
    cursor = answered.nextCursor ?? undefined;
  } while (cursor !== undefined);
  return items;
}

const pathsOf = (items: readonly FileEntry[]) => items.map((item) => item.path);

function itemAt(items: readonly FileEntry[], path: string): FileEntry {
  const found = items.find((item) => item.path === path);
  if (found === undefined) throw new Error(`nothing listed at ${path}`);
  return found;
}

function mintingLinks() {
  let minted = 0;
  const downloadLinks = async (
    assetIds: readonly string[],
  ): Promise<ReadonlyMap<string, DownloadLink | null>> => {
    minted += 1;
    return new Map(
      assetIds.map((id) => [
        id,
        id.endsWith('refused.png')
          ? null
          : {
              link: `https://links.test/${id}?mint=${minted}`,
              expiresAt: '2026-01-01T01:00:00.000Z',
            },
      ]),
    );
  };
  return downloadLinks;
}

describe('fileItemsOf', () => {
  test('a complete asset names why it is kept as a file, and an upload in progress names no reason', async () => {
    const rows = [
      asset('diagram.svg', { assetClass: 'svg' }),
      asset('notes.txt', { assetClass: 'text' }),
      asset('huge.txt', { assetClass: 'text', size: DOCUMENT_OPEN_BYTE_LIMIT + 1 }),
      asset('limit.txt', { assetClass: 'text', size: DOCUMENT_OPEN_BYTE_LIMIT }),
      asset('latin1.txt', { assetClass: 'generic' }),
      asset('broken.txt', { assetClass: 'text' }),
      asset('skill.txt', { assetClass: 'skillfile' }),
      asset('photo.png'),
      upload('pending.svg', 'uploading'),
      upload('pending.txt', 'unfinished'),
    ];
    const options: FileItemOptions = {
      pageExists: (pagePath) => pagePath === 'notes.txt.md',
      failedConversionAssetIds: () => new Set(['asset:broken.txt']),
    };

    const items = await fileItemsOf(options, rows, false);

    expect(
      Object.fromEntries(
        items.map((item) => [item.path, item.kind === 'asset' ? item.assetReason : 'not an asset']),
      ),
    ).toEqual({
      'diagram.svg': 'svg',
      'notes.txt': 'page_collision',
      'huge.txt': 'over_edit_limit',
      'limit.txt': 'retained_as_asset',
      'latin1.txt': 'not_utf8',
      'broken.txt': 'conversion_failed',
      'skill.txt': 'retained_as_asset',
      'photo.png': null,
      'pending.svg': null,
      'pending.txt': null,
    });
  });

  test('an asset row names its upload lifecycle status with the published upload values, and no stored fields yet', async () => {
    const items = await fileItemsOf(
      { pageExists: () => false },
      [
        asset('done.png', { size: 70 }),
        upload('going.png', 'uploading', { size: 30 }),
        upload('stalled.png', 'unfinished', { size: 12 }),
      ],
      false,
    );

    expect(items).toEqual([
      {
        kind: 'asset',
        id: 'asset:done.png',
        path: 'done.png',
        createdAt: new Date(CREATED).toISOString(),
        updatedAt: new Date(CREATED).toISOString(),
        size: 70,
        contentType: 'application/octet-stream',
        assetClass: 'png',
        mediaKind: 'image',
        sha256: 'sha:done.png',
        etag: 'etag:done.png',
        executable: false,
        status: 'complete',
        assetReason: null,
      },
      {
        kind: 'asset',
        id: 'upload:going.png',
        path: 'going.png',
        createdAt: new Date(CREATED).toISOString(),
        updatedAt: new Date(CREATED).toISOString(),
        size: 30,
        contentType: null,
        assetClass: 'png',
        mediaKind: 'image',
        sha256: null,
        etag: null,
        executable: false,
        status: 'uploading',
        assetReason: null,
      },
      {
        kind: 'asset',
        id: 'upload:stalled.png',
        path: 'stalled.png',
        createdAt: new Date(CREATED).toISOString(),
        updatedAt: new Date(CREATED).toISOString(),
        size: 12,
        contentType: null,
        assetClass: 'png',
        mediaKind: 'image',
        sha256: null,
        etag: null,
        executable: false,
        status: 'incomplete',
        assetReason: null,
      },
    ]);
    for (const item of items) expect(item).not.toHaveProperty('state');
  });

  test('a page reads its title, size and version from its stored head, and a lagging head from the page itself', async () => {
    const stats = new Map<string, StoredHeadStat>([
      [
        'guides/setup.md',
        { size: 120, modifiedAt: EDITED, version: { epoch: 'e1', seq: 4 }, title: 'Setup guide' },
      ],
      ['lagging.md', { size: 5, modifiedAt: EDITED, title: 'Old title', lagging: true }],
      ['partly.mdx', { size: 8, modifiedAt: EDITED, title: 'Stored title', lagging: true }],
    ]);
    const items = await fileItemsOf(
      {
        pageExists: () => false,
        stats: {
          statStoredHeads: async (names) =>
            new Map(
              names.flatMap((name) => {
                const stat = stats.get(name);
                return stat === undefined ? [] : [[name, stat] as const];
              }),
            ),
        },
        pageIdentityFallback: async (names) =>
          new Map(
            names.flatMap((name) =>
              name === 'lagging.md' ? [[name, { title: 'Current title', size: 99 }] as const] : [],
            ),
          ),
      },
      [
        page('guides/setup.md', true),
        page('lagging.md'),
        page('partly.mdx'),
        page('unread.md'),
        page('notes.txt'),
      ],
      false,
    );

    expect(items).toEqual([
      {
        kind: 'document',
        id: 'doc:guides/setup.md',
        path: 'guides/setup.md',
        title: 'Setup guide',
        documentType: 'markdown',
        size: 120,
        version: 'e1.4',
        executable: true,
        createdAt: new Date(CREATED).toISOString(),
        updatedAt: new Date(EDITED).toISOString(),
      },
      expect.objectContaining({ path: 'lagging.md', title: 'Current title', size: 99 }),
      expect.objectContaining({ path: 'partly.mdx', title: 'Stored title', size: 8 }),
      {
        kind: 'document',
        id: 'doc:unread.md',
        path: 'unread.md',
        title: 'unread',
        documentType: 'markdown',
        size: 0,
        version: '0.0',
        executable: false,
        createdAt: new Date(CREATED).toISOString(),
        updatedAt: new Date(CREATED).toISOString(),
      },
      expect.objectContaining({ path: 'notes.txt', title: 'notes.txt', documentType: 'text' }),
    ]);
  });

  test('a folder says whether it has children, and a link names what it reaches or null when broken', async () => {
    const items = await fileItemsOf(
      { pageExists: () => false },
      [
        folder('guides', true),
        folder('empty'),
        link('to-page', 'guides/setup.md', { kind: 'document', id: 'doc-1' }),
        link('to-asset', 'logo.png', { kind: 'asset', id: 'asset-1' }),
        link('to-folder', 'guides', { kind: 'folder', id: 'folder-1' }),
        link('dangling', 'gone.md', null),
      ],
      false,
    );

    expect(items).toEqual([
      expect.objectContaining({ kind: 'folder', path: 'guides', hasChildren: true }),
      expect.objectContaining({ kind: 'folder', path: 'empty', hasChildren: false }),
      expect.objectContaining({
        kind: 'symlink',
        path: 'to-page',
        linkTarget: 'guides/setup.md',
        resolved: { kind: 'document', documentId: 'doc-1' },
      }),
      expect.objectContaining({
        path: 'to-asset',
        resolved: { kind: 'asset', assetId: 'asset-1' },
      }),
      expect.objectContaining({
        path: 'to-folder',
        resolved: { kind: 'folder', folderId: 'folder-1' },
      }),
      expect.objectContaining({ path: 'dangling', linkTarget: 'gone.md', resolved: null }),
    ]);
  });

  test('items built for replies other than the file list leave out historyBytes even when the stored row has it', async () => {
    const items = await fileItemsOf(
      { pageExists: () => false },
      [page('notes.md', false, 40), asset('logo.png', { historyBytes: 7 })],
      false,
    );

    expect(items.map((item) => [item.path, 'historyBytes' in item])).toEqual([
      ['notes.md', false],
      ['logo.png', false],
    ]);
  });

  test('download links fill link and expiresAt for complete assets only, null when none was made', async () => {
    const rows = [asset('logo.png'), asset('refused.png'), upload('going.png', 'uploading')];

    const withLinks = await fileItemsOf(
      { pageExists: () => false, downloadLinks: mintingLinks() },
      rows,
      true,
    );
    const withoutMinter = await fileItemsOf({ pageExists: () => false }, rows, true);
    const notAsked = await fileItemsOf(
      { pageExists: () => false, downloadLinks: mintingLinks() },
      rows,
      false,
    );

    expect(withLinks).toEqual([
      expect.objectContaining({
        path: 'logo.png',
        link: 'https://links.test/asset:logo.png?mint=1',
        expiresAt: '2026-01-01T01:00:00.000Z',
      }),
      expect.objectContaining({ path: 'refused.png', link: null, expiresAt: null }),
      expect.objectContaining({ path: 'going.png', link: null, expiresAt: null }),
    ]);
    expect(
      withoutMinter.map((item) => item.kind === 'asset' && [item.link, item.expiresAt]),
    ).toEqual([
      [null, null],
      [null, null],
      [null, null],
    ]);
    for (const item of notAsked) {
      expect(item).not.toHaveProperty('link');
      expect(item).not.toHaveProperty('expiresAt');
    }
  });
});

describe('createFileListing ordering', () => {
  test('every sort pages both ways through ties on the same name in different folders', async () => {
    const files = [
      asset('a/logo.png', { size: 5, historyBytes: 20 }),
      asset('b/logo.png', { size: 5, historyBytes: 20 }),
      asset('a/zebra.csv', { size: 10, updatedAt: EDITED }),
    ];
    const { listing } = listingOf([folder('a', true), folder('b', true), ...files]);

    const walks = await walkEverySort({
      operationId: 'brains_files_list',
      inputSchemas: publicApiContract.brains.files.list['~orpc'].inputSchemas ?? [],
      declaredSortValues,
      fields: FILE_SORT_FIELDS,
      read: (query) => listPage(listing, { ...query, recursive: true, kinds: ['asset'] }),
      idOf: (file) => file.path,
      expectedIds: files.map((file) => file.path),
      keyOf: (file, field) => {
        if (file.kind !== 'asset') throw new Error('Expected an asset');
        switch (field) {
          case 'name':
            return file.path.endsWith('logo.png') ? 0 : 1;
          case 'extension':
            return file.path.endsWith('logo.png') ? 1 : 0;
          case 'size':
            return file.size;
          case 'sizeWithHistory':
            return file.size + file.historyBytes;
          case 'updatedAt':
            return Date.parse(file.updatedAt);
          default:
            throw new Error(`Unexpected file sort: ${field}`);
        }
      },
    });
    expect(
      walks.find(({ sortBy, sortOrder }) => sortBy === 'name' && sortOrder === 'asc')?.ids,
    ).toEqual(['a/logo.png', 'b/logo.png', 'a/zebra.csv']);
  });

  test('names compare naturally by default, upper or lower case first, or by bytes', async () => {
    const { listing } = listingOf([
      asset('file10.png'),
      asset('apple.png'),
      asset('File2.png'),
      asset('Banana.png'),
      asset('1st.png'),
    ]);

    expect(pathsOf(await listAll(listing))).toEqual([
      '1st.png',
      'apple.png',
      'Banana.png',
      'File2.png',
      'file10.png',
    ]);
    expect(pathsOf(await listAll(listing, { nameOrder: 'upper' }))).toEqual([
      'Banana.png',
      'File2.png',
      '1st.png',
      'apple.png',
      'file10.png',
    ]);
    expect(pathsOf(await listAll(listing, { nameOrder: 'lower' }))).toEqual([
      'apple.png',
      'file10.png',
      '1st.png',
      'Banana.png',
      'File2.png',
    ]);
    expect(pathsOf(await listAll(listing, { nameOrder: 'unicode' }))).toEqual([
      '1st.png',
      'Banana.png',
      'File2.png',
      'apple.png',
      'file10.png',
    ]);
  });

  test('group puts folders first or last, and descending order reverses within each group only', async () => {
    const { listing } = listingOf([asset('b.png'), folder('d'), asset('a.png'), folder('c')]);

    expect(pathsOf(await listAll(listing, { group: 'folders' }))).toEqual([
      'c',
      'd',
      'a.png',
      'b.png',
    ]);
    expect(pathsOf(await listAll(listing, { group: 'files' }))).toEqual([
      'a.png',
      'b.png',
      'c',
      'd',
    ]);
    expect(pathsOf(await listAll(listing, { group: 'none' }))).toEqual([
      'a.png',
      'b.png',
      'c',
      'd',
    ]);
    expect(pathsOf(await listAll(listing, { group: 'folders', sortOrder: 'desc' }))).toEqual([
      'd',
      'c',
      'b.png',
      'a.png',
    ]);
    expect(pathsOf(await listAll(listing, { group: 'files', sortOrder: 'desc' }))).toEqual([
      'b.png',
      'a.png',
      'd',
      'c',
    ]);
    expect(pathsOf(await listAll(listing, { group: 'none', sortOrder: 'desc' }))).toEqual([
      'd',
      'c',
      'b.png',
      'a.png',
    ]);
  });

  test('with folders first, a link sorts among the files and an unpadded digit run before a padded one', async () => {
    const { listing } = listingOf([
      page('file10.md'),
      page('file02a.md'),
      folder('Folder10'),
      asset('asset3.png'),
      page('file2z.md'),
      link('alias.md', 'file2.md', null),
      folder('Folder2'),
      page('file2.md'),
    ]);

    expect(pathsOf(await listAll(listing, { group: 'folders' }))).toEqual([
      'Folder2',
      'Folder10',
      'alias.md',
      'asset3.png',
      'file2.md',
      'file2z.md',
      'file02a.md',
      'file10.md',
    ]);
  });

  test('sortBy size puts entries without a size last whichever the direction', async () => {
    const { listing } = listingOf([
      folder('aaa'),
      asset('big.png', { size: 300 }),
      link('link', 'big.png', { kind: 'asset', id: 'asset:big.png' }),
      asset('small.png', { size: 3 }),
      upload('mid.png', 'uploading', { size: 30 }),
    ]);

    expect(pathsOf(await listAll(listing, { sortBy: 'size' }))).toEqual([
      'small.png',
      'mid.png',
      'big.png',
      'aaa',
      'link',
    ]);
    expect(pathsOf(await listAll(listing, { sortBy: 'size', sortOrder: 'desc' }))).toEqual([
      'big.png',
      'mid.png',
      'small.png',
      'link',
      'aaa',
    ]);
  });

  test('sortBy sizeWithHistory ranks a small page edited many times above a large page edited once, and every file shows its history', async () => {
    const sizes = new Map([
      ['edited.md', 20],
      ['large.md', 900],
    ]);
    const { listing } = listingOf(
      [
        folder('aaa'),
        page('edited.md', false, 3_480),
        page('large.md', false, 100),
        asset('photo.png', { size: 2_000, historyBytes: 0 }),
        asset('logo.png', { size: 10, historyBytes: 1_500 }),
        upload('mid.png', 'uploading', { size: 1_200 }),
        link('link', 'photo.png', { kind: 'asset', id: 'asset:photo.png' }),
      ],
      {
        stats: {
          statStoredHeads: async (names) =>
            new Map(
              names.flatMap((name) => {
                const size = sizes.get(name);
                return size === undefined
                  ? []
                  : [[name, { size, modifiedAt: EDITED, title: name }] as const];
              }),
            ),
        },
      },
    );

    const ranked = await listAll(listing, { sortBy: 'sizeWithHistory', sortOrder: 'desc' });

    expect(
      ranked.map((item) => [
        item.path,
        item.kind === 'document' || item.kind === 'asset' ? item.historyBytes : null,
      ]),
    ).toEqual([
      ['edited.md', 3_480],
      ['photo.png', 0],
      ['logo.png', 1_500],
      ['mid.png', 0],
      ['large.md', 100],
      ['link', null],
      ['aaa', null],
    ]);
    expect(pathsOf(await listAll(listing, { sortBy: 'sizeWithHistory' }))).toEqual([
      'large.md',
      'mid.png',
      'logo.png',
      'photo.png',
      'edited.md',
      'aaa',
      'link',
    ]);
  });

  test('pages sorted by sizeWithHistory continue in one order, ties by name in the same direction, and a cursor from another sort is a mismatch', async () => {
    const { listing } = listingOf(
      [
        asset('a.png', { size: 5, historyBytes: 50 }),
        asset('b.png', { size: 40, historyBytes: 0 }),
        asset('c.png', { size: 30, historyBytes: 30 }),
        asset('d.png', { size: 55, historyBytes: 0 }),
      ],
      { revision: createListingRevisionReader(() => '1') },
    );

    expect(
      pathsOf(await listAll(listing, { sortBy: 'sizeWithHistory', sortOrder: 'desc', limit: 1 })),
    ).toEqual(['c.png', 'd.png', 'a.png', 'b.png']);
    const bySize = await listPage(listing, { sortBy: 'size', sortOrder: 'desc', limit: 1 });
    await expect(
      listPage(listing, {
        sortBy: 'sizeWithHistory',
        sortOrder: 'desc',
        limit: 1,
        cursor: bySize.nextCursor ?? undefined,
      }),
    ).rejects.toThrow(CursorMismatchError);
  });

  test('sortBy extension and updatedAt order by that field first, then by name', async () => {
    const { listing } = listingOf([
      asset('b.png', { updatedAt: CREATED + 2 }),
      asset('a.txt', { assetClass: 'text', updatedAt: CREATED + 3 }),
      asset('c.CSV', { assetClass: 'text', updatedAt: CREATED + 1 }),
      asset('a.png', { updatedAt: CREATED + 2 }),
    ]);

    expect(pathsOf(await listAll(listing, { sortBy: 'extension' }))).toEqual([
      'c.CSV',
      'a.png',
      'b.png',
      'a.txt',
    ]);
    expect(pathsOf(await listAll(listing, { sortBy: 'updatedAt' }))).toEqual([
      'c.CSV',
      'a.png',
      'b.png',
      'a.txt',
    ]);
    expect(pathsOf(await listAll(listing, { sortBy: 'updatedAt', sortOrder: 'desc' }))).toEqual([
      'a.txt',
      'b.png',
      'a.png',
      'c.CSV',
    ]);
  });

  test('entries with the same name order by path, then by ID', async () => {
    const { listing } = listingOf([
      folder('b', true),
      folder('a', true),
      asset('b/same.png'),
      asset('a/same.png', { id: 'asset-2' }),
      upload('a/same.png', 'uploading', { id: 'asset-1' }),
    ]);

    expect(
      (await listAll(listing, { recursive: true, kinds: ['asset'] })).map(
        (item) => `${item.path} ${item.id}`,
      ),
    ).toEqual(['a/same.png asset-1', 'a/same.png asset-2', 'b/same.png asset:b/same.png']);
  });

  test('kind keeps only the kinds asked for', async () => {
    const { listing } = listingOf([
      folder('f'),
      page('p.md'),
      asset('a.png'),
      link('l', 'p.md', { kind: 'document', id: 'doc:p.md' }),
    ]);

    expect(pathsOf(await listAll(listing, { kinds: ['asset', 'symlink'] }))).toEqual([
      'a.png',
      'l',
    ]);
  });
});

describe('createFileListing folder pages', () => {
  test('pages continue where the last one ended, count the whole folder and carry its revision', async () => {
    const { store, listing } = listingOf([asset('a.png'), asset('b.png'), asset('c.png')]);
    store.folderRevision = 4;

    const first = await listPage(listing, { limit: 2, includeTotalCount: true });
    const second = await listPage(listing, {
      limit: 2,
      includeTotalCount: true,
      cursor: first.nextCursor ?? undefined,
    });

    expect(first).toMatchObject({ totalCount: 3, folderRevision: '4' });
    expect(pathsOf(first.items)).toEqual(['a.png', 'b.png']);
    expect(second).toMatchObject({ totalCount: 3, folderRevision: '4', nextCursor: null });
    expect(pathsOf(second.items)).toEqual(['c.png']);
  });

  test('a folder cursor answers ListingChangedError once the folder revision moved', async () => {
    const { store, listing } = listingOf([asset('a.png'), asset('b.png')]);
    const first = await listPage(listing, { limit: 1 });

    store.folderRevision += 1;

    await expect(
      listPage(listing, { limit: 1, cursor: first.nextCursor ?? undefined }),
    ).rejects.toThrow(ListingChangedError);
  });

  test('a folder cursor does not continue in another folder that has the same revision', async () => {
    const { store, listing } = listingOf([asset('first/a.png'), asset('first/b.png')]);
    store.folderId = 'folder:first';
    store.folderRevision = 3;
    const query = { limit: 1, folder: { path: 'link' } } as const;
    const first = await listPage(listing, query);
    expect(pathsOf(first.items)).toEqual(['first/a.png']);

    store.rows = [asset('second/a.png'), asset('second/b.png')];
    store.folderId = 'folder:second';

    await expect(
      listPage(listing, { ...query, cursor: first.nextCursor ?? undefined }),
    ).rejects.toThrow(ListingChangedError);
  });

  test('a cursor sent with other filters is a mismatch, and one this server did not issue is refused', async () => {
    const { listing } = listingOf([asset('a.png'), asset('b.png')]);
    const first = await listPage(listing, { limit: 1 });

    await expect(
      listPage(listing, { limit: 1, sortOrder: 'desc', cursor: first.nextCursor ?? undefined }),
    ).rejects.toThrow(CursorMismatchError);
    await expect(listPage(listing, { cursor: 'f1.not-json' })).rejects.toThrow(
      InvalidListingCursorError,
    );
    await expect(listPage(listing, { cursor: 'elsewhere' })).rejects.toThrow(
      InvalidListingCursorError,
    );
  });
});

describe('createFileListing ETag', () => {
  test('a host without a revision sends no ETag', async () => {
    const { listing } = listingOf([asset('a.png')]);

    expect((await listing.list(QUERY)).etag).toBeUndefined();
  });

  test('a first page answers unchanged while the revision and query hold, and a page once either moves', async () => {
    let revision = '7';
    const { listing } = listingOf([asset('a.png')], {
      revision: createListingRevisionReader(() => revision),
    });
    const { etag } = await listing.list(QUERY);
    if (etag === undefined) throw new Error('expected an ETag');

    expect(await listing.list({ ...QUERY, ifNoneMatch: etag })).toEqual({
      kind: 'unchanged',
      etag,
    });
    expect(await listing.list({ ...QUERY, ifNoneMatch: `"other", W/${etag}` })).toEqual({
      kind: 'unchanged',
      etag,
    });
    expect(await listing.list({ ...QUERY, ifNoneMatch: '*' })).toMatchObject({ kind: 'unchanged' });
    expect(await listing.list({ ...QUERY, ifNoneMatch: etag, sortOrder: 'desc' })).toMatchObject({
      kind: 'page',
    });

    revision = '8';

    const moved = await listing.list({ ...QUERY, ifNoneMatch: etag });
    expect(moved).toMatchObject({ kind: 'page' });
    expect(moved.etag).not.toBe(etag);
  });

  test('a late folder read cannot seed upload times for a newer revision', async () => {
    const row = upload('moving.png', 'uploading');
    const { store, namespace } = storeOf([row]);
    const original = await namespace.listFileTree({ folder: null, recursive: false });
    const delayed = Promise.withResolvers<StoredFileTree>();
    let revision = 'old';
    const listing = createFileListing({
      pageExists: () => false,
      revision: createListingRevisionReader(() => revision),
      namespace: {
        ...namespace,
        listFileTree: (input) =>
          revision === 'old' ? delayed.promise : namespace.listFileTree(input),
      },
    });

    const pending = listPage(listing);
    revision = 'new';
    store.rows = [{ ...row, updatedAt: EDITED }];
    const revalidation = listing.list({ ...QUERY, ifNoneMatch: '*' });
    delayed.resolve(original);
    const [old, unchanged] = await Promise.all([pending, revalidation]);
    expect(old.items).toMatchObject([{ updatedAt: new Date(CREATED).toISOString() }]);
    expect(unchanged.kind).toBe('unchanged');

    const current = await listPage(listing);
    expect(current.items).toMatchObject([{ updatedAt: new Date(EDITED).toISOString() }]);
    store.rows = [{ ...row, updatedAt: EDITED + 1 }];
    expect((await listPage(listing, { recursive: true })).items).toEqual(current.items);
  });

  test('a request that asks for count is never answered unchanged from a page that had none', async () => {
    const { listing } = listingOf([asset('a.png'), asset('b.png')], {
      revision: createListingRevisionReader(() => '7'),
    });
    const { etag } = await listing.list(QUERY);

    const counted = await listing.list({ ...QUERY, includeTotalCount: true, ifNoneMatch: etag });

    expect(counted).toMatchObject({ kind: 'page', page: { totalCount: 2 } });
  });

  test('a page with a cursor ignores If-None-Match, and a listing with download links has no ETag', async () => {
    const { listing } = listingOf([asset('a.png'), asset('b.png')], {
      revision: createListingRevisionReader(() => '7'),
    });
    const first = await listing.list({ ...QUERY, limit: 1 });
    const cursor = pageOf(first).nextCursor ?? undefined;

    expect(
      await listing.list({ ...QUERY, limit: 1, cursor, ifNoneMatch: first.etag }),
    ).toMatchObject({ kind: 'page' });
    expect((await listing.list({ ...QUERY, includeDownloadLink: true })).etag).toBeUndefined();
  });
});

describe('createFileListing whole listings on a host with a revision', () => {
  test('one build serves every page at a revision, and a new revision reads the namespace again', async () => {
    let revision = '1';
    const { store, listing } = listingOf([asset('a.png'), asset('b.png')], {
      revision: createListingRevisionReader(() => revision),
    });

    const first = await listPage(listing, { recursive: true, limit: 1 });
    store.rows = [asset('a.png'), asset('b.png'), asset('c.png')];
    const second = await listPage(listing, {
      recursive: true,
      limit: 1,
      cursor: first.nextCursor ?? undefined,
    });
    const again = await listAll(listing, { recursive: true });

    expect(pathsOf([...first.items, ...second.items])).toEqual(['a.png', 'b.png']);
    expect(second.nextCursor).toBeNull();
    expect(pathsOf(again)).toEqual(['a.png', 'b.png']);
    expect(store.reads).toBe(1);

    revision = '2';

    expect(pathsOf(await listAll(listing, { recursive: true }))).toEqual([
      'a.png',
      'b.png',
      'c.png',
    ]);
    expect(store.reads).toBe(2);
  });

  test('a whole-listing cursor answers ListingChangedError once the revision moved', async () => {
    let revision = '1';
    const { listing } = listingOf([asset('a.png'), asset('b.png')], {
      revision: createListingRevisionReader(() => revision),
    });
    const first = await listPage(listing, { sortBy: 'size', limit: 1 });

    revision = '2';

    await expect(
      listPage(listing, { sortBy: 'size', limit: 1, cursor: first.nextCursor ?? undefined }),
    ).rejects.toThrow(ListingChangedError);
  });

  test('a build that failed is not kept, so the next request reads again', async () => {
    const { store, listing } = listingOf([asset('a.png')], {
      revision: createListingRevisionReader(() => '1'),
    });
    store.failingReads = 1;

    await expect(listPage(listing, { recursive: true })).rejects.toThrow(
      'the namespace read failed',
    );
    expect(pathsOf((await listPage(listing, { recursive: true })).items)).toEqual(['a.png']);
  });

  test('download links are made for every page and never kept with the shared build', async () => {
    const { listing } = listingOf([asset('logo.png'), folder('docs')], {
      revision: createListingRevisionReader(() => '1'),
      downloadLinks: mintingLinks(),
    });
    const query = { recursive: true, includeDownloadLink: true } as const;

    const first = await listPage(listing, query);
    const second = await listPage(listing, query);
    const plain = await listPage(listing, { recursive: true });

    expect(itemAt(first.items, 'logo.png')).toMatchObject({
      link: 'https://links.test/asset:logo.png?mint=1',
    });
    expect(itemAt(second.items, 'logo.png')).toMatchObject({
      link: 'https://links.test/asset:logo.png?mint=2',
    });
    expect(itemAt(plain.items, 'logo.png')).not.toHaveProperty('link');
    expect(first.folderRevision).toBeNull();
  });
});

describe('createFileListing whole listings on a host without a revision', () => {
  test('pages continue from the snapshot the first page took, whatever was written since', async () => {
    const { store, listing } = listingOf([asset('a.png'), asset('b.png')]);
    const first = await listPage(listing, { recursive: true, limit: 1 });

    store.rows = [asset('0.png'), asset('a.png'), asset('b.png')];

    const second = await listPage(listing, {
      recursive: true,
      limit: 1,
      cursor: first.nextCursor ?? undefined,
    });
    expect(pathsOf(second.items)).toEqual(['b.png']);
    expect(second.nextCursor).toBeNull();
  });

  test('a snapshot continuation names an asset the reason it had when the snapshot was taken', async () => {
    let pages = new Set<string>();
    const { listing } = listingOf(
      [
        asset('a.png'),
        asset('notes.txt', { assetClass: 'text' }),
        asset('other.txt', { assetClass: 'text' }),
      ],
      { pageExists: (pagePath) => pages.has(pagePath) },
    );
    const first = await listPage(listing, { recursive: true, limit: 1 });

    pages = new Set(['notes.txt.md']);

    const rest = await listPage(listing, {
      recursive: true,
      limit: 2,
      cursor: first.nextCursor ?? undefined,
    });
    expect(
      rest.items.map((item) => [item.path, item.kind === 'asset' ? item.assetReason : null]),
    ).toEqual([
      ['notes.txt', 'retained_as_asset'],
      ['other.txt', 'retained_as_asset'],
    ]);
  });

  test('a snapshot stays held for a minute after each page and answers ListingChangedError once it expired', async () => {
    vi.useFakeTimers({ toFake: ['performance'] });
    onTestFinished(() => {
      vi.useRealTimers();
    });
    const { listing } = listingOf([asset('a.png'), asset('b.png'), asset('c.png')]);
    const query = { recursive: true, limit: 1 } as const;

    const first = await listPage(listing, query);
    vi.advanceTimersByTime(50_000);
    const second = await listPage(listing, { ...query, cursor: first.nextCursor ?? undefined });
    vi.advanceTimersByTime(50_000);
    const third = await listPage(listing, { ...query, cursor: second.nextCursor ?? undefined });
    expect(pathsOf([...first.items, ...second.items, ...third.items])).toEqual([
      'a.png',
      'b.png',
      'c.png',
    ]);

    const restarted = await listPage(listing, query);
    vi.advanceTimersByTime(60_001);

    await expect(
      listPage(listing, { ...query, cursor: restarted.nextCursor ?? undefined }),
    ).rejects.toThrow(ListingChangedError);
  });
});

describe('recursive listing work', () => {
  test('reads document metadata only for the requested name page and shares concurrent orders', async () => {
    const reads: string[][] = [];
    const { store, listing } = listingOf([page('b.md'), page('c.md'), page('a.md')], {
      revision: createListingRevisionReader(() => '1'),
      stats: {
        async statStoredHeads(paths) {
          reads.push([...paths]);
          return new Map();
        },
      },
    });
    const [first, last] = await Promise.all([
      listPage(listing, { recursive: true, limit: 1 }),
      listPage(listing, { recursive: true, limit: 1, sortOrder: 'desc' }),
    ]);
    expect(pathsOf(first.items)).toEqual(['a.md']);
    expect(pathsOf(last.items)).toEqual(['c.md']);
    expect(reads.flat().sort()).toEqual(['a.md', 'c.md']);
    expect(store.reads).toBe(1);
  });
});

test('an over-budget order evicts older scopes but serves every cursor with one read per revision', async () => {
  let revision = 'one';
  const { store, listing } = listingOf([asset('c'), asset('b'), asset('a'), asset('d')], {
    revision: createListingRevisionReader(() => revision),
    memoBytes: 1,
  });
  const scoped = { recursive: true, folder: { id: 'sub' } };
  await listPage(listing, scoped);
  for (const value of ['one', 'two']) {
    revision = value;
    const first = await listPage(listing, { recursive: true, limit: 1 });
    const rest = await listPage(listing, {
      recursive: true,
      cursor: first.nextCursor ?? undefined,
      limit: 3,
    });
    expect(pathsOf([...first.items, ...rest.items])).toEqual(['a', 'b', 'c', 'd']);
    expect(rest.nextCursor).toBeNull();
    expect(store.reads).toBe(value === 'one' ? 2 : 4);
    await listPage(listing, scoped);
    expect(store.reads).toBe(value === 'one' ? 3 : 5);
  }
});

test('the shared index counts toward the memo budget, so an older order over budget is rebuilt', async () => {
  const rows = Array.from({ length: 1000 }, (_, i) => page(`${i}.md`));
  let statReads = 0;
  const { listing } = listingOf(rows, {
    revision: createListingRevisionReader(() => 'one'),
    memoBytes: 64_000,
    stats: {
      async statStoredHeads() {
        statReads += 1;
        return new Map();
      },
    },
  });
  const sized = { recursive: true, sortBy: 'size', limit: 1 } as const;
  await listPage(listing, sized);
  await listPage(listing, { ...sized, sortOrder: 'desc' });
  const before = statReads;
  await listPage(listing, { ...sized, sortOrder: 'desc' });
  const cachedPage = statReads - before;
  await listPage(listing, sized);
  expect(statReads - before - cachedPage).toBeGreaterThan(cachedPage);
});

test('document sort keys use bounded reads and stay attached to the returned pages', async () => {
  const rows = Array.from({ length: 1025 }, (_, i) => page(`${i}.md`));
  const batchSizes: number[] = [];
  let changed = false;
  const { listing } = listingOf(rows, {
    revision: createListingRevisionReader(() => '1'),
    stats: {
      async statStoredHeads(paths) {
        batchSizes.push(paths.length);
        return new Map(
          paths.map((path) => {
            const value = changed ? 0 : rows.length - Number.parseInt(path, 10);
            return [path, { size: value, modifiedAt: CREATED + value }];
          }),
        );
      },
    },
  });
  for (const sortBy of ['size', 'updatedAt'] as const) {
    changed = false;
    const first = await listPage(listing, { sortBy, limit: 1 });
    changed = true;
    const second = await listPage(listing, {
      sortBy,
      limit: 1,
      cursor: first.nextCursor ?? undefined,
    });
    expect(pathsOf([...first.items, ...second.items])).toEqual(['1024.md', '1023.md']);
    expect(second.items[0]).toMatchObject(
      sortBy === 'size' ? { size: 2 } : { updatedAt: new Date(CREATED + 2).toISOString() },
    );
  }
  expect(batchSizes.every((count) => count <= 1000)).toBe(true);
});

test('a folder chosen by path is listed as the folder its path resolved to, for every selector of it', async () => {
  const contents: Record<string, readonly StoredListedFileRow[]> = {
    A: [asset('a')],
    B: [asset('b')],
  };
  const listing = createFileListing({
    pageExists: () => false,
    revision: createListingRevisionReader(() => 'one'),
    namespace: {
      resolveDirectory: async () => ({ folderId: 'A' }),
      listFileTree: async ({ folder }) => {
        const id = folder !== null && 'id' in folder ? folder.id : 'B';
        return fileTreeOf({
          rows: contents[id],
          folderId: null,
          folderPath: '',
          folderRevision: 1,
        });
      },
    },
  });
  const byPath = await listPage(listing, { recursive: true, folder: { path: 'moved' } });
  const byId = await listPage(listing, { recursive: true, folder: { id: 'A' } });
  expect(pathsOf(byPath.items)).toEqual(['a']);
  expect(pathsOf(byId.items)).toEqual(['a']);
});
