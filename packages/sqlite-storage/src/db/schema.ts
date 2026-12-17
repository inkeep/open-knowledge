import type { StoredAssetScanVerdict } from '@inkeep/openknowledge-core';
import {
  COMMENT_THREAD_STATUSES,
  COMMENT_VISIBILITIES,
  type CommentTarget,
} from '@inkeep/openknowledge-core/comments-api';
import { generateResourceId } from '@inkeep/openknowledge-core/resource-ids';
import { type SQL, sql } from 'drizzle-orm';
import {
  type AnySQLiteColumn,
  blob,
  check,
  foreignKey,
  index,
  integer,
  primaryKey,
  sqliteTable,
  sqliteView,
  text,
  unique,
  uniqueIndex,
} from 'drizzle-orm/sqlite-core';
import {
  MARKDOWN_OVERLAP_BYTES,
  PAYLOAD_CHUNK_BYTES,
  ROW_METADATA_BYTES,
} from './storage-limits.ts';

export {
  assetCustody,
  baseContent,
  conflictRecord,
  docMapping,
  docStatus,
  echoMarker,
  incidentHistory,
  notice,
  pendingOp,
  quarantine,
  recoveryVersion,
  replica,
  symlinkCustody,
  tombstone,
} from '../local-projection/custody-schema.ts';

const payloadChunkBytes = sql.raw(String(PAYLOAD_CHUNK_BYTES));
const rowMetadataBytes = sql.raw(String(ROW_METADATA_BYTES));
const markdownOverlapBytes = sql.raw(String(MARKDOWN_OVERLAP_BYTES));

function binaryParentPayload(t: {
  readonly bytes0: AnySQLiteColumn;
  readonly totalBytes: AnySQLiteColumn;
  readonly chunkCount: AnySQLiteColumn;
}): SQL {
  return sql`length(${t.bytes0}) <= ${payloadChunkBytes} AND ${t.totalBytes} >= length(${t.bytes0}) AND ${t.chunkCount} >= 1`;
}

function binaryOverflowPayload(t: {
  readonly chunkIndex: AnySQLiteColumn;
  readonly bytes: AnySQLiteColumn;
}): SQL {
  return sql`${t.chunkIndex} >= 1 AND length(${t.bytes}) BETWEEN 1 AND ${payloadChunkBytes}`;
}

function timestampMs(name: string) {
  return integer(name, { mode: 'timestamp_ms' });
}

function timestampMsDefaultNow(name: string) {
  return timestampMs(name).default(sql`(CAST(unixepoch('subsec') * 1000 AS INTEGER))`);
}

function counter(name: string) {
  return integer(name, { mode: 'number' });
}

function writerAttribution() {
  return {
    principalId: text('principal_id'),
    actorClientId: text('actor_client_id'),
    actorConnectionType: text('actor_connection_type'),
    actorSessionId: text('actor_session_id'),
    actorSessionName: text('actor_session_name'),
  };
}

export const brains = sqliteTable('brains', {
  brainId: text('brain_id').primaryKey(),
  name: text('name').notNull(),
  description: text('description').notNull().default(''),
  searchInitialized: integer('search_initialized').notNull().default(0),
  namespaceRevision: integer('namespace_revision').notNull().default(0),
  namespaceSortKeyVersion: integer('namespace_sort_key_version').notNull().default(0),
  namespaceCursorSecret: blob('namespace_cursor_secret', { mode: 'buffer' }),
  committedAssetBytes: integer('committed_asset_bytes').notNull().default(0),
  createdAt: timestampMsDefaultNow('created_at').notNull(),
});

export const localProjectionBindings = sqliteTable(
  'local_projection_bindings',
  {
    bindingId: text('binding_id').primaryKey(),
    brainId: text('brain_id')
      .notNull()
      .references(() => brains.brainId),
    generation: text('generation').notNull(),
    bindingEpoch: integer('binding_epoch').notNull(),
    state: text('state', { enum: ['preparing', 'active', 'paused'] }).notNull(),
    rootPath: text('root_path').notNull(),
  },
  (t) => [
    uniqueIndex('local_projection_brain_unique').on(t.brainId),
    check('local_projection_binding_epoch_positive', sql`${t.bindingEpoch} > 0`),
    check('local_projection_binding_state', sql`${t.state} IN ('preparing', 'active', 'paused')`),
  ],
);

export const localProjectedFolders = sqliteTable(
  'local_projected_folders',
  {
    bindingId: text('binding_id')
      .notNull()
      .references(() => localProjectionBindings.bindingId),
    folderId: text('folder_id').notNull(),
    generation: text('generation').notNull(),
    bindingEpoch: integer('binding_epoch').notNull(),
    relPath: text('rel_path').notNull(),
    device: text('device').notNull(),
    inode: text('inode').notNull(),
    birth: text('birth'),
  },
  (t) => [primaryKey({ columns: [t.bindingId, t.folderId] })],
);

export const localProjectionObligations = sqliteTable(
  'local_projection_obligations',
  {
    operationId: integer('operation_id').primaryKey({ autoIncrement: true }),
    bindingId: text('binding_id')
      .notNull()
      .references(() => localProjectionBindings.bindingId),
    generation: text('generation').notNull(),
    bindingEpoch: integer('binding_epoch').notNull(),
    docId: text('doc_id').notNull(),
    epoch: text('epoch').notNull(),
    seq: integer('seq').notNull(),
    pathRevision: integer('path_revision').notNull(),
    relPath: text('rel_path').notNull(),
    deleted: integer('deleted', { mode: 'boolean' }).notNull(),
    createdAt: timestampMsDefaultNow('created_at').notNull(),
    settledAt: timestampMs('settled_at'),
    supersededBy: integer('superseded_by'),
  },
  (t) => [
    index('local_projection_unsettled')
      .on(t.bindingId, t.operationId)
      .where(sql`${t.settledAt} IS NULL AND ${t.supersededBy} IS NULL`),
    index('local_projection_document').on(t.bindingId, t.docId, t.operationId),
    check('local_projection_path_revision_positive', sql`${t.pathRevision} > 0`),
  ],
);

export const localProjectionCandidates = sqliteView('local_projection_candidates', {
  bindingId: text('binding_id').notNull(),
  generation: text('generation').notNull(),
  bindingEpoch: integer('binding_epoch').notNull(),
  docId: text('doc_id').notNull(),
  epoch: text('epoch').notNull(),
  seq: integer('seq').notNull(),
  pathRevision: integer('path_revision').notNull(),
  relPath: text('rel_path').notNull(),
  deleted: integer('deleted', { mode: 'boolean' }).notNull(),
  // oxlint-disable-next-line ok/no-doclog-bypass -- declares the view the migrations created, whose MAX(seq) runs inside SQL like the allowlisted migration bundle
}).as(sql`WITH RECURSIVE folder_paths(folder_id, path) AS (
  SELECT folder_id, name FROM folders WHERE parent_folder_id IS NULL
  UNION ALL
  SELECT f.folder_id, p.path || '/' || f.name
  FROM folders f JOIN folder_paths p ON f.parent_folder_id = p.folder_id
), document_heads AS (
  SELECT d.doc_id, d.brain_id, d.current_epoch AS epoch,
    COALESCE((SELECT MAX(u.seq) FROM doc_updates u WHERE u.doc_id = d.doc_id AND u.epoch = d.current_epoch), 0) AS seq,
    CASE WHEN d.parent_folder_id IS NULL THEN '' ELSE p.path || '/' END || d.name AS rel_path,
    d.deleted_at IS NOT NULL AS deleted
  FROM docs d LEFT JOIN folder_paths p ON d.parent_folder_id = p.folder_id
)
SELECT b.binding_id, b.generation, b.binding_epoch, h.doc_id, h.epoch, h.seq,
  CASE WHEN previous.rel_path = h.rel_path AND previous.deleted = h.deleted
    THEN previous.path_revision ELSE COALESCE(previous.path_revision, 0) + 1 END AS path_revision,
  h.rel_path, h.deleted
FROM document_heads h JOIN local_projection_bindings b ON b.brain_id = h.brain_id
LEFT JOIN local_projection_obligations previous ON previous.operation_id = (
  SELECT MAX(o.operation_id) FROM local_projection_obligations o
  WHERE o.binding_id = b.binding_id AND o.doc_id = h.doc_id
)
WHERE b.state <> 'preparing' AND (
  previous.operation_id IS NULL OR previous.generation <> b.generation OR
  previous.binding_epoch <> b.binding_epoch OR previous.epoch <> h.epoch OR
  previous.seq <> h.seq OR previous.rel_path <> h.rel_path OR previous.deleted <> h.deleted
)`);

export const localBranchLocks = sqliteTable('local_branch_locks', {
  bindingId: text('binding_id')
    .primaryKey()
    .references(() => localProjectionBindings.bindingId),
  lockJson: text('lock_json').notNull(),
});

export const localDisplacedVersions = sqliteTable(
  'local_displaced_versions',
  {
    workspaceId: text('workspace_id').notNull(),
    docId: text('doc_id').notNull(),
    contentHash: text('content_hash').notNull(),
    displacedAt: timestampMs('displaced_at').notNull(),
  },
  (t) => [
    primaryKey({ columns: [t.workspaceId, t.docId, t.contentHash] }),
    index('local_displaced_versions_expiry').on(t.displacedAt),
  ],
);

export const localImportManifests = sqliteTable('local_import_manifests', {
  bindingId: text('binding_id')
    .primaryKey()
    .references(() => localProjectionBindings.bindingId),
  rootDevice: text('root_device').notNull(),
  rootInode: text('root_inode').notNull(),
  rootVolumeUuid: text('root_volume_uuid'),
  rootBirthNs: text('root_birth_ns'),
  namespaceVersion: integer('namespace_version').notNull(),
  inventoryRound: text('inventory_round').notNull(),
  verifiedRound: text('verified_round'),
});

export const localImportFiles = sqliteTable(
  'local_import_files',
  {
    bindingId: text('binding_id')
      .notNull()
      .references(() => localImportManifests.bindingId),
    relPath: text('rel_path').notNull(),
    namespaceKey: text('namespace_key').notNull(),
    docId: text('doc_id').notNull(),
    epoch: text('epoch').notNull(),
    seq: integer('seq').notNull(),
    contentHash: text('content_hash').notNull(),
    seenRound: text('seen_round').notNull(),
  },
  (t) => [
    primaryKey({ columns: [t.bindingId, t.relPath] }),
    uniqueIndex('local_import_namespace_unique').on(t.bindingId, t.namespaceKey),
  ],
);

export const brainSettings = sqliteTable(
  'brain_settings',
  {
    brainId: text('brain_id')
      .notNull()
      .references(() => brains.brainId),
    name: text('name').notNull(),
    value: text('value').notNull(),
  },
  (t) => [primaryKey({ columns: [t.brainId, t.name] })],
);

export const brainOpens = sqliteTable(
  'brain_opens',
  {
    brainId: text('brain_id')
      .notNull()
      .references(() => brains.brainId),
    principalId: text('principal_id').notNull(),
    openedAt: integer('opened_at').notNull(),
  },
  (t) => [primaryKey({ columns: [t.brainId, t.principalId] })],
);

export const DOCS_SIBLING_UNIQUE_INDEX = 'docs_brain_parent_name_live_unique';
export const FOLDERS_SIBLING_UNIQUE_INDEX = 'folders_brain_parent_name_live_unique';
export const DOCS_SIBLING_FOLD_UNIQUE_INDEX = 'docs_brain_parent_name_fold_live_unique';
export const FOLDERS_SIBLING_FOLD_UNIQUE_INDEX = 'folders_brain_parent_name_fold_live_unique';

export const ROOT_PARENT_SENTINEL = '~root';

export const directoryRevisions = sqliteTable(
  'directory_revisions',
  {
    parentFolderKey: text('parent_folder_key').primaryKey(),
    revision: integer('revision').notNull().default(0),
    childCount: integer('child_count').notNull().default(0),
    updatedAt: timestampMsDefaultNow('updated_at').notNull(),
  },
  (t) => [
    check('directory_revision_nonnegative', sql`${t.revision} >= 0`),
    check('directory_child_count_nonnegative', sql`${t.childCount} >= 0`),
  ],
);

export const folders = sqliteTable(
  'folders',
  {
    folderId: text('folder_id').primaryKey(),
    brainId: text('brain_id')
      .notNull()
      .references(() => brains.brainId),
    parentFolderId: text('parent_folder_id'),
    name: text('name').notNull(),
    nameFold: text('name_fold'),
    sortKey: blob('sort_key', { mode: 'buffer' }),
    sortUnicodeKey: blob('sort_unicode_key', { mode: 'buffer' }),
    sortUpperRank: integer('sort_upper_rank'),
    sortLowerRank: integer('sort_lower_rank'),
    contentModifiedAt: timestampMsDefaultNow('content_modified_at').notNull(),
    deletedAt: timestampMs('deleted_at'),
    restorableUntil: timestampMs('restorable_until'),
    createdAt: timestampMsDefaultNow('created_at').notNull(),
    updatedAt: timestampMsDefaultNow('updated_at').notNull(),
  },
  (t) => [
    foreignKey({
      columns: [t.parentFolderId],
      foreignColumns: [t.folderId],
      name: 'folders_parent_folder_fk',
    }),
    uniqueIndex(FOLDERS_SIBLING_UNIQUE_INDEX)
      .on(t.brainId, sql`coalesce(${t.parentFolderId}, ${ROOT_PARENT_SENTINEL})`, t.name)
      .where(sql`${t.deletedAt} is null`),
    uniqueIndex(FOLDERS_SIBLING_FOLD_UNIQUE_INDEX)
      .on(t.brainId, sql`coalesce(${t.parentFolderId}, ${ROOT_PARENT_SENTINEL})`, t.nameFold)
      .where(sql`${t.deletedAt} is null`),
    index('folders_parent_idx').on(t.parentFolderId).where(sql`${t.parentFolderId} IS NOT NULL`),
    index('folders_deleted_at_idx')
      .on(t.deletedAt, t.folderId)
      .where(sql`${t.deletedAt} IS NOT NULL`),
    index('folders_parent_natural_live')
      .on(t.parentFolderId, t.sortKey, t.name, t.folderId)
      .where(sql`${t.deletedAt} is null`),
    index('folders_parent_upper_live')
      .on(t.parentFolderId, t.sortUpperRank, t.sortKey, t.name, t.folderId)
      .where(sql`${t.deletedAt} is null`),
    index('folders_parent_lower_live')
      .on(t.parentFolderId, t.sortLowerRank, t.sortKey, t.name, t.folderId)
      .where(sql`${t.deletedAt} is null`),
    index('folders_parent_unicode_live')
      .on(t.parentFolderId, t.sortUnicodeKey, t.folderId)
      .where(sql`${t.deletedAt} is null`),
    index('folders_parent_modified_live')
      .on(t.parentFolderId, sql`${t.contentModifiedAt} DESC`, t.sortKey, t.name, t.folderId)
      .where(sql`${t.deletedAt} is null`),
    index('folders_parent_modified_upper_live')
      .on(
        t.parentFolderId,
        sql`${t.contentModifiedAt} DESC`,
        t.sortUpperRank,
        t.sortKey,
        t.name,
        t.folderId,
      )
      .where(sql`${t.deletedAt} is null`),
    index('folders_parent_modified_lower_live')
      .on(
        t.parentFolderId,
        sql`${t.contentModifiedAt} DESC`,
        t.sortLowerRank,
        t.sortKey,
        t.name,
        t.folderId,
      )
      .where(sql`${t.deletedAt} is null`),
    index('folders_parent_modified_unicode_live')
      .on(t.parentFolderId, sql`${t.contentModifiedAt} DESC`, t.sortUnicodeKey, t.folderId)
      .where(sql`${t.deletedAt} is null`),
    index('folders_restorable_until')
      .on(t.brainId, t.restorableUntil)
      .where(sql`${t.restorableUntil} is not null`),
  ],
);

export const docs = sqliteTable(
  'docs',
  {
    docId: text('doc_id').primaryKey(),
    brainId: text('brain_id')
      .notNull()
      .references(() => brains.brainId),
    parentFolderId: text('parent_folder_id').references(() => folders.folderId),
    name: text('name').notNull(),
    nameFold: text('name_fold'),
    sortExtension: text('sort_extension').notNull().default('.md'),
    sortKey: blob('sort_key', { mode: 'buffer' }),
    sortUnicodeKey: blob('sort_unicode_key', { mode: 'buffer' }),
    sortUpperRank: integer('sort_upper_rank'),
    sortLowerRank: integer('sort_lower_rank'),
    contentModifiedAt: timestampMsDefaultNow('content_modified_at').notNull(),
    currentEpoch: text('current_epoch').notNull(),
    pathRevision: integer('path_revision').notNull().default(0),
    executable: integer('executable', { mode: 'boolean' }).notNull().default(false),
    deletedAt: timestampMs('deleted_at'),
    restorableUntil: timestampMs('restorable_until'),
    createdAt: timestampMsDefaultNow('created_at').notNull(),
    updatedAt: timestampMsDefaultNow('updated_at').notNull(),
  },
  (t) => [
    uniqueIndex(DOCS_SIBLING_UNIQUE_INDEX)
      .on(t.brainId, sql`coalesce(${t.parentFolderId}, ${ROOT_PARENT_SENTINEL})`, t.name)
      .where(sql`${t.deletedAt} is null`),
    uniqueIndex(DOCS_SIBLING_FOLD_UNIQUE_INDEX)
      .on(t.brainId, sql`coalesce(${t.parentFolderId}, ${ROOT_PARENT_SENTINEL})`, t.nameFold)
      .where(sql`${t.deletedAt} is null`),
    index('docs_parent_idx').on(t.parentFolderId).where(sql`${t.parentFolderId} IS NOT NULL`),
    index('docs_parent_natural_live')
      .on(t.parentFolderId, t.sortKey, t.name, t.docId)
      .where(sql`${t.deletedAt} is null`),
    index('docs_parent_upper_live')
      .on(t.parentFolderId, t.sortUpperRank, t.sortKey, t.name, t.docId)
      .where(sql`${t.deletedAt} is null`),
    index('docs_parent_lower_live')
      .on(t.parentFolderId, t.sortLowerRank, t.sortKey, t.name, t.docId)
      .where(sql`${t.deletedAt} is null`),
    index('docs_parent_unicode_live')
      .on(t.parentFolderId, t.sortUnicodeKey, t.docId)
      .where(sql`${t.deletedAt} is null`),
    index('docs_parent_type_live')
      .on(t.parentFolderId, t.sortExtension, t.sortKey, t.name, t.docId)
      .where(sql`${t.deletedAt} is null`),
    index('docs_parent_type_upper_live')
      .on(t.parentFolderId, t.sortExtension, t.sortUpperRank, t.sortKey, t.name, t.docId)
      .where(sql`${t.deletedAt} is null`),
    index('docs_parent_type_lower_live')
      .on(t.parentFolderId, t.sortExtension, t.sortLowerRank, t.sortKey, t.name, t.docId)
      .where(sql`${t.deletedAt} is null`),
    index('docs_parent_type_unicode_live')
      .on(t.parentFolderId, t.sortExtension, t.sortUnicodeKey, t.docId)
      .where(sql`${t.deletedAt} is null`),
    index('docs_parent_modified_live')
      .on(t.parentFolderId, sql`${t.contentModifiedAt} DESC`, t.sortKey, t.name, t.docId)
      .where(sql`${t.deletedAt} is null`),
    index('docs_parent_modified_upper_live')
      .on(
        t.parentFolderId,
        sql`${t.contentModifiedAt} DESC`,
        t.sortUpperRank,
        t.sortKey,
        t.name,
        t.docId,
      )
      .where(sql`${t.deletedAt} is null`),
    index('docs_parent_modified_lower_live')
      .on(
        t.parentFolderId,
        sql`${t.contentModifiedAt} DESC`,
        t.sortLowerRank,
        t.sortKey,
        t.name,
        t.docId,
      )
      .where(sql`${t.deletedAt} is null`),
    index('docs_parent_modified_unicode_live')
      .on(t.parentFolderId, sql`${t.contentModifiedAt} DESC`, t.sortUnicodeKey, t.docId)
      .where(sql`${t.deletedAt} is null`),
    index('docs_deleted_at_idx').on(t.deletedAt).where(sql`${t.deletedAt} is not null`),
    index('docs_restorable_until')
      .on(t.brainId, t.restorableUntil)
      .where(sql`${t.restorableUntil} is not null`),
  ],
);

export const ASSETS_SIBLING_UNIQUE_INDEX = 'assets_brain_parent_name_fold_live_unique';

export type AssetDigestKind = 'sha256' | 'sha256-parts';

export const NEW_ASSET_SCAN_VERDICT: StoredAssetScanVerdict = 'not-scanned';

export const NEW_ASSET_FILE_FIELDS = {
  executable: false,
  scanVerdict: NEW_ASSET_SCAN_VERDICT,
} as const;

export const assets = sqliteTable(
  'assets',
  {
    assetId: text('asset_id').primaryKey(),
    brainId: text('brain_id')
      .notNull()
      .references(() => brains.brainId),
    parentFolderId: text('parent_folder_id').references(() => folders.folderId),
    name: text('name').notNull(),
    nameFold: text('name_fold').notNull(),
    ext: text('ext').notNull(),
    sortExtension: text('sort_extension').notNull().default(''),
    sortKey: blob('sort_key', { mode: 'buffer' }),
    sortUnicodeKey: blob('sort_unicode_key', { mode: 'buffer' }),
    sortUpperRank: integer('sort_upper_rank'),
    sortLowerRank: integer('sort_lower_rank'),
    contentModifiedAt: timestampMsDefaultNow('content_modified_at').notNull(),
    sha256: text('sha256').notNull(),
    digestKind: text('digest_kind').$type<AssetDigestKind>().notNull().default('sha256'),
    partSize: integer('part_size'),
    storedKey: text('stored_key').notNull().default(''),
    byteLength: integer('byte_length').notNull(),
    contentType: text('content_type').notNull(),
    executable: integer('executable', { mode: 'boolean' }).notNull().default(false),
    scanVerdict: text('scan_verdict')
      .$type<StoredAssetScanVerdict>()
      .notNull()
      .default(NEW_ASSET_SCAN_VERDICT),
    demotedFromDocId: text('demoted_from_doc_id'),
    uploadedBy: text('uploaded_by').notNull(),
    uploadedVia: text('uploaded_via'),
    contentRevision: integer('content_revision').notNull().default(0),
    pathRevision: integer('path_revision').notNull().default(0),
    deletedAt: timestampMs('deleted_at'),
    restorableUntil: timestampMs('restorable_until'),
    createdAt: timestampMsDefaultNow('created_at').notNull(),
    updatedAt: timestampMsDefaultNow('updated_at').notNull(),
  },
  (t) => [
    uniqueIndex(ASSETS_SIBLING_UNIQUE_INDEX)
      .on(t.brainId, sql`coalesce(${t.parentFolderId}, ${ROOT_PARENT_SENTINEL})`, t.nameFold)
      .where(sql`${t.deletedAt} is null`),
    index('assets_brain_parent_sha_live')
      .on(t.brainId, sql`coalesce(${t.parentFolderId}, ${ROOT_PARENT_SENTINEL})`, t.sha256)
      .where(sql`${t.deletedAt} is null`),
    index('assets_brain_sha').on(t.brainId, t.sha256),
    index('assets_stored_key_brain').on(t.storedKey, t.brainId),
    index('assets_parent_idx').on(t.parentFolderId).where(sql`${t.parentFolderId} IS NOT NULL`),
    index('assets_parent_natural_live')
      .on(t.parentFolderId, t.sortKey, t.name, t.assetId)
      .where(sql`${t.deletedAt} is null`),
    index('assets_parent_upper_live')
      .on(t.parentFolderId, t.sortUpperRank, t.sortKey, t.name, t.assetId)
      .where(sql`${t.deletedAt} is null`),
    index('assets_parent_lower_live')
      .on(t.parentFolderId, t.sortLowerRank, t.sortKey, t.name, t.assetId)
      .where(sql`${t.deletedAt} is null`),
    index('assets_parent_unicode_live')
      .on(t.parentFolderId, t.sortUnicodeKey, t.assetId)
      .where(sql`${t.deletedAt} is null`),
    index('assets_parent_type_live')
      .on(t.parentFolderId, t.sortExtension, t.sortKey, t.name, t.assetId)
      .where(sql`${t.deletedAt} is null`),
    index('assets_parent_type_upper_live')
      .on(t.parentFolderId, t.sortExtension, t.sortUpperRank, t.sortKey, t.name, t.assetId)
      .where(sql`${t.deletedAt} is null`),
    index('assets_parent_type_lower_live')
      .on(t.parentFolderId, t.sortExtension, t.sortLowerRank, t.sortKey, t.name, t.assetId)
      .where(sql`${t.deletedAt} is null`),
    index('assets_parent_type_unicode_live')
      .on(t.parentFolderId, t.sortExtension, t.sortUnicodeKey, t.assetId)
      .where(sql`${t.deletedAt} is null`),
    index('assets_parent_modified_live')
      .on(t.parentFolderId, sql`${t.contentModifiedAt} DESC`, t.sortKey, t.name, t.assetId)
      .where(sql`${t.deletedAt} is null`),
    index('assets_parent_modified_upper_live')
      .on(
        t.parentFolderId,
        sql`${t.contentModifiedAt} DESC`,
        t.sortUpperRank,
        t.sortKey,
        t.name,
        t.assetId,
      )
      .where(sql`${t.deletedAt} is null`),
    index('assets_parent_modified_lower_live')
      .on(
        t.parentFolderId,
        sql`${t.contentModifiedAt} DESC`,
        t.sortLowerRank,
        t.sortKey,
        t.name,
        t.assetId,
      )
      .where(sql`${t.deletedAt} is null`),
    index('assets_parent_modified_unicode_live')
      .on(t.parentFolderId, sql`${t.contentModifiedAt} DESC`, t.sortUnicodeKey, t.assetId)
      .where(sql`${t.deletedAt} is null`),
    index('assets_restorable_until')
      .on(t.brainId, t.restorableUntil)
      .where(sql`${t.restorableUntil} is not null`),
    check('assets_byte_length', sql`${t.byteLength} >= 0`),
    check('assets_sha256', sql`length(${t.sha256}) = 64 AND ${t.sha256} NOT GLOB '*[^0-9a-f]*'`),
    check('assets_name_present', sql`length(${t.name}) > 0 AND length(${t.nameFold}) > 0`),
  ],
);

export const ASSET_VERSION_SOURCES = [
  'upload',
  'agent',
  'synced-folder',
  'editor-save',
  'restored',
  'existing',
] as const;

export type AssetVersionSource = (typeof ASSET_VERSION_SOURCES)[number];

export const UPLOAD_RECORD_END_CAUSES = [
  'uploader-discard',
  'member-delete',
  'folder-delete',
  'agent-hold-expired',
  'digest-mismatch',
  'page-import',
  'door-refused',
  'replace-target-gone',
  'folder-sync-release',
  'skill-scope-lost',
] as const;

export type UploadRecordEndCause = (typeof UPLOAD_RECORD_END_CAUSES)[number];

export const NEW_ASSET_VERSION_ID_SQL = 'lower(hex(randomblob(16)))';

const ASSET_VERSION_SOURCE_LIST = sql.raw(
  ASSET_VERSION_SOURCES.map((source) => `'${source}'`).join(', '),
);

export const assetVersions = sqliteTable(
  'asset_versions',
  {
    assetId: text('asset_id')
      .notNull()
      .references(() => assets.assetId),
    seq: counter('seq').notNull(),
    versionId: text('version_id').notNull(),
    sha256: text('sha256').notNull(),
    digestKind: text('digest_kind').$type<AssetDigestKind>().notNull(),
    partSize: integer('part_size'),
    storedKey: text('stored_key').notNull(),
    ext: text('ext').notNull(),
    contentType: text('content_type').notNull(),
    byteLength: integer('byte_length').notNull(),
    name: text('name').notNull(),
    executable: integer('executable', { mode: 'boolean' }).notNull(),
    scanVerdict: text('scan_verdict').$type<StoredAssetScanVerdict>().notNull(),
    source: text('source').$type<AssetVersionSource>().notNull(),
    session: text('session').notNull(),
    createdAt: timestampMs('created_at').notNull(),
    restoredFromSeq: counter('restored_from_seq'),
    ...writerAttribution(),
  },
  (t) => [
    primaryKey({ columns: [t.assetId, t.seq] }),
    uniqueIndex('asset_versions_version_id_unique').on(t.versionId),
    index('asset_versions_digest').on(t.assetId, t.sha256, t.seq),
    index('asset_versions_stored_key').on(t.storedKey, t.assetId),
    check('asset_versions_seq', sql`${t.seq} >= 1`),
    check('asset_versions_version_id', sql`length(${t.versionId}) > 0`),
    check(
      'asset_versions_sha256',
      sql`length(${t.sha256}) = 64 AND ${t.sha256} NOT GLOB '*[^0-9a-f]*'`,
    ),
    check('asset_versions_digest_kind', sql`${t.digestKind} IN ('sha256', 'sha256-parts')`),
    check('asset_versions_byte_length', sql`${t.byteLength} >= 0`),
    check('asset_versions_stored_key_present', sql`length(${t.storedKey}) > 0`),
    check('asset_versions_name_present', sql`length(${t.name}) > 0`),
    check('asset_versions_source', sql`${t.source} IN (${ASSET_VERSION_SOURCE_LIST})`),
    check(
      'asset_versions_restored_from',
      sql`(${t.source} = 'restored') = (${t.restoredFromSeq} IS NOT NULL) AND (${t.restoredFromSeq} IS NULL OR (${t.restoredFromSeq} >= 1 AND ${t.restoredFromSeq} < ${t.seq}))`,
    ),
  ],
);

export const storedObjects = sqliteTable(
  'stored_objects',
  {
    brainId: text('brain_id')
      .notNull()
      .references(() => brains.brainId),
    storedKey: text('stored_key').notNull(),
    byteLength: integer('byte_length').notNull(),
  },
  (t) => [
    primaryKey({ columns: [t.brainId, t.storedKey] }),
    check('stored_objects_byte_length', sql`${t.byteLength} >= 0`),
    check('stored_objects_key_present', sql`length(${t.storedKey}) > 0`),
  ],
);

export const storedObjectDeletes = sqliteTable(
  'stored_object_deletes',
  {
    brainId: text('brain_id')
      .notNull()
      .references(() => brains.brainId),
    storedKey: text('stored_key').notNull(),
    byteLength: integer('byte_length').notNull(),
    createdAt: counter('created_at').notNull(),
    retryAt: counter('retry_at').notNull(),
    attempts: integer('attempts').notNull().default(0),
    lastError: text('last_error'),
  },
  (t) => [
    primaryKey({ columns: [t.brainId, t.storedKey] }),
    index('stored_object_deletes_retry').on(t.retryAt),
    check('stored_object_deletes_byte_length', sql`${t.byteLength} >= 0`),
    check('stored_object_deletes_attempts', sql`${t.attempts} >= 0`),
  ],
);

export const UPLOADS_HELD_NAME_UNIQUE_INDEX = 'uploads_brain_parent_name_fold_held_unique';

export const UPLOADS_IDEMPOTENCY_UNIQUE_INDEX = 'uploads_brain_principal_key_unique';

const HELD_UPLOAD = sql.raw(
  "state IN ('uploading', 'unfinished') AND replace_expected_etag IS NULL AND sync_operation_id IS NULL",
);

export const uploads = sqliteTable(
  'uploads',
  {
    uploadId: text('upload_id').primaryKey(),
    brainId: text('brain_id')
      .notNull()
      .references(() => brains.brainId),
    assetId: text('asset_id').notNull(),
    replaceExpectedEtag: text('replace_expected_etag'),
    state: text('state').$type<'uploading' | 'unfinished' | 'complete' | 'discarded'>().notNull(),
    reason: text('reason').$type<'failed' | 'expired' | 'abandoned' | 'discarded'>(),
    endCause: text('end_cause').$type<UploadRecordEndCause>(),
    mode: text('mode').$type<'single' | 'parts'>().notNull(),
    declaredSize: integer('declared_size').notNull(),
    declaredContentType: text('declared_content_type').notNull(),
    declaredExt: text('declared_ext').notNull(),
    executable: integer('executable', { mode: 'boolean' }),
    demotedFromDocId: text('demoted_from_doc_id'),
    admittedExt: text('admitted_ext'),
    admittedContentType: text('admitted_content_type'),
    parentFolderId: text('parent_folder_id').references(() => folders.folderId),
    name: text('name').notNull(),
    nameFold: text('name_fold').notNull(),
    sha256Claim: text('sha256_claim'),
    storedKey: text('stored_key'),
    r2UploadId: text('r2_upload_id'),
    partSize: integer('part_size').notNull(),
    partCount: integer('part_count').notNull(),
    uploadedBy: text('uploaded_by').notNull(),
    uploadedVia: text('uploaded_via'),
    idempotencyKey: text('idempotency_key'),
    requestHash: text('request_hash'),
    result: text('result'),
    sortExtension: text('sort_extension').notNull().default(''),
    sortKey: blob('sort_key', { mode: 'buffer' }),
    sortUnicodeKey: blob('sort_unicode_key', { mode: 'buffer' }),
    sortUpperRank: integer('sort_upper_rank'),
    sortLowerRank: integer('sort_lower_rank'),
    createdAt: integer('created_at').notNull(),
    lastProgressAt: integer('last_progress_at').notNull(),
    expiresAt: integer('expires_at').notNull(),
    hardExpiresAt: integer('hard_expires_at').notNull(),
    endedAt: integer('ended_at'),
    abortAfter: integer('abort_after'),
    usageBeforeCommittedBytes: integer('usage_before_committed_bytes'),
    usageBeforeReservedBytes: integer('usage_before_reserved_bytes'),
    channel: text('channel'),
    requestId: text('request_id'),
    agentHold: integer('agent_hold', { mode: 'boolean' }),
    partSha256Claims: text('part_sha256_claims'),
    partTokenHash: text('part_token_hash'),
    partTokenExpiresAt: integer('part_token_expires_at'),
    partTokenSubject: text('part_token_subject'),
    partTokenGrantId: text('part_token_grant_id'),
    partTokenOwnerId: text('part_token_owner_id'),
    supersededPartTokenHash: text('superseded_part_token_hash'),
    syncBindingId: text('sync_binding_id'),
    syncBatchId: text('sync_batch_id'),
    syncOperationId: text('sync_operation_id'),
  },
  (t) => [
    uniqueIndex('uploads_part_token_hash_unique')
      .on(t.partTokenHash)
      .where(sql`${t.partTokenHash} IS NOT NULL`),
    uniqueIndex('uploads_superseded_part_token_hash_unique')
      .on(t.supersededPartTokenHash)
      .where(sql`${t.supersededPartTokenHash} IS NOT NULL`),
    index('uploads_request_by_principal')
      .on(t.brainId, t.uploadedBy, t.requestId, t.createdAt, t.uploadId)
      .where(sql`${t.requestId} IS NOT NULL`),
    uniqueIndex(UPLOADS_HELD_NAME_UNIQUE_INDEX)
      .on(t.brainId, sql`coalesce(${t.parentFolderId}, ${ROOT_PARENT_SENTINEL})`, t.nameFold)
      .where(HELD_UPLOAD),
    uniqueIndex(UPLOADS_IDEMPOTENCY_UNIQUE_INDEX)
      .on(t.brainId, t.uploadedBy, t.idempotencyKey)
      .where(sql`${t.idempotencyKey} IS NOT NULL`),
    index('uploads_parent_idx').on(t.parentFolderId).where(sql`${t.parentFolderId} IS NOT NULL`),
    index('uploads_parent_held')
      .on(t.parentFolderId, t.sortKey, t.name, t.assetId)
      .where(HELD_UPLOAD),
    index('uploads_open_by_principal')
      .on(t.brainId, t.uploadedBy)
      .where(sql`${t.state} IN ('uploading', 'unfinished')`),
    index('uploads_open_stored_key')
      .on(t.brainId, t.state, t.storedKey)
      .where(sql`${t.state} IN ('uploading', 'unfinished')`),
    index('uploads_started_by_principal').on(t.brainId, t.uploadedBy, t.createdAt, t.uploadId),
    index('uploads_expiry_due').on(t.expiresAt).where(sql`${t.state} = 'uploading'`),
    index('uploads_abort_due').on(t.abortAfter).where(sql`${t.abortAfter} IS NOT NULL`),
    check('uploads_state', sql`${t.state} IN ('uploading', 'unfinished', 'complete', 'discarded')`),
    check(
      'uploads_reason',
      sql`${t.reason} IS NULL OR ${t.reason} IN ('failed', 'expired', 'abandoned', 'discarded')`,
    ),
    check('uploads_mode', sql`${t.mode} IN ('single', 'parts')`),
    check(
      'uploads_sizes',
      sql`${t.declaredSize} >= 0 AND ${t.partSize} >= 0 AND ${t.partCount} >= 1 AND (${t.partSize} > 0 OR ${t.declaredSize} = 0)`,
    ),
    check('uploads_name_present', sql`length(${t.name}) > 0 AND length(${t.nameFold}) > 0`),
  ],
);

export const uploadParts = sqliteTable(
  'upload_parts',
  {
    uploadId: text('upload_id')
      .notNull()
      .references(() => uploads.uploadId),
    partNumber: integer('part_number').notNull(),
    size: integer('size'),
    sha256: text('sha256'),
    r2Etag: text('r2_etag'),
    receivedAt: integer('received_at'),
    leaseToken: text('lease_token'),
    leaseExpiresAt: integer('lease_expires_at'),
  },
  (t) => [
    primaryKey({ columns: [t.uploadId, t.partNumber] }),
    check('upload_parts_number', sql`${t.partNumber} >= 1`),
    check(
      'upload_parts_received_or_leased',
      sql`(${t.sha256} IS NULL OR ${t.leaseToken} IS NULL) AND (${t.sha256} IS NULL) = (${t.receivedAt} IS NULL) AND (${t.sha256} IS NULL) = (${t.size} IS NULL)`,
    ),
    check(
      'upload_parts_sha256',
      sql`${t.sha256} IS NULL OR (length(${t.sha256}) = 64 AND ${t.sha256} NOT GLOB '*[^0-9a-f]*')`,
    ),
  ],
);

export const SYMLINK_TARGET_KINDS = ['page', 'file', 'folder', 'unknown'] as const;

export type SymlinkTargetKind = (typeof SYMLINK_TARGET_KINDS)[number];

export const SYMLINKS_SIBLING_UNIQUE_INDEX = 'symlinks_brain_parent_name_fold_live_unique';

const SYMLINK_TARGET_KIND_LIST = sql.raw(
  SYMLINK_TARGET_KINDS.map((kind) => `'${kind}'`).join(', '),
);

export const symlinks = sqliteTable(
  'symlinks',
  {
    symlinkId: text('symlink_id').primaryKey(),
    brainId: text('brain_id')
      .notNull()
      .references(() => brains.brainId),
    parentFolderId: text('parent_folder_id').references(() => folders.folderId),
    name: text('name').notNull(),
    nameFold: text('name_fold').notNull(),
    target: text('target').notNull(),
    targetKind: text('target_kind').$type<SymlinkTargetKind>().notNull(),
    deletedAt: timestampMs('deleted_at'),
    createdAt: timestampMsDefaultNow('created_at').notNull(),
    updatedAt: timestampMsDefaultNow('updated_at').notNull(),
  },
  (t) => [
    uniqueIndex(SYMLINKS_SIBLING_UNIQUE_INDEX)
      .on(t.brainId, sql`coalesce(${t.parentFolderId}, ${ROOT_PARENT_SENTINEL})`, t.nameFold)
      .where(sql`${t.deletedAt} is null`),
    index('symlinks_parent_idx').on(t.parentFolderId).where(sql`${t.parentFolderId} IS NOT NULL`),
    index('symlinks_parent_live')
      .on(t.parentFolderId, t.name, t.symlinkId)
      .where(sql`${t.deletedAt} is null`),
    check('symlinks_name_present', sql`length(${t.name}) > 0 AND length(${t.nameFold}) > 0`),
    check('symlinks_target_present', sql`length(${t.target}) > 0`),
    check('symlinks_target_kind', sql`${t.targetKind} IN (${SYMLINK_TARGET_KIND_LIST})`),
  ],
);

export type CatalogEventOp = 'create' | 'rename' | 'delete' | 'replace' | 'restore';

export const catalogEvents = sqliteTable(
  'catalog_events',
  {
    eventId: text('event_id')
      .primaryKey()
      .$defaultFn(() => generateResourceId('catalogEvent')),
    brainId: text('brain_id')
      .notNull()
      .references(() => brains.brainId),
    docId: text('doc_id').references(() => docs.docId),
    folderId: text('folder_id').references(() => folders.folderId),
    assetId: text('asset_id').references(() => assets.assetId),
    symlinkId: text('symlink_id').references(() => symlinks.symlinkId),
    op: text('op').$type<CatalogEventOp>().notNull(),
    fromName: text('from_name'),
    toName: text('to_name'),
    session: text('session').notNull(),
    actorTimestamp: counter('actor_timestamp').notNull(),
    docLogSeq: counter('doc_log_seq'),
    summary: text('summary'),
    createdAt: timestampMsDefaultNow('created_at').notNull(),
    ...writerAttribution(),
  },
  (t) => [
    index('catalog_events_doc_idx').on(t.docId, t.actorTimestamp),
    index('catalog_events_vacating_idx')
      .on(t.brainId, t.actorTimestamp)
      .where(sql`${t.docId} IS NOT NULL AND ${t.op} IN ('rename', 'delete')`),
    index('catalog_events_vacated_name_idx')
      .on(t.brainId, t.fromName, t.actorTimestamp)
      .where(sql`${t.docId} IS NOT NULL AND ${t.op} IN ('rename', 'delete')`),
    index('catalog_events_asset_idx').on(t.assetId).where(sql`${t.assetId} IS NOT NULL`),
    index('catalog_events_folder_idx')
      .on(t.folderId, t.docId, t.assetId, t.symlinkId)
      .where(sql`${t.folderId} IS NOT NULL`),
    index('catalog_events_symlink_idx').on(t.symlinkId).where(sql`${t.symlinkId} IS NOT NULL`),
  ],
);

export const docUpdates = sqliteTable(
  'doc_updates',
  {
    docId: text('doc_id')
      .notNull()
      .references(() => docs.docId),
    epoch: text('epoch').notNull(),
    seq: counter('seq').notNull(),
    bytes0: blob('bytes0', { mode: 'buffer' }).notNull(),
    totalBytes: integer('total_bytes').notNull(),
    chunkCount: integer('chunk_count').notNull(),
    session: text('session').notNull(),
    brainId: text('brain_id')
      .notNull()
      .references(() => brains.brainId),
    actorTimestamp: counter('actor_timestamp').notNull(),
    summary: text('summary'),
    ...writerAttribution(),
  },
  (t) => [
    primaryKey({ columns: [t.docId, t.epoch, t.seq] }),
    check(
      'doc_updates_metadata',
      sql`length(CAST(${t.docId} AS BLOB)) + length(CAST(${t.epoch} AS BLOB)) + length(CAST(${t.session} AS BLOB)) + length(CAST(${t.brainId} AS BLOB)) + coalesce(length(CAST(${t.summary} AS BLOB)),0) <= ${rowMetadataBytes}`,
    ),
    check('doc_updates_payload', binaryParentPayload(t)),
  ],
);

export const docLogState = sqliteTable(
  'doc_log_state',
  {
    docId: text('doc_id')
      .notNull()
      .references(() => docs.docId),
    epoch: text('epoch').notNull(),
    headSeq: counter('head_seq').notNull(),
    archivedThrough: counter('archived_through').notNull().default(0),
    truncatedThrough: counter('truncated_through').notNull().default(0),
    truncatedSession: text('truncated_session'),
    truncatedActorTimestamp: counter('truncated_actor_timestamp'),
    truncatedPrincipalId: text('truncated_principal_id'),
    truncatedActorClientId: text('truncated_actor_client_id'),
    truncatedActorConnectionType: text('truncated_actor_connection_type'),
    truncatedActorSessionId: text('truncated_actor_session_id'),
    truncatedActorSessionName: text('truncated_actor_session_name'),
    blockCause: text('block_cause'),
    pruneParked: text('prune_parked'),
    pendingBytes: counter('pending_bytes').notNull().default(0),
    pendingSince: counter('pending_since'),
    lastEditAt: counter('last_edit_at'),
    liveBytes: counter('live_bytes').notNull().default(0),
    sealErrors: counter('seal_errors').notNull().default(0),
    pruneErrors: counter('prune_errors').notNull().default(0),
    sealFailures: counter('seal_failures').notNull().default(0),
    sealRetryAt: counter('seal_retry_at'),
    sealFailedAt: counter('seal_failed_at'),
    pruneFailures: counter('prune_failures').notNull().default(0),
    pruneRetryAt: counter('prune_retry_at'),
    pruneFailedAt: counter('prune_failed_at'),
    sealDueAt: counter('seal_due_at'),
    logBytes: counter('log_bytes').notNull().default(0),
    verifiedThrough: counter('verified_through').notNull().default(0),
    blockRetryAt: counter('block_retry_at'),
    blockRepeats: integer('block_repeats').notNull().default(0),
    parkRetryAt: counter('park_retry_at'),
    parkRepeats: integer('park_repeats').notNull().default(0),
  },
  (t) => [
    primaryKey({ columns: [t.docId, t.epoch] }),
    check(
      'doc_log_state_positions',
      sql`${t.truncatedThrough} >= 0 AND ${t.truncatedThrough} <= ${t.archivedThrough} AND ${t.archivedThrough} <= ${t.headSeq}`,
    ),
    index('doc_log_state_pending_since_idx')
      .on(t.pendingSince)
      .where(sql`${t.pendingSince} is not null and ${t.blockCause} is null`),
    index('doc_log_state_seal_due_at_idx').on(t.sealDueAt).where(sql`${t.sealDueAt} is not null`),
    index('doc_log_state_seal_failed_at_idx')
      .on(t.sealFailedAt)
      .where(sql`${t.sealFailedAt} is not null`),
    index('doc_log_state_block_retry_at_idx')
      .on(t.blockRetryAt)
      .where(sql`${t.blockRetryAt} is not null`),
    index('doc_log_state_park_retry_at_idx')
      .on(t.parkRetryAt)
      .where(sql`${t.parkRetryAt} is not null`),
  ],
);

export const sealThresholds = sqliteTable(
  'seal_thresholds',
  {
    id: integer('id').primaryKey(),
    pendingBytes: counter('pending_bytes').notNull(),
    idleMs: counter('idle_ms').notNull(),
    idleMinBytes: counter('idle_min_bytes').notNull(),
    maxWaitMs: counter('max_wait_ms').notNull(),
  },
  (t) => [check('seal_thresholds_singleton', sql`${t.id} = 1`)],
);

export const recentWrites = sqliteTable(
  'recent_writes',
  {
    docId: text('doc_id')
      .notNull()
      .references(() => docs.docId),
    session: text('session').notNull(),
    principal: text('principal').notNull(),
    commandHash: text('command_hash'),
    actorTimestamp: counter('actor_timestamp').notNull(),
  },
  (t) => [
    index('recent_writes_session_actor_timestamp_idx').on(t.session, t.actorTimestamp),
    index('recent_writes_actor_timestamp_idx').on(t.actorTimestamp),
  ],
);

export const archiveTimelines = sqliteTable('archive_timelines', {
  brainId: text('brain_id')
    .primaryKey()
    .references(() => brains.brainId),
  timeline: text('timeline').notNull(),
  createdAt: counter('created_at').notNull(),
});

export const archivePacing = sqliteTable(
  'archive_pacing',
  {
    brainId: text('brain_id')
      .notNull()
      .references(() => brains.brainId),
    pass: text('pass').notNull(),
    failures: integer('failures').notNull(),
    startedAt: counter('started_at').notNull(),
    failedAt: counter('failed_at').notNull(),
    pacedUntil: counter('paced_until'),
  },
  (t) => [
    primaryKey({ columns: [t.brainId, t.pass] }),
    check('archive_pacing_pass', sql`${t.pass} IN ('seal', 'prune')`),
  ],
);

export const archivePruneState = sqliteTable('archive_prune_state', {
  brainId: text('brain_id')
    .primaryKey()
    .references(() => brains.brainId),
  dueAt: counter('due_at'),
  reportedAt: counter('reported_at'),
});

export type DocCleanupParked =
  | 'object-missing'
  | 'object-mismatch'
  | 'repeated-errors'
  | 'too-large'
  | `blocked:${string}`;

export const docCleanup = sqliteTable(
  'doc_cleanup',
  {
    docId: text('doc_id')
      .primaryKey()
      .references(() => docs.docId),
    failures: integer('failures').notNull().default(0),
    retryAt: counter('retry_at'),
    errors: integer('errors').notNull().default(0),
    parked: text('parked').$type<DocCleanupParked>(),
    purgedBytes: counter('purged_bytes').notNull().default(0),
  },
  (t) => [
    check(
      'doc_cleanup_parked',
      sql`${t.parked} IS NULL OR ${t.parked} IN ('object-missing', 'object-mismatch', 'repeated-errors', 'too-large') OR ${t.parked} LIKE 'blocked:%'`,
    ),
  ],
);

export const docCleanupSchedule = sqliteTable('doc_cleanup_schedule', {
  brainId: text('brain_id')
    .primaryKey()
    .references(() => brains.brainId),
  dueAt: counter('due_at'),
  computedAt: counter('computed_at').notNull(),
});

export const docSealAttempts = sqliteTable(
  'doc_seal_attempts',
  {
    docId: text('doc_id')
      .notNull()
      .references(() => docs.docId),
    epoch: text('epoch').notNull(),
    archiveTimeline: text('archive_timeline').notNull(),
    fromSeq: counter('from_seq').notNull(),
    throughSeq: counter('through_seq').notNull(),
    starts: integer('starts').notNull().default(0),
    unfinishedStarts: integer('unfinished_starts').notNull().default(0),
    plannedAt: counter('planned_at').notNull(),
    startedAt: counter('started_at'),
  },
  (t) => [
    primaryKey({ columns: [t.docId, t.epoch] }),
    check('doc_seal_attempts_range', sql`${t.fromSeq} >= 1 AND ${t.throughSeq} >= ${t.fromSeq}`),
  ],
);

export const docPruneAttempts = sqliteTable(
  'doc_prune_attempts',
  {
    docId: text('doc_id')
      .notNull()
      .references(() => docs.docId),
    epoch: text('epoch').notNull(),
    throughSeq: counter('through_seq').notNull(),
    starts: integer('starts').notNull().default(0),
    unfinishedStarts: integer('unfinished_starts').notNull().default(0),
    startedAt: counter('started_at').notNull(),
  },
  (t) => [
    primaryKey({ columns: [t.docId, t.epoch] }),
    check('doc_prune_attempts_range', sql`${t.throughSeq} >= 1`),
  ],
);

export const ARCHIVE_OBJECT_KINDS = ['rows', 'fragment'] as const;
export type ArchiveObjectKind = (typeof ARCHIVE_OBJECT_KINDS)[number];
export const ARCHIVE_PAYLOAD_TYPES = ['keyframe', 'row'] as const;
export type ArchivePayloadType = (typeof ARCHIVE_PAYLOAD_TYPES)[number];

export const docArchiveObjects = sqliteTable(
  'doc_archive_objects',
  {
    docId: text('doc_id')
      .notNull()
      .references(() => docs.docId),
    epoch: text('epoch').notNull(),
    objectKey: text('object_key').notNull(),
    archiveTimeline: text('archive_timeline').notNull(),
    attemptPlannedAt: counter('attempt_planned_at').notNull(),
    kind: text('kind').$type<ArchiveObjectKind>().notNull(),
    fromSeq: counter('from_seq').notNull(),
    throughSeq: counter('through_seq').notNull(),
    payloadType: text('payload_type').$type<ArchivePayloadType>(),
    fragmentIndex: integer('fragment_index'),
    fragmentOffset: counter('fragment_offset'),
    payloadTotal: counter('payload_total'),
    storedBytes: integer('stored_bytes').notNull(),
    uncompressedBytes: integer('uncompressed_bytes').notNull(),
    sha256: text('sha256').notNull(),
    contentSha256: text('content_sha256').notNull(),
    committedAt: counter('committed_at'),
    verifiedAt: counter('verified_at'),
  },
  (t) => [
    primaryKey({ columns: [t.docId, t.epoch, t.objectKey] }),
    index('doc_archive_objects_range_idx').on(t.docId, t.epoch, t.kind, t.fromSeq),
    check(
      'doc_archive_objects_shape',
      sql`${t.fromSeq} >= 1 AND ${t.throughSeq} >= ${t.fromSeq} AND ${t.storedBytes} >= 0 AND ${t.uncompressedBytes} >= 0 AND (${t.kind} = 'rows' AND ${t.payloadType} IS NULL AND ${t.fragmentIndex} IS NULL AND ${t.fragmentOffset} IS NULL AND ${t.payloadTotal} IS NULL OR ${t.kind} = 'fragment' AND ${t.payloadType} IS NOT NULL AND ${t.payloadType} IN ('keyframe', 'row') AND ${t.fromSeq} = ${t.throughSeq} AND ${t.fragmentIndex} IS NOT NULL AND ${t.fragmentIndex} >= 0 AND ${t.fragmentOffset} IS NOT NULL AND ${t.fragmentOffset} >= 0 AND ${t.payloadTotal} IS NOT NULL AND ${t.payloadTotal} >= ${t.fragmentOffset} + ${t.uncompressedBytes})`,
    ),
  ],
);

export const docKeyframes = sqliteTable(
  'doc_keyframes',
  {
    docId: text('doc_id')
      .notNull()
      .references(() => docs.docId),
    epoch: text('epoch').notNull(),
    uptoSeq: counter('upto_seq').notNull(),
    bytes0: blob('bytes0', { mode: 'buffer' }).notNull(),
    totalBytes: integer('total_bytes').notNull(),
    chunkCount: integer('chunk_count').notNull(),
    createdAt: timestampMsDefaultNow('created_at').notNull(),
    logBytes: counter('log_bytes').notNull().default(0),
  },
  (t) => [
    primaryKey({ columns: [t.docId, t.epoch, t.uptoSeq] }),
    check(
      'doc_keyframes_metadata',
      sql`length(CAST(${t.docId} AS BLOB)) + length(CAST(${t.epoch} AS BLOB)) <= ${rowMetadataBytes}`,
    ),
    check('doc_keyframes_payload', binaryParentPayload(t)),
  ],
);

export const skillBaselines = sqliteTable(
  'skill_baselines',
  {
    captureId: text('capture_id').primaryKey(),
    brainId: text('brain_id')
      .notNull()
      .references(() => brains.brainId),
    subjectKey: text('subject_key').notNull(),
    path: text('path').notNull(),
    metadata: text('metadata').notNull(),
    bytes0: blob('bytes0', { mode: 'buffer' }).notNull(),
    totalBytes: integer('total_bytes').notNull(),
    chunkCount: integer('chunk_count').notNull(),
    createdBy: text('created_by').notNull(),
    createdAt: counter('created_at').notNull(),
  },
  (t) => [
    index('skill_baselines_subject_idx').on(t.brainId, t.subjectKey, t.createdAt),
    check(
      'skill_baselines_metadata',
      sql`length(CAST(${t.metadata} AS BLOB)) <= ${rowMetadataBytes}`,
    ),
    check('skill_baselines_metadata_json', sql`json_valid(${t.metadata})`),
    check('skill_baselines_payload', binaryParentPayload(t)),
  ],
);

export const skillBaselineChunks = sqliteTable(
  'skill_baseline_chunks',
  {
    captureId: text('capture_id').notNull(),
    chunkIndex: integer('chunk_index').notNull(),
    bytes: blob('bytes', { mode: 'buffer' }).notNull(),
  },
  (t) => [
    primaryKey({ columns: [t.captureId, t.chunkIndex] }),
    foreignKey({
      columns: [t.captureId],
      foreignColumns: [skillBaselines.captureId],
    }).onDelete('cascade'),
    check('skill_baseline_chunks_payload', binaryOverflowPayload(t)),
  ],
);

export const docUpdateChunks = sqliteTable(
  'doc_update_chunks',
  {
    docId: text('doc_id').notNull(),
    epoch: text('epoch').notNull(),
    seq: integer('seq').notNull(),
    chunkIndex: integer('chunk_index').notNull(),
    bytes: blob('bytes', { mode: 'buffer' }).notNull(),
  },
  (t) => [
    primaryKey({ columns: [t.docId, t.epoch, t.seq, t.chunkIndex] }),
    foreignKey({
      columns: [t.docId, t.epoch, t.seq],
      foreignColumns: [docUpdates.docId, docUpdates.epoch, docUpdates.seq],
    }).onDelete('cascade'),
    check('doc_update_chunks_payload', binaryOverflowPayload(t)),
  ],
);

export const docKeyframeChunks = sqliteTable(
  'doc_keyframe_chunks',
  {
    docId: text('doc_id').notNull(),
    epoch: text('epoch').notNull(),
    uptoSeq: integer('upto_seq').notNull(),
    chunkIndex: integer('chunk_index').notNull(),
    bytes: blob('bytes', { mode: 'buffer' }).notNull(),
  },
  (t) => [
    primaryKey({ columns: [t.docId, t.epoch, t.uptoSeq, t.chunkIndex] }),
    foreignKey({
      columns: [t.docId, t.epoch, t.uptoSeq],
      foreignColumns: [docKeyframes.docId, docKeyframes.epoch, docKeyframes.uptoSeq],
    }).onDelete('cascade'),
    check('doc_keyframe_chunks_payload', binaryOverflowPayload(t)),
  ],
);

export const docMdHeads = sqliteTable(
  'doc_md_heads',
  {
    docId: text('doc_id')
      .primaryKey()
      .references(() => docs.docId),
    epoch: text('epoch').notNull(),
    seq: counter('seq').notNull(),
    totalBytes: integer('total_bytes').notNull(),
    chunkCount: integer('chunk_count').notNull(),
    pageTitle: text('page_title'),
    pageIcon: text('page_icon'),
    updatedAt: timestampMsDefaultNow('updated_at').notNull(),
  },
  (t) => [
    check(
      'doc_md_heads_payload',
      sql`${t.totalBytes} >= 0 AND ${t.chunkCount} >= 1 AND length(CAST(${t.docId} AS BLOB)) + length(CAST(${t.epoch} AS BLOB)) <= ${rowMetadataBytes}`,
    ),
  ],
);

export const docMdChunks = sqliteTable(
  'doc_md_chunks',
  {
    chunkId: integer('chunk_id').primaryKey(),
    docId: text('doc_id')
      .notNull()
      .references(() => docMdHeads.docId, { onDelete: 'cascade' }),
    chunkIndex: integer('chunk_index').notNull(),
    mdText: text('md_text').notNull(),
    overlap: text('overlap').notNull().default(''),
  },
  (t) => [
    unique('doc_md_chunks_doc_index_unique').on(t.docId, t.chunkIndex),
    check(
      'doc_md_chunks_payload',
      sql`${t.chunkIndex} >= 0 AND length(CAST(${t.mdText} AS BLOB)) <= ${payloadChunkBytes}`,
    ),
    check(
      'doc_md_chunks_overlap_bound',
      sql`length(CAST(${t.overlap} AS BLOB)) <= ${markdownOverlapBytes}`,
    ),
  ],
);

export const leases = sqliteTable('leases', {
  leaseKey: text('lease_key').primaryKey(),
  holderId: text('holder_id').notNull(),
  fenceToken: counter('fence_token').notNull(),
  acquiredAt: timestampMs('acquired_at').notNull(),
  expiresAt: timestampMs('expires_at').notNull(),
});

export const searchJobs = sqliteTable(
  'search_jobs',
  {
    docId: text('doc_id')
      .primaryKey()
      .references(() => docs.docId),
    epoch: text('epoch').notNull(),
    throughSeq: integer('through_seq').notNull(),
    generation: text('generation').notNull(),
    availableAt: integer('available_at').notNull(),
    deadline: integer('deadline').notNull().default(0),
    attempts: integer('attempts').notNull().default(0),
  },
  (t) => [index('search_jobs_available').on(t.availableAt)],
);

export const BRAIN_FEED_KINDS = ['asset', 'doc', 'folder', 'symlink'] as const;

export type BrainFeedKind = (typeof BRAIN_FEED_KINDS)[number];

export const brainFeed = sqliteTable(
  'brain_feed',
  {
    kind: text('kind').$type<BrainFeedKind>().notNull(),
    entityId: text('entity_id').notNull(),
    feedPos: counter('feed_pos').notNull(),
    stampedAt: counter('stamped_at').notNull(),
    deleted: integer('deleted').notNull().default(0),
  },
  (t) => [
    primaryKey({ columns: [t.kind, t.entityId] }),
    index('brain_feed_pos').on(t.feedPos),
    index('brain_feed_tombstone_pos').on(t.feedPos).where(sql`${t.deleted} = 1`),
    check('project_feed_kind', sql`${t.kind} IN ('asset', 'doc', 'folder', 'symlink')`),
    check('project_feed_deleted', sql`${t.deleted} IN (0, 1)`),
  ],
);

export const brainFeedState = sqliteTable(
  'brain_feed_state',
  {
    id: integer('id').primaryKey(),
    feedId: text('feed_id').notNull(),
    headPos: counter('head_pos').notNull().default(0),
    pruneFloor: counter('prune_floor').notNull().default(0),
    enabled: integer('enabled').notNull().default(0),
    suspended: integer('suspended').notNull().default(0),
    backfillKind: text('backfill_kind').$type<BrainFeedKind>().notNull().default('asset'),
    backfillEntityId: text('backfill_entity_id').notNull().default(''),
    backfillComplete: integer('backfill_complete').notNull().default(0),
  },
  (t) => [
    check('project_feed_state_singleton', sql`${t.id} = 1`),
    check(
      'project_feed_state_positions',
      sql`${t.pruneFloor} >= 0 AND ${t.pruneFloor} <= ${t.headPos}`,
    ),
    check(
      'project_feed_state_flags',
      sql`${t.enabled} IN (0, 1) AND ${t.suspended} IN (0, 1) AND ${t.backfillComplete} IN (0, 1)`,
    ),
    check(
      'project_feed_state_backfill_kind',
      sql`${t.backfillKind} IN ('asset', 'doc', 'folder', 'symlink')`,
    ),
  ],
);

export const brainFeedConsumers = sqliteTable(
  'brain_feed_consumers',
  {
    name: text('name').primaryKey(),
    role: text('role').notNull(),
    gen: counter('gen').notNull(),
    ackedPos: counter('acked_pos').notNull().default(0),
    lastPullAt: counter('last_pull_at').notNull(),
  },
  (t) => [check('project_feed_consumers_acked', sql`${t.ackedPos} >= 0`)],
);

export const brainFeedSubscriptions = sqliteTable('brain_feed_subscriptions', {
  nextDeliveryAt: counter('next_delivery_at').notNull().default(0),
  name: text('name').primaryKey(),
  role: text('role').notNull(),
  gen: counter('gen').notNull(),
});

export const brainFeedDeliveries = sqliteTable('brain_feed_deliveries', {
  consumer: text('consumer')
    .primaryKey()
    .references(() => brainFeedSubscriptions.name, { onDelete: 'cascade' }),
  feedId: text('feed_id').notNull(),
  throughPos: counter('through_pos').notNull(),
  revision: counter('revision').notNull().default(1),
  retryAt: counter('retry_at').notNull(),
  attempts: counter('attempts').notNull().default(0),
});

export const principals = sqliteTable('principals', {
  principalId: text('principal_id').primaryKey(),
  displayName: text('display_name'),
  displayEmail: text('display_email'),
  source: text('source').notNull(),
  createdAt: timestampMsDefaultNow('created_at').notNull(),
});

export const commentThreads = sqliteTable(
  'comment_threads',
  {
    threadId: text('thread_id').primaryKey(),
    docId: text('doc_id')
      .notNull()
      .references(() => docs.docId),
    target: text('target', { mode: 'json' })
      .$type<CommentTarget>()
      .notNull()
      .default(sql`'{"kind":"text"}'`),
    visibility: text('visibility', { enum: COMMENT_VISIBILITIES }).notNull(),
    createdBy: text('created_by')
      .notNull()
      .references(() => principals.principalId),
    status: text('status', { enum: COMMENT_THREAD_STATUSES }).notNull().default('open'),
    createdAt: timestampMsDefaultNow('created_at').notNull(),
    updatedAt: timestampMs('updated_at'),
    deletedAt: timestampMs('deleted_at'),
    deletedBy: text('deleted_by'),
    ...writerAttribution(),
  },
  (t) => [
    check('comment_threads_visibility', sql`${t.visibility} IN ('shared', 'private')`),
    check('comment_threads_status', sql`${t.status} IN ('open', 'resolved')`),
    check(
      'comment_threads_target',
      sql`json_valid(${t.target}) AND json_type(${t.target}) = 'object'`,
    ),
    index('comment_threads_doc_idx').on(t.docId, t.status, t.createdAt),
    index('comment_threads_created_idx').on(sql`${t.createdAt} DESC`, t.threadId),
  ],
);

export const commentMessages = sqliteTable(
  'comment_messages',
  {
    messageId: text('message_id').primaryKey(),
    threadId: text('thread_id')
      .notNull()
      .references(() => commentThreads.threadId, { onDelete: 'cascade' }),
    createdBy: text('created_by')
      .notNull()
      .references(() => principals.principalId),
    body: text('body').notNull(),
    originalBodyHash: text('original_body_hash'),
    createdAt: timestampMsDefaultNow('created_at').notNull(),
    updatedAt: timestampMs('updated_at'),
    deletedAt: timestampMs('deleted_at'),
    deletedBy: text('deleted_by'),
    ...writerAttribution(),
  },
  (t) => [index('comment_messages_thread_idx').on(t.threadId, t.createdAt, t.messageId)],
);

export const brainIdentityState = sqliteTable(
  'brain_identity_state',
  {
    singleton: text('singleton').primaryKey(),
    revision: integer('revision').notNull().default(0),
    snapshotHash: text('snapshot_hash'),
    suspended: integer('suspended', { mode: 'boolean' }).notNull().default(false),
  },
  (t) => [
    check('project_identity_singleton', sql`${t.singleton} = 'project'`),
    check('project_identity_revision', sql`${t.revision} >= 0`),
    check('project_identity_suspended', sql`${t.suspended} IN (0, 1)`),
  ],
);

export const brainMembershipOperations = sqliteTable(
  'brain_membership_operations',
  {
    operationId: text('operation_id').primaryKey(),
    revision: integer('revision').notNull(),
    snapshotHash: text('snapshot_hash').notNull(),
    snapshotJson: text('snapshot_json').notNull(),
    appliedAt: integer('applied_at').notNull(),
  },
  (t) => [check('project_membership_operation_revision', sql`${t.revision} > 0`)],
);

export const brainAccessRenewals = sqliteTable(
  'brain_access_renewals',
  {
    credentialHash: text('credential_hash').primaryKey(),
    subject: text('subject').notNull(),
    ownerId: text('owner_id').notNull(),
    revision: text('revision').notNull(),
    basis: text('basis').notNull(),
    notAfter: counter('not_after').notNull(),
    authorizationJson: text('authorization_json').notNull(),
  },
  (t) => [
    index('brain_access_renewals_subject').on(t.subject),
    index('brain_access_renewals_owner').on(t.ownerId),
  ],
);

export const brainEntitlementsCopy = sqliteTable(
  'brain_entitlements',
  {
    singleton: text('singleton').primaryKey(),
    workspaceId: text('workspace_id').notNull(),
    entitlementsJson: text('entitlements_json').notNull(),
    fetchedAt: counter('fetched_at').notNull(),
  },
  (t) => [check('brain_entitlements_singleton', sql`${t.singleton} = 'project'`)],
);

export const skillCopyPlacements = sqliteTable(
  'skill_copy_placements',
  {
    brainId: text('brain_id')
      .notNull()
      .references(() => brains.brainId),
    skillName: text('skill_name').notNull(),
    copyPath: text('copy_path').notNull(),
    syncedHash: text('synced_hash').notNull(),
    updatedAt: timestampMsDefaultNow('updated_at').notNull(),
  },
  (t) => [primaryKey({ columns: [t.brainId, t.skillName, t.copyPath] })],
);

export const skillCopyConversions = sqliteTable('skill_copy_conversions', {
  brainId: text('brain_id')
    .primaryKey()
    .references(() => brains.brainId),
  completedAt: timestampMsDefaultNow('completed_at').notNull(),
});

export const skillImports = sqliteTable(
  'skill_imports',
  {
    brainId: text('brain_id')
      .notNull()
      .references(() => brains.brainId),
    skillName: text('skill_name').notNull(),
    entryJson: text('entry_json').notNull(),
    updatedAt: timestampMsDefaultNow('updated_at').notNull(),
  },
  (t) => [primaryKey({ columns: [t.brainId, t.skillName] })],
);

export const BYTE_JOURNAL_STAGES = ['moving', 'held'] as const;
export type ByteJournalStage = (typeof BYTE_JOURNAL_STAGES)[number];

export const localByteJournal = sqliteTable(
  'local_byte_journal',
  {
    journalId: text('journal_id').primaryKey(),
    brainId: text('brain_id')
      .notNull()
      .references(() => brains.brainId),
    assetId: text('asset_id').notNull(),
    deletedAt: integer('deleted_at'),
    originPath: text('origin_path').notNull(),
    stage: text('stage', { enum: BYTE_JOURNAL_STAGES }).notNull(),
    storedLeaf: text('stored_leaf').notNull(),
    sourceIdentity: text('source_identity'),
    restoreIdentity: text('restore_identity'),
    byteLength: integer('byte_length').notNull().default(0),
    movedAt: integer('moved_at').notNull(),
  },
  (t) => [
    uniqueIndex('local_byte_journal_entry')
      .on(t.brainId, t.assetId, t.deletedAt)
      .where(sql`${t.deletedAt} IS NOT NULL`),
    uniqueIndex('local_byte_journal_pending')
      .on(t.brainId, t.assetId)
      .where(sql`${t.deletedAt} IS NULL`),
    index('local_byte_journal_deleted').on(t.brainId, t.deletedAt),
    check('local_byte_journal_stage', sql`${t.stage} IN ('moving', 'held')`),
    check('local_byte_journal_return', sql`${t.restoreIdentity} IS NULL OR ${t.stage} = 'held'`),
    check('local_byte_journal_source', sql`${t.sourceIdentity} IS NULL OR ${t.stage} = 'moving'`),
    check('local_byte_journal_bytes', sql`${t.byteLength} >= 0`),
  ],
);

export const SYNC_BINDING_STATUSES = ['active', 'revoked'] as const;

export const syncBindings = sqliteTable(
  'sync_bindings',
  {
    bindingId: text('binding_id').primaryKey(),
    brainId: text('brain_id')
      .notNull()
      .references(() => brains.brainId),
    principalId: text('principal_id').notNull(),
    clientBindingId: text('client_binding_id').notNull(),
    incarnationId: text('incarnation_id').notNull(),
    protocol: integer('protocol').notNull(),
    status: text('status', { enum: SYNC_BINDING_STATUSES }).notNull(),
    nextSequence: integer('next_sequence').notNull(),
    closedSequence: integer('closed_sequence').notNull(),
    replacedBy: text('replaced_by'),
    replacementSealedBatchId: text('replacement_sealed_batch_id'),
    createdAt: integer('created_at').notNull(),
    revokedAt: integer('revoked_at'),
  },
  (t) => [
    uniqueIndex('sync_bindings_client_unique').on(t.brainId, t.principalId, t.clientBindingId),
    uniqueIndex('sync_bindings_incarnation_unique').on(t.incarnationId),
    check('sync_bindings_status', sql`${t.status} IN ('active', 'revoked')`),
    check('sync_bindings_protocol', sql`${t.protocol} >= 1`),
    check(
      'sync_bindings_sequences',
      sql`${t.closedSequence} >= 0 AND ${t.nextSequence} > ${t.closedSequence}`,
    ),
    check(
      'sync_bindings_revocation',
      sql`(${t.status} = 'active' AND ${t.revokedAt} IS NULL AND ${t.replacedBy} IS NULL) OR (${t.status} = 'revoked' AND ${t.revokedAt} IS NOT NULL)`,
    ),
  ],
);

export const SYNC_BATCH_STATUSES = ['open', 'sealed', 'completed', 'compacted'] as const;

export const syncBatches = sqliteTable(
  'sync_batches',
  {
    batchId: text('batch_id').primaryKey(),
    bindingId: text('binding_id')
      .notNull()
      .references(() => syncBindings.bindingId),
    incarnationId: text('incarnation_id').notNull(),
    sequence: integer('sequence').notNull(),
    reviewId: text('review_id').notNull(),
    reviewRevision: integer('review_revision').notNull(),
    safetyGeneration: integer('safety_generation').notNull(),
    policyVersion: integer('policy_version').notNull(),
    idempotencyKey: text('idempotency_key').notNull(),
    registrationHash: text('registration_hash').notNull(),
    manifestHash: text('manifest_hash').notNull(),
    operationCount: integer('operation_count').notNull(),
    status: text('status', { enum: SYNC_BATCH_STATUSES }).notNull(),
    executionGeneration: integer('execution_generation').notNull(),
    summaryDigest: text('summary_digest'),
    createdAt: integer('created_at').notNull(),
    closedAt: integer('closed_at'),
    acknowledgedAt: integer('acknowledged_at'),
    staged: integer('staged', { mode: 'boolean' }).notNull().default(false),
  },
  (t) => [
    uniqueIndex('sync_batches_sequence_unique').on(t.bindingId, t.sequence),
    uniqueIndex('sync_batches_idempotency_unique').on(t.bindingId, t.idempotencyKey),
    uniqueIndex('sync_batches_open_unique').on(t.bindingId).where(sql`${t.status} = 'open'`),
    check('sync_batches_status', sql`${t.status} IN ('open', 'sealed', 'completed', 'compacted')`),
    check(
      'sync_batches_counts',
      sql`${t.sequence} >= 1 AND ${t.operationCount} >= 1 AND ${t.executionGeneration} >= 1`,
    ),
    check(
      'sync_batches_terminal',
      sql`(${t.status} = 'open') = (${t.closedAt} IS NULL) AND (${t.status} = 'open') = (${t.summaryDigest} IS NULL)`,
    ),
    check(
      'sync_batches_acknowledged',
      sql`(${t.status} = 'compacted') = (${t.acknowledgedAt} IS NOT NULL)`,
    ),
  ],
);

export const syncBatchPages = sqliteTable(
  'sync_batch_pages',
  {
    batchId: text('batch_id')
      .notNull()
      .references(() => syncBatches.batchId),
    pageIndex: integer('page_index').notNull(),
    operationCount: integer('operation_count').notNull(),
    pageHash: text('page_hash').notNull(),
    operations: text('operations').notNull(),
  },
  (t) => [
    primaryKey({ columns: [t.batchId, t.pageIndex] }),
    check('sync_batch_pages_counts', sql`${t.pageIndex} >= 0 AND ${t.operationCount} >= 1`),
    check(
      'sync_batch_pages_json',
      sql`json_valid(${t.operations}) AND json_type(${t.operations}) = 'array'`,
    ),
  ],
);

export const SYNC_OPERATION_STATES = ['pending', 'applied', 'refused'] as const;

export const SYNC_OPERATION_CLEANUP_STATES = ['none', 'pending', 'complete'] as const;

export const syncOperations = sqliteTable(
  'sync_operations',
  {
    batchId: text('batch_id')
      .notNull()
      .references(() => syncBatches.batchId),
    incarnationId: text('incarnation_id').notNull(),
    operationId: text('operation_id').notNull(),
    ordinal: integer('ordinal').notNull(),
    kind: text('kind').notNull(),
    descriptor: text('descriptor').notNull(),
    operationHash: text('operation_hash').notNull(),
    dependencies: text('dependencies').notNull(),
    produced: text('produced').notNull(),
    state: text('state', { enum: SYNC_OPERATION_STATES }).notNull(),
    receipt: text('receipt'),
    refusalReason: text('refusal_reason'),
    cleanup: text('cleanup', { enum: SYNC_OPERATION_CLEANUP_STATES }).notNull(),
    terminalAt: integer('terminal_at'),
  },
  (t) => [
    primaryKey({ columns: [t.batchId, t.operationId] }),
    uniqueIndex('sync_operations_ordinal_unique').on(t.batchId, t.ordinal),
    check('sync_operations_state', sql`${t.state} IN ('pending', 'applied', 'refused')`),
    check('sync_operations_cleanup', sql`${t.cleanup} IN ('none', 'pending', 'complete')`),
    check(
      'sync_operations_terminal',
      sql`(${t.state} = 'pending' AND ${t.receipt} IS NULL AND ${t.refusalReason} IS NULL AND ${t.terminalAt} IS NULL AND ${t.cleanup} = 'none') OR (${t.state} = 'applied' AND ${t.receipt} IS NOT NULL AND ${t.refusalReason} IS NULL AND ${t.terminalAt} IS NOT NULL AND ${t.cleanup} IN ('pending', 'complete')) OR (${t.state} = 'refused' AND ${t.receipt} IS NULL AND ${t.refusalReason} IS NOT NULL AND ${t.terminalAt} IS NOT NULL AND ${t.cleanup} = 'none')`,
    ),
    check(
      'sync_operations_json',
      sql`json_valid(${t.descriptor}) AND json_valid(${t.dependencies}) AND json_type(${t.dependencies}) = 'array' AND json_valid(${t.produced}) AND json_type(${t.produced}) = 'array' AND (${t.receipt} IS NULL OR json_valid(${t.receipt}))`,
    ),
  ],
);

export const removedDocsJournal = sqliteTable(
  'removed_docs_journal',
  {
    brainId: text('brain_id')
      .notNull()
      .references(() => brains.brainId),
    documentPath: text('doc_name').notNull(),
    kind: text('kind', { enum: ['deleted', 'renamed'] }).notNull(),
    newDocumentPath: text('new_doc_name'),
    addedAt: integer('added_at').notNull(),
  },
  (t) => [
    primaryKey({ columns: [t.brainId, t.documentPath] }),
    check('removed_docs_journal_kind', sql`${t.kind} IN ('deleted', 'renamed')`),
    check(
      'removed_docs_journal_rename_target',
      sql`(${t.kind} = 'renamed') = (${t.newDocumentPath} IS NOT NULL)`,
    ),
  ],
);

export const ERASED_ITEM_KINDS = ['document', 'folder', 'asset'] as const;

export type ErasedItemKind = (typeof ERASED_ITEM_KINDS)[number];

const ERASED_ITEM_KIND_LIST = sql.raw(ERASED_ITEM_KINDS.map((kind) => `'${kind}'`).join(', '));

export const erasedItems = sqliteTable(
  'erased_items',
  {
    recordId: integer('record_id').primaryKey(),
    brainId: text('brain_id')
      .notNull()
      .references(() => brains.brainId),
    itemId: text('item_id').notNull(),
    kind: text('kind', { enum: ERASED_ITEM_KINDS }).notNull(),
    path: text('path'),
    createdBy: text('created_by'),
    createdAt: integer('created_at').notNull(),
    deletedBy: text('deleted_by'),
    deletedAt: integer('deleted_at').notNull(),
    erasedAt: integer('erased_at').notNull(),
  },
  (t) => [check('erased_items_kind', sql`${t.kind} IN (${ERASED_ITEM_KIND_LIST})`)],
);
