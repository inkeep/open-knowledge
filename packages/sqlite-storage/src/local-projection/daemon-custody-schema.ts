import { sql } from 'drizzle-orm';
import {
  check,
  index,
  integer,
  primaryKey,
  sqliteTable,
  text,
  uniqueIndex,
} from 'drizzle-orm/sqlite-core';
import { docMappingColumns } from './custody-schema.ts';

export {
  assetAlias,
  assetCustody,
  assetDivergence,
  assetDrainMark,
  assetHold,
  assetLink,
  assetOwedEnd,
  assetUpload,
  assetUploadLimits,
  baseContent,
  conflictRecord,
  docStatus,
  echoMarker,
  incidentHistory,
  notice,
  pageDemotion,
  pendingOp,
  quarantine,
  recoveryEpisode,
  recoveryOperation,
  recoveryVersion,
  replica,
  stagingCopy,
  symlinkCustody,
  tombstone,
} from './custody-schema.ts';

export const docMapping = sqliteTable('doc_mapping', docMappingColumns, (t) => [
  primaryKey({ columns: [t.workspaceId, t.docId] }),
  index('idx_doc_mapping_path').on(t.workspaceId, t.relPath),
  index('idx_doc_mapping_path_fold').on(t.workspaceId, t.relPathFold),
  index('idx_doc_mapping_inode').on(t.workspaceId, t.inode),
  index('idx_doc_mapping_content_hash').on(t.workspaceId, t.contentHash),
]);

export const bindingSafety = sqliteTable(
  'binding_safety',
  {
    workspaceId: text('workspace_id'),
    schemaVersion: integer('schema_version').notNull(),
    bindingId: text('binding_id').notNull(),
    serverUrl: text('server_url'),
    principalId: text('principal_id'),
    rootPath: text('root_path'),
    rootIdentity: text('root_identity'),
    coverageRevision: integer('coverage_revision').notNull().default(0),
    generation: integer('generation').notNull().default(0),
    rescanRequired: integer('rescan_required').notNull().default(0),
    replacementRestore: integer('replacement_restore').notNull().default(0),
    createdAt: integer('created_at').notNull(),
    updatedAt: integer('updated_at').notNull(),
  },
  (t) => [
    primaryKey({ columns: [t.workspaceId] }),
    check('binding_safety_generation_nonnegative', sql`${t.generation} >= 0`),
    check('binding_safety_rescan_required_flag', sql`${t.rescanRequired} IN (0, 1)`),
  ],
);

export const bindingSafetyHold = sqliteTable(
  'binding_safety_hold',
  {
    workspaceId: text('workspace_id').notNull(),
    kind: text('kind').notNull(),
    detail: text('detail').notNull(),
    heldSince: integer('held_since').notNull(),
  },
  (t) => [primaryKey({ columns: [t.workspaceId, t.kind] })],
);

export const bindingGitPolicy = sqliteTable(
  'binding_git_policy',
  {
    workspaceId: text('workspace_id'),
    policyJson: text('policy_json').notNull(),
    revision: integer('revision').notNull(),
    updatedAt: integer('updated_at').notNull(),
  },
  (t) => [
    primaryKey({ columns: [t.workspaceId] }),
    check('binding_git_policy_revision_positive', sql`${t.revision} >= 1`),
  ],
);

export const bindingReview = sqliteTable(
  'binding_review',
  {
    workspaceId: text('workspace_id').notNull(),
    revision: text('revision').notNull(),
    reviewId: text('review_id').notNull(),
    sequence: integer('sequence').notNull(),
    policyVersion: integer('policy_version').notNull(),
    snapshot: text('snapshot').notNull(),
    createdAt: integer('created_at').notNull(),
    isCurrent: integer('is_current').notNull().default(0),
  },
  (t) => [
    primaryKey({ columns: [t.workspaceId, t.revision] }),
    uniqueIndex('idx_binding_review_current').on(t.workspaceId).where(sql`${t.isCurrent} = 1`),
    check('binding_review_sequence_nonnegative', sql`${t.sequence} >= 0`),
    check('binding_review_is_current_flag', sql`${t.isCurrent} IN (0, 1)`),
  ],
);

export const bindingReviewState = sqliteTable(
  'binding_review_state',
  {
    workspaceId: text('workspace_id'),
    nextSequence: integer('next_sequence').notNull().default(1),
    inventoryEstablished: integer('inventory_established').notNull().default(0),
    keptPausedRevision: text('kept_paused_revision'),
    keptPausedAt: integer('kept_paused_at'),
    updatedAt: integer('updated_at').notNull(),
  },
  (t) => [
    primaryKey({ columns: [t.workspaceId] }),
    check('binding_review_state_next_sequence_positive', sql`${t.nextSequence} >= 1`),
    check(
      'binding_review_state_inventory_established_flag',
      sql`${t.inventoryEstablished} IN (0, 1)`,
    ),
  ],
);

export const bindingUnackedPush = sqliteTable(
  'binding_unacked_push',
  {
    workspaceId: text('workspace_id').notNull(),
    docId: text('doc_id').notNull(),
    fenced: integer('fenced').notNull().default(0),
  },
  (t) => [
    primaryKey({ columns: [t.workspaceId, t.docId] }),
    check('binding_unacked_push_fenced_flag', sql`${t.fenced} IN (0, 1)`),
  ],
);

export const bindingStagedChoice = sqliteTable(
  'binding_staged_choice',
  {
    workspaceId: text('workspace_id').notNull(),
    conflictId: text('conflict_id').notNull(),
    docId: text('doc_id').notNull(),
    relPath: text('rel_path').notNull(),
    conflictRevision: text('conflict_revision').notNull(),
    strategy: text('strategy').notNull(),
    localPresence: text('local_presence').notNull(),
    cloudGuard: text('cloud_guard').notNull(),
    cloudDigest: text('cloud_digest'),
    manualContent: text('manual_content'),
    manualDigest: text('manual_digest'),
    copyPath: text('copy_path'),
    copyGuard: text('copy_guard'),
    stagedAt: integer('staged_at').notNull(),
  },
  (t) => [
    primaryKey({ columns: [t.workspaceId, t.conflictId] }),
    check(
      'binding_staged_choice_strategy',
      sql`${t.strategy} IN ('mine', 'cloud', 'both', 'content')`,
    ),
  ],
);

export const bindingLocalStep = sqliteTable(
  'binding_local_step',
  {
    workspaceId: text('workspace_id').notNull(),
    reviewId: text('review_id').notNull(),
    stepId: text('step_id').notNull(),
    position: integer('position').notNull(),
    conflictId: text('conflict_id').notNull(),
    kind: text('kind').notNull(),
    descriptor: text('descriptor').notNull(),
    phase: text('phase').notNull(),
    witness: text('witness'),
    reason: text('reason'),
    updatedAt: integer('updated_at').notNull(),
  },
  (t) => [
    primaryKey({ columns: [t.workspaceId, t.reviewId, t.stepId] }),
    check('binding_local_step_kind', sql`${t.kind} IN ('effect', 'complete')`),
    check(
      'binding_local_step_phase',
      sql`${t.phase} IN ('pending', 'witnessed', 'landed', 'done', 'refused', 'interrupted')`,
    ),
  ],
);

export const folderSyncBinding = sqliteTable(
  'folder_sync_binding',
  {
    workspaceId: text('workspace_id'),
    clientBindingId: text('client_binding_id').notNull(),
    bindingId: text('binding_id'),
    incarnationId: text('incarnation_id'),
    replaces: text('replaces'),
    updatedAt: integer('updated_at').notNull(),
  },
  (t) => [primaryKey({ columns: [t.workspaceId] })],
);

export const folderSyncBatch = sqliteTable(
  'folder_sync_batch',
  {
    workspaceId: text('workspace_id').notNull(),
    batchKey: text('batch_key').notNull(),
    origin: text('origin').notNull(),
    reviewId: text('review_id').notNull(),
    reviewRevision: integer('review_revision').notNull(),
    safetyGeneration: integer('safety_generation').notNull(),
    policyVersion: integer('policy_version').notNull(),
    idempotencyKey: text('idempotency_key').notNull(),
    bindingId: text('binding_id').notNull(),
    incarnationId: text('incarnation_id').notNull(),
    manifestHash: text('manifest_hash').notNull(),
    operationCount: integer('operation_count').notNull(),
    batchId: text('batch_id'),
    sequence: integer('sequence'),
    state: text('state').notNull(),
    interrupted: integer('interrupted').notNull().default(0),
    summaryDigest: text('summary_digest'),
    createdAt: integer('created_at').notNull(),
    updatedAt: integer('updated_at').notNull(),
  },
  (t) => [
    primaryKey({ columns: [t.workspaceId, t.batchKey] }),
    check('folder_sync_batch_origin', sql`${t.origin} IN ('approved', 'automatic')`),
    check('folder_sync_batch_operation_count_positive', sql`${t.operationCount} > 0`),
    check(
      'folder_sync_batch_state',
      sql`${t.state} IN ('intent', 'open', 'terminal', 'acknowledged')`,
    ),
    check('folder_sync_batch_interrupted_flag', sql`${t.interrupted} IN (0, 1)`),
  ],
);

export const folderSyncOperation = sqliteTable(
  'folder_sync_operation',
  {
    workspaceId: text('workspace_id').notNull(),
    batchKey: text('batch_key').notNull(),
    position: integer('position').notNull(),
    operationId: text('operation_id').notNull(),
    kind: text('kind').notNull(),
    descriptor: text('descriptor').notNull(),
    operationHash: text('operation_hash').notNull(),
    sourcePath: text('source_path'),
    remote: text('remote').notNull().default('unsent'),
    attempted: integer('attempted').notNull().default(0),
    receipt: text('receipt'),
    refusalReason: text('refusal_reason'),
    uploadId: text('upload_id'),
    uploadParts: integer('upload_parts'),
    uploadEtag: text('upload_etag'),
    localPhase: text('local_phase').notNull().default('pending'),
    updatedAt: integer('updated_at').notNull(),
  },
  (t) => [
    primaryKey({ columns: [t.workspaceId, t.batchKey, t.position] }),
    index('idx_folder_sync_operation_upload').on(t.workspaceId, t.uploadId),
    check(
      'folder_sync_operation_remote',
      sql`${t.remote} IN ('unsent', 'sent', 'applied', 'refused')`,
    ),
    check('folder_sync_operation_attempted_flag', sql`${t.attempted} IN (0, 1)`),
    check(
      'folder_sync_operation_local_phase',
      sql`${t.localPhase} IN ('pending', 'done', 'retained', 'not-required')`,
    ),
  ],
);
