import * as z from 'zod';
import { SlidePreviewDiagnosticSchema } from '../../../slide-preview-diagnostic.ts';
import { BrainPermissionSchema } from '../../brain-permissions.ts';
import { CapacityNoticeSchema } from '../../families/capacity.ts';
import { defineCause } from './define.ts';
import {
  AffectedFileSchema,
  STRANDED_ASSET_FIELDS,
  writeProgressFields,
} from './write-progress.ts';

const permission = BrainPermissionSchema.optional().meta({
  description: 'Permission required for this operation.',
});

const capacity = CapacityNoticeSchema.optional().meta({
  description:
    'Storage details and recommended action. Omitted when you can access only shared documents.',
});

const file = AffectedFileSchema.optional();

export const SKILL_LINK_REFUSALS = [
  'forked_copy',
  'name_taken',
  'outside_brain',
  'absolute_target',
  'loop',
  'into_own_ancestor',
  'kind_mismatch',
  'invalid_path',
  'parent_not_found',
  'reserved_path',
] as const;

export const BRAIN_CAUSES = {
  BRAIN_ACTION_SUPERSEDED: defineCause('BRAIN_ACTION_SUPERSEDED', {
    status: 403,
    retryable: false,
    summary:
      'Brain access changed while the request ran. Ask a brain Owner to confirm your access before retrying.',
    data: { permission, ...STRANDED_ASSET_FIELDS },
    legacyReason: 'superseded',
  }),
  BRAIN_ACTION_STALE: defineCause('BRAIN_ACTION_STALE', {
    status: 503,
    retryable: true,
    summary: 'Current brain access could not be confirmed. Retry after `Retry-After`.',
    data: { permission, ...STRANDED_ASSET_FIELDS },
    legacyReason: 'stale',
  }),
  DOCUMENT_SHARE_ONLY: defineCause('DOCUMENT_SHARE_ONLY', {
    status: 403,
    retryable: false,
    capability: true,
    summary:
      'A document share gives view access only. A brain Owner can give a workspace member a role that allows editing, commenting and sharing.',
    data: { permission, ...STRANDED_ASSET_FIELDS },
    legacyReason: 'permission',
  }),
  BRAIN_REOPENING: defineCause('BRAIN_REOPENING', {
    status: 409,
    retryable: true,
    capability: true,
    summary: 'The brain is reopening. Retry after `Retry-After`.',
    data: { permission, ...STRANDED_ASSET_FIELDS },
    legacyReason: 'permission',
  }),
  BRAIN_CREATION_FAILED: defineCause('BRAIN_CREATION_FAILED', {
    status: 409,
    retryable: false,
    capability: true,
    summary: 'The brain could not finish setting up, so it cannot be changed.',
    data: { permission, ...STRANDED_ASSET_FIELDS },
    legacyReason: 'permission',
  }),
  STORAGE_LIMIT_REACHED: defineCause('STORAGE_LIMIT_REACHED', {
    status: 507,
    retryable: false,
    capability: true,
    summary:
      'The workspace reached the storage its plan allows. Delete content or ask a workspace Owner to upgrade the plan.',
    data: {
      capacity,
      ...writeProgressFields(
        'committed',
        'assetPath',
        'strandedDocs',
        'rewrittenDocs',
        'removedDocs',
        'failedDoc',
      ),
    },
    legacyReason: 'storage_limit_reached',
  }),
  STORAGE_FULL: defineCause('STORAGE_FULL', {
    status: 507,
    retryable: false,
    summary: 'The brain is out of storage. Delete content to free space before retrying.',
    data: {
      capacity,
      ...writeProgressFields(
        'committed',
        'assetPath',
        'strandedDocs',
        'rewrittenDocs',
        'removedDocs',
        'failedDoc',
      ),
    },
    legacyReason: 'storage_full',
  }),
  STORAGE_QUOTA_EXCEEDED: defineCause('STORAGE_QUOTA_EXCEEDED', {
    status: 507,
    retryable: false,
    summary: 'The upload would take the brain past its asset storage quota.',
    data: {
      limitBytes: z
        .number()
        .int()
        .nonnegative()
        .meta({ description: 'Asset storage quota in bytes.' }),
      usedBytes: z
        .number()
        .int()
        .nonnegative()
        .meta({ description: 'Asset storage already used in bytes.' }),
      requestedBytes: z
        .number()
        .int()
        .nonnegative()
        .meta({ description: 'Bytes the upload asked to add.' }),
    },
    legacyReason: 'storage_quota_exceeded',
  }),
  STORAGE_ERROR: defineCause('STORAGE_ERROR', {
    status: 503,
    retryable: 'varies',
    summary:
      'A save or a later step failed. If `committed` is true, some or all changes took effect, so do not repeat the request.',
    data: writeProgressFields(
      'committed',
      'renamedPaths',
      'kept',
      'assetPath',
      'strandedDocs',
      'trashEntryIds',
      'moveState',
      'droppedLocations',
      'sourceState',
    ),
    legacyReason: 'storage_error',
  }),
  RESERVED_DOC_NAME: defineCause('RESERVED_DOC_NAME', {
    status: 400,
    retryable: false,
    summary:
      'The name is reserved for the brain, built-in skills or credential files and folders such as `.env` and `.ssh`. Choose another name.',
    data: writeProgressFields('moveState', 'droppedLocations'),
    legacyReason: 'reserved_name',
  }),
  SLIDE_SOURCE_REFUSED: defineCause('SLIDE_SOURCE_REFUSED', {
    status: 400,
    retryable: false,
    summary: 'The slide preview cannot show this deck. `diagnostic` says why.',
    data: {
      diagnostic: SlidePreviewDiagnosticSchema.meta({
        description: 'Why the deck cannot be previewed and where to look.',
      }),
    },
    legacyReason: 'slide_source_refused',
  }),
  FRONTMATTER_MALFORMED: defineCause('FRONTMATTER_MALFORMED', {
    status: 400,
    retryable: false,
    summary: 'The frontmatter could not be read or the change to it was invalid.',
    data: writeProgressFields(
      'assetPath',
      'strandedDocs',
      'rewrittenDocs',
      'removedDocs',
      'failedDoc',
    ),
    legacyReason: 'invalid_frontmatter',
  }),
  FRONTMATTER_EDIT_NOT_SUPPORTED: defineCause('FRONTMATTER_EDIT_NOT_SUPPORTED', {
    status: 400,
    retryable: false,
    summary:
      'The only match is in the frontmatter, or the replacement would add frontmatter. Change properties with `brains_documents_content_frontmatter_patch`.',
    legacyReason: 'invalid_request',
  }),
  DOCUMENT_TYPE_UNSUPPORTED: defineCause('DOCUMENT_TYPE_UNSUPPORTED', {
    status: 400,
    retryable: false,
    summary: 'The brain stores this file type as an asset. Upload it as an asset instead.',
    legacyReason: 'invalid_request',
  }),
  RENAME_TOO_MANY_DOCUMENTS: defineCause('RENAME_TOO_MANY_DOCUMENTS', {
    status: 409,
    retryable: false,
    summary:
      'Too many documents may link to the item to rewrite their links in one change. Retrying will not move it.',
    legacyReason: 'too_many_linking_documents',
  }),
  LINKS_NOT_READY: defineCause('LINKS_NOT_READY', {
    status: 503,
    retryable: true,
    summary: 'The link index is still updating, so nothing moved. Retry after `Retry-After`.',
    data: writeProgressFields('committed'),
    legacyReason: 'links_not_ready',
  }),
  URL_NOT_ALLOWED: defineCause('URL_NOT_ALLOWED', {
    status: 400,
    retryable: false,
    summary: 'The brain cannot fetch this URL.',
    legacyReason: 'url_not_allowed',
  }),
  STORE_REFUSED: defineCause('STORE_REFUSED', {
    status: 409,
    retryable: false,
    summary:
      'The server could not save the change. The message says why. Fix the cause before retrying.',
    data: { file, ...writeProgressFields('rewrittenDocs', 'removedDocs', 'failedDoc') },
    legacyReason: 'refused',
  }),
  DOC_ALREADY_EXISTS: defineCause('DOC_ALREADY_EXISTS', {
    status: 409,
    retryable: false,
    summary: 'Something already exists at the target path.',
    data: {
      linkRefusal: z.enum(SKILL_LINK_REFUSALS).optional().meta({
        description:
          'Why the link failed: `forked_copy` (an edited copy was kept), `name_taken`, `outside_brain` or `absolute_target` (target outside the brain), `loop` or `into_own_ancestor` (a cycle), `kind_mismatch` (types differ), or `invalid_path`, `parent_not_found` or `reserved_path` (destination unavailable).',
      }),
      ...writeProgressFields(
        'moveState',
        'droppedLocations',
        'sourceState',
        'detail',
        'retentionLedger',
      ),
    },
    legacyReason: 'already_exists',
  }),
  NAME_COLLISION: defineCause('NAME_COLLISION', {
    status: 409,
    retryable: false,
    summary:
      'The name differs from an existing path only in case or Unicode form, or a text document already uses the requested Markdown document name.',
    data: {
      clashesWith: z.string().optional().meta({
        description: 'Existing path that differs only by case or Unicode form.',
      }),
    },
    legacyReason: 'name_collision',
  }),
  NOT_A_FOLDER: defineCause('NOT_A_FOLDER', {
    status: 409,
    retryable: false,
    summary: 'A file or pending upload occupies a parent folder path. Choose another folder.',
    legacyReason: 'not_a_folder',
  }),
  PARENT_DELETED: defineCause('PARENT_DELETED', {
    status: 409,
    retryable: false,
    summary:
      'The parent folder was deleted. Restore it first if this server cannot restore it with the item.',
    legacyReason: 'parent_deleted',
  }),
  TRASH_ENTRY_STALE: defineCause('TRASH_ENTRY_STALE', {
    status: 409,
    retryable: false,
    summary: 'The item was restored or deleted again. This trash entry can no longer restore it.',
    legacyReason: 'trash_entry_stale',
  }),
  DOC_IN_CONFLICT: defineCause('DOC_IN_CONFLICT', {
    status: 409,
    retryable: false,
    summary:
      'The file isn’t valid UTF-8, belongs to a different document or has a local conflict that blocks the change. Check `committed` to see if the change took effect.',
    data: { file, ...writeProgressFields('committed', 'assetPath', 'strandedDocs') },
    legacyReason: 'in_conflict',
  }),
  DOC_HAS_NO_HISTORY: defineCause('DOC_HAS_NO_HISTORY', {
    status: 409,
    retryable: false,
    summary: 'This path has no document history.',
    legacyReason: 'no_history',
  }),
  GIT_OPERATION_IN_PROGRESS: defineCause('GIT_OPERATION_IN_PROGRESS', {
    status: 409,
    retryable: 'varies',
    summary:
      'Git is updating the folder, needs attention or is on another branch than folder sync. Without `Retry-After`, finish or abort the Git operation or align the branches.',
    data: writeProgressFields('committed'),
    legacyReason: 'git_operation',
  }),
  ASSET_UPLOADING: defineCause('ASSET_UPLOADING', {
    status: 409,
    retryable: true,
    summary: 'The asset is still uploading. Retry after `Retry-After`.',
    legacyReason: 'uploading',
  }),
  CONCURRENT_OVERWRITE_REFUSED: defineCause('CONCURRENT_OVERWRITE_REFUSED', {
    status: 409,
    retryable: 'varies',
    summary: 'The content changed since it was read. Read it again, then retry.',
    data: {
      file,
      ...writeProgressFields(
        'assetPath',
        'strandedDocs',
        'rewrittenDocs',
        'removedDocs',
        'failedDoc',
        'moveState',
        'droppedLocations',
      ),
    },
    legacyReason: 'conflict',
  }),
  NOT_IMPLEMENTED: defineCause('NOT_IMPLEMENTED', {
    status: 501,
    retryable: false,
    summary: 'This server or brain does not support the operation. Retrying does not help.',
    data: {
      operations: z.array(z.string()).optional().meta({
        description:
          'Requested operations this server cannot run, when it names them. An empty list means it runs none of the operations the family offers.',
      }),
    },
    legacyReason: 'not_supported',
  }),
  REGISTRY_UNREACHABLE: defineCause('REGISTRY_UNREACHABLE', {
    status: 503,
    retryable: true,
    summary: 'The skill registry could not be reached or read. Retry after `Retry-After`.',
    legacyReason: 'registry_unreachable',
  }),
  STALE_EXTERNAL_WRITE: defineCause('STALE_EXTERNAL_WRITE', {
    status: 409,
    retryable: false,
    summary:
      'Another app restored an older file. The edit is in the live document only. Resolve the conflict, reread the document and apply any missing changes.',
    data: { file },
    legacyReason: 'stale_write',
  }),
  DOC_REMOVED: defineCause('DOC_REMOVED', {
    status: 409,
    retryable: false,
    summary:
      'The edit is in the live document, but the file moved, changed names or was deleted. The message says where the content is.',
    data: { file },
    legacyReason: 'document_removed',
  }),
  CONFIG_NOT_WRITABLE: defineCause('CONFIG_NOT_WRITABLE', {
    status: 409,
    retryable: false,
    summary:
      'OpenKnowledge cannot update this configuration file, such as one holding executable code. Edit it by hand.',
    data: { file },
    legacyReason: 'config_not_writable',
  }),
  OUTSIDE_BRAIN: defineCause('OUTSIDE_BRAIN', {
    status: 403,
    retryable: false,
    summary:
      'The path is outside this server’s scope, for example in a nested brain. No changes were applied.',
    legacyReason: 'out_of_scope',
  }),
  PATH_ESCAPE: defineCause('PATH_ESCAPE', {
    status: 400,
    retryable: false,
    summary: 'The path leaves the brain or follows a symlink out of it.',
    legacyReason: 'invalid_request',
  }),
  HISTORY_UNAVAILABLE: defineCause('HISTORY_UNAVAILABLE', {
    status: 503,
    retryable: 'varies',
    summary:
      'Version history is not available. Retry only when `Retry-After` is present. Without it, this server keeps no history.',
    legacyReason: 'history_unavailable',
  }),
  VERSION_UNREADABLE: defineCause('VERSION_UNREADABLE', {
    status: 410,
    retryable: false,
    summary: 'The version can no longer be read.',
    legacyReason: null,
  }),
  TOO_MANY_AGENT_SESSIONS: defineCause('TOO_MANY_AGENT_SESSIONS', {
    status: 503,
    retryable: true,
    summary:
      'The server is at its agent session limit, so nothing was written. Retry after `Retry-After`.',
    data: writeProgressFields(
      'committed',
      'assetPath',
      'strandedDocs',
      'rewrittenDocs',
      'removedDocs',
      'failedDoc',
    ),
    legacyReason: 'busy',
  }),
  SEVERAL_MATCHES: defineCause('SEVERAL_MATCHES', {
    status: 409,
    retryable: false,
    summary:
      'The text matches more than once and the document is unchanged. Specify `occurrence` to choose one.',
    data: {
      matchCount: z.number().int().min(2).meta({
        description: 'Number of non-overlapping matches.',
      }),
      lines: z.array(z.number().int().positive()).max(100).meta({
        description:
          'Starting line of each of the first 100 matches in document order. Line numbers start at 1 and include frontmatter. A line can appear more than once.',
      }),
      etag: z.string().meta({ description: 'ETag of the document that was searched.' }),
    },
    legacyReason: 'several_matches',
  }),
  NO_ACTIVE_SESSION: defineCause('NO_ACTIVE_SESSION', {
    status: 404,
    retryable: false,
    summary:
      'This session has no edit history on the document to undo. Send the `sessionId` from an edit response for this document, or restore a saved version.',
    legacyReason: null,
  }),
  TARGET_NOT_FOUND: defineCause('TARGET_NOT_FOUND', {
    status: 404,
    retryable: false,
    summary: 'The text to edit is not in the document. Read the document again before retrying.',
    legacyReason: null,
  }),
  NOT_AUTHOR: defineCause('NOT_AUTHOR', {
    status: 403,
    retryable: false,
    summary: 'Someone else owns the comment thread or message.',
    legacyReason: 'not_author',
  }),
  COMMENT_PASSAGE_NOT_FOUND: defineCause('COMMENT_PASSAGE_NOT_FOUND', {
    status: 400,
    retryable: false,
    summary:
      'The quoted passage is not in the document exactly once. Add nearby `prefix` or `suffix` text if it appears more than once.',
    legacyReason: 'invalid_request',
  }),
  LAST_MESSAGE_NOT_DELETABLE: defineCause('LAST_MESSAGE_NOT_DELETABLE', {
    status: 409,
    retryable: false,
    summary: 'A thread keeps at least one message. Delete the thread instead.',
    legacyReason: 'invalid_request',
  }),
  SHARING_CONFLICT: defineCause('SHARING_CONFLICT', {
    status: 409,
    retryable: false,
    summary: 'The request conflicts with the document’s current sharing settings.',
    legacyReason: 'sharing_conflict',
  }),
  CURSOR_STALE: defineCause('CURSOR_STALE', {
    status: 409,
    retryable: false,
    summary:
      'The list changed since the cursor was issued. Discard it and restart from the first page.',
    legacyReason: 'cursor_stale',
  }),
  CURSOR_MISMATCH: defineCause('CURSOR_MISMATCH', {
    status: 400,
    retryable: false,
    summary:
      'The cursor no longer matches the filters, sort order or grouping. Reuse the ones it was issued for, or restart from the first page.',
    legacyReason: 'cursor_mismatch',
  }),
  UNSUPPORTED_SORT: defineCause('UNSUPPORTED_SORT', {
    status: 400,
    retryable: false,
    summary: 'The list cannot sort that way. Send one of the values in `allowed`.',
    data: {
      field: z.enum(['sortBy', 'sortOrder']).meta({
        description: 'The sort parameter that was refused.',
      }),
      allowed: z.array(z.string()).min(1).meta({
        description: 'The values the refused parameter takes on this list.',
      }),
    },
    legacyReason: 'unsupported_sort',
  }),
  LISTING_CHANGED: defineCause('LISTING_CHANGED', {
    status: 412,
    retryable: false,
    summary:
      'The listing changed while you paged through it. Discard partial results and restart from the first page.',
    legacyReason: 'listing_changed',
  }),
} as const;

export const BRAIN_ACCESS_CAUSE_CODES = [
  'INSUFFICIENT_ROLE',
  'WORKSPACE_READ_ONLY',
  'DOCUMENT_SHARE_ONLY',
  'BRAIN_SETTING_UP',
  'BRAIN_REOPENING',
  'BRAIN_CREATION_FAILED',
  'STORAGE_LIMIT_REACHED',
  'BRAIN_ACTION_SUPERSEDED',
  'BRAIN_ACTION_STALE',
] as const;
