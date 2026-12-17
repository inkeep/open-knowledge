import { storedDocumentPath } from '@inkeep/openknowledge-core/document-path';
import {
  createPublicApiClient,
  PAGE_CURSOR_MAX_LENGTH,
} from '@inkeep/openknowledge-core/public-api';
import type { BacklinkEntry, KnownHubEntry } from '@inkeep/openknowledge-core/schemas/api';
import { describe, expect, test, vi } from 'vitest';
import { asCli } from '../connection-type.test-helper.ts';
import { LinkListChangedError } from '../link-graph-errors.ts';
import { pagedFromWholeLists } from '../link-graph-reads.test-helper.ts';
import type { LinkGraphReads } from '../link-graph-reads.ts';
import { parseDocId } from '../storage/doc-id.ts';
import { createBrainLinkGraphPublicApi } from './link-graph.ts';

const ORIGIN = 'https://project.example';

const ids = new Map<string, string>();

function idOf(path: string): string {
  const known = ids.get(path);
  if (known !== undefined) return known;
  const id = `doc_${String(ids.size + 1).padStart(26, '0')}`;
  ids.set(path, id);
  return id;
}

const NO_UNINDEXED = { unindexedDocuments: [], unindexedDocumentCount: 0 };

function document(name: string) {
  const path = `${name}.md`;
  return { id: idOf(path), path, title: name };
}

function backlink(name: string): BacklinkEntry {
  return { ...document(name), anchor: null };
}

function nameOf(entry: { readonly path: string }): string {
  return entry.path.slice(0, -'.md'.length);
}

function hub(name: string, count: number): KnownHubEntry {
  return { kind: 'document', target: document(name).path, ...document(name), count };
}

function reads(overrides: Partial<LinkGraphReads> = {}): LinkGraphReads {
  return pagedFromWholeLists({
    backlinks: vi.fn(async () => ({ items: [], ...NO_UNINDEXED })),
    backlinkCounts: vi.fn(async () => ({ counts: {} })),
    forwardLinks: vi.fn(async () => ({ items: [] })),
    graph: vi.fn(async () => ({ nodes: [], links: [], truncated: false })),
    deadLinks: vi.fn(async () => ({ items: [] })),
    orphans: vi.fn(async () => ({ items: [] })),
    hubs: vi.fn(async () => ({ items: [] })),
    tags: vi.fn(async () => ({ items: [] })),
    taggedDocuments: vi.fn(async () => ({ items: [] })),
    ...overrides,
  });
}

function fixture(links: LinkGraphReads, projectId = 'local') {
  const handler = createBrainLinkGraphPublicApi({
    projectId,
    links,
    registry: {
      resolvePath: (path: string) =>
        path.endsWith('.md')
          ? { ok: true as const, id: parseDocId(idOf(path)), path: storedDocumentPath(path) }
          : { ok: false as const, reason: 'not-found' as const },
      pathForId: (id: string) => {
        const path = [...ids].find(([, known]) => known === id)?.[0];
        return path === undefined ? undefined : storedDocumentPath(path);
      },
    },
    authorize: async () => ({
      outcome: 'resolved' as const,
      context: { workspaceId: 'local', actor: { kind: 'principal' as const, id: 'local' } },
    }),
  });
  const api = createPublicApiClient({
    connection: { connectionType: 'cli' },
    origin: ORIGIN,
    validation: 'full',
    fetch: (url, init) => handler(new Request(url, asCli(init))),
  });
  return { handler, api };
}

function backlinksOf(sources: () => readonly string[]) {
  return reads({
    backlinks: vi.fn(async () => ({ items: sources().map(backlink), ...NO_UNINDEXED })),
  });
}

describe('link and tag list pages', () => {
  test('backlinks page by source name with a cursor that continues after the last one', async () => {
    const { api } = fixture(backlinksOf(() => ['delta', 'alpha', 'charlie', 'bravo', 'echo']));
    const first = await api.brains.links.backlinks.list({
      brainId: 'local',
      path: 'x.md',
      limit: 2,
    });
    expect(first.items.map(nameOf)).toEqual(['alpha', 'bravo']);
    expect(first.nextCursor).toEqual(expect.any(String));
    const second = await api.brains.links.backlinks.list({
      brainId: 'local',
      path: 'x.md',
      limit: 2,
      cursor: first.nextCursor ?? undefined,
    });
    expect(second.items.map(nameOf)).toEqual(['charlie', 'delta']);
    const last = await api.brains.links.backlinks.list({
      brainId: 'local',
      path: 'x.md',
      limit: 2,
      cursor: second.nextCursor ?? undefined,
    });
    expect(last).toEqual({ items: [backlink('echo')], nextCursor: null, ...NO_UNINDEXED });
  });

  test('a row added or removed between pages is never repeated, and a vanished last row still resumes', async () => {
    let sources = ['alpha', 'bravo', 'charlie', 'delta'];
    const { api } = fixture(backlinksOf(() => sources));
    const first = await api.brains.links.backlinks.list({
      brainId: 'local',
      path: 'x.md',
      limit: 2,
    });
    expect(first.items.map(nameOf)).toEqual(['alpha', 'bravo']);
    sources = ['aardvark', 'alpha', 'bravo-one', 'bravo2', 'charlie', 'delta'];
    const second = await api.brains.links.backlinks.list({
      brainId: 'local',
      path: 'x.md',
      limit: 10,
      cursor: first.nextCursor ?? undefined,
    });
    expect(second.items.map(nameOf)).toEqual(['bravo2', 'charlie', 'delta']);
    expect(second.nextCursor).toBeNull();
  });

  test('limit defaults to 50 and refuses more than 100', async () => {
    const sources = Array.from(
      { length: 120 },
      (_, index) => `page-${String(index).padStart(3, '0')}`,
    );
    const { api, handler } = fixture(backlinksOf(() => sources));
    const page = await api.brains.links.backlinks.list({ brainId: 'local', path: 'x.md' });
    expect(page.items).toHaveLength(50);
    const response = await handler(
      new Request(`${ORIGIN}/v1/brains/local/links/backlinks?path=x.md&limit=101`, {
        headers: { 'openknowledge-connection-type': 'cli' },
      }),
    );
    expect(response.status).toBe(400);
  });

  test.each([
    { label: 'a cursor the server did not issue', cursor: () => 'not-a-cursor' },
    { label: 'a cursor with a forged body', cursor: () => `l1.${btoa('["b","",0,"x"]')}` },
  ])('$label answers 400 without reading a page', async ({ cursor }) => {
    const links = backlinksOf(() => ['alpha']);
    const { handler } = fixture(links);
    const response = await handler(
      new Request(
        `${ORIGIN}/v1/brains/local/links/backlinks?path=x.md&cursor=${encodeURIComponent(cursor())}`,
        { headers: { 'openknowledge-connection-type': 'cli' } },
      ),
    );
    expect(response.status).toBe(400);
    expect(await response.json()).toMatchObject({ code: 'BAD_REQUEST' });
    expect(links.backlinks).not.toHaveBeenCalled();
  });

  test('a cursor issued for another document, tag or list answers 400', async () => {
    const { api } = fixture(
      reads({
        backlinks: async () => ({ items: ['a', 'b'].map(backlink), ...NO_UNINDEXED }),
        orphans: async () => ({ items: ['a', 'b'].map(document) }),
        taggedDocuments: async (name) => ({
          items: ['a', 'b'].map((documentPath) => ({
            ...document(documentPath),
            matchingTags: [name],
          })),
        }),
      }),
    );
    const backlinks = await api.brains.links.backlinks.list({
      brainId: 'local',
      path: 'x.md',
      limit: 1,
    });
    const cursor = backlinks.nextCursor ?? undefined;
    await expect(
      api.brains.links.backlinks.list({ brainId: 'local', path: 'y.md', limit: 1, cursor }),
    ).rejects.toMatchObject({ code: 'BAD_REQUEST' });
    await expect(
      api.brains.links.orphans.list({ brainId: 'local', limit: 1, cursor }),
    ).rejects.toMatchObject({ code: 'BAD_REQUEST' });
    const tagged = await api.brains.tags.documents.list({ brainId: 'local', name: 'a', limit: 1 });
    await expect(
      api.brains.tags.documents.list({
        brainId: 'local',
        name: 'b',
        limit: 1,
        cursor: tagged.nextCursor ?? undefined,
      }),
    ).rejects.toMatchObject({ code: 'BAD_REQUEST' });
  });

  test('backlink, orphan and tagged-document cursors issued before they paged by path answer 400', async () => {
    const { api } = fixture(
      reads({
        backlinks: async () => ({ items: ['a', 'b'].map(backlink), ...NO_UNINDEXED }),
        orphans: async () => ({ items: ['a', 'b'].map(document) }),
        taggedDocuments: async (name) => ({
          items: ['a', 'b'].map((documentPath) => ({
            ...document(documentPath),
            matchingTags: [name],
          })),
        }),
      }),
    );
    const asIssuedBefore = (cursor: string | null) => {
      const body = JSON.parse(
        Buffer.from(cursor?.slice('l1.'.length) ?? '', 'base64url').toString(),
      );
      const before = [String(body[0]).slice(0, 1), ...body.slice(1)];
      return `l1.${Buffer.from(JSON.stringify(before)).toString('base64url')}`;
    };
    const backlinks = await api.brains.links.backlinks.list({
      brainId: 'local',
      path: 'x.md',
      limit: 1,
    });
    await expect(
      api.brains.links.backlinks.list({
        brainId: 'local',
        path: 'x.md',
        limit: 1,
        cursor: asIssuedBefore(backlinks.nextCursor),
      }),
    ).rejects.toMatchObject({ code: 'BAD_REQUEST' });
    const orphans = await api.brains.links.orphans.list({ brainId: 'local', limit: 1 });
    await expect(
      api.brains.links.orphans.list({
        brainId: 'local',
        limit: 1,
        cursor: asIssuedBefore(orphans.nextCursor),
      }),
    ).rejects.toMatchObject({ code: 'BAD_REQUEST' });
    const tagged = await api.brains.tags.documents.list({ brainId: 'local', name: 'a', limit: 1 });
    await expect(
      api.brains.tags.documents.list({
        brainId: 'local',
        name: 'a',
        limit: 1,
        cursor: asIssuedBefore(tagged.nextCursor),
      }),
    ).rejects.toMatchObject({ code: 'BAD_REQUEST' });
  });

  test('a cursor issued by another brain answers 400', async () => {
    const tags = async () => ({
      items: ['a', 'b'].map((name) => ({ name, count: 1, isLeaf: true })),
    });
    const first = fixture(reads({ tags }), 'first');
    const second = fixture(reads({ tags }), 'second');
    const page = await first.api.brains.tags.list({ brainId: 'first', limit: 1 });
    expect(page.nextCursor).toEqual(expect.any(String));
    await expect(
      second.api.brains.tags.list({
        brainId: 'second',
        limit: 1,
        cursor: page.nextCursor ?? undefined,
      }),
    ).rejects.toMatchObject({ code: 'BAD_REQUEST' });
  });

  test('a name too long for the cursor resumes after it, and answers 412 once it is gone', async () => {
    const long = `notes/${'x'.repeat(400)}`;
    let sources = ['alpha', long, 'zulu'];
    const { api } = fixture(backlinksOf(() => sources));
    const first = await api.brains.links.backlinks.list({
      brainId: 'local',
      path: 'x.md',
      limit: 2,
    });
    expect(first.items.map(nameOf)).toEqual(['alpha', long]);
    const cursor = first.nextCursor ?? undefined;
    expect(cursor?.length).toBeLessThanOrEqual(PAGE_CURSOR_MAX_LENGTH);
    const second = await api.brains.links.backlinks.list({
      brainId: 'local',
      path: 'x.md',
      limit: 2,
      cursor,
    });
    expect(second.items.map(nameOf)).toEqual(['zulu']);
    sources = ['alpha', 'zulu'];
    await expect(
      api.brains.links.backlinks.list({ brainId: 'local', path: 'x.md', limit: 2, cursor }),
    ).rejects.toMatchObject({ code: 'PRECONDITION_FAILED' });
  });

  test('forward links page documents before external links and send assets with the first page only', async () => {
    const assets = [
      {
        kind: 'missing' as const,
        target: 'img/gone.png',
        reason: 'no_such_asset' as const,
        references: [{ role: 'image' as const, line: 3, column: 0 }],
      },
    ];
    const resolved = (name: string) => ({
      kind: 'document' as const,
      target: document(name).path,
      ...document(name),
      anchor: null,
    });
    const forwardLinks = vi.fn<LinkGraphReads['forwardLinks']>(async () => ({
      items: [
        { kind: 'external', url: 'https://a.example', title: 'a' },
        resolved('b'),
        resolved('a'),
      ],
      assets,
    }));
    const { api } = fixture(reads({ forwardLinks }));
    const first = await api.brains.links.forward.list({ brainId: 'local', path: 'x.md', limit: 2 });
    expect(first.items).toEqual([
      { ...resolved('a'), target: 'a.md' },
      { ...resolved('b'), target: 'b.md' },
    ]);
    expect(first.assets).toEqual(assets);
    const second = await api.brains.links.forward.list({
      brainId: 'local',
      path: 'x.md',
      limit: 2,
      cursor: first.nextCursor ?? undefined,
    });
    expect(second.items).toEqual([{ kind: 'external', url: 'https://a.example', title: 'a' }]);
    expect(second).not.toHaveProperty('assets');
    expect(second.nextCursor).toBeNull();
    expect(forwardLinks.mock.calls.map(([, options]) => options)).toEqual([
      { assets: true },
      { assets: false },
    ]);
  });

  test('hubs read one more than the page from the ranking, then continue after the last count and name', async () => {
    const ranking: KnownHubEntry[] = [hub('a', 5), hub('b', 3), hub('c', 3), hub('d', 1)];
    const hubs = vi.fn<LinkGraphReads['hubs']>(async (limit, after) => ({
      items: ranking
        .filter(
          (hub) =>
            after === undefined ||
            !('documentPath' in after) ||
            hub.count < after.count ||
            (hub.count === after.count && hub.target > after.documentPath),
        )
        .slice(0, limit),
    }));
    const { api } = fixture(reads({ hubs }));
    const first = await api.brains.links.hubs.list({ brainId: 'local', limit: 2 });
    expect(first.items).toMatchObject([{ target: 'a.md' }, { target: 'b.md' }]);
    expect(hubs).toHaveBeenLastCalledWith(3, undefined);
    const second = await api.brains.links.hubs.list({
      brainId: 'local',
      limit: 2,
      cursor: first.nextCursor ?? undefined,
    });
    expect(hubs).toHaveBeenLastCalledWith(3, { count: 3, documentPath: 'b.md' });
    expect(second.items).toMatchObject([{ target: 'c.md' }, { target: 'd.md' }]);
    expect(second.nextCursor).toBeNull();
  });

  test('hubs continue after a name too long for the cursor at its recorded count, and answer 412 once it is gone', async () => {
    const long = `notes/${'x'.repeat(400)}`;
    let ranking: KnownHubEntry[] = [hub('a', 5), hub(long, 3), hub('q', 3), hub('r', 1)];
    const hubs: LinkGraphReads['hubs'] = async (limit, after) => {
      const from =
        after === undefined || 'documentPath' in after
          ? after
          : {
              count: after.count,
              documentPath: ranking.find(
                (hub) => hub.target.startsWith(after.prefix) && after.isLast(hub.target),
              )?.target,
            };
      if (from !== undefined && from.documentPath === undefined) throw new LinkListChangedError();
      return {
        items: ranking
          .filter(
            (hub) =>
              from?.documentPath === undefined ||
              hub.count < from.count ||
              (hub.count === from.count && hub.target > from.documentPath),
          )
          .slice(0, limit),
      };
    };
    const { api } = fixture(reads({ hubs }));
    const first = await api.brains.links.hubs.list({ brainId: 'local', limit: 2 });
    expect(first.items).toMatchObject([{ target: 'a.md' }, { target: `${long}.md` }]);
    const cursor = first.nextCursor ?? undefined;
    expect(cursor?.length).toBeLessThanOrEqual(PAGE_CURSOR_MAX_LENGTH);
    const second = await api.brains.links.hubs.list({ brainId: 'local', limit: 2, cursor });
    expect(second.items).toMatchObject([{ target: 'q.md' }, { target: 'r.md' }]);
    expect(second.nextCursor).toBeNull();
    ranking = ranking.filter((hub) => hub.target !== document(long).path);
    await expect(
      api.brains.links.hubs.list({ brainId: 'local', limit: 2, cursor }),
    ).rejects.toMatchObject({ code: 'PRECONDITION_FAILED' });
  });

  test('dead links page most-linked targets first, with the cursor in the query string of the QUERY request', async () => {
    const { handler } = fixture(
      reads({
        deadLinks: async () => ({
          items: [
            { target: 'one', sources: [document('a')] },
            { target: 'two', sources: ['a', 'b'].map(document) },
            { target: 'zero', sources: [document('c')] },
          ],
        }),
      }),
    );
    const list = (query: string, body: unknown) =>
      handler(
        new Request(`${ORIGIN}/v1/brains/local/links/dead?${query}`, {
          method: 'QUERY',
          headers: { 'openknowledge-connection-type': 'cli', 'content-type': 'application/json' },
          body: JSON.stringify(body),
        }),
      );
    const first = await list('limit=2', {});
    expect(first.status, await first.clone().text()).toBe(200);
    const page = (await first.json()) as {
      items: { target: string }[];
      nextCursor: string | null;
    };
    expect(page.items.map((entry) => entry.target)).toEqual(['two', 'one']);
    const cursor = encodeURIComponent(page.nextCursor ?? '');
    const second = (await (await list(`limit=2&cursor=${cursor}`, {})).json()) as {
      items: { target: string }[];
      nextCursor: string | null;
    };
    expect(second).toEqual({
      items: [expect.objectContaining({ target: 'zero' })],
      nextCursor: null,
    });
    const otherSources = await list(`limit=2&cursor=${cursor}`, { sourcePaths: ['a.md'] });
    expect(otherSources.status).toBe(400);
  });

  test('a ranked cursor on a name too long to carry resumes after its recorded count, even once that entry moved', async () => {
    const long = `notes/${'x'.repeat(400)}`;
    const target = (name: string, count: number) => ({
      target: name,
      sources: Array.from({ length: count }, (_, index) => document(`s${index}`)),
    });
    let items = [target(long, 5), target('b', 4), target('c', 3), target('d', 2)];
    const { handler } = fixture(reads({ deadLinks: async () => ({ items }) }));
    const list = async (query: string) =>
      (await (
        await handler(
          new Request(`${ORIGIN}/v1/brains/local/links/dead?${query}`, {
            method: 'QUERY',
            headers: { 'openknowledge-connection-type': 'cli', 'content-type': 'application/json' },
            body: '{}',
          }),
        )
      ).json()) as { items: { target: string }[]; nextCursor: string | null };
    const first = await list('limit=1');
    expect(first.items.map((entry) => entry.target)).toEqual([long]);
    items = [target('b', 4), target('c', 3), target('d', 2), target(long, 1)];
    const second = await list(`limit=2&cursor=${encodeURIComponent(first.nextCursor ?? '')}`);
    expect(second.items.map((entry) => entry.target)).toEqual(['b', 'c']);
  });

  test('tags page past the old 2,000-tag cap to a last page, with no truncated flag', async () => {
    const all = Array.from({ length: 2_050 }, (_, index) => ({
      name: `tag-${String(index).padStart(4, '0')}`,
      count: 1,
      isLeaf: true,
    }));
    const { api } = fixture(reads({ tags: async () => ({ items: [...all].reverse() }) }));
    const names: string[] = [];
    let cursor: string | undefined;
    do {
      const page = await api.brains.tags.list({ brainId: 'local', limit: 100, cursor });
      expect(page).not.toHaveProperty('truncated');
      names.push(...page.items.map((tag) => tag.name));
      cursor = page.nextCursor ?? undefined;
    } while (cursor !== undefined);
    expect(names).toEqual(all.map((tag) => tag.name));
  });

  describe('includeTotalCount', () => {
    const names = (count: number, prefix: string) =>
      Array.from({ length: count }, (_, index) => `${prefix}-${String(index).padStart(2, '0')}`);
    const external = (index: number) => ({
      kind: 'external' as const,
      url: `https://site-${index}.example`,
      title: `site ${index}`,
    });
    const ranking: KnownHubEntry[] = [
      hub('h-a', 5),
      hub('h-b', 3),
      hub('h-c', 3),
      hub('h-d', 3),
      hub('h-e', 2),
      hub('h-f', 1),
      hub('h-g', 1),
    ];
    const deadTargets = [
      { target: 'gone-1', from: ['a', 'b'] },
      { target: 'gone-2', from: ['a'] },
      { target: 'gone-3', from: ['b', 'c'] },
      { target: 'gone-4', from: ['a', 'c'] },
      { target: 'gone-5', from: ['c'] },
      { target: 'gone-6', from: ['a', 'b', 'c'] },
    ];
    const counted = reads({
      hubs: async (limit, after) => ({
        items: ranking
          .filter(
            (entry) =>
              after === undefined ||
              !('documentPath' in after) ||
              entry.count < after.count ||
              (entry.count === after.count && entry.target > after.documentPath),
          )
          .slice(0, limit),
      }),
      deadLinks: async (sources) => ({
        items: deadTargets
          .filter(
            ({ from }) =>
              sources === undefined || from.some((name) => sources.includes(document(name).path)),
          )
          .map(({ target, from }) => ({ target, sources: from.map(document) })),
      }),
      backlinks: async (documentPath) => ({
        items: names(documentPath === 'x.md' ? 7 : 4, 'source').map(backlink),
        ...NO_UNINDEXED,
      }),
      orphans: async (mode) => ({ items: names(mode === 'incoming' ? 6 : 4, mode).map(document) }),
      tags: async () => ({
        items: names(5, 'tag').map((name) => ({ name, count: 1, isLeaf: true })),
      }),
      taggedDocuments: async (name) => ({
        items: names(name === 'guides' ? 5 : 4, name).map((documentPath) => ({
          ...document(documentPath),
          matchingTags: [name],
        })),
      }),
      forwardLinks: async (documentPath) => ({
        items: [
          ...names(documentPath === 'x.md' ? 3 : 2, 'target').map((target) => ({
            kind: 'document' as const,
            target,
            ...document(target),
            anchor: null,
          })),
          external(1),
          external(2),
        ],
        assets: [
          {
            kind: 'missing' as const,
            target: 'img/gone.png',
            reason: 'no_such_asset' as const,
            references: [{ role: 'image' as const, line: 1, column: 0 }],
          },
        ],
      }),
    });
    const { api } = fixture(counted);

    type CountedPage = { items: unknown[]; nextCursor: string | null; totalCount?: number };
    type Paging = { limit: number; cursor?: string; includeTotalCount?: boolean };
    const lists: {
      label: string;
      matching: number;
      read: (paging: Paging) => Promise<CountedPage>;
    }[] = [
      {
        label: 'backlinks of x.md',
        matching: 7,
        read: (paging) =>
          api.brains.links.backlinks.list({ brainId: 'local', path: 'x.md', ...paging }),
      },
      {
        label: 'backlinks of y.md',
        matching: 4,
        read: (paging) =>
          api.brains.links.backlinks.list({ brainId: 'local', path: 'y.md', ...paging }),
      },
      {
        label: 'forward links of x.md, without its assets',
        matching: 5,
        read: (paging) =>
          api.brains.links.forward.list({ brainId: 'local', path: 'x.md', ...paging }),
      },
      {
        label: 'forward links of y.md',
        matching: 4,
        read: (paging) =>
          api.brains.links.forward.list({ brainId: 'local', path: 'y.md', ...paging }),
      },
      {
        label: 'orphans with no incoming links',
        matching: 6,
        read: (paging) =>
          api.brains.links.orphans.list({ brainId: 'local', mode: 'incoming', ...paging }),
      },
      {
        label: 'orphans with no links either way',
        matching: 4,
        read: (paging) => api.brains.links.orphans.list({ brainId: 'local', ...paging }),
      },
      {
        label: 'tags',
        matching: 5,
        read: (paging) => api.brains.tags.list({ brainId: 'local', ...paging }),
      },
      {
        label: 'documents tagged guides',
        matching: 5,
        read: (paging) =>
          api.brains.tags.documents.list({ brainId: 'local', name: 'guides', ...paging }),
      },
      {
        label: 'documents tagged notes',
        matching: 4,
        read: (paging) =>
          api.brains.tags.documents.list({ brainId: 'local', name: 'notes', ...paging }),
      },
      {
        label: 'hubs',
        matching: 7,
        read: (paging) => api.brains.links.hubs.list({ brainId: 'local', ...paging }),
      },
      {
        label: 'dead links from the whole brain',
        matching: 6,
        read: (paging) =>
          api.brains.links.dead.list({ params: { brainId: 'local' }, query: paging, body: {} }),
      },
      {
        label: 'dead links from a.md',
        matching: 4,
        read: (paging) =>
          api.brains.links.dead.list({
            params: { brainId: 'local' },
            query: paging,
            body: { sourcePaths: ['a.md'] },
          }),
      },
      {
        label: 'dead links from b.md and c.md',
        matching: 5,
        read: (paging) =>
          api.brains.links.dead.list({
            params: { brainId: 'local' },
            query: paging,
            body: { sourcePaths: ['b.md', 'c.md'] },
          }),
      },
    ];

    test('the hubs count reads past one walk chunk, with ties across its boundaries', async () => {
      const many: KnownHubEntry[] = Array.from({ length: 1_201 }, (_, index) =>
        hub(`hub-${String(index).padStart(4, '0')}`, 1_000 - Math.floor(index / 3)),
      );
      const { api: wide } = fixture(
        reads({
          hubs: async (limit, after) => ({
            items: many
              .filter(
                (entry) =>
                  after === undefined ||
                  !('documentPath' in after) ||
                  entry.count < after.count ||
                  (entry.count === after.count && entry.target > after.documentPath),
              )
              .slice(0, limit),
          }),
        }),
      );
      const counts: (number | undefined)[] = [];
      let listed = 0;
      let cursor: string | undefined;
      do {
        const page = await wide.brains.links.hubs.list({
          brainId: 'local',
          limit: 100,
          includeTotalCount: true,
          cursor,
        });
        counts.push(page.totalCount);
        listed += page.items.length;
        cursor = page.nextCursor ?? undefined;
      } while (cursor !== undefined);
      expect(listed).toBe(1_201);
      expect(counts).toEqual(counts.map(() => 1_201));
    });

    test('dead links from an empty sourcePaths count 0', async () => {
      expect(
        await api.brains.links.dead.list({
          params: { brainId: 'local' },
          query: { includeTotalCount: true },
          body: { sourcePaths: [] },
        }),
      ).toEqual({ items: [], nextCursor: null, totalCount: 0 });
    });

    test.each(lists.flatMap((list) => [2, 3].map((limit) => ({ ...list, limit }))))(
      '$label: count on every page at limit $limit is what the whole walk lists',
      async ({ matching, read, limit }) => {
        const counts: (number | undefined)[] = [];
        let listed = 0;
        let cursor: string | undefined;
        do {
          const page = await read({ limit, includeTotalCount: true, cursor });
          counts.push(page.totalCount);
          listed += page.items.length;
          cursor = page.nextCursor ?? undefined;
        } while (cursor !== undefined);
        expect(listed).toBe(matching);
        expect(counts.length).toBeGreaterThan(1);
        expect(counts).toEqual(counts.map(() => matching));
      },
    );

    test.each(lists)('$label: no count unless includeTotalCount is true', async ({ read }) => {
      const omitted = await read({ limit: 2 });
      const declined = await read({ limit: 2, includeTotalCount: false });
      expect(omitted.items.length).toBeGreaterThan(0);
      expect(omitted).not.toHaveProperty('totalCount');
      expect(declined).not.toHaveProperty('totalCount');
    });
  });
});
