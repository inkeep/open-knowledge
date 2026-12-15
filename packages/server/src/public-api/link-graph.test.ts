import { createPublicApiClient } from '@inkeep/openknowledge-core/public-api';
import { LINK_GRAPH_MAX_NODES } from '@inkeep/openknowledge-core/schemas/api';
import { describe, expect, test, vi } from 'vitest';
import { BrainOpenRefusal } from '../brain-open-refusal.ts';
import { asCli } from '../connection-type.test-helper.ts';
import {
  InvalidLinkQueryError,
  LinkIndexBuildingError,
  LinkIndexUnavailableError,
} from '../link-graph-errors.ts';
import { pagedFromWholeLists } from '../link-graph-reads.test-helper.ts';
import type { LinkGraphReads } from '../link-graph-reads.ts';
import { setRuntimeLoggerFactory } from '../runtime-logger.ts';
import { parseDocId } from '../storage/doc-id.ts';
import { createBrainLinkGraphPublicApi } from './link-graph.ts';

const ORIGIN = 'https://project.example';
const PAGES: Record<string, string> = {
  'guides/setup.md': 'guides/setup',
  'alpha.md': 'alpha',
  'beta.md': 'beta',
};
const NO_BACKLINKS = { items: [], unindexedDocuments: [], unindexedDocumentCount: 0 };
const NO_BACKLINKS_PAGE = { ...NO_BACKLINKS, nextCursor: null };

function reads(overrides: Partial<LinkGraphReads> = {}): LinkGraphReads {
  return pagedFromWholeLists({
    backlinks: vi.fn(async () => NO_BACKLINKS),
    backlinkCounts: vi.fn(async (docNames) => ({
      counts: Object.fromEntries(docNames.map((name) => [name, 1])),
    })),
    forwardLinks: vi.fn(async () => ({ items: [] })),
    graph: vi.fn(async () => ({ nodes: [], links: [], truncated: false })),
    deadLinks: vi.fn(async () => ({ items: [] })),
    orphans: vi.fn(async () => ({ items: [] })),
    hubs: vi.fn(async () => ({ items: [] })),
    tags: vi.fn(async () => ({
      items: [{ name: 'guides', count: 2, isLeaf: true }],
    })),
    taggedDocuments: vi.fn(async () => ({ items: [] })),
    ...overrides,
  });
}

function fixture(links: LinkGraphReads | undefined) {
  const authorize = vi.fn(async () => ({
    outcome: 'resolved' as const,
    context: { workspaceId: 'local', actor: { kind: 'principal' as const, id: 'local' } },
  }));
  const handler = createBrainLinkGraphPublicApi({
    projectId: 'local',
    links,
    registry: {
      resolvePath: (path) => {
        const name = PAGES[path];
        return name === undefined
          ? { ok: false, reason: 'not-found' }
          : { ok: true, id: parseDocId(`/project/${path}`), name };
      },
      pathForId: (id) => Object.keys(PAGES).find((path) => parseDocId(`/project/${path}`) === id),
    },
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

async function publicApiLogs(
  run: () => Promise<void>,
): Promise<Array<{ level: string; message: string }>> {
  const records: Array<{ level: string; message: string }> = [];
  const restore = setRuntimeLoggerFactory((name) => {
    const record = (level: string) => (_data: unknown, message: string) => {
      if (name === 'public-api') records.push({ level, message });
    };
    return {
      error: record('error'),
      warn: record('warn'),
      info: record('info'),
      debug: () => {},
    };
  });
  try {
    await run();
  } finally {
    setRuntimeLoggerFactory(restore);
  }
  return records;
}

describe('brain link and tag public API', () => {
  test('answers each read from the link graph service with its inputs', async () => {
    const links = reads();
    const { api } = fixture(links);
    const projectId = 'local';

    expect(await api.brains.links.backlinks.list({ brainId: projectId, path: 'beta.md' })).toEqual(
      NO_BACKLINKS_PAGE,
    );
    expect(
      await api.brains.links.backlinkCounts.get({
        brainId: projectId,
        paths: ['alpha.md', 'beta.md'],
      }),
    ).toEqual({ counts: { 'alpha.md': 1, 'beta.md': 1 } });
    await api.brains.links.forward.list({ brainId: projectId, path: 'alpha.md' });
    await api.brains.links.graph.get({ brainId: projectId, path: 'alpha.md', degrees: 2 });
    await api.brains.links.dead.list({
      params: { brainId: projectId },
      query: {},
      body: { sourcePaths: ['alpha.md'] },
    });
    await api.brains.links.orphans.list({ brainId: projectId });
    await api.brains.links.hubs.list({ brainId: projectId });
    expect(await api.brains.tags.list({ brainId: projectId })).toEqual({
      items: [{ name: 'guides', count: 2, isLeaf: true }],
      nextCursor: null,
    });
    await api.brains.tags.documents.list({ brainId: projectId, name: 'guides/setup' });

    expect(links.backlinks).toHaveBeenCalledWith('beta');
    expect(links.backlinkCounts).toHaveBeenCalledWith(['alpha', 'beta']);
    expect(links.forwardLinks).toHaveBeenCalledWith('alpha', { assets: true });
    expect(links.graph).toHaveBeenCalledWith(
      expect.objectContaining({ docName: 'alpha', degrees: 2 }),
    );
    expect(links.deadLinks).toHaveBeenCalledWith(['alpha']);
    expect(links.orphans).toHaveBeenCalledWith('both');
    expect(links.hubs).toHaveBeenCalledWith(51, undefined);
    expect(links.taggedDocuments).toHaveBeenCalledWith('guides/setup');
  });

  test('a page named by its file path is read under its document name', async () => {
    const links = reads();
    const { api } = fixture(links);
    const projectId = 'local';

    expect(
      await api.brains.links.backlinks.list({ brainId: projectId, path: 'guides/setup.md' }),
    ).toEqual(NO_BACKLINKS_PAGE);
    expect(
      await api.brains.links.forward.list({ brainId: projectId, path: 'guides/setup.md' }),
    ).toEqual({ items: [], nextCursor: null });
    await api.brains.links.dead.list({
      params: { brainId: projectId },
      query: {},
      body: { sourcePaths: ['guides/setup.md'] },
    });
    expect(links.backlinks).toHaveBeenCalledWith('guides/setup');
    expect(links.forwardLinks).toHaveBeenCalledWith('guides/setup', { assets: true });
    expect(links.deadLinks).toHaveBeenCalledWith(['guides/setup']);
  });

  test('backlink counts leave out a path that names no live document', async () => {
    const links = reads();
    const { api } = fixture(links);

    expect(
      await api.brains.links.backlinkCounts.get({
        brainId: 'local',
        paths: ['alpha.md', 'missing.md', 'guides/setup'],
      }),
    ).toEqual({ counts: { 'alpha.md': 1 } });
    expect(links.backlinkCounts).toHaveBeenCalledWith(['alpha']);
  });

  test('an empty dead-link selection is forwarded as empty, not as the whole brain', async () => {
    const links = reads();
    const { api } = fixture(links);

    await api.brains.links.dead.list({
      params: { brainId: 'local' },
      query: {},
      body: { sourcePaths: [] },
    });

    expect(links.deadLinks).toHaveBeenCalledWith([]);
  });

  test.each([
    {
      route: 'backlinks',
      request: () =>
        new Request(`${ORIGIN}/v1/brains/local/links/backlinks?path=missing.md`, {
          headers: { 'openknowledge-connection-type': 'cli' },
        }),
    },
    {
      route: 'forward',
      request: () =>
        new Request(`${ORIGIN}/v1/brains/local/links/forward?path=guides/setup`, {
          headers: { 'openknowledge-connection-type': 'cli' },
        }),
    },
    {
      route: 'dead',
      request: () =>
        new Request(`${ORIGIN}/v1/brains/local/links/dead`, {
          method: 'QUERY',
          headers: { 'openknowledge-connection-type': 'cli', 'content-type': 'application/json' },
          body: JSON.stringify({ sourcePaths: ['guides/setup.md', 'missing.md'] }),
        }),
    },
  ])(
    'a $route path that names no page is not found rather than an empty list',
    async ({ request }) => {
      const links = reads();
      const { handler } = fixture(links);
      const response = await handler(request());
      expect(response.status).toBe(404);
      expect(await response.json()).toMatchObject({ defined: true, code: 'NOT_FOUND' });
      expect(links.backlinks).not.toHaveBeenCalled();
      expect(links.forwardLinks).not.toHaveBeenCalled();
      expect(links.deadLinks).not.toHaveBeenCalled();
    },
  );

  test.each([
    {
      label: 'backlinks named by the removed docName',
      url: 'links/backlinks?docName=guides/setup',
    },
    { label: 'backlinks with no path', url: 'links/backlinks' },
    { label: 'forward with no path', url: 'links/forward' },
    { label: 'graph with degrees but no path', url: 'links/graph?degrees=1' },
    { label: 'graph with a path but no degrees', url: 'links/graph?path=guides/setup.md' },
    { label: 'graph with empty degrees', url: 'links/graph?path=guides/setup.md&degrees=' },
    { label: 'graph with blank degrees', url: 'links/graph?path=guides/setup.md&degrees=%20' },
  ])('$label is a bad request', async ({ url }) => {
    const links = reads();
    const { handler } = fixture(links);
    const response = await handler(
      new Request(`${ORIGIN}/v1/brains/local/${url}`, {
        headers: { 'openknowledge-connection-type': 'cli' },
      }),
    );
    expect(response.status).toBe(400);
    expect(await response.json()).toMatchObject({ code: 'BAD_REQUEST' });
    expect(links.backlinks).not.toHaveBeenCalled();
    expect(links.forwardLinks).not.toHaveBeenCalled();
    expect(links.graph).not.toHaveBeenCalled();
  });

  test('dead links named by the removed sourceDocNames is a bad request', async () => {
    const links = reads();
    const { handler } = fixture(links);
    const response = await handler(
      new Request(`${ORIGIN}/v1/brains/local/links/dead`, {
        method: 'QUERY',
        headers: { 'openknowledge-connection-type': 'cli', 'content-type': 'application/json' },
        body: JSON.stringify({ sourceDocNames: ['guides/setup'] }),
      }),
    );
    expect(response.status).toBe(400);
    expect(await response.json()).toMatchObject({ code: 'BAD_REQUEST' });
    expect(links.deadLinks).not.toHaveBeenCalled();
  });

  test('the removed link suggestions route answers route-not-found', async () => {
    const { handler, authorize } = fixture(reads());

    const suggestions = await handler(
      new Request(`${ORIGIN}/v1/brains/local/links/suggestions?docName=x`, {
        headers: { 'openknowledge-connection-type': 'cli' },
      }),
    );
    expect(suggestions.status).toBe(404);
    expect(await suggestions.json()).toEqual({
      defined: false,
      code: 'NOT_FOUND',
      message: 'Route not found',
      data: { type: 'urn:openknowledge:error:not-found' },
    });
    expect(authorize).not.toHaveBeenCalled();

    const backlinks = await handler(
      new Request(`${ORIGIN}/v1/brains/local/links/backlinks?path=guides/setup.md`, {
        headers: { 'openknowledge-connection-type': 'cli' },
      }),
    );
    expect(backlinks.status).toBe(200);
    expect(await backlinks.json()).toEqual(NO_BACKLINKS_PAGE);
  });

  test('caps the graph answer and marks it truncated', async () => {
    const nodes = Array.from({ length: LINK_GRAPH_MAX_NODES + 1 }, (_, index) => ({
      key: `doc-${index}`,
      kind: 'external' as const,
      url: `https://example.com/${index}`,
      title: `${index}`,
    }));
    const { api } = fixture(
      reads({
        graph: async () => ({
          nodes,
          links: [
            { from: 'doc-0', to: 'doc-1' },
            { from: 'doc-0', to: `doc-${LINK_GRAPH_MAX_NODES}` },
          ],
          truncated: false,
        }),
      }),
    );
    const graph = await api.brains.links.graph.get({ brainId: 'local' });
    expect(graph.nodes).toHaveLength(LINK_GRAPH_MAX_NODES);
    expect(graph.links).toEqual([{ from: 'doc-0', to: 'doc-1' }]);
    expect(graph.truncated).toBe(true);
  });

  test('a document in another brain is not found', async () => {
    const links = reads();
    const { api } = fixture(links);
    await expect(
      api.brains.links.backlinks.list({ brainId: 'other', path: 'beta.md' }),
    ).rejects.toMatchObject({ code: 'NOT_FOUND', defined: true });
    expect(links.backlinks).not.toHaveBeenCalled();
  });

  test('a refused query is a bad request carrying its reason', async () => {
    const { handler } = fixture(
      reads({
        backlinks: async () => {
          throw new InvalidLinkQueryError('Invalid docName.');
        },
      }),
    );
    const response = await handler(
      new Request(`${ORIGIN}/v1/brains/local/links/backlinks?path=guides/setup.md`, {
        headers: { 'openknowledge-connection-type': 'cli' },
      }),
    );
    expect(response.status).toBe(400);
    expect(await response.json()).toMatchObject({
      code: 'BAD_REQUEST',
      message: 'Invalid docName.',
    });
  });

  test('an index that is shutting down asks the caller to retry', async () => {
    const { handler } = fixture(
      reads({
        tags: async () => {
          throw new LinkIndexUnavailableError('Link index is shutting down.', true);
        },
      }),
    );
    const response = await handler(
      new Request(`${ORIGIN}/v1/brains/local/tags`, {
        headers: { 'openknowledge-connection-type': 'cli' },
      }),
    );
    expect(response.status).toBe(503);
    expect(response.headers.get('retry-after')).toBe('2');
    expect(await response.json()).toEqual({
      defined: true,
      code: 'SERVICE_UNAVAILABLE',
      message: 'Link index is shutting down.',
      data: { type: 'urn:openknowledge:error:api-unavailable' },
    });
  });

  test.each([
    { condition: 'an import window or backfill', seconds: 45 },
    { condition: 'a rename or queue drain', seconds: 2 },
  ] as const)(
    'link tables that are not ready ($condition) refuse with index_building and a $seconds s delay',
    async ({ seconds }) => {
      const { handler } = fixture(
        reads({
          backlinks: async () => {
            throw new LinkIndexBuildingError(seconds);
          },
        }),
      );
      const response = await handler(
        new Request(`${ORIGIN}/v1/brains/local/links/backlinks?path=guides/setup.md`, {
          headers: { 'openknowledge-connection-type': 'cli' },
        }),
      );
      expect(response.status).toBe(503);
      expect(response.headers.get('retry-after')).toBe(String(seconds));
      expect(await response.json()).toEqual({
        defined: true,
        code: 'DERIVED_INDEX_BUILDING',
        message: 'Link index is building',
        data: { retryAfterSeconds: seconds },
      });
    },
  );

  test('an index_building refusal logs at info while an unconfigured link index still logs an error', async () => {
    const records = await publicApiLogs(async () => {
      const building = fixture(
        reads({
          backlinks: async () => {
            throw new LinkIndexBuildingError(45);
          },
        }),
      );
      const unconfigured = fixture(undefined);
      for (const { handler } of [building, unconfigured]) {
        const response = await handler(
          new Request(`${ORIGIN}/v1/brains/local/links/backlinks?path=guides/setup.md`, {
            headers: { 'openknowledge-connection-type': 'cli' },
          }),
        );
        expect(response.status).toBe(503);
      }
    });
    expect(records).toEqual([
      { level: 'info', message: 'Public API link read refused while the link index builds' },
      { level: 'error', message: 'Public API request failed' },
    ]);
  });

  test('a link read the first-open gate refused logs at info', async () => {
    const records = await publicApiLogs(async () => {
      for (const refusal of [BrainOpenRefusal.failed(), BrainOpenRefusal.opening()]) {
        const { handler } = fixture(
          reads({
            backlinks: async () => {
              throw refusal.forRead();
            },
          }),
        );
        const response = await handler(
          new Request(`${ORIGIN}/v1/brains/local/links/backlinks?path=guides/setup.md`, {
            headers: { 'openknowledge-connection-type': 'cli' },
          }),
        );
        expect(response.status).toBe(503);
      }
    });
    const refused = {
      level: 'info',
      message: 'Public API link read refused while the project is not open',
    };
    expect(records).toEqual([refused, refused]);
  });

  test.each([
    {
      label: 'a server without a link index',
      links: undefined,
    },
    {
      label: 'an index the server never configured',
      links: reads({
        hubs: async () => {
          throw new LinkIndexUnavailableError('Link index is not configured.', false);
        },
      }),
    },
  ])('$label is unavailable without a retry hint', async ({ links }) => {
    const { handler } = fixture(links);
    const response = await handler(
      new Request(`${ORIGIN}/v1/brains/local/links/hubs`, {
        headers: { 'openknowledge-connection-type': 'cli' },
      }),
    );
    expect(response.status).toBe(503);
    expect(response.headers.get('retry-after')).toBeNull();
    expect(await response.json()).toEqual({
      defined: true,
      code: 'SERVICE_UNAVAILABLE',
      message: 'Link index is not configured.',
      data: { type: 'urn:openknowledge:error:api-unavailable' },
    });
  });

  test.each([
    {
      label: 'a failed first-open check',
      refusal: () => BrainOpenRefusal.failed().forRead(),
      retryAfter: null,
      message:
        "OpenKnowledge's copy of this brain's files doesn't match them, so it cannot read this brain's links. The files on disk are unchanged.",
    },
    {
      label: 'the first-open hold deadline while the check runs',
      refusal: () => BrainOpenRefusal.opening().forRead(),
      retryAfter: '2',
      message:
        "OpenKnowledge is still checking this brain's files and has not read their links yet. Send the same request again in a few seconds.",
    },
    {
      label: 'the first-open hold deadline while held changes are saved',
      refusal: () => BrainOpenRefusal.applying().forRead(),
      retryAfter: '2',
      message:
        "OpenKnowledge is still saving changes sent while it checked this brain's files and has not read their links yet. Send the same request again in a few seconds.",
    },
  ])(
    'a link read refused by $label is unavailable with a link-worded reason',
    async ({ refusal, retryAfter, message }) => {
      const { handler } = fixture(
        reads({
          backlinks: async () => {
            throw refusal();
          },
        }),
      );
      const response = await handler(
        new Request(`${ORIGIN}/v1/brains/local/links/backlinks?path=guides/setup.md`, {
          headers: { 'openknowledge-connection-type': 'cli' },
        }),
      );
      expect(response.status).toBe(503);
      expect(response.headers.get('retry-after')).toBe(retryAfter);
      expect(await response.json()).toEqual({
        defined: true,
        code: 'SERVICE_UNAVAILABLE',
        message,
        data: { type: 'urn:openknowledge:error:api-unavailable' },
      });
    },
  );

  test('masks an unexpected fault', async () => {
    const { handler } = fixture(
      reads({
        orphans: async () => {
          throw new TypeError('SENTINEL index fault');
        },
      }),
    );
    const response = await handler(
      new Request(`${ORIGIN}/v1/brains/local/links/orphans`, {
        headers: { 'openknowledge-connection-type': 'cli' },
      }),
    );
    const body = await response.text();
    expect(response.status).toBe(500);
    expect(body).not.toContain('SENTINEL');
  });
});
