import { sql } from 'drizzle-orm';
import {
  blob,
  check,
  index,
  integer,
  primaryKey,
  sqliteTable,
  text,
  unique,
  uniqueIndex,
} from 'drizzle-orm/sqlite-core';

export const recoveryVersion = sqliteTable(
  'recovery_version',
  {
    id: integer('id').primaryKey({ autoIncrement: true }),
    workspaceId: text('workspace_id').notNull(),
    docId: text('doc_id').notNull(),
    relPath: text('rel_path').notNull(),
    contentHash: text('content_hash').notNull(),
    bytes: blob('bytes', { mode: 'buffer' }).notNull(),
    reason: text('reason').notNull(),
    observedAt: integer('observed_at').notNull(),
  },
  (t) => [unique().on(t.workspaceId, t.docId, t.relPath, t.contentHash, t.reason)],
);

export const replica = sqliteTable(
  'replica',
  {
    workspaceId: text('workspace_id').notNull(),
    docId: text('doc_id').notNull(),
    seq: integer('seq').notNull(),
    updateBytes: blob('update_bytes', { mode: 'buffer' }).notNull(),
  },
  (t) => [primaryKey({ columns: [t.workspaceId, t.docId] })],
);

export const baseContent = sqliteTable(
  'base_content',
  {
    workspaceId: text('workspace_id').notNull(),
    docId: text('doc_id').notNull(),
    seq: integer('seq').notNull(),
    baseBytes: blob('base_bytes', { mode: 'buffer' }).notNull(),
  },
  (t) => [
    primaryKey({ columns: [t.workspaceId, t.docId] }),
    index('idx_base_content_seq').on(t.workspaceId, t.docId, t.seq),
  ],
);

export const pendingOp = sqliteTable(
  'pending_op',
  {
    workspaceId: text('workspace_id').notNull(),
    docId: text('doc_id').notNull(),
    opId: text('op_id').notNull(),
    seq: integer('seq').notNull(),
    payload: blob('payload', { mode: 'buffer' }).notNull(),
  },
  (t) => [primaryKey({ columns: [t.workspaceId, t.docId, t.opId] })],
);

export const echoMarker = sqliteTable(
  'echo_marker',
  {
    workspaceId: text('workspace_id').notNull(),
    docId: text('doc_id').notNull(),
    relPath: text('rel_path').notNull(),
    contentHash: text('content_hash').notNull(),
    seq: integer('seq').notNull(),
  },
  (t) => [primaryKey({ columns: [t.workspaceId, t.docId, t.relPath] })],
);

export const docMappingColumns = {
  workspaceId: text('workspace_id').notNull(),
  docId: text('doc_id').notNull(),
  relPath: text('rel_path').notNull(),
  inode: integer('inode'),
  size: integer('size'),
  fileModifiedAt: integer('file_modified_at'),
  contentHash: text('content_hash'),
  remoteRevision: text('remote_revision'),
  seq: integer('seq').notNull(),
  fileIdentity: text('file_identity'),
  relPathFold: text('rel_path_fold'),
  executable: integer('executable', { mode: 'boolean' }).notNull().default(false),
  fileBirth: text('file_birth'),
};

export const docMapping = sqliteTable('doc_mapping', docMappingColumns, (t) => [
  primaryKey({ columns: [t.workspaceId, t.docId] }),
  index('idx_doc_mapping_path').on(t.workspaceId, t.relPath),
  index('idx_doc_mapping_path_fold').on(t.workspaceId, t.relPathFold),
]);

export const notice = sqliteTable('notice', {
  id: integer('id').primaryKey({ autoIncrement: true }),
  workspaceId: text('workspace_id').notNull(),
  docId: text('doc_id'),
  actor: text('actor').notNull(),
  reason: text('reason').notNull(),
  detail: text('detail'),
  createdSeq: integer('created_seq'),
});

export const conflictRecord = sqliteTable('conflict_record', {
  id: integer('id').primaryKey({ autoIncrement: true }),
  workspaceId: text('workspace_id').notNull(),
  docId: text('doc_id').notNull(),
  reason: text('reason').notNull(),
  baseText: text('base_text').notNull(),
  oursText: text('ours_text').notNull(),
  theirsText: text('theirs_text').notNull(),
  createdSeq: integer('created_seq'),
  resolvedAt: integer('resolved_at'),
});

export const quarantine = sqliteTable(
  'quarantine',
  {
    workspaceId: text('workspace_id').notNull(),
    docId: text('doc_id').notNull(),
    reason: text('reason').notNull(),
  },
  (t) => [primaryKey({ columns: [t.workspaceId, t.docId] })],
);

export const tombstone = sqliteTable('tombstone', {
  id: integer('id').primaryKey({ autoIncrement: true }),
  workspaceId: text('workspace_id').notNull(),
  docId: text('doc_id').notNull(),
  relPath: text('rel_path').notNull(),
  contentHash: text('content_hash').notNull(),
  createdSeq: integer('created_seq').notNull(),
  consumedAt: integer('consumed_at'),
});

export const docStatus = sqliteTable(
  'doc_status',
  {
    workspaceId: text('workspace_id').notNull(),
    docId: text('doc_id').notNull(),
    incidentId: text('incident_id').notNull(),
    relPath: text('rel_path').notNull(),
    reason: text('reason').notNull(),
    owner: text('owner').notNull(),
    shape: text('shape'),
    detail: text('detail'),
    attempts: integer('attempts').notNull(),
    firstSeenAt: integer('first_seen_at').notNull(),
    nextRetryAt: integer('next_retry_at'),
    origin: text('origin'),
  },
  (t) => [primaryKey({ columns: [t.workspaceId, t.docId] })],
);

export const incidentHistory = sqliteTable('incident_history', {
  id: integer('id').primaryKey({ autoIncrement: true }),
  workspaceId: text('workspace_id').notNull(),
  incidentId: text('incident_id').notNull(),
  docId: text('doc_id').notNull(),
  relPath: text('rel_path').notNull(),
  reason: text('reason').notNull(),
  owner: text('owner').notNull(),
  outcome: text('outcome').notNull(),
  firstSeenAt: integer('first_seen_at').notNull(),
  resolvedAt: integer('resolved_at').notNull(),
});

export const recoveryEpisode = sqliteTable(
  'recovery_episode',
  {
    incidentId: text('incident_id').primaryKey(),
    workspaceId: text('workspace_id').notNull(),
    docId: text('doc_id').notNull(),
    accountId: text('account_id'),
    bindingId: text('binding_id'),
    evidence: text('evidence').notNull(),
    origin: text('origin').notNull(),
    trigger: text('trigger'),
    lifecycle: text('lifecycle').notNull(),
    stage: text('stage').notNull(),
    attempts: integer('attempts').notNull(),
    startedAt: integer('started_at').notNull(),
    deadlineAt: integer('deadline_at').notNull(),
    nextDueAt: integer('next_due_at'),
    replacementId: text('replacement_id'),
    outcome: text('outcome'),
    checkpointRefs: text('checkpoint_refs').notNull(),
  },
  (t) => [
    uniqueIndex('idx_recovery_active_subject')
      .on(t.workspaceId, t.docId)
      .where(sql`${t.lifecycle} != 'completed'`),
    check('recovery_attempts_nonnegative', sql`${t.attempts} >= 0`),
    check(
      'recovery_origin',
      sql`${t.origin} IN ('original', 'observed-system', 'observed-user', 'legacy-system', 'legacy-user', 'legacy-unknown')`,
    ),
    check(
      'recovery_lifecycle',
      sql`${t.lifecycle} IN ('scheduled', 'running', 'exhausted', 'blocked', 'completed')`,
    ),
    check(
      'recovery_unknown_held',
      sql`${t.origin} != 'legacy-unknown' OR (${t.lifecycle} IN ('blocked', 'completed') AND ${t.nextDueAt} IS NULL)`,
    ),
  ],
);

export const recoveryOperation = sqliteTable(
  'recovery_operation',
  {
    operationId: text('operation_id').primaryKey(),
    incidentId: text('incident_id').notNull(),
    workspaceId: text('workspace_id').notNull(),
    docId: text('doc_id').notNull(),
    accountId: text('account_id').notNull(),
    bindingId: text('binding_id').notNull(),
    origin: text('origin').notNull(),
    startedAt: integer('started_at').notNull(),
    completedAt: integer('completed_at'),
    outcome: text('outcome'),
  },
  (t) => [
    index('idx_recovery_operation_episode').on(t.incidentId),
    check(
      'recovery_operation_completion',
      sql`(${t.completedAt} IS NULL) = (${t.outcome} IS NULL)`,
    ),
  ],
);

export const assetCustody = sqliteTable(
  'asset_custody',
  {
    workspaceId: text('workspace_id').notNull(),
    assetId: text('asset_id').notNull(),
    relPath: text('rel_path').notNull(),
    relPathFold: text('rel_path_fold').notNull(),
    sha256: text('sha256').notNull(),
    byteLength: integer('byte_length').notNull(),
    inode: integer('inode'),
    size: integer('size'),
    fileModifiedAt: integer('file_modified_at'),
    seq: integer('seq').notNull(),
    etag: text('etag'),
    cloudPath: text('cloud_path'),
  },
  (t) => [
    primaryKey({ columns: [t.workspaceId, t.assetId] }),
    check(
      'asset_custody_hints_together',
      sql`(${t.inode} IS NULL) = (${t.size} IS NULL) AND (${t.size} IS NULL) = (${t.fileModifiedAt} IS NULL)`,
    ),
    index('idx_asset_custody_fold').on(t.workspaceId, t.relPathFold),
    index('idx_asset_custody_inode').on(t.workspaceId, t.inode),
    index('idx_asset_custody_sha256').on(t.workspaceId, t.sha256),
  ],
);

export const assetAlias = sqliteTable(
  'asset_alias',
  {
    workspaceId: text('workspace_id').notNull(),
    relPathFold: text('rel_path_fold').notNull(),
    relPath: text('rel_path').notNull(),
    assetId: text('asset_id').notNull(),
    sha256: text('sha256').notNull(),
    inode: integer('inode').notNull(),
    size: integer('size').notNull(),
    fileModifiedAt: integer('file_modified_at').notNull(),
  },
  (t) => [primaryKey({ columns: [t.workspaceId, t.relPathFold] })],
);

export const assetHold = sqliteTable(
  'asset_hold',
  {
    workspaceId: text('workspace_id').notNull(),
    subject: text('subject').notNull(),
    relPath: text('rel_path').notNull(),
    reason: text('reason').notNull(),
    fingerprint: text('fingerprint').notNull(),
    firstSeenAt: integer('first_seen_at').notNull(),
  },
  (t) => [primaryKey({ columns: [t.workspaceId, t.subject] })],
);

export const assetDivergence = sqliteTable(
  'asset_divergence',
  {
    workspaceId: text('workspace_id').notNull(),
    assetId: text('asset_id').notNull(),
    localSha256: text('local_sha256').notNull(),
    siblingRelPath: text('sibling_rel_path').notNull(),
    cloudSha256: text('cloud_sha256').notNull(),
    cause: text('cause').notNull(),
    createdAt: integer('created_at').notNull(),
  },
  (t) => [primaryKey({ columns: [t.workspaceId, t.assetId, t.localSha256] })],
);

export const assetUpload = sqliteTable(
  'asset_upload',
  {
    workspaceId: text('workspace_id').notNull(),
    relPathFold: text('rel_path_fold').notNull(),
    relPath: text('rel_path').notNull(),
    cloudName: text('cloud_name').notNull(),
    replaceAssetId: text('replace_asset_id'),
    ifMatch: text('if_match'),
    supersedes: text('supersedes'),
    idempotencyKey: text('idempotency_key').notNull(),
    uploadId: text('upload_id'),
    mode: text('mode'),
    partSize: integer('part_size'),
    partCount: integer('part_count'),
    partSha256s: text('part_sha256s').notNull(),
    sha256: text('sha256').notNull(),
    inode: integer('inode').notNull(),
    size: integer('size').notNull(),
    fileModifiedAt: integer('file_modified_at').notNull(),
    createdAt: integer('created_at').notNull(),
    owner: text('owner'),
  },
  (t) => [
    primaryKey({ columns: [t.workspaceId, t.relPathFold] }),
    check('asset_upload_replace_pair', sql`(${t.replaceAssetId} IS NULL) = (${t.ifMatch} IS NULL)`),
    check(
      'asset_upload_replace_or_supersede',
      sql`${t.replaceAssetId} IS NULL OR ${t.supersedes} IS NULL`,
    ),
    check(
      'asset_upload_multipart_together',
      sql`(${t.uploadId} IS NULL) = (${t.mode} IS NULL) AND (${t.mode} IS NULL) = (${t.partSize} IS NULL) AND (${t.partSize} IS NULL) = (${t.partCount} IS NULL)`,
    ),
  ],
);

export const assetLink = sqliteTable(
  'asset_link',
  {
    workspaceId: text('workspace_id').notNull(),
    relPathFold: text('rel_path_fold').notNull(),
    relPath: text('rel_path').notNull(),
    documentPath: text('doc_name').notNull(),
    createdAt: integer('created_at').notNull(),
    localFold: text('local_fold').notNull(),
    localPath: text('local_path').notNull(),
    localInode: integer('local_inode'),
    localSize: integer('local_size'),
    localFileModifiedAt: integer('local_file_modified_at'),
    sha256: text('sha256').notNull(),
    fixTo: text('fix_to'),
    fixTrigger: text('fix_trigger'),
    removing: integer('removing').notNull().default(0),
    pageId: text('page_id'),
    notLinkedSince: integer('not_linked_since'),
  },
  (t) => [
    primaryKey({ columns: [t.workspaceId, t.relPathFold, t.documentPath] }),
    check('asset_link_removing_flag', sql`${t.removing} IN (0, 1)`),
    check('asset_link_fix_pair', sql`(${t.fixTo} IS NULL) = (${t.fixTrigger} IS NULL)`),
    check(
      'asset_link_local_hints_together',
      sql`(${t.localInode} IS NULL) = (${t.localSize} IS NULL) AND (${t.localSize} IS NULL) = (${t.localFileModifiedAt} IS NULL)`,
    ),
  ],
);

export const assetDrainMark = sqliteTable(
  'asset_drain_mark',
  {
    workspaceId: text('workspace_id').notNull(),
    relPathFold: text('rel_path_fold').notNull(),
    relPath: text('rel_path').notNull(),
    inode: integer('inode').notNull(),
    size: integer('size').notNull(),
    fileModifiedAt: integer('file_modified_at').notNull(),
    markedAt: integer('marked_at').notNull(),
  },
  (t) => [primaryKey({ columns: [t.workspaceId, t.relPathFold] })],
);

export const assetOwedEnd = sqliteTable(
  'asset_owed_end',
  {
    workspaceId: text('workspace_id').notNull(),
    uploadId: text('upload_id').notNull(),
    owner: text('owner').notNull(),
    mode: text('mode').notNull(),
    recordedAt: integer('recorded_at').notNull(),
  },
  (t) => [
    primaryKey({ columns: [t.workspaceId, t.uploadId] }),
    check('asset_owed_end_mode', sql`${t.mode} IN ('abandon', 'discard')`),
  ],
);

export const assetUploadLimits = sqliteTable('asset_upload_limits', {
  workspaceId: text('workspace_id').primaryKey(),
  maxSize: integer('max_size').notNull(),
  singlePartMaxSize: integer('single_part_max_size').notNull(),
  partSize: integer('part_size').notNull(),
  maxConcurrentParts: integer('max_concurrent_parts').notNull(),
});

export const stagingCopy = sqliteTable(
  'staging_copy',
  {
    workspaceId: text('workspace_id').notNull(),
    relPath: text('rel_path').notNull(),
    runId: text('run_id').notNull(),
    inode: integer('inode'),
    recordedAt: integer('recorded_at').notNull(),
  },
  (t) => [primaryKey({ columns: [t.workspaceId, t.relPath] })],
);

export const symlinkCustody = sqliteTable(
  'symlink_custody',
  {
    workspaceId: text('workspace_id').notNull(),
    relPathFold: text('rel_path_fold').notNull(),
    relPath: text('rel_path').notNull(),
    target: text('target').notNull(),
    diskTarget: text('disk_target').notNull(),
    diskForm: text('disk_form').notNull(),
    diskType: text('disk_type'),
    inode: integer('inode'),
    seq: integer('seq').notNull(),
  },
  (t) => [
    primaryKey({ columns: [t.workspaceId, t.relPathFold] }),
    check(
      'symlink_custody_disk_form',
      sql`${t.diskForm} IN ('symlink', 'junction', 'managed-copy')`,
    ),
    check(
      'symlink_custody_disk_type',
      sql`${t.diskType} IS NULL OR ${t.diskType} IN ('dir', 'file')`,
    ),
  ],
);

export const pageDemotion = sqliteTable(
  'page_demotion',
  {
    workspaceId: text('workspace_id').notNull(),
    relPathFold: text('rel_path_fold').notNull(),
    relPath: text('rel_path').notNull(),
    createdAt: integer('created_at').notNull(),
  },
  (t) => [primaryKey({ columns: [t.workspaceId, t.relPathFold] })],
);
