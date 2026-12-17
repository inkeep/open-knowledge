import { storedDocumentPath } from '@inkeep/openknowledge-core/document-path';
import { isPublicApiScopeEnded } from '@inkeep/openknowledge-core/public-api';
import { toWikiLinkSlug } from '@inkeep/openknowledge-core/utils/slug';
import { createTargetNamespace } from '@inkeep/openknowledge-core/utils/target-namespace';
import { QueryClient } from '@tanstack/react-query';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { documentIndexOf } from '@/editor/document-index';
import {
  __resetPageListCacheForTests,
  buildPagesByBasenameIndex,
  buildPagesBySlugIndex,
  setPageListCache,
} from '@/editor/page-list-cache';
import { BrainApiUnavailableError } from '@/lib/brain-api-support';
import { setBrowserBrainId } from '@/lib/brain-capabilities';
import { switchBrainScope } from '@/lib/brain-scope';
import type { BrainReadScope } from '@/lib/data/brain-read-scope';
import { DEVICE_ROOT } from '@/lib/data/query-roots';
import {
  documentVersionsOptions,
  getDocumentVersion,
  listDocumentHeadings,
  listDocumentVersions,
  listOlderDocumentVersions,
  listWikiLinkTargetHeadings,
  openDocumentVersionReader,
} from '@/lib/document-versions-client';
import { takeBrainRequestScope } from '@/lib/public-api-client';
import {
  brainApiQuery,
  brainApiRoute,
  publicApiError,
} from '@/test-utils/brain-api-fetch.test-helper';
import {
  documentIdOf,
  documentMetadata,
  documentMetadataAnswer,
} from '@/test-utils/document-versions-fetch.test-helper';
import { publishListedDocuments } from '@/test-utils/listed-documents.test-helper';

const BRAIN_ID = 'project-1';

const SCOPE: BrainReadScope = { root: [DEVICE_ROOT, 'no-brain'], brainId: BRAIN_ID };

const DOCUMENT_ID = documentIdOf('notes/a.md');
const ENTRY = {
  brainId: BRAIN_ID,
  documentId: DOCUMENT_ID,
  version: 'v-1',
  previousVersion: null,
  startedAt: '2026-10-07T00:00:00.000Z',
  endedAt: '2026-10-07T00:01:00.000Z',
  rename: null,
  contributors: [
    { createdBy: { id: 'usr_ada', name: 'Ada', image: null, email: '' }, actor: null },
  ],
  summaries: [],
};

let requests: { method: string; path: string; query: URLSearchParams }[];

function listPages(paths: readonly string[]): void {
  const pages = createTargetNamespace('document', paths);
  setPageListCache({
    pages,
    folderPaths: new Set(),
    pagesBySlug: buildPagesBySlugIndex(pages, toWikiLinkSlug),
    pagesByBasename: buildPagesByBasenameIndex(pages, toWikiLinkSlug),
    documentIndex: documentIndexOf(
      new Map(paths.map((path) => [path, storedDocumentPath(path)])),
      true,
    ),
  });
}

function requestsAfterLookup() {
  return requests.filter((request) => !request.path.endsWith('/documents/lookup'));
}

const HEADINGS_DOCUMENT = documentMetadata('notes/a.md');

function serve(
  answer: (route: string, query: URLSearchParams) => Response,
  metadata: (input: RequestInfo | URL) => Response | null = documentMetadataAnswer,
) {
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const route = brainApiRoute(input) ?? '';
      const url = new URL(String(input), 'http://local');
      requests.push({ method: init?.method ?? 'GET', path: url.pathname, query: url.searchParams });
      return metadata(input) ?? answer(route, brainApiQuery(input));
    }),
  );
}

beforeEach(() => {
  requests = [];
  setBrowserBrainId(BRAIN_ID);
  vi.stubGlobal('window', { location: new URL('http://local/') });
  publishListedDocuments(['notes/a.md']);
});

afterEach(() => {
  __resetPageListCacheForTests();
  setBrowserBrainId(null);
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('document versions client', () => {
  test('lists a document history through the brain API', async () => {
    serve(() => Response.json({ items: [ENTRY], nextCursor: null }));
    expect(await listDocumentVersions('notes/a.md', { limit: 100 })).toEqual({
      entries: [ENTRY],
      nextCursor: null,
    });
    expect(requests).toHaveLength(2);
    expect(requests[0]?.path).toBe(`/v1/brains/${BRAIN_ID}/documents/lookup`);
    expect(requests[0]?.query.get('path')).toBe('notes/a.md');
    expect(requests[1]?.path).toBe(`/v1/brains/${BRAIN_ID}/documents/${DOCUMENT_ID}/versions`);
    expect(requests[1]?.query.has('docName')).toBe(false);
    expect(requests[1]?.query.get('limit')).toBe('100');
  });

  test('reads one version', async () => {
    serve(() => Response.json({ ...ENTRY, content: '# Old\n' }));
    expect(await getDocumentVersion('notes/a.md', 'v-1')).toMatchObject({
      version: 'v-1',
      content: '# Old\n',
    });
    expect(requestsAfterLookup().map((request) => request.path)).toEqual([
      `/v1/brains/${BRAIN_ID}/documents/${DOCUMENT_ID}/versions/v-1`,
    ]);
    expect(requestsAfterLookup()[0]?.query.has('docName')).toBe(false);
  });

  test('a version reader cannot send another request after leaving its brain', async () => {
    serve(() => Response.json({ ...ENTRY, content: '# Old\n' }));
    const read = await openDocumentVersionReader('notes/a.md');
    switchBrainScope({ brainPath: null });

    await expect(read('v-1')).rejects.toSatisfy(isPublicApiScopeEnded);
    expect(requestsAfterLookup()).toEqual([]);
  });

  test('a document the server does not know lists no history', async () => {
    serve(() => publicApiError(404, 'NOT_FOUND', 'Document not found', { resource: 'document' }));
    const client = new QueryClient();
    expect(await client.query(documentVersionsOptions(SCOPE, 'notes/a.md'))).toEqual({
      entries: [],
      nextCursor: null,
    });
  });

  test('lists headings under the document ID its path looks up', async () => {
    const headings = [{ level: 1, text: 'One', slug: 'one' }];
    serve(() => Response.json({ document: HEADINGS_DOCUMENT, items: headings, nextCursor: null }));
    expect(await listDocumentHeadings('notes/a.md')).toEqual(headings);
    expect(requests.map(({ path, query }) => [path, query.get('path')])).toEqual([
      [`/v1/brains/${BRAIN_ID}/documents/lookup`, 'notes/a.md'],
      [`/v1/brains/${BRAIN_ID}/documents/${DOCUMENT_ID}/headings`, null],
    ]);
  });

  test('looks a listed .mdx page up once, at its .mdx path', async () => {
    publishListedDocuments(['notes/a.mdx']);
    serve(() => Response.json({ document: HEADINGS_DOCUMENT, items: [], nextCursor: null }));
    expect(await listDocumentHeadings('notes/a.mdx')).toEqual([]);
    expect(requests.map(({ query }) => query.get('path'))).toEqual(['notes/a.mdx', null]);
  });

  test('extensionless wiki link text reads the page it resolves to', async () => {
    listPages(['notes/a.mdx']);
    serve(() => Response.json({ document: HEADINGS_DOCUMENT, items: [], nextCursor: null }));
    await expect(listWikiLinkTargetHeadings('notes/a')).resolves.toEqual([]);
    expect(requests.map(({ query }) => query.get('path'))).toEqual(['notes/a.mdx', null]);
  });

  test('the wiki link text of a page whose path ends in .md.md reads that page', async () => {
    listPages(['beta.md.md']);
    serve(() => Response.json({ document: HEADINGS_DOCUMENT, items: [], nextCursor: null }));
    await expect(listWikiLinkTargetHeadings('beta.md')).resolves.toEqual([]);
    expect(requests.map(({ query }) => query.get('path'))).toEqual(['beta.md.md', null]);
  });

  test('wiki link text spelled as a page path reads that page, not the page it is the stem of', async () => {
    listPages(['notes/beta.md', 'notes/beta.md.md']);
    serve(() => Response.json({ document: HEADINGS_DOCUMENT, items: [], nextCursor: null }));
    await expect(listWikiLinkTargetHeadings('notes/beta.md')).resolves.toEqual([]);
    expect(requests.map(({ query }) => query.get('path'))).toEqual(['notes/beta.md', null]);
  });

  test('a wiki link target reads the path it was matched to, even when a refresh moves the page', async () => {
    listPages(['guide.mdx']);
    serve(() => Response.json({ document: HEADINGS_DOCUMENT, items: [], nextCursor: null }));
    const read = listWikiLinkTargetHeadings('guide');
    listPages(['guide.md']);
    await expect(read).resolves.toEqual([]);
    expect(requests.map(({ query }) => query.get('path'))).toEqual(['guide.mdx', null]);
  });

  test('lists every page of the headings', async () => {
    const pages = new Map<string | null, { items: unknown[]; nextCursor: string | null }>([
      [null, { items: [{ level: 1, text: 'One', slug: 'one' }], nextCursor: 'second' }],
      ['second', { items: [{ level: 2, text: 'Two', slug: 'two' }], nextCursor: 'third' }],
      ['third', { items: [{ level: 2, text: 'Three', slug: 'three' }], nextCursor: null }],
    ]);
    serve((_route, query) =>
      Response.json({ document: HEADINGS_DOCUMENT, ...pages.get(query.get('cursor')) }),
    );
    expect((await listDocumentHeadings('notes/a.md')).map(({ text }) => text)).toEqual([
      'One',
      'Two',
      'Three',
    ]);
    expect(
      requestsAfterLookup().map(({ query }) => [query.get('cursor'), query.get('limit')]),
    ).toEqual([
      [null, '100'],
      ['second', '100'],
      ['third', '100'],
    ]);
  });

  test('reads the headings again from the first page when the document changed between pages', async () => {
    let changed = false;
    serve((_route, query) => {
      const cursor = query.get('cursor');
      if (cursor === null)
        return Response.json(
          changed
            ? {
                document: HEADINGS_DOCUMENT,
                items: [{ level: 1, text: 'New', slug: 'new' }],
                nextCursor: null,
              }
            : {
                document: HEADINGS_DOCUMENT,
                items: [{ level: 1, text: 'Old', slug: 'old' }],
                nextCursor: 'next',
              },
        );
      changed = true;
      return publicApiError(
        412,
        'PRECONDITION_FAILED',
        'The document changed after this cursor was issued.',
      );
    });
    expect((await listDocumentHeadings('notes/a.md')).map(({ text }) => text)).toEqual(['New']);
    expect(requestsAfterLookup().map(({ query }) => query.get('cursor'))).toEqual([
      null,
      'next',
      null,
    ]);
  });

  test.each([
    [
      'a version list without items',
      () => listDocumentVersions('notes/a.md', { limit: 100 }),
      { nextCursor: null },
      'history',
      'brains.documents.versions.list',
      'items',
    ],
    [
      'a version list with a nextCursor this build cannot read',
      () => listDocumentVersions('notes/a.md', { limit: 100 }),
      { items: [ENTRY], nextCursor: 42 },
      'history',
      'brains.documents.versions.list',
      'nextCursor',
    ],
    [
      'a version list with an entry that names no writer',
      () => listDocumentVersions('notes/a.md', { limit: 100 }),
      { items: [{ ...ENTRY, contributors: [] }], nextCursor: null },
      'history',
      'brains.documents.versions.list',
      'contributors',
    ],
    [
      'a version without content',
      () => getDocumentVersion('notes/a.md', 'v-1'),
      { ...ENTRY },
      'history',
      'brains.documents.versions.get',
      'content',
    ],
    [
      'a heading list without items',
      () => listDocumentHeadings('notes/a.md'),
      { document: HEADINGS_DOCUMENT },
      'headings',
      'brains.documents.headings.list',
      'items',
    ],
    [
      'a heading list without nextCursor',
      () => listDocumentHeadings('notes/a.md'),
      { document: HEADINGS_DOCUMENT, items: [] },
      'headings',
      'brains.documents.headings.list',
      'nextCursor',
    ],
  ])(
    '%s fails the read and names the field it could not read',
    async (_name, read, answer, area, procedure, field) => {
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
      serve(() => Response.json(answer));
      await expect(read()).rejects.toThrow(
        "This version of OpenKnowledge cannot read the server's answer. Reload the page to get the latest version.",
      );
      expect(warn).toHaveBeenCalledExactlyOnceWith(
        `[${area}] public API response this build cannot read`,
        { procedure, status: null, fields: [field] },
      );
      warn.mockRestore();
    },
  );

  test.each([
    ['an empty answer', () => new Response(null, { status: 204 })],
    ['a null answer', () => Response.json(null)],
  ])('%s fails every read and names the field the read needed', async (_name, answer) => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    serve(answer, () => null);
    const reads = [
      [
        () => listDocumentVersions('notes/a.md', { limit: 100 }),
        'history',
        'brains.documents.lookup',
        'id',
      ],
      [() => getDocumentVersion('notes/a.md', 'v-1'), 'history', 'brains.documents.lookup', 'id'],
      [() => listDocumentHeadings('notes/a.md'), 'headings', 'brains.documents.lookup', 'id'],
    ] as const;
    for (const [read, area, procedure, field] of reads) {
      warn.mockClear();
      await expect(read()).rejects.toThrow(
        "This version of OpenKnowledge cannot read the server's answer. Reload the page to get the latest version.",
      );
      expect(warn).toHaveBeenCalledExactlyOnceWith(
        `[${area}] public API response this build cannot read`,
        { procedure, status: null, fields: [field] },
      );
    }
    expect(requests).toHaveLength(reads.length);
    warn.mockRestore();
  });

  test.each([
    ['an empty answer', () => new Response(null, { status: 204 })],
    ['a null answer', () => Response.json(null)],
  ])('%s to a read after the lookup names the field that read needed', async (_name, answer) => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    serve(answer);
    const reads = [
      [
        () => listDocumentVersions('notes/a.md', { limit: 100 }),
        'history',
        'versions.list',
        'items',
      ],
      [() => getDocumentVersion('notes/a.md', 'v-1'), 'history', 'versions.get', 'content'],
      [() => listDocumentHeadings('notes/a.md'), 'headings', 'headings.list', 'items'],
    ] as const;
    for (const [read, area, procedure, field] of reads) {
      warn.mockClear();
      await expect(read()).rejects.toThrow(
        "This version of OpenKnowledge cannot read the server's answer. Reload the page to get the latest version.",
      );
      expect(warn).toHaveBeenCalledExactlyOnceWith(
        `[${area}] public API response this build cannot read`,
        { procedure: `brains.documents.${procedure}`, status: null, fields: [field] },
      );
    }
    warn.mockRestore();
  });

  test('surfaces the server refusal message', async () => {
    serve(() => publicApiError(404, 'NOT_FOUND', 'Version not found', { resource: 'version' }));
    await expect(getDocumentVersion('notes/a.md', 'v-9')).rejects.toMatchObject({
      code: 'NOT_FOUND',
      message: 'Version not found',
    });
  });

  test('keeps a network failure recognizable as one', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => {
        throw new TypeError('Failed to fetch');
      }),
    );
    await expect(listDocumentHeadings('notes/a.md')).rejects.toMatchObject({
      name: 'TypeError',
      message: 'Failed to fetch',
    });
  });

  test.each([
    [
      'a refusal from the API',
      () =>
        publicApiError(503, 'SERVICE_UNAVAILABLE', 'History is unavailable', {
          detail: 'History store is starting',
        }),
      {
        errorName: 'ORPCError',
        errorMessage: 'History is unavailable',
        errorSource: 'api',
        errorKind: 'unavailable',
        errorCode: 'SERVICE_UNAVAILABLE',
        errorStatus: 503,
        errorDetail: 'History store is starting',
      },
    ],
    [
      'a network failure',
      () => {
        throw new TypeError('Failed to fetch');
      },
      {
        errorName: 'TypeError',
        errorMessage: 'Failed to fetch',
        errorSource: 'transport',
        errorKind: 'network',
      },
    ],
  ])(
    'logs %s on the timeline as one structured line and still fails the read',
    async (_name, answer, facts) => {
      const error = vi.spyOn(console, 'error').mockImplementation(() => {});
      serve(answer);
      const client = new QueryClient();
      await expect(
        client.query(documentVersionsOptions(SCOPE, 'notes/a.md')),
      ).rejects.toMatchObject({
        message: facts.errorMessage,
      });
      expect(error).toHaveBeenCalledOnce();
      const logged = error.mock.calls[0] ?? [];
      expect(logged).toHaveLength(1);
      expect(JSON.parse(String(logged[0]))).toEqual({
        event: 'ok-timeline-history-request-failed',
        docName: 'notes/a.md',
        historyRead: 'newest',
        ...facts,
      });
    },
  );

  test('logs nothing on the timeline when the history read is cancelled', async () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    const { promise: sent, resolve: markSent } = Promise.withResolvers<void>();
    vi.stubGlobal(
      'fetch',
      vi.fn(
        (_input: RequestInfo | URL, init?: RequestInit) =>
          new Promise<Response>((_resolve, reject) => {
            init?.signal?.addEventListener('abort', () => reject(init.signal?.reason));
            markSent();
          }),
      ),
    );
    const options = documentVersionsOptions(SCOPE, 'notes/a.md');
    const controller = new AbortController();
    const read = options.queryFn({
      client: new QueryClient(),
      queryKey: options.queryKey,
      signal: controller.signal,
      meta: undefined,
    });
    await sent;
    controller.abort();
    await expect(read).rejects.toThrow();
    expect(error).not.toHaveBeenCalled();
  });

  test('drops an older read whose project scope ended instead of logging its failure', async () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    serve(() => publicApiError(503, 'SERVICE_UNAVAILABLE', 'Unavailable'));
    const scope = { ...takeBrainRequestScope(), signal: AbortSignal.abort() };
    await expect(
      listOlderDocumentVersions('notes/a.md', 'before-v-1', scope),
    ).rejects.toBeDefined();
    expect(requests).toHaveLength(0);
    expect(error).not.toHaveBeenCalled();
    error.mockRestore();
  });

  test('refuses before sending when no brain is known', async () => {
    setBrowserBrainId(null);
    vi.stubGlobal('window', undefined);
    serve(() => Response.json({}));
    await expect(listDocumentVersions('notes/a.md', { limit: 1 })).rejects.toBeInstanceOf(
      BrainApiUnavailableError,
    );
    expect(requests).toHaveLength(0);
  });
});
