import { storedDocumentPath } from '@inkeep/openknowledge-core/document-path';
import {
  createLocalApiClient,
  type LocalApiClientOptions,
} from '@inkeep/openknowledge-core/local-api';
import { DOCUMENT_REFRESH_MAX_DOCS } from '@inkeep/openknowledge-core/schemas/api';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { documentIndexOf } from './document-index';
import {
  __resetPageListCacheForTests,
  beginPageListRefresh,
  endPageListRefresh,
  onPageListRefreshRequested,
  publishPageListRefreshOutcome,
  schedulePageListRefresh,
  setPageListCache,
} from './page-list-cache';
import { refreshDocumentsFromDisk, refreshOpenDocuments } from './refresh-documents-from-disk';

const LOCAL_ORIGIN = 'http://127.0.0.1:4100';

type StubFetch = (url: URL | string, init: RequestInit) => Promise<Response>;

let serverFetch: ReturnType<typeof vi.fn<StubFetch>> | undefined;

const connectLocalApi = vi.hoisted(() => vi.fn());
vi.mock('@/lib/local-api-client', () => ({ connectLocalApi }));

beforeEach(() => {
  serverFetch = undefined;
  connectLocalApi.mockReset();
  connectLocalApi.mockImplementation(
    async (options: Pick<LocalApiClientOptions, 'validation' | 'timeoutMs'>) =>
      serverFetch === undefined
        ? undefined
        : createLocalApiClient({ ...options, origin: LOCAL_ORIGIN, fetch: serverFetch }),
  );
});

afterEach(() => {
  __resetPageListCacheForTests();
  vi.restoreAllMocks();
});

function serve(): ReturnType<typeof vi.fn<StubFetch>> {
  const fetchMock = vi.fn<StubFetch>();
  serverFetch = fetchMock;
  return fetchMock;
}

function counts(): Response {
  return Response.json({ found: 0 });
}

async function requested(
  fetchMock: ReturnType<typeof vi.fn<StubFetch>>,
): Promise<{ route: string; paths: string[] }[]> {
  return Promise.all(
    fetchMock.mock.calls.map(async ([url, init]) => {
      const request = url instanceof Request ? url : new Request(url, init);
      const body: { paths?: unknown } = await request.clone().json();
      return {
        route: new URL(request.url).pathname,
        paths: Array.isArray(body.paths) ? body.paths.map(String) : [],
      };
    }),
  );
}

describe('refreshDocumentsFromDisk', () => {
  it('rechecks restored tabs once the listing supplies their paths, excluding closed tabs', async () => {
    const fetchMock = serve().mockImplementation(async () => counts());
    const request = vi.fn();
    const stop = onPageListRefreshRequested(request);
    const open = new Set(['plan', 'closed']);
    const cancel = refreshOpenDocuments(() => [...open]);
    try {
      expect(request).toHaveBeenCalledOnce();
      expect(fetchMock).not.toHaveBeenCalled();
      open.delete('closed');
      const listing = {
        folderPaths: new Set<string>(),
        pages: new Set(['plan', 'closed']),
        pagesBySlug: new Map(),
        documentIndex: documentIndexOf(
          new Map([
            ['plan', storedDocumentPath('plan.mdx')],
            ['closed', storedDocumentPath('closed.md')],
          ]),
          true,
        ),
      };
      setPageListCache(listing);
      setPageListCache(listing);
      await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledOnce());
      expect(await requested(fetchMock)).toEqual([
        { route: '/v1/local/documents/refresh', paths: ['plan.mdx'] },
      ]);
    } finally {
      cancel?.();
      stop();
    }
  });

  it('keeps a focus refresh pending across a failed attempt and a repeated old listing', async () => {
    const fetchMock = serve().mockImplementation(async () => counts());
    const cached = {
      folderPaths: new Set<string>(),
      pages: new Set<string>(),
      pagesBySlug: new Map(),
      documentIndex: documentIndexOf(new Map(), true),
    };
    setPageListCache(cached);
    const first = beginPageListRefresh();
    const cancel = refreshOpenDocuments(() => ['plan']);
    try {
      publishPageListRefreshOutcome({ attemptId: first, outcome: 'failed' });
      endPageListRefresh(first);
      const next = beginPageListRefresh();
      setPageListCache(cached);
      expect(fetchMock).not.toHaveBeenCalled();
      setPageListCache(
        {
          ...cached,
          pages: new Set(['plan']),
          documentIndex: documentIndexOf(new Map([['plan', storedDocumentPath('plan.mdx')]]), true),
        },
        [next],
      );
      endPageListRefresh(next);
      await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledOnce());
      expect(await requested(fetchMock)).toEqual([
        { route: '/v1/local/documents/refresh', paths: ['plan.mdx'] },
      ]);
    } finally {
      cancel?.();
    }
  });

  it('refreshes each open tab as its path arrives even if the next listing fails', async () => {
    const fetchMock = serve().mockImplementation(async () => counts());
    const first = beginPageListRefresh();
    schedulePageListRefresh();
    const cancel = refreshOpenDocuments(() => ['plan', 'notes']);
    try {
      const paths = new Map([['plan', storedDocumentPath('plan.mdx')]]);
      const listing = () => ({
        folderPaths: new Set<string>(),
        pages: new Set(paths.keys()),
        pagesBySlug: new Map(),
        documentIndex: documentIndexOf(new Map(paths), true),
      });
      setPageListCache(listing(), [first]);
      endPageListRefresh(first);
      const next = beginPageListRefresh();
      publishPageListRefreshOutcome({ attemptId: next, outcome: 'failed' });
      endPageListRefresh(next);
      await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledOnce());
      expect(await requested(fetchMock)).toEqual([
        { route: '/v1/local/documents/refresh', paths: ['plan.mdx'] },
      ]);

      const retry = beginPageListRefresh();
      paths.set('notes', storedDocumentPath('notes.md'));
      setPageListCache(listing(), [retry]);
      endPageListRefresh(retry);
      await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(2));
      expect((await requested(fetchMock)).map((request) => request.paths)).toEqual([
        ['plan.mdx'],
        ['notes.md'],
      ]);
    } finally {
      cancel?.();
    }
  });

  it('asks the local server to re-read every open document, in batches the procedure accepts', async () => {
    const fetchMock = serve().mockImplementation(async () => counts());
    const paths = [
      'notes/plan.mdx',
      'config.yaml',
      ...Array.from({ length: DOCUMENT_REFRESH_MAX_DOCS + 4 }, (_, i) => `doc-${i}.md`),
    ];

    await refreshDocumentsFromDisk(paths);

    const batches = await requested(fetchMock);
    expect(batches.map((batch) => batch.paths.length)).toEqual([DOCUMENT_REFRESH_MAX_DOCS, 6]);
    expect(batches.flatMap((batch) => batch.paths)).toEqual(paths);
    expect(new Set(batches.map((batch) => batch.route))).toEqual(
      new Set(['/v1/local/documents/refresh']),
    );
  });

  it('sends nothing when no document is open', async () => {
    const fetchMock = serve();
    await refreshDocumentsFromDisk([]);
    expect(fetchMock).not.toHaveBeenCalled();
    expect(connectLocalApi).not.toHaveBeenCalled();
  });

  it('sends nothing and reports no failure when there is no local server', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    await refreshDocumentsFromDisk(['doc-0.md']);
    expect(connectLocalApi).toHaveBeenCalledTimes(1);
    expect(warn).not.toHaveBeenCalled();
  });

  it('keeps going after a failed request', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const fetchMock = serve()
      .mockRejectedValueOnce(new TypeError('offline'))
      .mockImplementation(async () => counts());
    const paths = Array.from({ length: DOCUMENT_REFRESH_MAX_DOCS + 1 }, (_, i) => `doc-${i}.md`);

    await refreshDocumentsFromDisk(paths);

    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(warn.mock.calls.map(([line]) => JSON.parse(String(line)))).toEqual([
      {
        event: 'ok-document-refresh-request-failed',
        docCount: DOCUMENT_REFRESH_MAX_DOCS,
        message: 'offline',
      },
    ]);
  });

  it('logs a refused re-read with its status and still sends the next batch', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const fetchMock = serve()
      .mockResolvedValueOnce(
        Response.json(
          { defined: false, code: 'INTERNAL_SERVER_ERROR', message: 'Internal server error' },
          { status: 500 },
        ),
      )
      .mockImplementation(async () => counts());
    const paths = Array.from({ length: DOCUMENT_REFRESH_MAX_DOCS + 1 }, (_, i) => `doc-${i}.md`);

    await refreshDocumentsFromDisk(paths);

    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(warn.mock.calls.map(([line]) => JSON.parse(String(line)))).toEqual([
      {
        event: 'ok-document-refresh-request-failed',
        docCount: DOCUMENT_REFRESH_MAX_DOCS,
        status: 500,
      },
    ]);
  });
});
