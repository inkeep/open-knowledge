import { randomUUID } from 'node:crypto';
import type { DocumentPath } from '@inkeep/openknowledge-core/document-path';
import { storedDocumentPath } from '@inkeep/openknowledge-core/document-path';
import { createPublicApiClient } from '@inkeep/openknowledge-core/public-api';
import {
  LinkIndexBuildingError,
  setRuntimeLoggerFactory,
} from '@inkeep/openknowledge-server/storage-runtime';
import { afterEach, beforeEach, expect, test } from 'vitest';
import * as Y from 'yjs';
import { linkGraphBacklinks } from '../../../server/src/bash/exec-backlinks.ts';
import { asCli } from '../../../server/src/connection-type.test-helper.ts';
import type { LinkGraphReads } from '../../../server/src/link-graph-reads.ts';
import type { NamePage } from '../../../server/src/link-list-keyset.ts';
import { computeOrphanHints } from '../../../server/src/orphan-hints.ts';
import { createBrainLinkGraphPublicApi } from '../../../server/src/public-api/link-graph.ts';
import {
  createStoredLinkGraph,
  type LinkTablesReader,
  type SynchronousRead,
} from '../../../server/src/stored-link-graph.ts';
import { createWriteAdvisoryGate } from '../../../server/src/write-advisory-gate.ts';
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

async function createPage(path: DocumentPath, text: string) {
  const source = new Y.Doc();
  source.getText('source').insert(0, text);
  const created = await storage.docRegistry.createSeeded(
    path,
    attribution,
    Y.encodeStateAsUpdate(source),
  );
  source.destroy();
  if (!created.ok) throw new Error(`creating ${path} failed: ${JSON.stringify(created)}`);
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
    from: storedDocumentPath('a.md'),
    to: storedDocumentPath('f.md'),
    attribution,
  });
  if (!renamed?.ok) throw new Error('renaming a failed');
  const deleted = await storage.docRegistry.delete?.({
    scope: 'doc',
    path: storedDocumentPath('c.md'),
    attribution,
  });
  if (!deleted?.ok) throw new Error('deleting c failed');
  await createPage(storedDocumentPath('a.md'), '# New A\n\nStill [[missing]].\n');
  await settle();
}

function smallChunks(reader: Required<LinkTablesReader>): LinkTablesReader {
  return {
    ...reader,
    graphChunk: (afterDocId) => reader.graphChunk(afterDocId, CHUNK_PAGES),
    deadLinkChunk: (afterDocId, sourceNames) =>
      reader.deadLinkChunk(afterDocId, sourceNames, CHUNK_PAGES),
    orphanCountChunk: (mode, after) => reader.orphanCountChunk(mode, after, CHUNK_PAGES),
  };
}

function graphChangingOnPause(change: () => Promise<void>) {
  let pauses = 0;
  return createStoredLinkGraph({
    read: <T>(read: (reader: LinkTablesReader) => SynchronousRead<T>) =>
      readWhenLinkTablesReady(db, (tx) => read(smallChunks(linkTablesReader(tx, brainId)))),
    pause: async () => {
      pauses++;
      if (pauses === 1) await change();
    },
  });
}

async function renamePage(from: string, to: string): Promise<void> {
  const renamed = await storage.docRegistry.rename?.({
    scope: 'doc',
    from: storedDocumentPath(from),
    to: storedDocumentPath(to),
    attribution,
  });
  if (!renamed?.ok) throw new Error(`renaming ${from} failed`);
  await settle();
}

function graphChangingOnFirstPause() {
  return graphChangingOnPause(renameDeleteAndRecreate);
}

async function seedPages(): Promise<void> {
  await createPage(
    storedDocumentPath('a.md'),
    '# A\n\nTo [[b]], [[c]], [[missing]] and [Site](https://example.com).\n',
  );
  await createPage(storedDocumentPath('b.md'), '# B\n\nTo [[c]] and [[d]].\n');
  await createPage(storedDocumentPath('c.md'), '# C\n\nBack to [[a]].\n');
  await createPage(storedDocumentPath('d.md'), '# D\n\nBack to [[a]] and [[missing]].\n');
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
    await createPage(storedDocumentPath(`${name}.md`), markdown);
  }
  await settle();

  const reads = createStoredLinkGraph(storedLinkReads(db, brainId));
  const { nodes } = await reads.graph({});
  const clusters = Object.fromEntries(resolvedClusters(nodes));

  expect(clusters).toEqual({
    'tide-survey.md': 'Coast',
    'tide-table.md': 'Coast',
    'beacon.md': 'Coast # 1',
    'buoy.md': 'Coast # 2',
    'delta.md': 'Coast',
  });
});

test('a stored graph distinguishes inline cluster text from YAML quoting and comments', async () => {
  await createPage(
    storedDocumentPath('annotated.md'),
    "---\ncluster: 'Sailor''s #2' # note\n---\n\n[[literal]]\n",
  );
  await createPage(storedDocumentPath('literal.md'), "---\ncluster: 'Sailor''s #2'\n---\n");
  await createPage(storedDocumentPath('plain.md'), "---\ncluster: Sailor's#2 # note\n---\n");
  await createPage(storedDocumentPath('ungrouped.md'), '---\ncluster: # note\n---\n');
  await settle();

  const { nodes } = await createStoredLinkGraph(storedLinkReads(db, brainId)).graph({});
  const clusters = resolvedClusters(nodes);
  expect(Object.fromEntries(clusters)).toEqual({
    'annotated.md': "Sailor's #2",
    'literal.md': "Sailor's #2",
    'plain.md': "Sailor's#2",
    'ungrouped.md': null,
  });
});

test('a stored graph groups numeric, anchored and tagged cluster values without their comments', async () => {
  await createPage(
    storedDocumentPath('first-quarter.md'),
    '---\ncluster: 2024 # q1\n---\n\n[[second-quarter]]\n',
  );
  await createPage(storedDocumentPath('second-quarter.md'), '---\ncluster: 2024 # q2\n---\n');
  await createPage(storedDocumentPath('year.md'), '---\ncluster: 2024\n---\n');
  await createPage(storedDocumentPath('anchored.md'), '---\ncluster: &coast Coast # note\n---\n');
  await createPage(storedDocumentPath('tagged.md'), '---\ncluster: !!str Coast # note\n---\n');
  await createPage(storedDocumentPath('plain.md'), '---\ncluster: Coast\n---\n');
  await settle();

  const { nodes } = await createStoredLinkGraph(storedLinkReads(db, brainId)).graph({});
  const clusters = resolvedClusters(nodes);
  expect(Object.fromEntries(clusters)).toEqual({
    'first-quarter.md': '2024',
    'second-quarter.md': '2024',
    'year.md': '2024',
    'anchored.md': 'Coast',
    'tagged.md': 'Coast',
    'plain.md': 'Coast',
  });
});

test('a stored graph groups numeric, boolean and null cluster values by the value Properties shows', async () => {
  await createPage(storedDocumentPath('signed.md'), '---\ncluster: +2024 # q3\n---\n\n[[year]]\n');
  await createPage(storedDocumentPath('year.md'), '---\ncluster: 2024\n---\n');
  await createPage(storedDocumentPath('hex.md'), '---\ncluster: 0x10 # note\n---\n');
  await createPage(storedDocumentPath('sixteen.md'), '---\ncluster: 16\n---\n');
  await createPage(storedDocumentPath('quoted-hex.md'), '---\ncluster: "0x10"\n---\n');
  await createPage(storedDocumentPath('capitalized.md'), '---\ncluster: True # flag\n---\n');
  await createPage(storedDocumentPath('lowercase.md'), '---\ncluster: true\n---\n');
  await createPage(storedDocumentPath('unassigned.md'), '---\ncluster: null # unassigned\n---\n');
  await createPage(storedDocumentPath('quoted-null.md'), '---\ncluster: "null"\n---\n');
  await settle();

  const { nodes } = await createStoredLinkGraph(storedLinkReads(db, brainId)).graph({});
  const clusters = resolvedClusters(nodes);
  expect(Object.fromEntries(clusters)).toEqual({
    'signed.md': '2024',
    'year.md': '2024',
    'hex.md': '16',
    'sixteen.md': '16',
    'quoted-hex.md': '0x10',
    'capitalized.md': 'true',
    'lowercase.md': 'true',
    'unassigned.md': null,
    'quoted-null.md': 'null',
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
    ['a.md', 'A'],
    ['b.md', 'B'],
    ['c.md', 'missing'],
    ['d.md', 'D'],
    ['external:https://example.com', 'Site'],
    ['missing', 'missing'],
  ]);
  expect(
    graph.links
      .map((link) => `${link.from} -> ${link.to}`)
      .sort((left, right) => left.localeCompare(right)),
  ).toEqual([
    'a.md -> b.md',
    'a.md -> c.md',
    'a.md -> external:https://example.com',
    'a.md -> missing',
    'b.md -> c.md',
    'b.md -> d.md',
    'd.md -> a.md',
    'd.md -> missing',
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

test.each([
  { moved: 'a counted page renamed past the resume point', from: 'a.md', to: 'z.md' },
  { moved: 'an uncounted page renamed before the resume point', from: 'e.md', to: '0.md' },
])('an orphan total counts each page once when $moved between chunks', async ({ from, to }) => {
  for (const name of ['a', 'b', 'c', 'd', 'e'])
    await createPage(storedDocumentPath(`${name}.md`), `# ${name}\n\nTo [[gone-${name}]].\n`);
  await settle();
  const total = await graphChangingOnPause(() => renamePage(from, to)).orphanCount?.('incoming');
  expect(total).toBe(5);
});

test('an orphan total keeps reading past a chunk that holds a linked page', async () => {
  await createPage(storedDocumentPath('a.md'), '# a\n\nTo [[b]].\n');
  for (const name of ['b', 'c', 'd', 'e'])
    await createPage(storedDocumentPath(`${name}.md`), `# ${name}\n\nTo [[gone-${name}]].\n`);
  await settle();
  const total = await graphChangingOnPause(async () => {}).orphanCount?.('incoming');
  expect(total).toBe(4);
});

const PAST_ONE_CHUNK = 501;

test.each([
  { read: 'whole graph', run: (links: LinkGraphReads) => links.graph({}) },
  { read: 'dead link', run: (links: LinkGraphReads) => links.deadLinks(undefined) },
  {
    read: 'total orphan count',
    run: async (links: LinkGraphReads) => links.orphanCount?.('incoming'),
  },
])(
  'a $read read refuses as building when a rename window opens between its chunks',
  async ({ run }) => {
    for (let index = 0; index < PAST_ONE_CHUNK; index++)
      await createPage(
        storedDocumentPath(`p-${index}.md`),
        `# P ${index}\n\nTo [[gone-${index}]].\n`,
      );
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
  const graph = await graphChangingOnFirstPause().graph({ documentPath: 'a.md', degrees: 2 });
  const keys = graph.nodes.map((node) => node.key);
  expect(new Set(keys).size).toBe(keys.length);
  expect(graph.links.every((link) => keys.includes(link.from) && keys.includes(link.to))).toBe(
    true,
  );
  expect(graph.nodes.map(nodeSummary)).toEqual([
    ['a.md', 'A'],
    ['b.md', 'B'],
    ['c', 'missing'],
    ['c.md', 'C'],
    ['d.md', 'D'],
    ['external:https://example.com', 'Site'],
    ['f.md', 'A'],
    ['missing', 'missing'],
  ]);
  expect(
    graph.links
      .map((link) => `${link.from} -> ${link.to}`)
      .sort((left, right) => left.localeCompare(right)),
  ).toEqual([
    'a.md -> b.md',
    'a.md -> c.md',
    'a.md -> external:https://example.com',
    'a.md -> missing',
    'b.md -> c',
    'b.md -> d.md',
    'd.md -> a.md',
    'd.md -> missing',
    'f.md -> b.md',
    'f.md -> c',
    'f.md -> external:https://example.com',
    'f.md -> missing',
  ]);
});

test('backlinks, orphans and tagged documents read a page at a time after a path, and tags after a name, in byte order', async () => {
  await createPage(storedDocumentPath('hub.md'), '# Hub\n');
  for (const name of ['beta', 'Zeta', 'alpha', 'gamma'])
    await createPage(
      storedDocumentPath(`${name}.md`),
      `---\ntags: [shared, shared/${name}]\n---\n# ${name}\n\nTo [[hub]].\n`,
    );
  await createPage(storedDocumentPath('lonely-a.md'), '# Lonely A\n');
  await createPage(storedDocumentPath('Lonely-b.md'), '# Lonely B\n');
  await createPage(
    storedDocumentPath('note.md'),
    '---\ntags: [drafts]\n---\n# Note\n\nTo [[target]].\n',
  );
  await createPage(
    storedDocumentPath('note-draft.md'),
    '---\ntags: [drafts]\n---\n# Draft\n\nTo [[target]].\n',
  );
  await createPage(storedDocumentPath('target.md'), '# Target\n\nTo [[hub]].\n');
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
      (await reads.backlinksPage('hub.md', page)).items.map((row) => row.name),
    ),
  ).toEqual([['Zeta.md', 'alpha.md'], ['beta.md', 'gamma.md'], ['target.md']]);
  expect(
    await walk(async (page) =>
      (await reads.backlinksPage('target.md', page)).items.map((row) => row.name),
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
  await createPage(storedDocumentPath('target.md'), '# Target\n');
  await createPage(storedDocumentPath('a.md'), '# A\n\nTo [[target]].\n');
  await createPage(storedDocumentPath('a.md.md'), '# A dot md\n\nTo [[target]].\n');
  await settle();
  const reads = createStoredLinkGraph(storedLinkReads(db, brainId));
  const backlinks = async () =>
    (await reads.backlinksPage('target.md', { limit: 10 })).items.map((row) => row.name);
  expect(await backlinks()).toEqual(['a.md', 'a.md.md']);

  const renamed = await storage.docRegistry.rename?.({
    scope: 'doc',
    from: storedDocumentPath('a.md'),
    to: storedDocumentPath('a.mdx'),
    attribution,
  });
  if (!renamed?.ok) throw new Error(`renaming a failed: ${JSON.stringify(renamed)}`);
  await settle();

  expect(await backlinks()).toEqual(['a.md.md', 'a.mdx']);
});

test('a page after a path too long for the cursor finds it by its prefix, and refuses once it is gone', async () => {
  const long = `notes/${'x'.repeat(150)}/${'x'.repeat(150)}`;
  await createPage(storedDocumentPath('hub.md'), '# Hub\n');
  for (const name of ['alpha', long, `${long}-tail`, 'zulu'])
    await createPage(storedDocumentPath(`${name}.md`), `# Page\n\nTo [[hub]].\n`);
  await settle();
  const reads = createStoredLinkGraph(storedLinkReads(db, brainId));
  const prefix = long.slice(0, 120);
  const sources = async (isLast: (path: string) => boolean) =>
    (await reads.backlinksPage('hub.md', { limit: 10, position: { prefix, isLast } })).items.map(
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
  const ranked = async (limit: number, after?: { count: number; documentPath: string }) =>
    (await reads.hubs(limit, after)).items.map(({ target, count }) => [target, count]);
  expect(await ranked(10)).toEqual([
    ['a.md', 2],
    ['c.md', 2],
    ['missing', 2],
    ['b.md', 1],
    ['d.md', 1],
  ]);
  expect(await ranked(2)).toEqual([
    ['a.md', 2],
    ['c.md', 2],
  ]);
  expect(await ranked(2, { count: 2, documentPath: 'c.md' })).toEqual([
    ['missing', 2],
    ['b.md', 1],
  ]);
  expect(await ranked(2, { count: 1, documentPath: 'b.md' })).toEqual([['d.md', 1]]);
  expect(await ranked(2, { count: 3, documentPath: 'zzz' })).toEqual([
    ['a.md', 2],
    ['c.md', 2],
  ]);
});

test('hubs keep ties in byte order a page at a time, and find a long boundary name by its prefix', async () => {
  const long = `notes/${'x'.repeat(150)}/${'x'.repeat(150)}`;
  for (const name of ['Zeta', 'alpha', long])
    await createPage(storedDocumentPath(`${name}.md`), `# ${name}\n`);
  await createPage(
    storedDocumentPath('r1.md'),
    `# R1\n\nTo [[Zeta]], [[alpha]] and [[${long}]].\n`,
  );
  await settle();
  const reads = createStoredLinkGraph(storedLinkReads(db, brainId));
  const names = async (limit: number, after?: Parameters<typeof reads.hubs>[1]) =>
    (await reads.hubs(limit, after)).items.map(({ target }) => target);
  expect(await names(10)).toEqual(['Zeta.md', 'alpha.md', `${long}.md`]);
  expect(await names(1, { count: 1, documentPath: 'Zeta.md' })).toEqual(['alpha.md']);
  expect(
    await names(5, {
      count: 1,
      prefix: long.slice(0, 100),
      isLast: (name) => name === `${long}.md`,
    }),
  ).toEqual([]);
  expect(await names(5, { count: 1, prefix: 'Ze', isLast: (name) => name === 'Zeta.md' })).toEqual([
    'alpha.md',
    `${long}.md`,
  ]);
  await expect(
    names(5, { count: 1, prefix: 'Ze', isLast: (name) => name === 'Zebra.md' }),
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
  await createPage(storedDocumentPath('cafe\u0301.md'), '# Cafe\n');
  await createPage(storedDocumentPath('menu.md'), '# Menu\n\nSee [[caf\u00e9]].\n');
  await createPage(storedDocumentPath('.agents/skills/demo/SKILL.md'), '# Demo\n');
  await createPage(
    storedDocumentPath('.agents/skills/demo/references/guide.md'),
    '# Guide\n\nBack to [[.agents/skills/demo/SKILL]].\n',
  );
  await createPage(
    storedDocumentPath('notes.md'),
    '# Notes\n\nUses [[.agents/skills/demo/SKILL]].\n',
  );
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
  await createPage(storedDocumentPath('index.md'), '[Source](source.md)\n');
  await createPage(
    storedDocumentPath('source.md'),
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
  const fromIndex = await reads.forwardLinks('index.md');
  expect(fromIndex.items).toMatchObject([
    { kind: 'document', target: 'source.md', path: 'source.md' },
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
  const outgoing = await reads.forwardLinks('source.md');
  expect.soft(outgoing.items).toMatchObject(urls.map((url) => ({ kind: 'external', url })));

  const graph = await reads.graph({ documentPath: 'index.md', degrees: 2 });
  const externalNodes = graph.nodes.filter((node) => node.kind === 'external');
  expect.soft(externalNodes.map((node) => node.url).sort()).toEqual(urls);
  for (const node of externalNodes) {
    expect(graph.links).toContainEqual({ from: 'source.md', to: node.key });
  }
});

test('external body links missing from a previously built index are recovered without a page edit', async () => {
  const control = 'https://example.org/control';
  const missing = 'https://example.org/citation';
  const markdown = `# Atlas\n\n[Control](${control}) and ${missing}\n`;
  await createPage(storedDocumentPath('atlas.md'), markdown);
  await settle();
  const before = await storage.collaborationPersistence.readStoredHead(
    storedDocumentPath('atlas.md'),
  );
  expect(before).toMatchObject({ ok: true, content: markdown });

  await db.transaction((tx) => {
    tx.query("UPDATE lg_state SET value = '9.3' WHERE key = 'built_version'");
    tx.query('DELETE FROM lg_ext WHERE url = ?', [missing]);
  });
  expect((await db.query('SELECT url FROM lg_ext')).rows).toEqual([{ url: control }]);

  await settle();
  const reads = createStoredLinkGraph(storedLinkReads(db, brainId));
  const outgoing = await reads.forwardLinks('atlas.md');
  expect(
    await storage.collaborationPersistence.readStoredHead(storedDocumentPath('atlas.md')),
  ).toEqual(before);
  expect(outgoing.items).toMatchObject([
    { kind: 'external', url: missing },
    { kind: 'external', url: control },
  ]);
});

test('a stored graph recovers cluster names from a previously built index without a page edit', async () => {
  await createPage(
    storedDocumentPath('survey.md'),
    '---\ncluster: Coast # note\n---\n\n# Survey\n\n[[beacon]]\n',
  );
  await createPage(
    storedDocumentPath('beacon.md'),
    '---\ncluster: "Coast # note"\n---\n\n# Beacon\n',
  );
  await settle();

  const oldMetadata = JSON.stringify({ cluster: 'Coast # note' });
  await db.transaction((tx) => {
    tx.query("UPDATE lg_state SET value = '9.4' WHERE key = 'built_version'");
    tx.query("UPDATE lg_doc SET meta = ? WHERE name IN ('survey.md', 'beacon.md')", [oldMetadata]);
  });
  const marker = await db.query("SELECT value FROM lg_state WHERE key = 'built_version'");
  expect(marker.rows).toEqual([{ value: '9.4' }]);
  const legacy = await db.query('SELECT name FROM lg_doc WHERE meta = ? ORDER BY name', [
    oldMetadata,
  ]);
  expect(legacy.rows).toEqual([{ name: 'beacon.md' }, { name: 'survey.md' }]);

  await settle();
  const { nodes } = await createStoredLinkGraph(storedLinkReads(db, brainId)).graph({});
  const clusters = resolvedClusters(nodes);
  expect(Object.fromEntries(clusters)).toEqual({
    'beacon.md': 'Coast # note',
    'survey.md': 'Coast',
  });
});

test('external body links use the HTTP destination of a www literal in prose', async () => {
  await createPage(storedDocumentPath('manual.md'), 'Read www.example.org/manual.\n');
  await settle();

  const reads = createStoredLinkGraph(storedLinkReads(db, brainId));
  const outgoing = await reads.forwardLinks('manual.md');
  expect(outgoing.items).toMatchObject([
    { kind: 'external', url: 'http://www.example.org/manual' },
  ]);
});

test('external body links keep the named destination and exclude unlinked prose and images', async () => {
  await createPage(
    storedDocumentPath('manual.md'),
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
  const outgoing = await reads.forwardLinks('manual.md');
  expect(outgoing.items).toEqual([
    { kind: 'external', url: 'https://example.org/manual', title: 'Manual' },
  ]);
});

test('external body links follow rendered prose across inline and block components', async () => {
  await createPage(
    storedDocumentPath('contexts.md'),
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
  const outgoing = await reads.forwardLinks('contexts.md');
  expect(outgoing.items).toMatchObject([
    { kind: 'external', url: 'https://example.org/block' },
    { kind: 'external', url: 'https://example.org/prose' },
  ]);
});

test('an existing 11.6 index rebuilds spaced wiki link dependencies without an edit', async () => {
  await createPage(storedDocumentPath('notes.md'), '[[!!! .md]]');
  await settle();

  await db.transaction((tx) => {
    tx.query("UPDATE lg_state SET value = '11.6' WHERE key = 'built_version'");
    tx.query("DELETE FROM lg_dep WHERE key = 'p:!!! '");
  });

  await settle();
  const spaced = await createPage(storedDocumentPath('!!! .md'), 'Spaced');
  await settle();
  const reads = createStoredLinkGraph(storedLinkReads(db, brainId));
  expect((await reads.forwardLinks('notes.md')).items).toMatchObject([
    { id: spaced, path: '!!! .md' },
  ]);
});

test('a spaced wiki link follows a newly available literal page even without a slug', async () => {
  await createPage(storedDocumentPath('!!!.md'), 'Plain');
  await createPage(storedDocumentPath('notes.md'), '[[!!! .md]]');
  await settle();
  const reads = createStoredLinkGraph(storedLinkReads(db, brainId));
  expect((await reads.forwardLinks('notes.md')).items).toMatchObject([
    { kind: 'missing_document', target: '!!! .md' },
  ]);

  const spaced = await createPage(storedDocumentPath('!!! .md'), 'Spaced');
  await settle();
  expect((await reads.forwardLinks('notes.md')).items).toMatchObject([
    { id: spaced, path: '!!! .md' },
  ]);
  expect((await reads.backlinks('!!! .md')).items.map((entry) => entry.path)).toEqual(['notes.md']);
});

test('a wiki link to a spaced folder follows its newly created same-name note', async () => {
  await createPage(storedDocumentPath('notes.md'), '[[docs/guide .md]]');
  await settle();
  const reads = createStoredLinkGraph(storedLinkReads(db, brainId));
  expect((await reads.forwardLinks('notes.md')).items).toMatchObject([
    { kind: 'missing_document', target: 'docs/guide .md' },
  ]);

  const folderNote = await createPage(storedDocumentPath('docs/guide .md/guide .md'), 'Guide');
  await settle();
  expect((await reads.forwardLinks('notes.md')).items).toMatchObject([
    { id: folderNote, path: 'docs/guide .md/guide .md' },
  ]);
  expect(
    (await reads.backlinks('docs/guide .md/guide .md')).items.map((entry) => entry.path),
  ).toEqual(['notes.md']);
});

test('an explicit spaced wiki link moves to the spaced sibling while the bare link stays on the plain page', async () => {
  const plain = await createPage(storedDocumentPath('planning.md'), 'Plain');
  await createPage(storedDocumentPath('links.md'), '[[planning .md]]\n\n[[planning]]');
  await settle();
  const reads = createStoredLinkGraph(storedLinkReads(db, brainId));
  expect((await reads.forwardLinks('links.md')).items).toMatchObject([
    { id: plain, path: 'planning.md' },
  ]);

  const spaced = await createPage(storedDocumentPath('planning .md'), 'Spaced');
  await settle();
  expect((await reads.forwardLinks('links.md')).items).toMatchObject([
    { id: spaced, path: 'planning .md' },
    { id: plain, path: 'planning.md' },
  ]);
  expect((await reads.backlinks('planning .md')).items.map((entry) => entry.path)).toEqual([
    'links.md',
  ]);
  expect((await reads.backlinks('planning.md')).items.map((entry) => entry.path)).toEqual([
    'links.md',
  ]);
});

test('external body links retain the last label for a repeated reference on one page', async () => {
  await createPage(
    storedDocumentPath('notes.md'),
    '[Early][site]\n\n[Late][site]\n\n[site]: https://example.org/notes\n',
  );
  await settle();

  const reads = createStoredLinkGraph(storedLinkReads(db, brainId));
  expect((await reads.forwardLinks('notes.md')).items).toEqual([
    { kind: 'external', url: 'https://example.org/notes', title: 'Late' },
  ]);
});

test('external body links keep the web destination of a referenced link around an image', async () => {
  await createPage(
    storedDocumentPath('status.md'),
    [
      '[![Build status](https://example.org/badge.svg)][ci] and ![Logo](https://example.org/logo.png)',
      '',
      '[ci]: https://ci.example.org/build',
    ].join('\n'),
  );
  await settle();

  const reads = createStoredLinkGraph(storedLinkReads(db, brainId));
  expect((await reads.forwardLinks('status.md')).items).toMatchObject([
    { kind: 'external', url: 'https://ci.example.org/build', title: 'Build status' },
  ]);
});

test('external body links include a used reference whose definition escapes its scheme', async () => {
  await createPage(
    storedDocumentPath('guide.md'),
    '[Guide][ref] and https\\://example.org/plain\n\n[ref]: https\\://example.org/guide\n',
  );
  await settle();

  const reads = createStoredLinkGraph(storedLinkReads(db, brainId));
  expect((await reads.forwardLinks('guide.md')).items).toEqual([
    { kind: 'external', url: 'https://example.org/guide', title: 'Guide' },
  ]);
});

test('external body links retain the last label for adjacent references to one URL', async () => {
  await createPage(
    storedDocumentPath('adjacent.md'),
    '[Early][a][Late][b]\n\n[a]: https://example.org/notes\n[b]: https://example.org/notes\n',
  );
  await settle();

  const reads = createStoredLinkGraph(storedLinkReads(db, brainId));
  expect((await reads.forwardLinks('adjacent.md')).items).toEqual([
    { kind: 'external', url: 'https://example.org/notes', title: 'Late' },
  ]);
});

test('external body links retain the last label when an image link and a text link reuse one reference', async () => {
  await createPage(
    storedDocumentPath('badges.md'),
    '[![Build](https://example.org/badge.svg)][ci][Logs][ci]\n\n[ci]: https://ci.example.org/build\n',
  );
  await settle();

  const reads = createStoredLinkGraph(storedLinkReads(db, brainId));
  expect((await reads.forwardLinks('badges.md')).items).toEqual([
    { kind: 'external', url: 'https://ci.example.org/build', title: 'Logs' },
  ]);
});

test('external body links separate the words of a link label around a hard break as a soft break does', async () => {
  await createPage(
    storedDocumentPath('soft.md'),
    '[Release\nnotes][ref]\n\n[ref]: https://example.org/notes\n',
  );
  await createPage(
    storedDocumentPath('backslash.md'),
    '[Release\\\nnotes][ref]\n\n[ref]: https://example.org/notes\n',
  );
  await createPage(
    storedDocumentPath('spaces.md'),
    '[Release  \nnotes][ref]\n\n[ref]: https://example.org/notes\n',
  );
  await settle();

  const reads = createStoredLinkGraph(storedLinkReads(db, brainId));
  const soft = (await reads.forwardLinks('soft.md')).items;
  expect(soft).toEqual([
    {
      kind: 'external',
      url: 'https://example.org/notes',
      title: expect.stringMatching(/^Release\s+notes$/),
    },
  ]);
  expect((await reads.forwardLinks('backslash.md')).items).toEqual(soft);
  expect((await reads.forwardLinks('spaces.md')).items).toEqual(soft);
});

test('external body links include a wrapped use of a reference whose definition escapes its scheme', async () => {
  await createPage(
    storedDocumentPath('wrapped.md'),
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
  expect((await reads.forwardLinks('wrapped.md')).items).toEqual([
    {
      kind: 'external',
      url: 'https://example.org/guide',
      title: expect.stringMatching(/^Install\s+guide$/),
    },
  ]);
});

test('external body links include a list-continuation use of a reference whose definition escapes its scheme', async () => {
  await createPage(
    storedDocumentPath('continued.md'),
    '- item\n\n    [Install guide][ref]\n\n[ref]: https\\://example.org/guide\n',
  );
  await settle();

  const reads = createStoredLinkGraph(storedLinkReads(db, brainId));
  expect((await reads.forwardLinks('continued.md')).items).toEqual([
    { kind: 'external', url: 'https://example.org/guide', title: 'Install guide' },
  ]);
});

test('a link to a folder with trailing slashes reads as the folder, and a target with a long run of slashes inside reads as missing without stalling', async () => {
  const slashRun = `a${'/'.repeat(200_000)}b`;
  await createPage(storedDocumentPath('guides/setup.md'), '# Setup\n');
  await createPage(
    storedDocumentPath('hub.md'),
    `# Hub\n\nSee [[guides//]] and [[${slashRun}]].\n`,
  );
  await settle();

  const reads = createStoredLinkGraph(storedLinkReads(db, brainId));
  const { items } = await reads.forwardLinks('hub.md');

  expect(items).toEqual([
    expect.objectContaining({ kind: 'missing_document', target: slashRun }),
    expect.objectContaining({ kind: 'folder', path: 'guides' }),
  ]);
}, 15_000);

test('forward links keep each authored reference with the page it resolved to before sharing filters apply', async () => {
  await createPage(storedDocumentPath('a/plan.md'), '# First\n');
  await createPage(storedDocumentPath('b/plan.md'), '# Second\n');
  await createPage(storedDocumentPath('guide.v2.md'), '# Guide\n');
  await createPage(
    storedDocumentPath('source.md'),
    '[[plan]] [[b/plan]] [second](./b/plan.md) [[plan]] [[image.png]] [[guide.v2]]\n',
  );
  await settle();

  const reads = createStoredLinkGraph(storedLinkReads(db, brainId));
  const { items } = await reads.forwardLinks('source.md', { references: true });
  expect(items).toMatchObject([
    { path: 'a/plan.md', sourceLinks: [{ form: 'wiki', text: 'plan' }] },
    {
      path: 'b/plan.md',
      sourceLinks: [
        { form: 'wiki', text: 'b/plan' },
        { form: 'markdown', text: './b/plan.md' },
      ],
    },
    { path: 'guide.v2.md', sourceLinks: [{ form: 'wiki', text: 'guide.v2' }] },
  ]);
});

test('forward links and dead links agree on a source whose stored links went stale', async () => {
  await createPage(storedDocumentPath('present.md'), '# Present\n');
  await createPage(storedDocumentPath('gone.md'), '# Gone\n');
  await createPage(
    storedDocumentPath('hub.md'),
    '# Hub\n\nSee [[present]], [[gone]] and [[later]].\n',
  );
  await createPage(storedDocumentPath('later.md'), '# Later\n');
  await settle();
  await db.query("UPDATE lg_edge SET target_id = NULL WHERE target = 'later.md'");
  await db.query(
    "UPDATE lg_edge SET target_id = (SELECT max(id) + 1000 FROM lg_doc) WHERE target = 'gone.md'",
  );

  const reads = createStoredLinkGraph(storedLinkReads(db, brainId));
  const forward = (await reads.forwardLinks('hub.md')).items.map((row) => [
    row.kind,
    'target' in row ? row.target : row.url,
  ]);
  const dead = (await reads.deadLinks(['hub.md'])).items.map((row) => row.target).sort();

  expect(forward).toEqual([
    ['missing_document', 'gone.md'],
    ['missing_document', 'later.md'],
    ['document', 'present.md'],
  ]);
  expect(dead).toEqual(['gone.md', 'later.md']);
});

test('an .mdx document is named by its .mdx path, and a tag read answers each document by its own ID', async () => {
  const notes = await createPage(
    storedDocumentPath('notes.mdx'),
    '---\ntags: [topic]\n---\n# Notes\n',
  );
  await createPage(storedDocumentPath('index.md'), '# Index\n\nSee [[notes]].\n');
  await settle();

  const reads = createStoredLinkGraph(storedLinkReads(db, brainId));
  expect((await reads.forwardLinks('index.md')).items).toEqual([
    expect.objectContaining({
      kind: 'document',
      target: 'notes.mdx',
      id: notes,
      path: 'notes.mdx',
    }),
  ]);
  expect((await reads.taggedDocuments('topic')).items).toEqual([
    expect.objectContaining({ id: notes, path: 'notes.mdx', matchingTags: ['topic'] }),
  ]);
});

function measuredLinkReads() {
  const stats = { queries: 0, rows: 0, bytes: 0 };
  const links = createStoredLinkGraph(
    storedLinkReads(db, brainId, (database, read) =>
      readWhenLinkTablesReady(database, (tx) =>
        read({
          query: <R>(text: string, params?: readonly unknown[]) => {
            const result = tx.query<R>(text, params);
            stats.queries++;
            stats.rows += result.rowCount;
            stats.bytes += Buffer.byteLength(JSON.stringify(result.rows));
            return result;
          },
          nested: (body) => tx.nested(body),
          wrote: (entity) => tx.wrote(entity),
        }),
      ),
    ),
  );
  const handler = createBrainLinkGraphPublicApi({
    projectId: 'local',
    links,
    registry: storage.docRegistry,
    authorize: async () => ({
      outcome: 'resolved',
      context: { workspaceId: 'local', actor: { kind: 'principal', id: 'local' } },
    }),
  });
  const api = createPublicApiClient({
    connection: { connectionType: 'cli' },
    origin: 'https://project.example',
    validation: 'full',
    fetch: (url, init) => handler(new Request(url, asCli(init))),
  });
  return { api, links, stats };
}

test('a hub total takes a fixed number of queries as the ranking grows', async () => {
  const totals = async (targets: number) => {
    const { api, stats } = measuredLinkReads();
    const page = await api.brains.links.hubs.list({
      brainId: 'local',
      limit: 2,
      includeTotalCount: true,
    });
    expect(page.totalCount).toBe(targets);
    expect(page.items).toHaveLength(2);
    expect(stats.queries).toBeGreaterThan(0);
    return stats.queries;
  };
  await createPage(storedDocumentPath('short.md'), '[[one]] [[two]] [[three]]');
  await settle();
  const small = await totals(3);
  await createPage(
    storedDocumentPath('long.md'),
    Array.from({ length: 4_000 }, (_, i) => `[[note-${i}]]`).join(' '),
  );
  await settle();
  expect(await totals(4_003)).toBe(small);
  expect(small).toBeLessThan(10);
});

test('hub totals follow ranked targets across embeds, missing targets and deletion', async () => {
  const { api } = measuredLinkReads();
  const ranking = async () => {
    const targets = [];
    const totals = [];
    let cursor: string | undefined;
    do {
      const page = await api.brains.links.hubs.list({
        brainId: 'local',
        limit: 1,
        includeTotalCount: true,
        cursor,
      });
      targets.push(...page.items);
      totals.push(page.totalCount);
      cursor = page.nextCursor ?? undefined;
    } while (cursor !== undefined);
    expect(totals).toEqual(totals.map(() => targets.length));
    return targets;
  };
  await settle();
  expect(await ranking()).toEqual([]);
  const asset = await storage.docRegistry.createAsset({
    folder: '',
    filename: 'board.excalidraw',
    ext: 'text',
    sha256: 'a'.repeat(64),
    byteLength: 2,
    contentType: 'text/plain',
    uploadedBy: attribution.actor,
    uploadedVia: attribution.session,
    now: new Date(clock),
  });
  expect(asset.ok).toBe(true);
  await createPage(storedDocumentPath('target.md'), '# Target');
  await createPage(
    storedDocumentPath('first.mdx'),
    '[[target]] [[missing]]\n\n<Excalidraw src="board.excalidraw" />\n',
  );
  await createPage(storedDocumentPath('second.md'), '[[target]]');
  await settle();
  expect((await db.query("SELECT 1 FROM lg_edge WHERE form = 'jsx'")).rowCount).toBe(1);
  expect(await ranking()).toMatchObject([
    { kind: 'document', target: 'target.md', count: 2 },
    { kind: 'missing_document', target: 'missing', count: 1 },
  ]);
  const deleted = await storage.docRegistry.delete?.({
    scope: 'doc',
    path: storedDocumentPath('first.mdx'),
    attribution,
  });
  expect(deleted?.ok).toBe(true);
  await settle();
  expect(await ranking()).toMatchObject([{ kind: 'document', target: 'target.md', count: 1 }]);
});

test('a tagged document total only adds a count to the requested page', async () => {
  for (let i = 0; i < 16; i++)
    await createPage(storedDocumentPath(`note-${i}.md`), `# Note ${i}\n\n#topic/sub\n`);
  await createPage(storedDocumentPath('other.md'), '# Other\n\n#Topic\n');
  await settle();
  const { api, stats } = measuredLinkReads();
  const page = await api.brains.tags.documents.list({
    brainId: 'local',
    name: 'topic',
    limit: 2,
    includeTotalCount: true,
  });
  expect(page.items.map((item) => item.matchingTags)).toEqual([['topic/sub'], ['topic/sub']]);
  expect(page.totalCount).toBe(16);
  expect(stats.rows).toBeGreaterThan(0);
  expect(stats.rows).toBeLessThanOrEqual(4);
});

test('tag reads return only matching literal tags and leave unrelated tag and metadata bytes in storage', async () => {
  const other = Array.from({ length: 2000 }, (_, i) => `#unrelated${i}`).join(' ');
  const frontmatter = `---\ncluster: ${'x'.repeat(32_768)}\n---\n`;
  for (let i = 0; i < 8; i++)
    await createPage(
      storedDocumentPath(`note-${i}.md`),
      `${frontmatter}# Note ${i}\n\n#team/z #team/a/b #team #team/z #Team #teamwork ${other}\n`,
    );
  await settle();
  const stored = await db.query<{ tags: number; metadata: number }>(
    'SELECT sum(length(tags_lit)) AS tags, sum(length(meta)) AS metadata FROM lg_doc',
  );
  expect(stored.rows[0].tags).toBeGreaterThan(200_000);
  expect(stored.rows[0].metadata).toBeGreaterThan(200_000);
  const { api, links, stats } = measuredLinkReads();
  for (const [name, matches] of Object.entries({
    team: ['team', 'team/a/b', 'team/z'],
    'team/a': ['team/a/b'],
    Team: ['Team'],
    TEAM: [],
  })) {
    const page = await api.brains.tags.documents.list({
      brainId: 'local',
      name,
      limit: 2,
      includeTotalCount: true,
    });
    expect(page.totalCount).toBe(matches.length === 0 ? 0 : 8);
    expect(page.items.map(({ matchingTags }) => matchingTags)).toEqual(
      matches.length === 0 ? [] : [matches, matches],
    );
  }
  const whole = await links.taggedDocuments('team');
  expect(whole.items).toHaveLength(8);
  expect(whole.items[0]).toMatchObject({
    title: 'Note 0',
    path: 'note-0.md',
    matchingTags: ['team', 'team/a/b', 'team/z'],
  });
  expect(stats.bytes).toBeGreaterThan(0);
  expect(stats.bytes).toBeLessThan(8_192);
});

async function seedBacklinks() {
  const target = storedDocumentPath('target.md');
  await createPage(target, '# Target');
  await createPage(storedDocumentPath('README.md'), '# Index');
  const sources = Array.from({ length: 32 }, (_, i) => storedDocumentPath(`ref-${i}.md`));
  for (const path of sources)
    await createPage(path, `---\ncluster: ${'x'.repeat(16_384)}\n---\n# Source\n\n[[target]]`);
  await settle();
  return { target, sources };
}

test('orphan hints need at most one backlink regardless of the number of linking pages', async () => {
  const { target, sources } = await seedBacklinks();
  const { links, stats } = measuredLinkReads();
  const hints = (path: DocumentPath) =>
    computeOrphanHints(path, {
      ...links,
      documents: () => storage.docRegistry.list(),
      gate: createWriteAdvisoryGate(),
    });
  expect(await hints(sources[0])).toMatchObject([{ parentCandidates: ['README.md'] }]);
  const before = { ...stats };
  expect(await hints(target)).toBeUndefined();
  expect(stats.rows - before.rows).toBeGreaterThan(0);
  expect(stats.rows - before.rows).toBeLessThanOrEqual(2);
  expect(stats.bytes - before.bytes).toBeLessThan(256);
});

test('bash reads backlink paths without loading page facts for every source', async () => {
  const { target, sources } = await seedBacklinks();
  const { links, stats } = measuredLinkReads();
  const paths = await linkGraphBacklinks(links)([target, target]);
  expect(paths).toEqual(new Map([[target, sources.toSorted()]]));
  expect(stats.bytes).toBeGreaterThan(0);
  expect(stats.bytes).toBeLessThan(2048);
});

test('backlink paths and existence include implicit skill references and canonical names', async () => {
  const skill = storedDocumentPath('.agents/skills/demo/SKILL.md');
  const reference = storedDocumentPath('.agents/skills/demo/references/guide.md');
  const composed = storedDocumentPath('café.md');
  await createPage(skill, '# Demo');
  await createPage(reference, '# Guide');
  await createPage(storedDocumentPath('cafe\u0301.md'), '# Cafe');
  await createPage(storedDocumentPath('menu.md'), '[[café]]');
  await settle();
  const { api, links } = measuredLinkReads();
  expect(await links.hasBacklinks(skill)).toBe(true);
  expect(await links.hasBacklinks(reference)).toBe(true);
  expect(await links.hasBacklinks(composed)).toBe(true);
  expect(await linkGraphBacklinks(links)([skill, reference, composed])).toEqual(
    new Map([
      [skill, [reference]],
      [reference, [skill]],
      [composed, ['menu.md']],
    ]),
  );
  for (const [path, source] of [
    [skill, reference],
    [reference, skill],
  ]) {
    const page = await api.brains.links.backlinks.list({
      brainId: 'local',
      path,
      limit: 10,
      includeTotalCount: true,
    });
    expect(page.items.map((item) => item.path)).toEqual([source]);
    expect(page.totalCount).toBe(1);
  }
});

test('backlink pages and their total read only the listed source details', async () => {
  const { target, sources } = await seedBacklinks();
  const { api, stats } = measuredLinkReads();
  const page = await api.brains.links.backlinks.list({
    brainId: 'local',
    path: target,
    limit: 2,
    includeTotalCount: true,
  });
  expect(page.items.map(({ path, title }) => [path, title])).toEqual([
    ['ref-0.md', 'Source'],
    ['ref-1.md', 'Source'],
  ]);
  expect(page.totalCount).toBe(sources.length);
  expect(stats.rows).toBeGreaterThan(0);
  expect(stats.rows).toBeLessThan(10);
  expect(stats.bytes).toBeLessThan(2048);
});

test('a tag total counts distinct names including implied parents without listing every tag', async () => {
  await createPage(storedDocumentPath('one.md'), '#topic/sub #other #third #fourth');
  await createPage(storedDocumentPath('two.md'), '#topic/sub #third #fifth');
  await settle();
  const { api, stats } = measuredLinkReads();
  const page = await api.brains.tags.list({ brainId: 'local', limit: 1, includeTotalCount: true });
  expect(page.totalCount).toBe(6);
  expect(page.items).toEqual([{ name: 'fifth', count: 1, isLeaf: true }]);
  expect(stats.rows).toBeGreaterThan(0);
  expect(stats.rows).toBeLessThanOrEqual(3);
});

test('an orphan total past one chunk counts the orphans on both sides of the chunk boundary', async () => {
  for (let index = 0; index < PAST_ONE_CHUNK; index++)
    await createPage(
      storedDocumentPath(`p-${index}.md`),
      `# P ${index}\n\nTo [[gone-${index}]].\n`,
    );
  await settle(200);
  const { api } = measuredLinkReads();
  const listed: string[] = [];
  const totals: (number | undefined)[] = [];
  let cursor: string | undefined;
  do {
    const page = await api.brains.links.orphans.list({
      brainId: 'local',
      mode: 'incoming',
      limit: 100,
      includeTotalCount: true,
      cursor,
    });
    listed.push(...page.items.map(({ path }) => path));
    totals.push(page.totalCount);
    cursor = page.nextCursor ?? undefined;
  } while (cursor !== undefined);
  expect(new Set(listed).size).toBe(PAST_ONE_CHUNK);
  expect(totals).toEqual(totals.map(() => PAST_ONE_CHUNK));
});

test('orphan totals respect both link directions and implicit skill links without reading source metadata', async () => {
  const { sources } = await seedBacklinks();
  await createPage(storedDocumentPath('.agents/skills/demo/SKILL.md'), '# Demo');
  await createPage(storedDocumentPath('.agents/skills/demo/references/guide.md'), '# Guide');
  await settle();
  const { api, stats } = measuredLinkReads();
  for (const [mode, total] of [
    ['incoming', sources.length + 1],
    ['outgoing', 2],
    ['both', 1],
  ] as const) {
    const page = await api.brains.links.orphans.list({
      brainId: 'local',
      mode,
      limit: 1,
      includeTotalCount: true,
    });
    expect(page.items.map(({ path }) => path)).toEqual(['README.md']);
    expect(page.totalCount).toBe(total);
  }
  expect(stats.bytes).toBeGreaterThan(0);
  expect(stats.bytes).toBeLessThan(32_768);
});
