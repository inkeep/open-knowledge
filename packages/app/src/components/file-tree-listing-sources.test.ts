import {
  DEFAULT_DIRECTORY_SORT,
  type DirectorySortSpec,
} from '@inkeep/openknowledge-core/namespace/order';
import { createPublicApiClient } from '@inkeep/openknowledge-core/public-api';
import { afterEach, describe, expect, test, vi } from 'vitest';
import { BrainApiUnavailableError } from '@/lib/brain-api-support';
import { setBrowserBrainId } from '@/lib/brain-capabilities';
import { fileEntryToTreePath } from './file-tree-adapter';
import { FileTreeListingController } from './file-tree-listing-controller';
import type { DirectoryPageRequest } from './file-tree-listing-source';
import { createNamespaceListingSource } from './file-tree-listing-sources';
import { fixtureId } from './file-tree-namespace.test-helper';
import { targetIdentity } from './file-tree-operations';
import { resolveFileTreeSelectionAction } from './file-tree-selection';
import { compareFileTreeCandidates, entryByTreePath } from './file-tree-sort';

const BRAIN_ID = '0195ca00-0000-7000-8000-000000000001';
const UPDATED_AT = '2026-10-01T00:00:00.000Z';
const reloadGuidance =
  "This version of OpenKnowledge cannot read the server's answer. Reload the page to get the latest version.";

function request(
  path: string,
  cursor?: string,
  sort = DEFAULT_DIRECTORY_SORT,
): DirectoryPageRequest {
  return {
    path,
    sort,
    limit: 50,
    ...(cursor === undefined ? {} : { cursor }),
    signal: new AbortController().signal,
    messages: { fallbackErrorTitle: 'Could not load files' },
  };
}

function apiError(status: number, code: string, message = 'Refused', data?: unknown): Response {
  return Response.json(
    { defined: data !== undefined, code, message, ...(data === undefined ? {} : { data }) },
    { status },
  );
}

interface Asked {
  readonly route: 'files' | 'revisions' | 'lookup' | 'folder';
  readonly query: URLSearchParams;
  readonly ifNoneMatch: string | null;
  readonly folderIds: readonly string[];
  readonly folderId: string | null;
}

async function askedOf(input: RequestInfo | URL, init?: RequestInit): Promise<Asked> {
  const sent = new Request(input, init);
  const url = new URL(sent.url);
  const route = url.pathname.endsWith('/folders/revisions')
    ? 'revisions'
    : url.pathname.endsWith('/folders/lookup')
      ? 'lookup'
      : url.pathname.includes('/folders/')
        ? 'folder'
        : 'files';
  const body =
    route === 'revisions' ? ((await sent.json()) as { folderIds: string[] }) : { folderIds: [] };
  return {
    route,
    query: url.searchParams,
    ifNoneMatch: sent.headers.get('if-none-match'),
    folderIds: body.folderIds,
    folderId: route === 'folder' ? decodeURIComponent(url.pathname.split('/').at(-1) ?? '') : null,
  };
}

function served(answer: (asked: Asked) => Response | Promise<Response>) {
  const asked: Asked[] = [];
  const client = createPublicApiClient({
    connection: { connectionType: 'cli' },
    validation: 'full',
    origin: 'https://project.example',
    fetch: async (input, init) => {
      const next = await askedOf(input, init);
      asked.push(next);
      return answer(next);
    },
  });
  return {
    asked,
    listing: createNamespaceListingSource(
      async () => client,
      () => BRAIN_ID,
    ),
  };
}

function page(
  items: readonly unknown[] = [],
  extra: { nextCursor?: string | null; folderRevision?: string | null; etag?: string } = {},
): Response {
  return Response.json(
    {
      items,
      nextCursor: extra.nextCursor ?? null,
      folderRevision: extra.folderRevision === undefined ? 'r1' : extra.folderRevision,
    },
    extra.etag === undefined ? {} : { headers: { etag: extra.etag } },
  );
}

function revisions(items: readonly { folderId: string; revision: string | null }[]): Response {
  return Response.json({ items });
}

const stamps = {
  brainId: 'brn_01jcx3r7m8e9fq2v5w6yz0fixt',
  createdAt: UPDATED_AT,
  updatedAt: UPDATED_AT,
};

function documentItem(path: string, documentType: 'markdown' | 'text' = 'markdown') {
  return {
    kind: 'document',
    id: fixtureId('document', path),
    path,
    ...stamps,
    title: path,
    documentType,
    size: 12,
    historyBytes: 0,
    version: 'e.1',
    executable: false,
  };
}

function assetItem(
  path: string,
  extra: { status?: string; mediaKind?: string | null; assetClass?: string } = {},
) {
  const status = extra.status ?? 'complete';
  return {
    kind: 'asset',
    id: fixtureId('asset', path),
    path,
    ...stamps,
    size: 4,
    historyBytes: 0,
    contentType: status === 'complete' ? 'application/octet-stream' : null,
    assetClass: extra.assetClass ?? 'generic',
    mediaKind: extra.mediaKind ?? null,
    sha256: null,
    etag: null,
    executable: false,
    status,
    assetReason: null,
  };
}

function folderItem(path: string, hasChildren = true) {
  return { kind: 'folder', id: fixtureId('folder', path), path, ...stamps, hasChildren };
}

function linkItem(path: string, linkTarget: string, resolved: Record<string, string> | null) {
  return { kind: 'symlink', id: fixtureId('symlink', path), path, ...stamps, linkTarget, resolved };
}

function entriesOf(result: Awaited<ReturnType<ReturnType<typeof served>['listing']['listPage']>>) {
  return result.kind === 'page' ? result.page.entries : [];
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe('files listing source pages', () => {
  test('an unfamiliar link destination stays visible without an inferred media type', async () => {
    const { listing } = served(() =>
      page([linkItem('notes/cover.png', '../cover', { kind: 'collection' })]),
    );
    expect(entriesOf(await listing.listPage(request('notes')))).toMatchObject([
      {
        path: 'notes/cover.png',
        mediaKind: null,
        link: { target: '../cover', broken: false, unsupported: true },
      },
    ]);
  });

  test('a folder page maps each kind of entry onto the tree, links by what they reach', async () => {
    const { listing } = served(() =>
      page([
        documentItem('notes/guide.md'),
        documentItem('notes/deck.MDX'),
        documentItem('notes/config.yaml', 'text'),
        assetItem('notes/logo.png', { assetClass: 'png', mediaKind: 'image' }),
        assetItem('notes/demo.mp4', { status: 'uploading', mediaKind: 'video' }),
        assetItem('notes/spec.pdf', { status: 'incomplete', mediaKind: 'pdf' }),
        assetItem('notes/scan.png', { status: 'scanning', mediaKind: 'hologram' }),
        folderItem('notes/empty', false),
        linkItem('notes/skills', '../.agents/skills', {
          kind: 'folder',
          folderId: fixtureId('folder', '.agents/skills'),
        }),
        linkItem('notes/CLAUDE.md', '../AGENTS.md', {
          kind: 'document',
          documentId: fixtureId('document', 'AGENTS.md'),
        }),
        linkItem('notes/banner.png', '../media/banner.png', {
          kind: 'asset',
          assetId: fixtureId('asset', 'media/banner.png'),
        }),
        linkItem('notes/gone', 'missing', null),
      ]),
    );

    const result = await listing.listPage(request('notes'));

    const modified = UPDATED_AT;
    expect(entriesOf(result)).toEqual([
      {
        kind: 'document',
        entryKey: `doc:${fixtureId('document', 'notes/guide.md')}`,
        documentPath: 'notes/guide.md',
        docExt: '.md',
        size: 12,
        modified,
      },
      {
        kind: 'document',
        entryKey: `doc:${fixtureId('document', 'notes/deck.MDX')}`,
        documentPath: 'notes/deck.MDX',
        docExt: '.MDX',
        size: 12,
        modified,
      },
      {
        kind: 'document',
        entryKey: `doc:${fixtureId('document', 'notes/config.yaml')}`,
        documentPath: 'notes/config.yaml',
        docExt: '',
        size: 12,
        modified,
      },
      {
        kind: 'asset',
        entryKey: `asset:${fixtureId('asset', 'notes/logo.png')}`,
        path: 'notes/logo.png',
        assetExt: 'png',
        mediaKind: 'image',
        size: 4,
        modified,
        referencedBy: [],
      },
      {
        kind: 'asset',
        entryKey: `asset:${fixtureId('asset', 'notes/demo.mp4')}`,
        path: 'notes/demo.mp4',
        assetExt: 'mp4',
        mediaKind: 'video',
        size: 4,
        modified,
        referencedBy: [],
        uploadState: 'uploading',
      },
      {
        kind: 'asset',
        entryKey: `asset:${fixtureId('asset', 'notes/spec.pdf')}`,
        path: 'notes/spec.pdf',
        assetExt: 'pdf',
        mediaKind: 'pdf',
        size: 4,
        modified,
        referencedBy: [],
        uploadState: 'incomplete',
      },
      {
        kind: 'asset',
        entryKey: `asset:${fixtureId('asset', 'notes/scan.png')}`,
        path: 'notes/scan.png',
        assetExt: 'png',
        mediaKind: null,
        size: 4,
        modified,
        referencedBy: [],
        uploadState: 'uploading',
      },
      {
        kind: 'folder',
        entryKey: `folder:${fixtureId('folder', 'notes/empty')}`,
        path: 'notes/empty',
        size: 0,
        modified,
        hasChildren: false,
      },
      {
        kind: 'folder',
        entryKey: `symlink:${fixtureId('symlink', 'notes/skills')}`,
        path: 'notes/skills',
        size: 0,
        modified,
        hasChildren: true,
        link: { target: '../.agents/skills', broken: false },
      },
      {
        kind: 'document',
        entryKey: `symlink:${fixtureId('symlink', 'notes/CLAUDE.md')}`,
        documentPath: 'notes/CLAUDE.md',
        docExt: '',
        size: 0,
        modified,
        link: { target: '../AGENTS.md', broken: false },
      },
      {
        kind: 'asset',
        entryKey: `symlink:${fixtureId('symlink', 'notes/banner.png')}`,
        path: 'notes/banner.png',
        assetExt: 'png',
        mediaKind: 'image',
        size: 0,
        modified,
        referencedBy: [],
        link: { target: '../media/banner.png', broken: false },
      },
      {
        kind: 'asset',
        entryKey: `symlink:${fixtureId('symlink', 'notes/gone')}`,
        path: 'notes/gone',
        assetExt: '',
        mediaKind: null,
        size: 0,
        modified,
        referencedBy: [],
        link: { target: 'missing', broken: true },
      },
    ]);
    expect(result).toMatchObject({ kind: 'page', page: { nextCursor: null, revision: 'r1' } });
  });

  test('a page and a text document of the same name keep apart, and two pages of one name show their extensions', async () => {
    const { listing } = served(() =>
      page([
        documentItem('notes/plan.md'),
        documentItem('notes/plan.mdx'),
        documentItem('notes/plan', 'text'),
      ]),
    );

    const result = await listing.listPage(request('notes'));

    expect(
      entriesOf(result).map(
        (entry) => entry.kind === 'document' && [entry.documentPath, entry.docExt],
      ),
    ).toEqual([
      ['notes/plan.md', '.md'],
      ['notes/plan.mdx', '.mdx'],
      ['notes/plan', ''],
    ]);
  });

  test('a folder opened through a link lists its entries under the link path the tree expanded', async () => {
    const { asked, listing } = served(() =>
      page([documentItem('docs/a.md'), folderItem('docs/b')]),
    );

    const result = await listing.listPage(request('notes/skills'));

    expect(asked[0]?.query.get('folderPath')).toBe('notes/skills');
    expect(entriesOf(result).map(fileEntryToTreePath)).toEqual([
      'notes/skills/a.md',
      'notes/skills/b/',
    ]);
  });

  test('the brain root is listed with no folder selector, a folder by its path, and a next page by its cursor', async () => {
    const { asked, listing } = served(() => page());

    await listing.listPage(request(''));
    await listing.listPage(request('docs/guides', 'c2'));

    expect(
      asked.map(({ query }) => [
        query.has('folderPath'),
        query.get('folderPath'),
        query.get('cursor'),
        query.get('limit'),
      ]),
    ).toEqual([
      [false, null, null, '50'],
      [true, 'docs/guides', 'c2', '50'],
    ]);
  });

  test.each<[string, DirectorySortSpec, Record<string, string>]>([
    [
      'folders first by natural name',
      { order: 'default', lexicographic: 'default', reverse: false },
      { group: 'folders', sortBy: 'name', sortOrder: 'asc', nameOrder: 'natural' },
    ],
    [
      'mixed, reversed',
      { order: 'mixed', lexicographic: 'default', reverse: true },
      { group: 'none', sortBy: 'name', sortOrder: 'desc', nameOrder: 'natural' },
    ],
    [
      'files first, uppercase names first',
      { order: 'files_first', lexicographic: 'upper', reverse: false },
      { group: 'files', sortBy: 'name', sortOrder: 'asc', nameOrder: 'upper' },
    ],
    [
      'by type, lowercase names first',
      { order: 'type', lexicographic: 'lower', reverse: false },
      { group: 'folders', sortBy: 'extension', sortOrder: 'asc', nameOrder: 'lower' },
    ],
    [
      'last modified, newest first',
      { order: 'modified', lexicographic: 'unicode', reverse: false },
      { group: 'folders', sortBy: 'updatedAt', sortOrder: 'desc', nameOrder: 'unicode' },
    ],
    [
      'last modified, reversed to oldest first',
      { order: 'modified', lexicographic: 'default', reverse: true },
      { group: 'folders', sortBy: 'updatedAt', sortOrder: 'asc', nameOrder: 'natural' },
    ],
    [
      'folders first with nested files',
      { order: 'folders_nests_files', lexicographic: 'default', reverse: false },
      { group: 'folders', sortBy: 'name', sortOrder: 'asc', nameOrder: 'natural' },
    ],
  ])('the %s sort asks the listing for that order', async (_name, sort, expected) => {
    const { asked, listing } = served(() => page());

    await listing.listPage(request('', undefined, sort));

    const query = asked[0]?.query;
    expect({
      group: query?.get('group'),
      sortBy: query?.get('sortBy'),
      sortOrder: query?.get('sortOrder'),
      nameOrder: query?.get('nameOrder'),
    }).toEqual(expected);
  });

  test.each([
    [
      'the listing changed since the first page',
      () =>
        apiError(412, 'PRECONDITION_FAILED', 'Changed', {
          reason: 'listing_changed',
          type: 'urn:openknowledge:error:listing-changed',
        }),
    ],
    [
      'the cursor was issued for other filters',
      () =>
        apiError(400, 'BAD_REQUEST', 'Mismatch', {
          reason: 'cursor_mismatch',
          type: 'urn:openknowledge:error:cursor-mismatch',
        }),
    ],
    ['the server did not issue the cursor', () => apiError(400, 'BAD_REQUEST')],
    [
      'the listing answers LISTING_CHANGED',
      () =>
        Response.json(
          { defined: true, code: 'LISTING_CHANGED', message: 'Changed' },
          { status: 412 },
        ),
    ],
    [
      'the listing answers CURSOR_MISMATCH',
      () =>
        Response.json(
          { defined: true, code: 'CURSOR_MISMATCH', message: 'Mismatch' },
          { status: 400 },
        ),
    ],
  ])('a cursor page is stale when %s', async (_name, answer) => {
    const { listing } = served(() => answer());
    expect(await listing.listPage(request('docs', 'c1'))).toEqual({ kind: 'stale' });
  });

  test.each(['moved', 'deleted', 'unchanged'])(
    'an empty ID listing checks whether the folder was %s',
    async (state) => {
      const docs = folderItem('docs', false);
      const { listing, asked } = served(({ route }) => {
        if (route !== 'folder') return page();
        if (state === 'deleted')
          return apiError(404, 'NOT_FOUND', 'Folder gone', { resource: 'folder' });
        return Response.json({ ...docs, path: state === 'moved' ? 'archive' : 'docs' });
      });
      const result = await listing.listPage({ ...request('docs'), folderId: docs.id });
      expect(result.kind).toBe(state === 'unchanged' ? 'page' : 'missing');
      expect(asked.map(({ route, folderId }) => [route, folderId])).toEqual([
        ['files', null],
        ['folder', docs.id],
      ]);
    },
  );

  test('a folder that is gone reads as missing, and a refused root as an error for the tree', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const { listing } = served(() =>
      apiError(404, 'NOT_FOUND', 'No folder at that path', { resource: 'folder' }),
    );
    expect(await listing.listPage(request('docs'))).toEqual({ kind: 'missing' });
    expect(await listing.listPage(request(''))).toMatchObject({
      kind: 'http-error',
      title: 'No folder at that path',
    });
  });

  test('a request that never got an answer is a network error', async () => {
    const { listing } = served(() => {
      throw new TypeError('Failed to fetch');
    });
    expect(await listing.listPage(request('docs'))).toMatchObject({ kind: 'network-error' });
  });

  test('a connection that fails without a label reads as no answer, never as the exception text', async () => {
    const listing = createNamespaceListingSource(
      async () => {
        throw new TypeError('EXCEPTION-SENTINEL');
      },
      () => BRAIN_ID,
    );
    const listed = await listing.listPage(request('docs'));
    expect(listed).toMatchObject({ kind: 'network-error' });
    expect(JSON.stringify(listed)).not.toContain('EXCEPTION-SENTINEL');
    expect(await listing.readRevisions(['docs'], new AbortController().signal)).toMatchObject({
      kind: 'network-error',
    });
  });

  test('a page that breaks the contract tells the tab to reload and logs where, like the other public API callers', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const { listing } = served(() =>
      Response.json({ items: 'PAYLOAD-SENTINEL', nextCursor: null, folderRevision: 'r1' }),
    );

    expect(await listing.listPage(request(''))).toMatchObject({
      kind: 'http-error',
      title: reloadGuidance,
    });
    expect(warn).toHaveBeenCalledExactlyOnceWith(
      '[file-tree] public API response this build cannot read',
      expect.objectContaining({ procedure: 'brains.files.list', status: null }),
    );
    expect(JSON.stringify(warn.mock.calls)).not.toContain('PAYLOAD-SENTINEL');
  });

  test('a sign-in page answering the listing is logged as an answer this build cannot read', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const { listing } = served(
      () =>
        new Response('<html>sign in</html>', {
          status: 401,
          headers: { 'content-type': 'text/html' },
        }),
    );

    expect(await listing.listPage(request(''))).toMatchObject({ kind: 'http-error' });
    expect(warn).toHaveBeenCalledExactlyOnceWith(
      '[file-tree] public API response this build cannot read',
      { procedure: 'brains.files.list', status: 401, fields: [] },
    );
  });
});

describe('the tree order of a files page', () => {
  const at = (minute: number) => `2026-10-01T00:${String(minute).padStart(2, '0')}:00.000Z`;
  const touched = <Item extends object>(item: Item, minute: number) => ({
    ...item,
    updatedAt: at(minute),
  });
  const items = [
    touched(documentItem('notes.md'), 8),
    touched(folderItem('v1.2'), 1),
    touched(documentItem('a.md'), 6),
    touched(assetItem('image.PNG'), 3),
    touched(folderItem('alpha10'), 5),
    touched(documentItem('Zeta.md'), 9),
    touched(documentItem('a-b.md'), 6),
    touched(
      linkItem('linked', 'alpha2', { kind: 'folder', folderId: fixtureId('folder', 'alpha2') }),
      7,
    ),
    touched(documentItem('notes 2.md'), 8),
    touched(documentItem('zeta.txt', 'text'), 2),
    touched(folderItem('Beta'), 9),
    touched(documentItem('deck.MDX'), 4),
    touched(assetItem('README'), 8),
    touched(documentItem('a b.md'), 2),
    touched(linkItem('gone', 'nowhere', null), 4),
    touched(documentItem('notes10.md'), 1),
    touched(folderItem('alpha2'), 5),
    touched(documentItem('Ébauche.md'), 5),
    touched(assetItem('photo.png'), 6),
    touched(documentItem('Notes2.md'), 3),
    touched(
      linkItem('shortcut.md', 'a.md', {
        kind: 'document',
        documentId: fixtureId('document', 'a.md'),
      }),
      2,
    ),
    touched(folderItem('_archive'), 3),
    touched(documentItem('config.yaml', 'text'), 1),
    touched(documentItem('_draft.md'), 7),
    touched(assetItem('report.pdf'), 5),
  ];

  test.each<[DirectorySortSpec['order'], DirectorySortSpec['lexicographic'], boolean, string]>([
    [
      'default',
      'default',
      false,
      '_archive/|alpha2/|alpha10/|Beta/|v1.2/|_draft.md|a b.md|a-b.md|a.md|config.yaml|deck.MDX|Ébauche.md|gone|image.PNG|linked/|Notes2.md|notes10.md|notes 2.md|notes.md|photo.png|README|report.pdf|shortcut.md|Zeta.md|zeta.txt',
    ],
    [
      'default',
      'default',
      true,
      'v1.2/|Beta/|alpha10/|alpha2/|_archive/|zeta.txt|Zeta.md|shortcut.md|report.pdf|README|photo.png|notes.md|notes 2.md|notes10.md|Notes2.md|linked/|image.PNG|gone|Ébauche.md|deck.MDX|config.yaml|a.md|a-b.md|a b.md|_draft.md',
    ],
    [
      'mixed',
      'default',
      false,
      '_archive/|_draft.md|a b.md|a-b.md|a.md|alpha2/|alpha10/|Beta/|config.yaml|deck.MDX|Ébauche.md|gone|image.PNG|linked/|Notes2.md|notes10.md|notes 2.md|notes.md|photo.png|README|report.pdf|shortcut.md|v1.2/|Zeta.md|zeta.txt',
    ],
    [
      'mixed',
      'default',
      true,
      'zeta.txt|Zeta.md|v1.2/|shortcut.md|report.pdf|README|photo.png|notes.md|notes 2.md|notes10.md|Notes2.md|linked/|image.PNG|gone|Ébauche.md|deck.MDX|config.yaml|Beta/|alpha10/|alpha2/|a.md|a-b.md|a b.md|_draft.md|_archive/',
    ],
    [
      'files_first',
      'default',
      false,
      '_draft.md|a b.md|a-b.md|a.md|config.yaml|deck.MDX|Ébauche.md|gone|image.PNG|linked/|Notes2.md|notes10.md|notes 2.md|notes.md|photo.png|README|report.pdf|shortcut.md|Zeta.md|zeta.txt|_archive/|alpha2/|alpha10/|Beta/|v1.2/',
    ],
    [
      'files_first',
      'default',
      true,
      'zeta.txt|Zeta.md|shortcut.md|report.pdf|README|photo.png|notes.md|notes 2.md|notes10.md|Notes2.md|linked/|image.PNG|gone|Ébauche.md|deck.MDX|config.yaml|a.md|a-b.md|a b.md|_draft.md|v1.2/|Beta/|alpha10/|alpha2/|_archive/',
    ],
    [
      'type',
      'default',
      false,
      '_archive/|alpha2/|alpha10/|Beta/|v1.2/|gone|linked/|README|_draft.md|a b.md|a-b.md|a.md|Ébauche.md|Notes2.md|notes10.md|notes 2.md|notes.md|shortcut.md|Zeta.md|deck.MDX|report.pdf|image.PNG|photo.png|zeta.txt|config.yaml',
    ],
    [
      'type',
      'default',
      true,
      'v1.2/|Beta/|alpha10/|alpha2/|_archive/|config.yaml|zeta.txt|photo.png|image.PNG|report.pdf|deck.MDX|Zeta.md|shortcut.md|notes.md|notes 2.md|notes10.md|Notes2.md|Ébauche.md|a.md|a-b.md|a b.md|_draft.md|README|linked/|gone',
    ],
    [
      'modified',
      'default',
      false,
      'Beta/|alpha10/|alpha2/|_archive/|v1.2/|Zeta.md|README|notes.md|notes 2.md|linked/|_draft.md|photo.png|a.md|a-b.md|report.pdf|Ébauche.md|gone|deck.MDX|Notes2.md|image.PNG|zeta.txt|shortcut.md|a b.md|notes10.md|config.yaml',
    ],
    [
      'modified',
      'default',
      true,
      'v1.2/|_archive/|alpha2/|alpha10/|Beta/|config.yaml|notes10.md|a b.md|shortcut.md|zeta.txt|image.PNG|Notes2.md|deck.MDX|gone|Ébauche.md|report.pdf|a-b.md|a.md|photo.png|_draft.md|linked/|notes 2.md|notes.md|README|Zeta.md',
    ],
    [
      'default',
      'upper',
      false,
      'Beta/|_archive/|alpha2/|alpha10/|v1.2/|Ébauche.md|Notes2.md|README|Zeta.md|_draft.md|a b.md|a-b.md|a.md|config.yaml|deck.MDX|gone|image.PNG|linked/|notes10.md|notes 2.md|notes.md|photo.png|report.pdf|shortcut.md|zeta.txt',
    ],
    [
      'default',
      'lower',
      true,
      'Beta/|_archive/|v1.2/|alpha10/|alpha2/|Zeta.md|README|Notes2.md|Ébauche.md|_draft.md|zeta.txt|shortcut.md|report.pdf|photo.png|notes.md|notes 2.md|notes10.md|linked/|image.PNG|gone|deck.MDX|config.yaml|a.md|a-b.md|a b.md',
    ],
    [
      'mixed',
      'unicode',
      false,
      'Beta/|Notes2.md|README|Zeta.md|_archive/|_draft.md|a b.md|a-b.md|a.md|alpha10/|alpha2/|config.yaml|deck.MDX|gone|image.PNG|linked/|notes 2.md|notes.md|notes10.md|photo.png|report.pdf|shortcut.md|v1.2/|zeta.txt|Ébauche.md',
    ],
  ])(
    'the %s sort with %s names (reversed: %s) orders rows as the server pages them',
    async (order, lexicographic, reverse, serverOrder) => {
      const sort: DirectorySortSpec = { order, lexicographic, reverse };
      const { listing } = served(() => page(items));

      const entries = entriesOf(await listing.listPage(request('', undefined, sort)));
      const known = entryByTreePath(entries);
      const treeOrder = entries
        .map((entry) => {
          const path = fileEntryToTreePath(entry);
          return { path, basename: path.replace(/\/$/, ''), isDirectory: path.endsWith('/') };
        })
        .sort((left, right) => compareFileTreeCandidates(left, right, known, sort))
        .map(({ path }) => path);

      expect(treeOrder).toEqual(serverOrder.split('|'));
    },
  );
});

describe('files listing source recovery', () => {
  test('reads the revisions of listed folders and of links to folders by folder ID', async () => {
    const docs = fixtureId('folder', 'docs');
    const shared = fixtureId('folder', 'elsewhere/shared');
    const inner = fixtureId('folder', 'docs/inner');
    const { asked, listing } = served((next) => {
      if (next.route === 'revisions')
        return revisions([
          { folderId: docs, revision: 'r2' },
          { folderId: shared, revision: 'r5' },
          { folderId: inner, revision: null },
        ]);
      return next.query.get('folderPath') === 'docs'
        ? page([folderItem('docs/inner')])
        : page([
            folderItem('docs'),
            linkItem('shared', 'elsewhere/shared', { kind: 'folder', folderId: shared }),
            documentItem('readme.md'),
          ]);
    });
    await listing.listPage(request(''));
    await listing.listPage(request('docs'));
    asked.length = 0;

    const result = await listing.readRevisions(
      ['docs', 'shared', 'docs/inner'],
      new AbortController().signal,
    );

    expect(asked).toEqual([
      expect.objectContaining({ route: 'revisions', folderIds: [docs, shared, inner] }),
    ]);
    expect(result).toEqual({
      kind: 'revisions',
      revisions: new Map([
        ['docs', 'r2'],
        ['shared', 'r5'],
        ['docs/inner', null],
      ]),
    });
  });

  test('learns the ID of a loaded folder it never saw listed from its path, once, and reads its revision by that ID', async () => {
    const deep = fixtureId('folder', 'docs/deep');
    const { asked, listing } = served((next) => {
      if (next.route === 'lookup') return Response.json(folderItem('docs/deep'));
      if (next.route === 'revisions')
        return revisions(next.folderIds.map((folderId) => ({ folderId, revision: 'r7' })));
      return page([documentItem('docs/deep/notes.md')]);
    });
    await listing.listPage(request('docs/deep'));
    asked.length = 0;

    const first = await listing.readRevisions(['docs/deep'], new AbortController().signal);
    const second = await listing.readRevisions(['docs/deep'], new AbortController().signal);

    expect(first).toEqual({ kind: 'revisions', revisions: new Map([['docs/deep', 'r7']]) });
    expect(second).toEqual(first);
    expect(
      asked.map(({ route, query, folderIds }) => [route, query.get('path'), folderIds]),
    ).toEqual([
      ['lookup', 'docs/deep', []],
      ['revisions', null, [deep]],
      ['revisions', null, [deep]],
    ]);
  });

  test('a loaded folder it never saw listed that the server no longer finds reads as gone', async () => {
    const docs = fixtureId('folder', 'docs');
    const { asked, listing } = served((next) => {
      if (next.route === 'lookup')
        return apiError(404, 'NOT_FOUND', 'Folder not found', { resource: 'folder' });
      if (next.route === 'revisions')
        return revisions(next.folderIds.map((folderId) => ({ folderId, revision: 'r2' })));
      return page([folderItem('docs')]);
    });
    await listing.listPage(request(''));
    asked.length = 0;

    const result = await listing.readRevisions(
      ['docs', 'docs/removed'],
      new AbortController().signal,
    );

    expect(result).toEqual({
      kind: 'revisions',
      revisions: new Map([
        ['docs/removed', null],
        ['docs', 'r2'],
      ]),
    });
    expect(
      asked.filter(({ route }) => route === 'revisions').map(({ folderIds }) => folderIds),
    ).toEqual([[docs]]);
  });

  test('a lookup refused because the brain is gone never reads the folder as gone', async () => {
    const { listing } = served((next) =>
      next.route === 'lookup'
        ? apiError(404, 'NOT_FOUND', 'Brain not found', { resource: 'brain' })
        : page(),
    );

    const result = await listing.readRevisions(['docs/deep'], new AbortController().signal);

    expect(result.kind).not.toBe('revisions');
  });

  test(`asks for at most the contract's number of folders at a time`, async () => {
    const folders = Array.from({ length: 501 }, (_, index) => `f${index}`);
    const { asked, listing } = served((next) =>
      next.route === 'revisions'
        ? revisions(next.folderIds.map((folderId) => ({ folderId, revision: 'r1' })))
        : page(folders.map((path) => folderItem(path))),
    );
    await listing.listPage(request(''));
    asked.length = 0;

    const result = await listing.readRevisions(folders, new AbortController().signal);

    expect(asked.map(({ folderIds }) => folderIds.length)).toEqual([500, 1]);
    expect(result.kind === 'revisions' ? result.revisions.size : 0).toBe(501);
  });

  test('re-requests the root with the ETag of its last first page, keeps its revision on 304 and takes the new one on 200', async () => {
    let etag = '"listing-1"';
    let rootRevision = 'root-1';
    const { asked, listing } = served((next) => {
      if (next.ifNoneMatch === etag) return new Response(null, { status: 304, headers: { etag } });
      return page([documentItem('readme.md')], { folderRevision: rootRevision, etag });
    });
    await listing.listPage(request(''));
    asked.length = 0;

    expect(await listing.readRevisions([''], new AbortController().signal)).toEqual({
      kind: 'revisions',
      revisions: new Map([['', 'root-1']]),
    });
    etag = '"listing-2"';
    rootRevision = 'root-2';
    expect(await listing.readRevisions([''], new AbortController().signal)).toEqual({
      kind: 'revisions',
      revisions: new Map([['', 'root-2']]),
    });
    expect(await listing.readRevisions([''], new AbortController().signal)).toEqual({
      kind: 'revisions',
      revisions: new Map([['', 'root-2']]),
    });

    expect(
      asked.map(({ route, query, ifNoneMatch }) => [route, query.has('folderPath'), ifNoneMatch]),
    ).toEqual([
      ['files', false, '"listing-1"'],
      ['files', false, '"listing-1"'],
      ['files', false, '"listing-2"'],
    ]);
  });

  test('re-requests the root of a server that sends no ETag without one and answers its current revision', async () => {
    let rootRevision = 'root-1';
    const { asked, listing } = served(() => page([], { folderRevision: rootRevision }));
    await listing.listPage(request(''));
    rootRevision = 'root-2';
    asked.length = 0;

    const result = await listing.readRevisions([''], new AbortController().signal);

    expect(asked.map(({ ifNoneMatch }) => ifNoneMatch)).toEqual([null]);
    expect(result).toEqual({ kind: 'revisions', revisions: new Map([['', 'root-2']]) });
  });

  test('a root answered with no folder revision is reported changed, never gone', async () => {
    const { listing } = served(() => page([], { folderRevision: null }));
    await listing.listPage(request(''));

    const first = await listing.readRevisions([''], new AbortController().signal);
    const second = await listing.readRevisions([''], new AbortController().signal);

    const rootOf = (result: typeof first) =>
      result.kind === 'revisions' ? result.revisions.get('') : undefined;
    expect(rootOf(first)).toEqual(expect.any(String));
    expect(rootOf(second)).toEqual(expect.any(String));
    expect(rootOf(second)).not.toBe(rootOf(first));
  });

  test('a root never listed is left out and nothing is sent for it', async () => {
    const { asked, listing } = served(() => page());

    expect(await listing.readRevisions([''], new AbortController().signal)).toEqual({
      kind: 'revisions',
      revisions: new Map(),
    });
    expect(asked).toEqual([]);
  });

  test('folder IDs from one brain are never asked of another', async () => {
    let brainId = BRAIN_ID;
    const otherDocs = fixtureId('folder', 'other/docs');
    const asked: Asked[] = [];
    const client = createPublicApiClient({
      connection: { connectionType: 'cli' },
      validation: 'full',
      origin: 'https://project.example',
      fetch: async (input, init) => {
        const next = await askedOf(input, init);
        asked.push(next);
        if (next.route === 'lookup') return Response.json({ ...folderItem('docs'), id: otherDocs });
        if (next.route === 'revisions')
          return revisions(next.folderIds.map((folderId) => ({ folderId, revision: 'r1' })));
        return page([folderItem('docs')]);
      },
    });
    const listing = createNamespaceListingSource(
      async () => client,
      () => brainId,
    );
    await listing.listPage(request(''));
    brainId = '0195ca00-0000-7000-8000-000000000002';
    asked.length = 0;

    expect(await listing.readRevisions(['docs'], new AbortController().signal)).toEqual({
      kind: 'revisions',
      revisions: new Map([['docs', 'r1']]),
    });
    expect(asked.map(({ route, folderIds }) => [route, folderIds])).toEqual([
      ['lookup', []],
      ['revisions', [otherDocs]],
    ]);
  });

  test('revisions a server cannot find read as unsupported, and a proxy page says something else answered', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    let answer: () => Response = () => page([folderItem('docs')]);
    const { listing } = served(() => answer());
    await listing.listPage(request(''));

    answer = () => apiError(404, 'NOT_FOUND');
    expect(await listing.readRevisions(['docs'], new AbortController().signal)).toEqual({
      kind: 'unsupported',
    });
    answer = () =>
      new Response('<html>PROXY-SENTINEL</html>', {
        status: 502,
        headers: { 'content-type': 'text/html' },
      });
    expect(await listing.readRevisions(['docs'], new AbortController().signal)).toMatchObject({
      kind: 'http-error',
      title:
        'Something other than the OpenKnowledge server answered. A proxy, firewall or sign-in page may be in the way. Check your network and try again.',
    });
  });
});

describe('the tree over the files listing', () => {
  const messages = {
    fallbackErrorTitle: 'Failed to load documents',
    couldNotReachServerTitle: 'Could not reach server',
  };

  async function settle(): Promise<void> {
    for (let index = 0; index < 10; index += 1)
      await new Promise((resolve) => setTimeout(resolve, 0));
  }

  function tree(
    answer: (asked: Asked) => Response | Promise<Response>,
    pageSize = 50,
    { sort = DEFAULT_DIRECTORY_SORT, retainedEntryBudget = 1_000 } = {},
  ) {
    const { asked, listing } = served(answer);
    const controller = new FileTreeListingController({
      source: listing,
      pageSize,
      retainedEntryBudget,
      isRelaunchInFlight: () => false,
    });
    controller.configure({
      visibility: { showHiddenFiles: false },
      sort,
      messages,
    });
    controller.start();
    const shown = () => controller.getSnapshot().entries.map(fileEntryToTreePath).sort();
    return { asked, controller, shown };
  }

  test('Markdown siblings on different cursor pages keep distinct names and IDs through refresh', async () => {
    const md = documentItem('plan.md');
    const mdx = documentItem('plan.mdx');
    const { controller, shown } = tree(
      ({ query }) => (query.has('cursor') ? page([mdx]) : page([md], { nextCursor: 'more' })),
      1,
    );
    await vi.waitFor(() => expect(shown()).toEqual(['plan.md']));
    controller.loadMore('');
    await vi.waitFor(() => expect(shown()).toEqual(['plan.md', 'plan.mdx']));
    const checkSelection = () => {
      const { entries } = controller.getSnapshot();
      for (const file of [md, mdx]) {
        const action = resolveFileTreeSelectionAction(file.path, entries, {
          catalogDocuments: true,
        });
        expect(action).toEqual({ kind: 'document', path: file.path });
        if (action.kind === 'document')
          expect(targetIdentity({ kind: 'file', path: action.path }, entries).id).toBe(file.id);
      }
    };
    checkSelection();
    await controller.reread('');
    checkSelection();
    controller.dispose();
  });

  test('a moved folder read by ID cannot display its children under its former path', async () => {
    const docs = folderItem('docs');
    let moved = false;
    const { controller, shown } = tree(({ query }) => {
      if (query.get('folderId') === docs.id) return page([documentItem('archive/current.md')]);
      return page([moved ? { ...docs, path: 'archive' } : docs]);
    });
    await vi.waitFor(() => expect(shown()).toEqual(['docs/']));
    const observed = new Set<string>();
    const unsubscribe = controller.subscribe(() => {
      for (const path of shown()) observed.add(path);
    });
    moved = true;
    controller.observeExpandedFolderPaths(['docs/']);
    await vi.waitFor(() => expect(shown()).toEqual(['archive/']));
    expect(observed.has('docs/current.md')).toBe(false);
    unsubscribe();
    controller.dispose();
  });

  test('loading more after a move uses the new occupant of the expanded path', async () => {
    const docs = folderItem('docs');
    const replacement = { ...docs, id: fixtureId('folder', 'replacement') };
    let moved = false;
    const { controller, shown } = tree(({ query }) => {
      if (query.get('folderId') === docs.id)
        return moved
          ? page([documentItem('archive/b.md')])
          : page([documentItem('docs/a.md')], { nextCursor: 'docs-next' });
      if (query.get('folderId') === replacement.id)
        return page([documentItem('docs/replacement.md')]);
      return page(moved ? [{ ...docs, path: 'archive' }, replacement] : [docs]);
    });
    await vi.waitFor(() => expect(shown()).toEqual(['docs/']));
    controller.observeExpandedFolderPaths(['docs/']);
    await vi.waitFor(() => expect(shown()).toContain('docs/a.md'));
    moved = true;
    controller.loadMore('docs/');
    await vi.waitFor(() => expect(shown()).toEqual(['archive/', 'docs/', 'docs/replacement.md']));
    controller.dispose();
  });

  test('nested aliases that reach the same subfolder can both be expanded', async () => {
    const { controller, shown } = tree(({ query }) => {
      const path = query.get('folderPath');
      if (path === 'outer')
        return page(
          ['left', 'right'].map((name) =>
            linkItem(`linked/${name}`, '../target', {
              kind: 'folder',
              folderId: fixtureId('folder', 'target'),
            }),
          ),
        );
      if (path === 'outer/left' || path === 'outer/right') return page([folderItem('target/sub')]);
      if (path?.endsWith('/sub') || query.has('folderId'))
        return page([documentItem('target/sub/item.md')]);
      return page([
        linkItem('outer', 'linked', { kind: 'folder', folderId: fixtureId('folder', 'linked') }),
      ]);
    });
    await vi.waitFor(() => expect(shown()).toEqual(['outer/']));
    controller.observeExpandedFolderPaths(['outer/']);
    await vi.waitFor(() => expect(shown()).toContain('outer/right/'));
    const expanded = ['outer/', 'outer/left/', 'outer/right/'];
    controller.observeExpandedFolderPaths(expanded);
    await vi.waitFor(() =>
      expect(shown()).toEqual(expect.arrayContaining(['outer/left/sub/', 'outer/right/sub/'])),
    );
    controller.observeExpandedFolderPaths([...expanded, 'outer/left/sub/']);
    await vi.waitFor(() => expect(shown()).toContain('outer/left/sub/item.md'));
    controller.observeExpandedFolderPaths([...expanded, 'outer/left/sub/', 'outer/right/sub/']);
    await vi.waitFor(() => expect(shown()).toContain('outer/right/sub/item.md'));
    expect(shown()).toContain('outer/left/sub/item.md');
    controller.dispose();
  });

  test('a cursor issued before a folder gets its ID keeps the path selector', async () => {
    const root = Promise.withResolvers<Response>();
    const { controller, shown, asked } = tree(({ query }) => {
      if (query.get('cursor')) return page([documentItem('docs/b.md')]);
      if (query.get('folderPath'))
        return page([documentItem('docs/a.md')], { nextCursor: 'cursor' });
      return root.promise;
    }, 1);
    controller.ensureDirectoriesLoaded(['docs']);
    await vi.waitFor(() => expect(shown()).toContain('docs/a.md'));
    root.resolve(page([folderItem('docs')]));
    await vi.waitFor(() => expect(controller.getSnapshot().loading).toBe(false));
    controller.loadMore('docs/');
    await vi.waitFor(() => expect(shown()).toContain('docs/b.md'));
    expect(asked.at(-1)?.query.get('folderPath')).toBe('docs');
    controller.dispose();
  });

  test('a new folder at the same path never inherits the old folder’s children or cursor', async () => {
    const original = fixtureId('folder', 'docs');
    const replacement = fixtureId('folder', 'replacement');
    let id = original;
    const { controller, shown, asked } = tree(({ query }) => {
      if (query.get('folderId') === original)
        return page([documentItem('docs/old.md')], { nextCursor: 'old-cursor' });
      if (query.get('folderId') === replacement) return page([documentItem('docs/new.md')]);
      return page([{ ...folderItem('docs'), id }]);
    }, 1);
    await settle();
    controller.observeExpandedFolderPaths(['docs/']);
    await settle();
    expect(shown()).toEqual(['docs/', 'docs/old.md']);
    id = replacement;
    controller.handleFilesChanged(['']);
    await settle();
    expect(shown()).toEqual(['docs/', 'docs/new.md']);
    expect(asked.at(-1)?.query.get('cursor')).toBeNull();
    expect(controller.getSnapshot().directoriesWithMore.size).toBe(0);
    controller.dispose();
  });

  test('a folder removed on the server is pruned once recovery reads it as gone', async () => {
    let archiveExists = true;
    const archive = fixtureId('folder', 'archive');
    const { controller, shown } = tree((next) => {
      if (next.route === 'revisions')
        return revisions(
          next.folderIds.map((folderId) => ({
            folderId,
            revision: folderId === archive && !archiveExists ? null : 'r1',
          })),
        );
      return next.query.get('folderId') === archive
        ? page([documentItem('archive/old.md')])
        : page([folderItem('archive'), documentItem('keep.md')]);
    });
    await settle();
    controller.observeExpandedFolderPaths(['archive/']);
    await settle();
    expect(shown()).toEqual(['archive/', 'archive/old.md', 'keep.md']);

    archiveExists = false;
    await controller.recover();
    await settle();

    expect(shown()).toEqual(['keep.md']);
    controller.dispose();
  });

  test('recovery refreshes a folder opened by its path whose row sits on a page of its parent the tree never loaded', async () => {
    let deepRevision = 'r1';
    const deepFiles = [documentItem('deep/old.md')];
    const { controller, shown } = tree((next) => {
      if (next.route === 'lookup') return Response.json(folderItem('deep'));
      if (next.route === 'revisions')
        return revisions(next.folderIds.map((folderId) => ({ folderId, revision: deepRevision })));
      if (next.query.get('folderPath') === 'deep')
        return page(deepFiles, { folderRevision: deepRevision });
      return next.query.get('cursor') === null
        ? page([folderItem('alpha')], { nextCursor: 'more' })
        : page([folderItem('deep')]);
    }, 1);
    await settle();
    controller.ensureDirectoriesLoaded(['deep']);
    await settle();
    expect(shown()).toEqual(['alpha/', 'deep/', 'deep/old.md']);

    deepFiles.push(documentItem('deep/new.md'));
    deepRevision = 'r2';
    await controller.recover();
    await settle();

    expect(shown()).toEqual(['alpha/', 'deep/', 'deep/new.md', 'deep/old.md']);
    controller.dispose();
  });

  test('a folder trimmed back to its first page keeps the rows of the first page the server sent', async () => {
    const pages: Record<string, readonly unknown[][]> = {
      '': [
        [folderItem('beta'), folderItem('alpha')],
        [documentItem('b.md'), documentItem('a.md')],
      ],
      beta: [[documentItem('beta/inside.md')]],
    };
    const { controller, shown } = tree(
      (next) => {
        const folder =
          pages[next.query.get('folderId') === fixtureId('folder', 'beta') ? 'beta' : ''] ?? [];
        const index = Number(next.query.get('cursor') ?? '0');
        return page(folder[index] ?? [], {
          nextCursor: index + 1 < folder.length ? String(index + 1) : null,
        });
      },
      2,
      { sort: { ...DEFAULT_DIRECTORY_SORT, reverse: true }, retainedEntryBudget: 3 },
    );
    await settle();
    controller.loadMore('');
    await settle();
    expect(shown()).toEqual(['a.md', 'alpha/', 'b.md', 'beta/']);

    controller.observeExpandedFolderPaths(['beta/']);
    await settle();
    expect(shown()).toEqual(['alpha/', 'beta/', 'beta/inside.md']);

    controller.loadMore('');
    await settle();
    expect(shown()).toEqual(['a.md', 'alpha/', 'b.md', 'beta/', 'beta/inside.md']);
    controller.dispose();
  });

  test('a listing that changed while it was paged is read again from its first page', async () => {
    let generation = 1;
    const firstPages: string[] = [];
    const { controller, shown } = tree((next) => {
      const cursor = next.query.get('cursor');
      if (cursor === null) {
        firstPages.push(`generation-${generation}`);
        return page([documentItem(`a-${generation}.md`)], { nextCursor: `after-${generation}` });
      }
      if (cursor !== `after-${generation}`)
        return apiError(412, 'PRECONDITION_FAILED', 'Changed', {
          reason: 'listing_changed',
          type: 'urn:openknowledge:error:listing-changed',
        });
      return page([documentItem(`b-${generation}.md`)]);
    }, 1);
    await settle();
    expect(shown()).toEqual(['a-1.md']);

    generation = 2;
    controller.loadMore('');
    await settle();

    expect(firstPages).toEqual(['generation-1', 'generation-2']);
    expect(shown()).toEqual(['a-2.md']);
    controller.loadMore('');
    await settle();
    expect(shown()).toEqual(['a-2.md', 'b-2.md']);
    controller.dispose();
  });
});

describe('a cloud tab whose brain id has not loaded', () => {
  afterEach(() => {
    setBrowserBrainId(null);
    vi.unstubAllGlobals();
  });

  function recordingClient() {
    const paths: string[] = [];
    const client = createPublicApiClient({
      connection: { connectionType: 'cli' },
      validation: 'full',
      origin: 'https://cloud.example',
      fetch: async (input, init) => {
        paths.push(new URL(new Request(input, init).url).pathname);
        return page();
      },
    });
    return { client, paths };
  }

  test('sends nothing and reports no answer instead of listing the local brain', async () => {
    const { client, paths } = recordingClient();
    const connect = vi.fn(async () => client);
    const listing = createNamespaceListingSource(connect, () => null);

    const listed = await listing.listPage(request(''));
    const read = await listing.readRevisions([''], new AbortController().signal);

    for (const result of [listed, read]) {
      expect(result).toMatchObject({ kind: 'network-error' });
      const cause = (result as { cause?: unknown }).cause;
      expect(cause).toBeInstanceOf(BrainApiUnavailableError);
      expect((cause as BrainApiUnavailableError).reason).toBe('no-project-id');
    }
    expect(connect).not.toHaveBeenCalled();
    expect(paths).toEqual([]);
  });

  test('takes the id from the shared brain id rule', async () => {
    vi.stubGlobal('window', {
      location: {
        origin: 'https://cloud.example',
        pathname: `/projects/${BRAIN_ID}/notes`,
        protocol: 'https:',
      },
    });
    const { client, paths } = recordingClient();
    const listing = createNamespaceListingSource(async () => client);

    expect((await listing.listPage(request(''))).kind).toBe('network-error');
    setBrowserBrainId(BRAIN_ID);
    expect((await listing.listPage(request(''))).kind).toBe('page');

    expect(paths).toEqual([`/v1/brains/${BRAIN_ID}/files`]);
  });
});
