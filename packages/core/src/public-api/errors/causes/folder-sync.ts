import * as z from 'zod';
import { UploadListingStateSchema } from '../../../schemas/api/upload-state.ts';
import { FolderSyncPauseSchema } from '../../../schemas/folder-sync.ts';
import {
  FOLDER_SYNC_LIMITS,
  FolderSyncBatchIdSchema,
  FolderSyncClientIdSchema,
  FolderSyncServerIncarnationIdSchema,
} from '../../folder-sync-ids.ts';
import { SEARCH_BUDGET_REASONS } from '../../search-refused.ts';
import { defineCause } from './define.ts';

const STAGED_MANIFEST_MIB = FOLDER_SYNC_LIMITS.stagedManifestBytes / (1024 * 1024);

export const FOLDER_SYNC_MANIFEST_RULES = [
  'duplicate_operation',
  'unknown_dependency',
  'duplicate_dependency',
  'dependency_cycle',
  'forward_dependency',
  'undeclared_predecessor',
  'predecessor_not_producer',
  'stale_guard',
  'overlapping_writes',
  'duplicate_guard',
  'path_mismatch',
  'item_kind_mismatch',
  'folder_not_ancestor',
  'missing_parent_guard',
] as const;

export const FOLDER_SYNC_UNAVAILABLE_CAUSES = [
  'busy',
  'dirty',
  'recovery_required',
  'resident_changed',
  'storage',
  'references',
] as const;

const NothingAppliedSchema = z.literal(false).meta({ description: 'Nothing was applied.' });

const RetryAfterSecondsSchema = z.number().int().positive().meta({
  description:
    'Seconds to wait before retrying. Matches `Retry-After`. The index may still be busy after this delay.',
});

export const FOLDER_SYNC_CAUSES = {
  UPGRADE_REQUIRED: defineCause('UPGRADE_REQUIRED', {
    status: 409,
    retryable: false,
    summary:
      'Update this folder sync client before it makes this change: it sent no folder sync protocol or binding identity this server accepts. Nothing was applied.',
    data: {
      folderSyncRefusal: z
        .enum([
          'protocol_missing',
          'protocol_unsupported',
          'binding_missing',
          'binding_malformed',
          'evidence_missing',
        ])
        .meta({
          description:
            'What the client is missing: a supported protocol (`protocol_missing` or `protocol_unsupported`), a valid `openknowledge-folder-sync-binding` header (`binding_missing` or `binding_malformed`), or evidence of which connection sent the request (`evidence_missing`).',
        }),
      committed: NothingAppliedSchema,
      reason: z.literal('upgrade_required').meta({
        description:
          'Always `upgrade_required`. Kept for folder sync clients released before error codes named causes, which read it to ask for an update.',
      }),
    },
    legacyReason: 'upgrade_required',
  }),
  FOLDER_SYNC_BINDING_NOT_CURRENT: defineCause('FOLDER_SYNC_BINDING_NOT_CURRENT', {
    status: 409,
    retryable: false,
    summary:
      'The named folder sync binding is not your current binding for this brain: it was replaced, revoked or never registered. Nothing was applied. Register the folder again or use its replacement.',
    data: {
      folderSyncRefusal: z
        .enum(['binding_not_found', 'binding_revoked', 'stale_incarnation'])
        .meta({
          description:
            'Why the binding is not current: the account has no such binding (`binding_not_found`), it was replaced (`binding_revoked`) or its version is outdated (`stale_incarnation`).',
        }),
      committed: NothingAppliedSchema,
    },
    legacyReason: 'binding_not_current',
  }),
  FOLDER_SYNC_OPERATION_REQUIRED: defineCause('FOLDER_SYNC_OPERATION_REQUIRED', {
    status: 409,
    retryable: false,
    summary:
      'A current folder sync client makes this change only through a folder sync operation. Nothing was applied. Register it as an operation of a batch instead.',
    data: {
      folderSyncRefusal: z.literal('operation_required').meta({
        description: 'Always `operation_required`.',
      }),
      committed: NothingAppliedSchema,
    },
    legacyReason: 'operation_required',
  }),
  FOLDER_SYNC_IDENTITY_REQUIRED: defineCause('FOLDER_SYNC_IDENTITY_REQUIRED', {
    status: 409,
    retryable: false,
    summary:
      'Only the OpenKnowledge folder sync client with the current binding can make this change. Nothing was applied.',
    data: { committed: NothingAppliedSchema },
    legacyReason: 'folder_sync_identity_required',
  }),
  FOLDER_SYNC_MANIFEST_INVALID: defineCause('FOLDER_SYNC_MANIFEST_INVALID', {
    status: 400,
    retryable: false,
    summary:
      'The batch manifest breaks the folder sync rules. Correct the errors in `problems` and rebuild the manifest.',
    data: {
      problems: z
        .array(
          z
            .object({
              rule: z
                .enum(FOLDER_SYNC_MANIFEST_RULES)
                .meta({ description: 'Manifest rule that failed.' }),
              operationId: FolderSyncClientIdSchema.optional().meta({
                description: 'ID of the affected operation, if known.',
              }),
              detail: z.string().meta({ description: 'Explanation of the validation error.' }),
            })
            .meta({ description: 'One manifest validation error.' }),
        )
        .max(FOLDER_SYNC_LIMITS.manifestProblems)
        .meta({
          description:
            'Manifest validation errors found. Past the maximum, only the first ones found are listed.',
        }),
    },
    legacyReason: 'invalid_manifest',
  }),
  FOLDER_SYNC_OPERATION_MISMATCH: defineCause('FOLDER_SYNC_OPERATION_MISMATCH', {
    status: 409,
    retryable: false,
    summary: 'The operation hash differs from the registered hash. Resend the original operation.',
    legacyReason: 'operation_mismatch',
  }),
  CONTENT_MISMATCH: defineCause('CONTENT_MISMATCH', {
    status: 400,
    retryable: false,
    summary:
      'The content differs from its registered or declared digest or length, or the operation takes no content. Send only the registered content.',
    legacyReason: 'content_mismatch',
  }),
  FOLDER_SYNC_DEPENDENCY_PENDING: defineCause('FOLDER_SYNC_DEPENDENCY_PENDING', {
    status: 409,
    retryable: 'varies',
    summary:
      'An operation in `dependsOn` is not applied yet. Without `Retry-After`, one is `refused`: seal the batch and review the remaining changes for a new batch.',
    legacyReason: 'dependency_pending',
  }),
  FOLDER_SYNC_DETAILS_COMPACTED: defineCause('FOLDER_SYNC_DETAILS_COMPACTED', {
    status: 409,
    retryable: false,
    summary: 'The batch was acknowledged. Its operation details are gone and it cannot run again.',
    legacyReason: 'terminal_details_compacted',
  }),
  FOLDER_SYNC_BINDING_REVOKED: defineCause('FOLDER_SYNC_BINDING_REVOKED', {
    status: 409,
    retryable: false,
    summary: 'This binding was replaced. Use the replacement or register the folder again.',
    legacyReason: 'binding_revoked',
  }),
  FOLDER_SYNC_STALE_INCARNATION: defineCause('FOLDER_SYNC_STALE_INCARNATION', {
    status: 409,
    retryable: false,
    summary: 'Your binding version is out of date. Use the current `incarnationId`.',
    data: {
      incarnationId: FolderSyncServerIncarnationIdSchema.optional().meta({
        description: 'Current binding version, when the server knows it.',
      }),
    },
    legacyReason: 'stale_incarnation',
  }),
  FOLDER_SYNC_BATCH_ACTIVE: defineCause('FOLDER_SYNC_BATCH_ACTIVE', {
    status: 409,
    retryable: false,
    summary:
      'Another batch of this binding is still open. Finish or seal the batch identified by `activeBatchId` first.',
    data: {
      activeBatchId: FolderSyncBatchIdSchema.meta({ description: 'ID of the open batch.' }),
    },
    legacyReason: 'batch_active',
  }),
  FOLDER_SYNC_MANIFEST_MISMATCH: defineCause('FOLDER_SYNC_MANIFEST_MISMATCH', {
    status: 409,
    retryable: false,
    summary: 'The manifest hash differs from the batch’s hash. Check the batch.',
    legacyReason: 'manifest_mismatch',
  }),
  FOLDER_SYNC_SUMMARY_MISMATCH: defineCause('FOLDER_SYNC_SUMMARY_MISMATCH', {
    status: 409,
    retryable: false,
    summary:
      'The digest differs from the batch summary. Read the batch and send its `summaryDigest`.',
    legacyReason: 'summary_mismatch',
  }),
  FOLDER_SYNC_BATCH_NOT_TERMINAL: defineCause('FOLDER_SYNC_BATCH_NOT_TERMINAL', {
    status: 409,
    retryable: true,
    summary: 'An operation of the batch is still pending. Finish the batch or seal it, then retry.',
    legacyReason: 'batch_not_terminal',
  }),
  FOLDER_SYNC_REPLACEMENT_CONFLICT: defineCause('FOLDER_SYNC_REPLACEMENT_CONFLICT', {
    status: 409,
    retryable: false,
    summary: 'A different replacement exists or the new binding is in use. Check the binding.',
    legacyReason: 'replacement_conflict',
  }),
  FOLDER_SYNC_UNAVAILABLE: defineCause('FOLDER_SYNC_UNAVAILABLE', {
    status: 503,
    retryable: true,
    summary:
      'Folder sync could not finish the request now, and the change may already have taken effect. Check `cause`, then read the status or retry the same request after `Retry-After`.',
    data: {
      cause: z.enum(FOLDER_SYNC_UNAVAILABLE_CAUSES).meta({
        description:
          'Why folder sync is unavailable; retry with the same binding, batch, operation and hash: `busy` or `dirty` (edits saving), `recovery_required` (an edit recovering), `resident_changed` (document reloaded), `storage` (storage unavailable) or `references` (rename links not all found).',
      }),
    },
    legacyReason: 'unavailable',
  }),
  FOLDER_SYNC_BATCH_STAGING: defineCause('FOLDER_SYNC_BATCH_STAGING', {
    status: 409,
    retryable: false,
    summary:
      'The server is still receiving pages. Finalize the batch before running or acknowledging it.',
    legacyReason: 'batch_staging',
  }),
  FOLDER_SYNC_PAGE_OUT_OF_ORDER: defineCause('FOLDER_SYNC_PAGE_OUT_OF_ORDER', {
    status: 409,
    retryable: false,
    summary:
      'A page is missing or the page exceeds the declared operation count. Check the count and send pages in order.',
    legacyReason: 'page_out_of_order',
  }),
  FOLDER_SYNC_PAGE_CONFLICT: defineCause('FOLDER_SYNC_PAGE_CONFLICT', {
    status: 409,
    retryable: false,
    summary: 'The server already stored a different set of operations at this page index.',
    legacyReason: 'page_conflict',
  }),
  FOLDER_SYNC_MANIFEST_INCOMPLETE: defineCause('FOLDER_SYNC_MANIFEST_INCOMPLETE', {
    status: 409,
    retryable: true,
    summary: 'The manifest is incomplete. Send the missing pages, then finalize again.',
    legacyReason: 'manifest_incomplete',
  }),
  ASSET_NOT_READY: defineCause('ASSET_NOT_READY', {
    status: 409,
    retryable: 'varies',
    summary:
      'The upload has not finished. While parts can still arrive, send the remaining parts and retry after `Retry-After`; an upload that ended must be uploaded again.',
    data: {
      state: UploadListingStateSchema.optional().meta({
        description:
          '`uploading` while parts can still arrive, or `incomplete` when the upload ended before it finished.',
      }),
    },
    legacyReason: 'upload_incomplete',
  }),
  FOLDER_SYNC_BATCH_CLOSED: defineCause('FOLDER_SYNC_BATCH_CLOSED', {
    status: 409,
    retryable: false,
    summary: 'The batch was sealed before finalization. Register the changes in a new batch.',
    legacyReason: 'batch_closed',
  }),
  FOLDER_SYNC_MANIFEST_TOO_LARGE: defineCause('FOLDER_SYNC_MANIFEST_TOO_LARGE', {
    status: 409,
    retryable: false,
    summary: `The page would exceed the ${STAGED_MANIFEST_MIB} MiB limit, so the server did not store it. See \`brains_folderSync_batches_pages_add\` for size calculation. Seal the batch and use smaller batches.`,
    legacyReason: 'manifest_too_large',
  }),
  FOLDER_SYNC_BLOCKED_BY_GIT: defineCause('FOLDER_SYNC_BLOCKED_BY_GIT', {
    status: 409,
    retryable: false,
    summary:
      'Git prevents branch selection, for example during a merge or with a detached HEAD. No changes were applied.',
    data: {
      pauses: z.array(FolderSyncPauseSchema).meta({
        description: 'What has to be ended in Git before the brain can switch.',
      }),
      description: z.string().meta({ description: 'The reasons as one English sentence.' }),
    },
    legacyReason: 'blocked_by_git',
  }),
  FOLDER_SYNC_NOT_CHECKED_OUT: defineCause('FOLDER_SYNC_NOT_CHECKED_OUT', {
    status: 409,
    retryable: false,
    summary: 'A repository switched branches. No changes were applied.',
    data: {
      branch: z.string().min(1).meta({
        description: 'A branch the request expected that is no longer checked out.',
      }),
      checkedOutBranches: z.array(z.string().min(1).nullable()).meta({
        description:
          'Current branch for each repository, sorted by path. A `null` value means no branch is checked out.',
      }),
    },
    legacyReason: 'not_checked_out',
  }),
  SEARCH_TOO_BROAD: defineCause('SEARCH_TOO_BROAD', {
    status: 400,
    retryable: false,
    summary: 'The search query exceeds a search limit. Narrow the query before retrying.',
    data: {
      limit: z.enum(SEARCH_BUDGET_REASONS).optional().meta({
        description:
          'Which limit the query exceeded; narrow the query for any value, unknown or absent included. `work_cap`: use whole words and fewer fragments or exclusions. `terms` or `length`: shorten it. `fuzzy`: use a more specific word. `sql_size`: simplify it.',
      }),
    },
    legacyReason: (data) => (typeof data.limit === 'string' ? data.limit : null),
  }),
  DERIVED_INDEX_BUILDING: defineCause('DERIVED_INDEX_BUILDING', {
    status: 503,
    retryable: true,
    summary:
      'The search or link index is still building. Wait `retryAfterSeconds` before retrying. A large index can take several minutes to build.',
    data: { retryAfterSeconds: RetryAfterSecondsSchema },
    legacyReason: 'index_building',
  }),
  DERIVED_INDEX_UNAVAILABLE: defineCause('DERIVED_INDEX_UNAVAILABLE', {
    status: 503,
    retryable: true,
    summary: 'The search index failed temporarily. Wait `retryAfterSeconds` before retrying.',
    data: { retryAfterSeconds: RetryAfterSecondsSchema },
    legacyReason: 'transient',
  }),
  DERIVED_INDEX_PAUSED: defineCause('DERIVED_INDEX_PAUSED', {
    status: 503,
    retryable: false,
    summary:
      'Search index updates have paused or failed repeatedly. Recovery can take time or require operator help.',
    legacyReason: 'index_paused',
  }),
  FEATURE_DISABLED: defineCause('FEATURE_DISABLED', {
    status: 503,
    retryable: false,
    summary: 'The feature is turned off on this server. Ask an operator to enable it.',
    legacyReason: 'disabled',
  }),
} as const;
