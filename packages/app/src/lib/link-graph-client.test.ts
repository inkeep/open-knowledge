import { storedDocumentPath } from '@inkeep/openknowledge-core/document-path';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { documentIndexOf } from '@/editor/document-index';
import { __resetPageListCacheForTests, setPageListCache } from '@/editor/page-list-cache';
import { setBrowserBrainId } from '@/lib/brain-capabilities';
import {
  countBacklinks,
  listBacklinks,
  listForwardLinks,
  listTaggedDocuments,
  listTags,
  readLinkGraph,
} from '@/lib/link-graph-client';

const BRAIN_ID = 'project-1';

let requests: { method: string; path: string; query: string; body: unknown }[];

function serve(answer: unknown) {
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(String(input), 'http://local');
      requests.push({
        method: init?.method ?? 'GET',
        path: url.pathname,
        query: url.search,
        body: typeof init?.body === 'string' ? JSON.parse(init.body) : null,
      });
      return Response.json(answer);
    }),
  );
}

function listPages(paths: Readonly<Record<string, string>>) {
  const entries = Object.entries(paths);
  setPageListCache({
    pages: new Set(entries.map(([docName]) => docName)),
    folderPaths: new Set(),
    pagesBySlug: new Map(),
    documentIndex: documentIndexOf(
      new Map(entries.map(([docName, path]) => [docName, storedDocumentPath(path)])),
      true,
    ),
  });
}

beforeEach(() => {
  requests = [];
  setBrowserBrainId(BRAIN_ID);
  vi.stubGlobal('window', { location: new URL('http://local/') });
  listPages({ a: 'a.md', 'notes/a': 'notes/a.md' });
});

afterEach(() => {
  setBrowserBrainId(null);
  __resetPageListCacheForTests();
  vi.unstubAllGlobals();
});

const DOC_ID = '00000000-0000-4000-8000-0000000000d1';

describe('link graph client', () => {
  test('reads the link graph through the brain API, centred on the document path', async () => {
    serve({
      nodes: [
        {
          key: 'n1',
          kind: 'document',
          target: 'notes/a.md',
          id: DOC_ID,
          path: 'notes/a.md',
          title: 'A',
          anchor: null,
          cluster: 'c',
          category: null,
          tags: ['t'],
          managed: false,
        },
        { key: 'n2', kind: 'missing_document', target: 'notes/gone' },
        { key: 'n3', kind: 'folder', target: 'notes', path: 'notes' },
        { key: 'n4', kind: 'external', url: 'https://example.com', title: 'Example' },
      ],
      links: [
        { from: 'n1', to: 'n2' },
        { from: 'n1', to: 'n4' },
      ],
      truncated: false,
    });
    expect(await readLinkGraph({ path: 'notes/a.md', degrees: 1 })).toEqual({
      nodes: [
        {
          kind: 'doc',
          linkKind: 'document',
          id: 'n1',
          label: 'A',
          docName: 'notes/a',
          path: 'notes/a.md',
          anchor: null,
          cluster: 'c',
          category: null,
          tags: ['t'],
          managed: false,
        },
        {
          kind: 'doc',
          linkKind: 'missing_document',
          id: 'n2',
          label: 'notes/gone',
          docName: 'notes/gone',
          anchor: null,
        },
        {
          kind: 'doc',
          linkKind: 'folder',
          id: 'n3',
          label: 'notes',
          docName: 'notes',
          anchor: null,
        },
        { kind: 'external', id: 'n4', label: 'Example', url: 'https://example.com' },
      ],
      links: [
        { source: 'n1', target: 'n2' },
        { source: 'n1', target: 'n4' },
      ],
      truncated: false,
    });
    expect(requests).toEqual([
      {
        method: 'GET',
        path: `/v1/brains/${BRAIN_ID}/links/graph`,
        query: `?${new URLSearchParams({ path: 'notes/a.md', degrees: '1' })}`,
        body: null,
      },
    ]);
  });

  test('names a document by the path the brain lists for it', async () => {
    listPages({ guide: 'guide.mdx' });
    serve({ items: [], unindexedDocuments: [], unindexedDocumentCount: 0 });
    await listBacklinks('guide');
    serve({ items: [] });
    await listForwardLinks('guide');
    expect(requests.map(({ path, query }) => `${path}${query}`)).toEqual([
      `/v1/brains/${BRAIN_ID}/links/backlinks?path=guide.mdx&limit=100`,
      `/v1/brains/${BRAIN_ID}/links/forward?path=guide.mdx&limit=100`,
    ]);
  });

  test.each([
    ['a local same-stem owner', 'foo.mdx', 'foo.mdx'],
    ['a Cloud page whose name ends in .md', 'beta.md', 'beta.md.md'],
  ])(
    'asks for %s at its listed path, never its name plus an extension',
    async (_case, docName, path) => {
      listPages({ [docName]: path });
      serve({ items: [], unindexedDocuments: [], unindexedDocumentCount: 0 });
      await listBacklinks(docName);
      serve({ counts: {} });
      await countBacklinks([docName]);
      expect(requests.map(({ query, body }) => body ?? query)).toEqual([
        `?${new URLSearchParams({ path, limit: '100' })}`,
        { paths: [path] },
      ]);
    },
  );

  test('asks for no links of a page the brain does not list', async () => {
    serve({ items: [] });
    await expect(listForwardLinks('notes/gone')).rejects.toThrow();
    expect(requests).toEqual([]);
  });

  test('counts backlinks by path and answers by document name, leaving out what the server left out', async () => {
    serve({ counts: { 'notes/a.md': 3 } });
    const counts = await countBacklinks(['notes/a', 'notes/gone']);
    expect([...counts]).toEqual([['notes/a', 3]]);
    expect(requests).toEqual([
      {
        method: 'QUERY',
        path: `/v1/brains/${BRAIN_ID}/links/backlink-counts`,
        query: '',
        body: { paths: ['notes/a.md'] },
      },
    ]);
  });

  test('reads every page of the backlinks, passing each nextCursor back', async () => {
    const asked: { cursor: string | null; limit: string | null }[] = [];
    const backlink = (name: string) => ({
      id: `doc_${name.padStart(26, '0')}`,
      path: `${name}.md`,
      title: name,
      anchor: null,
    });
    const unindexed = { unindexedDocuments: [], unindexedDocumentCount: 0 };
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL) => {
        const url = new URL(String(input), 'http://local');
        const cursor = url.searchParams.get('cursor');
        asked.push({ cursor, limit: url.searchParams.get('limit') });
        return Response.json(
          cursor === null
            ? { items: [backlink('b')], nextCursor: 'after-b', ...unindexed }
            : { items: [backlink('c')], nextCursor: null, ...unindexed },
        );
      }),
    );
    expect(await listBacklinks('a')).toEqual({
      items: [backlink('b'), backlink('c')],
      nextCursor: null,
      ...unindexed,
    });
    expect(asked).toEqual([
      { cursor: null, limit: '100' },
      { cursor: 'after-b', limit: '100' },
    ]);
  });

  test('keeps the assets the first forward-links page carries', async () => {
    const link = (target: string) => ({
      kind: 'missing_document',
      target,
      anchor: null,
    });
    const assets = [
      {
        kind: 'missing',
        target: 'img/gone.png',
        reason: 'no_such_asset',
        references: [{ role: 'image', line: 3, column: 0 }],
      },
    ];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL) =>
        Response.json(
          new URL(String(input), 'http://local').searchParams.get('cursor') === null
            ? { items: [link('b')], nextCursor: 'after-b', assets }
            : { items: [link('c')], nextCursor: null },
        ),
      ),
    );
    expect(await listForwardLinks('a')).toEqual({
      items: [link('b'), link('c')],
      nextCursor: null,
      assets,
    });
  });

  test.each([
    ['backlinks without items', () => listBacklinks('a'), { backlinks: [] }, 'items'],
    ['backlink counts without counts', () => countBacklinks(['a']), {}, 'counts'],
    ['forward links without items', () => listForwardLinks('a'), { assets: [] }, 'items'],
    ['a graph without nodes', () => readLinkGraph(null), { links: [] }, 'nodes'],
    ['a graph without links', () => readLinkGraph(null), { nodes: [] }, 'links'],
    ['tags without items', () => listTags(), { tags: [] }, 'items'],
    [
      'tagged documents without items',
      () => listTaggedDocuments('x'),
      { nextCursor: null },
      'items',
    ],
  ])(
    '%s fails the read and names the field it could not read',
    async (_name, read, answer, field) => {
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
      serve(answer);
      await expect(read()).rejects.toThrow(
        "This version of OpenKnowledge cannot read the server's answer. Reload the page to get the latest version.",
      );
      expect(warn).toHaveBeenCalledWith(
        '[links] public API response this build cannot read',
        expect.objectContaining({ status: null, fields: [field] }),
      );
      warn.mockRestore();
    },
  );
});
