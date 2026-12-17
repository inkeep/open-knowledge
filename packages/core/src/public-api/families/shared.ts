import * as z from 'zod';
import { LOCAL_BRAIN_ALIAS } from '../../public-api-values.ts';
import { IdempotencyKeySchema, ResourceIdSchemas } from '../../resource-ids.ts';
import type { ProblemType } from '../../schemas/api/_envelope.ts';
import { summaryField } from '../../schemas/api/_shared.ts';
import { URL_PATH_SAFE_VERSION_RE } from '../../schemas/api/version-id.ts';
import { refuseRepeatedEntries } from '../../schemas/collection-changes.ts';
import { createDocuments, editBrain, uploadFiles } from '../brain/actions.ts';
import { BrainAuthorizationRefusalSchema } from '../brain-content-schemas.ts';
import {
  OPERATION_REFUSAL_REASON_DESCRIPTION,
  REFUSAL_PROBLEM_TYPE,
  RefusalProblemTypeSchema,
  RetryableSchema,
} from '../brain-request-refusal.ts';
import { StorageRefusalReasonsSchema } from '../capabilities.ts';
import { BRAIN_ACCESS_CAUSES } from '../errors/causes/brain-access.ts';
import { FOLDER_SYNC_ADMISSION_CAUSES } from '../errors/causes/folder-sync-admission.ts';
import { causes } from '../errors/causes/index.ts';
import {
  AssetPathSchema,
  RenamedPathsSchema,
  StrandedDocsSchema,
} from '../errors/causes/write-progress.ts';
import { FOLDER_SYNC_WIRE_REFUSALS } from '../folder-sync-refusals.ts';
import { brainAction, brainActionsLimitedByWrite, brainRelationAction } from '../permission.ts';
import { idFormsDescription, STABLE_DOCUMENT_ID_DESCRIPTION } from '../resource-id-descriptions.ts';
import { BrainIdSchema, NotFoundResourceSchema } from '../schemas.ts';
import { StorageFullCapacitySchema } from './capacity.ts';
import { StillMovingRefusalSchema } from './still-moving.ts';

export const BrainApiIdSchema = BrainIdSchema.meta({
  description: `Cloud requests accept a brain ID only. ${idFormsDescription('brain')} To use an ID or alias for either segment, use \`/v1/workspaces/{workspaceId}/brains/{brainId}\`. Local servers accept only their own brain ID or \`${LOCAL_BRAIN_ALIAS}\`.`,
});

export const brainBase = '/v1/brains/{brainId}';

export const brainRef = { brainId: BrainApiIdSchema };

export const documentBase = `${brainBase}/documents`;

export const BrainPathSchema = z
  .string()
  .min(1)
  .max(4096)
  .meta({ description: 'Brain-relative path.' });

export const DocumentPathSchema = z.string().min(1).max(4096).meta({
  description:
    'Path relative to the brain, including the file extension. Use `guides/setup.md`, `notes/plan.mdx` or `config.yaml`. Paths must match exactly.',
});

export const documentIdBase = `${documentBase}/{documentId}`;

export const documentIdRef = {
  ...brainRef,
  documentId: ResourceIdSchemas.document.meta({
    description: `${STABLE_DOCUMENT_ID_DESCRIPTION} Look up a path with \`brains_documents_lookup\` to get \`id\` or \`brains_documents_content_lookup\` to get \`document.id\`.`,
  }),
};

export const DocumentVersionParamSchema = z.string().regex(URL_PATH_SAFE_VERSION_RE).meta({
  description: 'Version ID from the document history or an `exec` read.',
});

export const memberReadPermission =
  'Cloud requests require active workspace membership and access to the brain. Local requests need no credentials.';

export const brainReadPermission = {
  requires: brainRelationAction('can_view'),
  text: 'Cloud requests require `can_view` on the brain. Local requests need no credentials.',
} as const;

export const brainEditAction = brainAction(
  editBrain,
  'OpenKnowledge credits the change to you by default. Local requests need no credentials.',
);

export const skillFilesAction = brainActionsLimitedByWrite(
  [createDocuments, uploadFiles],
  'Adding `SKILL.md` or another text file requires `createDocument`. Adding other files requires `upload`. These requirements don’t apply when editing existing files. OpenKnowledge credits the change to you. Local requests need no credentials.',
);

export const notServedLocally = 'Unavailable on local servers.';

export const cloudBrainReadPermission = {
  requires: brainRelationAction('can_view'),
  text: `Requires \`can_view\` on the brain. ${notServedLocally}`,
} as const;

export const cloudProjectEditPermission = {
  requires: brainRelationAction('can_edit'),
  text: `Requires \`can_edit\` on the brain. ${notServedLocally}`,
} as const;

export function refuseOverlappingFrontmatterChanges(
  changes: {
    readonly set?: Readonly<Record<string, unknown>> | undefined;
    readonly remove?: readonly string[] | undefined;
    readonly listChanges?: Readonly<Record<string, unknown>> | undefined;
  },
  context: z.RefinementCtx,
): void {
  const { set, remove, listChanges } = changes;
  if (set === undefined && remove === undefined && listChanges === undefined)
    context.addIssue({ code: 'custom', message: 'Send set, remove, listChanges or a mix of them' });
  if (listChanges !== undefined && Object.keys(listChanges).length === 0)
    context.addIssue({
      code: 'custom',
      path: ['listChanges'],
      message: 'Name at least one property in listChanges',
    });
  refuseRepeatedEntries(
    context,
    'property',
    ['set', Object.keys(set ?? {})],
    ['remove', remove ?? []],
  );
  for (const [field, keys] of [
    ['set', Object.keys(set ?? {})],
    ['remove', remove ?? []],
  ] as const)
    for (const key of keys)
      if (listChanges !== undefined && Object.hasOwn(listChanges, key))
        context.addIssue({
          code: 'custom',
          path: ['listChanges', key],
          message: `${key} is named in both ${field} and listChanges; name each property once`,
        });
}

export const changeSummary = summaryField.meta({
  description: 'Short description of the change, shown in the brain history.',
});

export const fileChangeIdempotencyKey = IdempotencyKeySchema.optional().meta({
  description:
    'UUID for [retries](#tag/retries-and-removals). While the server retains the key, using it for a different request returns `409`. Without a key, each request runs separately.',
});

export const OPERATION_REFUSAL_REASONS = [
  'invalid_request',
  'reserved_name',
  'too_large',
  'invalid_frontmatter',
  'too_many_linking_documents',
  'links_not_ready',
  'url_not_allowed',
  'refused',
  'already_exists',
  'name_collision',
  'not_a_folder',
  'parent_deleted',
  'trash_entry_stale',
  'in_conflict',
  'no_history',
  'busy',
  'git_operation',
  'uploading',
  'conflict',
  'not_supported',
  'storage_error',
  'registry_unreachable',
  'unavailable',
  'storage_full',
  'storage_limit_reached',
  'upgrade_required',
  'binding_not_current',
  'operation_required',
  'folder_sync_identity_required',
] as const;

export type OperationRefusalReason = (typeof OPERATION_REFUSAL_REASONS)[number];

type ProblemSlug = ProblemType extends `urn:openknowledge:error:${infer Slug}` ? Slug : never;

export const OPERATION_REFUSAL_PROBLEM_TYPES = {
  invalid_request: 'invalid-request',
  reserved_name: 'reserved-doc-name',
  too_large: 'payload-too-large',
  invalid_frontmatter: 'frontmatter-malformed',
  too_many_linking_documents: 'rename-too-many-documents',
  links_not_ready: 'links-not-ready',
  url_not_allowed: 'url-not-allowed',
  refused: 'store-refused',
  already_exists: 'doc-already-exists',
  name_collision: 'name-collision',
  not_a_folder: 'not-a-folder',
  parent_deleted: 'parent-deleted',
  trash_entry_stale: 'trash-entry-stale',
  in_conflict: 'doc-in-conflict',
  no_history: 'doc-has-no-history',
  busy: 'concurrent-operation',
  git_operation: 'git-operation-in-progress',
  uploading: 'asset-uploading',
  conflict: 'concurrent-overwrite-refused',
  not_supported: 'not-implemented',
  storage_error: 'storage-error',
  registry_unreachable: 'registry-unreachable',
  unavailable: 'api-unavailable',
  storage_full: 'storage-full',
  storage_limit_reached: 'storage-limit-reached',
  upgrade_required: 'upgrade-required',
  binding_not_current: 'folder-sync-binding-not-current',
  operation_required: 'folder-sync-operation-required',
  folder_sync_identity_required: 'folder-sync-identity-required',
} as const satisfies Record<OperationRefusalReason, ProblemSlug>;

export function operationRefusalProblemType(reason: unknown): ProblemType | undefined {
  return typeof reason === 'string' && Object.hasOwn(OPERATION_REFUSAL_PROBLEM_TYPES, reason)
    ? `urn:openknowledge:error:${OPERATION_REFUSAL_PROBLEM_TYPES[reason as OperationRefusalReason]}`
    : undefined;
}

export const OPERATION_REFUSAL_REASONS_BY_SLUG: Readonly<Record<string, OperationRefusalReason>> =
  Object.fromEntries(
    (
      Object.entries(OPERATION_REFUSAL_PROBLEM_TYPES) as [OperationRefusalReason, ProblemSlug][]
    ).map(([reason, slug]) => [slug, reason]),
  );

export const PathMoveSchema = z.strictObject({
  fromPath: z.string().meta({ description: 'Original path relative to the brain.' }),
  toPath: z.string().meta({ description: 'Destination path relative to the brain.' }),
  kind: z
    .enum(['file', 'folder'])
    .meta({ description: 'Whether the moved path is a file or a folder.' }),
});

export { RenamedPathSchema } from '../errors/causes/write-progress.ts';

export {
  STILL_MOVING_ITEMS_LISTED,
  type StillMovingRefusal,
  StillMovingRefusalSchema,
} from './still-moving.ts';

export const OperationRefusalSchema = z
  .object({
    reason: z
      .enum(OPERATION_REFUSAL_REASONS)
      .meta({ description: OPERATION_REFUSAL_REASON_DESCRIPTION }),
    type: RefusalProblemTypeSchema.optional().meta({ description: REFUSAL_PROBLEM_TYPE }),
    committed: z.boolean().optional().meta({
      description:
        'If `true`, the server applied some or all of the changes before the error. Check which steps succeeded. Do not repeat the request. If `false`, no changes were applied.',
    }),
    retryable: RetryableSchema.optional(),
    reasons: StorageRefusalReasonsSchema.optional(),
    capacity: StorageFullCapacitySchema,
    trashEntryId: z.string().optional().meta({
      description:
        'ID of the trash entry containing the only copy of the asset after a failed delete. Use `brains_trash_restore` to recover it.',
    }),
    renamedPaths: RenamedPathsSchema.optional(),
    kept: z.array(z.string()).optional().meta({ description: 'Paths that kept their old name.' }),
    assetPath: z.string().optional().meta({ description: 'The asset that was being moved.' }),
    strandedDocs: z.array(z.string()).optional().meta({
      description:
        'Documents whose links now point to the asset’s intended destination even though the move failed.',
    }),
    stillMoving: StillMovingRefusalSchema.optional().meta({
      description:
        'Items still moving out of the local folder, their destinations and total count. For `busy`, wait for the moves to finish before deleting the folder again.',
    }),
    clashesWith: z.string().optional().meta({
      description:
        'Existing path that differs only by case or Unicode form. Returned for `name_collision`.',
    }),
    folderSyncRefusal: z.enum(FOLDER_SYNC_WIRE_REFUSALS).optional().meta({
      description:
        'Folder sync error details.\n\n- `upgrade_required` indicates a missing or unsupported protocol (`protocol_missing` or `protocol_unsupported`), a missing or invalid `openknowledge-folder-sync-binding` header (`binding_missing` or `binding_malformed`), or an unidentified connection (`evidence_missing`).\n- `binding_not_current` means the account’s binding is missing (`binding_not_found`), replaced (`binding_revoked`) or outdated (`stale_incarnation`).\n- `operation_required` means OpenKnowledge Desktop must sync this change from the connected folder instead of a direct request.',
    }),
  })
  .meta({
    id: 'OperationRefusal',
    description: 'Why the operation failed and what changed before it stopped.',
  });

export { InputValidationIssuesSchema } from '../input-validation-issues.ts';

const MissingResourceSchema = z
  .object({
    resource: z
      .enum([...NotFoundResourceSchema.shape.resource.options, 'asset'])
      .optional()
      .meta({
        description:
          'Identifies a missing document, asset or brain. A brain you can’t access also returns `brain`. If you only have access to a shared document, missing and unshared documents both return `brain`.',
      }),
  })
  .meta({ id: 'MissingResource', description: 'Which resource was not found.' });
export const notFoundError = { data: MissingResourceSchema.optional() };
export const OperationUnavailableSchema = z
  .union([OperationRefusalSchema, BrainAuthorizationRefusalSchema])
  .meta({
    id: 'OperationUnavailable',
    description: 'The service is unavailable or the brain access check could not finish.',
  });

const byteCounts = {
  bytes: z.number().int().nonnegative().meta({ description: 'Size of the content in bytes.' }),
  maxBytes: z.number().int().positive().meta({ description: 'Maximum allowed size in bytes.' }),
};

export const DocumentTooLargeSchema = z
  .object({
    committed: z.literal(false).meta({
      description:
        'Nothing was created. Reduce the content size and retry with the same `idempotencyKey`.',
    }),
    ...byteCounts,
  })
  .meta({ id: 'DocumentTooLarge', description: 'Why the content is too large to create.' });

const OperationSizeLimitSchema = z
  .object({
    committed: z.literal(false).meta({ description: 'The operation made no changes.' }),
    bytes: byteCounts.bytes.optional(),
    maxBytes: byteCounts.maxBytes.optional(),
  })
  .meta({
    id: 'OperationSizeLimit',
    description:
      'The content is too large, the skill has too many files, or the page can no longer be opened. Byte counts are included when measured. The same request fails again.',
  });

export const operationTooLarge = {
  PAYLOAD_TOO_LARGE: { data: OperationSizeLimitSchema },
} as const;

export const assetMoveTooLarge = {
  PAYLOAD_TOO_LARGE: {
    data: OperationSizeLimitSchema.extend({
      committed: OperationSizeLimitSchema.shape.committed.optional().meta({
        description:
          'The move made no changes. Absent when the asset had moved before a linking page was refused, in which case `assetPath` and `strandedDocs` say what changed.',
      }),
      assetPath: AssetPathSchema.optional(),
      strandedDocs: StrandedDocsSchema.optional(),
    }).meta({
      id: 'AssetMoveSizeLimit',
      description:
        'A page size limit refused the asset move. Byte counts are included when measured.',
    }),
  },
} as const;

export const BRAIN_WRITE_CAUSE_CODES = [
  'RESERVED_DOC_NAME',
  'FRONTMATTER_MALFORMED',
  'RENAME_TOO_MANY_DOCUMENTS',
  'LINKS_NOT_READY',
  'URL_NOT_ALLOWED',
  'STORE_REFUSED',
  'DOC_ALREADY_EXISTS',
  'NAME_COLLISION',
  'NOT_A_FOLDER',
  'PARENT_DELETED',
  'TRASH_ENTRY_STALE',
  'DOC_IN_CONFLICT',
  'DOC_HAS_NO_HISTORY',
  'CONCURRENT_OPERATION',
  'GIT_OPERATION_IN_PROGRESS',
  'ASSET_UPLOADING',
  'CONCURRENT_OVERWRITE_REFUSED',
  'STALE_EXTERNAL_WRITE',
  'DOC_REMOVED',
  'CONFIG_NOT_WRITABLE',
  'NOT_IMPLEMENTED',
  'STORAGE_ERROR',
  'STORAGE_FULL',
  'OUTSIDE_BRAIN',
  'TOO_MANY_AGENT_SESSIONS',
  'BRAIN_BUSY',
] as const;

export const BRAIN_READ_CAUSE_CODES = [
  'BRAIN_BUSY',
  'STORAGE_ERROR',
  'NOT_IMPLEMENTED',
  'OUTSIDE_BRAIN',
] as const;

export const writeErrors = {
  NOT_FOUND: notFoundError,
  ...BRAIN_ACCESS_CAUSES,
  ...FOLDER_SYNC_ADMISSION_CAUSES,
  ...causes(...BRAIN_WRITE_CAUSE_CODES),
} as const;

export const keyedChangeErrors = causes('IDEMPOTENCY_KEY_REUSED');

export const historyWriteErrors = {
  ...writeErrors,
  ...causes('VERSION_UNREADABLE', 'HISTORY_UNAVAILABLE'),
} as const;

export const readErrors = {
  NOT_FOUND: notFoundError,
  ...BRAIN_ACCESS_CAUSES,
  ...causes(...BRAIN_READ_CAUSE_CODES),
} as const;

export const PUBLIC_API_HOST_COVERAGE = {
  'all-hosts': 'Available locally and in the cloud.',
  'local-server-and-cloud': 'Available locally and in the cloud.',
  cloud: 'Available only in the cloud. Local servers return `404`.',
} as const;
export type PublicApiHostCoverage = keyof typeof PUBLIC_API_HOST_COVERAGE;
