import { randomUUID } from 'node:crypto';
import { storedDocumentPath } from '@inkeep/openknowledge-core/document-path';
import { parseDocId, setRuntimeLoggerFactory } from '@inkeep/openknowledge-server/storage-runtime';
import { afterEach, beforeEach, expect, test } from 'vitest';
import * as Y from 'yjs';
import { ARCHIVE_OFF } from '../archive/archive-mode.ts';
import { type BrainStorageBundle, createBrainStorageProviders } from '../brain-storage.ts';
import { alarmSchedulingTransaction, type BrainDb } from '../db/contract.ts';
import { applyLocalBrainMigrations } from '../db/migrate.ts';
import { type NodeBrainDb, openNodeSqliteDb } from '../db/open.ts';
import type { BrainFeedKind } from '../db/schema.ts';
import { appendLogUpdate } from '../doclog/append.ts';
import { writeHeadMirrorTransaction } from '../persistence/head-mirror.ts';
import { SearchProjection } from '../search-projection.ts';
import { ensureBrainFeedEnabled, readBrainFeedState, runBrainFeedBackfill } from './brain-feed.ts';
import { type BrainFeedEntry, parseBrainFeedPullRequest, pullBrainFeed } from './feed-pull.ts';

type ColumnRecord = Readonly<Record<string, Readonly<Record<string, string>>>>;

type TableClass =
  | { readonly kind: 'source' }
  | { readonly kind: 'not-followed'; readonly reason: string };

type TriggerEvent = 'insert' | 'update' | 'delete';

interface FeedTriggerCoverage {
  readonly events: readonly TriggerEvent[];
  readonly updateOf: readonly string[] | 'every column' | undefined;
}

const SOURCE: TableClass = { kind: 'source' };

function notFollowed(reason: string): TableClass {
  return { kind: 'not-followed', reason };
}

const ROW_KEY = 'row key; a new id is a new row, which the insert and delete triggers stamp';
const OWNING_BRAIN = 'owning project; one project database holds one feed, so pulls never read it';
const CREATED_AT = 'creation time; the pull carries updated_at, not created_at';
const SORT_KEYS =
  'listing case-fold and sort keys derived from the stamped name and extension; the pull does not read them';
const CONTENT_MODIFIED_AT =
  'listing content time; content changes reach the feed through the stamped log head';
const ASSET_BLOB =
  'upload provenance and blob revision counter; the pull carries the stored file fields, not these';
const LOG_BOOKKEEPING =
  'archive, seal, prune and pending-write bookkeeping; the pull reads only head_seq from the log state';
const MIRROR_BOOKKEEPING = 'mirror bookkeeping the pull does not read';
const MIRROR_PAGE_IDENTITY =
  'declared page title and icon derived from the mirror body for the tree listing; the pull does not read them';
const SYNC_REVISION =
  'folder sync version counter; the pull carries the stamped name, folder and deletion, and a folder rename reaches it through the stamped folder row';
const STORED_FILE_FIELDS =
  'demotion link; the pull carries the stored file fields, not the page it replaced';
const TRASH_LIFETIME =
  'trash lifetime; it changes with the stamped deleted_at, except a delete for good, which leaves the row deleted, and the pull does not read it';
const DOCUMENT_MODE =
  'document executable bit; the pull carries the stamped name and folder, and bound folders read the bit from the folder listing';

const UNSTAMPED: ColumnRecord = {
  docs: {
    doc_id: ROW_KEY,
    brain_id: OWNING_BRAIN,
    created_at: CREATED_AT,
    name_fold: SORT_KEYS,
    sort_extension: SORT_KEYS,
    sort_key: SORT_KEYS,
    sort_unicode_key: SORT_KEYS,
    sort_upper_rank: SORT_KEYS,
    sort_lower_rank: SORT_KEYS,
    path_revision: SYNC_REVISION,
    executable: DOCUMENT_MODE,
    restorable_until: TRASH_LIFETIME,
  },
  folders: {
    folder_id: ROW_KEY,
    brain_id: OWNING_BRAIN,
    created_at: CREATED_AT,
    name_fold: SORT_KEYS,
    sort_key: SORT_KEYS,
    sort_unicode_key: SORT_KEYS,
    sort_upper_rank: SORT_KEYS,
    sort_lower_rank: SORT_KEYS,
    content_modified_at: CONTENT_MODIFIED_AT,
    restorable_until: TRASH_LIFETIME,
  },
  assets: {
    asset_id: ROW_KEY,
    brain_id: OWNING_BRAIN,
    name_fold: SORT_KEYS,
    uploaded_by: ASSET_BLOB,
    uploaded_via: ASSET_BLOB,
    created_at: CREATED_AT,
    sort_extension: SORT_KEYS,
    sort_key: SORT_KEYS,
    sort_unicode_key: SORT_KEYS,
    sort_upper_rank: SORT_KEYS,
    sort_lower_rank: SORT_KEYS,
    content_revision: ASSET_BLOB,
    path_revision: SYNC_REVISION,
    demoted_from_doc_id: STORED_FILE_FIELDS,
    restorable_until: TRASH_LIFETIME,
  },
  doc_log_state: {
    doc_id: ROW_KEY,
    epoch:
      'row key with doc_id; the log inserts a row per epoch and never re-keys one, and re-keying would change logHead, so a writer that re-keys must stamp',
    archived_through: LOG_BOOKKEEPING,
    truncated_through: LOG_BOOKKEEPING,
    truncated_session: LOG_BOOKKEEPING,
    truncated_actor_timestamp: LOG_BOOKKEEPING,
    truncated_principal_id: LOG_BOOKKEEPING,
    truncated_actor_client_id: LOG_BOOKKEEPING,
    truncated_actor_connection_type: LOG_BOOKKEEPING,
    truncated_actor_session_id: LOG_BOOKKEEPING,
    truncated_actor_session_name: LOG_BOOKKEEPING,
    block_cause: LOG_BOOKKEEPING,
    prune_parked: LOG_BOOKKEEPING,
    pending_bytes: LOG_BOOKKEEPING,
    pending_since: LOG_BOOKKEEPING,
    last_edit_at: LOG_BOOKKEEPING,
    live_bytes: LOG_BOOKKEEPING,
    seal_errors: LOG_BOOKKEEPING,
    prune_errors: LOG_BOOKKEEPING,
    seal_failures: LOG_BOOKKEEPING,
    seal_retry_at: LOG_BOOKKEEPING,
    seal_failed_at: LOG_BOOKKEEPING,
    prune_failures: LOG_BOOKKEEPING,
    prune_retry_at: LOG_BOOKKEEPING,
    prune_failed_at: LOG_BOOKKEEPING,
    seal_due_at: LOG_BOOKKEEPING,
    log_bytes: LOG_BOOKKEEPING,
    verified_through: LOG_BOOKKEEPING,
    block_retry_at: LOG_BOOKKEEPING,
    block_repeats: LOG_BOOKKEEPING,
    park_retry_at: LOG_BOOKKEEPING,
    park_repeats: LOG_BOOKKEEPING,
  },
  symlinks: {
    symlink_id: ROW_KEY,
    brain_id: OWNING_BRAIN,
    created_at: CREATED_AT,
    name_fold: SORT_KEYS,
  },
  doc_md_heads: {
    doc_id: ROW_KEY,
    chunk_count: MIRROR_BOOKKEEPING,
    updated_at: MIRROR_BOOKKEEPING,
    page_title: MIRROR_PAGE_IDENTITY,
    page_icon: MIRROR_PAGE_IDENTITY,
  },
};

const VERSIONED_BY_STAMPED_HEAD: ColumnRecord = {
  docs: {
    content_modified_at:
      'the pull reads it as stored.contentModifiedAt; the log append, its only writer after insert, changes it in the transaction that moves the stamped doc_log_state.head_seq',
  },
  doc_md_heads: {
    total_bytes:
      'the pull reads it as mirror.totalBytes; writeHeadMirrorTransaction, its only writer, changes it only together with a stamped epoch or seq move',
  },
};

const ROW_KEYS = [
  'assets.asset_id',
  'doc_log_state.doc_id',
  'doc_log_state.epoch',
  'doc_md_heads.doc_id',
  'docs.doc_id',
  'folders.folder_id',
  'symlinks.symlink_id',
];

const BRAIN_IDENTITY =
  'project identity, settings, membership, sessions and login state; the index keys on documents, not on who can reach them';
const LOCAL_PROJECTION =
  'local disk projection and import bookkeeping; the docs and folders rows it projects are followed directly';
const LOCAL_CUSTODY =
  'desktop custody and sync bookkeeping for files on disk; the doc and asset changes it causes land in followed tables';
const DOC_LOG =
  'document update log, versions, archive and seal or prune bookkeeping; a new update moves doc_log_state.head_seq, which is stamped';
const DERIVED_INDEXES =
  'derived search, link and directory indexes; the index builds its own from feed entries';
const CATALOG_HISTORY =
  'history and trash records of catalog operations; the resulting docs, folders and assets rows are followed';
const ASSET_STORAGE =
  'asset blob storage and upload sessions; a committed asset lands in assets, which is followed';
const COMMENTS = 'comment threads; not document or catalog state the index reads';
const RUN_BOOKKEEPING = 'run, lease and skill placement bookkeeping';
const SKILL_BASELINES =
  'skill install versions; a skill revert reads them directly and the index never does';
const ASSET_VERSIONS =
  'file version history; the version listing reads it directly and the index never does, and the current bytes a restore writes land in assets, which is followed';
const FOLDER_SYNC =
  'folder sync bindings, batches and operation receipts; the content changes an operation commits land in followed tables';

const TABLES: Readonly<Record<string, TableClass>> = {
  docs: SOURCE,
  folders: SOURCE,
  assets: SOURCE,
  doc_log_state: SOURCE,
  doc_md_heads: SOURCE,
  doc_md_chunks: notFollowed(
    'the pull reads its rows as the mirror body; writeHeadMirrorTransaction, its only writer, replaces them only when doc_md_heads epoch or seq moves, which is stamped',
  ),
  brains: notFollowed(BRAIN_IDENTITY),
  brain_settings: notFollowed(BRAIN_IDENTITY),
  brain_opens: notFollowed(BRAIN_IDENTITY),
  brain_identity_state: notFollowed(BRAIN_IDENTITY),
  brain_membership_operations: notFollowed(BRAIN_IDENTITY),
  brain_access_renewals: notFollowed(BRAIN_IDENTITY),
  brain_entitlements: notFollowed(BRAIN_IDENTITY),
  principals: notFollowed(BRAIN_IDENTITY),
  local_projection_bindings: notFollowed(LOCAL_PROJECTION),
  local_projected_folders: notFollowed(LOCAL_PROJECTION),
  local_projection_obligations: notFollowed(LOCAL_PROJECTION),
  local_import_manifests: notFollowed(LOCAL_PROJECTION),
  local_import_files: notFollowed(LOCAL_PROJECTION),
  local_branch_locks: notFollowed(LOCAL_PROJECTION),
  local_displaced_versions: notFollowed(LOCAL_PROJECTION),
  base_content: notFollowed(LOCAL_CUSTODY),
  conflict_record: notFollowed(LOCAL_CUSTODY),
  doc_mapping: notFollowed(LOCAL_CUSTODY),
  doc_status: notFollowed(LOCAL_CUSTODY),
  echo_marker: notFollowed(LOCAL_CUSTODY),
  incident_history: notFollowed(LOCAL_CUSTODY),
  notice: notFollowed(LOCAL_CUSTODY),
  pending_op: notFollowed(LOCAL_CUSTODY),
  quarantine: notFollowed(LOCAL_CUSTODY),
  recovery_version: notFollowed(LOCAL_CUSTODY),
  replica: notFollowed(LOCAL_CUSTODY),
  symlink_custody: notFollowed(LOCAL_CUSTODY),
  tombstone: notFollowed(LOCAL_CUSTODY),
  asset_alias: notFollowed(LOCAL_CUSTODY),
  asset_custody: notFollowed(LOCAL_CUSTODY),
  asset_divergence: notFollowed(LOCAL_CUSTODY),
  asset_link: notFollowed(LOCAL_CUSTODY),
  page_demotion: notFollowed(LOCAL_CUSTODY),
  doc_updates: notFollowed(DOC_LOG),
  doc_update_chunks: notFollowed(DOC_LOG),
  doc_archive_objects: notFollowed(DOC_LOG),
  doc_keyframes: notFollowed(DOC_LOG),
  doc_keyframe_chunks: notFollowed(DOC_LOG),
  seal_thresholds: notFollowed(DOC_LOG),
  recent_writes: notFollowed(DOC_LOG),
  doc_seal_attempts: notFollowed(DOC_LOG),
  doc_prune_attempts: notFollowed(DOC_LOG),
  archive_timelines: notFollowed(DOC_LOG),
  archive_pacing: notFollowed(DOC_LOG),
  archive_prune_state: notFollowed(DOC_LOG),
  asset_versions: notFollowed(ASSET_VERSIONS),
  doc_cleanup: notFollowed(DOC_LOG),
  doc_cleanup_schedule: notFollowed(DOC_LOG),
  skill_baselines: notFollowed(SKILL_BASELINES),
  skill_baseline_chunks: notFollowed(SKILL_BASELINES),
  search_documents: notFollowed(DERIVED_INDEXES),
  search_jobs: notFollowed(DERIVED_INDEXES),
  search_name_deletions: notFollowed(DERIVED_INDEXES),
  search_fts: notFollowed(DERIVED_INDEXES),
  search_fts_config: notFollowed(DERIVED_INDEXES),
  search_fts_data: notFollowed(DERIVED_INDEXES),
  search_fts_docsize: notFollowed(DERIVED_INDEXES),
  search_fts_idx: notFollowed(DERIVED_INDEXES),
  search_trigram: notFollowed(DERIVED_INDEXES),
  search_trigram_config: notFollowed(DERIVED_INDEXES),
  search_trigram_data: notFollowed(DERIVED_INDEXES),
  search_trigram_docsize: notFollowed(DERIVED_INDEXES),
  search_trigram_idx: notFollowed(DERIVED_INDEXES),
  lg_doc: notFollowed(DERIVED_INDEXES),
  lg_edge: notFollowed(DERIVED_INDEXES),
  lg_ext: notFollowed(DERIVED_INDEXES),
  lg_dep: notFollowed(DERIVED_INDEXES),
  lg_tag: notFollowed(DERIVED_INDEXES),
  lg_state: notFollowed(DERIVED_INDEXES),
  lg_mirror_wait: notFollowed(DERIVED_INDEXES),
  lg_backfill_retry: notFollowed(DERIVED_INDEXES),
  lg_rename: notFollowed(DERIVED_INDEXES),
  link_resolve_pending: notFollowed(DERIVED_INDEXES),
  link_resolve_queue: notFollowed(DERIVED_INDEXES),
  directory_revisions: notFollowed(DERIVED_INDEXES),
  catalog_events: notFollowed(CATALOG_HISTORY),
  local_byte_journal: notFollowed(CATALOG_HISTORY),
  removed_docs_journal: notFollowed(CATALOG_HISTORY),
  erased_items: notFollowed(CATALOG_HISTORY),
  symlinks: SOURCE,
  stored_objects: notFollowed(ASSET_STORAGE),
  stored_object_deletes: notFollowed(ASSET_STORAGE),
  uploads: notFollowed(ASSET_STORAGE),
  upload_parts: notFollowed(ASSET_STORAGE),
  comment_threads: notFollowed(COMMENTS),
  comment_messages: notFollowed(COMMENTS),
  leases: notFollowed(RUN_BOOKKEEPING),
  skill_copy_placements: notFollowed(RUN_BOOKKEEPING),
  skill_copy_conversions: notFollowed(RUN_BOOKKEEPING),
  skill_imports: notFollowed(
    'imported-skill provenance; the skills listing reads it directly and the index never does, and the files an update or revert writes land in docs and assets, which are followed',
  ),
  sync_bindings: notFollowed(FOLDER_SYNC),
  sync_batches: notFollowed(FOLDER_SYNC),
  sync_operations: notFollowed(FOLDER_SYNC),
  sync_batch_pages: notFollowed(FOLDER_SYNC),
};

const TRIGGER_HEAD =
  /^CREATE TRIGGER\s+\S+\s+AFTER\s+(INSERT|UPDATE|DELETE)(?:\s+OF\s+(.+?))?\s+ON\s/is;

function unquote(identifier: string): string {
  return identifier.trim().replace(/^[`"[]|[`"\]]$/g, '');
}

async function readFeedTriggerCoverage(db: BrainDb): Promise<Map<string, FeedTriggerCoverage>> {
  const triggers = await db.query<{ name: string; tbl_name: string; sql: string }>(
    `SELECT name, tbl_name, sql FROM sqlite_master
      WHERE type = 'trigger' AND name LIKE 'brain\\_feed\\_%' ESCAPE '\\'
        AND tbl_name NOT LIKE 'brain\\_feed%' ESCAPE '\\'
        ORDER BY tbl_name, name`,
  );
  const coverage = new Map<
    string,
    { events: Set<TriggerEvent>; updateOf?: Set<string> | 'every column' }
  >();
  for (const trigger of triggers.rows) {
    const head = TRIGGER_HEAD.exec(trigger.sql);
    if (!head?.[1]) throw new Error(`cannot read the event of trigger ${trigger.name}`);
    const event = head[1].toLowerCase() as TriggerEvent;
    const table = coverage.get(trigger.tbl_name) ?? { events: new Set<TriggerEvent>() };
    table.events.add(event);
    if (event === 'update') {
      if (head[2] === undefined) table.updateOf = 'every column';
      else if (table.updateOf !== 'every column') {
        const columns = table.updateOf ?? new Set<string>();
        for (const column of head[2].split(',')) columns.add(unquote(column));
        table.updateOf = columns;
      }
    }
    coverage.set(trigger.tbl_name, table);
  }
  return new Map(
    [...coverage].map(([table, { events, updateOf }]) => [
      table,
      {
        events: [...events].sort(),
        updateOf: updateOf instanceof Set ? [...updateOf].sort() : updateOf,
      },
    ]),
  );
}

async function tableColumns(db: BrainDb, table: string): Promise<string[]> {
  return (
    await db.query<{ name: string }>('SELECT name FROM pragma_table_info(?) ORDER BY cid', [table])
  ).rows.map((row) => row.name);
}

async function userTables(db: BrainDb): Promise<string[]> {
  return (
    await db.query<{ name: string }>(
      `SELECT name FROM sqlite_master
        WHERE type = 'table'
          AND name NOT LIKE 'sqlite\\_%' ESCAPE '\\'
          AND name NOT IN ('__drizzle_migrations', '__local_search_migrations')
          AND name NOT LIKE 'brain\\_feed%' ESCAPE '\\'
        ORDER BY name`,
    )
  ).rows.map((row) => row.name);
}

function mergeColumnRecords(...records: readonly ColumnRecord[]): ColumnRecord {
  const merged: Record<string, Record<string, string>> = {};
  for (const record of records)
    for (const [table, columns] of Object.entries(record))
      merged[table] = { ...merged[table], ...columns };
  return merged;
}

async function columnFindings(db: BrainDb, unstamped: ColumnRecord): Promise<string[]> {
  const coverage = await readFeedTriggerCoverage(db);
  const findings: string[] = [];
  const tables = [...new Set([...coverage.keys(), ...Object.keys(unstamped)])].sort();
  for (const table of tables) {
    const triggers = coverage.get(table);
    if (triggers === undefined) {
      findings.push(
        `${table} is listed in UNSTAMPED but has no project feed triggers; remove it from UNSTAMPED.`,
      );
      continue;
    }
    const listed = unstamped[table] ?? {};
    const columns = await tableColumns(db, table);
    const stamped = (column: string) =>
      triggers.updateOf === 'every column' || (triggers.updateOf?.includes(column) ?? false);
    for (const column of columns) {
      if (stamped(column)) {
        if (column in listed)
          findings.push(
            `${table}.${column} is listed in UNSTAMPED but a project feed trigger stamps it; remove it from UNSTAMPED.`,
          );
      } else if (!(column in listed)) {
        findings.push(
          `${table}.${column} is not stamped by a project feed trigger and not listed as unstamped. If a project feed pull reads it or a change to it should reach the index, add it to that table's AFTER UPDATE OF list in a new migration; otherwise list it in UNSTAMPED with the reason.`,
        );
      }
    }
    for (const column of Object.keys(listed))
      if (!columns.includes(column))
        findings.push(
          `${table}.${column} is listed in UNSTAMPED but no longer exists; remove it from UNSTAMPED.`,
        );
  }
  return findings;
}

async function tableFindings(
  db: BrainDb,
  tables: Readonly<Record<string, TableClass>>,
): Promise<string[]> {
  const coverage = await readFeedTriggerCoverage(db);
  const live = await userTables(db);
  const findings: string[] = [];
  for (const table of live) {
    const classified = tables[table];
    if (classified === undefined)
      findings.push(
        `${table} is new. If the project index should follow its rows, add project feed insert/update/delete triggers for it in a new migration and mark it source; otherwise mark it not-followed with the reason.`,
      );
    else if (classified.kind === 'source' && !coverage.has(table))
      findings.push(
        `${table} is marked source but has no project feed triggers; add its insert/update/delete triggers in a new migration or mark it not-followed with the reason.`,
      );
    else if (classified.kind === 'not-followed' && coverage.has(table))
      findings.push(
        `${table} has project feed triggers but is marked not-followed; mark it source.`,
      );
  }
  for (const table of Object.keys(tables))
    if (!live.includes(table))
      findings.push(`${table} is classified but no longer exists; remove it from TABLES.`);
  return findings;
}

const attribution = { actor: 'agent-feed', session: 'feed-coverage-test', summary: undefined };

let clock: number;
let db: NodeBrainDb;
let brainId: string;
let storage: BrainStorageBundle;
let releaseLease: () => Promise<void>;
const seeds: Y.Doc[] = [];

beforeEach(async ({ onTestFinished }) => {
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
  clock = 1_800_000_000_000;
  db = openNodeSqliteDb(':memory:', { now: () => clock });
  await applyLocalBrainMigrations(db);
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
  for (const seed of seeds.splice(0)) seed.destroy();
  await storage.collaborationPersistence.drain?.(5000);
  await releaseLease();
  db.close();
});

interface FeedFixture {
  readonly docId: string;
  readonly folderId: string;
  readonly assetId: string;
  readonly symlinkId: string;
  readonly otherBrainId: string;
}

async function seedFeedFixture(): Promise<FeedFixture> {
  const otherBrainId = randomUUID();
  await db.query('INSERT INTO brains (brain_id, name) VALUES (?, ?)', [otherBrainId, 'other']);
  const folderId = randomUUID();
  await db.query('INSERT INTO folders (folder_id, brain_id, name) VALUES (?, ?, ?)', [
    folderId,
    brainId,
    'covered',
  ]);
  const seed = new Y.Doc();
  seeds.push(seed);
  seed.getText('source').insert(0, 'covered body');
  const created = await storage.docRegistry.createSeeded(
    storedDocumentPath('covered-note.md'),
    attribution,
    Y.encodeStateAsUpdate(seed),
  );
  if (!created.ok) throw new Error('seeding the covered document failed');
  const before = Y.encodeStateVector(seed);
  seed.getText('source').insert(0, 'second ');
  const epoch = (
    await db.query<{ current_epoch: string }>('SELECT current_epoch FROM docs WHERE doc_id = ?', [
      created.id,
    ])
  ).rows[0]?.current_epoch;
  if (epoch === undefined) throw new Error('the covered document has no epoch');
  await db.transaction((tx) =>
    appendLogUpdate(tx, {
      docId: created.id,
      epoch,
      bytes: Y.encodeStateAsUpdate(seed, before),
      principal: 'file-system',
      session: 'filesync',
      brainId,
      actorTimestamp: clock,
    }),
  );
  await db.query('UPDATE doc_log_state SET archived_through = 1 WHERE doc_id = ?', [created.id]);
  clock += 30_000;
  await new SearchProjection(db, brainId).alarm();
  const asset = await storage.docRegistry.createAsset({
    folder: '',
    filename: 'covered.png',
    ext: '.png',
    sha256: 'ab'.repeat(32),
    byteLength: 3,
    contentType: 'image/png',
    uploadedBy: 'tester',
    uploadedVia: 'feed-coverage-test',
    now: new Date(clock),
  });
  if (!asset.ok) throw new Error('seeding the covered asset failed');
  const link = await storage.docRegistry.createSymlink({
    path: 'covered-link',
    target: 'covered',
    attribution,
  });
  if (!link.ok) throw new Error(`seeding the covered link failed: ${link.reason}`);
  await alarmSchedulingTransaction(db, (tx) => ensureBrainFeedEnabled(tx));
  for (let pass = 0; pass < 1000; pass++) {
    const step = await runBrainFeedBackfill(db);
    if (step === undefined || step.complete) break;
  }
  return {
    docId: created.id,
    folderId,
    assetId: asset.record.assetId,
    symlinkId: link.record.symlinkId,
    otherBrainId,
  };
}

const ENTITY_OF: Readonly<
  Record<
    string,
    { readonly kind: BrainFeedKind; readonly id: keyof FeedFixture; readonly idColumn: string }
  >
> = {
  docs: { kind: 'doc', id: 'docId', idColumn: 'doc_id' },
  doc_log_state: { kind: 'doc', id: 'docId', idColumn: 'doc_id' },
  doc_md_heads: { kind: 'doc', id: 'docId', idColumn: 'doc_id' },
  folders: { kind: 'folder', id: 'folderId', idColumn: 'folder_id' },
  assets: { kind: 'asset', id: 'assetId', idColumn: 'asset_id' },
  symlinks: { kind: 'symlink', id: 'symlinkId', idColumn: 'symlink_id' },
};

const SAMPLE_VALUES: Readonly<Record<string, (fixture: FeedFixture) => unknown>> = {
  'docs.brain_id': (fixture) => fixture.otherBrainId,
  'folders.brain_id': (fixture) => fixture.otherBrainId,
  'assets.brain_id': (fixture) => fixture.otherBrainId,
  'symlinks.brain_id': (fixture) => fixture.otherBrainId,
  'assets.sha256': () => 'cd'.repeat(32),
};

function changedValue(declaredType: string, current: unknown): unknown {
  if (/INT/i.test(declaredType)) return current == null ? 1 : Number(current) + 1;
  if (/BLOB/i.test(declaredType)) return Buffer.from([0xfe, 0xed]);
  return current == null ? 'probe' : `${String(current)}-probe`;
}

async function headPos(): Promise<number> {
  const state = await db.transaction((tx) => readBrainFeedState(tx));
  if (!state) throw new Error('no feed state');
  return state.headPos;
}

async function entryFromZero(kind: BrainFeedKind, id: string): Promise<BrainFeedEntry> {
  const result = await db.transaction((tx) =>
    pullBrainFeed(
      tx,
      parseBrainFeedPullRequest({
        consumer: 'coverage',
        role: 'search',
        gen: 1,
        after: 0,
        limit: 1024,
      }),
      clock,
    ),
  );
  if (result.verdict !== 'ok') throw new Error(`pull from zero resynced: ${result.resyncReason}`);
  const matches = result.entries.filter((entry) => entry.kind === kind && entry.id === id);
  if (matches.length !== 1 || !matches[0])
    throw new Error(`expected one ${kind} entry for ${id}, got ${matches.length}`);
  return matches[0];
}

async function columnValue(table: string, column: string, idColumn: string, id: string) {
  const row = (
    await db.query<{ value: unknown }>(
      `SELECT ${column} AS value FROM ${table} WHERE ${idColumn} = ?`,
      [id],
    )
  ).rows[0];
  if (row === undefined) throw new Error(`the fixture has no ${table} row for ${id}`);
  return row.value;
}

const CHANGEABLE_UNSTAMPED = Object.entries(UNSTAMPED)
  .flatMap(([table, columns]) => Object.keys(columns).map((column) => `${table}.${column}`))
  .filter((qualified) => !ROW_KEYS.includes(qualified));

test('the live schema has no unclassified feed source column or table', async () => {
  expect(
    await columnFindings(db, mergeColumnRecords(UNSTAMPED, VERSIONED_BY_STAMPED_HEAD)),
  ).toEqual([]);
  expect(await tableFindings(db, TABLES)).toEqual([]);
});

test('entity tables stamp on insert, update and delete, the log head on insert and update, and the mirror on all three', async () => {
  const coverage = await readFeedTriggerCoverage(db);
  expect(Object.fromEntries([...coverage].map(([table, { events }]) => [table, events]))).toEqual({
    assets: ['delete', 'insert', 'update'],
    doc_log_state: ['insert', 'update'],
    doc_md_heads: ['delete', 'insert', 'update'],
    docs: ['delete', 'insert', 'update'],
    folders: ['delete', 'insert', 'update'],
    symlinks: ['delete', 'insert', 'update'],
  });
});

test('row keys are the only unstamped columns skipped by the isolated-change check, and they match the primary keys', async () => {
  const primaryKeys: string[] = [];
  for (const table of Object.keys(UNSTAMPED))
    for (const row of (
      await db.query<{ name: string }>('SELECT name FROM pragma_table_info(?) WHERE pk > 0', [
        table,
      ])
    ).rows)
      primaryKeys.push(`${table}.${row.name}`);
  expect(primaryKeys.sort()).toEqual(ROW_KEYS);
});

test('a column added to docs without a stamp or an UNSTAMPED entry is reported with the fix', async () => {
  await db.query('ALTER TABLE docs ADD COLUMN probe TEXT');
  expect(
    await columnFindings(db, mergeColumnRecords(UNSTAMPED, VERSIONED_BY_STAMPED_HEAD)),
  ).toEqual([
    "docs.probe is not stamped by a project feed trigger and not listed as unstamped. If a project feed pull reads it or a change to it should reach the index, add it to that table's AFTER UPDATE OF list in a new migration; otherwise list it in UNSTAMPED with the reason.",
  ]);
});

test('an UNSTAMPED entry for a missing column, a stamped column or a table without triggers is reported', async () => {
  const stale = mergeColumnRecords(UNSTAMPED, VERSIONED_BY_STAMPED_HEAD, {
    docs: { retired_column: 'gone', name: 'stamped' },
    leases: { holder_id: 'not a source table' },
  });
  expect(await columnFindings(db, stale)).toEqual([
    'docs.name is listed in UNSTAMPED but a project feed trigger stamps it; remove it from UNSTAMPED.',
    'docs.retired_column is listed in UNSTAMPED but no longer exists; remove it from UNSTAMPED.',
    'leases is listed in UNSTAMPED but has no project feed triggers; remove it from UNSTAMPED.',
  ]);
});

test('a new table, a source table without triggers, triggers on a not-followed table and a removed table are reported', async () => {
  await db.query('CREATE TABLE probe_rows (probe_id TEXT PRIMARY KEY NOT NULL)');
  expect(await tableFindings(db, TABLES)).toEqual([
    'probe_rows is new. If the project index should follow its rows, add project feed insert/update/delete triggers for it in a new migration and mark it source; otherwise mark it not-followed with the reason.',
  ]);
  expect(await tableFindings(db, { ...TABLES, probe_rows: SOURCE })).toEqual([
    'probe_rows is marked source but has no project feed triggers; add its insert/update/delete triggers in a new migration or mark it not-followed with the reason.',
  ]);
  await db.query(
    'CREATE TRIGGER brain_feed_probe_insert AFTER INSERT ON probe_rows BEGIN SELECT 1; END',
  );
  expect(await tableFindings(db, { ...TABLES, probe_rows: notFollowed('probe') })).toEqual([
    'probe_rows has project feed triggers but is marked not-followed; mark it source.',
  ]);
  expect(
    await tableFindings(db, { ...TABLES, probe_rows: SOURCE, retired_rows: notFollowed('gone') }),
  ).toEqual(['retired_rows is classified but no longer exists; remove it from TABLES.']);
});

test.each(CHANGEABLE_UNSTAMPED)(
  'changing only %s leaves the feed head and a pull from zero unchanged',
  async (qualified) => {
    const [table = '', column = ''] = qualified.split('.');
    const entity = ENTITY_OF[table];
    if (entity === undefined) throw new Error(`no fixture entity for ${table}`);
    const fixture = await seedFeedFixture();
    const id = fixture[entity.id];
    const before = await entryFromZero(entity.kind, id);
    const head = await headPos();
    const current = await columnValue(table, column, entity.idColumn, id);
    const declaredType =
      (
        await db.query<{ type: string }>('SELECT type FROM pragma_table_info(?) WHERE name = ?', [
          table,
          column,
        ])
      ).rows[0]?.type ?? '';
    const next = SAMPLE_VALUES[qualified]?.(fixture) ?? changedValue(declaredType, current);
    await db.query(`UPDATE ${table} SET ${column} = ? WHERE ${entity.idColumn} = ?`, [next, id]);
    expect(
      await columnValue(table, column, entity.idColumn, id),
      `${qualified} changed`,
    ).not.toEqual(current);
    expect(await headPos(), `changing only ${qualified} moved the feed head`).toBe(head);
    expect(
      await entryFromZero(entity.kind, id),
      `${qualified} feeds the project feed payload, so it must be stamped: add it to ${table}'s AFTER UPDATE OF list in a new migration and remove it from UNSTAMPED`,
    ).toEqual(before);
  },
);

test('doc_md_heads.total_bytes changes a pull in isolation, and the mirror writer never rewrites it or the chunks without moving epoch or seq', async () => {
  const fixture = await seedFeedFixture();
  const before = await entryFromZero('doc', fixture.docId);
  if (before.kind !== 'doc' || before.removed || before.mirror === null)
    throw new Error('the covered document has no mirror');
  const head = await headPos();
  const docId = parseDocId(fixture.docId);
  for (const seq of [before.mirror.seq, before.mirror.seq - 1])
    expect(
      await db.transaction((tx) =>
        writeHeadMirrorTransaction(tx, {
          docId,
          epoch: before.mirror?.epoch ?? '',
          seq,
          mdText: 'a rewritten mirror body that is longer than the covered body',
        }),
      ),
      `mirror rewrite at seq ${seq}`,
    ).toBe(false);
  expect(await headPos()).toBe(head);
  expect(await entryFromZero('doc', fixture.docId)).toEqual(before);
  await db.query('UPDATE doc_md_heads SET total_bytes = total_bytes + 1 WHERE doc_id = ?', [
    fixture.docId,
  ]);
  expect(await headPos()).toBe(head);
  expect(await entryFromZero('doc', fixture.docId)).toEqual({
    ...before,
    mirror: { ...before.mirror, totalBytes: before.mirror.totalBytes + 1 },
    stored: {
      ...before.stored,
      mirror: {
        epoch: before.mirror.epoch,
        seq: before.mirror.seq,
        totalBytes: before.mirror.totalBytes + 1,
      },
    },
  });
});

test('docs.content_modified_at reaches a pull with the one stamp of the log append that moves it', async () => {
  const fixture = await seedFeedFixture();
  const before = await entryFromZero('doc', fixture.docId);
  if (before.kind !== 'doc' || before.removed) throw new Error('the covered document is missing');
  const head = await headPos();
  clock += 60_000;
  await db.transaction((tx) =>
    appendLogUpdate(tx, {
      docId: parseDocId(fixture.docId),
      epoch: before.currentEpoch,
      bytes: Y.encodeStateAsUpdate(new Y.Doc()),
      principal: 'file-system',
      session: 'filesync',
      brainId,
      actorTimestamp: clock,
    }),
  );
  expect(await headPos()).toBe(head + 1);
  const after = await entryFromZero('doc', fixture.docId);
  if (after.kind !== 'doc' || after.removed) throw new Error('the covered document is missing');
  expect(after.stored.contentModifiedAt).toBe(clock);
  expect(after.stored.contentModifiedAt).toBeGreaterThan(before.stored.contentModifiedAt);
});
