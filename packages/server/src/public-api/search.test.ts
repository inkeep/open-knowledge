import { createPublicApiClient, SearchRefusedError } from '@inkeep/openknowledge-core/public-api';
import { SearchIndexBuildingError } from '@inkeep/openknowledge-core/public-api/search-refused';
import { ORPCError } from '@orpc/server';
import { beforeEach, describe, expect, test, vi } from 'vitest';
import { BrainOpenRefusal } from '../brain-open-refusal.ts';
import { asCli } from '../connection-type.test-helper.ts';
import { setRuntimeLoggerFactory } from '../runtime-logger.ts';
import type { SearchService } from '../services/search.ts';
import type { BrainPublicAuthorization } from './brain-authorization.ts';
import { createBrainSearchPublicApi } from './search.ts';

const SENTINEL = 'SENTINEL-search Authorization: Bearer okp_live_secret';
const ORIGIN = 'https://project.example';
const READ_DEADLINE_MS = 15_000;

type BuildSearchResponse = SearchService['buildSearchResponse'];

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

function fixture(buildSearchResponse: BuildSearchResponse) {
  const authorize = vi.fn(
    async (): Promise<BrainPublicAuthorization> => ({
      outcome: 'resolved',
      context: { workspaceId: 'local', actor: { kind: 'principal', id: 'local' } },
    }),
  );
  const handler = createBrainSearchPublicApi({
    projectId: 'local',
    search: { buildSearchResponse },
    authorize,
  });
  const api = createPublicApiClient({
    connection: { connectionType: 'cli' },
    origin: ORIGIN,
    validation: 'full',
    fetch: (url, init) => handler(new Request(url, asCli(init))),
  });
  return { handler, api, authorize };
}

function searchRequest(signal?: AbortSignal, query = 'note'): Request {
  return new Request(`${ORIGIN}/v1/brains/local/search`, {
    method: 'QUERY',
    headers: { 'openknowledge-connection-type': 'cli', 'content-type': 'application/json' },
    body: JSON.stringify({ query }),
    ...(signal === undefined ? {} : { signal }),
  });
}

const emptyResults: BuildSearchResponse = async () => ({ items: [] });

describe('brain search public API', () => {
  test('validates the public request and calls the shared service', async () => {
    const buildSearchResponse = vi.fn(emptyResults);
    const { api } = fixture(buildSearchResponse);
    expect(await api.brains.search({ brainId: 'local', query: '  note  ' })).toEqual({
      items: [],
    });
    expect(buildSearchResponse).toHaveBeenCalledWith({
      query: 'note',
      intent: 'full_text',
      ranking: undefined,
      scopes: undefined,
      limit: 20,
      signal: expect.any(AbortSignal),
      remainingMs: expect.any(Function),
    });
    const remainingMs = buildSearchResponse.mock.calls[0]?.[0].remainingMs?.();
    expect(remainingMs).toBeGreaterThan(0);
    expect(remainingMs).toBeLessThanOrEqual(READ_DEADLINE_MS);
    await expect(api.brains.search({ brainId: 'other', query: 'note' })).rejects.toMatchObject({
      code: 'NOT_FOUND',
      defined: true,
    });
  });

  test('refuses an empty query itself, before the search runs', async () => {
    const buildSearchResponse = vi.fn(emptyResults);
    const { handler } = fixture(buildSearchResponse);
    const response = await handler(searchRequest(undefined, ''));
    expect(response.status).toBe(400);
    expect(await response.json()).toMatchObject({
      code: 'BAD_REQUEST',
      message: 'Input validation failed',
    });
    expect(buildSearchResponse).not.toHaveBeenCalled();
  });

  test('authorizes each request exactly once', async () => {
    const { handler, authorize } = fixture(emptyResults);
    const response = await handler(searchRequest());
    expect(response.status).toBe(200);
    expect(response.headers.get('cache-control')).toBe('no-store');
    expect(authorize).toHaveBeenCalledTimes(1);
  });

  test('declares an unavailable search service', async () => {
    const handler = createBrainSearchPublicApi({
      projectId: 'local',
      search: undefined,
      authorize: async () => ({
        outcome: 'resolved',
        context: { workspaceId: 'local', actor: { kind: 'principal', id: 'local' } },
      }),
    });
    const response = await handler(searchRequest());
    expect(response.status).toBe(503);
    expect(response.headers.get('cache-control')).toBe('no-store');
    expect(response.headers.get('retry-after')).toBeNull();
    expect(await response.json()).toEqual({
      defined: true,
      code: 'SERVICE_UNAVAILABLE',
      message: 'Project search unavailable',
      data: { type: 'urn:openknowledge:error:api-unavailable' },
    });
  });

  test('answers a search whose index is still building with a 503 to retry after its delay', async () => {
    const { handler, api } = fixture(async () => {
      throw new SearchIndexBuildingError();
    });
    const response = await handler(searchRequest());
    expect(response.status).toBe(503);
    expect(response.headers.get('retry-after')).toBe('2');
    expect(await response.json()).toEqual({
      defined: true,
      code: 'DERIVED_INDEX_BUILDING',
      message: 'Project search index is building',
      data: { retryAfterSeconds: 2 },
    });
    await expect(api.brains.search({ brainId: 'local', query: 'note' })).rejects.toMatchObject({
      defined: true,
      code: 'DERIVED_INDEX_BUILDING',
      data: { retryAfterSeconds: 2 },
    });
  });

  test.each([
    [
      'work_cap',
      {
        defined: true,
        code: 'SEARCH_TOO_BROAD',
        message:
          'Search query matches too much of the brain to check. Search for whole words, or use fewer word fragments or fewer excluded terms.',
        data: { limit: 'work_cap' },
      },
    ],
    [
      'terms',
      {
        defined: true,
        code: 'SEARCH_TOO_BROAD',
        message:
          'Search query is too long or too complex to check. Use fewer or more specific words.',
        data: { limit: 'terms' },
      },
    ],
    [
      undefined,
      {
        defined: true,
        code: 'SEARCH_TOO_BROAD',
        message:
          'Search query is too costly to check. Search for whole words, or use fewer words, word fragments or excluded terms.',
        data: {},
      },
    ],
  ] as const)('answers a query refused as %s with a declared 400', async (reason, expected) => {
    const { handler, api } = fixture(async () => {
      throw new SearchRefusedError(reason);
    });
    const response = await handler(searchRequest());
    expect(response.status).toBe(400);
    expect(response.headers.get('retry-after')).toBeNull();
    expect(await response.json()).toEqual(expected);
    const refused = await api.brains.search({ brainId: 'local', query: 'note' }).then(
      () => undefined,
      (error: unknown) => error,
    );
    expect(refused).toBeInstanceOf(ORPCError);
    if (!(refused instanceof ORPCError)) return;
    expect({
      defined: refused.defined,
      code: refused.code,
      message: refused.message,
      ...(refused.data === undefined ? {} : { data: refused.data }),
    }).toEqual(expected);
    expect(logged).toEqual([]);
  });

  test('a search refused because the brain did not finish opening logs at info', async () => {
    const { handler } = fixture(async () => {
      throw BrainOpenRefusal.failed().forRead();
    });
    const response = await handler(searchRequest());
    expect(response.status).toBe(503);
    expect(logged.map(({ level }) => level)).toEqual(['info']);
  });

  test('masks a search fault and logs only bounded fields', async () => {
    const { handler } = fixture(async () => {
      throw new TypeError(SENTINEL);
    });
    const response = await handler(searchRequest());
    const body = await response.text();
    expect(response.status).toBe(500);
    const answered = JSON.parse(body);
    expect(answered).toEqual({
      defined: true,
      code: 'INTERNAL_SERVER_ERROR',
      message: 'Internal Server Error',
      data: {
        instance: expect.stringMatching(/^urn:uuid:[0-9a-f-]{36}$/),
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
          procedure: 'brains.search',
          code: 'INTERNAL_SERVER_ERROR',
          status: 500,
          instance: answered.data.instance,
          cause: { name: 'TypeError', stack: expect.any(String) },
        },
      },
    ]);
  });

  test('hands the search the signal that ends when the client goes away', async () => {
    const entered = Promise.withResolvers<void>();
    let completed = false;
    const { handler } = fixture(async ({ signal }) => {
      entered.resolve();
      await new Promise<void>((_, reject) => {
        signal?.addEventListener('abort', () => reject(signal.reason), { once: true });
      });
      completed = true;
      return { items: [] };
    });
    const client = new AbortController();
    const pending = handler(searchRequest(client.signal));
    await entered.promise;
    client.abort();
    const response = await pending;
    expect(completed).toBe(false);
    expect(response.status).toBe(499);
    expect(await response.json()).toEqual({
      defined: false,
      code: 'CLIENT_CLOSED_REQUEST',
      message: 'Client Closed Request',
      data: { type: 'urn:openknowledge:error:api-cancelled' },
    });
    expect(logged).toEqual([
      {
        level: 'info',
        data: {
          procedure: 'brains.search',
          code: 'CLIENT_CLOSED_REQUEST',
          status: 499,
          cause: { name: 'AbortError' },
        },
      },
    ]);
  });

  test('does not start the search when the client leaves during authorization', async () => {
    const authorizing = Promise.withResolvers<void>();
    const granted = Promise.withResolvers<BrainPublicAuthorization>();
    const buildSearchResponse = vi.fn(emptyResults);
    const handler = createBrainSearchPublicApi({
      projectId: 'local',
      search: { buildSearchResponse },
      authorize: () => {
        authorizing.resolve();
        return granted.promise;
      },
    });
    const client = new AbortController();
    const pending = handler(searchRequest(client.signal));
    await authorizing.promise;
    client.abort();
    granted.resolve({
      outcome: 'resolved',
      context: { workspaceId: 'local', actor: { kind: 'principal', id: 'local' } },
    });
    expect((await pending).status).toBe(499);
    expect(buildSearchResponse).not.toHaveBeenCalled();
  });
});
