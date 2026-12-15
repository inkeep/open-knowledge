import { randomUUID } from 'node:crypto';
import {
  LinkIndexBuildingError,
  setRuntimeLoggerFactory,
} from '@inkeep/openknowledge-server/storage-runtime';
import { afterEach, beforeEach, expect, test } from 'vitest';
import * as Y from 'yjs';
import type { LinkGraphReads } from '../../../server/src/link-graph-reads.ts';
import type { NamePage } from '../../../server/src/link-list-keyset.ts';
import {
  createStoredLinkGraph,
  type LinkTablesReader,
  type SynchronousRead,
} from '../../../server/src/stored-link-graph.ts';
import { ARCHIVE_OFF } from '../archive/archive-mode.ts';
import { type BrainStorageBundle, createBrainStorageProviders } from '../brain-storage.ts';
import { applyMigrationBundle } from '../db/migration-bundle.ts';
import { migrations } from '../db/migrations.generated.ts';
import { type NodeBrainDb, openNodeSqliteDb } from '../db/open.ts';
import { HeadMirrorProjection } from '../search-projection.ts';
import { runLinkTablesBackfill } from './backfill.ts';
import { runLinkResolveQueue } from './queue.ts';
import { openLinkRenameWindow, readWhenLinkTablesReady } from './readiness.ts';
import { linkTablesReader, storedLinkReads } from './reads.ts';

const attribution = { actor: 'agent-links', session: 'link-reads-test', summary: undefined };
const CHUNK_PAGES = 2;

let clock: number;
let db: NodeBrainDb;
let brainId: string;
let storage: BrainStorageBundle;
let releaseLease: () => Promise<void>;

beforeEach(async ({ onTestFinished }) => {
  clock = 1_800_000_000_000;
  const quiet = () => {};
  const runtimeLoggers = setRuntimeLoggerFactory(() => ({
    error: quiet,
    debug: quiet,
    warn: quiet,
    info: quiet,
  }));
  onTestFinished(() => {
    setRuntimeLoggerFactory(runtimeLoggers);
  });
  db = openNodeSqliteDb(':memory:', { now: () => clock });
  await applyMigrationBundle(db, migrations);
  brainId = randomUUID();
  storage = await createBrainStorageProviders({
    archive: ARCHIVE_OFF,
    db,
    brainId,
    holderId: randomUUID(),
    persistedSearch: true,
    heartbeatIntervalMs: false,
    headMirrorTrailingMs: 1,
  });
  const lease = await storage.lease.acquire();
  releaseLease = () => lease.release();
});

afterEach(async () => {
  await storage.collaborationPersistence.drain?.(5000);
  await releaseLease();
  db.close();
});

async function createPage(name: string, text: string, suffix: '.md' | '.mdx' = '.md') {
  const source = new Y.Doc();
  source.getText('source').insert(0, text);
  const created = await storage.docRegistry.createSeeded(
    name,
    suffix,
    attribution,
    Y.encodeStateAsUpdate(source),
  );
  source.destroy();
  if (!created.ok) throw new Error(`creating ${name} failed: ${JSON.stringify(created)}`);
  return created.id;
}

async function settle(passes = 20): Promise<void> {
  for (let pass = 0; pass < passes; pass++) {
    clock += 60_000;
    await db.query('UPDATE search_jobs SET available_at = 0');
    await new HeadMirrorProjection(db).alarm();
    if ((await db.query('SELECT 1 FROM search_jobs LIMIT 1')).rowCount > 0) continue;
    if (!(await runLinkTablesBackfill(db, { budgetMs: 0 })).settled) continue;
    if ((await runLinkResolveQueue(db)).settled) return;
  }
  throw new Error('the link tables did not settle');
}

async function renameDeleteAndRecreate(): Promise<void> {
  const renamed = await storage.docRegistry.rename?.({
    scope: 'doc',
    from: 'a',
    to: 'f',
    attribution,
  });
  if (!renamed?.ok) throw new Error('renaming a failed');
  const deleted = await storage.docRegistry.delete?.({ scope: 'doc', name: 'c', attribution });
  if (!deleted?.ok) throw new Error('deleting c failed');
  await createPage('a', '# New A\n\nStill [[missing]].\n');
  await settle();
}

function smallChunks(reader: LinkTablesReader): LinkTablesReader {
  return {
    ...reader,
    graphChunk: (afterDocId) => reader.graphChunk(afterDocId, CHUNK_PAGES),
    deadLinkChunk: (afterDocId, sourceNames) =>
      reader.deadLinkChunk(afterDocId, sourceNames, CHUNK_PAGES),
  };
}

function graphChangingOnFirstPause() {
  let pauses = 0;
  return createStoredLinkGraph({
    read: <T>(read: (reader: LinkTablesReader) => SynchronousRead<T>) =>
      readWhenLinkTablesReady(db, (tx) => read(smallChunks(linkTablesReader(tx, brainId)))),
    pause: async () => {
      pauses++;
      if (pauses === 1) await renameDeleteAndRecreate();
    },
  });
}

async function seedPages(): Promise<void> {
  await createPage('a', '# A\n\nTo [[b]], [[c]], [[missing]] and [Site](https://example.com).\n');
  await createPage('b', '# B\n\nTo [[c]] and [[d]].\n');
  await createPage('c', '# C\n\nBack to [[a]].\n');
  await createPage('d', '# D\n\nBack to [[a]] and [[missing]].\n');
  await settle();
}

type GraphNodes = Awaited<ReturnType<LinkGraphReads['graph']>>['nodes'];

function resolvedClusters(nodes: GraphNodes): [string, string | null][] {
  return nodes.flatMap((node) =>
    node.kind === 'document' ? [[node.target, node.cluster] as [string, string | null]] : [],
  );
}

function nodeSummary(node: GraphNodes[number]): [string, string] {
  if (node.kind === 'external') return [node.key, node.title];
  if (node.kind === 'folder') return [node.key, `folder ${node.path}`];
  return [node.key, node.kind === 'document' ? node.title : 'missing'];
}

test('a stored graph groups pages by YAML cluster values with inline comments', async () => {
  const pages = {
    'tide-survey': '---\ncluster: Coast # survey notes\n---\n\n# Tide Survey\n\n[[tide-table]]\n',
    'tide-table':
      '---\ncluster: Coast # tide notes\n---\n\n# Tide Table\n\n[[beacon]] and [[buoy]] and [[delta]]\n',
    beacon: '---\ncluster: "Coast # 1" # beacon notes\n---\n\n# Beacon\n',
    buoy: "---\ncluster: 'Coast # 2' # buoy notes\n---\n\n# Buoy\n",
    delta: '---\ncluster: Coast\n---\n\n# Delta\n',
  };
  for (const [name, markdown] of Object.entries(pages)) {
    await createPage(name, markdown);
  }
  await settle();

  const reads = createStoredLinkGraph(storedLinkReads(db, brainId));
  const { nodes } = await reads.graph({});
  const clusters = Object.fromEntries(resolvedClusters(nodes));

  expect(clusters).toEqual({
    'tide-survey': 'Coast',
    'tide-table': 'Coast',
    beacon: 'Coast # 1',
    buoy: 'Coast # 2',
    delta: 'Coast',
  });
});

test('a stored graph distinguishes inline cluster text from YAML quoting and comments', async () => {
  await createPage('annotated', "---\ncluster: 'Sailor''s #2' # note\n---\n\n[[literal]]\n");
  await createPage('literal', "---\ncluster: 'Sailor''s #2'\n---\n");
  await createPage('plain', "---\ncluster: Sailor's#2 # note\n---\n");
  await createPage('ungrouped', '---\ncluster: # note\n---\n');
  await settle();

  const { nodes } = await createStoredLinkGraph(storedLinkReads(db, brainId)).graph({});
  const clusters = resolvedClusters(nodes);
  expect(Object.fromEntries(clusters)).toEqual({
    annotated: "Sailor's #2",
    literal: "Sailor's #2",
    plain: "Sailor's#2",
    ungrouped: null,
  });
});

test('a stored graph groups numeric, anchored and tagged cluster values without their comments', async () => {
  await createPage('first-quarter', '---\ncluster: 2024 # q1\n---\n\n[[second-quarter]]\n');
  await createPage('second-quarter', '---\ncluster: 2024 # q2\n---\n');
  await createPage('year', '---\ncluster: 2024\n---\n');
  await createPage('anchored', '---\ncluster: &coast Coast # note\n---\n');
  await createPage('tagged', '---\ncluster: !!str Coast # note\n---\n');
  await createPage('plain', '---\ncluster: Coast\n---\n');
  await settle();

  const { nodes } = await createStoredLinkGraph(storedLinkReads(db, brainId)).graph({});
  const clusters = resolvedClusters(nodes);
  expect(Object.fromEntries(clusters)).toEqual({
    'first-quarter': '2024',
    'second-quarter': '2024',
    year: '2024',
    anchored: 'Coast',
    tagged: 'Coast',
    plain: 'Coast',
  });
});

test('a stored graph groups numeric, boolean and null cluster values by the value Properties shows', async () => {
  await createPage('signed', '---\ncluster: +2024 # q3\n---\n\n[[year]]\n');
  await createPage('year', '---\ncluster: 2024\n---\n');
  await createPage('hex', '---\ncluster: 0x10 # note\n---\n');
  await createPage('sixteen', '---\ncluster: 16\n---\n');
  await createPage('quoted-hex', '---\ncluster: "0x10"\n---\n');
  await createPage('capitalized', '---\ncluster: True # flag\n---\n');
  await createPage('lowercase', '---\ncluster: true\n---\n');
  await createPage('unassigned', '---\ncluster: null # unassigned\n---\n');
  await createPage('quoted-null', '---\ncluster: "null"\n---\n');
  await settle();

  const { nodes } = await createStoredLinkGraph(storedLinkReads(db, brainId)).graph({});
  const clusters = resolvedClusters(nodes);
  expect(Object.fromEntries(clusters)).toEqual({
    signed: '2024',
    year: '2024',
    hex: '16',
    sixteen: '16',
    'quoted-hex': '0x10',
    capitalized: 'true',
    lowercase: 'true',
    unassigned: null,
    'quoted-null': 'null',
  });
});

test('a whole graph read across chunks stays well formed when pages are renamed, deleted and recreated between chunks', async () => {
  await seedPages();
  const graph = await graphChangingOnFirstPause().graph({});
  const keys = graph.nodes.map((node) => node.key);
  expect(new Set(keys).size).toBe(keys.length);
  expect(graph.links.every((link) => keys.includes(link.from) && keys.includes(link.to))).toBe(
    true,
  );
  expect(graph.nodes.map(nodeSummary)).toEqual([
    ['a', 'A'],
    ['b', 'B'],
    ['c', 'missing'],
    ['d', 'D'],
    ['external:https://example.com', 'Site'],
    ['missing', 'missing'],
  ]);
  expect(
    graph.links
      .map((link) => `${link.from} -> ${link.to}`)
      .sort((left, right) => left.localeCompare(right)),
  ).toEqual([
    'a -> b',
    'a -> c',
    'a -> external:https://example.com',
    'a -> missing',
    'b -> c',
    'b -> d',
    'd -> a',
    'd -> missing',
  ]);
});

test('a dead link read across chunks lists each target and each source once when pages change between chunks', async () => {
  await seedPages();
  const { items: deadLinks } = await graphChangingOnFirstPause().deadLinks(undefined);
  const targets = deadLinks.map((entry) => entry.target);
  expect(new Set(targets).size).toBe(targets.length);
  for (const entry of deadLinks) {
    const sources = entry.sources.map((source) => source.path);
    expect(new Set(sources).size).toBe(sources.length);
  }
  expect(deadLinks).toEqual([
    {
      target: 'missing',
      sources: [
        { id: expect.stringMatching(/^doc_/), path: 'a.md', title: 'A' },
        { id: expect.stringMatching(/^doc_/), path: 'd.md', title: 'D' },
      ],
    },
  ]);
});

const PAST_ONE_CHUNK = 501;

test.each([
  { read: 'whole graph', run: (links: LinkGraphReads) => links.graph({}) },
  { read: 'dead link', run: (links: LinkGraphReads) => links.deadLinks(undefined) },
])(
  'a $read read refuses as building when a rename window opens between its chunks',
  async ({ run }) => {
    for (let index = 0; index < PAST_ONE_CHUNK; index++)
      await createPage(`p-${index}`, `# P ${index}\n\nTo [[gone-${index}]].\n`);
    await settle(200);
    const source = storedLinkReads(db, brainId);
    let pauses = 0;
    const links = createStoredLinkGraph({
      read: source.read,
      pause: async () => {
        pauses++;
        if (pauses === 1)
          await db.transaction((tx) => openLinkRenameWindow(tx, 'mid-read rename', clock));
      },
    });
    const refusal = await run(links).then(
      () => undefined,
      (error: unknown) => error,
    );
    expect(pauses).toBe(1);
    expect(refusal).toBeInstanceOf(LinkIndexBuildingError);
    expect((refusal as LinkIndexBuildingError).building).toEqual({
      reason: 'index_building',
      retryAfterSeconds: 2,
    });
  },
  60_000,
);

test('a neighborhood read across its degree reads stays well formed when pages are renamed, deleted and recreated between them', async () => {
  await seedPages();
  const graph = await graphChangingOnFirstPause().graph({ docName: 'a', degrees: 2 });
  const keys = graph.nodes.map((node) => node.key);
  expect(new Set(keys).size).toBe(keys.length);
  expect(graph.links.every((link) => keys.includes(link.from) && keys.includes(link.to))).toBe(
    true,
  );
  expect(graph.nodes.map(nodeSummary)).toEqual([
    ['a', 'A'],
    ['b', 'B'],
    ['c', 'C'],
    ['d', 'D'],
    ['external:https://example.com', 'Site'],
    ['f', 'A'],
    ['missing', 'missing'],
  ]);
  expect(
    graph.links
      .map((link) => `${link.from} -> ${link.to}`)
      .sort((left, right) => left.localeCompare(right)),
  ).toEqual([
    'a -> b',
    'a -> c',
    'a -> external:https://example.com',
    'a -> missing',
    'b -> c',
    'b -> d',
    'd -> a',
    'd -> missing',
    'f -> b',
    'f -> c',
    'f -> external:https://example.com',
    'f -> missing',
  ]);
});

test('backlinks, orphans and tagged documents read a page at a time after a path, and tags after a name, in byte order', async () => {
  await createPage('hub', '# Hub\n');
  for (const name of ['beta', 'Zeta', 'alpha', 'gamma'])
    await createPage(name, `---\ntags: [shared, shared/${name}]\n---\n# ${name}\n\nTo [[hub]].\n`);
  await createPage('lonely-a', '# Lonely A\n');
  await createPage('Lonely-b', '# Lonely B\n');
  await createPage('note', '---\ntags: [drafts]\n---\n# Note\n\nTo [[target]].\n');
  await createPage('note-draft', '---\ntags: [drafts]\n---\n# Draft\n\nTo [[target]].\n');
  await createPage('target', '# Target\n\nTo [[hub]].\n');
  await settle();
  const reads = createStoredLinkGraph(storedLinkReads(db, brainId));
  const walk = async (read: (page: NamePage) => Promise<string[]>) => {
    const pages: string[][] = [];
    let position: NamePage['position'];
    for (;;) {
      const names = await read({ position, limit: 2 });
      expect(names.length).toBeLessThanOrEqual(3);
      pages.push(names.slice(0, 2));
      const last = names[1];
      if (names.length <= 2 || last === undefined) return pages;
      position = { after: last };
    }
  };
  expect(
    await walk(async (page) =>
      (await reads.backlinksPage('hub', page)).items.map((row) => row.name),
    ),
  ).toEqual([['Zeta.md', 'alpha.md'], ['beta.md', 'gamma.md'], ['target.md']]);
  expect(
    await walk(async (page) =>
      (await reads.backlinksPage('target', page)).items.map((row) => row.name),
    ),
  ).toEqual([['note-draft.md', 'note.md']]);
  expect(
    await walk(async (page) =>
      (await reads.orphansPage('both', page)).items.map((row) => row.name),
    ),
  ).toEqual([['Lonely-b.md', 'lonely-a.md']]);
  expect(
    await walk(async (page) => (await reads.tagsPage(page)).items.map((tag) => tag.name)),
  ).toEqual([
    ['drafts', 'shared'],
    ['shared/Zeta', 'shared/alpha'],
    ['shared/beta', 'shared/gamma'],
  ]);
  expect((await reads.tagsPage({ limit: 1 })).items).toEqual([
    { name: 'drafts', count: 2, isLeaf: true },
    { name: 'shared', count: 4, isLeaf: false },
  ]);
  expect(
    await walk(async (page) =>
      (await reads.taggedDocumentsPage('shared', page)).items.map((row) => row.name),
    ),
  ).toEqual([
    ['Zeta.md', 'alpha.md'],
    ['beta.md', 'gamma.md'],
  ]);
  expect(
    await walk(async (page) =>
      (await reads.taggedDocumentsPage('drafts', page)).items.map((row) => row.name),
    ),
  ).toEqual([['note-draft.md', 'note.md']]);
});

test('a page renamed from .md to .mdx moves to its new path in backlink order once the link tables settle', async () => {
  await createPage('target', '# Target\n');
  await createPage('a', '# A\n\nTo [[target]].\n');
  await createPage('a.md', '# A dot md\n\nTo [[target]].\n');
  await settle();
  const reads = createStoredLinkGraph(storedLinkReads(db, brainId));
  const backlinks = async () =>
    (await reads.backlinksPage('target', { limit: 10 })).items.map((row) => row.name);
  expect(await backlinks()).toEqual(['a.md', 'a.md.md']);

  const renamed = await storage.docRegistry.rename?.({
    scope: 'doc',
    from: 'a',
    to: 'a',
    suffix: '.mdx',
    attribution,
  });
  if (!renamed?.ok) throw new Error(`renaming a failed: ${JSON.stringify(renamed)}`);
  await settle();

  expect(await backlinks()).toEqual(['a.md.md', 'a.mdx']);
});

test('a page after a path too long for the cursor finds it by its prefix, and refuses once it is gone', async () => {
  const long = `notes/${'x'.repeat(300)}`;
  await createPage('hub', '# Hub\n');
  for (const name of ['alpha', long, `${long}-tail`, 'zulu'])
    await createPage(name, `# Page\n\nTo [[hub]].\n`);
  await settle();
  const reads = createStoredLinkGraph(storedLinkReads(db, brainId));
  const prefix = long.slice(0, 120);
  const sources = async (isLast: (path: string) => boolean) =>
    (await reads.backlinksPage('hub', { limit: 10, position: { prefix, isLast } })).items.map(
      (row) => row.name,
    );
  expect(await sources((path) => path === `${long}-tail.md`)).toEqual([`${long}.md`, 'zulu.md']);
  await expect(sources((path) => path === `${long}-gone.md`)).rejects.toThrow(
    'List again from the first page.',
  );
});

test('hubs read the ranking a page at a time after a count and name', async () => {
  await seedPages();
  const reads = createStoredLinkGraph(storedLinkReads(db, brainId));
  const ranked = async (limit: number, after?: { count: number; docName: string }) =>
    (await reads.hubs(limit, after)).items.map(({ target, count }) => [target, count]);
  expect(await ranked(10)).toEqual([
    ['a', 2],
    ['c', 2],
    ['missing', 2],
    ['b', 1],
    ['d', 1],
  ]);
  expect(await ranked(2)).toEqual([
    ['a', 2],
    ['c', 2],
  ]);
  expect(await ranked(2, { count: 2, docName: 'c' })).toEqual([
    ['missing', 2],
    ['b', 1],
  ]);
  expect(await ranked(2, { count: 1, docName: 'b' })).toEqual([['d', 1]]);
  expect(await ranked(2, { count: 3, docName: 'zzz' })).toEqual([
    ['a', 2],
    ['c', 2],
  ]);
});

test('hubs keep ties in byte order a page at a time, and find a long boundary name by its prefix', async () => {
  const long = `notes/${'x'.repeat(300)}`;
  for (const name of ['Zeta', 'alpha', long]) await createPage(name, `# ${name}\n`);
  await createPage('r1', `# R1\n\nTo [[Zeta]], [[alpha]] and [[${long}]].\n`);
  await settle();
  const reads = createStoredLinkGraph(storedLinkReads(db, brainId));
  const names = async (limit: number, after?: Parameters<typeof reads.hubs>[1]) =>
    (await reads.hubs(limit, after)).items.map(({ target }) => target);
  expect(await names(10)).toEqual(['Zeta', 'alpha', long]);
  expect(await names(1, { count: 1, docName: 'Zeta' })).toEqual(['alpha']);
  expect(
    await names(5, { count: 1, prefix: long.slice(0, 100), isLast: (name) => name === long }),
  ).toEqual([]);
  expect(await names(5, { count: 1, prefix: 'Ze', isLast: (name) => name === 'Zeta' })).toEqual([
    'alpha',
    long,
  ]);
  await expect(
    names(5, { count: 1, prefix: 'Ze', isLast: (name) => name === 'Zebra' }),
  ).rejects.toThrow('List again from the first page.');
});

test('backlink counts for repeated and respelled names answer every key with one grouped count', async () => {
  await seedPages();
  const requested = [
    ...Array.from({ length: 500 }, () => 'a'),
    'A',
    ' a',
    'missing',
    'nowhere',
    'c',
  ];
  const statements: string[] = [];
  const counts = await readWhenLinkTablesReady(db, (tx) =>
    linkTablesReader(
      {
        query: (text, params) => {
          if (text.includes('lg_edge')) statements.push(text);
          return tx.query(text, params);
        },
        nested: (body) => tx.nested(body),
        wrote: (entity) => tx.wrote(entity),
      },
      brainId,
    ).backlinkCounts(requested),
  );
  expect(counts).toEqual({ a: 2, A: 0, ' a': 0, missing: 2, nowhere: 0, c: 2 });
  expect(statements).toHaveLength(1);
});

test('backlink counts answer both spellings of one page and count a skill reference that links its own skill once', async () => {
  await createPage('cafe\u0301', '# Cafe\n');
  await createPage('menu', '# Menu\n\nSee [[caf\u00e9]].\n');
  await createPage('.agents/skills/demo/SKILL', '# Demo\n');
  await createPage(
    '.agents/skills/demo/references/guide',
    '# Guide\n\nBack to [[.agents/skills/demo/SKILL]].\n',
  );
  await createPage('notes', '# Notes\n\nUses [[.agents/skills/demo/SKILL]].\n');
  await settle();
  const counts = await readWhenLinkTablesReady(db, (tx) =>
    linkTablesReader(tx, brainId).backlinkCounts([
      'cafe\u0301',
      'caf\u00e9',
      '.agents/skills/demo/SKILL',
    ]),
  );
  expect(counts).toEqual({
    'cafe\u0301': 1,
    'caf\u00e9': 1,
    '.agents/skills/demo/SKILL': 2,
  });
});

test('external body links appear in Outgoing on their source page and in its neighbour’s graph', async () => {
  await createPage('index', '[Source](source.md)\n');
  await createPage(
    'source',
    [
      '---',
      'homepage: https://example.org/metadata',
      '---',
      'https://example.org/typed done. See <http://example.org/angle>.',
      '',
      '[Citation][ref], [collapsed][] and [shortcut]. Again: [Citation][ref].',
      '',
      '[inline](https://example.org/inline) and [[https://example.org/wiki|Wiki]].',
      '',
      'An example: `https://example.org/code`.',
      '',
      '[ref]: https://example.org/full',
      '[collapsed]: https://example.org/collapsed',
      '[shortcut]: https://example.org/shortcut',
      '[unused]: https://example.org/unused',
      '',
    ].join('\n'),
  );
  await settle();

  const reads = createStoredLinkGraph(storedLinkReads(db, brainId));
  const fromIndex = await reads.forwardLinks('index');
  expect(fromIndex.items).toMatchObject([
    { kind: 'document', target: 'source', path: 'source.md' },
  ]);

  const urls = [
    'http://example.org/angle',
    'https://example.org/collapsed',
    'https://example.org/full',
    'https://example.org/inline',
    'https://example.org/shortcut',
    'https://example.org/typed',
    'https://example.org/wiki',
  ];
  const outgoing = await reads.forwardLinks('source');
  expect.soft(outgoing.items).toMatchObject(urls.map((url) => ({ kind: 'external', url })));

  const graph = await reads.graph({ docName: 'index', degrees: 2 });
  const externalNodes = graph.nodes.filter((node) => node.kind === 'external');
  expect.soft(externalNodes.map((node) => node.url).sort()).toEqual(urls);
  for (const node of externalNodes) {
    expect(graph.links).toContainEqual({ from: 'source', to: node.key });
  }
});

test('external body links missing from a previously built index are recovered without a page edit', async () => {
  const control = 'https://example.org/control';
  const missing = 'https://example.org/citation';
  const markdown = `# Atlas\n\n[Control](${control}) and ${missing}\n`;
  await createPage('atlas', markdown);
  await settle();
  const before = await storage.collaborationPersistence.readStoredHead('atlas');
  expect(before).toMatchObject({ ok: true, content: markdown });

  await db.transaction((tx) => {
    tx.query("UPDATE lg_state SET value = '9.3' WHERE key = 'built_version'");
    tx.query('DELETE FROM lg_ext WHERE url = ?', [missing]);
  });
  expect((await db.query('SELECT url FROM lg_ext')).rows).toEqual([{ url: control }]);

  await settle();
  const reads = createStoredLinkGraph(storedLinkReads(db, brainId));
  const outgoing = await reads.forwardLinks('atlas');
  expect(await storage.collaborationPersistence.readStoredHead('atlas')).toEqual(before);
  expect(outgoing.items).toMatchObject([
    { kind: 'external', url: missing },
    { kind: 'external', url: control },
  ]);
});

test('a stored graph recovers cluster names from a previously built index without a page edit', async () => {
  await createPage('survey', '---\ncluster: Coast # note\n---\n\n# Survey\n\n[[beacon]]\n');
  await createPage('beacon', '---\ncluster: "Coast # note"\n---\n\n# Beacon\n');
  await settle();

  const oldMetadata = JSON.stringify({ cluster: 'Coast # note' });
  await db.transaction((tx) => {
    tx.query("UPDATE lg_state SET value = '9.4' WHERE key = 'built_version'");
    tx.query("UPDATE lg_doc SET meta = ? WHERE name IN ('survey', 'beacon')", [oldMetadata]);
  });
  const marker = await db.query("SELECT value FROM lg_state WHERE key = 'built_version'");
  expect(marker.rows).toEqual([{ value: '9.4' }]);
  const legacy = await db.query('SELECT name FROM lg_doc WHERE meta = ? ORDER BY name', [
    oldMetadata,
  ]);
  expect(legacy.rows).toEqual([{ name: 'beacon' }, { name: 'survey' }]);

  await settle();
  const { nodes } = await createStoredLinkGraph(storedLinkReads(db, brainId)).graph({});
  const clusters = resolvedClusters(nodes);
  expect(Object.fromEntries(clusters)).toEqual({
    beacon: 'Coast # note',
    survey: 'Coast',
  });
});

test('external body links use the HTTP destination of a www literal in prose', async () => {
  await createPage('manual', 'Read www.example.org/manual.\n');
  await settle();

  const reads = createStoredLinkGraph(storedLinkReads(db, brainId));
  const outgoing = await reads.forwardLinks('manual');
  expect(outgoing.items).toMatchObject([
    { kind: 'external', url: 'http://www.example.org/manual' },
  ]);
});

test('external body links keep the named destination and exclude unlinked prose and images', async () => {
  await createPage(
    'manual',
    [
      '[Manual](https://example.org/manual) and https://example.org/manual',
      '',
      'After undo: https\\://example.org/plain',
      '',
      '![Diagram](https://example.org/diagram.png) and ![Logo][logo]',
      '',
      '[logo]: https://example.org/logo.png',
    ].join('\n'),
  );
  await settle();

  const reads = createStoredLinkGraph(storedLinkReads(db, brainId));
  const outgoing = await reads.forwardLinks('manual');
  expect(outgoing.items).toEqual([
    { kind: 'external', url: 'https://example.org/manual', title: 'Manual' },
  ]);
});

test('external body links follow rendered prose across inline and block components', async () => {
  await createPage(
    'contexts',
    [
      '<Callout title="Note">See https://example.org/inline</Callout>',
      '',
      '<Callout title="Note">',
      '',
      'See https://example.org/block',
      '',
      '</Callout>',
      '',
      '<Card href={"https://example.org/card"} title="https://example.org/title" />',
      '',
      'An opening `{` before https://example.org/prose and a closing `}`.',
    ].join('\n'),
  );
  await settle();

  const reads = createStoredLinkGraph(storedLinkReads(db, brainId));
  const outgoing = await reads.forwardLinks('contexts');
  expect(outgoing.items).toMatchObject([
    { kind: 'external', url: 'https://example.org/block' },
    { kind: 'external', url: 'https://example.org/prose' },
  ]);
});

test('external body links retain the last label for a repeated reference on one page', async () => {
  await createPage('notes', '[Early][site]\n\n[Late][site]\n\n[site]: https://example.org/notes\n');
  await settle();

  const reads = createStoredLinkGraph(storedLinkReads(db, brainId));
  expect((await reads.forwardLinks('notes')).items).toEqual([
    { kind: 'external', url: 'https://example.org/notes', title: 'Late' },
  ]);
});

test('external body links keep the web destination of a referenced link around an image', async () => {
  await createPage(
    'status',
    [
      '[![Build status](https://example.org/badge.svg)][ci] and ![Logo](https://example.org/logo.png)',
      '',
      '[ci]: https://ci.example.org/build',
    ].join('\n'),
  );
  await settle();

  const reads = createStoredLinkGraph(storedLinkReads(db, brainId));
  expect((await reads.forwardLinks('status')).items).toMatchObject([
    { kind: 'external', url: 'https://ci.example.org/build', title: 'Build status' },
  ]);
});

test('external body links include a used reference whose definition escapes its scheme', async () => {
  await createPage(
    'guide',
    '[Guide][ref] and https\\://example.org/plain\n\n[ref]: https\\://example.org/guide\n',
  );
  await settle();

  const reads = createStoredLinkGraph(storedLinkReads(db, brainId));
  expect((await reads.forwardLinks('guide')).items).toEqual([
    { kind: 'external', url: 'https://example.org/guide', title: 'Guide' },
  ]);
});

test('external body links retain the last label for adjacent references to one URL', async () => {
  await createPage(
    'adjacent',
    '[Early][a][Late][b]\n\n[a]: https://example.org/notes\n[b]: https://example.org/notes\n',
  );
  await settle();

  const reads = createStoredLinkGraph(storedLinkReads(db, brainId));
  expect((await reads.forwardLinks('adjacent')).items).toEqual([
    { kind: 'external', url: 'https://example.org/notes', title: 'Late' },
  ]);
});

test('external body links retain the last label when an image link and a text link reuse one reference', async () => {
  await createPage(
    'badges',
    '[![Build](https://example.org/badge.svg)][ci][Logs][ci]\n\n[ci]: https://ci.example.org/build\n',
  );
  await settle();

  const reads = createStoredLinkGraph(storedLinkReads(db, brainId));
  expect((await reads.forwardLinks('badges')).items).toEqual([
    { kind: 'external', url: 'https://ci.example.org/build', title: 'Logs' },
  ]);
});

test('external body links separate the words of a link label around a hard break as a soft break does', async () => {
  await createPage('soft', '[Release\nnotes][ref]\n\n[ref]: https://example.org/notes\n');
  await createPage('backslash', '[Release\\\nnotes][ref]\n\n[ref]: https://example.org/notes\n');
  await createPage('spaces', '[Release  \nnotes][ref]\n\n[ref]: https://example.org/notes\n');
  await settle();

  const reads = createStoredLinkGraph(storedLinkReads(db, brainId));
  const soft = (await reads.forwardLinks('soft')).items;
  expect(soft).toEqual([
    {
      kind: 'external',
      url: 'https://example.org/notes',
      title: expect.stringMatching(/^Release\s+notes$/),
    },
  ]);
  expect((await reads.forwardLinks('backslash')).items).toEqual(soft);
  expect((await reads.forwardLinks('spaces')).items).toEqual(soft);
});

test('external body links include a wrapped use of a reference whose definition escapes its scheme', async () => {
  await createPage(
    'wrapped',
    [
      'See [Install',
      'guide][ref] here and ![Logo][logo].',
      '',
      '[ref]: https\\://example.org/guide',
      '[logo]: https\\://example.org/logo.png',
      '[unused]: https\\://example.org/unused',
    ].join('\n'),
  );
  await settle();

  const reads = createStoredLinkGraph(storedLinkReads(db, brainId));
  expect((await reads.forwardLinks('wrapped')).items).toEqual([
    {
      kind: 'external',
      url: 'https://example.org/guide',
      title: expect.stringMatching(/^Install\s+guide$/),
    },
  ]);
});

test('external body links include a list-continuation use of a reference whose definition escapes its scheme', async () => {
  await createPage(
    'continued',
    '- item\n\n    [Install guide][ref]\n\n[ref]: https\\://example.org/guide\n',
  );
  await settle();

  const reads = createStoredLinkGraph(storedLinkReads(db, brainId));
  expect((await reads.forwardLinks('continued')).items).toEqual([
    { kind: 'external', url: 'https://example.org/guide', title: 'Install guide' },
  ]);
});

test('a link to a folder with trailing slashes reads as the folder, and a target with a long run of slashes inside reads as missing without stalling', async () => {
  const slashRun = `a${'/'.repeat(200_000)}b`;
  await createPage('guides/setup', '# Setup\n');
  await createPage('hub', `# Hub\n\nSee [[guides//]] and [[${slashRun}]].\n`);
  await settle();

  const reads = createStoredLinkGraph(storedLinkReads(db, brainId));
  const { items } = await reads.forwardLinks('hub');

  expect(items).toEqual([
    expect.objectContaining({ kind: 'missing_document', target: slashRun }),
    expect.objectContaining({ kind: 'folder', path: 'guides' }),
  ]);
}, 15_000);

test('forward links and dead links agree on a source whose stored links went stale', async () => {
  await createPage('present', '# Present\n');
  await createPage('gone', '# Gone\n');
  await createPage('hub', '# Hub\n\nSee [[present]], [[gone]] and [[later]].\n');
  await createPage('later', '# Later\n');
  await settle();
  await db.query("UPDATE lg_edge SET target_id = NULL WHERE target = 'later'");
  await db.query(
    "UPDATE lg_edge SET target_id = (SELECT max(id) + 1000 FROM lg_doc) WHERE target = 'gone'",
  );

  const reads = createStoredLinkGraph(storedLinkReads(db, brainId));
  const forward = (await reads.forwardLinks('hub')).items.map((row) => [
    row.kind,
    'target' in row ? row.target : row.url,
  ]);
  const dead = (await reads.deadLinks(['hub'])).items.map((row) => row.target).sort();

  expect(forward).toEqual([
    ['missing_document', 'gone'],
    ['missing_document', 'later'],
    ['document', 'present'],
  ]);
  expect(dead).toEqual(['gone', 'later']);
});

test('an .mdx document is named by its .mdx path, and a tag read answers each document by its own ID', async () => {
  const notes = await createPage('notes', '---\ntags: [topic]\n---\n# Notes\n', '.mdx');
  await createPage('index', '# Index\n\nSee [[notes]].\n');
  await settle();

  const reads = createStoredLinkGraph(storedLinkReads(db, brainId));
  expect((await reads.forwardLinks('index')).items).toEqual([
    expect.objectContaining({
      kind: 'document',
      target: 'notes',
      id: notes,
      path: 'notes.mdx',
    }),
  ]);
  expect((await reads.taggedDocuments('topic')).items).toEqual([
    expect.objectContaining({ id: notes, path: 'notes.mdx', matchingTags: ['topic'] }),
  ]);
});
