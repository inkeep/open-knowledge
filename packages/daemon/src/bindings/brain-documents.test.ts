import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { storedDocumentPath } from '@inkeep/openknowledge-core/document-path';
import { createPublicApiClient } from '@inkeep/openknowledge-core/public-api';
import { createBrainNamespacePublicApi } from '@inkeep/openknowledge-server/brain-public-api';
import type {
  FileListingScope,
  StoredFileListing,
  StoredListedFileRow,
} from '@inkeep/openknowledge-server/storage-runtime';
import { fileTreeOf } from '@inkeep/openknowledge-server/testing';
import { describe, expect, test, vi } from 'vitest';
import { cloudBrainHasDocuments, documentsProbeFailure } from './brain-documents.ts';

const ORIGIN = 'https://worker.example.com';
const BRAIN_ID = '11111111-2222-4333-8444-555555555555';
const BRAIN_URL = `${ORIGIN}/projects/${BRAIN_ID}`;
const CREATED_AT = '2026-11-01T00:00:00.000Z';
const times = {
  brainId: 'brn_01jcx3r7m8e9fq2v5w6yz0fixt',
  createdAt: CREATED_AT,
  updatedAt: CREATED_AT,
};

function folderItem(path: string) {
  return { kind: 'folder', id: crypto.randomUUID(), path, ...times, hasChildren: true };
}

function documentItem(path: string) {
  return {
    kind: 'document',
    id: crypto.randomUUID(),
    path,
    title: path,
    documentType: 'markdown',
    size: 1,
    version: '1.1',
    executable: false,
    ...times,
  };
}

function assetItem(path: string) {
  return {
    kind: 'asset',
    id: '5f0f7c2e-8c3a-4b0e-9c1d-2a6f9e7b1c3d',
    path,
    ...times,
    size: 12,
    contentType: 'application/json',
    assetClass: 'json',
    mediaKind: null,
    sha256: null,
    etag: null,
    executable: false,
    status: 'complete',
    assetReason: null,
  };
}

function page(items: unknown[], nextCursor: string | null = null) {
  return { items, nextCursor, folderRevision: null };
}

function respond(body: unknown, status = 200) {
  const requests: Array<{ url: string; init: RequestInit }> = [];
  const fetchImpl = vi.fn(async (url: URL | string, init: RequestInit) => {
    requests.push({ url: String(url), init });
    return new Response(JSON.stringify(body), {
      status,
      headers: { 'content-type': 'application/json' },
    });
  });
  return { requests, fetch: fetchImpl };
}

function probe(server: Pick<ReturnType<typeof respond>, 'fetch'>, brainUrl = BRAIN_URL) {
  return cloudBrainHasDocuments({
    projectUrl: brainUrl,
    headers: { Cookie: 'ok-session=abc' },
    fetch: server.fetch,
  });
}

function serve(response: () => Response) {
  return { fetch: async () => response() };
}

function probeAt(origin: string, headers: Record<string, string> = {}) {
  return cloudBrainHasDocuments({
    projectUrl: `${origin}/projects/${BRAIN_ID}`,
    headers,
    fetch,
  });
}

async function onLoopback(
  onRequest: (request: IncomingMessage, response: ServerResponse) => void,
  run: (origin: string) => Promise<void>,
) {
  const server = createServer(onRequest);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;
  try {
    await run(`http://127.0.0.1:${port}`);
  } finally {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  }
}

async function failureOf(attempt: Promise<unknown>) {
  const err = await attempt.then(
    () => null,
    (rejection: unknown) => rejection,
  );
  expect(err).not.toBeNull();
  return documentsProbeFailure(err);
}

describe('cloudBrainHasDocuments', () => {
  test('asks the brain-scoped files listing under the /brains/ address for one recursive page with the project credential', async () => {
    const server = respond(page([]));
    await probe(server);
    expect(server.requests).toHaveLength(1);
    const [request] = server.requests;
    const url = new URL(request?.url ?? '');
    expect(`${url.origin}${url.pathname}`).toBe(
      `${ORIGIN}/brains/${BRAIN_ID}/v1/brains/${BRAIN_ID}/files`,
    );
    expect(url.searchParams.get('recursive')).toBe('true');
    expect(url.searchParams.get('limit')).toBe('200');
    expect(new Headers(request?.init.headers).get('cookie')).toBe('ok-session=abc');
    expect(request?.init.redirect).toBe('error');
  });

  test('an empty first page with no next cursor is an empty project', async () => {
    await expect(probe(respond(page([])))).resolves.toBe(false);
  });

  test('a brain with one document has documents', async () => {
    const server = respond(page([documentItem('notes/a.md')]));
    await expect(probe(server)).resolves.toBe(true);
  });

  test('a brain whose only entries are stored files is not empty', async () => {
    const server = respond(page([folderItem('data'), assetItem('data/config.json')]));
    await expect(probe(server)).resolves.toBe(true);
  });

  test('an unfamiliar file kind counts as content, alone or alongside a document', async () => {
    const entry = { kind: 'collection', id: crypto.randomUUID(), path: 'notes', ...times };
    await expect(probe(respond(page([entry])))).resolves.toBe(true);
    await expect(probe(respond(page([entry, documentItem('a.md')])))).resolves.toBe(true);
  });

  test('a malformed document still makes the page unreadable', async () => {
    const document = { ...documentItem('a.md'), path: null };
    expect(await failureOf(probe(respond(page([document]))))).toMatchObject({
      kind: 'unreadable',
      issues: [{ path: 'items.0.path' }],
    });
  });

  test('folders alone do not make a brain non-empty', async () => {
    const server = respond(page([folderItem('empty')]));
    await expect(probe(server)).resolves.toBe(false);
  });

  test.each([null, { kind: 'collection', id: 'c1' }])(
    'folders and links alone do not make a brain non-empty with target %j',
    async (resolved) => {
      const server = respond(
        page([
          folderItem('.agents'),
          {
            kind: 'symlink',
            id: crypto.randomUUID(),
            path: '.claude/skills',
            ...times,
            linkTarget: '../.agents/skills',
            resolved,
          },
        ]),
      );
      await expect(probe(server)).resolves.toBe(false);
    },
  );

  test('a page of folders with a next cursor reads on until it finds a file', async () => {
    const urls: URL[] = [];
    const pages = [
      page([folderItem('a')], 'page-2'),
      page([folderItem('a/b')], 'page-3'),
      page([assetItem('a/b/run.sh')]),
    ];
    const server = {
      fetch: async (url: URL | string) => {
        urls.push(new URL(String(url)));
        return Response.json(pages[urls.length - 1]);
      },
    };
    await expect(probe(server)).resolves.toBe(true);
    expect(urls.map((url) => url.searchParams.get('cursor'))).toEqual([null, 'page-2', 'page-3']);
    expect(urls.map((url) => url.searchParams.get('recursive'))).toEqual(['true', 'true', 'true']);
  });

  test('a page of folders with a next cursor that ends in folders is empty', async () => {
    const pages = [page([folderItem('a')], 'page-2'), page([folderItem('a/b')])];
    let answered = 0;
    const server = { fetch: async () => Response.json(pages[answered++]) };
    await expect(probe(server)).resolves.toBe(false);
    expect(answered).toBe(2);
  });

  test('a next cursor means the project has documents even when the page is empty', async () => {
    await expect(probe(respond(page([], 'MQ==')))).resolves.toBe(true);
  });

  test('a page field this build does not read still answers the question', async () => {
    await expect(probe(respond({ ...page([]), total: 0 }))).resolves.toBe(false);
    await expect(probe(respond({ ...page([], 'MQ=='), total: 3 }))).resolves.toBe(true);
  });

  test('the deployed worker answering a project it does not know is recorded as a missing brain', async () => {
    const failure = await failureOf(
      probe(respond({ code: 'NOT_FOUND', message: 'Project not found' }, 404)),
    );
    expect(failure).toEqual({
      kind: 'error-response',
      code: 'NOT_FOUND',
      status: null,
      source: 'api',
      answer: 'not-found',
      resource: 'brain',
    });
  });

  test('a not-found that names nothing is not a missing brain', async () => {
    const failure = await failureOf(
      probe(respond({ code: 'NOT_FOUND', message: 'Not found' }, 404)),
    );
    expect(failure).toEqual({
      kind: 'error-response',
      code: 'NOT_FOUND',
      status: null,
      source: 'api',
      answer: 'not-found',
    });
  });

  test('a page outside the files contract is refused as unreadable, naming what broke', async () => {
    const failure = await failureOf(probe(respond({ ...page([]), items: 'none' })));
    expect(failure).toEqual({
      kind: 'unreadable',
      issues: [{ path: 'items', message: expect.stringContaining('expected array') }],
    });
  });

  test.each([
    [
      'the worker refuses the credential',
      () =>
        Response.json(
          { code: 'UNAUTHORIZED', message: 'A credential is required' },
          { status: 401 },
        ),
      {
        kind: 'refused',
        code: 'UNAUTHORIZED',
        status: null,
        source: 'api',
        answer: 'unauthorized',
      },
    ],
    [
      'the worker forbids the project',
      () =>
        Response.json({ code: 'FORBIDDEN', message: 'No access to this project' }, { status: 403 }),
      {
        kind: 'refused',
        code: 'FORBIDDEN',
        status: null,
        source: 'api',
        answer: 'forbidden',
      },
    ],
    [
      'a proxy answers 401 with its own page',
      () =>
        new Response('<html>Sign in</html>', {
          status: 401,
          headers: { 'content-type': 'text/html' },
        }),
      {
        kind: 'refused',
        code: 'MALFORMED_ORPC_RESPONSE',
        status: 401,
        source: 'gateway',
        answer: 'malformed-response',
      },
    ],
    [
      'a proxy answers 403 with its own page',
      () =>
        new Response('<html>Blocked</html>', {
          status: 403,
          headers: { 'content-type': 'text/html' },
        }),
      {
        kind: 'refused',
        code: 'MALFORMED_ORPC_RESPONSE',
        status: 403,
        source: 'gateway',
        answer: 'malformed-response',
      },
    ],
    [
      'a proxy answers 401 with JSON that does not parse',
      () =>
        new Response('{"error":', {
          status: 401,
          headers: { 'content-type': 'application/json' },
        }),
      {
        kind: 'refused',
        code: 'MALFORMED_ORPC_RESPONSE',
        status: 401,
        source: 'gateway',
        answer: 'malformed-response',
      },
    ],
    [
      'the worker reports its own failure',
      () =>
        Response.json(
          { code: 'INTERNAL_SERVER_ERROR', message: 'Internal server error' },
          { status: 500 },
        ),
      {
        kind: 'error-response',
        code: 'INTERNAL_SERVER_ERROR',
        status: null,
        source: 'api',
        answer: 'internal',
      },
    ],
    [
      'a gateway answers with an error page',
      () =>
        new Response('<html>Bad gateway</html>', {
          status: 502,
          headers: { 'content-type': 'text/html', 'set-cookie': 'sid=secret' },
        }),
      {
        kind: 'error-response',
        code: 'MALFORMED_ORPC_RESPONSE',
        status: 502,
        source: 'gateway',
        answer: 'network',
      },
    ],
    [
      'a gateway answers 502 with JSON that does not parse',
      () =>
        new Response('{"error":', {
          status: 502,
          headers: { 'content-type': 'application/json' },
        }),
      {
        kind: 'error-response',
        code: 'MALFORMED_ORPC_RESPONSE',
        status: 502,
        source: 'gateway',
        answer: 'network',
      },
    ],
  ])('when %s, the record keeps only who answered and with what', async (_name, answer, record) => {
    expect(await failureOf(probe(serve(answer)))).toEqual(record);
  });

  test.each([
    [
      'an HTML sign-in page',
      () =>
        new Response('<html>Sign in to Wi-Fi</html>', { headers: { 'content-type': 'text/html' } }),
    ],
    ['an empty body', () => new Response(null)],
    [
      'JSON that does not parse',
      () => new Response('{"items":', { headers: { 'content-type': 'application/json' } }),
    ],
    ['a JSON null', () => Response.json(null)],
    ['a JSON array', () => Response.json([])],
  ])('%s instead of a document page is not a page, not a worker error', async (_name, page) => {
    expect(await failureOf(probe(serve(page)))).toEqual({ kind: 'not-a-page' });
  });

  test('a connection the far side drops is unreachable with its socket code', async () => {
    await onLoopback(
      (request) => request.socket.destroy(),
      async (origin) => {
        expect(await failureOf(probeAt(origin))).toEqual({
          kind: 'unreachable',
          code: 'UND_ERR_SOCKET',
        });
      },
    );
  });

  test('a redirect is refused and recorded as one', async () => {
    await onLoopback(
      (_request, response) => response.writeHead(302, { location: '/elsewhere' }).end(),
      async (origin) => {
        expect(await failureOf(probeAt(origin))).toEqual({ kind: 'unreachable', code: 'redirect' });
      },
    );
  });

  test('a link that is not a cloud brain fails without a request', async () => {
    const server = respond(page([]));
    const failure = await failureOf(probe(server, `${ORIGIN}/not-a-project`));
    expect(failure).toEqual({ kind: 'not-sent', code: 'invalid-link' });
    expect(server.requests).toHaveLength(0);
  });

  test('a request the contract refuses on this side is not sent and names no answer', async () => {
    const server = respond(page([]));
    const api = createPublicApiClient({
      connection: { connectionType: 'cli' },
      validation: 'except-outputs',
      origin: ORIGIN,
      basePath: `/projects/${BRAIN_ID}`,
      fetch: server.fetch,
    });
    const failure = await failureOf(
      api.brains.files.list({ params: { brainId: BRAIN_ID }, query: { limit: 0 } }),
    );
    expect(failure).toEqual({ kind: 'not-sent', code: 'BAD_REQUEST' });
    expect(server.requests).toHaveLength(0);
  });

  test('a credential that cannot be sent as a header fails before any request', async () => {
    let requests = 0;
    await onLoopback(
      () => {
        requests += 1;
      },
      async (origin) => {
        expect(await failureOf(probeAt(origin, { Cookie: 'ok-session=a\r\nb' }))).toEqual({
          kind: 'not-sent',
          code: 'TypeError',
        });
      },
    );
    expect(requests).toBe(0);
  });

  test('a project that never answers times out on the probe deadline', async () => {
    const realTimeout = AbortSignal.timeout.bind(AbortSignal);
    const shortened = vi.spyOn(AbortSignal, 'timeout').mockImplementation(() => realTimeout(50));
    try {
      await onLoopback(
        () => {},
        async (origin) => {
          expect(await failureOf(probeAt(origin))).toEqual({ kind: 'timeout' });
        },
      );
    } finally {
      shortened.mockRestore();
    }
  });
});

describe('cloudBrainHasDocuments against the brain documents handler', () => {
  const OTHER_BRAIN_ID = '22222222-2222-4222-8222-222222222222';
  const MISROUTED_BRAIN_ID = '33333333-3333-4333-8333-333333333333';
  const MEMBER = 'Bearer project-token';
  const OUTSIDER = 'Bearer outsider-token';

  function requestFor(message: IncomingMessage, origin: string, path: string): Request {
    const headers = new Headers();
    for (const [name, value] of Object.entries(message.headers)) {
      if (typeof value === 'string') headers.set(name, value);
    }
    return new Request(`${origin}${path}`, { method: message.method, headers });
  }

  const stored = {
    parentFolderId: null,
    createdAt: 1_790_000_000_000,
    updatedAt: 1_790_000_000_000,
  };
  const storedFolder: StoredListedFileRow = {
    kind: 'folder',
    id: crypto.randomUUID(),
    path: 'data',
    hasChildren: true,
    ...stored,
  };
  const storedDocument: StoredListedFileRow = {
    kind: 'document',
    id: crypto.randomUUID(),
    path: storedDocumentPath('only.md'),
    executable: false,
    historyBytes: 0,
    ...stored,
  };
  const storedFile: StoredListedFileRow = {
    kind: 'asset',
    id: '5f0f7c2e-8c3a-4b0e-9c1d-2a6f9e7b1c3d',
    path: 'data/config.json',
    state: 'complete',
    size: 12,
    assetClass: 'json',
    contentType: 'application/json',
    sha256: null,
    etag: '"e1"',
    executable: false,
    historyBytes: 0,
    ...stored,
  };

  async function withHandler(rows: StoredListedFileRow[], run: (origin: string) => Promise<void>) {
    const listFiles = async ({ recursive }: FileListingScope): Promise<StoredFileListing> => ({
      rows: recursive ? rows : rows.filter((row) => !row.path.includes('/')),
      folderId: null,
      folderPath: '',
      folderRevision: 1,
    });
    const handle = createBrainNamespacePublicApi({
      projectId: BRAIN_ID,
      files: {
        namespace: {
          listFiles,
          listFileTree: async (input) => fileTreeOf(await listFiles(input)),
          resolveDirectory: async () => undefined,
          readRevisions: async () => ({ revisions: [] }),
          fileById: async () => undefined,
          fileAtPath: async () => undefined,
        },
        items: { pageExists: () => false },
      },
      authorize: async (request) => {
        const authorization = request.headers.get('authorization');
        if (authorization === OUTSIDER) return { outcome: 'forbidden' };
        return authorization === MEMBER
          ? {
              outcome: 'resolved',
              context: { workspaceId: BRAIN_ID, actor: { kind: 'principal', id: 'member' } },
            }
          : { outcome: 'anonymous' };
      },
    });
    let origin = '';
    await onLoopback(
      (message, response) => {
        const url = message.url ?? '/';
        const [, root = '', brainId = ''] = url.split('/');
        const path = url.slice(`/${root}/${brainId}`.length);
        const routed = brainId === MISROUTED_BRAIN_ID ? `/elsewhere${path}` : path;
        void handle(requestFor(message, origin, routed)).then(async (answer) => {
          response.writeHead(answer.status, Object.fromEntries(answer.headers));
          response.end(await answer.text());
        });
      },
      async (served) => {
        origin = served;
        await run(served);
      },
    );
  }

  function probeHandler(origin: string, brainId: string, authorization = MEMBER) {
    return cloudBrainHasDocuments({
      projectUrl: `${origin}/projects/${brainId}`,
      headers: { Authorization: authorization },
      fetch,
    });
  }

  test('an empty brain has no documents and a brain with one document has some', async () => {
    await withHandler([], async (origin) => {
      await expect(probeHandler(origin, BRAIN_ID)).resolves.toBe(false);
    });
    await withHandler([storedDocument], async (origin) => {
      await expect(probeHandler(origin, BRAIN_ID)).resolves.toBe(true);
    });
  });

  test('a brain holding only a stored file under a folder is not empty, and one holding only folders is', async () => {
    await withHandler([storedFolder, storedFile], async (origin) => {
      await expect(probeHandler(origin, BRAIN_ID)).resolves.toBe(true);
    });
    await withHandler([storedFolder], async (origin) => {
      await expect(probeHandler(origin, BRAIN_ID)).resolves.toBe(false);
    });
  });

  test('a brain this server does not hold is recorded as a missing brain', async () => {
    await withHandler([], async (origin) => {
      expect(await failureOf(probeHandler(origin, OTHER_BRAIN_ID))).toEqual({
        kind: 'error-response',
        code: 'NOT_FOUND',
        status: null,
        source: 'api',
        answer: 'not-found',
        resource: 'brain',
      });
    });
  });

  test('a listing route the server does not serve names no missing resource', async () => {
    await withHandler([], async (origin) => {
      expect(await failureOf(probeHandler(origin, MISROUTED_BRAIN_ID))).toEqual({
        kind: 'error-response',
        code: 'NOT_FOUND',
        status: null,
        source: 'api',
        answer: 'not-found',
      });
    });
  });

  test('a rejected credential is refused as unauthorized', async () => {
    await withHandler([], async (origin) => {
      expect(await failureOf(probeHandler(origin, BRAIN_ID, 'Bearer stale'))).toEqual({
        kind: 'refused',
        code: 'UNAUTHORIZED',
        status: null,
        source: 'api',
        answer: 'unauthorized',
      });
    });
  });

  test('a credential without access to the brain is refused as forbidden', async () => {
    await withHandler([], async (origin) => {
      expect(await failureOf(probeHandler(origin, BRAIN_ID, OUTSIDER))).toEqual({
        kind: 'refused',
        code: 'FORBIDDEN',
        status: null,
        source: 'api',
        answer: 'forbidden',
      });
    });
  });
});
