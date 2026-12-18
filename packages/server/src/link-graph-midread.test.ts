import { expect, test } from 'vitest';
import {
  createStoredLinkGraph,
  type GraphChunk,
  type LinkTablesReader,
  type StoredLinkReads,
} from './stored-link-graph.ts';

type LogEntry =
  | { readonly kind: 'chunk'; readonly after: GraphChunk['cursor'] }
  | { readonly kind: 'write' };

const page = (name: string) => ({
  name,
  title: name.toUpperCase(),
  meta: null,
  docId: `ref:${name}`,
  path: `${name}.md`,
});

const IDS = { a: 1, b: 2, c: 3, d: 4 } as const;
const windowPage = (name: keyof typeof IDS) => ({ id: IDS[name], fact: page(name) });

const CHUNKS: readonly GraphChunk[] = [
  {
    targetPages: [],
    folderTargets: [],
    pages: [windowPage('a'), windowPage('b')],
    edges: [
      { sourceId: IDS.a, target: 'b', anchor: null },
      { sourceId: IDS.b, target: 'c', anchor: null },
    ],
    externals: [],
    cursor: 2,
    done: false,
  },
  {
    targetPages: [],
    folderTargets: [],
    pages: [windowPage('c')],
    edges: [],
    externals: [],
    cursor: 3,
    done: false,
  },
  {
    targetPages: [],
    folderTargets: [],
    pages: [windowPage('d')],
    edges: [{ sourceId: IDS.d, target: 'a', anchor: null }],
    externals: [],
    cursor: 4,
    done: true,
  },
];

const EXPECTED_GRAPH = {
  nodes: ['a', 'b', 'c', 'd'].map((name) => ({
    key: name,
    kind: 'document',
    target: name,
    id: `ref:${name}`,
    path: `${name}.md`,
    title: name.toUpperCase(),
    anchor: null,
    cluster: null,
    category: null,
    tags: [],
    managed: false,
  })),
  links: [
    { from: 'a', to: 'b' },
    { from: 'b', to: 'c' },
    { from: 'd', to: 'a' },
  ],
  truncated: false,
};

function loggedSource(pause: () => Promise<void>) {
  const log: LogEntry[] = [];
  const unserved = (): never => {
    throw new Error('this stored link read is not served by the fake source');
  };
  const reader: LinkTablesReader = {
    backlinks: unserved,
    backlinkCounts: unserved,
    unindexedDocuments: unserved,
    forwardLinks: unserved,
    docNeighbors: unserved,
    urlSources: unserved,
    graphFolders: unserved,
    graphChunk: (afterDocId) => {
      log.push({ kind: 'chunk', after: afterDocId });
      const chunk = CHUNKS[[0, ...CHUNKS.map((served) => served.cursor)].indexOf(afterDocId)];
      if (chunk === undefined) throw new Error(`no chunk after doc id ${afterDocId}`);
      return chunk;
    },
    deadLinkChunk: unserved,
    hubs: unserved,
    orphans: unserved,
    tags: unserved,
    taggedDocuments: unserved,
  };
  const source: StoredLinkReads = { read: async (read) => read(reader), pause };
  return { log, reads: createStoredLinkGraph(source) };
}

async function graphWithEditorScheduled(pause: () => Promise<void>) {
  const { log, reads } = loggedSource(pause);
  const editor = new Promise<void>((resolve) =>
    setTimeout(() => {
      log.push({ kind: 'write' });
      resolve();
    }, 0),
  );
  const graph = await reads.graph({});
  await editor;
  return { log, graph };
}

test('a microtask pause between chunks never lets a timer-scheduled editor in', async () => {
  const { log, graph } = await graphWithEditorScheduled(() => Promise.resolve());
  expect(log).toEqual([
    { kind: 'chunk', after: 0 },
    { kind: 'chunk', after: 2 },
    { kind: 'chunk', after: 3 },
    { kind: 'write' },
  ]);
  expect(graph).toEqual(EXPECTED_GRAPH);
});

test('a timer pause between chunks lets a timer-scheduled editor write between the first two chunks', async () => {
  const { log, graph } = await graphWithEditorScheduled(
    () => new Promise((resolve) => setTimeout(resolve, 0)),
  );
  expect(log).toEqual([
    { kind: 'chunk', after: 0 },
    { kind: 'write' },
    { kind: 'chunk', after: 2 },
    { kind: 'chunk', after: 3 },
  ]);
  expect(graph).toEqual(EXPECTED_GRAPH);
});
