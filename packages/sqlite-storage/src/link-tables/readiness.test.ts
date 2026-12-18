import { randomUUID } from 'node:crypto';
import type { DocumentPath } from '@inkeep/openknowledge-core/document-path';
import { storedDocumentPath } from '@inkeep/openknowledge-core/document-path';
import {
  type DocId,
  getMetrics,
  LinkIndexUnavailableError,
  setRuntimeLoggerFactory,
} from '@inkeep/openknowledge-server/storage-runtime';
import { afterEach, beforeEach, expect, onTestFinished, test, vi } from 'vitest';
import * as Y from 'yjs';
import { ARCHIVE_OFF } from '../archive/archive-mode.ts';
import { wipeBrainImport } from '../brain-import/apply.ts';
import { type BrainStorageBundle, createBrainStorageProviders } from '../brain-storage.ts';
import type { BrainTransaction, WriteEntity } from '../db/contract.ts';
import { applyMigrationBundle } from '../db/migration-bundle.ts';
import { migrations } from '../db/migrations.generated.ts';
import { type NodeBrainDb, openNodeSqliteDb } from '../db/open.ts';
import {
  createTestRebuildGuard,
  withTestRebuildGuard,
} from '../persistence/rebuild-guard.test-helper.ts';
import { SEARCH_JOB_MAX_ATTEMPTS } from '../registry/search-jobs/search-job-statements.ts';
import { HeadMirrorProjection } from '../search-projection.ts';
import {
  LINK_TABLES_BACKFILL_MAX_ATTEMPTS,
  type LinkTablesBackfillStep,
  linkTablesBackfillDueQuery,
  rearmParkedBackfillPages,
  runLinkTablesBackfill,
} from './backfill.ts';
import { LINK_TABLES_VERSION, markLinkTablesBuilt } from './built-marker.ts';
import {
  mirrorWaitDueQuery,
  mirrorWaitingHeads,
  openImportWindow,
  settleMirrorWaits,
  sharedWaitingHeadMirror,
} from './mirror-wait.ts';
import { LINK_RESOLVE_MAX_ATTEMPTS, LINK_RESOLVE_PARKED_AT, runLinkResolveQueue } from './queue.ts';
import {
  closeLinkRenameWindow,
  LINK_RENAME_WINDOW_TTL_MS,
  linkTablesReadiness,
  openLinkRenameWindow,
  readWhenLinkTablesReady,
} from './readiness.ts';
import { linkTablesReader, storedLinkReads } from './reads.ts';
import { waitForRenameMirror } from './rename-wait.ts';

const attribution = { actor: 'agent-links', session: 'link-readiness-test', summary: undefined };

let clock: number;
let db: NodeBrainDb;
let brainId: string;
let storage: BrainStorageBundle;
let releaseLease: () => Promise<void>;
let readinessLogs: Array<Record<string, unknown>>;
let backfillWarnings: Array<Record<string, unknown>>;
let batchFailures: Array<Record<string, unknown>>;
let mirrorWaitWarnings: Array<Record<string, unknown>>;
let committedWrites: WriteEntity[][];

beforeEach(async ({ onTestFinished }) => {
  clock = 1_800_000_000_000;
  committedWrites = [];
  readinessLogs = [];
  backfillWarnings = [];
  batchFailures = [];
  mirrorWaitWarnings = [];
  const quiet = () => {};
  const runtimeLoggers = setRuntimeLoggerFactory((name) => ({
    error: quiet,
    debug: quiet,
    warn: (data, message) => {
      const record = { message, ...(data as Record<string, unknown>) };
      if (name === 'sqlite-storage:link-mirror-wait') mirrorWaitWarnings.push(record);
      else if (name !== 'sqlite-storage:link-tables-backfill') return;
      else if (message.startsWith('link tables backfill batch failed')) batchFailures.push(record);
      else backfillWarnings.push(record);
    },
    info: (data, message) => {
      if (name === 'sqlite-storage:link-readiness')
        readinessLogs.push({ message, ...(data as Record<string, unknown>) });
    },
  }));
  onTestFinished(() => {
    setRuntimeLoggerFactory(runtimeLoggers);
  });
  db = openNodeSqliteDb(':memory:', {
    now: () => clock,
    onWrites: (written) => committedWrites.push([...written].sort()),
  });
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

async function createPage(name: DocumentPath, text: string): Promise<DocId> {
  const source = new Y.Doc();
  source.getText('source').insert(0, text);
  const created = await storage.docRegistry.createSeeded(
    name,
    attribution,
    Y.encodeStateAsUpdate(source),
  );
  source.destroy();
  if (!created.ok) throw new Error(`creating ${name} failed: ${JSON.stringify(created)}`);
  return created.id;
}

async function mirror(): Promise<void> {
  clock += 60_000;
  await new HeadMirrorProjection(db).alarm();
}

function readiness() {
  return db.transaction((tx) => linkTablesReadiness(tx, clock), { mode: 'deferred' });
}

async function rows<T>(sql: string, params: readonly unknown[] = []): Promise<T[]> {
  return (await db.query<T>(sql, params)).rows;
}

async function backfillToEnd(): Promise<LinkTablesBackfillStep[]> {
  const steps: LinkTablesBackfillStep[] = [];
  for (let pass = 0; pass < 200; pass++) {
    const result = await runLinkTablesBackfill(db, { budgetMs: 0 });
    steps.push(...result.steps);
    if (result.settled) return steps;
  }
  throw new Error('the backfill did not finish');
}

async function dueAt(query: { readonly due: string }): Promise<number | null> {
  const [row] = await rows<{ due: number | null }>(`SELECT MIN(due) AS due FROM (${query.due})`);
  return row?.due ?? null;
}

async function resolvedEdges(): Promise<
  Array<{ source: string; target: string; resolved: string | null }>
> {
  return rows(
    `SELECT s.name AS source, e.target, t.name AS resolved FROM lg_edge e
       JOIN lg_doc s ON s.id = e.source_id LEFT JOIN lg_doc t ON t.id = e.target_id
      ORDER BY s.name, e.target`,
  );
}

async function seedLinkedPages(): Promise<DocId[]> {
  const ids = [
    await createPage(storedDocumentPath('notes/a.md'), '# A\n\nTo [[notes/b]] and [[c]].\n'),
    await createPage(storedDocumentPath('notes/b.md'), '# B\n\nBack to [[a]].\n'),
    await createPage(
      storedDocumentPath('c.md'),
      '# C\n\nUp to [the b page](notes/b.md) and [[ghost]].\n',
    ),
  ];
  await mirror();
  await backfillToEnd();
  return ids;
}

async function seedParkedBackfillPage() {
  const document = new Y.Doc();
  onTestFinished(() => document.destroy());
  document.getText('source').insert(0, '# Source\n\n[[target]]\n');
  await createPage(storedDocumentPath('target.md'), '# Target\n');
  const created = await storage.docRegistry.createSeeded(
    storedDocumentPath('source.md'),
    attribution,
    Y.encodeStateAsUpdate(document),
  );
  if (!created.ok) throw new Error(`creating source failed: ${JSON.stringify(created)}`);
  await mirror();

  const backlinkCounts = () =>
    storedLinkReads(db, brainId).read((links) => links.backlinkCounts(['target']));
  await expect(backlinkCounts()).resolves.toEqual({ target: 1 });
  await db.query(
    'INSERT INTO lg_backfill_retry (doc_id, attempts, available_at) VALUES (?, ?, ?)',
    [created.id, LINK_TABLES_BACKFILL_MAX_ATTEMPTS, LINK_RESOLVE_PARKED_AT],
  );
  expect(await dueAt(linkTablesBackfillDueQuery())).toBeNull();
  expect(await readiness()).toEqual({ kind: 'ready' });
  await expect(backlinkCounts()).resolves.toEqual({ target: 1 });
  const unindexed = () =>
    storedLinkReads(db, brainId).read((links) => links.unindexedDocuments(20));
  await expect(unindexed()).resolves.toEqual({
    pages: [{ docId: created.id, path: 'source.md' }],
    total: 1,
  });
  return { document, backlinkCounts, unindexed };
}

async function runLinkMaintenancePass() {
  await mirror();
  await settleMirrorWaits(db);
  await runLinkResolveQueue(db);
  await runLinkTablesBackfill(db);
}

async function parkPageFromEarlierIndexVersion(path: string): Promise<string> {
  const [page] = await rows<{ doc_id: string }>('SELECT doc_id FROM lg_doc WHERE name = ?', [path]);
  if (page === undefined) throw new Error(`Expected ${path} in the link catalog`);
  await db.transaction((tx) => {
    tx.query('INSERT INTO lg_backfill_retry (doc_id, attempts, available_at) VALUES (?, ?, ?)', [
      page.doc_id,
      LINK_TABLES_BACKFILL_MAX_ATTEMPTS,
      LINK_RESOLVE_PARKED_AT,
    ]);
    tx.query("UPDATE lg_state SET value = '0' WHERE key = 'built_version'");
  });
  return page.doc_id;
}

const LINKED_EDGES = [
  { source: 'c.md', target: 'ghost', resolved: null },
  { source: 'c.md', target: 'notes/b.md', resolved: 'notes/b.md' },
  { source: 'notes/a.md', target: 'c.md', resolved: 'c.md' },
  { source: 'notes/a.md', target: 'notes/b.md', resolved: 'notes/b.md' },
  { source: 'notes/b.md', target: 'notes/a.md', resolved: 'notes/a.md' },
];

test('opening cloud storage over an empty catalog marks the link tables built, so its first pages are ready without a backfill pass', async () => {
  expect(await rows('SELECT key, value FROM lg_state')).toEqual([
    { key: 'built_version', value: LINK_TABLES_VERSION },
  ]);
  await createPage(storedDocumentPath('first.md'), '# First\n');

  expect(await readiness()).toEqual({ kind: 'ready' });
  expect(await backfillToEnd()).toEqual([]);
});

test('opening cloud storage over pages written before the link tables were built leaves them to the backfill', async () => {
  await createPage(storedDocumentPath('first.md'), '# First\n');
  await db.query('DELETE FROM lg_state');

  const reopened = await createBrainStorageProviders({
    archive: ARCHIVE_OFF,
    db,
    brainId,
    holderId: randomUUID(),
    persistedSearch: true,
    heartbeatIntervalMs: false,
  });

  expect(await readiness()).toEqual({ kind: 'not-ready', condition: 'backfill' });
  expect(await backfillToEnd()).toEqual([
    { kind: 'cataloged', pages: 1, done: false },
    { kind: 'indexed', pages: 1, done: true },
  ]);
  expect(await rows('SELECT key, value FROM lg_state')).toEqual([
    { key: 'built_version', value: LINK_TABLES_VERSION },
  ]);
  expect(await readiness()).toEqual({ kind: 'ready' });
  await reopened.collaborationPersistence.drain?.(5000);
});

test('the backfill derives the head of a page the mirror has not written yet, so the built tables hold its links', async () => {
  await createPage(storedDocumentPath('notes/a.md'), '# A\n\nTo [[notes/b]].\n');
  await createPage(storedDocumentPath('notes/b.md'), '# B\n');
  await db.query('DELETE FROM lg_state');
  expect(await rows('SELECT doc_id FROM doc_md_heads')).toEqual([]);

  expect(await backfillToEnd()).toEqual([
    { kind: 'cataloged', pages: 2, done: false },
    { kind: 'indexed', pages: 2, done: true },
  ]);

  expect(await resolvedEdges()).toEqual([
    { source: 'notes/a.md', target: 'notes/b.md', resolved: 'notes/b.md' },
  ]);
  expect(await rows('SELECT count(*) AS n FROM doc_md_heads')).toEqual([{ n: 2 }]);
  expect(await readiness()).toEqual({ kind: 'ready' });
});

test('a lagging page whose log cannot be replayed is left to the mirror and does not hold the backfill', async () => {
  await createPage(storedDocumentPath('notes/a.md'), '# A\n\nTo [[notes/b]].\n');
  const corrupt = await createPage(storedDocumentPath('notes/b.md'), '# B\n');
  await db.query(
    'UPDATE doc_updates SET bytes0 = ? WHERE doc_id = ? AND seq = (SELECT max(seq) FROM doc_updates WHERE doc_id = ?)',
    [new Uint8Array([0xff, 0xff, 0xff, 0xff]), corrupt, corrupt],
  );
  await db.query('DELETE FROM lg_state');

  await backfillToEnd();

  expect(await resolvedEdges()).toEqual([
    { source: 'notes/a.md', target: 'notes/b.md', resolved: 'notes/b.md' },
  ]);
  expect(await rows('SELECT doc_id FROM doc_md_heads')).toHaveLength(1);
  expect(await rows('SELECT doc_id FROM lg_backfill_retry')).toEqual([]);
  expect(backfillWarnings.map((entry) => entry.docId)).toEqual([corrupt]);
  expect(await readiness()).toEqual({ kind: 'ready' });
});

test('a rebuild regenerates the link and dependency rows a page lost, even when its links did not change', async () => {
  await seedLinkedPages();
  const depsBefore = await rows('SELECT key FROM lg_dep ORDER BY key');
  expect(depsBefore).not.toEqual([]);
  await db.transaction((tx) => {
    for (const table of ['lg_edge', 'lg_dep']) tx.query(`DELETE FROM ${table}`);
    tx.query("UPDATE lg_state SET value = '1' WHERE key = 'built_version'");
  });

  await backfillToEnd();

  expect(await resolvedEdges()).toEqual(LINKED_EDGES);
  expect(await rows('SELECT key FROM lg_dep ORDER BY key')).toEqual(depsBefore);
  expect(await readiness()).toEqual({ kind: 'ready' });
});

test('a read that finds the tables unbuilt warms them before answering, and refuses when the warm leaves them unbuilt', async () => {
  await createPage(storedDocumentPath('notes/a.md'), '# A\n\nTo [[notes/b]].\n');
  await createPage(storedDocumentPath('notes/b.md'), '# B\n');
  await db.query('DELETE FROM lg_state');
  const targets = (tx: BrainTransaction) =>
    tx.query<{ target: string }>('SELECT target FROM lg_edge').rows.map((row) => row.target);

  await expect(readWhenLinkTablesReady(db, targets, async () => undefined)).rejects.toBeInstanceOf(
    LinkIndexUnavailableError,
  );
  expect(readinessLogs.map((entry) => entry.condition)).toEqual(['backfill']);

  const warmed = readWhenLinkTablesReady(db, targets, async () => {
    await backfillToEnd();
  });

  expect(await warmed).toEqual(['notes/b.md']);
  expect(readinessLogs).toHaveLength(1);
  expect(await readiness()).toEqual({ kind: 'ready' });
});

test('after a version bump the backfill catalogs every page before it resolves any link, and reads refuse until it ends', async () => {
  await seedLinkedPages();
  expect(await resolvedEdges()).toEqual(LINKED_EDGES);
  expect(await readiness()).toEqual({ kind: 'ready' });

  await db.transaction((tx) => {
    for (const table of ['lg_edge', 'lg_ext', 'lg_dep', 'lg_tag', 'lg_doc'])
      tx.query(`DELETE FROM ${table}`);
    tx.query("UPDATE lg_state SET value = '1' WHERE key = 'built_version'");
  });
  expect(await readiness()).toEqual({ kind: 'not-ready', condition: 'backfill' });

  const seen: string[] = [];
  for (let pass = 0; pass < 10; pass++) {
    const result = await runLinkTablesBackfill(db, { budgetMs: 0 });
    const [step] = result.steps;
    if (step === undefined) break;
    const catalogRows = (await rows<{ n: number }>('SELECT count(*) AS n FROM lg_doc'))[0]?.n;
    const edgeRows = (await rows<{ n: number }>('SELECT count(*) AS n FROM lg_edge'))[0]?.n;
    seen.push(`${step.kind} catalog=${catalogRows} edges=${edgeRows} ${(await readiness()).kind}`);
  }
  expect(seen).toEqual([
    'cataloged catalog=3 edges=0 not-ready',
    'indexed catalog=3 edges=5 ready',
  ]);
  expect(await resolvedEdges()).toEqual(LINKED_EDGES);
});

test('the backfill rewrites a page whose rows a past index version left wrong', async () => {
  await seedLinkedPages();
  await db.transaction((tx) => {
    tx.query("UPDATE lg_edge SET target_id = NULL WHERE target = 'notes/b.md'");
    tx.query("UPDATE lg_doc SET id_key = 'stale', path_slug = NULL WHERE name = 'notes/b.md'");
    tx.query("UPDATE lg_state SET value = '0' WHERE key = 'built_version'");
  });
  await backfillToEnd();
  expect(await resolvedEdges()).toEqual(LINKED_EDGES);
  expect(await rows("SELECT id_key, path_slug FROM lg_doc WHERE name = 'notes/b.md'")).toEqual([
    { id_key: 'notes/b', path_slug: 'notes-b' },
  ]);
});

test('rebuilds a version 5.3 link index without the false footnote edge', async () => {
  await createPage(storedDocumentPath('notes/source.md'), '# Source\n');
  await createPage(
    storedDocumentPath('notes/page.md'),
    'See the source.[^note]\n\n[^note]: [source](source.md)\n',
  );
  await mirror();
  await backfillToEnd();

  const staleHref = '[source](source.md)';
  const staleTarget = 'notes/[source](source.md)';
  await db.transaction((tx) => {
    tx.query("UPDATE lg_state SET value = '5.3' WHERE key = 'built_version'");
    tx.query("UPDATE lg_doc SET links = ? WHERE name = 'notes/page.md'", [
      JSON.stringify([
        [2, 'source.md'],
        [2, staleHref],
      ]),
    ]);
    tx.query(
      `INSERT OR REPLACE INTO lg_edge (source_id, target, target_id, anchor, form)
       SELECT id, ?, NULL, NULL, 'markdown' FROM lg_doc WHERE name = 'notes/page.md'`,
      [staleTarget],
    );
  });

  const realEdge = {
    source: 'notes/page.md',
    target: 'notes/source.md',
    resolved: 'notes/source.md',
  };
  expect(await resolvedEdges()).toEqual([
    { source: 'notes/page.md', target: staleTarget, resolved: null },
    realEdge,
  ]);

  await backfillToEnd();

  expect(await readiness()).toEqual({ kind: 'ready' });
  expect(await resolvedEdges()).toEqual([realEdge]);
});

test('a version 6.3 brain resolves balanced inline destinations on its next link read', async () => {
  const source = storedDocumentPath('notes/index.md');
  const target = storedDocumentPath('notes/Shelf (Blue)/Guide.md');
  const staleTarget = 'notes/Shelf (Blue';
  await createPage(target, '# Guide\n');
  await createPage(source, '[guide](Shelf%20(Blue)/Guide.md)\n');
  await mirror();
  await backfillToEnd();

  await db.transaction((tx) => {
    tx.query("UPDATE lg_state SET value = '6.3' WHERE key = 'built_version'");
    tx.query('UPDATE lg_doc SET links = ? WHERE name = ?', [
      JSON.stringify([[2, 'Shelf%20(Blue']]),
      source,
    ]);
    tx.query(
      'UPDATE lg_edge SET target = ?, target_id = NULL WHERE source_id = (SELECT id FROM lg_doc WHERE name = ?)',
      [staleTarget, source],
    );
  });
  expect(await resolvedEdges()).toEqual([{ source, target: staleTarget, resolved: null }]);

  const backlinks = await readWhenLinkTablesReady(
    db,
    (tx) => linkTablesReader(tx, brainId).backlinks(target).answer,
    async () => {
      await backfillToEnd();
    },
  );
  expect(backlinks.map((entry) => entry.source)).toEqual([source]);
  expect(await resolvedEdges()).toEqual([{ source, target, resolved: target }]);
});

test('a version 9.3 brain gets the backlink of an angle destination with an escaped bracket on its next link read', async () => {
  const source = storedDocumentPath('notes/index.md');
  const target = storedDocumentPath('notes/Odd Name>)/Guide.md');
  await createPage(storedDocumentPath('notes/Legacy/Guide.md'), '# Guide\n');
  await db.query("UPDATE folders SET name = ?, name_fold = ? WHERE name = 'Legacy'", [
    'Odd Name>)',
    'odd name>)',
  ]);
  await createPage(source, `${String.raw`[guide](<./Odd Name\>)/Guide.md>)`}\n`);
  await mirror();
  await backfillToEnd();

  await db.transaction((tx) => {
    tx.query("UPDATE lg_state SET value = '9.3' WHERE key = 'built_version'");
    tx.query('UPDATE lg_doc SET links = ? WHERE name = ?', [JSON.stringify([]), source]);
    tx.query('DELETE FROM lg_edge WHERE source_id = (SELECT id FROM lg_doc WHERE name = ?)', [
      source,
    ]);
  });
  expect(await resolvedEdges()).toEqual([]);

  const backlinks = await readWhenLinkTablesReady(
    db,
    (tx) => linkTablesReader(tx, brainId).backlinks(target).answer,
    async () => {
      await backfillToEnd();
    },
  );
  expect(backlinks.map((entry) => entry.source)).toEqual([source]);
});

test('a version 11.7 brain drops a typed .md link it had resolved to an .mdx page on its next link read', async () => {
  const source = storedDocumentPath('notes/index.md');
  const target = storedDocumentPath('guides/setup.mdx');
  await createPage(target, '# Setup\n');
  await createPage(source, '[[guides/setup.md]]\n');
  await mirror();
  await backfillToEnd();
  const [edge] = await resolvedEdges();
  expect(edge).toMatchObject({ source, resolved: null });

  await db.transaction((tx) => {
    tx.query("UPDATE lg_state SET value = '11.7' WHERE key = 'built_version'");
    tx.query(
      'UPDATE lg_edge SET target_id = (SELECT id FROM lg_doc WHERE name = ?) WHERE source_id = (SELECT id FROM lg_doc WHERE name = ?)',
      [target, source],
    );
  });
  expect(await resolvedEdges()).toEqual([{ source, target: edge?.target, resolved: target }]);

  const backlinks = await readWhenLinkTablesReady(
    db,
    (tx) => linkTablesReader(tx, brainId).backlinks(target).answer,
    async () => {
      await backfillToEnd();
    },
  );
  expect(backlinks).toEqual([]);
  expect(await resolvedEdges()).toEqual([{ source, target: edge?.target, resolved: null }]);
});

test('a stored head that fails manifest validation during a backfill keeps reads refusing until the mirror replays it', async () => {
  await seedLinkedPages();
  await db.transaction((tx) => {
    tx.query('DELETE FROM lg_edge');
    tx.query("UPDATE lg_state SET value = '0' WHERE key = 'built_version'");
    tx.query(
      "UPDATE doc_md_heads SET total_bytes = total_bytes + 1 WHERE doc_id = (SELECT doc_id FROM lg_doc WHERE name = 'notes/b.md')",
    );
  });
  await backfillToEnd();
  expect(await rows('SELECT cause FROM lg_mirror_wait')).toEqual([{ cause: 'backfill' }]);
  expect(await readiness()).toEqual({ kind: 'not-ready', condition: 'backfill' });
  expect(await resolvedEdges()).toEqual(
    LINKED_EDGES.filter((edge) => edge.source !== 'notes/b.md'),
  );

  await mirror();
  expect(await settleMirrorWaits(db)).toEqual({ settled: 1, remaining: 0 });
  expect(await readiness()).toEqual({ kind: 'ready' });
  expect(await resolvedEdges()).toEqual(LINKED_EDGES);
});

test('a skill head that fails manifest validation during a backfill is rebuilt without holding reads', async () => {
  const skill = await createPage(
    storedDocumentPath('.claude/skills/helper/SKILL.md'),
    'helper steps',
  );
  await mirror();
  await db.transaction((tx) => {
    tx.query("UPDATE lg_state SET value = '0' WHERE key = 'built_version'");
    tx.query('UPDATE doc_md_heads SET total_bytes = total_bytes + 1 WHERE doc_id = ?', [skill]);
  });
  await backfillToEnd();
  expect(await rows('SELECT cause FROM lg_mirror_wait')).toEqual([]);
  expect(await readiness()).toEqual({ kind: 'ready' });

  await mirror();
  expect(await rows('SELECT total_bytes FROM doc_md_heads WHERE doc_id = ?', [skill])).toEqual([
    { total_bytes: Buffer.byteLength('helper steps') },
  ]);
});

test('a replayed head whose mirror job is quarantined stops the wait and names the page in a warning', async () => {
  await seedLinkedPages();
  const [page] = await rows<{ doc_id: string }>(
    "SELECT doc_id FROM lg_doc WHERE name = 'notes/b.md'",
  );
  await db.transaction((tx) => {
    tx.query("UPDATE lg_state SET value = '0' WHERE key = 'built_version'");
    tx.query('UPDATE doc_md_heads SET total_bytes = total_bytes + 1 WHERE doc_id = ?', [
      page?.doc_id,
    ]);
  });
  await backfillToEnd();
  expect(await readiness()).toEqual({ kind: 'not-ready', condition: 'backfill' });
  expect(await settleMirrorWaits(db)).toEqual({ settled: 0, remaining: 1 });
  expect(mirrorWaitWarnings).toEqual([]);

  await db.query('UPDATE search_jobs SET attempts = ?, available_at = ? WHERE doc_id = ?', [
    SEARCH_JOB_MAX_ATTEMPTS + 1,
    clock + 3_600_000,
    page?.doc_id,
  ]);
  expect(await settleMirrorWaits(db)).toEqual({ settled: 1, remaining: 0 });
  expect(mirrorWaitWarnings).toEqual([
    {
      message:
        "link tables stopped waiting for a page whose mirror job is quarantined; link reads now answer with that page's links as they were",
      event: 'link-tables.mirror-wait.released',
      brainId,
      cause: 'backfill',
      docId: page?.doc_id,
    },
  ]);
  expect(await readiness()).toEqual({ kind: 'ready' });
});

test('the backfill alarm is due while the tables are unbuilt or a retry waits, and never for a parked page', async () => {
  await seedLinkedPages();
  expect(await dueAt(linkTablesBackfillDueQuery())).toBeNull();

  await db.query("UPDATE lg_state SET value = '0' WHERE key = 'built_version'");
  expect(await dueAt(linkTablesBackfillDueQuery())).toBeLessThanOrEqual(Date.now());
  await backfillToEnd();
  expect(await dueAt(linkTablesBackfillDueQuery())).toBeNull();

  await db.query(
    'INSERT INTO lg_backfill_retry (doc_id, attempts, available_at) VALUES (?, ?, ?)',
    ['retrying', 1, clock + 1_000],
  );
  expect(await dueAt(linkTablesBackfillDueQuery())).toBe(clock + 1_000);
  await db.query('UPDATE lg_backfill_retry SET attempts = ?, available_at = ?', [
    LINK_TABLES_BACKFILL_MAX_ATTEMPTS,
    LINK_RESOLVE_PARKED_AT,
  ]);
  expect(await dueAt(linkTablesBackfillDueQuery())).toBeNull();
});

test('the mirror wait alarm is due once no mirror job is still active, and not while one runs', async () => {
  await seedLinkedPages();
  expect(await dueAt(mirrorWaitDueQuery())).toBeNull();
  expect(await db.transaction((tx) => openImportWindow(tx))).toBe(3);
  expect(
    await rows('SELECT doc_id FROM search_jobs WHERE attempts <= ?', [SEARCH_JOB_MAX_ATTEMPTS]),
  ).toEqual([]);
  expect(await dueAt(mirrorWaitDueQuery())).toBeLessThanOrEqual(Date.now());

  await createPage(storedDocumentPath('notes/d.md'), '# D\n');
  expect(await dueAt(mirrorWaitDueQuery())).toBeNull();
  await db.query('UPDATE search_jobs SET attempts = ?', [SEARCH_JOB_MAX_ATTEMPTS + 1]);
  expect(await dueAt(mirrorWaitDueQuery())).toBeLessThanOrEqual(Date.now());

  await settleMirrorWaits(db);
  expect(await rows('SELECT doc_id FROM lg_mirror_wait')).toEqual([]);
  expect(await dueAt(mirrorWaitDueQuery())).toBeNull();
});

test('a rename wait arms the mirror wait alarm once its page job gives up, never while the page is in trash, and reports its release', async () => {
  const [pageId] = await seedLinkedPages();
  const [head] = await rows<{ epoch: string; seq: number }>(
    `SELECT d.current_epoch AS epoch, m.seq FROM docs d
       JOIN doc_md_heads m ON m.doc_id = d.doc_id AND m.epoch = d.current_epoch
      WHERE d.doc_id = ?`,
    [pageId],
  );
  if (pageId === undefined || head === undefined) throw new Error('Expected a mirrored page');
  await db.transaction((tx) => {
    waitForRenameMirror(tx, { docId: pageId, epoch: head.epoch, headSeq: head.seq });
    HeadMirrorProjection.enqueue(tx, pageId, head.epoch, head.seq, clock);
  });
  expect(
    await rows('SELECT doc_id FROM search_jobs WHERE attempts <= ?', [SEARCH_JOB_MAX_ATTEMPTS]),
  ).toEqual([{ doc_id: pageId }]);
  expect(await dueAt(mirrorWaitDueQuery())).toBeNull();

  await db.query('UPDATE search_jobs SET attempts = ? WHERE doc_id = ?', [
    SEARCH_JOB_MAX_ATTEMPTS + 1,
    pageId,
  ]);
  expect(await dueAt(mirrorWaitDueQuery())).toBeLessThanOrEqual(Date.now());

  await db.query('UPDATE docs SET deleted_at = ? WHERE doc_id = ?', [clock, pageId]);
  expect(await dueAt(mirrorWaitDueQuery())).toBeNull();
  expect(await settleMirrorWaits(db)).toEqual({ settled: 0, remaining: 1 });

  await db.query('UPDATE docs SET deleted_at = NULL WHERE doc_id = ?', [pageId]);
  expect(await dueAt(mirrorWaitDueQuery())).toBeLessThanOrEqual(Date.now());
  expect(await settleMirrorWaits(db)).toEqual({ settled: 1, remaining: 0 });
  expect(mirrorWaitWarnings).toEqual([
    {
      message:
        "link tables stopped waiting for a page whose mirror job is quarantined; link reads now answer with that page's links as they were",
      event: 'link-tables.mirror-wait.released',
      brainId,
      cause: 'rename',
      docId: pageId,
    },
  ]);
  expect(await dueAt(mirrorWaitDueQuery())).toBeNull();
});

test('a page that fails every rebuild backs off, is quarantined, lets reads answer with its last links, and rebuilds once fixed', async () => {
  await seedLinkedPages();
  const [healthy] = await rows<{ deps: string }>(
    "SELECT deps FROM lg_doc WHERE name = 'notes/b.md'",
  );
  await db.transaction((tx) => {
    tx.query("UPDATE lg_state SET value = '0' WHERE key = 'built_version'");
    tx.query("UPDATE lg_doc SET deps = 'not json' WHERE name = 'notes/b.md'");
  });
  const started = clock;
  const failuresBefore = getMetrics().linkTablesBackfillPageFailures;
  while (clock - started < 30_000) {
    await runLinkTablesBackfill(db, { budgetMs: 0 });
    clock += 250;
  }
  expect(await rows("SELECT value FROM lg_state WHERE key = 'built_version'")).toEqual([
    { value: LINK_TABLES_VERSION },
  ]);
  expect(batchFailures.length).toBeGreaterThan(0);
  expect(batchFailures[0]).toMatchObject({
    message: 'link tables backfill batch failed; retrying it one page at a time',
    err: expect.any(Object),
  });
  expect(getMetrics().linkTablesBackfillPageFailures - failuresBefore).toBe(5);
  expect(
    backfillWarnings.map(({ message, attempts, retryAfterMs }) => ({
      message,
      attempts,
      retryAfterMs,
    })),
  ).toEqual(
    [1_000, 2_000, 4_000, 8_000, 16_000].map((retryAfterMs, index) => ({
      message:
        'link tables backfill could not rebuild a page and retries it later; link reads keep refusing',
      attempts: index + 1,
      retryAfterMs,
    })),
  );
  expect(await readiness()).toEqual({ kind: 'not-ready', condition: 'backfill' });

  for (let pass = 0; pass < 20; pass++) {
    clock += 300_000;
    await runLinkTablesBackfill(db, { budgetMs: 0 });
  }
  expect(await rows('SELECT attempts, available_at FROM lg_backfill_retry')).toEqual([
    { attempts: LINK_TABLES_BACKFILL_MAX_ATTEMPTS, available_at: LINK_RESOLVE_PARKED_AT },
  ]);
  expect(backfillWarnings.at(-1)).toMatchObject({
    message:
      'link tables backfill quarantined a page after repeated failures; an edit that rewrites its links or deleting it clears it, a restart retries it, and link reads answer with its last indexed links',
    event: 'link-tables.backfill.quarantined',
    brainId,
    attempts: LINK_TABLES_BACKFILL_MAX_ATTEMPTS,
  });
  expect(backfillWarnings.at(-1)).not.toHaveProperty('retryAfterMs');
  expect(await readiness()).toEqual({ kind: 'ready' });
  expect(await resolvedEdges()).toEqual(LINKED_EDGES);

  await db.query("UPDATE lg_doc SET deps = ? WHERE name = 'notes/b.md'", [healthy?.deps]);
  clock += 24 * 3_600_000;
  expect(await runLinkTablesBackfill(db, { budgetMs: 0 })).toEqual({ steps: [], settled: true });
  expect(await rows('SELECT attempts FROM lg_backfill_retry')).toEqual([
    { attempts: LINK_TABLES_BACKFILL_MAX_ATTEMPTS },
  ]);

  await db.query("UPDATE lg_doc SET deps = 'not json' WHERE name = 'notes/b.md'");
  expect(await db.transaction((tx) => rearmParkedBackfillPages(tx, clock))).toBe(1);
  await runLinkTablesBackfill(db, { budgetMs: 0 });
  expect(backfillWarnings.at(-1)).toMatchObject({
    attempts: LINK_TABLES_BACKFILL_MAX_ATTEMPTS + 1,
  });
  expect(backfillWarnings.at(-1)).not.toHaveProperty('event');
  expect(
    backfillWarnings
      .filter((warning) => warning.event === 'link-tables.backfill.quarantined')
      .map((warning) => warning.attempts),
  ).toEqual([LINK_TABLES_BACKFILL_MAX_ATTEMPTS]);
  await db.query("UPDATE lg_doc SET deps = ? WHERE name = 'notes/b.md'", [healthy?.deps]);

  expect(await db.transaction((tx) => rearmParkedBackfillPages(tx, clock))).toBe(1);
  await runLinkTablesBackfill(db, { budgetMs: 0 });
  expect(await rows('SELECT doc_id FROM lg_backfill_retry')).toEqual([]);
  expect(await readiness()).toEqual({ kind: 'ready' });
  expect(await resolvedEdges()).toEqual(LINKED_EDGES);
});

test('link reads answer after one maintenance pass when a parked page is edited', async () => {
  const { document, backlinkCounts, unindexed } = await seedParkedBackfillPage();
  const captureAgentWrite = storage.collaborationPersistence.captureAgentWrite;
  if (captureAgentWrite === undefined) throw new Error('the storage provider cannot capture edits');
  const replacement = '# Source\n\nThe link was removed.\n';
  await captureAgentWrite({
    document,
    documentName: storedDocumentPath('source.md'),
    origin: Object.freeze({}),
    attribution,
    mutate(doc, write) {
      const text = doc.getText('source');
      write?.admit(replacement, 'unbounded');
      text.delete(0, text.length);
      text.insert(0, replacement);
    },
  });
  await runLinkMaintenancePass();

  expect(await rows('SELECT doc_id FROM lg_backfill_retry')).toEqual([]);
  expect(await resolvedEdges()).toEqual([]);
  await expect(backlinkCounts()).resolves.toEqual({ target: 0 });
  await expect(unindexed()).resolves.toEqual({ pages: [], total: 0 });
});

test('link reads answer after one maintenance pass when a parked page is deleted', async () => {
  const { backlinkCounts, unindexed } = await seedParkedBackfillPage();
  expect(
    await storage.docRegistry.delete({
      scope: 'doc',
      path: storedDocumentPath('source.md'),
      attribution,
    }),
  ).toMatchObject({ ok: true, deleted: [{ path: 'source.md' }] });
  await runLinkMaintenancePass();

  expect(await rows('SELECT doc_id FROM lg_backfill_retry')).toEqual([]);
  expect(await resolvedEdges()).toEqual([]);
  await expect(backlinkCounts()).resolves.toEqual({ target: 0 });
  await expect(unindexed()).resolves.toEqual({ pages: [], total: 0 });
});

test('a version bump gives a page parked under the earlier version a fresh set of attempts', async () => {
  await seedLinkedPages();
  const docId = await parkPageFromEarlierIndexVersion('notes/b.md');
  await db.query("UPDATE lg_doc SET deps = 'not json' WHERE name = 'notes/b.md'");

  await backfillToEnd();

  expect(await rows('SELECT doc_id, attempts, available_at FROM lg_backfill_retry')).toEqual([
    { doc_id: docId, attempts: 1, available_at: clock + 1_000 },
  ]);
  expect(await readiness()).toEqual({ kind: 'not-ready', condition: 'backfill' });
});

test('a page parked under an earlier index version stops refusing reads once the new version rebuilds it', async () => {
  await seedLinkedPages();
  await parkPageFromEarlierIndexVersion('notes/b.md');

  await backfillToEnd();

  expect(await rows('SELECT doc_id FROM lg_backfill_retry')).toEqual([]);
  expect(await readiness()).toEqual({ kind: 'ready' });
  expect(await resolvedEdges()).toEqual(LINKED_EDGES);
});

test('more parked pages than a read names are counted, and the first ones by name are named', async () => {
  const names = Array.from(
    { length: 21 },
    (_, index) => `parked-${String(index).padStart(2, '0')}`,
  );
  const ids: DocId[] = [];
  for (const name of names)
    ids.push(await createPage(storedDocumentPath(`${name}.md`), `# ${name}\n`));
  await mirror();
  await backfillToEnd();
  await db.query(
    `INSERT INTO lg_backfill_retry (doc_id, attempts, available_at)
       SELECT doc_id, ?, ? FROM lg_doc WHERE name LIKE 'parked-%'`,
    [LINK_TABLES_BACKFILL_MAX_ATTEMPTS, LINK_RESOLVE_PARKED_AT],
  );

  await expect(
    storedLinkReads(db, brainId).read((links) => links.unindexedDocuments(20)),
  ).resolves.toEqual({
    pages: names.slice(0, 20).map((name, index) => ({ docId: ids[index], path: `${name}.md` })),
    total: 21,
  });
});

test('a parked page that never reached the link catalog is named by its live name', async () => {
  const docId = await createPage(storedDocumentPath('folder/uncataloged.md'), '# Uncataloged\n');
  await mirror();
  await backfillToEnd();
  await db.transaction((tx) => {
    tx.query('DELETE FROM lg_doc WHERE doc_id = ?', [docId]);
    tx.query('INSERT INTO lg_backfill_retry (doc_id, attempts, available_at) VALUES (?, ?, ?)', [
      docId,
      LINK_TABLES_BACKFILL_MAX_ATTEMPTS,
      LINK_RESOLVE_PARKED_AT,
    ]);
  });

  await expect(
    storedLinkReads(db, brainId).read((links) => links.unindexedDocuments(20)),
  ).resolves.toEqual({ pages: [{ docId, path: 'folder/uncataloged.md' }], total: 1 });
});

test('a rename marker refuses reads from the catalog change until it clears or expires', async () => {
  await seedLinkedPages();
  await db.transaction((tx) => openLinkRenameWindow(tx, 'rename-1', clock));
  expect(await readiness()).toEqual({ kind: 'not-ready', condition: 'rename' });
  await db.transaction((tx) => closeLinkRenameWindow(tx, 'rename-1'));
  expect(await readiness()).toEqual({ kind: 'ready' });

  await db.transaction((tx) => openLinkRenameWindow(tx, 'rename-2', clock));
  clock += LINK_RENAME_WINDOW_TTL_MS;
  expect(await readiness()).toEqual({ kind: 'ready' });
  await db.transaction((tx) => openLinkRenameWindow(tx, 'rename-3', clock));
  expect(await rows('SELECT rename_id FROM lg_rename')).toEqual([{ rename_id: 'rename-3' }]);
});

test('only a committed link table write that changed rows declares the link index', async () => {
  committedWrites.length = 0;
  await db.transaction((tx) => closeLinkRenameWindow(tx, 'never-opened'));
  await db.transaction((tx) => openLinkRenameWindow(tx, 'rename-1', clock));
  await db.transaction((tx) => closeLinkRenameWindow(tx, 'rename-1'));
  expect(committedWrites).toEqual([['link-index']]);
});

test('a rename window left open by a rename that never finished is cleared when cloud storage opens again', async () => {
  await seedLinkedPages();
  const windows = storage.collaborationPersistence.linkRenameWindows;
  if (windows === undefined) throw new Error('cloud persistence has no rename windows');
  await windows.open();
  expect(await readiness()).toEqual({ kind: 'not-ready', condition: 'rename' });

  const reopened = await createBrainStorageProviders({
    archive: ARCHIVE_OFF,
    db,
    brainId,
    holderId: randomUUID(),
    persistedSearch: true,
    heartbeatIntervalMs: false,
  });

  expect(await rows('SELECT rename_id FROM lg_rename')).toEqual([]);
  expect(await readiness()).toEqual({ kind: 'ready' });
  await reopened.collaborationPersistence.drain?.(5000);
});

test('a queued source or a split enqueue refuses reads, even once the split has stopped retrying', async () => {
  await seedLinkedPages();
  await db.query('INSERT INTO link_resolve_queue (source_id, enqueued_at) VALUES (1, 0)');
  expect(await readiness()).toEqual({ kind: 'not-ready', condition: 'resolve-queue' });
  await db.query('DELETE FROM link_resolve_queue');
  await db.query(`INSERT INTO link_resolve_pending (kind, items) VALUES ('keys', '["p:ghost"]')`);
  expect(await readiness()).toEqual({ kind: 'not-ready', condition: 'resolve-queue' });
  await db.query('UPDATE link_resolve_pending SET attempts = ?, available_at = ?', [
    LINK_RESOLVE_MAX_ATTEMPTS + 1,
    LINK_RESOLVE_PARKED_AT,
  ]);
  expect(await readiness()).toEqual({ kind: 'not-ready', condition: 'resolve-queue' });
  await db.query('DELETE FROM link_resolve_pending');
  expect(await readiness()).toEqual({ kind: 'ready' });
});

test('a quarantined source lets reads answer with its last links, while a source still retrying refuses them', async () => {
  await seedLinkedPages();
  await db.query(
    'INSERT INTO link_resolve_queue (source_id, enqueued_at, available_at, attempts) VALUES (1, 0, ?, ?), (2, 0, ?, ?)',
    [clock + 3_600_000, LINK_RESOLVE_MAX_ATTEMPTS, clock + 3_600_000, LINK_RESOLVE_MAX_ATTEMPTS],
  );
  expect(await readiness()).toEqual({ kind: 'ready' });
  await expect(
    readWhenLinkTablesReady(db, (tx) => tx.query<{ n: number }>('SELECT 1 AS n').rows),
  ).resolves.toEqual([{ n: 1 }]);
  expect(readinessLogs).toEqual([]);
  expect(await resolvedEdges()).toEqual(LINKED_EDGES);
  const quarantined = (
    await rows<{ doc_id: string; name: string }>(
      'SELECT doc_id, name FROM lg_doc WHERE id IN (1, 2) ORDER BY name',
    )
  ).map((row) => ({ docId: row.doc_id, path: row.name }));
  await expect(
    storedLinkReads(db, brainId).read((links) => links.unindexedDocuments(20)),
  ).resolves.toEqual({ pages: quarantined, total: 2 });

  await db.query('UPDATE link_resolve_queue SET attempts = 0 WHERE source_id = 2');
  expect(await readiness()).toEqual({ kind: 'not-ready', condition: 'resolve-queue' });
  await db.query('DELETE FROM link_resolve_queue WHERE source_id = 2');
  expect(await readiness()).toEqual({ kind: 'ready' });
});

test('the longest wait is reported first when several conditions fail', async () => {
  await seedLinkedPages();
  const conditions: string[] = [];
  const report = async () => {
    const answer = await readiness();
    conditions.push(answer.kind === 'ready' ? 'ready' : answer.condition);
  };
  await db.transaction((tx) => {
    tx.query(
      "INSERT INTO lg_mirror_wait (cause, doc_id, epoch, seq) VALUES ('import', ?, 'e', 1)",
      [randomUUID()],
    );
    tx.query("UPDATE lg_state SET value = '0' WHERE key = 'built_version'");
    openLinkRenameWindow(tx, 'rename-1', clock);
  });
  await report();
  await db.query('DELETE FROM lg_mirror_wait');
  await report();
  await backfillToEnd();
  await db.query('INSERT INTO link_resolve_queue (source_id, enqueued_at) VALUES (1, 0)');
  await report();
  await db.query(
    'INSERT INTO lg_backfill_retry (doc_id, attempts, available_at) VALUES (?, ?, ?), (?, ?, ?)',
    [
      'retrying',
      1,
      clock + 1_000,
      'quarantined',
      LINK_TABLES_BACKFILL_MAX_ATTEMPTS,
      LINK_RESOLVE_PARKED_AT,
    ],
  );
  await db.query(
    'INSERT INTO link_resolve_queue (source_id, enqueued_at, available_at, attempts) VALUES (2, 0, ?, ?)',
    [clock + 3_600_000, LINK_RESOLVE_MAX_ATTEMPTS],
  );
  await report();
  await db.query("DELETE FROM lg_backfill_retry WHERE doc_id = 'retrying'");
  await report();
  await db.query('DELETE FROM lg_backfill_retry');
  await report();
  await db.query('DELETE FROM link_resolve_queue WHERE source_id = 2');
  await report();
  await db.transaction((tx) => closeLinkRenameWindow(tx, 'rename-1'));
  await report();
  await db.query('DELETE FROM link_resolve_queue');
  await report();
  expect(conditions).toEqual([
    'import-window',
    'backfill',
    'rename',
    'backfill',
    'rename',
    'rename',
    'rename',
    'resolve-queue',
    'ready',
  ]);
});

test('a refused read throws the index_building refusal with its delay and logs the failing condition', async () => {
  const [waitingId] = await seedLinkedPages();
  const read = () =>
    readWhenLinkTablesReady(db, (tx) => tx.query('SELECT count(*) AS n FROM lg_edge').rows);
  expect(await read()).toEqual([{ n: 5 }]);

  await db.transaction((tx) => openLinkRenameWindow(tx, 'rename-1', clock));
  const renaming = await read().catch((error: unknown) => error);
  expect(renaming).toBeInstanceOf(LinkIndexUnavailableError);
  expect(renaming).toMatchObject({
    message: 'Link index is building',
    retryable: true,
    building: { reason: 'index_building', retryAfterSeconds: 2 },
  });
  await db.transaction((tx) => closeLinkRenameWindow(tx, 'rename-1'));
  await db.query(
    `INSERT INTO lg_mirror_wait (cause, doc_id, epoch, seq)
       SELECT 'rename', doc_id, current_epoch, 99 FROM docs WHERE doc_id = ?`,
    [waitingId],
  );
  await expect(read()).rejects.toMatchObject({
    building: { reason: 'index_building', retryAfterSeconds: 2 },
  });
  await db.query("DELETE FROM lg_mirror_wait WHERE cause = 'rename'");

  await db.query("UPDATE lg_state SET value = '0' WHERE key = 'built_version'");
  await expect(read()).rejects.toMatchObject({
    building: { reason: 'index_building', retryAfterSeconds: 45 },
  });
  expect(readinessLogs).toEqual([
    {
      message: 'link read refused while the link tables are not ready',
      condition: 'rename',
      retryAfterSeconds: 2,
      openRenameWindows: 1,
      waitingReferrers: [],
    },
    {
      message: 'link read refused while the link tables are not ready',
      condition: 'rename',
      retryAfterSeconds: 2,
      openRenameWindows: 0,
      waitingReferrers: [waitingId],
    },
    {
      message: 'link read refused while the link tables are not ready',
      condition: 'backfill',
      retryAfterSeconds: 45,
    },
  ]);
});

test('an import window catalogs every imported page, keeps an unmirrored page queued while a mirrored one clears its own row, and closes once each is mirrored or its job is quarantined', async () => {
  const [, , c] = [
    await createPage(storedDocumentPath('notes/a.md'), '# A\n\nTo [[notes/b]] and [[c]].\n'),
    await createPage(storedDocumentPath('notes/b.md'), '# B\n\nBack to [[a]].\n'),
    await createPage(
      storedDocumentPath('c.md'),
      '# C\n\nUp to [the b page](notes/b.md) and [[ghost]].\n',
    ),
  ];
  await backfillToEnd();
  await db.transaction((tx) => {
    for (const table of ['lg_edge', 'lg_ext', 'lg_dep', 'lg_tag', 'lg_doc'])
      tx.query(`DELETE FROM ${table}`);
  });
  expect(await db.transaction((tx) => openImportWindow(tx))).toBe(3);
  expect(await rows('SELECT name FROM lg_doc ORDER BY name')).toEqual([
    { name: 'c.md' },
    { name: 'notes/a.md' },
    { name: 'notes/b.md' },
  ]);
  expect(await readiness()).toEqual({ kind: 'not-ready', condition: 'import-window' });
  expect(await settleMirrorWaits(db)).toEqual({ settled: 0, remaining: 3 });

  await db.query('UPDATE search_jobs SET attempts = ?, available_at = ? WHERE doc_id = ?', [
    SEARCH_JOB_MAX_ATTEMPTS + 1,
    clock + 3_600_000,
    c,
  ]);
  await db.query(
    `INSERT INTO link_resolve_queue (source_id, enqueued_at, available_at)
       SELECT id, 0, ? FROM lg_doc WHERE name IN ('notes/a.md', 'c.md')`,
    [clock + 3_600_000],
  );
  await mirror();
  expect(
    await rows(
      'SELECT d.name FROM link_resolve_queue q JOIN lg_doc d ON d.id = q.source_id ORDER BY d.name',
    ),
  ).toEqual([{ name: 'c.md' }]);
  await db.query('DELETE FROM link_resolve_queue');
  expect(await settleMirrorWaits(db)).toEqual({ settled: 3, remaining: 0 });
  expect(await settleMirrorWaits(db)).toBeUndefined();
  expect(await readiness()).toEqual({ kind: 'ready' });
  expect(await resolvedEdges()).toEqual([
    { source: 'notes/a.md', target: 'c.md', resolved: 'c.md' },
    { source: 'notes/a.md', target: 'notes/b.md', resolved: 'notes/b.md' },
    { source: 'notes/b.md', target: 'notes/a.md', resolved: 'notes/a.md' },
  ]);
});

test('a quarantined lagging page is refused before it is read and does not hold the backfill', async () => {
  await createPage(storedDocumentPath('notes/a.md'), '# A\n\nTo [[notes/b]].\n');
  const heavy = await createPage(storedDocumentPath('notes/b.md'), '# B\n');
  await db.query('DELETE FROM lg_state');
  const rebuild = createTestRebuildGuard();
  const [{ epoch } = { epoch: '' }] = await rows<{ epoch: string }>(
    'SELECT current_epoch AS epoch FROM docs WHERE doc_id = ?',
    [heavy],
  );
  rebuild.quarantine(heavy, epoch);
  const guarded = withTestRebuildGuard(db, rebuild.guard);

  for (let pass = 0; pass < 200; pass++)
    if ((await runLinkTablesBackfill(guarded, { budgetMs: 0 })).settled) break;

  expect(rebuild.refusals).toContainEqual(
    expect.objectContaining({ docId: heavy, caller: 'link-backfill', reason: 'quarantined' }),
  );
  expect(await rows('SELECT doc_id FROM doc_md_heads')).toHaveLength(1);
  expect(await rows('SELECT doc_id FROM lg_backfill_retry')).toEqual([]);
  expect(backfillWarnings).toEqual([]);
  expect(await readiness()).toEqual({ kind: 'ready' });
});

async function openWindowOver(count: number): Promise<DocId[]> {
  const ids: DocId[] = [];
  for (let index = 0; index < count; index++)
    ids.push(
      await createPage(
        storedDocumentPath(`notes/p${index}.md`),
        `# P${index}\n\nTo [[notes/p0]].\n`,
      ),
    );
  expect(await db.transaction((tx) => openImportWindow(tx))).toBe(count);
  return ids;
}

const headWrites = () =>
  committedWrites.filter((written) => written.includes('document-head')).length;

async function mirrorWaitingOnClock(
  stepMs: number,
): Promise<{ mirrored: number; headsWhenOtherWorkRan: number | undefined }> {
  const before = headWrites();
  let headsWhenOtherWorkRan: number | undefined;
  setImmediate(() => {
    headsWhenOtherWorkRan = headWrites() - before;
  });
  let elapsed = 0;
  const now = vi.spyOn(performance, 'now').mockImplementation(() => {
    elapsed += stepMs;
    return elapsed;
  });
  let restored = false;
  const restoreClock = () => {
    if (restored) return;
    restored = true;
    now.mockRestore();
  };
  onTestFinished(restoreClock);
  try {
    const mirrored = await mirrorWaitingHeads(db, 60_000);
    return { mirrored, headsWhenOtherWorkRan };
  } finally {
    restoreClock();
  }
}

test('a link read mirroring the pages the import window waits for lets other work run between batches, even before a slice is spent', async () => {
  await openWindowOver(100);

  const { mirrored, headsWhenOtherWorkRan } = await mirrorWaitingOnClock(0);

  expect(mirrored).toBe(100);
  expect(headsWhenOtherWorkRan).toBeGreaterThan(0);
  expect(headsWhenOtherWorkRan).toBeLessThan(100);
  expect(await settleMirrorWaits(db)).toEqual({ settled: 100, remaining: 0 });
});

test('a link read mirroring the pages the import window waits for lets other work run once a 10 ms slice is spent, within a batch', async () => {
  await openWindowOver(8);

  const { mirrored, headsWhenOtherWorkRan } = await mirrorWaitingOnClock(11);

  expect(mirrored).toBe(8);
  expect(headsWhenOtherWorkRan).toBeLessThanOrEqual(1);
});

test('link reads that arrive while a mirroring pass runs join that pass instead of starting their own', async () => {
  await openWindowOver(3);
  const mirrorWaiting = sharedWaitingHeadMirror(db, 60_000);

  expect(await Promise.all([mirrorWaiting(), mirrorWaiting()])).toEqual([3, 3]);
  expect(await mirrorWaiting()).toBe(0);
});

test('a link read does not mirror a waiting page that search does not admit', async () => {
  const [page] = await openWindowOver(1);
  const skill = await createPage(
    storedDocumentPath('.claude/skills/research/SKILL.md'),
    '# Research\n\nTo [[notes/p0]].\n',
  );
  await db.query(
    `INSERT INTO lg_mirror_wait (cause, doc_id, epoch, seq)
       SELECT 'import', d.doc_id, d.current_epoch, s.head_seq FROM docs d
         JOIN doc_log_state s ON s.doc_id = d.doc_id AND s.epoch = d.current_epoch
        WHERE d.doc_id = ?`,
    [skill],
  );

  expect(await mirrorWaitingHeads(db, 60_000)).toBe(1);
  expect(await rows('SELECT doc_id FROM doc_md_heads')).toEqual([{ doc_id: page }]);
});

test('a link read stops waiting for a quarantined page, and its wait settles once search gives up its job', async () => {
  const [kept, heavy] = await openWindowOver(2);
  const [{ epoch } = { epoch: '' }] = await rows<{ epoch: string }>(
    'SELECT current_epoch AS epoch FROM docs WHERE doc_id = ?',
    [heavy],
  );
  const rebuild = createTestRebuildGuard();
  rebuild.quarantine(heavy, epoch);
  const guarded = withTestRebuildGuard(db, rebuild.guard);

  expect(await mirrorWaitingHeads(guarded, 60_000)).toBe(1);
  expect(await rows('SELECT doc_id FROM doc_md_heads')).toEqual([{ doc_id: kept }]);
  expect(rebuild.refusals).toEqual([
    expect.objectContaining({ docId: heavy, caller: 'mirror-wait', reason: 'quarantined' }),
  ]);
  expect(mirrorWaitWarnings).toEqual([]);

  clock += 60_000;
  await new HeadMirrorProjection(guarded).alarm();
  expect(await settleMirrorWaits(db)).toEqual({ settled: 2, remaining: 0 });
  const refusalsBefore = rebuild.refusals.length;
  expect(await mirrorWaitingHeads(guarded, 60_000)).toBe(0);
  expect(rebuild.refusals).toHaveLength(refusalsBefore);
});

test('an import wipe empties every link table and marker and leaves the tables built', async () => {
  await seedLinkedPages();
  await db.transaction((tx) => {
    openImportWindow(tx);
    openLinkRenameWindow(tx, 'rename-1', clock);
    tx.query('INSERT INTO link_resolve_queue (source_id, enqueued_at) VALUES (1, 0)');
    tx.query(`INSERT INTO link_resolve_pending (kind, items) VALUES ('keys', '["p:ghost"]')`);
    tx.query("UPDATE lg_state SET value = '0' WHERE key = 'built_version'");
    wipeBrainImport(tx, { brainId });
    markLinkTablesBuilt(tx);
  });
  const counts = await rows<Record<string, number>>(
    `SELECT ${[
      'lg_doc',
      'lg_edge',
      'lg_ext',
      'lg_dep',
      'lg_tag',
      'lg_mirror_wait',
      'lg_backfill_retry',
      'lg_rename',
      'link_resolve_queue',
      'link_resolve_pending',
    ]
      .map((table) => `(SELECT count(*) FROM ${table}) AS ${table}`)
      .join(', ')}`,
  );
  expect(counts).toEqual([
    {
      lg_doc: 0,
      lg_edge: 0,
      lg_ext: 0,
      lg_dep: 0,
      lg_tag: 0,
      lg_mirror_wait: 0,
      lg_backfill_retry: 0,
      lg_rename: 0,
      link_resolve_queue: 0,
      link_resolve_pending: 0,
    },
  ]);
  expect(await rows('SELECT key, value FROM lg_state')).toEqual([
    { key: 'built_version', value: LINK_TABLES_VERSION },
  ]);
  expect(await readiness()).toEqual({ kind: 'ready' });
});

test('a store built at link index version 3 re-derives the title, icon, tags and cover key of a page whose frontmatter follows a byte-order mark', async () => {
  const id = await createPage(
    storedDocumentPath('bom.md'),
    '\uFEFF---\ntitle: Declared\nicon: "📘"\ntags: [alpha]\ncover: /img/a.png\n---\n\n# Heading\n',
  );
  await mirror();
  await backfillToEnd();
  await db.transaction((tx) => {
    tx.query("UPDATE doc_md_heads SET page_title = 'Heading', page_icon = NULL WHERE doc_id = ?", [
      id,
    ]);
    tx.query(
      "UPDATE lg_doc SET title = 'Heading', meta = NULL, deps = '[]', tags_lit = '[]' WHERE doc_id = ?",
      [id],
    );
    tx.query('DELETE FROM lg_tag');
    tx.query('DELETE FROM lg_dep');
    tx.query("UPDATE lg_state SET value = '3.2' WHERE key = 'built_version'");
  });

  await backfillToEnd();

  expect(
    await rows('SELECT page_title, page_icon FROM doc_md_heads WHERE doc_id = ?', [id]),
  ).toEqual([{ page_title: 'Declared', page_icon: '📘' }]);
  expect(await rows('SELECT title, tags_lit, deps FROM lg_doc WHERE doc_id = ?', [id])).toEqual([
    { title: 'Declared', tags_lit: '["alpha"]', deps: '["r:a"]' },
  ]);
  expect(await rows('SELECT tag FROM lg_tag')).toEqual([{ tag: 'alpha' }]);
  expect(await rows('SELECT key FROM lg_dep')).toEqual([{ key: 'r:a' }]);
});
