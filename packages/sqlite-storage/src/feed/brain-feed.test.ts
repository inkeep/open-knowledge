import { randomUUID } from 'node:crypto';
import type { DocumentPath } from '@inkeep/openknowledge-core/document-path';
import { storedDocumentPath } from '@inkeep/openknowledge-core/document-path';
import {
  type DocId,
  type DocTombstone,
  type LeaseHandle,
  parseDocId,
  setRuntimeLoggerFactory,
} from '@inkeep/openknowledge-server/storage-runtime';
import { afterEach, beforeEach, expect, test } from 'vitest';
import * as Y from 'yjs';
import { ARCHIVE_OFF } from '../archive/archive-mode.ts';
import { sealBrainImport, wipeBrainImport } from '../brain-import/apply.ts';
import { type BrainStorageBundle, createBrainStorageProviders } from '../brain-storage.ts';
import { alarmSchedulingTransaction, type BrainTransaction } from '../db/contract.ts';
import { applyLocalBrainMigrations } from '../db/migrate.ts';
import { type NodeBrainDb, openNodeSqliteDb } from '../db/open.ts';
import { appendLogUpdate } from '../doclog/append.ts';
import { UpdateAppender } from '../persistence/append.ts';
import { SearchProjection } from '../search-projection.ts';
import { catalogPaths } from '../search-query.ts';
import {
  disableBrainFeed,
  ensureBrainFeedEnabled,
  readBrainFeedState,
  rotateBrainFeed,
  runBrainFeedBackfill,
  stepBrainFeedBackfill,
  suspendBrainFeedForImport,
} from './brain-feed.ts';
import { parseBrainFeedPullRequest, pullBrainFeed } from './feed-pull.ts';

const attribution = { actor: 'agent-feed', session: 'feed-test', summary: undefined };

let clock: number;
let db: NodeBrainDb;
let brainId: string;
let holderId: string;
let storage: BrainStorageBundle;
let lease: LeaseHandle;
let appender: UpdateAppender;
const sources = new Map<string, Y.Doc>();

async function openStorage(persistedSearch: boolean): Promise<void> {
  storage = await createBrainStorageProviders({
    archive: ARCHIVE_OFF,
    db,
    brainId,
    holderId,
    persistedSearch,
    heartbeatIntervalMs: false,
    headMirrorTrailingMs: 1,
  });
  lease = await storage.lease.acquire();
}

async function closeStorage(): Promise<void> {
  await storage.collaborationPersistence.drain?.(5000);
  await lease.release();
}

async function setup(persistedSearch: boolean): Promise<void> {
  clock = 1_800_000_000_000;
  db = openNodeSqliteDb(':memory:', { now: () => clock });
  await applyLocalBrainMigrations(db);
  brainId = randomUUID();
  holderId = randomUUID();
  await openStorage(persistedSearch);
  appender = new UpdateAppender({ db, fence: { assertFenceTokenSync: () => undefined } });
}

beforeEach(({ onTestFinished }) => {
  const quiet = () => {};
  const runtimeLoggers = setRuntimeLoggerFactory(() => ({
    error: quiet,
    info: quiet,
    debug: quiet,
    warn: quiet,
  }));
  onTestFinished(() => {
    setRuntimeLoggerFactory(runtimeLoggers);
  });
});

afterEach(async () => {
  appender?.destroy();
  for (const source of sources.values()) source.destroy();
  sources.clear();
  await closeStorage();
  db.close();
});

function sourceFor(docId: string): Y.Doc {
  let source = sources.get(docId);
  if (!source) {
    source = new Y.Doc();
    sources.set(docId, source);
  }
  return source;
}

function nextUpdate(docId: string, text: string): Uint8Array {
  const source = sourceFor(docId);
  const before = Y.encodeStateVector(source);
  const content = source.getText('source');
  source.transact(() => {
    content.delete(0, content.length);
    content.insert(0, text);
  });
  return Y.encodeStateAsUpdate(source, before);
}

async function epochOf(docId: string): Promise<string> {
  const epoch = (
    await db.query<{ current_epoch: string }>('SELECT current_epoch FROM docs WHERE doc_id = ?', [
      docId,
    ])
  ).rows[0]?.current_epoch;
  if (epoch === undefined) throw new Error(`no document ${docId}`);
  return epoch;
}

async function appendThroughAppender(docId: string, text: string): Promise<void> {
  await appender.append(
    {
      epoch: await epochOf(docId),
      bytes: nextUpdate(docId, text),
      metadata: {
        actor: 'agent-exec',
        session: 'writer',
        onBehalfOf: 'principal',
        workspace: brainId,
        doc: parseDocId(docId),
        timestamp: clock,
        summary: 'Edit file',
      },
    },
    'fail-fast',
  );
}

async function appendCanonical(docId: string, text: string): Promise<void> {
  const epoch = await epochOf(docId);
  const bytes = nextUpdate(docId, text);
  await storage.transactCanonical((tx) => {
    appendLogUpdate(tx, {
      docId: parseDocId(docId),
      epoch,
      bytes,
      principal: 'file-system',
      session: 'filesync',
      brainId,
      actorTimestamp: clock,
    });
  });
}

async function createSeeded(name: DocumentPath, text: string): Promise<DocId | undefined> {
  const seed = new Y.Doc();
  seed.getText('source').insert(0, text);
  const created = await storage.docRegistry.createSeeded(
    name,
    attribution,
    Y.encodeStateAsUpdate(seed),
  );
  if (!created.ok) {
    seed.destroy();
    return undefined;
  }
  sources.set(created.id, seed);
  return created.id;
}

async function runProjection(): Promise<void> {
  clock += 30_000;
  await new SearchProjection(db, brainId).alarm();
}

async function feedRows(): Promise<Array<{ kind: string; entity_id: string; deleted: number }>> {
  return (
    await db.query<{ kind: string; entity_id: string; deleted: number }>(
      'SELECT kind, entity_id, deleted FROM brain_feed ORDER BY feed_pos',
    )
  ).rows;
}

async function headPos(): Promise<number> {
  return (await db.transaction((tx) => readBrainFeedState(tx)))?.headPos ?? 0;
}

async function enable(): Promise<void> {
  await alarmSchedulingTransaction(db, (tx) => ensureBrainFeedEnabled(tx));
}

async function backfillToCompletion(limit = 500): Promise<void> {
  for (let pass = 0; pass < 10_000; pass++) {
    const step = await runBrainFeedBackfill(db, limit);
    if (step === undefined || step.complete) return;
  }
  throw new Error('backfill did not complete');
}

type Snapshot = Record<string, unknown>;

function liveEntity(tx: BrainTransaction, kind: string, id: string): Snapshot | undefined {
  if (kind === 'doc')
    return tx.query<Snapshot>(
      `SELECT d.name, d.parent_folder_id, d.current_epoch, d.deleted_at,
              d.updated_at, s.head_seq, m.epoch AS mirror_epoch,
              m.seq AS mirror_seq,
              (SELECT group_concat(md_text, '') FROM
                 (SELECT md_text FROM doc_md_chunks WHERE doc_id = d.doc_id ORDER BY chunk_index))
                AS body
         FROM docs d
         LEFT JOIN doc_log_state s ON s.doc_id = d.doc_id AND s.epoch = d.current_epoch
         LEFT JOIN doc_md_heads m ON m.doc_id = d.doc_id AND m.epoch = d.current_epoch
        WHERE d.doc_id = ?`,
      [id],
    ).rows[0];
  if (kind === 'folder')
    return tx.query<Snapshot>(
      'SELECT name, parent_folder_id, deleted_at, updated_at FROM folders WHERE folder_id = ?',
      [id],
    ).rows[0];
  return tx.query<Snapshot>(
    'SELECT name, parent_folder_id, ext, deleted_at, updated_at FROM assets WHERE asset_id = ?',
    [id],
  ).rows[0];
}

function liveCatalog(tx: BrainTransaction): Map<string, Snapshot> {
  const live = new Map<string, Snapshot>();
  const keys = tx.query<{ kind: string; id: string }>(
    `SELECT 'doc' AS kind, doc_id AS id FROM docs
     UNION ALL SELECT 'folder', folder_id FROM folders
     UNION ALL SELECT 'asset', asset_id FROM assets`,
  ).rows;
  for (const { kind, id } of keys) {
    const entity = liveEntity(tx, kind, id);
    if (entity) live.set(`${kind}:${id}`, entity);
  }
  return live;
}

class CursorConsumer {
  feedId: string | undefined;
  after = 0;
  resyncs = 0;
  readonly entities = new Map<string, Snapshot>();

  async pull(limit: number): Promise<boolean> {
    return db.transaction(
      (tx) => {
        const state = readBrainFeedState(tx);
        if (!state?.enabled) return false;
        if (this.after > 0 && (state.feedId !== this.feedId || state.headPos < this.after)) {
          this.resyncs += 1;
          this.after = 0;
          this.entities.clear();
        }
        this.feedId = state.feedId;
        const page = tx.query<{ kind: string; entity_id: string; feed_pos: number }>(
          'SELECT kind, entity_id, feed_pos FROM brain_feed WHERE feed_pos > ? ORDER BY feed_pos LIMIT ?',
          [this.after, limit],
        ).rows;
        for (const entry of page) {
          const key = `${entry.kind}:${entry.entity_id}`;
          const entity = liveEntity(tx, entry.kind, entry.entity_id);
          if (entity) this.entities.set(key, entity);
          else this.entities.delete(key);
          this.after = Number(entry.feed_pos);
        }
        return page.length === limit;
      },
      { mode: 'deferred' },
    );
  }

  async drain(): Promise<void> {
    while (await this.pull(64)) {}
  }
}

function prng(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4_294_967_296;
  };
}

test('local storage writes leave the feed disabled and empty', async () => {
  await setup(false);
  const created = await storage.docRegistry.create(storedDocumentPath('notes/local.md'));
  if (!created.ok) throw new Error('create failed');
  await appendCanonical(created.id, 'local body');
  await appendThroughAppender(created.id, 'local body two');
  await storage.docRegistry.createFolder({ path: 'archive', attribution });
  await storage.docRegistry.rename({
    scope: 'doc',
    from: storedDocumentPath('notes/local.md'),
    to: storedDocumentPath('archive/local.md'),
    attribution,
  });
  await storage.docRegistry.createAsset({
    folder: 'archive',
    filename: 'map.png',
    ext: '.png',
    sha256: 'ab'.repeat(32),
    byteLength: 3,
    contentType: 'image/png',
    uploadedBy: 'tester',
    uploadedVia: 'feed-test',
    now: new Date(clock),
  });
  await expect
    .poll(async () => (await db.query('SELECT doc_id FROM doc_md_heads')).rows.length)
    .toBe(1);
  await storage.docRegistry.delete({
    scope: 'doc',
    path: storedDocumentPath('archive/local.md'),
    attribution,
  });

  expect((await db.query('SELECT id FROM brain_feed_state')).rows).toEqual([]);
  expect(await feedRows()).toEqual([]);
});

test('stamping ignores log-state and mirror updates that leave the version unchanged', async () => {
  await setup(true);
  const doc = await createSeeded(storedDocumentPath('notes/a.md'), 'alpha');
  if (!doc) throw new Error('create failed');
  await runProjection();
  await enable();
  await backfillToCompletion();
  const before = await headPos();

  await db.query('UPDATE doc_md_heads SET updated_at = updated_at + 1 WHERE doc_id = ?', [doc]);
  await db.query('UPDATE doc_log_state SET pending_bytes = pending_bytes + 1 WHERE doc_id = ?', [
    doc,
  ]);
  expect(await headPos()).toBe(before);

  await appendCanonical(doc, 'alpha two');
  expect(await headPos()).toBe(before + 1);
  await runProjection();
  expect(await headPos()).toBe(before + 2);
});

test('enabling rotates the feed, clears consumers and backfills in key order across batches', async () => {
  await setup(true);
  await storage.docRegistry.createFolder({ path: 'f', attribution });
  for (const path of ['f/a.md', 'f/b.md', 'c.md'])
    await storage.docRegistry.create(storedDocumentPath(path));
  await db.query("INSERT INTO brain_feed_state (id, feed_id, enabled) VALUES (1, 'stale', 0)");
  await db.query(
    "INSERT INTO brain_feed_consumers (name, role, gen, acked_pos, last_pull_at) VALUES ('old', 'search', 1, 0, 0)",
  );

  await enable();
  const enabled = await db.transaction((tx) => readBrainFeedState(tx));
  expect(enabled).toMatchObject({
    enabled: true,
    suspended: false,
    headPos: 0,
    pruneFloor: 0,
    backfillComplete: false,
  });
  expect(enabled?.feedId).not.toBe('stale');
  expect((await db.query('SELECT name FROM brain_feed_consumers')).rows).toEqual([]);
  expect(
    (
      await db.query(
        'SELECT 1 FROM brain_feed_state WHERE id = 1 AND enabled = 1 AND suspended = 0 AND backfill_complete = 0',
      )
    ).rows,
  ).toHaveLength(1);

  await expect(
    db.transaction((tx) => {
      stepBrainFeedBackfill(tx, 2);
      throw new Error('crash mid-batch');
    }),
  ).rejects.toThrow('crash mid-batch');
  expect(await feedRows()).toEqual([]);

  const first = await db.transaction((tx) => stepBrainFeedBackfill(tx, 2));
  expect(first).toEqual({ stamped: 2, complete: false });
  await backfillToCompletion(2);
  const rows = await feedRows();
  const docs = (await db.query<{ doc_id: string }>('SELECT doc_id FROM docs ORDER BY doc_id')).rows;
  const folders = (
    await db.query<{ folder_id: string }>('SELECT folder_id FROM folders ORDER BY folder_id')
  ).rows;
  expect(rows).toEqual([
    ...docs.map((row) => ({ kind: 'doc', entity_id: row.doc_id, deleted: 0 })),
    ...folders.map((row) => ({ kind: 'folder', entity_id: row.folder_id, deleted: 0 })),
  ]);
  expect(await headPos()).toBe(rows.length);
  expect((await db.transaction((tx) => readBrainFeedState(tx)))?.backfillComplete).toBe(true);
  expect(await runBrainFeedBackfill(db)).toBeUndefined();

  await enable();
  expect(await headPos()).toBe(rows.length);
});

test('a hard delete leaves a tombstone', async () => {
  await setup(true);
  await enable();
  await backfillToCompletion();
  const created = await storage.docRegistry.create(storedDocumentPath('gone.md'));
  if (!created.ok) throw new Error('create failed');
  await db.transaction((tx) => purgeDocument(tx, created.id));
  expect(await feedRows()).toEqual([{ kind: 'doc', entity_id: created.id, deleted: 1 }]);
});

test('import begin suspends stamping and seal or wipe rotates only a feed that was enabled', async () => {
  await setup(true);
  await db.transaction((tx) => suspendBrainFeedForImport(tx));
  expect(await db.transaction((tx) => ensureBrainFeedEnabled(tx))).toBe('deferred-to-import-seal');
  await storage.docRegistry.create(storedDocumentPath('imported.md'));
  expect(await feedRows()).toEqual([]);
  expect(await headPos()).toBe(0);
  const suspended = await db.transaction((tx) => readBrainFeedState(tx));
  await db.transaction((tx) => sealBrainImport(tx, { brainId, now: clock }));
  const sealed = await db.transaction((tx) => readBrainFeedState(tx));
  expect(sealed).toMatchObject({ enabled: true, suspended: false, backfillComplete: false });
  expect(sealed?.feedId).not.toBe(suspended?.feedId);
  await backfillToCompletion();
  expect(await feedRows()).toHaveLength(1);

  await db.transaction((tx) => suspendBrainFeedForImport(tx));
  await db.transaction((tx) => wipeBrainImport(tx, { brainId }));
  const wiped = await db.transaction((tx) => readBrainFeedState(tx));
  expect(wiped).toMatchObject({ enabled: true, suspended: false, headPos: 0 });
  expect(wiped?.feedId).not.toBe(sealed?.feedId);
  expect(await feedRows()).toEqual([]);

  await db.query('UPDATE brain_feed_state SET enabled = 0');
  await db.transaction((tx) => suspendBrainFeedForImport(tx));
  await db.transaction((tx) => sealBrainImport(tx, { brainId, now: clock }));
  expect(await db.transaction((tx) => readBrainFeedState(tx))).toMatchObject({
    enabled: false,
    suspended: false,
    feedId: wiped?.feedId,
  });
});

test('disabling stops stamping and pulls, and enabling again rotates and restarts the backfill', async () => {
  await setup(true);
  expect(await db.transaction((tx) => disableBrainFeed(tx))).toBe('already-disabled');
  expect((await db.query('SELECT id FROM brain_feed_state')).rows).toEqual([]);
  const kept = await storage.docRegistry.create(storedDocumentPath('kept.md'));
  if (!kept.ok) throw new Error('create failed');
  await enable();
  await backfillToCompletion();
  const enabled = await db.transaction((tx) => readBrainFeedState(tx));
  expect(enabled).toMatchObject({ enabled: true, headPos: 1, backfillComplete: true });

  expect(await db.transaction((tx) => disableBrainFeed(tx))).toBe('disabled');
  expect(await db.transaction((tx) => disableBrainFeed(tx))).toBe('already-disabled');
  const unstamped = await storage.docRegistry.create(storedDocumentPath('unstamped.md'));
  if (!unstamped.ok) throw new Error('create failed');
  await storage.docRegistry.rename({
    scope: 'doc',
    from: storedDocumentPath('kept.md'),
    to: storedDocumentPath('moved.md'),
    attribution,
  });
  expect(await db.transaction((tx) => readBrainFeedState(tx))).toEqual({
    ...enabled,
    enabled: false,
  });
  expect(await feedRows()).toEqual([{ kind: 'doc', entity_id: kept.id, deleted: 0 }]);
  expect(
    await db.transaction((tx) =>
      pullBrainFeed(
        tx,
        parseBrainFeedPullRequest({ consumer: 'search-1', role: 'search', gen: 1, after: 0 }),
        clock,
      ),
    ),
  ).toMatchObject({ verdict: 'resync', resyncReason: 'feed-disabled', entries: [] });
  expect((await db.query('SELECT name FROM brain_feed_consumers')).rows).toEqual([]);
  expect(await runBrainFeedBackfill(db)).toBeUndefined();

  expect(await db.transaction((tx) => ensureBrainFeedEnabled(tx))).toBe('rotated');
  const rotated = await db.transaction((tx) => readBrainFeedState(tx));
  expect(rotated).toMatchObject({
    enabled: true,
    suspended: false,
    headPos: 0,
    pruneFloor: 0,
    backfillComplete: false,
  });
  expect(rotated?.feedId).not.toBe(enabled?.feedId);
  expect(await feedRows()).toEqual([]);
  await backfillToCompletion();
  expect(new Set((await feedRows()).map((row) => row.entity_id))).toEqual(
    new Set([kept.id, unstamped.id]),
  );
  expect(await headPos()).toBe(2);
});

test('a disabled feed stays disabled across an import suspend and seal', async () => {
  await setup(true);
  await enable();
  await db.transaction((tx) => disableBrainFeed(tx));
  const disabled = await db.transaction((tx) => readBrainFeedState(tx));
  await db.transaction((tx) => suspendBrainFeedForImport(tx));
  await db.transaction((tx) => sealBrainImport(tx, { brainId, now: clock }));
  expect(await db.transaction((tx) => readBrainFeedState(tx))).toEqual({
    ...disabled,
    enabled: false,
    suspended: false,
  });
  await storage.docRegistry.create(storedDocumentPath('after-import.md'));
  expect(await feedRows()).toEqual([]);
  expect(await headPos()).toBe(0);
});

test('a document moved into a skill path keeps its head and is queued to rebuild its links when moved back', async () => {
  await setup(true);
  const doc = await createSeeded(storedDocumentPath('notes/a.md'), 'alpha body');
  if (!doc) throw new Error('create failed');
  await runProjection();
  expect((await db.query('SELECT seq FROM doc_md_heads')).rows).toEqual([{ seq: 1 }]);

  const hidden = await storage.docRegistry.rename({
    scope: 'doc',
    from: storedDocumentPath('notes/a.md'),
    to: storedDocumentPath('.claude/skills/notes/SKILL.md'),
    attribution,
  });
  expect(hidden).toMatchObject({ ok: true });
  expect((await db.query('SELECT seq FROM doc_md_heads')).rows).toEqual([{ seq: 1 }]);
  await runProjection();
  await db.query('DELETE FROM search_jobs');

  await storage.docRegistry.rename({
    scope: 'doc',
    from: storedDocumentPath('.claude/skills/notes/SKILL.md'),
    to: storedDocumentPath('notes/a.md'),
    attribution,
  });
  expect((await db.query('SELECT doc_id, through_seq FROM search_jobs')).rows).toEqual([
    { doc_id: doc, through_seq: 1 },
  ]);
  await runProjection();
  expect((await db.query('SELECT seq FROM doc_md_heads')).rows).toEqual([{ seq: 1 }]);
  expect(
    (
      await storage.docRegistry.rename({
        scope: 'doc',
        from: storedDocumentPath('notes/a.md'),
        to: storedDocumentPath('notes/b.md'),
        attribution,
      })
    ).ok,
  ).toBe(true);
  expect((await db.query('SELECT doc_id FROM search_jobs')).rows).toEqual([]);
});

test('a skill restored from the trash without a mirrored head gets its head and size back', async () => {
  await setup(true);
  const skill = await createSeeded(
    storedDocumentPath('.claude/skills/helper/SKILL.md'),
    'helper steps',
  );
  if (!skill) throw new Error('create failed');
  await runProjection();

  const deleted = await storage.docRegistry.delete({
    scope: 'subtree',
    path: '.claude/skills/helper',
    attribution,
  });
  if (!deleted.ok || deleted.tombstone === undefined) throw new Error('the skill delete failed');
  await db.query('DELETE FROM doc_md_heads WHERE doc_id = ?', [skill]);
  await db.query('DELETE FROM search_jobs');

  const restored = await storage.docRegistry.restoreDeleted?.({
    tombstone: deleted.tombstone,
    attribution,
  });
  expect(restored?.ok).toBe(true);
  await runProjection();

  expect(
    (await db.query('SELECT total_bytes FROM doc_md_heads WHERE doc_id = ?', [skill])).rows,
  ).toEqual([{ total_bytes: Buffer.byteLength('helper steps') }]);
});

const FOLDER_NAMES = ['alpha', 'beta', 'gamma'];

const DOCUMENT_DEPENDENTS = [
  'lg_doc',
  'recent_writes',
  'doc_keyframe_chunks',
  'doc_keyframes',
  'doc_update_chunks',
  'doc_updates',
  'doc_seal_attempts',
  'doc_prune_attempts',
  'doc_archive_objects',
  'doc_log_state',
  'search_jobs',
  'search_documents',
  'search_name_deletions',
  'doc_md_heads',
  'catalog_events',
];

function purgeDocument(tx: BrainTransaction, docId: string): void {
  for (const table of DOCUMENT_DEPENDENTS)
    tx.query(`DELETE FROM ${table} WHERE doc_id = ?`, [docId]);
  tx.query('DELETE FROM docs WHERE doc_id = ?', [docId]);
}

async function liveDocs(): Promise<Array<{ id: string; path: DocumentPath }>> {
  const rows = (
    await db.query<{ doc_id: string }>('SELECT doc_id FROM docs WHERE deleted_at IS NULL')
  ).rows;
  return rows.flatMap((row) => {
    const path = storage.docRegistry.pathForId(parseDocId(row.doc_id));
    return path === undefined ? [] : [{ id: row.doc_id, path }];
  });
}

async function livePaths(view: 'paths' | 'asset_paths'): Promise<string[]> {
  return (await db.query<{ path: string }>(`${catalogPaths} SELECT path FROM ${view}`)).rows.map(
    (row) => row.path,
  );
}

async function runRandomSequence(seed: number, steps: number): Promise<CursorConsumer> {
  const random = prng(seed);
  const pick = <T>(items: readonly T[]): T | undefined =>
    items.length === 0 ? undefined : items[Math.floor(random() * items.length)];
  const folderPath = () =>
    random() < 0.3
      ? ''
      : random() < 0.5
        ? (pick(FOLDER_NAMES) as string)
        : `${pick(FOLDER_NAMES)}/${pick(FOLDER_NAMES)}`;
  const docPath = () => {
    const folder = folderPath();
    const leaf = `n${Math.floor(random() * 8)}.md`;
    return storedDocumentPath(folder ? `${folder}/${leaf}` : leaf);
  };
  const text = () => `body ${Math.floor(random() * 1_000_000).toString(36)}`;
  const tombstones: DocTombstone[] = [];
  const consumer = new CursorConsumer();
  let importing = false;

  const ops: Array<readonly [number, () => Promise<unknown>]> = [
    [6, () => storage.docRegistry.create(docPath())],
    [3, () => createSeeded(docPath(), text())],
    [2, () => storage.docRegistry.createFolder({ path: folderPath() || 'alpha', attribution })],
    [
      6,
      async () => {
        const doc = pick(await liveDocs());
        if (doc) await appendThroughAppender(doc.id, text());
      },
    ],
    [
      4,
      async () => {
        const doc = pick(await liveDocs());
        if (doc) await appendCanonical(doc.id, text());
      },
    ],
    [
      3,
      async () => {
        const doc = pick(await liveDocs());
        if (!doc) return;
        const to =
          random() < 0.25
            ? storedDocumentPath(`.claude/skills/k${Math.floor(random() * 3)}/SKILL.md`)
            : docPath();
        await storage.docRegistry.rename({ scope: 'doc', from: doc.path, to, attribution });
      },
    ],
    [
      2,
      async () => {
        const from = pick(await livePaths('paths'));
        if (from)
          await storage.docRegistry.rename({
            scope: 'subtree',
            from,
            to: folderPath() || 'delta',
            attribution,
          });
      },
    ],
    [
      2,
      async () => {
        const doc = pick(await liveDocs());
        if (!doc) return;
        const deleted = await storage.docRegistry.delete({
          scope: 'doc',
          path: doc.path,
          attribution,
        });
        if (deleted.ok && deleted.tombstone) tombstones.push(deleted.tombstone);
      },
    ],
    [
      1,
      async () => {
        const name = pick(await livePaths('paths'));
        if (!name) return;
        const deleted = await storage.docRegistry.delete({
          scope: 'subtree',
          path: name,
          attribution,
        });
        if (deleted.ok && deleted.tombstone) tombstones.push(deleted.tombstone);
      },
    ],
    [
      2,
      async () => {
        const tombstone = pick(tombstones);
        if (tombstone) await storage.docRegistry.restoreDeleted({ tombstone, attribution });
      },
    ],
    [
      2,
      () =>
        storage.docRegistry.createAsset({
          folder: folderPath(),
          filename: `img${Math.floor(random() * 6)}.png`,
          ext: '.png',
          sha256: Math.floor(random() * 16)
            .toString(16)
            .repeat(64),
          byteLength: 3,
          contentType: 'image/png',
          uploadedBy: 'tester',
          uploadedVia: 'feed-test',
          now: new Date(clock),
        }),
    ],
    [
      1,
      async () => {
        const fromPath = pick(await livePaths('asset_paths'));
        if (!fromPath) return;
        const folder = folderPath();
        const leaf = `moved${Math.floor(random() * 6)}.png`;
        await storage.docRegistry.renameAssetRecord({
          fromPath,
          toPath: folder ? `${folder}/${leaf}` : leaf,
          attribution,
        });
      },
    ],
    [
      1,
      async () => {
        const path = pick(await livePaths('asset_paths'));
        if (path) await storage.docRegistry.deleteAssetRecord({ path, attribution });
      },
    ],
    [1, () => db.query('UPDATE doc_md_heads SET updated_at = updated_at + 1')],
    [
      2,
      async () => {
        const doc = pick(
          (
            await db.query<{ doc_id: string }>(
              'SELECT doc_id FROM docs WHERE deleted_at IS NOT NULL',
            )
          ).rows,
        );
        if (!doc) return;
        if (random() < 0.5)
          await db.query('DELETE FROM doc_md_heads WHERE doc_id = ?', [doc.doc_id]);
        await db.transaction((tx) => purgeDocument(tx, doc.doc_id));
      },
    ],
    [
      2,
      () =>
        db.transaction((tx) => {
          const purgeable = `SELECT folder_id FROM folders f WHERE f.deleted_at IS NOT NULL
             AND NOT EXISTS (SELECT 1 FROM folders c WHERE c.parent_folder_id = f.folder_id)
             AND NOT EXISTS (SELECT 1 FROM docs d WHERE d.parent_folder_id = f.folder_id)
             AND NOT EXISTS (SELECT 1 FROM assets a WHERE a.parent_folder_id = f.folder_id)`;
          tx.query(`DELETE FROM catalog_events WHERE folder_id IN (${purgeable})`);
          tx.query(`DELETE FROM folders WHERE folder_id IN (${purgeable})`);
        }),
    ],
    [
      2,
      async () => {
        const doc = pick(await liveDocs());
        if (doc) await db.query('DELETE FROM doc_md_heads WHERE doc_id = ?', [doc.id]);
      },
    ],
    [
      1,
      () =>
        db.transaction((tx) => {
          tx.query(
            'DELETE FROM catalog_events WHERE asset_id IN (SELECT asset_id FROM assets WHERE deleted_at IS NOT NULL)',
          );
          tx.query('DELETE FROM assets WHERE deleted_at IS NOT NULL');
        }),
    ],
    [5, () => runProjection()],
    [2, () => enable()],
    [4, () => db.transaction((tx) => stepBrainFeedBackfill(tx, 1 + Math.floor(random() * 4)))],
    [
      1,
      () =>
        db
          .transaction((tx) => {
            stepBrainFeedBackfill(tx, 1 + Math.floor(random() * 4));
            throw new Error('backfill crashed mid-batch');
          })
          .catch(() => undefined),
    ],
    [6, () => consumer.pull(1 + Math.floor(random() * 5))],
    [
      1,
      async () => {
        if (importing) {
          importing = false;
          await alarmSchedulingTransaction(db, (tx) =>
            sealBrainImport(tx, { brainId, now: clock }),
          );
          return;
        }
        importing = true;
        await db.transaction((tx) => suspendBrainFeedForImport(tx));
      },
    ],
    [
      1,
      async () => {
        const assets = (await db.query('SELECT 1 FROM assets LIMIT 1')).rows;
        if (assets.length > 0) return;
        await db.transaction((tx) => suspendBrainFeedForImport(tx));
        await alarmSchedulingTransaction(db, (tx) => wipeBrainImport(tx, { brainId }));
        importing = false;
        tombstones.length = 0;
        await closeStorage();
        await openStorage(true);
      },
    ],
  ];
  const totalWeight = ops.reduce((sum, [weight]) => sum + weight, 0);
  for (let step = 0; step < steps; step++) {
    let roll = random() * totalWeight;
    for (const [weight, run] of ops) {
      roll -= weight;
      if (roll < 0) {
        await run();
        break;
      }
    }
    clock += 1_000;
  }
  if (importing)
    await alarmSchedulingTransaction(db, (tx) => sealBrainImport(tx, { brainId, now: clock }));
  await enable();
  await backfillToCompletion(1 + Math.floor(random() * 4));
  await consumer.drain();
  return consumer;
}

test('a cursor consumer pulling at random points converges on the live catalog, log heads and mirrors', async () => {
  let resyncs = 0;
  let entities = 0;
  for (let seed = 1; seed <= 24; seed++) {
    await setup(true);
    const consumer = await runRandomSequence(seed, 90);
    const live = await db.transaction((tx) => liveCatalog(tx), { mode: 'deferred' });
    expect(Object.fromEntries(consumer.entities), `seed ${seed}`).toEqual(Object.fromEntries(live));
    const positions = (
      await db.query<{ feed_pos: number }>('SELECT feed_pos FROM brain_feed ORDER BY feed_pos')
    ).rows.map((row) => Number(row.feed_pos));
    expect(new Set(positions).size, `seed ${seed}`).toBe(positions.length);
    expect(Math.max(0, ...positions), `seed ${seed}`).toBeLessThanOrEqual(await headPos());
    resyncs += consumer.resyncs;
    entities += live.size;
    if (seed < 24) {
      appender.destroy();
      for (const source of sources.values()) source.destroy();
      sources.clear();
      await closeStorage();
      db.close();
    }
  }
  expect(resyncs).toBeGreaterThan(0);
  expect(entities).toBeGreaterThan(24);
});

test('rotation discards every feed row so a reader starting from zero sees only restamped entities', async () => {
  await setup(true);
  await enable();
  await storage.docRegistry.create(storedDocumentPath('kept.md'));
  expect(await feedRows()).toHaveLength(1);
  await db.transaction((tx) => rotateBrainFeed(tx));
  expect(await feedRows()).toEqual([]);
  await backfillToCompletion();
  expect(await feedRows()).toHaveLength(1);
});

test('every stamped column, log head and mirror change moves its entity to the head position', async () => {
  await setup(true);
  await enable();
  await backfillToCompletion();
  const stamps = async (
    kind: string,
    id: string,
    deleted: number,
    mutate: () => Promise<unknown>,
  ): Promise<void> => {
    const before = await headPos();
    await mutate();
    const after = await headPos();
    expect(after, `${kind} ${id}`).toBe(before + 1);
    expect(
      (
        await db.query(
          'SELECT feed_pos, deleted FROM brain_feed WHERE kind = ? AND entity_id = ?',
          [kind, id],
        )
      ).rows,
    ).toEqual([{ feed_pos: after, deleted }]);
  };
  const folderId = randomUUID();
  await stamps('folder', folderId, 0, () =>
    db.query('INSERT INTO folders (folder_id, brain_id, name) VALUES (?, ?, ?)', [
      folderId,
      brainId,
      'stamped',
    ]),
  );
  for (const column of ['name', 'parent_folder_id', 'deleted_at', 'updated_at'])
    await stamps('folder', folderId, 0, () =>
      db.query(`UPDATE folders SET ${column} = ${column} WHERE folder_id = ?`, [folderId]),
    );
  const docId = randomUUID();
  await stamps('doc', docId, 0, () =>
    db.query(
      'INSERT INTO docs (doc_id, brain_id, parent_folder_id, name, current_epoch) VALUES (?, ?, ?, ?, ?)',
      [docId, brainId, folderId, 'note', 'epoch-1'],
    ),
  );
  for (const column of ['name', 'parent_folder_id', 'current_epoch', 'deleted_at', 'updated_at'])
    await stamps('doc', docId, 0, () =>
      db.query(`UPDATE docs SET ${column} = ${column} WHERE doc_id = ?`, [docId]),
    );
  await stamps('doc', docId, 0, () => appendCanonical(docId, 'first'));
  await stamps('doc', docId, 0, () => appendCanonical(docId, 'second'));
  await stamps('doc', docId, 0, () => runProjection());
  await stamps('doc', docId, 0, () => appendCanonical(docId, 'third'));
  await stamps('doc', docId, 0, () => runProjection());
  await stamps('doc', docId, 0, () =>
    db.query('DELETE FROM doc_md_heads WHERE doc_id = ?', [docId]),
  );
  const asset = await storage.docRegistry.createAsset({
    folder: '',
    filename: 'map.png',
    ext: '.png',
    sha256: 'ab'.repeat(32),
    byteLength: 3,
    contentType: 'image/png',
    uploadedBy: 'tester',
    uploadedVia: 'feed-test',
    now: new Date(clock),
  });
  if (!asset.ok) throw new Error('asset create failed');
  const assetId = asset.record.assetId;
  expect(
    (await db.query('SELECT kind FROM brain_feed WHERE entity_id = ?', [assetId])).rows,
  ).toEqual([{ kind: 'asset' }]);
  for (const column of ['name', 'parent_folder_id', 'ext', 'deleted_at', 'updated_at'])
    await stamps('asset', assetId, 0, () =>
      db.query(`UPDATE assets SET ${column} = ${column} WHERE asset_id = ?`, [assetId]),
    );
  await stamps('asset', assetId, 1, () =>
    db.transaction((tx) => {
      tx.query('DELETE FROM catalog_events WHERE asset_id = ?', [assetId]);
      tx.query('DELETE FROM assets WHERE asset_id = ?', [assetId]);
    }),
  );
  await stamps('doc', docId, 1, () => db.transaction((tx) => purgeDocument(tx, docId)));
  await stamps('folder', folderId, 1, () =>
    db.transaction((tx) => {
      tx.query('DELETE FROM catalog_events WHERE folder_id = ?', [folderId]);
      tx.query('DELETE FROM folders WHERE folder_id = ?', [folderId]);
    }),
  );
});
