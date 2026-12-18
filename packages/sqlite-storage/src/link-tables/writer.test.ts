import { createHash, randomUUID } from 'node:crypto';
import { TEXT_ASSET_CLASS } from '@inkeep/openknowledge-core/asset-type';
import type { DocumentPath } from '@inkeep/openknowledge-core/document-path';
import { storedDocumentPath } from '@inkeep/openknowledge-core/document-path';
import {
  type DocId,
  getMetrics,
  setRuntimeLoggerFactory,
} from '@inkeep/openknowledge-server/storage-runtime';
import { afterEach, beforeEach, expect, test } from 'vitest';
import * as Y from 'yjs';
import { ARCHIVE_OFF } from '../archive/archive-mode.ts';
import { wipeBrainImport } from '../brain-import/apply.ts';
import { type BrainStorageBundle, createBrainStorageProviders } from '../brain-storage.ts';
import { applyMigrationBundle } from '../db/migration-bundle.ts';
import { migrations } from '../db/migrations.generated.ts';
import { type NodeBrainDb, openNodeSqliteDb } from '../db/open.ts';
import { UpdateAppender } from '../persistence/append.ts';
import { assetEtagOf } from '../registry/asset-records.ts';
import { HeadMirrorProjection } from '../search-projection.ts';
import { writeRewrittenPageLinks } from './rename-window.ts';
import { rewritePageLinks } from './writer.ts';

const attribution = { actor: 'agent-links', session: 'link-tables-test', summary: undefined };

let clock: number;
let db: NodeBrainDb;
let brainId: string;
let storage: BrainStorageBundle;
let appender: UpdateAppender;
let releaseLease: () => Promise<void>;
let finishedJobs: Array<Record<string, unknown>>;
let linkWarnings: Array<{ readonly message: string; readonly data: unknown }>;
const sources = new Map<string, Y.Doc>();

beforeEach(async ({ onTestFinished }) => {
  clock = 1_800_000_000_000;
  finishedJobs = [];
  linkWarnings = [];
  const quiet = () => {};
  const runtimeLoggers = setRuntimeLoggerFactory((name) => ({
    error: quiet,
    debug: quiet,
    warn: (data, message) => {
      if (name === 'sqlite-storage:link-tables') linkWarnings.push({ message, data });
    },
    info: (data, message) => {
      if (
        name === 'sqlite-storage:search-projection' &&
        message === 'search projection job finished'
      )
        finishedJobs.push(data as Record<string, unknown>);
    },
  }));
  onTestFinished(() => {
    setRuntimeLoggerFactory(runtimeLoggers);
  });
  db = openNodeSqliteDb(':memory:', { now: () => clock });
  await applyMigrationBundle(db, migrations);
  brainId = randomUUID();
  storage = await openStorage();
  appender = new UpdateAppender({ db, fence: { assertFenceTokenSync: () => undefined } });
});

async function openStorage(persistedSearch = true) {
  const opened = await createBrainStorageProviders({
    archive: ARCHIVE_OFF,
    db,
    brainId,
    holderId: randomUUID(),
    persistedSearch,
    heartbeatIntervalMs: false,
    headMirrorTrailingMs: 1,
  });
  const lease = await opened.lease.acquire();
  releaseLease = () => lease.release();
  return opened;
}

async function closeStorage(): Promise<void> {
  await storage.collaborationPersistence.drain?.(5000);
  await releaseLease();
}

afterEach(async () => {
  appender.destroy();
  for (const source of sources.values()) source.destroy();
  sources.clear();
  await closeStorage();
  db.close();
});

async function createPage(path: DocumentPath, text: string): Promise<DocId> {
  const source = new Y.Doc();
  source.getText('source').insert(0, text);
  const created = await storage.docRegistry.createSeeded(
    path,
    attribution,
    Y.encodeStateAsUpdate(source),
  );
  if (!created.ok) throw new Error(`creating ${path} failed: ${JSON.stringify(created)}`);
  sources.set(created.id, source);
  return created.id;
}

async function editPage(docId: DocId, text: string): Promise<void> {
  const source = sources.get(docId);
  if (source === undefined) throw new Error(`no source for ${docId}`);
  const before = Y.encodeStateVector(source);
  const content = source.getText('source');
  source.transact(() => {
    content.delete(0, content.length);
    content.insert(0, text);
  });
  const epoch = (
    await db.query<{ current_epoch: string }>('SELECT current_epoch FROM docs WHERE doc_id = ?', [
      docId,
    ])
  ).rows[0]?.current_epoch;
  if (epoch === undefined) throw new Error(`no epoch for ${docId}`);
  await appender.append(
    {
      epoch,
      bytes: Y.encodeStateAsUpdate(source, before),
      metadata: {
        actor: 'agent-links',
        session: 'link-tables-test',
        onBehalfOf: 'principal',
        workspace: brainId,
        doc: docId,
        timestamp: clock,
        summary: 'Edit file',
      },
    },
    'fail-fast',
  );
}

async function mirror(): Promise<number[]> {
  finishedJobs = [];
  clock += 60_000;
  await new HeadMirrorProjection(db).alarm();
  return finishedJobs.map((job) => Number(job.linkRowsWritten)).sort((a, b) => a - b);
}

async function rows<T>(sql: string): Promise<T[]> {
  return (await db.query<T>(sql)).rows;
}

async function names(): Promise<string[]> {
  return (await rows<{ name: string }>('SELECT name FROM lg_doc ORDER BY name')).map(
    (row) => row.name,
  );
}

async function tables() {
  return {
    doc: await rows(
      'SELECT name, id_key, path_slug, base_slug, indexed, title, meta, links, deps, tags_lit FROM lg_doc ORDER BY name',
    ),
    edge: await rows(
      `SELECT s.name AS source, e.target, t.name AS target_doc, e.anchor, e.form
         FROM lg_edge e JOIN lg_doc s ON s.id = e.source_id
         LEFT JOIN lg_doc t ON t.id = e.target_id ORDER BY source, e.target`,
    ),
    ext: await rows(
      'SELECT s.name AS source, x.url, x.label FROM lg_ext x JOIN lg_doc s ON s.id = x.source_id ORDER BY source, x.url',
    ),
    dep: await rows(
      'SELECT d.key, s.name AS source FROM lg_dep d JOIN lg_doc s ON s.id = d.source_id ORDER BY source, d.key',
    ),
    tag: await rows(
      'SELECT t.tag, s.name AS doc FROM lg_tag t JOIN lg_doc s ON s.id = t.source_id ORDER BY doc, t.tag',
    ),
  };
}

function added<T>(before: readonly T[], after: readonly T[]): T[] {
  const seen = new Set(before.map((row) => JSON.stringify(row)));
  return after.filter((row) => !seen.has(JSON.stringify(row)));
}

const GUIDE = [
  '---',
  'tags: [topic/sub]',
  'category: howto',
  '---',
  '# Guide',
  '',
  'See [[notes/target|the target]] for setup.',
  '',
  'Read [the spec](spec.md) and [docs](https://example.com/docs) next.',
  '',
].join('\n');

const TARGET_ROW = {
  name: 'notes/target.md',
  id_key: 'notes/target',
  path_slug: 'notes-target',
  base_slug: 'target',
  indexed: 1,
  title: 'Target',
  meta: null,
  links: '[]',
  deps: '[]',
  tags_lit: '[]',
};

const GUIDE_TABLES = {
  doc: [
    {
      name: 'notes/guide.md',
      id_key: 'notes/guide',
      path_slug: 'notes-guide',
      base_slug: 'guide',
      indexed: 1,
      title: 'Guide',
      meta: '{"category":"howto","tags":["topic/sub"]}',
      links: '[[0,"notes/target",null],[2,"spec.md"]]',
      deps: '["f:notes/target","p:notes-spec","p:notes-target","p:notes-target-index","p:notes-target-target","r:spec","r:target"]',
      tags_lit: '["topic/sub"]',
    },
    TARGET_ROW,
  ],
  edge: [
    {
      source: 'notes/guide.md',
      target: 'notes/spec.md',
      target_doc: null,
      anchor: null,
      form: 'markdown',
    },
    {
      source: 'notes/guide.md',
      target: 'notes/target.md',
      target_doc: 'notes/target.md',
      anchor: null,
      form: 'wiki',
    },
  ],
  ext: [
    {
      source: 'notes/guide.md',
      url: 'https://example.com/docs',
      label: 'docs',
    },
  ],
  dep: [
    { key: 'f:notes/target', source: 'notes/guide.md' },
    { key: 'p:notes-spec', source: 'notes/guide.md' },
    { key: 'p:notes-target', source: 'notes/guide.md' },
    { key: 'p:notes-target-index', source: 'notes/guide.md' },
    { key: 'p:notes-target-target', source: 'notes/guide.md' },
    { key: 'r:spec', source: 'notes/guide.md' },
    { key: 'r:target', source: 'notes/guide.md' },
  ],
  tag: [
    { tag: 'topic', doc: 'notes/guide.md' },
    { tag: 'topic/sub', doc: 'notes/guide.md' },
  ],
};

test('a page gets its catalog row when it is created and its link rows when the mirror writes it', async () => {
  await createPage(storedDocumentPath('notes/target.md'), '# Target\n');
  await createPage(storedDocumentPath('notes/guide.md'), GUIDE);

  expect((await tables()).doc).toEqual([
    {
      name: 'notes/guide.md',
      id_key: 'notes/guide',
      path_slug: 'notes-guide',
      base_slug: 'guide',
      indexed: 0,
      title: null,
      meta: null,
      links: '[]',
      deps: '[]',
      tags_lit: '[]',
    },
    { ...TARGET_ROW, indexed: 0, title: null },
  ]);

  expect(await mirror()).toEqual([1, 13]);
  expect(await tables()).toEqual(GUIDE_TABLES);
});

test('a prose-only edit writes no link rows and a one-link edit writes only the changed rows', async () => {
  await createPage(storedDocumentPath('notes/target.md'), '# Target\n');
  await createPage(storedDocumentPath('notes/other.md'), '# Other\n');
  const guide = await createPage(storedDocumentPath('notes/guide.md'), GUIDE);
  await mirror();
  const before = await tables();
  expect({ edge: before.edge, ext: before.ext, dep: before.dep, tag: before.tag }).toEqual({
    edge: GUIDE_TABLES.edge,
    ext: GUIDE_TABLES.ext,
    dep: GUIDE_TABLES.dep,
    tag: GUIDE_TABLES.tag,
  });

  await editPage(guide, `${GUIDE}\nA new closing paragraph with no links at all.\n`);
  expect(await mirror()).toEqual([0]);
  expect(await tables()).toEqual(before);

  await editPage(guide, `${GUIDE}\nAlso [[notes/other]].\n`);
  expect(await mirror()).toEqual([7]);
  const after = await tables();
  expect(added(before.edge, after.edge)).toEqual([
    {
      source: 'notes/guide.md',
      target: 'notes/other.md',
      target_doc: 'notes/other.md',
      anchor: null,
      form: 'wiki',
    },
  ]);
  expect(added(before.dep, after.dep)).toEqual([
    { key: 'f:notes/other', source: 'notes/guide.md' },
    { key: 'p:notes-other', source: 'notes/guide.md' },
    { key: 'p:notes-other-index', source: 'notes/guide.md' },
    { key: 'p:notes-other-other', source: 'notes/guide.md' },
    { key: 'r:other', source: 'notes/guide.md' },
  ]);
  expect(after.ext).toEqual(before.ext);
  expect(after.tag).toEqual(before.tag);
});

test('deleting a page removes its catalog row and every link row it wrote in the delete transaction', async () => {
  await createPage(storedDocumentPath('notes/target.md'), '# Target\n');
  await createPage(storedDocumentPath('notes/guide.md'), GUIDE);
  await mirror();

  const deleted = await storage.docRegistry.delete({
    scope: 'doc',
    path: storedDocumentPath('notes/guide.md'),
    attribution,
  });

  expect(deleted.ok).toBe(true);
  expect(await tables()).toEqual({ doc: [TARGET_ROW], edge: [], ext: [], dep: [], tag: [] });
});

test('re-resolving a page after its link target is renamed keeps the rename keys its text gave it', async () => {
  await createPage(storedDocumentPath('notes/target.md'), '# Target\n');
  await createPage(storedDocumentPath('notes/guide.md'), GUIDE);
  await mirror();

  const renamed = await storage.docRegistry.rename({
    scope: 'doc',
    from: storedDocumentPath('notes/target.md'),
    to: storedDocumentPath('archive/target.md'),
    attribution,
  });

  expect(renamed.ok).toBe(true);
  expect(await rows('SELECT COUNT(*) AS queued FROM link_resolve_queue')).toEqual([{ queued: 0 }]);
  expect(await rows("SELECT deps FROM lg_doc WHERE name = 'notes/guide.md'")).toEqual([
    {
      deps: '["f:notes/target","p:notes-spec","p:notes-target","p:notes-target-index","p:notes-target-target","r:spec","r:target"]',
    },
  ]);
  expect(
    await rows(
      "SELECT d.key FROM lg_dep d JOIN lg_doc s ON s.id = d.source_id WHERE s.name = 'notes/guide.md' ORDER BY d.key",
    ),
  ).toEqual([
    { key: 'f:notes/target' },
    { key: 'p:notes-spec' },
    { key: 'p:notes-target' },
    { key: 'p:notes-target-index' },
    { key: 'p:notes-target-target' },
    { key: 'r:spec' },
    { key: 'r:target' },
  ]);
  expect(
    await rows(
      "SELECT e.target, e.target_id FROM lg_edge e JOIN lg_doc s ON s.id = e.source_id WHERE s.name = 'notes/guide.md' ORDER BY e.target",
    ),
  ).toEqual([
    { target: 'notes/spec.md', target_id: null },
    { target: 'notes/target', target_id: null },
  ]);
});

test('a mirror write of text older than the log writes no link rows, and the write that catches up writes them', async () => {
  await createPage(storedDocumentPath('notes/target.md'), '# Target\n');
  await createPage(storedDocumentPath('notes/other.md'), '# Other\n');
  await mirror();
  const guide = await createPage(storedDocumentPath('notes/guide.md'), 'See [[notes/target]].\n');
  await editPage(guide, 'See [[notes/other]].\n');
  await db.query('UPDATE search_jobs SET through_seq = 1 WHERE doc_id = ?', [guide]);
  const edges = () =>
    rows(
      "SELECT e.target FROM lg_edge e JOIN lg_doc s ON s.id = e.source_id WHERE s.name = 'notes/guide.md'",
    );

  expect(await mirror()).toEqual([0]);
  expect((await db.query('SELECT seq FROM doc_md_heads WHERE doc_id = ?', [guide])).rows).toEqual([
    { seq: 1 },
  ]);
  expect(await edges()).toEqual([]);

  await editPage(guide, 'See [[notes/other]] again.\n');
  await mirror();
  expect(await edges()).toEqual([{ target: 'notes/other.md' }]);
});

test('renames, folder moves, folder deletes and restores keep catalog rows on the live names', async () => {
  await createPage(storedDocumentPath('notes/target.md'), '# Target\n');
  await createPage(storedDocumentPath('notes/deep/page.md'), '# Page\n');

  const renamed = await storage.docRegistry.rename({
    scope: 'doc',
    from: storedDocumentPath('notes/target.md'),
    to: storedDocumentPath('notes/Renamed Target.md'),
    attribution,
  });
  expect(renamed.ok).toBe(true);
  expect(
    await rows("SELECT name, id_key, path_slug, base_slug FROM lg_doc WHERE name LIKE 'notes/R%'"),
  ).toEqual([
    {
      name: 'notes/Renamed Target.md',
      id_key: 'notes/Renamed Target',
      path_slug: 'notes-renamed-target',
      base_slug: 'renamed-target',
    },
  ]);

  const moved = await storage.docRegistry.rename({
    scope: 'subtree',
    from: 'notes',
    to: 'archive/notes',
    attribution,
  });
  expect(moved.ok).toBe(true);
  expect(await names()).toEqual(['archive/notes/Renamed Target.md', 'archive/notes/deep/page.md']);

  const deleted = await storage.docRegistry.delete({
    scope: 'subtree',
    path: 'archive/notes/deep',
    attribution,
  });
  if (!deleted.ok || deleted.tombstone === undefined) throw new Error('the folder delete failed');
  expect(await names()).toEqual(['archive/notes/Renamed Target.md']);

  const restored = await storage.docRegistry.restoreDeleted?.({
    tombstone: deleted.tombstone,
    attribution,
  });
  expect(restored?.ok).toBe(true);
  expect(await names()).toEqual(['archive/notes/Renamed Target.md', 'archive/notes/deep/page.md']);
});

test('skill pages get catalog rows and no link rows of their own', async () => {
  await createPage(storedDocumentPath('notes/target.md'), '# Target\n');
  await createPage(
    storedDocumentPath('.claude/skills/helper/SKILL.md'),
    '# Helper\n\nSee [[notes/target]].\n',
  );
  await mirror();

  expect(await rows('SELECT name, indexed, links FROM lg_doc ORDER BY name')).toEqual([
    { name: '.claude/skills/helper/SKILL.md', indexed: 0, links: '[]' },
    { name: 'notes/target.md', indexed: 1, links: '[]' },
  ]);
  expect(await rows('SELECT * FROM lg_edge')).toEqual([]);
});

test('rewriting a skill page from its stored head writes no link rows for it', async () => {
  await createPage(storedDocumentPath('notes/target.md'), '# Target\n');
  const skill = await createPage(
    storedDocumentPath('.claude/skills/helper/SKILL.md'),
    '# Helper\n\nSee [[notes/target]].\n',
  );
  await mirror();
  expect(await rows(`SELECT doc_id FROM doc_md_heads WHERE doc_id = '${skill}'`)).toEqual([
    { doc_id: skill },
  ]);

  await db.transaction((tx) => rewritePageLinks(tx, skill, clock));

  expect(await rows('SELECT name, indexed, links FROM lg_doc ORDER BY name')).toEqual([
    { name: '.claude/skills/helper/SKILL.md', indexed: 0, links: '[]' },
    { name: 'notes/target.md', indexed: 1, links: '[]' },
  ]);
  expect(await rows('SELECT * FROM lg_edge')).toEqual([]);
});

test('on a folder host a skill page keeps its link rows through the queued mirror and a rewrite from its stored head', async () => {
  await closeStorage();
  storage = await openStorage(false);
  await createPage(storedDocumentPath('notes/target.md'), '# Target\n');
  const skill = await createPage(
    storedDocumentPath('.claude/skills/helper/SKILL.md'),
    '# Helper\n\nSee [[notes/target]].\n',
  );
  await storage.collaborationPersistence.drain?.(5000);
  await mirror();
  const skillEdges = () =>
    rows(
      'SELECT s.name, e.target FROM lg_edge e JOIN lg_doc s ON s.id = e.source_id ORDER BY s.name',
    );
  expect(await skillEdges()).toEqual([
    { name: '.claude/skills/helper/SKILL.md', target: 'notes/target.md' },
  ]);

  await db.transaction((tx) => rewritePageLinks(tx, skill, clock));

  expect(await skillEdges()).toEqual([
    { name: '.claude/skills/helper/SKILL.md', target: 'notes/target.md' },
  ]);
});

test('a rename rewrite writes link rows for the rewritten pages the mirror maintains and none for a skill page', async () => {
  await createPage(storedDocumentPath('notes/target.md'), '# Target\n');
  const skill = await createPage(
    storedDocumentPath('.claude/skills/helper/SKILL.md'),
    '# Helper\n',
  );
  const page = await createPage(storedDocumentPath('notes/page.md'), '# Page\n');
  await mirror();
  const epochs = await rows<{ doc_id: string; epoch: string }>(
    'SELECT doc_id, current_epoch AS epoch FROM docs',
  );
  const epochOf = (docId: string) => epochs.find((row) => row.doc_id === docId)?.epoch ?? '';

  await db.transaction((tx) =>
    writeRewrittenPageLinks(
      tx,
      {
        rewritten: [skill, page].map((docId) => ({
          docId,
          epoch: epochOf(docId),
          markdown: 'See [[notes/target]].\n',
        })),
      },
      clock,
    ),
  );

  expect(
    await rows(
      'SELECT s.name, e.target FROM lg_edge e JOIN lg_doc s ON s.id = e.source_id ORDER BY s.name',
    ),
  ).toEqual([{ name: 'notes/page.md', target: 'notes/target.md' }]);
});

test('closing a rename re-resolves and dequeues the moved pages, and queues the referrers it could not write', async () => {
  await createPage(storedDocumentPath('notes/target.md'), '# Target\n');
  const moved = await createPage(storedDocumentPath('notes/moved.md'), 'Up to [[target]].\n');
  const referrer = await createPage(
    storedDocumentPath('notes/referrer.md'),
    'See [[notes/moved]].\n',
  );
  await mirror();
  await db.query(
    "INSERT INTO link_resolve_queue (source_id, enqueued_at) SELECT id, 0 FROM lg_doc WHERE name = 'notes/moved.md'",
  );
  const queued = () =>
    rows(
      'SELECT l.name FROM link_resolve_queue q JOIN lg_doc l ON l.id = q.source_id ORDER BY l.name',
    );
  expect(await queued()).toEqual([{ name: 'notes/moved.md' }]);

  await db.transaction((tx) =>
    writeRewrittenPageLinks(tx, { rewritten: [], moved: [moved], requeued: [referrer] }, clock),
  );

  expect(await queued()).toEqual([{ name: 'notes/referrer.md' }]);
});

test('a moved page whose re-resolution throws stays queued while the rest of the rewrite commit lands', async () => {
  await createPage(storedDocumentPath('notes/target.md'), '# Target\n');
  const broken = await createPage(storedDocumentPath('notes/broken.md'), 'Up to [[target]].\n');
  const healthy = await createPage(storedDocumentPath('notes/healthy.md'), 'Up to [[target]].\n');
  await mirror();
  await db.query(
    "INSERT INTO link_resolve_queue (source_id, enqueued_at) SELECT id, 0 FROM lg_doc WHERE name IN ('notes/broken.md', 'notes/healthy.md')",
  );
  await db.query("UPDATE lg_doc SET links = '[[0,' WHERE doc_id = ?", [broken]);
  await db.query("INSERT INTO lg_rename (rename_id, expires_at) VALUES ('rename-1', 9e15)");

  await db.transaction((tx) =>
    writeRewrittenPageLinks(
      tx,
      { closesRenameWindow: 'rename-1', rewritten: [], moved: [broken, healthy] },
      clock,
    ),
  );

  expect(
    await rows(
      'SELECT l.name FROM link_resolve_queue q JOIN lg_doc l ON l.id = q.source_id ORDER BY l.name',
    ),
  ).toEqual([{ name: 'notes/broken.md' }]);
  expect(await rows('SELECT COUNT(*) AS open FROM lg_rename')).toEqual([{ open: 0 }]);
});

test('restoring a deleted page writes its link rows again from its mirrored head', async () => {
  await createPage(storedDocumentPath('notes/target.md'), '# Target\n');
  await createPage(storedDocumentPath('notes/guide.md'), GUIDE);
  await mirror();
  expect(await tables()).toEqual(GUIDE_TABLES);

  const deleted = await storage.docRegistry.delete({
    scope: 'doc',
    path: storedDocumentPath('notes/guide.md'),
    attribution,
  });
  if (!deleted.ok || deleted.tombstone === undefined) throw new Error('the delete failed');
  const restored = await storage.docRegistry.restoreDeleted?.({
    tombstone: deleted.tombstone,
    attribution,
  });

  expect(restored?.ok).toBe(true);
  expect(await tables()).toEqual(GUIDE_TABLES);
});

test('restoring a deleted folder writes the link rows of its pages again from their mirrored heads', async () => {
  await createPage(storedDocumentPath('notes/target.md'), '# Target\n');
  await createPage(storedDocumentPath('notes/guide.md'), GUIDE);
  await mirror();

  const deleted = await storage.docRegistry.delete({
    scope: 'subtree',
    path: 'notes',
    attribution,
  });
  if (!deleted.ok || deleted.tombstone === undefined) throw new Error('the folder delete failed');
  expect(await names()).toEqual([]);
  const restored = await storage.docRegistry.restoreDeleted?.({
    tombstone: deleted.tombstone,
    attribution,
  });

  expect(restored?.ok).toBe(true);
  expect(await tables()).toEqual(GUIDE_TABLES);
});

test('a text file is a link target with a catalog row and writes no link rows of its own', async () => {
  await createPage(storedDocumentPath('notes/target.md'), '# Target\n');
  await createPage(storedDocumentPath('notes/guide.txt'), GUIDE);

  expect(await mirror()).toEqual([1, 1]);
  const written = await tables();
  expect(written.doc).toEqual([
    {
      name: 'notes/guide.txt',
      id_key: 'notes/guide.txt',
      path_slug: 'notes-guide-txt',
      base_slug: 'guide-txt',
      indexed: 1,
      title: null,
      meta: null,
      links: '[]',
      deps: '[]',
      tags_lit: '[]',
    },
    TARGET_ROW,
  ]);
  expect({ ...written, doc: [] }).toEqual({ doc: [], edge: [], ext: [], dep: [], tag: [] });
});

test('a markdown link to a text file resolves to that text document', async () => {
  await createPage(storedDocumentPath('notes/run.sh'), 'echo hi\n');
  await createPage(storedDocumentPath('notes/guide.md'), 'Run [the script](run.sh) first.\n');
  await mirror();

  expect((await tables()).edge).toEqual([
    {
      source: 'notes/guide.md',
      target: 'notes/run.sh',
      target_doc: 'notes/run.sh',
      anchor: null,
      form: 'markdown',
    },
  ]);
});

test('moving a mirrored page into a skill path leaves it unmirrored with no link rows, and moving it back writes them again', async () => {
  await createPage(storedDocumentPath('notes/target.md'), '# Target\n');
  await createPage(storedDocumentPath('notes/guide.md'), GUIDE);
  await mirror();
  expect(await tables()).toEqual(GUIDE_TABLES);

  const intoSkill = await storage.docRegistry.rename({
    scope: 'doc',
    from: storedDocumentPath('notes/guide.md'),
    to: storedDocumentPath('.claude/skills/helper/SKILL.md'),
    attribution,
  });
  expect(intoSkill).toMatchObject({ ok: true });
  await mirror();

  const asSkill = await tables();
  expect(asSkill.doc).toEqual([
    expect.objectContaining({
      name: '.claude/skills/helper/SKILL.md',
      indexed: 0,
      title: null,
      meta: null,
      links: '[]',
      deps: '[]',
      tags_lit: '[]',
    }),
    TARGET_ROW,
  ]);
  expect({ edge: asSkill.edge, ext: asSkill.ext, dep: asSkill.dep, tag: asSkill.tag }).toEqual({
    edge: [],
    ext: [],
    dep: [],
    tag: [],
  });

  const back = await storage.docRegistry.rename({
    scope: 'doc',
    from: storedDocumentPath('.claude/skills/helper/SKILL.md'),
    to: storedDocumentPath('notes/guide.md'),
    attribution,
  });
  expect(back).toMatchObject({ ok: true });
  await mirror();
  expect(await tables()).toEqual(GUIDE_TABLES);
});

test('renaming a page into a text file drops its link rows and renaming it back writes them again', async () => {
  await createPage(storedDocumentPath('notes/target.md'), '# Target\n');
  await createPage(storedDocumentPath('notes/guide.md'), GUIDE);
  await mirror();
  expect(await tables()).toEqual(GUIDE_TABLES);

  const toText = await storage.docRegistry.rename({
    scope: 'doc',
    from: storedDocumentPath('notes/guide.md'),
    to: storedDocumentPath('notes/guide.txt'),
    attribution,
  });
  expect(toText).toMatchObject({ ok: true });
  const asText = await tables();
  expect(
    await rows<{ name: string }>("SELECT name FROM docs WHERE name GLOB 'guide.txt*'"),
  ).toEqual([{ name: 'guide.txt' }]);
  expect({ edge: asText.edge, ext: asText.ext, dep: asText.dep, tag: asText.tag }).toEqual({
    edge: [],
    ext: [],
    dep: [],
    tag: [],
  });

  const back = await storage.docRegistry.rename({
    scope: 'doc',
    from: storedDocumentPath('notes/guide.txt'),
    to: storedDocumentPath('notes/guide.md'),
    attribution,
  });
  expect(back).toMatchObject({ ok: true });
  expect(await tables()).toEqual(GUIDE_TABLES);
});

test('a deleted page brought back over a stored file it was swapped for is cataloged with its link rows in the swap', async () => {
  await createPage(storedDocumentPath('notes/target.md'), '# Target\n');
  const guide = await createPage(storedDocumentPath('notes/guide.md'), GUIDE);
  await mirror();
  const deleted = await storage.docRegistry.delete({
    scope: 'doc',
    path: storedDocumentPath('notes/guide.md'),
    attribution,
  });
  expect(deleted.ok).toBe(true);
  expect(await names()).toEqual(['notes/target.md']);

  const stored = await storage.docRegistry.createAsset({
    folder: 'notes',
    filename: 'guide.md',
    ext: TEXT_ASSET_CLASS,
    sha256: createHash('sha256').update(GUIDE).digest('hex'),
    byteLength: new TextEncoder().encode(GUIDE).byteLength,
    contentType: 'text/plain; charset=utf-8',
    uploadedBy: 'agent-links',
    uploadedVia: attribution.session,
    now: new Date(clock),
  });
  if (!stored.ok) throw new Error(`storing the file failed: ${stored.reason}`);
  const record = storage.docRegistry.resolveAssetPath(stored.record.path);
  if (record === undefined) throw new Error('the stored file is not live');
  const swapped = await storage.docRegistry.swapAssetForDocument({
    path: 'notes/guide.md',
    expectedEtag: assetEtagOf(record),
    text: GUIDE,
    restores: guide,
    attribution,
  });

  expect(swapped).toMatchObject({ ok: true, state: 'restored' });
  expect(await tables()).toEqual(GUIDE_TABLES);
});

test('restoring a page whose stored head fails manifest validation succeeds without link rows and names the page in a warning', async () => {
  await createPage(storedDocumentPath('notes/target.md'), '# Target\n');
  const guide = await createPage(storedDocumentPath('notes/guide.md'), GUIDE);
  await mirror();
  const deleted = await storage.docRegistry.delete({
    scope: 'doc',
    path: storedDocumentPath('notes/guide.md'),
    attribution,
  });
  if (!deleted.ok || deleted.tombstone === undefined) throw new Error('the delete failed');
  await db.query('UPDATE doc_md_heads SET total_bytes = total_bytes + 1 WHERE doc_id = ?', [guide]);

  const restored = await storage.docRegistry.restoreDeleted?.({
    tombstone: deleted.tombstone,
    attribution,
  });

  expect(restored?.ok).toBe(true);
  expect(await guideRow()).toMatchObject({ indexed: 0, links: '[]', deps: '[]' });
  expect(await rows('SELECT target FROM lg_edge')).toEqual([]);
  expect(linkWarnings).toEqual([
    {
      message:
        'link tables left a page without link rows because its stored head failed manifest validation',
      data: expect.objectContaining({ docId: guide }),
    },
  ]);
});

test('a page more than 1,024 folders deep is cataloged under its live name', async () => {
  const deep = storedDocumentPath(`${Array.from({ length: 1_100 }, () => 'd').join('/')}/page.md`);
  await createPage(deep, '# Deep\n');

  expect(await names()).toEqual([deep]);
});

const EDITED_GUIDE = [
  '---',
  'tags: [topic/other]',
  '---',
  '# Guide',
  '',
  'See [the target](target.md#setup) for setup.',
  '',
  'Read [the documentation](https://example.com/docs) before you start.',
  '',
].join('\n');

const SOURCE_ID = 'SELECT id FROM lg_doc WHERE name = ?';

async function linkRowsOf(name: string) {
  const of = async (sql: string) => (await db.query(sql, [name])).rows;
  return {
    doc: await of('SELECT indexed, title, meta, links, deps, tags_lit FROM lg_doc WHERE name = ?'),
    edge: await of(
      `SELECT e.target, t.name AS target_doc, e.anchor, e.form FROM lg_edge e
         LEFT JOIN lg_doc t ON t.id = e.target_id WHERE e.source_id = (${SOURCE_ID}) ORDER BY e.target`,
    ),
    ext: await of(`SELECT url, label FROM lg_ext WHERE source_id = (${SOURCE_ID}) ORDER BY url`),
    dep: await of(`SELECT key FROM lg_dep WHERE source_id = (${SOURCE_ID}) ORDER BY key`),
    tag: await of(`SELECT tag FROM lg_tag WHERE source_id = (${SOURCE_ID}) ORDER BY tag`),
  };
}

test('an edit that changes a link anchor and form and an external label, and removes a link leaves the rows a fresh write of the same text has', async () => {
  await createPage(storedDocumentPath('notes/target.md'), '# Target\n');
  const guide = await createPage(storedDocumentPath('notes/guide.md'), GUIDE);
  await mirror();
  expect(await tables()).toEqual(GUIDE_TABLES);

  await editPage(guide, EDITED_GUIDE);
  await mirror();
  await createPage(storedDocumentPath('notes/fresh.md'), EDITED_GUIDE);
  await mirror();

  const edited = await linkRowsOf('notes/guide.md');
  expect(edited.edge).toEqual([
    {
      target: 'notes/target.md',
      target_doc: 'notes/target.md',
      anchor: 'setup',
      form: 'markdown',
    },
  ]);
  expect(edited.ext).toEqual([
    {
      url: 'https://example.com/docs',
      label: 'the documentation',
    },
  ]);
  expect(edited).toEqual(await linkRowsOf('notes/fresh.md'));
});

async function guideRow() {
  return (await tables()).doc.find((row) => (row as { name: string }).name === 'notes/guide.md');
}

test('a page whose stored links would exceed a Durable Object value keeps its head mirror, is marked, and returns once it shrinks', async () => {
  await createPage(storedDocumentPath('notes/target.md'), '# Target\n');
  const guide = await createPage(storedDocumentPath('notes/guide.md'), GUIDE);
  await mirror();
  const lines = Array.from(
    { length: 24_000 },
    (_, index) =>
      `- Entry ${index} points at [[notes/the-index-entry-number-${index}-kept-for-reference]].`,
  );
  const before = getMetrics().linkTablesOversizedPages;

  await editPage(guide, `# Index\n\n${lines.join('\n')}\n`);

  expect(await mirror()).toEqual([13]);
  expect(getMetrics().linkTablesOversizedPages - before).toBe(1);
  expect(
    await rows(
      `SELECT (SELECT COUNT(*) FROM doc_md_chunks c JOIN docs d ON d.doc_id = c.doc_id WHERE d.name = 'guide.md') > 0 AS chunks`,
    ),
  ).toEqual([{ chunks: 1 }]);
  expect(await tables()).toEqual({
    doc: [
      {
        name: 'notes/guide.md',
        id_key: 'notes/guide',
        path_slug: 'notes-guide',
        base_slug: 'guide',
        indexed: 2,
        title: 'Index',
        meta: null,
        links: '[]',
        deps: '[]',
        tags_lit: '[]',
      },
      TARGET_ROW,
    ],
    edge: [],
    ext: [],
    dep: [],
    tag: [],
  });
  expect(linkWarnings).toEqual([
    {
      message: 'link tables left out a page whose stored links exceed the row limit',
      data: {
        docId: guide,
        rowBytes: 1_260_890,
        pageBytes: 1_260_890,
        rowLimit: 1_048_576,
        pageLimit: 4_194_304,
        links: 24_000,
      },
    },
  ]);

  await editPage(guide, GUIDE);
  await mirror();

  expect(await tables()).toEqual(GUIDE_TABLES);
});

test('one external link whose URL is longer than the row limit leaves the page out of the link tables', async () => {
  await createPage(storedDocumentPath('notes/target.md'), '# Target\n');
  const guide = await createPage(storedDocumentPath('notes/guide.md'), GUIDE);
  await mirror();
  const url = `https://example.com/${'a'.repeat(1_100_000)}`;
  const before = getMetrics().linkTablesOversizedPages;

  await editPage(guide, `# Long\n\nSee [the reference](${url}) first.\n`);
  await mirror();

  expect(getMetrics().linkTablesOversizedPages - before).toBe(1);
  expect(await guideRow()).toEqual({
    name: 'notes/guide.md',
    id_key: 'notes/guide',
    path_slug: 'notes-guide',
    base_slug: 'guide',
    indexed: 2,
    title: 'Long',
    meta: null,
    links: '[]',
    deps: '[]',
    tags_lit: '[]',
  });
  expect(await rows('SELECT url FROM lg_ext')).toEqual([]);
  expect(linkWarnings).toEqual([
    {
      message: 'link tables left out a page whose stored links exceed the row limit',
      data: {
        docId: guide,
        rowBytes: 1_100_033,
        pageBytes: 1_100_033,
        rowLimit: 1_048_576,
        pageLimit: 4_194_304,
        links: 1,
      },
    },
  ]);
});

test.each([
  ['a quote-heavy label', '"'.repeat(1_000_000), 2_000_030, 2_000_043],
  ['a control-character label', '\u0001'.repeat(400_000), 2_400_030, 2_400_043],
])(
  'one external link with %s fits as raw text but not as the bound JSON value, so the page is left out',
  async (_label, filler, rowBytes, pageBytes) => {
    await createPage(storedDocumentPath('notes/target.md'), '# Target\n');
    const guide = await createPage(storedDocumentPath('notes/guide.md'), GUIDE);
    await mirror();
    const before = getMetrics().linkTablesOversizedPages;

    await editPage(guide, `# Escaped\n\nSee [${filler}](https://example.com/a) end.\n`);
    await mirror();

    expect(getMetrics().linkTablesOversizedPages - before).toBe(1);
    expect(await guideRow()).toMatchObject({
      indexed: 2,
      title: 'Escaped',
      links: '[]',
      deps: '[]',
    });
    expect(await rows('SELECT url FROM lg_ext')).toEqual([]);
    expect(await rows('SELECT target FROM lg_edge')).toEqual([]);
    expect(linkWarnings.map((warning) => warning.data)).toEqual([
      { docId: guide, rowBytes, pageBytes, rowLimit: 1_048_576, pageLimit: 4_194_304, links: 1 },
    ]);
  },
);

test('a page whose title and metadata alone exceed the limit is left out without them', async () => {
  await createPage(storedDocumentPath('notes/target.md'), '# Target\n');
  const guide = await createPage(storedDocumentPath('notes/guide.md'), GUIDE);
  await mirror();

  await editPage(
    guide,
    `---\ncategory: ${'c'.repeat(1_100_000)}\n---\n# Huge\n\nSee [[notes/target]].\n`,
  );
  await mirror();

  expect(await guideRow()).toMatchObject({ indexed: 2, title: null, meta: null, links: '[]' });
  expect(await rows('SELECT target FROM lg_edge')).toEqual([]);
});

const NESTED_GUIDE = GUIDE.replace('tags: [topic/sub]', 'tags: [a/b/c, a/b/d]');

test('a nested tag still stores every prefix once', async () => {
  await createPage(storedDocumentPath('notes/target.md'), '# Target\n');
  await createPage(storedDocumentPath('notes/guide.md'), NESTED_GUIDE);
  await mirror();

  expect(await rows('SELECT t.tag FROM lg_tag t ORDER BY t.tag')).toEqual([
    { tag: 'a' },
    { tag: 'a/b' },
    { tag: 'a/b/c' },
    { tag: 'a/b/d' },
  ]);
});

test('a deep tag whose prefixes exceed the page budget leaves the page out, returns once it shrinks, and a delete removes a large prefix set', async () => {
  await createPage(storedDocumentPath('notes/target.md'), '# Target\n');
  const guide = await createPage(storedDocumentPath('notes/guide.md'), GUIDE);
  await mirror();
  const deep = Array.from({ length: 3_000 }, (_, index) => `s${index}`).join('/');
  const before = getMetrics().linkTablesOversizedPages;

  await editPage(guide, `---\ntags: [${deep}]\n---\n# Deep\n\nSee [[notes/target]].\n`);
  await mirror();

  expect(getMetrics().linkTablesOversizedPages - before).toBe(1);
  expect(await guideRow()).toMatchObject({ indexed: 2, title: 'Deep', tags_lit: '[]' });
  expect(await rows('SELECT COUNT(*) AS n FROM lg_tag')).toEqual([{ n: 0 }]);
  expect(linkWarnings.map((warning) => warning.data)).toEqual([
    {
      docId: guide,
      rowBytes: 33_917,
      pageBytes: 4_200_176,
      rowLimit: 1_048_576,
      pageLimit: 4_194_304,
      links: 1,
    },
  ]);

  await editPage(guide, GUIDE);
  await mirror();
  expect(await tables()).toEqual(GUIDE_TABLES);

  const wide = Array.from({ length: 600 }, (_, index) => `w${index}`).join('/');
  await editPage(guide, `---\ntags: [${wide}]\n---\n# Wide\n`);
  await mirror();
  expect(await rows('SELECT COUNT(*) AS n FROM lg_tag')).toEqual([{ n: 600 }]);

  const deleted = await storage.docRegistry.delete({
    scope: 'doc',
    path: storedDocumentPath('notes/guide.md'),
    attribution,
  });

  expect(deleted.ok).toBe(true);
  expect(await rows('SELECT COUNT(*) AS n FROM lg_tag')).toEqual([{ n: 0 }]);
});

const LINK_TABLES = [
  'lg_doc',
  'lg_edge',
  'lg_ext',
  'lg_dep',
  'lg_tag',
  'link_resolve_queue',
  'link_resolve_pending',
  'lg_mirror_wait',
  'lg_rename',
  'lg_state',
  'lg_backfill_retry',
];

async function asEarlierVersion(run: () => Promise<void>): Promise<void> {
  await db.transaction((tx) => {
    for (const table of LINK_TABLES)
      tx.query(`CREATE TEMP TABLE before_${table} AS SELECT * FROM ${table}`);
  });
  await run();
  await db.transaction((tx) => {
    for (const table of LINK_TABLES) {
      tx.query(`DELETE FROM ${table}`);
      tx.query(`INSERT INTO ${table} SELECT * FROM before_${table}`);
      tx.query(`DROP TABLE before_${table}`);
    }
  });
}

test('the first mirror write of a page that has no catalog row catalogs it and writes its link rows', async () => {
  await createPage(storedDocumentPath('notes/target.md'), '# Target\n');
  await asEarlierVersion(async () => {
    await createPage(storedDocumentPath('notes/guide.md'), GUIDE);
  });
  expect(await names()).toEqual(['notes/target.md']);

  await mirror();

  expect(await tables()).toEqual(GUIDE_TABLES);
});

test('moving a folder of mirrored pages that have no catalog row catalogs them without writing their link rows, and the next mirror write fills them in', async () => {
  await createPage(storedDocumentPath('notes/target.md'), '# Target\n');
  const created: DocId[] = [];
  await asEarlierVersion(async () => {
    created.push(await createPage(storedDocumentPath('notes/guide.md'), GUIDE));
    clock += 60_000;
    await new HeadMirrorProjection(db).alarm();
  });
  expect(await names()).toEqual(['notes/target.md']);

  const moved = await storage.docRegistry.rename({
    scope: 'subtree',
    from: 'notes',
    to: 'archive/notes',
    attribution,
  });

  expect(moved.ok).toBe(true);
  expect(
    await rows(
      "SELECT name, indexed, links, deps FROM lg_doc WHERE name = 'archive/notes/guide.md'",
    ),
  ).toEqual([{ name: 'archive/notes/guide.md', indexed: 0, links: '[]', deps: '[]' }]);
  expect(
    await rows(
      `SELECT (SELECT COUNT(*) FROM lg_edge) AS edge, (SELECT COUNT(*) FROM lg_ext) AS ext,
         (SELECT COUNT(*) FROM lg_dep) AS dep, (SELECT COUNT(*) FROM lg_tag) AS tag`,
    ),
  ).toEqual([{ edge: 0, ext: 0, dep: 0, tag: 0 }]);

  const [guide] = created;
  if (guide === undefined) throw new Error('the earlier version did not create the guide');
  await editPage(guide, `${GUIDE}\nOne more line.\n`);
  await mirror();

  expect(
    await rows("SELECT indexed, links FROM lg_doc WHERE name = 'archive/notes/guide.md'"),
  ).toEqual([{ indexed: 1, links: '[[0,"notes/target",null],[2,"spec.md"]]' }]);
});

test('an edit that rewords only the sentences around links writes no link rows', async () => {
  await createPage(storedDocumentPath('notes/target.md'), '# Target\n');
  const guide = await createPage(storedDocumentPath('notes/guide.md'), GUIDE);
  await mirror();

  await editPage(
    guide,
    GUIDE.replace('for setup.', 'for the full setup.').replace('next.', 'before you start.'),
  );

  expect(await mirror()).toEqual([0]);
  expect(await tables()).toEqual(GUIDE_TABLES);
});

test('aborting an import with link tables on empties every link table', async () => {
  await createPage(storedDocumentPath('notes/target.md'), '# Target\n');
  await createPage(storedDocumentPath('notes/guide.md'), GUIDE);
  await mirror();
  expect(await tables()).toEqual(GUIDE_TABLES);

  await db.transaction((tx) => wipeBrainImport(tx, { brainId }));

  expect(
    await rows(
      `SELECT (SELECT COUNT(*) FROM lg_doc) AS doc, (SELECT COUNT(*) FROM lg_edge) AS edge,
         (SELECT COUNT(*) FROM lg_ext) AS ext, (SELECT COUNT(*) FROM lg_dep) AS dep,
         (SELECT COUNT(*) FROM lg_tag) AS tag`,
    ),
  ).toEqual([{ doc: 0, edge: 0, ext: 0, dep: 0, tag: 0 }]);
});

test('a catalog row must name a document that exists', async () => {
  await expect(
    db.query("INSERT INTO lg_doc (doc_id, name, id_key) VALUES ('missing', 'notes/x', 'notes/x')"),
  ).rejects.toThrow(/FOREIGN KEY constraint failed/);
});

test('a catalog row an earlier version left under a name another page now takes is replaced instead of failing the write', async () => {
  await createPage(storedDocumentPath('notes/target.md'), '# Target\n');
  await createPage(storedDocumentPath('notes/guide.md'), GUIDE);
  await mirror();
  await asEarlierVersion(async () => {
    const renamed = await storage.docRegistry.rename({
      scope: 'doc',
      from: storedDocumentPath('notes/target.md'),
      to: storedDocumentPath('notes/moved.md'),
      attribution,
    });
    expect(renamed.ok).toBe(true);
  });
  expect(await names()).toEqual(['notes/guide.md', 'notes/target.md']);

  await createPage(storedDocumentPath('notes/target.md'), '# New target\n');

  expect(await names()).toEqual(['notes/guide.md', 'notes/moved.md', 'notes/target.md']);
  await mirror();
  expect((await tables()).doc).toEqual([
    GUIDE_TABLES.doc[0],
    {
      ...TARGET_ROW,
      name: 'notes/moved.md',
      id_key: 'notes/moved',
      path_slug: 'notes-moved',
      base_slug: 'moved',
      indexed: 0,
      title: null,
    },
    { ...TARGET_ROW, title: 'New target' },
  ]);
});
