import type { BrainQueryable } from '../db/contract.ts';
import { EFFECTIVE_KEY } from '../doclog/erase-assets.ts';
import { ENTRY_OF_ITS_OWN } from '../registry/catalog/trash.ts';
import type { BrainCopyRefusalCode } from './ids.ts';
import {
  BRAIN_COPY_FILE_EVENTS,
  BRAIN_COPY_LIVE_FILES,
  type BrainCopySchemaState,
  brainCopyDigest,
  brainCopySchemaState,
} from './source.ts';

export type BrainCopyTableRole = 'carried' | 'rebuilt' | 'own' | 'not-carried';

export const BRAIN_COPY_TABLE_ROLES: Readonly<Partial<Record<string, BrainCopyTableRole>>> = {
  principals: 'carried',
  folders: 'carried',
  directory_revisions: 'carried',
  docs: 'carried',
  symlinks: 'carried',
  catalog_events: 'carried',
  doc_updates: 'carried',
  doc_update_chunks: 'carried',
  comment_threads: 'carried',
  comment_messages: 'carried',
  skill_imports: 'carried',
  skill_baselines: 'carried',
  skill_baseline_chunks: 'carried',
  assets: 'carried',
  asset_versions: 'carried',
  doc_archive_objects: 'rebuilt',
  doc_keyframes: 'rebuilt',
  doc_keyframe_chunks: 'rebuilt',
  doc_log_state: 'rebuilt',
  doc_md_heads: 'rebuilt',
  doc_md_chunks: 'rebuilt',
  doc_seal_attempts: 'rebuilt',
  doc_prune_attempts: 'rebuilt',
  doc_cleanup: 'rebuilt',
  doc_cleanup_schedule: 'rebuilt',
  archive_pacing: 'rebuilt',
  archive_prune_state: 'rebuilt',
  archive_timelines: 'rebuilt',
  seal_thresholds: 'rebuilt',
  recent_writes: 'rebuilt',
  stored_objects: 'rebuilt',
  search_documents: 'rebuilt',
  search_fts: 'rebuilt',
  search_fts_config: 'rebuilt',
  search_fts_data: 'rebuilt',
  search_fts_docsize: 'rebuilt',
  search_fts_idx: 'rebuilt',
  search_trigram: 'rebuilt',
  search_trigram_config: 'rebuilt',
  search_trigram_data: 'rebuilt',
  search_trigram_docsize: 'rebuilt',
  search_trigram_idx: 'rebuilt',
  search_jobs: 'rebuilt',
  search_name_deletions: 'rebuilt',
  lg_backfill_retry: 'rebuilt',
  lg_dep: 'rebuilt',
  lg_doc: 'rebuilt',
  lg_edge: 'rebuilt',
  lg_ext: 'rebuilt',
  lg_mirror_wait: 'rebuilt',
  lg_rename: 'rebuilt',
  lg_state: 'rebuilt',
  lg_tag: 'rebuilt',
  link_resolve_pending: 'rebuilt',
  link_resolve_queue: 'rebuilt',
  brain_feed: 'rebuilt',
  brain_feed_consumers: 'rebuilt',
  brain_feed_deliveries: 'rebuilt',
  brain_feed_state: 'rebuilt',
  brain_feed_subscriptions: 'rebuilt',
  sqlite_sequence: 'rebuilt',
  brains: 'own',
  brain_identity_state: 'own',
  brain_membership_operations: 'own',
  brain_access_renewals: 'own',
  brain_entitlements: 'own',
  leases: 'own',
  __drizzle_migrations: 'own',
  __local_search_migrations: 'own',
  brain_settings: 'carried',
  brain_opens: 'not-carried',
  local_byte_journal: 'not-carried',
  uploads: 'not-carried',
  upload_parts: 'not-carried',
  stored_object_deletes: 'not-carried',
  sync_bindings: 'not-carried',
  sync_batches: 'not-carried',
  sync_batch_pages: 'not-carried',
  sync_operations: 'not-carried',
  removed_docs_journal: 'not-carried',
  erased_items: 'not-carried',
  skill_copy_placements: 'not-carried',
  skill_copy_conversions: 'not-carried',
  runs: 'not-carried',
  browser_runs: 'not-carried',
  agent_runs: 'not-carried',
  local_displaced_versions: 'not-carried',
  local_branch_locks: 'not-carried',
  local_import_files: 'not-carried',
  local_import_manifests: 'not-carried',
  local_projected_folders: 'not-carried',
  local_projection_bindings: 'not-carried',
  local_projection_obligations: 'not-carried',
  asset_alias: 'not-carried',
  asset_custody: 'not-carried',
  asset_divergence: 'not-carried',
  asset_drain_mark: 'not-carried',
  asset_hold: 'not-carried',
  asset_link: 'not-carried',
  asset_owed_end: 'not-carried',
  asset_upload: 'not-carried',
  asset_upload_limits: 'not-carried',
  base_content: 'not-carried',
  conflict_record: 'not-carried',
  doc_mapping: 'not-carried',
  doc_status: 'not-carried',
  echo_marker: 'not-carried',
  incident_history: 'not-carried',
  notice: 'not-carried',
  page_demotion: 'not-carried',
  pending_op: 'not-carried',
  quarantine: 'not-carried',
  recovery_version: 'not-carried',
  replica: 'not-carried',
  staging_copy: 'not-carried',
  symlink_custody: 'not-carried',
  tombstone: 'not-carried',
};

const LIVE_DOCS = 'SELECT doc_id FROM docs WHERE deleted_at IS NULL';

export const BRAIN_COPY_LEFT_BEHIND_QUERIES: Readonly<Record<string, string>> = {
  deletedDocuments: 'SELECT COUNT(*) AS n FROM docs WHERE deleted_at IS NOT NULL',
  deletedFolders: 'SELECT COUNT(*) AS n FROM folders WHERE deleted_at IS NOT NULL',
  deletedSymlinks: 'SELECT COUNT(*) AS n FROM symlinks WHERE deleted_at IS NOT NULL',
  deletedFiles: 'SELECT COUNT(*) AS n FROM assets WHERE deleted_at IS NOT NULL',
  historyOfDeletedDocuments: `SELECT COUNT(*) AS n FROM doc_updates WHERE doc_id NOT IN (${LIVE_DOCS})`,
  threadsOnDeletedDocuments: `SELECT COUNT(*) AS n FROM comment_threads WHERE doc_id NOT IN (${LIVE_DOCS})`,
  messagesOnDeletedDocuments: `SELECT COUNT(*) AS n FROM comment_messages WHERE thread_id IN (SELECT thread_id FROM comment_threads WHERE doc_id NOT IN (${LIVE_DOCS}))`,
  catalogEventsOfRemovedItems: `SELECT COUNT(*) AS n FROM catalog_events WHERE asset_id IS NULL AND NOT (
      (symlink_id IS NULL OR symlink_id IN (SELECT symlink_id FROM symlinks WHERE deleted_at IS NULL))
      AND (doc_id IS NULL OR doc_id IN (${LIVE_DOCS}))
      AND (folder_id IS NULL OR folder_id IN (SELECT folder_id FROM folders WHERE deleted_at IS NULL)))`,
  catalogEventsOfRemovedFiles: `SELECT COUNT(*) AS n FROM catalog_events WHERE asset_id IS NOT NULL
      AND NOT (${BRAIN_COPY_FILE_EVENTS})`,
  versionsOfDeletedFiles: `SELECT COUNT(*) AS n FROM asset_versions
      WHERE asset_id NOT IN (${BRAIN_COPY_LIVE_FILES})`,
};

const BRAIN_COPY_NAMED_LOSS_QUERIES = {
  unfinishedUploads: "SELECT COUNT(*) AS n FROM uploads WHERE state IN ('uploading', 'unfinished')",
  pageRenamesUnderDeletedFolders: `SELECT COUNT(*) AS n FROM catalog_events
      WHERE op = 'rename' AND doc_id IN (${LIVE_DOCS}) AND folder_id IS NOT NULL
        AND folder_id NOT IN (SELECT folder_id FROM folders WHERE deleted_at IS NULL)`,
} as const;

export type BrainCopyNamedLosses = Readonly<
  Record<keyof typeof BRAIN_COPY_NAMED_LOSS_QUERIES, number>
>;

const NO_NAMED_LOSSES: BrainCopyNamedLosses = {
  unfinishedUploads: 0,
  pageRenamesUnderDeletedFolders: 0,
};

export interface BrainCopyTrash {
  readonly pages: number;
  readonly folders: number;
  readonly files: number;
  readonly earliestRestorableUntil: number | null;
}

function trashEntriesOf(table: 'docs' | 'folders' | 'assets', kind: string): string {
  return `SELECT '${kind}' AS kind, t.restorable_until AS until FROM ${table} t
      LEFT JOIN folders p ON p.folder_id = t.parent_folder_id
     WHERE t.restorable_until > ? AND ${ENTRY_OF_ITS_OWN}`;
}

async function restorableTrash(db: BrainQueryable, now: number): Promise<BrainCopyTrash> {
  const row = (
    await db.query<{
      pages: number | null;
      folders: number | null;
      files: number | null;
      until: number | null;
    }>(
      `WITH entries AS (
         ${trashEntriesOf('docs', 'page')}
         UNION ALL ${trashEntriesOf('folders', 'folder')}
         UNION ALL ${trashEntriesOf('assets', 'file')})
       SELECT SUM(kind = 'page') AS pages, SUM(kind = 'folder') AS folders,
              SUM(kind = 'file') AS files, MIN(until) AS until FROM entries`,
      [now, now, now],
    )
  ).rows[0];
  return {
    pages: Number(row?.pages ?? 0),
    folders: Number(row?.folders ?? 0),
    files: Number(row?.files ?? 0),
    earliestRestorableUntil:
      row?.until === null || row?.until === undefined ? null : Number(row.until),
  };
}

export interface BrainCopyTableCount {
  readonly table: string;
  readonly role: BrainCopyTableRole | 'unclassified';
  readonly rows: number | null;
}

export interface BrainCopySurveyRefusal {
  readonly code: BrainCopyRefusalCode;
  readonly message: string;
}

export interface BrainCopySurvey {
  readonly sourceBrainId: string | null;
  readonly schema: {
    readonly state: BrainCopySchemaState;
    readonly sourceCount: number;
    readonly codeCount: number;
  };
  readonly refusals: readonly BrainCopySurveyRefusal[];
  readonly tables: readonly BrainCopyTableCount[];
  readonly leftBehind: Readonly<Record<string, number>>;
  readonly namedLosses: BrainCopyNamedLosses;
  readonly trash: BrainCopyTrash;
  readonly files: BrainCopyCarriedFiles;
  readonly archivedRowsToRestore: number;
  readonly historyBytes: number;
  readonly digestedBytes: number;
  readonly digest: string | null;
}

export const BRAIN_COPY_MAX_DIGESTED_BYTES = 1024 * 1024 * 1024;

export interface BrainCopySurveyLimits {
  readonly maxDigestedBytes: number;
}

function quoted(name: string): string {
  return `"${name.replaceAll('"', '""')}"`;
}

async function count(db: BrainQueryable, sql: string): Promise<number> {
  return Number((await db.query<{ n: number }>(sql)).rows[0]?.n ?? 0);
}

const ARCHIVED_ROWS_OF_STATE = `FROM doc_archive_objects
   WHERE doc_id = s.doc_id AND epoch = s.epoch AND kind = 'rows' AND committed_at IS NOT NULL`;

async function archiveGaps(db: BrainQueryable): Promise<string[]> {
  const gaps = (
    await db.query<{ doc_id: string; next: number }>(
      `WITH reach AS (
         SELECT s.doc_id, s.truncated_through,
                COALESCE(
                  (SELECT MIN(CASE WHEN o.from_seq > o.covered + 1 THEN o.covered + 1 END)
                     FROM (SELECT from_seq,
                                  COALESCE(MAX(through_seq) OVER (
                                    ORDER BY from_seq, through_seq
                                    ROWS BETWEEN UNBOUNDED PRECEDING AND 1 PRECEDING), 0) AS covered
                             ${ARCHIVED_ROWS_OF_STATE}) o),
                  (SELECT COALESCE(MAX(through_seq), 0) + 1 ${ARCHIVED_ROWS_OF_STATE})) AS next
           FROM doc_log_state s
          WHERE s.doc_id IN (${LIVE_DOCS}) AND COALESCE(s.truncated_through, 0) > 0
       )
       SELECT doc_id, next FROM reach WHERE next <= truncated_through ORDER BY doc_id`,
    )
  ).rows;
  return gaps.map((gap) => `${gap.doc_id} from seq ${Number(gap.next)}`);
}

const NO_TRASH: BrainCopyTrash = { pages: 0, folders: 0, files: 0, earliestRestorableUntil: null };

export interface BrainCopyCarriedFiles {
  readonly files: number;
  readonly versions: number;
  readonly storedObjects: number;
  readonly storedBytes: number;
}

const NO_FILES: BrainCopyCarriedFiles = { files: 0, versions: 0, storedObjects: 0, storedBytes: 0 };

async function carriedFiles(db: BrainQueryable): Promise<BrainCopyCarriedFiles> {
  const row = (
    await db.query<{ files: number; versions: number; objects: number; bytes: number }>(
      `WITH leaves(leaf, byte_length) AS (
         SELECT ${EFFECTIVE_KEY('a')}, a.byte_length
           FROM assets a WHERE a.asset_id IN (${BRAIN_COPY_LIVE_FILES})
         UNION ALL
         SELECT ${EFFECTIVE_KEY('v')}, v.byte_length
           FROM asset_versions v WHERE v.asset_id IN (${BRAIN_COPY_LIVE_FILES})
       ), objects AS (SELECT leaf, MAX(byte_length) AS byte_length FROM leaves GROUP BY leaf)
       SELECT (SELECT COUNT(*) FROM (${BRAIN_COPY_LIVE_FILES})) AS files,
              (SELECT COUNT(*) FROM asset_versions WHERE asset_id IN (${BRAIN_COPY_LIVE_FILES})) AS versions,
              (SELECT COUNT(*) FROM objects) AS objects,
              (SELECT COALESCE(SUM(byte_length), 0) FROM objects) AS bytes`,
    )
  ).rows[0];
  return {
    files: Number(row?.files ?? 0),
    versions: Number(row?.versions ?? 0),
    storedObjects: Number(row?.objects ?? 0),
    storedBytes: Number(row?.bytes ?? 0),
  };
}

export async function surveyBrainForCopy(
  db: BrainQueryable,
  now: number = Date.now(),
  limits: BrainCopySurveyLimits = { maxDigestedBytes: BRAIN_COPY_MAX_DIGESTED_BYTES },
): Promise<BrainCopySurvey> {
  const refusals: BrainCopySurveyRefusal[] = [];
  const brains = (await db.query<{ brain_id: string }>('SELECT brain_id FROM brains')).rows;
  const sourceBrainId = brains.length === 1 ? (brains[0]?.brain_id ?? null) : null;
  if (sourceBrainId === null)
    refusals.push({
      code: 'not-initialized',
      message: `The brain's storage holds ${brains.length} brain rows, not one`,
    });
  const schema = await brainCopySchemaState(db);
  if (schema.state === 'behind')
    refusals.push({
      code: 'source-schema-older',
      message: `The brain's storage is on schema ${schema.sourceCount} and this code is on ${schema.codeCount}; the copy never migrates a source`,
    });
  if (schema.state === 'ahead')
    refusals.push({
      code: 'source-schema-newer',
      message: `The brain's storage is on schema ${schema.sourceCount}, newer than this code (${schema.codeCount})`,
    });
  const names = (
    await db.query<{ name: string }>(
      "SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE '\\_cf\\_%' ESCAPE '\\' ORDER BY name",
    )
  ).rows.map((row) => row.name);
  const tables: BrainCopyTableCount[] = [];
  for (const table of names) {
    const role = BRAIN_COPY_TABLE_ROLES[table] ?? 'unclassified';
    let rows: number | null = null;
    try {
      rows = await count(db, `SELECT COUNT(*) AS n FROM ${quoted(table)}`);
    } catch {
      refusals.push({
        code: 'table-unreadable',
        message: `The rows of ${table} could not be counted, so the copy cannot say what it holds`,
      });
    }
    tables.push({ table, role, rows });
    if (role === 'unclassified')
      refusals.push({
        code: 'unclassified-table',
        message: `The table ${table} is not known to this copy, so it cannot say whether the copy would carry it`,
      });
  }
  const present = new Set(names);
  const leftBehind: Record<string, number> = {};
  let trash = NO_TRASH;
  let files = NO_FILES;
  let namedLosses = NO_NAMED_LOSSES;
  if (schema.state === 'current') {
    for (const [name, sql] of Object.entries(BRAIN_COPY_LEFT_BEHIND_QUERIES))
      leftBehind[name] = await count(db, sql);
    const loss = (name: keyof BrainCopyNamedLosses) =>
      count(db, BRAIN_COPY_NAMED_LOSS_QUERIES[name]);
    namedLosses = {
      unfinishedUploads: await loss('unfinishedUploads'),
      pageRenamesUnderDeletedFolders: await loss('pageRenamesUnderDeletedFolders'),
    };
    trash = await restorableTrash(db, now);
    files = await carriedFiles(db);
  }
  for (const table of tables)
    if (table.role === 'not-carried' && table.rows !== null && table.rows > 0)
      leftBehind[table.table] = table.rows;
  let archivedRowsToRestore = 0;
  let historyBytes = 0;
  let digestedBytes = 0;
  let digest: string | null = null;
  if (schema.state === 'current' && present.has('doc_log_state')) {
    for (const gap of await archiveGaps(db))
      refusals.push({
        code: 'archive-gap',
        message: `The archived history of document ${gap} cannot be read back`,
      });
    archivedRowsToRestore = await count(
      db,
      `SELECT COALESCE(SUM(truncated_through), 0) AS n FROM doc_log_state WHERE doc_id IN (${LIVE_DOCS})`,
    );
    historyBytes = await count(
      db,
      `SELECT COALESCE(SUM(log_bytes), 0) AS n FROM doc_log_state WHERE doc_id IN (${LIVE_DOCS})`,
    );
    digestedBytes = await count(
      db,
      `SELECT (SELECT COALESCE(SUM(total_bytes), 0) FROM doc_updates)
            + (SELECT COALESCE(SUM(LENGTH(bytes)), 0) FROM skill_baseline_chunks) AS n`,
    );
    if (digestedBytes > limits.maxDigestedBytes)
      refusals.push({
        code: 'source-too-large',
        message: `The brain holds ${digestedBytes} bytes of history, more than the ${limits.maxDigestedBytes} bytes one read of the copy can hash within its time limit`,
      });
    else digest = await brainCopyDigest(db);
  }
  return {
    sourceBrainId,
    schema: { state: schema.state, sourceCount: schema.sourceCount, codeCount: schema.codeCount },
    refusals,
    tables,
    leftBehind,
    namedLosses,
    trash,
    files,
    archivedRowsToRestore,
    historyBytes,
    digestedBytes,
    digest,
  };
}
