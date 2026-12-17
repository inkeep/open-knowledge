import * as z from 'zod';
import { ResourceIdSchemas } from '../../resource-ids.ts';
import { AssetSchema } from '../../schemas/api/file-items.ts';
import {
  earlierUploadAnswerFilledIn,
  UploadCreateAnswerSchema,
  UploadCreateRequestSchema,
  UploadErrorDataSchema,
  UploadPageSchema,
  UploadRefreshedSchema,
  UploadRequestIdSchema,
  UploadSchema,
  UploadSha256Schema,
} from '../../schemas/api/uploads.ts';
import { AGENT_IDENTITY_HEADERS } from '../agent-headers.ts';
import { booleanQuery } from '../boolean-query.ts';
import { uploadFiles } from '../brain/actions.ts';
import { procedure } from '../define.ts';
import { DocumentIdSchema } from '../document-access.ts';
import { brainAccessCauses } from '../errors/causes/brain-access.ts';
import { FOLDER_SYNC_ADMISSION_CAUSES } from '../errors/causes/folder-sync-admission.ts';
import { causes } from '../errors/causes/index.ts';
import { folderSyncRequestHeaders, guardedFolderSyncHeaders } from '../folder-sync-refusals.ts';
import { IncludeTotalCountSchema } from '../list-count.ts';
import { newestFirst } from '../list-order.ts';
import { brainActionsLimitedByWrite, brainRelationAction } from '../permission.ts';
import { idFormsDescription } from '../resource-id-descriptions.ts';
import { responseEnum } from '../response-enum.ts';
import { CLOSED_RESPONSE_UNION } from '../response-union.ts';
import { CursorSchema, LimitSchema, PAGE_PAGINATION } from '../schemas.ts';
import { fileRef, fileWriteAttribution, uploadInvalidRequestData } from './file-shared.ts';
import {
  BrainApiIdSchema,
  brainReadPermission,
  changeSummary,
  cloudBrainReadPermission,
  notServedLocally,
} from './shared.ts';

const uploadBase = '/v1/brains/{brainId}/uploads';
const uploadOne = `${uploadBase}/{uploadId}`;
const uploadRef = {
  brainId: BrainApiIdSchema,
  uploadId: ResourceIdSchemas.upload.meta({
    description: `Use \`id\` from \`brains_uploads_create\` or \`uploadId\` from an active MCP \`path\` upload. ${idFormsDescription('upload')}`,
  }),
};
const UploadMissingResourceSchema = z
  .object({
    resource: responseEnum(['brain', 'asset', 'document'], {
      description:
        '`brain` when no brain you can reach matches `brainId`, `document` when the parent is missing, or `asset` when the file a `replace` upload names no longer exists.',
    }),
  })
  .meta({ id: 'UploadMissingResource', description: 'Which resource was not found.' });
const UploadPreconditionFailedSchema = z.object({ etag: UploadErrorDataSchema.shape.etag }).meta({
  id: 'UploadPreconditionFailed',
  description: 'The file changed since the version this upload replaces.',
});
const UploadRateLimitedSchema = UploadErrorDataSchema.pick({
  capScope: true,
  agentHolds: true,
}).meta({
  id: 'UploadRateLimited',
  description: 'Which limit on open uploads you reached.',
});
const uploadReadErrors = {
  BAD_REQUEST: uploadInvalidRequestData,
  NOT_FOUND: {
    data: z
      .object({
        resource: responseEnum(['brain'], { description: 'The brain is missing or inaccessible.' }),
      })
      .meta({ id: 'UploadBrainResource', description: 'Which resource was not found.' }),
  },
};
const uploadControlErrors = {
  ...uploadReadErrors,
  ...causes('UPLOAD_NOT_FOUND', 'UPLOAD_STATE_CONFLICT'),
};
const uploadPublicationErrors = {
  ...uploadControlErrors,
  ...FOLDER_SYNC_ADMISSION_CAUSES,
  ...causes(
    'CONCURRENT_OPERATION',
    'ASSET_NAME_REFUSED',
    'NAME_COLLISION',
    'SYNC_NOT_ACTIVE',
    'BRAIN_BUSY',
  ),
  NOT_FOUND: { data: UploadMissingResourceSchema },
  PRECONDITION_FAILED: { data: UploadPreconditionFailedSchema },
  TOO_MANY_REQUESTS: { data: UploadRateLimitedSchema.optional() },
  INTERNAL_SERVER_ERROR: {},
};
const uploadAnswerProcedure = (...[route, meta]: Parameters<typeof procedure>) =>
  procedure(route, {
    earlierAnswer: earlierUploadAnswerFilledIn,
    brainAccess: 'from-permission',
    ...meta,
  });
const localUploader =
  'Local requests need no credentials, but the same local account must have started the upload.';
const uploaderPermission = {
  requires: {
    kind: 'upload-uploader',
    membership: brainRelationAction('can_edit'),
    identity: 'upload.uploadedBy',
  },
  text: `Cloud requests require \`can_edit\` on the brain. Only the account that started the upload can do this. ${localUploader}`,
} as const;

const endingUploaderPermission = {
  requires: {
    kind: 'upload-uploader',
    membership: brainRelationAction('can_view'),
    identity: 'upload.uploadedBy',
  },
  text: `Cloud requests require \`can_view\` on the brain. Only the account that started the upload can do this. ${localUploader}`,
} as const;

const editingAccess = brainAccessCauses({
  ...uploaderPermission,
  requires: uploaderPermission.requires.membership,
});
const endingErrors = {
  ...uploadControlErrors,
  ...brainAccessCauses({
    ...endingUploaderPermission,
    requires: endingUploaderPermission.requires.membership,
  }),
  ...causes('CONCURRENT_OPERATION'),
};

export const createUpload = uploadAnswerProcedure(
  {
    method: 'POST',
    path: uploadBase,
    operationId: 'brains_uploads_create',
    summary: 'Start a file upload',
    description:
      'Returns an upload plan (`201`), or an existing match (`200`, see `sha256`) without starting an upload. Send the parts, then call `brains_uploads_complete`. For `folder_sync`, execute the registered operation instead. See [Uploading files](#tag/uploading-files).',
    successStatus: 201,
    successResponses: {
      200: {
        description: 'An existing asset or document was returned.',
        content: {
          'application/json': {
            schema: {
              oneOf: [
                { $ref: '#/components/schemas/UploadExistingAsset' },
                { $ref: '#/components/schemas/UploadExistingDocument' },
              ],
              [CLOSED_RESPONSE_UNION]: true,
            },
          },
        },
      },
      201: {
        description: 'An upload was reserved, or its reservation was replayed.',
        content: {
          'application/json': { schema: { $ref: '#/components/schemas/UploadCreated' } },
        },
      },
    },
  },
  {
    credentials: 'api-client',
    permission: brainActionsLimitedByWrite(
      [uploadFiles],
      'A `new`, `replace` or `skill_file` target adds an asset. A local server takes no credential, and refuses a `folder_sync` target, `descriptors` and `requestId` with `400` `BAD_REQUEST`.',
      {
        replayAdmittedBecause:
          'the same account sends the same `idempotencyKey` and request body. A matching `sha256` also qualifies at the destination of a `new` upload or for the companion file of a `skill_file` upload. To match a document, include `descriptors`.',
      },
    ),
    stability: 'stable',
    mcp: {
      omit: ['idempotencyKey', 'contentType', 'agentHold', 'channel'],
      fixed: { descriptors: {} },
    },
    effect: 'create',
    idempotent: false,
    headers: [
      ...AGENT_IDENTITY_HEADERS,
      ...guardedFolderSyncHeaders(
        'Current bindings require a matching `folder_sync` target. Otherwise the API returns `409` `FOLDER_SYNC_OPERATION_REQUIRED`.',
      ),
    ],
  },
)
  .errors({
    ...uploadPublicationErrors,
    ...causes(
      'UPLOAD_PAGE_LINK_UNAVAILABLE',
      'IDEMPOTENCY_KEY_REUSED',
      'ASSET_UPLOADING',
      'FILE_TOO_LARGE',
      'STORAGE_QUOTA_EXCEEDED',
    ),
  })
  .input(
    z
      .strictObject({
        brainId: BrainApiIdSchema,
        ...UploadCreateRequestSchema.shape,
        contentType: UploadCreateRequestSchema.shape.contentType.optional().meta({
          description:
            'MIME type hint; defaults to the type inferred from the filename. Send an empty string or `application/octet-stream` if unknown. The file bytes determine the stored type.',
        }),
        idempotencyKey: z.string().min(1).max(200).optional().meta({
          description:
            'Stable key for retrying with the same account and request body; reusing it with a different body returns `409`. See [Uploading files](#tag/uploading-files).',
        }),
        descriptors: z
          .strictObject({
            partSha256: z.array(UploadSha256Schema).min(1).optional().meta({
              description: 'SHA-256 of each part in order. Required for a multipart upload.',
            }),
          })
          .optional()
          .meta({
            description:
              'Request each part’s URL, required headers and `curl` and `powershell` commands. Omit for `folder_sync`.',
          }),
        agentHold: z.boolean().optional().meta({
          description:
            'Reserves the filename and expires the upload after 30 minutes without a new part. Always enabled when `descriptors` is sent; disallowed for `folder_sync`.',
        }),
      })
      .superRefine((input, context) => {
        if (input.target.kind !== 'folder_sync') return;
        const refuse = (field: string, message: string) =>
          context.addIssue({ code: 'custom', path: [field], message });
        if (input.sha256 === undefined)
          refuse('sha256', 'a folder_sync target needs the sha256 its operation registered');
        if (input.requestId !== undefined)
          refuse('requestId', 'a folder_sync target answers no upload request');
        if (input.descriptors !== undefined)
          refuse('descriptors', 'a folder_sync target takes no part requests');
        if (input.agentHold === true)
          refuse('agentHold', 'a folder_sync target reserves no name to hold');
      }),
  )
  .output(UploadCreateAnswerSchema);

export const getUpload = uploadAnswerProcedure(
  {
    method: 'GET',
    path: uploadOne,
    operationId: 'brains_uploads_get',
    summary: 'Get an upload',
    description:
      'Returns status, received parts, uploader and completed `result`. For `UPLOAD_NOT_FOUND` with `data.uploadEnd` `discarded` and no `discardCause`, the upload may still finish: wait `data.retryAfterSeconds` if present, then check status and look for the file before starting again.',
  },
  {
    credentials: 'api-client',
    permission: brainReadPermission,
    stability: 'stable',
    effect: 'read',
  },
)
  .errors({ ...uploadReadErrors, ...causes('UPLOAD_NOT_FOUND') })
  .input(z.strictObject(uploadRef))
  .output(UploadSchema);

export const listUploads = uploadAnswerProcedure(
  {
    method: 'GET',
    path: uploadBase,
    operationId: 'brains_uploads_list',
    summary: 'List your uploads',
    description:
      'Lists uploads you started in this brain, excluding discarded uploads and `folder_sync` targets. Filter by `requestId` to find uploads for a specific request.',
  },
  {
    credentials: 'api-client',
    defaultOrder: newestFirst(),
    permission: cloudBrainReadPermission,
    stability: 'stable',
    effect: 'read',
    pagination: PAGE_PAGINATION,
  },
)
  .errors(uploadReadErrors)
  .input(
    z.strictObject({
      brainId: BrainApiIdSchema,
      requestId: UploadRequestIdSchema.optional().meta({
        description: 'Filter to uploads associated with this upload request ID.',
      }),
      cursor: CursorSchema,
      limit: LimitSchema,
      includeTotalCount: IncludeTotalCountSchema,
    }),
  )
  .output(UploadPageSchema);

export const completeUpload = uploadAnswerProcedure(
  {
    method: 'POST',
    path: `${uploadOne}/complete`,
    operationId: 'brains_uploads_complete',
    summary: 'Finish an upload',
    description:
      'Verifies the parts and publishes an asset or, for text with `descriptors`, a document. A size or digest mismatch ends the upload (`CONTENT_MISMATCH`). Repeating a successful completion returns the current result.',
  },
  {
    credentials: 'api-client',
    permission: uploaderPermission,
    stability: 'stable',
    ifMatch: 'handler',
    effect: 'action',
    idempotent: true,
    headers: [
      ...AGENT_IDENTITY_HEADERS,
      ...folderSyncRequestHeaders(
        'Requests with a current binding or a `folder_sync` upload return `409` `FOLDER_SYNC_OPERATION_REQUIRED`. Let OpenKnowledge Desktop publish by syncing the connected folder.',
      ),
    ],
  },
)
  .errors({
    ...uploadPublicationErrors,
    ...editingAccess,
    ...causes(
      'CONTENT_MISMATCH',
      'STORAGE_FULL',
      'STORAGE_ERROR',
      'NOT_A_FOLDER',
      'RESERVED_DOCUMENT_NAME',
      'DOCUMENT_ALREADY_EXISTS',
      'STORAGE_LIMIT_REACHED',
      'STORAGE_QUOTA_EXCEEDED',
      'UNSUPPORTED_ASSET_TYPE',
    ),
  })
  .input(
    z.strictObject({
      ...uploadRef,
      summary: changeSummary.meta({
        description:
          'One-line history summary for a new document, truncated to 80 characters. Resend after a `missingParts` retry; ignored for assets and duplicate or deduplicated completions.',
      }),
    }),
  )
  .output(UploadSchema);

export const endUpload = uploadAnswerProcedure(
  {
    method: 'POST',
    path: `${uploadOne}/end`,
    operationId: 'brains_uploads_end',
    summary: 'End an upload',
    description:
      'Stops an active upload and marks its `status` as `incomplete`. The reserved file stays listed until replaced or deleted with `brains_uploads_delete`. Safe to repeat while incomplete; returns `409` once complete.',
  },
  {
    credentials: 'api-client',
    permission: endingUploaderPermission,
    stability: 'beta',
    unlisted: true,
    ifMatch: 'handler',
    effect: 'action',
    idempotent: true,
    headers: AGENT_IDENTITY_HEADERS,
  },
)
  .errors(endingErrors)
  .input(z.strictObject(uploadRef))
  .output(UploadSchema);

export const deleteUpload = uploadAnswerProcedure(
  {
    method: 'DELETE',
    path: uploadOne,
    operationId: 'brains_uploads_delete',
    summary: 'Discard an upload',
    description: `Discards an \`uploading\` or \`incomplete\` upload, releases its reserved filename, and returns its prior state. Completed uploads cannot be deleted (\`409\`). Another account’s upload returns \`403\`. A repeated delete returns \`404\` \`UPLOAD_NOT_FOUND\`. While completing it still creates a document, it returns \`409\` \`CONCURRENT_OPERATION\` with \`data.retryAfterSeconds\`. ${fileWriteAttribution} A local server does not record them.`,
  },
  {
    credentials: 'api-client',
    permission: endingUploaderPermission,
    stability: 'stable',
    ifMatch: 'handler',
    effect: 'delete',
    idempotent: true,
    headers: AGENT_IDENTITY_HEADERS,
  },
)
  .errors(endingErrors)
  .input(z.strictObject(uploadRef))
  .output(UploadSchema);

export const refreshUploadDescriptors = uploadAnswerProcedure(
  {
    method: 'POST',
    path: `${uploadOne}/refresh`,
    operationId: 'brains_uploads_refresh',
    summary: 'Refresh upload part requests',
    description: `Generates fresh \`descriptors\`, \`curl\`, and \`powershell\` commands for an active upload created with \`descriptors\`, invalidating earlier part tokens. ${notServedLocally} ${fileWriteAttribution}`,
  },
  {
    credentials: 'api-client',
    permission: uploaderPermission,
    stability: 'stable',
    ifMatch: 'handler',
    effect: 'action',
    idempotent: false,
    headers: AGENT_IDENTITY_HEADERS,
  },
)
  .errors({ ...uploadControlErrors, ...editingAccess })
  .input(z.strictObject(uploadRef))
  .output(UploadRefreshedSchema);

const includeDownloadLink = booleanQuery.optional().meta({
  description:
    'Include a temporary unauthenticated download `link` and `expiresAt` (valid up to 15 minutes; `false` by default).',
});

const AssetMissingResourceSchema = z
  .object({
    resource: responseEnum(['asset', 'document', 'brain'], {
      description:
        '`asset` when no asset matches, `document` when the document named by `documentId` is missing, or `brain` when you cannot reach the brain.',
    }),
  })
  .meta({ id: 'AssetMissingResource', description: 'Which resource was not found.' });

const assetReadErrors = {
  ...causes('ASSET_LINK_UNAVAILABLE'),
  NOT_FOUND: { data: AssetMissingResourceSchema },
};

export const lookupAsset = procedure(
  {
    method: 'GET',
    path: '/v1/brains/{brainId}/assets/lookup',
    operationId: 'brains_assets_lookup',
    summary: 'Get an asset by path',
    description:
      'Returns an asset (including unfinished uploads) by brain `path` or by an embedded `reference` inside `documentId`. Guest Viewers must pass `documentId` and can access only assets embedded in that document.',
  },
  {
    credentials: 'api-client',
    permission: {
      requires: {
        kind: 'embedded-media-read',
        brainMember: brainRelationAction('can_view'),
        sharedDocument: { object: 'document', relation: 'can_view' },
      },
      text: 'Cloud requests require `can_view` on the brain or on the document that embeds the asset. Local requests need no credentials and can only use `path`.',
    },
    stability: 'stable',
    effect: 'read',
  },
)
  .errors({
    ...assetReadErrors,
    ...brainAccessCauses(brainReadPermission),
    ...causes('BRAIN_BUSY'),
  })
  .input(
    z
      .strictObject({
        brainId: fileRef.brainId,
        path: fileRef.path,
        documentId: DocumentIdSchema.optional().meta({
          description:
            'Embedding document’s `id` from `me_sharedDocuments_list` or the MCP `shared_with_me` action `list_my_shared`. Required for Guest Viewers and `reference` lookups.',
        }),
        reference: z.string().min(1).max(4096).optional().meta({
          description:
            'Exact image or file link from the document’s Markdown, such as `chart.png` or `../img/chart.png`. Requires `documentId`.',
        }),
        includeDownloadLink,
      })
      .refine(
        (input) =>
          (input.path === undefined) !== (input.reference === undefined) &&
          (input.reference === undefined || input.documentId !== undefined),
        {
          error: 'Name exactly one of path and reference; reference requires documentId',
        },
      ),
  )
  .output(AssetSchema);

export const readAssetById = procedure(
  {
    method: 'GET',
    path: '/v1/brains/{brainId}/assets/{assetId}',
    operationId: 'brains_assets_get',
    summary: 'Get an asset by ID',
    description:
      'Returns an asset by ID, including unfinished uploads (`status` `uploading` or `incomplete`). Local servers return `link` as `null` even when `includeDownloadLink` is `true`. Guest Viewers should use `brains_assets_lookup` with `documentId`.',
  },
  {
    credentials: 'api-client',
    permission: brainReadPermission,
    brainAccess: 'from-permission',
    stability: 'stable',
    effect: 'read',
  },
)
  .errors(assetReadErrors)
  .input(
    z.strictObject({
      brainId: BrainApiIdSchema,
      assetId: ResourceIdSchemas.asset.meta({
        description: `Asset ID from \`brains_files_list\` or \`brains_assets_lookup\` (\`id\`), or from an upload (\`asset.id\`). ${idFormsDescription('asset')}`,
      }),
      includeDownloadLink,
    }),
  )
  .output(AssetSchema);
