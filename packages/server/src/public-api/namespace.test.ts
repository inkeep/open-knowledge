import { randomUUID } from 'node:crypto';
import { generateResourceId } from '@inkeep/openknowledge-core';
import { beforeEach, describe, expect, test, vi } from 'vitest';
import { setRuntimeLoggerFactory } from '../runtime-logger.ts';
import { fileTreeOf } from '../storage/file-tree.test-helper.ts';
import {
  DirectoryNotFoundError,
  type NamespaceRepository,
  type StoredFileListing,
  type StoredFileRow,
} from '../storage/providers.ts';
import type { BrainPublicAuthorizer } from './comments.ts';
import { createBrainFileActionsPublicApi } from './file-actions.ts';
import { createKeyedChanges } from './keyed-changes.ts';
import { type BrainNamespacePublicApiOptions, createBrainNamespacePublicApi } from './namespace.ts';

function namespaceApi({
  authorize,
  ...options
}: BrainNamespacePublicApiOptions & { authorize: BrainPublicAuthorizer }) {
  const handle = createBrainNamespacePublicApi(options);
  return (request: Request) => handle(request, authorize);
}

const SENTINEL = 'SENTINEL-namespace /var/lib/ok/project.sqlite password=hunter2';

const resolved = async () => ({
  outcome: 'resolved' as const,
  context: { workspaceId: 'local', actor: { kind: 'principal' as const, id: 'person' } },
});

const logged: { level: string; data: unknown }[] = [];

beforeEach(() => {
  logged.length = 0;
  const record = (name: string, level: string) => (data: unknown) => {
    if (name === 'public-api') logged.push({ level, data });
  };
  setRuntimeLoggerFactory((name) => ({
    error: record(name, 'error'),
    warn: record(name, 'warn'),
    info: record(name, 'info'),
    debug: record(name, 'debug'),
  }));
});

const GUIDES = generateResourceId('folder');

function folderRow(path: string, hasChildren: boolean): StoredFileRow {
  return {
    kind: 'folder',
    id: path === 'guides' ? GUIDES : generateResourceId('folder'),
    parentFolderId: null,
    path,
    createdAt: 1_790_000_000_000,
    updatedAt: 1_800_000_000_000,
    hasChildren,
  };
}

const ROOT_ROWS = [
  folderRow('guides', true),
  folderRow('archive', false),
  folderRow('notes', true),
];

type ListFiles = NamespaceRepository['listFiles'];

function repository(
  listFiles: ListFiles = async () => ({
    rows: ROOT_ROWS,
    folderId: null,
    folderPath: '',
    folderRevision: 4,
  }),
): NamespaceRepository {
  return {
    listFiles,
    listFileTree: async (input) => fileTreeOf(await listFiles(input)),
    resolveDirectory: async () => ({ folderId: null }),
    readRevisions: async (folderIds) => ({ revisions: folderIds.map(() => null) }),
    fileById: async () => undefined,
    fileAtPath: async () => undefined,
  };
}

function filesOption(namespace: NamespaceRepository): BrainNamespacePublicApiOptions['files'] {
  return { namespace, items: { pageExists: () => false } };
}

function request(query = '', brainId = 'local', init?: RequestInit): Request {
  return new Request(`https://project.example/v1/brains/${brainId}/files${query}`, {
    ...init,
    headers: { 'openknowledge-connection-type': 'cli' },
  });
}

describe('brain files public API', () => {
  test('If-Match uses the whole list of strong validators before If-None-Match', async () => {
    const api = namespaceApi({
      projectId: 'local',
      files: {
        ...filesOption(repository()),
        revision: () => ({ value: 'v1', uploadTimes: new Map() }),
      },
      authorize: resolved,
    });
    const etag = (await api(request())).headers.get('etag');
    if (!etag) throw new Error('The versioned listing needs an ETag');
    const get = (value: string, cached = false) => {
      const req = request();
      req.headers.set('If-Match', value);
      if (cached) req.headers.set('If-None-Match', etag);
      return api(req);
    };
    expect((await get(`"old", ${etag}`)).status).toBe(200);
    expect((await get('*', true)).status).toBe(304);
    const stale = await get(`W/${etag}`, true);
    expect(stale.status).toBe(412);
    expect(await stale.json()).toMatchObject({ code: 'PRECONDITION_FAILED' });
  });

  test('serves a folder page through the real oRPC HTTP handler, kept out of every cache and with no ETag on a local server', async () => {
    const api = namespaceApi({
      projectId: 'local',
      files: filesOption(repository()),
      authorize: resolved,
    });
    const response = await api(request('?limit=2'));
    expect(response.status).toBe(200);
    expect(response.headers.get('cache-control')).toBe('no-store');
    expect(response.headers.get('etag')).toBeNull();
    const page = await response.json();
    expect(page).toEqual({
      items: [
        {
          kind: 'folder',
          id: expect.any(String),
          brainId: expect.any(String),
          path: 'archive',
          createdAt: '2026-09-21T14:13:20.000Z',
          updatedAt: '2027-01-15T08:00:00.000Z',
          hasChildren: false,
        },
        {
          kind: 'folder',
          id: GUIDES,
          brainId: 'local',
          path: 'guides',
          createdAt: '2026-09-21T14:13:20.000Z',
          updatedAt: '2027-01-15T08:00:00.000Z',
          hasChildren: true,
        },
      ],
      nextCursor: expect.any(String),
      folderRevision: '4',
    });
    const next = await api(request(`?limit=2&cursor=${encodeURIComponent(page.nextCursor)}`));
    expect(await next.json()).toMatchObject({
      items: [{ path: 'notes' }],
      nextCursor: null,
      folderRevision: '4',
    });
  });

  test('answers to its brain ID, and to local only when the server accepts it', async () => {
    const brainId = '0f1e2d3c-4b5a-4968-8776-655443322110';
    const local = namespaceApi({
      projectId: brainId,
      acceptLocalAlias: true,
      files: filesOption(repository()),
      authorize: resolved,
    });
    expect((await local(request('', brainId))).status).toBe(200);
    expect((await local(request('', 'local'))).status).toBe(200);
    const other = await local(request('', '11111111-2222-4333-8444-555555555555'));
    expect(other.status).toBe(404);
    expect(await other.json()).toMatchObject({
      code: 'NOT_FOUND',
      message: 'Project not found',
      data: { resource: 'brain' },
    });
    const cloud = namespaceApi({
      projectId: brainId,
      files: filesOption(repository()),
      authorize: resolved,
    });
    expect((await cloud(request('', 'local'))).status).toBe(404);
  });

  test('refuses both folder selectors before reading, and answers a missing folder as a missing folder', async () => {
    const listFiles = vi.fn<ListFiles>(async () => {
      throw new DirectoryNotFoundError();
    });
    const api = namespaceApi({
      projectId: 'local',
      files: filesOption(repository(listFiles)),
      authorize: resolved,
    });
    const both = await api(request(`?folderId=${GUIDES}&folderPath=guides`));
    expect(both.status).toBe(400);
    expect(listFiles).not.toHaveBeenCalled();
    const missing = await api(request('?folderPath=gone'));
    expect(missing.status).toBe(404);
    expect(await missing.json()).toMatchObject({
      code: 'NOT_FOUND',
      data: { resource: 'folder' },
    });
    expect(listFiles).toHaveBeenCalledWith({ folder: { path: 'gone' }, recursive: false });
    expect((await api(request('?folderPath=..%2Fescape'))).status).toBe(400);
  });

  test('a cursor continues only the folder listing it was issued for while the folder is unchanged', async () => {
    let listing: StoredFileListing = {
      rows: ROOT_ROWS,
      folderId: null,
      folderPath: '',
      folderRevision: 4,
    };
    const api = namespaceApi({
      projectId: 'local',
      files: filesOption(repository(async () => listing)),
      authorize: resolved,
    });
    const first = await (await api(request('?limit=1'))).json();
    const cursor = encodeURIComponent(first.nextCursor);

    const otherFilters = await api(request(`?limit=1&sortOrder=desc&cursor=${cursor}`));
    expect(otherFilters.status).toBe(400);
    const mismatch = await otherFilters.json();
    expect(mismatch).toMatchObject({ code: 'CURSOR_MISMATCH' });
    expect(mismatch.data).toBeUndefined();

    for (const forged of [
      'not-a-cursor',
      'f1.e30',
      `f1.${Buffer.from('[1,2,3,4]').toString('base64url')}`,
    ]) {
      const refused = await api(request(`?limit=1&cursor=${encodeURIComponent(forged)}`));
      expect(refused.status, forged).toBe(400);
      expect(await refused.json(), forged).not.toHaveProperty('data.reason');
    }

    listing = { ...listing, rows: [...ROOT_ROWS, folderRow('drafts', false)], folderRevision: 5 };
    const changed = await api(request(`?limit=1&cursor=${cursor}`));
    expect(changed.status).toBe(412);
    expect(changed.headers.get('cache-control')).toBe('no-store');
    expect(await changed.json()).toMatchObject({ code: 'LISTING_CHANGED' });
  });

  test('answers each requested folder revision as an opaque string, and null for a folder that is gone', async () => {
    const gone = generateResourceId('folder');
    const readRevisions = vi.fn<NamespaceRepository['readRevisions']>(async () => ({
      revisions: [7, null],
    }));
    const api = namespaceApi({
      projectId: 'local',
      files: filesOption({ ...repository(), readRevisions }),
      authorize: resolved,
    });
    const response = await api(
      new Request('https://project.example/v1/brains/local/folders/revisions', {
        method: 'QUERY',
        headers: { 'openknowledge-connection-type': 'cli', 'content-type': 'application/json' },
        body: JSON.stringify({ folderIds: [GUIDES, gone] }),
      }),
    );
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({
      items: [
        { folderId: GUIDES, revision: '7' },
        { folderId: gone, revision: null },
      ],
    });
    expect(readRevisions).toHaveBeenCalledWith([GUIDES, gone]);
  });

  test('authorizes each request exactly once', async () => {
    const authorize = vi.fn(resolved);
    const api = createBrainNamespacePublicApi({
      projectId: 'local',
      files: filesOption(repository()),
    });
    expect((await api(request(), authorize)).status).toBe(200);
    expect(authorize).toHaveBeenCalledTimes(1);
  });

  test('masks a repository fault and logs only bounded fields', async () => {
    const api = namespaceApi({
      projectId: 'local',
      files: filesOption(
        repository(async () => {
          throw new Error(SENTINEL);
        }),
      ),
      authorize: resolved,
    });
    const response = await api(request());
    const body = await response.text();
    expect(response.status).toBe(500);
    const answered = JSON.parse(body);
    expect(answered).toEqual({
      code: 'INTERNAL_SERVER_ERROR',
      message: 'Internal Server Error',
      data: {
        type: 'urn:openknowledge:error:internal',
      },
    });
    expect(response.headers.get('cache-control')).toBe('no-store');
    expect(body).not.toContain('SENTINEL');
    for (const [, value] of response.headers) expect(value).not.toContain('SENTINEL');
    expect(logged).toEqual([
      {
        level: 'error',
        data: {
          procedure: 'brains.files.list',
          code: 'INTERNAL_SERVER_ERROR',
          status: 500,
          requestId: response.headers.get('x-request-id'),
          cause: { name: 'Error', stack: expect.any(String) },
        },
      },
    ]);
  });

  test('answers a listing the client left without waiting for the repository', async () => {
    const entered = Promise.withResolvers<void>();
    const api = namespaceApi({
      projectId: 'local',
      files: filesOption(
        repository(() => {
          entered.resolve();
          return new Promise(() => {});
        }),
      ),
      authorize: resolved,
    });
    const client = new AbortController();
    const pending = api(request('', 'local', { signal: client.signal }));
    await entered.promise;
    client.abort();
    const response = await pending;
    expect(response.status).toBe(499);
    expect(await response.json()).toEqual({
      code: 'CLIENT_CLOSED_REQUEST',
      message: 'Client Closed Request',
      data: { type: 'urn:openknowledge:error:api-canceled' },
    });
    expect(logged).toEqual([
      {
        level: 'info',
        data: {
          procedure: 'brains.files.list',
          code: 'CLIENT_CLOSED_REQUEST',
          status: 499,
          requestId: expect.any(String),
          cause: { name: 'AbortError' },
        },
      },
    ]);
  });

  test('does not read the folder when the client leaves during authorization', async () => {
    const authorizing = Promise.withResolvers<void>();
    const granted = Promise.withResolvers<Awaited<ReturnType<typeof resolved>>>();
    const listFiles = vi.fn<ListFiles>();
    const api = namespaceApi({
      projectId: 'local',
      files: filesOption(repository(listFiles)),
      authorize: () => {
        authorizing.resolve();
        return granted.promise;
      },
    });
    const client = new AbortController();
    const pending = api(request('', 'local', { signal: client.signal }));
    await authorizing.promise;
    client.abort();
    granted.resolve(await resolved());
    expect((await pending).status).toBe(499);
    expect(listFiles).not.toHaveBeenCalled();
  });

  test('rejects anonymous and forbidden requests', async () => {
    const listFiles = vi.fn<ListFiles>();
    const anonymous = namespaceApi({
      projectId: 'local',
      files: filesOption(repository(listFiles)),
      authorize: async () => ({ outcome: 'anonymous', reason: 'no-credential' }),
    });
    expect((await anonymous(request())).status).toBe(401);

    const forbidden = namespaceApi({
      projectId: 'local',
      files: filesOption(repository(listFiles)),
      authorize: async () => ({ outcome: 'forbidden' }),
    });
    expect((await forbidden(request())).status).toBe(403);
    expect(listFiles).not.toHaveBeenCalled();
  });
});

describe('keyed namespace changes', () => {
  test('a repeat the server has no answer for gets the lost-write 504 WRITE_OUTCOME_UNKNOWN with its message', async () => {
    const documentId = randomUUID();
    const api = createBrainFileActionsPublicApi({
      projectId: 'local',
      keyedChanges: createKeyedChanges({ answerBudgetPerCaller: 1 }),
    });
    const duplicate = () =>
      api(
        new Request(`https://project.example/v1/brains/local/documents/${documentId}/duplicate`, {
          method: 'POST',
          headers: { 'openknowledge-connection-type': 'cli', 'content-type': 'application/json' },
          body: JSON.stringify({ idempotencyKey: '6f1c1a52-58f5-4f0f-9a43-2f1a3c0e9b11' }),
        }),
        resolved,
      );

    const first = await duplicate();
    const repeat = await duplicate();

    expect(first.status).toBeGreaterThanOrEqual(500);
    expect(repeat.status).toBe(504);
    const body = await repeat.json();
    expect(body).toMatchObject({
      code: 'WRITE_OUTCOME_UNKNOWN',
      message: expect.stringContaining('read the brain before repeating this change'),
    });
    expect(body).not.toHaveProperty('data.reason');
  });
});
