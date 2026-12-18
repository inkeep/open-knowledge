import { createHash } from 'node:crypto';
import { storedDocumentPath } from '@inkeep/openknowledge-core/document-path';
import { createPublicApiClient } from '@inkeep/openknowledge-core/public-api';
import { LINK_GRAPH_MAX_NODES } from '@inkeep/openknowledge-core/schemas/api';
import { expect, test, vi } from 'vitest';
import { asCli } from './connection-type.test-helper.ts';
import type { LinkGraphReads } from './link-graph-reads.ts';
import { keysetRowsOf } from './link-list-keyset.ts';
import { createBrainLinkGraphPublicApi } from './public-api/link-graph.ts';
import {
  createStoredLinkGraph,
  type GraphChunk,
  type LinkTablesReader,
  type NeighborChunk,
  type StoredGraphExternal,
  type SynchronousRead,
  type UnindexedDocuments,
} from './stored-link-graph.ts';

const TARGETS = 9_999;
const SITE = 'https://example.com';
const target = (index: number) => `t-${String(index).padStart(5, '0')}.md`;
const leaf = (index: number) => `leaf-${String(index).padStart(5, '0')}.md`;
const ID_ALPHABET = '0123456789abcdefghjkmnpqrstvwxyz';
const docIdOf = (name: string) =>
  `doc_0${[...createHash('sha256').update(name).digest().subarray(0, 25)]
    .map((byte) => ID_ALPHABET[byte % ID_ALPHABET.length])
    .join('')}`;
const pageFact = (name: string, title: string) => ({
  name,
  title,
  meta: null,
  docId: docIdOf(name),
  path: name,
});

function linkCorpus(
  forward: ReadonlyMap<string, readonly string[]>,
  externals: readonly StoredGraphExternal[],
) {
  const inbound = new Map<string, string[]>();
  for (const [source, targets] of forward) {
    for (const name of targets) {
      const sources = inbound.get(name) ?? [];
      sources.push(source);
      inbound.set(name, sources);
    }
  }
  const reads: { readonly docs?: readonly string[]; readonly urls?: readonly string[] }[] = [];
  let pauses = 0;
  const reader: LinkTablesReader = {
    docNeighbors: (docs): NeighborChunk => {
      reads.push({ docs });
      const documentPaths = new Set(docs);
      return {
        pages: docs.map((name) => pageFact(name, name.toUpperCase())),
        edges: docs.flatMap((source) =>
          (forward.get(source) ?? []).map((to) => ({ source, target: to, anchor: null })),
        ),
        externals: externals
          .filter(({ source }) => documentPaths.has(source))
          .map(({ source, url }) => ({ source, url })),
        inbound: docs.flatMap((to) =>
          (inbound.get(to) ?? []).map((source) => ({ source, target: to, anchor: null })),
        ),
        bundles: new Map(),
      };
    },
    urlSources: (urls): StoredGraphExternal[] => {
      reads.push({ urls });
      const requested = new Set(urls);
      return externals.filter(({ url }) => requested.has(url));
    },
    backlinks: unserved,
    backlinkCounts: unserved,
    unindexedDocuments: unserved,
    forwardLinks: unserved,
    graphChunk: unserved,
    graphFolders: unserved,
    deadLinkChunk: unserved,
    hubs: unserved,
    orphans: unserved,
    tags: unserved,
    taggedDocuments: unserved,
    backlinksPage: unserved,
    orphansPage: unserved,
    tagsPage: unserved,
    taggedDocumentsPage: unserved,
  };
  const links = createStoredLinkGraph({
    read: async <T>(read: (reader: LinkTablesReader) => SynchronousRead<T>) => read(reader),
    pause: async () => {
      pauses += 1;
    },
  });
  return { links, reads, pauses: () => pauses };
}

function starCorpus() {
  const forward = new Map<string, string[]>([
    ['hub.md', Array.from({ length: TARGETS }, (_, index) => target(index))],
  ]);
  for (let index = 0; index < TARGETS; index++) forward.set(target(index), [leaf(index)]);
  return linkCorpus(forward, [
    { source: 'hub.md', url: SITE, label: 'Site' },
    { source: target(0), url: SITE, label: 'Other' },
  ]);
}

function resolveMarkdownPath(path: string) {
  if (!path.endsWith('.md')) return { ok: false as const, reason: 'not-found' as const };
  return { ok: true as const, id: docIdOf(path), path: storedDocumentPath(path) };
}

const markdownPaths = new Map<string, string>();

const markdownRegistry = {
  resolvePath: (path: string) => {
    const resolved = resolveMarkdownPath(path);
    if (resolved.ok) markdownPaths.set(resolved.id, path);
    return resolved;
  },
  pathForId: (id: string) => markdownPaths.get(id),
};

function graphClient(links: LinkGraphReads) {
  const handler = createBrainLinkGraphPublicApi({
    projectId: 'local',
    links,
    registry: markdownRegistry,
    authorize: async () => ({
      outcome: 'resolved',
      context: { workspaceId: 'local', actor: { kind: 'principal', id: 'local' } },
    }),
  });
  return createPublicApiClient({
    connection: { connectionType: 'cli' },
    origin: 'https://project.example',
    validation: 'full',
    fetch: (url, init) => handler(new Request(url, asCli(init))),
  });
}

function externalLinks(sources: readonly string[], count: number): StoredGraphExternal[] {
  return sources.flatMap((source, offset) =>
    Array.from({ length: Math.floor((count + offset) / sources.length) }, (_, index) => ({
      source,
      url: `${SITE}/${source}/${String(index).padStart(4, '0')}`,
      label: null,
    })),
  );
}

function gatedGraphSource() {
  const calls: string[] = [];
  let reads = 0;
  let gate: Promise<void> = Promise.resolve();
  let release = () => {};
  let failure: Error | undefined;
  let titleSuffix = '';
  let pauseGate: Promise<void> = Promise.resolve();
  let releasePause = () => {};
  let paused = Promise.withResolvers<void>();
  const page = (name: string) => pageFact(name, `${name.toUpperCase()}${titleSuffix}`);
  const reader: LinkTablesReader = {
    graphChunk: (after): GraphChunk => {
      calls.push(`graphChunk:${after}`);
      if (after === 0)
        return {
          targetPages: [],
          folderTargets: [],
          pages: [
            { id: 1, fact: page('a') },
            { id: 2, fact: page('b') },
          ],
          edges: [{ sourceId: 1, target: 'b', anchor: 'intro' }],
          externals: [],
          cursor: 2,
          done: false,
        };
      return {
        targetPages: [],
        folderTargets: [],
        pages: [{ id: 3, fact: page('c') }],
        edges: [],
        externals: [{ sourceId: 3, url: SITE, label: 'Site' }],
        cursor: 3,
        done: true,
      };
    },
    docNeighbors: (docs): NeighborChunk => {
      calls.push(`docNeighbors:${docs.join(',')}`);
      return {
        pages: docs.map(page),
        edges: docs.includes('a') ? [{ source: 'a', target: 'b', anchor: 'intro' }] : [],
        externals: [],
        inbound: docs.includes('b') ? [{ source: 'a', target: 'b', anchor: 'intro' }] : [],
        bundles: new Map(),
      };
    },
    urlSources: unserved,
    graphFolders: unserved,
    backlinks: unserved,
    backlinkCounts: unserved,
    unindexedDocuments: unserved,
    forwardLinks: unserved,
    deadLinkChunk: unserved,
    hubs: unserved,
    orphans: unserved,
    tags: unserved,
    taggedDocuments: unserved,
    backlinksPage: unserved,
    orphansPage: unserved,
    tagsPage: unserved,
    taggedDocumentsPage: unserved,
  };
  const links = createStoredLinkGraph({
    read: async <T>(read: (reader: LinkTablesReader) => SynchronousRead<T>) => {
      reads += 1;
      await gate;
      const planted = failure;
      failure = undefined;
      if (planted !== undefined) throw planted;
      return read(reader);
    },
    pause: async () => {
      paused.resolve();
      await pauseGate;
    },
  });
  return {
    links,
    calls,
    reads: () => reads,
    hold: () => {
      const held = Promise.withResolvers<void>();
      gate = held.promise;
      release = held.resolve;
    },
    release: () => release(),
    failOnce: (error: Error) => {
      failure = error;
    },
    holdPause: () => {
      const held = Promise.withResolvers<void>();
      pauseGate = held.promise;
      releasePause = held.resolve;
      paused = Promise.withResolvers<void>();
    },
    paused: () => paused.promise,
    releasePause: () => releasePause(),
    retitle: (suffix: string) => {
      titleSuffix = suffix;
    },
  };
}

function unserved(): never {
  throw new Error('this stored link read is not served by the star corpus');
}

test('a neighborhood walk stops discovering once it holds one node more than the graph cap and reads the rest in bounded chunks', async () => {
  const corpus = starCorpus();
  const graph = await corpus.links.graph({ documentPath: 'hub.md', degrees: 2 });
  const keys = graph.nodes.map((node) => node.key);
  expect(keys.length).toBe(10_001);
  expect(new Set(keys).size).toBe(keys.length);
  expect(keys.filter((key) => key.startsWith('leaf-'))).toEqual([]);
  expect(graph.links.every((link) => keys.includes(link.from) && keys.includes(link.to))).toBe(
    true,
  );
  expect(graph.links.length).toBe(TARGETS + 2);
  expect(graph.nodes.find((node) => node.key === `external:${SITE}`)).toEqual({
    key: `external:${SITE}`,
    kind: 'external',
    url: SITE,
    title: 'Site',
  });
  expect(graph.nodes.find((node) => node.key === target(7))).toEqual({
    key: target(7),
    kind: 'document',
    target: target(7),
    id: docIdOf(target(7)),
    path: target(7),
    title: target(7).toUpperCase(),
    anchor: null,
    category: null,
    cluster: null,
    tags: [],
    managed: false,
  });
  const chunkSizes = corpus.reads.map((read) => (read.docs ?? read.urls ?? []).length);
  expect(Math.max(...chunkSizes)).toBe(500);
  expect(corpus.reads.length).toBe(22);
  expect(corpus.pauses()).toBe(22);
});

test('the public API marks a capped neighborhood truncated', async () => {
  const api = graphClient(starCorpus().links);
  const graph = await api.brains.links.graph.get({
    brainId: 'local',
    path: 'hub.md',
    degrees: 2,
  });
  expect(graph.truncated).toBe(true);
  expect(graph.nodes).toHaveLength(10_000);
  const kept = new Set(graph.nodes.map((node) => node.key));
  expect(graph.links.every((link) => kept.has(link.from) && kept.has(link.to))).toBe(true);
});

test.each([
  { center: 'z-center.md', neighbors: ['a-near.md', 'b-near.md', 'c-near.md'] },
  { center: 'a-center.md', neighbors: ['b-near.md', 'c-near.md', 'z-near.md'] },
])(
  'a truncated graph around $center retains its center and nearer pages',
  async ({ center, neighbors }) => {
    const forward = new Map([[center, neighbors]]);
    const api = graphClient(linkCorpus(forward, externalLinks(neighbors, 10_200)).links);
    const graph = await api.brains.links.graph.get({
      brainId: 'local',
      path: center,
      degrees: 2,
    });
    expect(graph.truncated).toBe(true);
    expect(graph.nodes).toHaveLength(LINK_GRAPH_MAX_NODES);
    expect(graph.nodes.some((node) => node.kind === 'external')).toBe(true);
    const kept = new Set(graph.nodes.map((node) => node.key));
    expect([center, ...neighbors].filter((name) => !kept.has(name))).toEqual([]);
    expect(graph.links.filter((link) => link.from === center)).toHaveLength(neighbors.length);
  },
);

test('the same corpus keeps the same capped neighborhood when storage returns ties in a different order', async () => {
  const center = 'd-center.md';
  const spokes = ['a-one.md', 'a-two.md', 'a-three.md'];
  const siblings = ['b-sibling.md', 'c-sibling.md', 'e-sibling.md'];
  const forward = new Map([[center, spokes]]);
  const externals = externalLinks(spokes, LINK_GRAPH_MAX_NODES - spokes.length - 2);
  const sharedUrl = `${SITE}/a-one.md/0000`;

  async function keptNodes(sourceOrder: readonly string[]) {
    const sources = sourceOrder.map((source) => ({ source, url: sharedUrl, label: null }));
    const api = graphClient(linkCorpus(forward, [...externals, ...sources]).links);
    const focus = { brainId: 'local', path: center };
    const nearer = await api.brains.links.graph.get({ ...focus, degrees: 2 });
    expect(nearer.nodes).toHaveLength(LINK_GRAPH_MAX_NODES - 1);
    expect(nearer.truncated).toBe(false);
    const graph = await api.brains.links.graph.get({ ...focus, degrees: 3 });
    expect(graph.nodes).toHaveLength(LINK_GRAPH_MAX_NODES);
    expect(graph.truncated).toBe(true);
    return new Set(graph.nodes.map((node) => node.key));
  }

  const forwardOrder = await keptNodes(siblings);
  const reverseOrder = await keptNodes(siblings.toReversed());
  expect({
    forwardOnly: [...forwardOrder].filter((id) => !reverseOrder.has(id)),
    reverseOnly: [...reverseOrder].filter((id) => !forwardOrder.has(id)),
  }).toEqual({ forwardOnly: [], reverseOnly: [] });
  expect(siblings.filter((id) => forwardOrder.has(id))).toHaveLength(1);
});

test('a truncated neighborhood retains a nearer page named like a URL node', async () => {
  const center = 'b-center.md';
  const spoke = 'b-spoke.md';
  const page = 'external:.md';
  const forward = new Map([
    [center, [spoke, page]],
    [spoke, Array.from({ length: LINK_GRAPH_MAX_NODES - 2 }, (_, index) => `a-${index}.md`)],
  ]);
  const api = graphClient(linkCorpus(forward, []).links);
  const graph = await api.brains.links.graph.get({
    brainId: 'local',
    path: center,
    degrees: 2,
  });
  expect(graph.truncated).toBe(true);
  expect(graph.nodes).toHaveLength(LINK_GRAPH_MAX_NODES);
  expect(graph.nodes.find(({ key }) => key === page)).toMatchObject({
    kind: 'document',
    target: page,
    path: page,
  });
  expect(graph.links).toContainEqual({ from: center, to: page });
});

test('reordering an earlier frontier across batches keeps the same capped neighborhood', async () => {
  const center = 'hub.md';
  const nearer = Array.from({ length: LINK_GRAPH_MAX_NODES - 2 }, (_, index) => target(index));
  const leaves = new Map([
    [target(0), 'a-first-leaf.md'],
    [target(nearer.length - 1), 'a-last-leaf.md'],
  ]);

  async function keptNodes(order: readonly string[]) {
    const forward = new Map(
      order.map((name) => {
        const child = leaves.get(name);
        return [name, child === undefined ? [center] : [center, child]];
      }),
    );
    const api = graphClient(linkCorpus(forward, []).links);
    const graph = await api.brains.links.graph.get({
      brainId: 'local',
      path: center,
      degrees: 2,
    });
    expect(graph.truncated).toBe(true);
    expect(graph.nodes).toHaveLength(LINK_GRAPH_MAX_NODES);
    const kept = new Set(graph.nodes.map(({ key }) => key));
    expect([center, ...nearer].filter((name) => !kept.has(name))).toEqual([]);
    expect([...leaves.values()].filter((name) => kept.has(name))).toHaveLength(1);
    return kept;
  }

  expect(await keptNodes(nearer.toReversed())).toEqual(await keptNodes(nearer));
});

test('whole-graph requests made during a read share the one read after it', async () => {
  const source = gatedGraphSource();
  const solo = await source.links.graph({});
  expect(source.reads()).toBe(2);
  expect(solo.nodes.map((node) => node.key)).toEqual(['a', 'b', 'c', `external:${SITE}`]);
  source.hold();
  const answers = Promise.all([
    source.links.graph({}),
    source.links.graph({}),
    source.links.graph({}),
    source.links.graph({}),
  ]);
  source.release();
  const [first, ...rest] = await answers;
  expect(source.reads()).toBe(6);
  expect(first).toEqual(solo);
  for (const answer of rest) expect(answer).toEqual(solo);
  expect(new Set(rest).size).toBe(1);
  expect(rest[0]).not.toBe(first);
});

test('a whole-graph request made during a read gets a read that starts after it', async () => {
  const source = gatedGraphSource();
  source.holdPause();
  const earlier = source.links.graph({});
  await source.paused();
  source.retitle(' edited');
  const later = source.links.graph({});
  source.releasePause();
  const label = (graph: Awaited<typeof later>, key: string) => {
    const node = graph.nodes.find((candidate) => candidate.key === key);
    return node !== undefined && 'title' in node ? node.title : undefined;
  };
  expect(label(await earlier, 'a')).toBe('A');
  expect(label(await later, 'a')).toBe('A edited');
});

test('a whole-graph read after the shared one settled reads the source again', async () => {
  const source = gatedGraphSource();
  await source.links.graph({});
  expect(source.reads()).toBe(2);
  await source.links.graph({});
  expect(source.reads()).toBe(4);
});

test('a rejected whole-graph read is not reused by the requests made during it', async () => {
  const source = gatedGraphSource();
  const failure = new Error('stored link read failed');
  source.hold();
  source.failOnce(failure);
  const first = source.links.graph({});
  const during = [source.links.graph({}), source.links.graph({})];
  source.release();
  await expect(first).rejects.toBe(failure);
  for (const call of during)
    expect((await call).nodes.map((node) => node.key)).toEqual(['a', 'b', 'c', `external:${SITE}`]);
  expect(source.reads()).toBe(3);
  const next = await source.links.graph({});
  expect(source.reads()).toBe(5);
  expect(next.nodes.map((node) => node.key)).toEqual(['a', 'b', 'c', `external:${SITE}`]);
});

test('a neighborhood read is not joined to an in-flight whole-graph read', async () => {
  const source = gatedGraphSource();
  source.hold();
  const whole = source.links.graph({});
  const around = source.links.graph({ documentPath: 'a', degrees: 1 });
  source.release();
  const [wholeAnswer, aroundAnswer] = await Promise.all([whole, around]);
  expect(wholeAnswer.nodes.map((node) => node.key)).toEqual(['a', 'b', 'c', `external:${SITE}`]);
  expect(aroundAnswer.nodes.map((node) => node.key)).toEqual(['a', 'b']);
  expect(aroundAnswer.links).toEqual([{ from: 'a', to: 'b' }]);
  expect(source.calls.filter((call) => call.startsWith('docNeighbors:'))).toEqual([
    'docNeighbors:a',
    'docNeighbors:b',
  ]);
});

test('a mirrored page that cannot be read refuses forward links with a retryable 503, as the local engine does', async () => {
  const reader: LinkTablesReader = {
    forwardLinks: () => ({
      pages: [pageFact('notes.md', 'Notes')],
      answer: [{ kind: 'doc' as const, target: 'notes.md', anchor: null, snippet: 'See notes.' }],
    }),
    backlinks: unserved,
    backlinkCounts: unserved,
    unindexedDocuments: unserved,
    docNeighbors: unserved,
    urlSources: unserved,
    graphChunk: unserved,
    graphFolders: unserved,
    deadLinkChunk: unserved,
    hubs: unserved,
    orphans: unserved,
    tags: unserved,
    taggedDocuments: unserved,
    backlinksPage: unserved,
    orphansPage: unserved,
    tagsPage: unserved,
    taggedDocumentsPage: unserved,
  };
  const links = createStoredLinkGraph(
    {
      read: async <T>(read: (reader: LinkTablesReader) => SynchronousRead<T>) => read(reader),
      pause: async () => {},
    },
    {
      mirroredMarkdown: async () => {
        throw new Error('the mirrored head manifest is corrupt');
      },
      inventory: unserved,
      idOf: unserved,
    },
  );
  const handler = createBrainLinkGraphPublicApi({
    projectId: 'local',
    links,
    registry: markdownRegistry,
    authorize: vi.fn(async () => ({
      outcome: 'resolved' as const,
      context: { workspaceId: 'local', actor: { kind: 'principal' as const, id: 'local' } },
    })),
  });
  const response = await handler(
    new Request('https://project.example/v1/brains/local/links/forward?path=trip.md', {
      headers: { 'openknowledge-connection-type': 'cli' },
    }),
  );
  expect({
    status: response.status,
    retryAfter: response.headers.has('retry-after'),
    message: ((await response.json()) as { message?: string }).message,
  }).toEqual({ status: 503, retryAfter: true, message: 'Link index could not read a document.' });
});

function unindexedCorpus(unindexed: UnindexedDocuments) {
  const backlinks = () => ({
    pages: [pageFact('notes/a.md', 'A')],
    answer: [{ source: 'notes/a.md', anchor: null, snippet: null }],
  });
  const reader: LinkTablesReader = {
    backlinks,
    backlinkCounts: unserved,
    unindexedDocuments: () => unindexed,
    forwardLinks: unserved,
    docNeighbors: unserved,
    urlSources: unserved,
    graphChunk: unserved,
    graphFolders: unserved,
    deadLinkChunk: unserved,
    hubs: unserved,
    orphans: unserved,
    tags: unserved,
    taggedDocuments: unserved,
    backlinksPage: backlinks,
    orphansPage: unserved,
    tagsPage: unserved,
    taggedDocumentsPage: unserved,
  };
  return createStoredLinkGraph({
    read: async <T>(read: (reader: LinkTablesReader) => SynchronousRead<T>) => read(reader),
    pause: async () => {},
  });
}

const parkedDocuments = (count: number) =>
  Array.from({ length: count }, (_, index) => {
    const name = `parked-${String(index).padStart(2, '0')}.md`;
    return { docId: docIdOf(name), path: name };
  });

test.each([
  { case: 'no parked page', pages: [], total: 0 },
  { case: 'every parked page named', pages: parkedDocuments(3), total: 3 },
  { case: 'more parked pages than the answer names', pages: parkedDocuments(20), total: 25 },
])(
  'a backlinks answer with $case carries exactly its unindexed fields',
  async ({ pages, total }) => {
    const api = graphClient(unindexedCorpus({ pages, total }));
    expect(await api.brains.links.backlinks.list({ brainId: 'local', path: 'notes/b.md' })).toEqual(
      {
        items: [{ id: docIdOf('notes/a.md'), path: 'notes/a.md', title: 'A', anchor: null }],
        nextCursor: null,
        unindexedDocuments: pages.map(({ docId, path }) => ({ id: docId, path })),
        unindexedDocumentCount: total,
      },
    );
  },
);

function corpusWithUnlistedRows(names: readonly string[], unlisted: ReadonlySet<string>) {
  const faced = <Row>(rows: readonly string[], row: (name: string) => Row) => ({
    pages: rows.filter((name) => !unlisted.has(name)).map((name) => pageFact(name, name)),
    answer: rows.map(row),
  });
  const reader: LinkTablesReader = {
    backlinksPage: (_target, page) =>
      faced(
        keysetRowsOf(names, (name) => name, page),
        (source) => ({
          source,
          anchor: null,
          snippet: null,
        }),
      ),
    orphansPage: (_mode, page) =>
      faced(
        keysetRowsOf(names, (name) => name, page),
        (name) => name,
      ),
    taggedDocumentsPage: (tag, page) =>
      faced(
        keysetRowsOf(names, (name) => name, page),
        (documentPath) => ({
          documentPath,
          matchingTags: [tag],
        }),
      ),
    unindexedDocuments: () => ({ pages: [], total: 0 }),
    backlinks: unserved,
    backlinkCounts: unserved,
    forwardLinks: unserved,
    docNeighbors: unserved,
    urlSources: unserved,
    graphChunk: unserved,
    graphFolders: unserved,
    deadLinkChunk: unserved,
    hubs: unserved,
    orphans: unserved,
    tags: unserved,
    taggedDocuments: unserved,
    tagsPage: unserved,
  };
  return createStoredLinkGraph({
    read: async <T>(read: (reader: LinkTablesReader) => SynchronousRead<T>) => read(reader),
    pause: async () => {},
  });
}

test.each([
  { list: 'backlinks', limit: 100 },
  { list: 'backlinks', limit: 37 },
  { list: 'orphans', limit: 100 },
  { list: 'tagged documents', limit: 100 },
] as const)(
  'the $list count at limit $limit leaves out the rows with no page, as every page does',
  async ({ list, limit }) => {
    const names = Array.from(
      { length: 1_201 },
      (_, index) => `doc-${String(index).padStart(4, '0')}.md`,
    );
    const unlisted = new Set(names.filter((_, index) => index % 100 === 0));
    const api = graphClient(corpusWithUnlistedRows(names, unlisted));
    const read = (cursor: string | undefined) => {
      const paging = { brainId: 'local', limit, includeTotalCount: true, cursor };
      if (list === 'backlinks')
        return api.brains.links.backlinks.list({ ...paging, path: 'hub.md' });
      if (list === 'orphans') return api.brains.links.orphans.list(paging);
      return api.brains.tags.documents.list({ ...paging, name: 'guides' });
    };
    const counts: (number | undefined)[] = [];
    const listed: string[] = [];
    let cursor: string | undefined;
    do {
      const page = await read(cursor);
      counts.push(page.totalCount);
      listed.push(...page.items.map((item) => item.path));
      cursor = page.nextCursor ?? undefined;
    } while (cursor !== undefined);
    expect(listed).toHaveLength(1_201 - 13);
    expect(listed.some((path) => unlisted.has(path))).toBe(false);
    expect(counts).toEqual(counts.map(() => 1_201 - 13));
  },
);
