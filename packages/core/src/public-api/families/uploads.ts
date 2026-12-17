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
import { BRAIN_ACCESS_CAUSE_CODES } from '../errors/causes/brain.ts';
import { FOLDER_SYNC_ADMISSION_CAUSES } from '../errors/causes/folder-sync-admission.ts';
import { causes } from '../errors/causes/index.ts';
import { folderSyncRequestHeaders, guardedFolderSyncHeaders } from '../folder-sync-refusals.ts';
import { IncludeTotalCountSchema } from '../list-count.ts';
import { newestFirst } from '../list-order.ts';
import { brainActionsLimitedByWrite, brainRelationAction } from '../permission.ts';
import { idFormsDescription } from '../resource-id-descriptions.ts';
import { responseEnum } from '../response-enum.ts';
import { CLOSED_RESPONSE_UNION } from '../response-union.ts';
import { CursorSchema, LimitSchema, NotFoundResourceSchema, PAGE_PAGINATION } from '../schemas.ts';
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
    description: `Upload ID from the create response (\`id\`) or an active MCP \`path\` upload (\`uploadId\`). ${idFormsDescription('upload')}`,
  }),
};
const brainNotFound = 'A missing brain returns `404` with `data.resource` set to `brain`.';
const uploadAttribution = `${fileWriteAttribution} A local server does not record them.`;
const uploadRefusals = `Each upload error has its own \`code\` and \`data\`. ${brainNotFound}`;
const UploadMissingResourceSchema = z
  .object({
    resource: responseEnum(['brain', 'asset'], {
      description:
        '`brain` when no brain you can reach matches `brainId`, or `asset` when the file a `replace` upload names no longer exists.',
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
  ...causes(...BRAIN_ACCESS_CAUSE_CODES),
  BAD_REQUEST: uploadInvalidRequestData,
  NOT_FOUND: { data: UploadMissingResourceSchema },
};
const uploadControlErrors = {
  ...uploadReadErrors,
  ...causes('UPLOAD_NOT_FOUND', 'UPLOAD_STATE_CONFLICT', 'CONCURRENT_OPERATION', 'BRAIN_BUSY'),
};
const uploadAnswerProcedure = (...[route, meta]: Parameters<typeof procedure>) =>
  procedure(route, { earlierAnswer: earlierUploadAnswerFilledIn, ...meta });
const uploadProcedure = (...args: Parameters<typeof procedure>) =>
  uploadAnswerProcedure(...args).errors({
    ...uploadControlErrors,
    ...FOLDER_SYNC_ADMISSION_CAUSES,
    ...causes(
      'CONTENT_MISMATCH',
      'PART_SIZE_MISMATCH',
      'IDEMPOTENCY_KEY_REUSED',
      'ASSET_UPLOADING',
      'ASSET_NOT_READY',
      'ASSET_NAME_REFUSED',
      'NAME_COLLISION',
      'FILE_TOO_LARGE',
      'UNSUPPORTED_ASSET_TYPE',
      'SYNC_NOT_ACTIVE',
      'STORAGE_FULL',
      'STORAGE_QUOTA_EXCEEDED',
      'STORAGE_ERROR',
    ),
    PRECONDITION_FAILED: { data: UploadPreconditionFailedSchema },
    TOO_MANY_REQUESTS: { data: UploadRateLimitedSchema.optional() },
    INTERNAL_SERVER_ERROR: {},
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

export const createUpload = uploadProcedure(
  {
    method: 'POST',
    path: uploadBase,
    operationId: 'brains_uploads_create',
    summary: 'Start a file upload',
    description: `Reserves a filename and returns \`201\` with an upload plan: send each part as raw bytes, then call \`brains_uploads_complete\`. With \`descriptors\`, each part gets a ready request and \`curl\` and \`powershell\` commands; \`requestId\` adds a \`pageUrl\` for adding the file.\n\nWhen the destination already holds a file with that \`sha256\`, within that field’s limits, it answers \`200\` with \`existing_asset\`, or \`existing_document\` for a matching text file sent with \`descriptors\`, and reserves nothing. [Uploading files](#tag/uploading-files) covers keyed repeats and limits.`,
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
    stability: 'beta',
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
  .input(
    z
      .strictObject({
        brainId: BrainApiIdSchema,
        ...UploadCreateRequestSchema.shape,
        contentType: UploadCreateRequestSchema.shape.contentType.optional().meta({
          description:
            'Optional MIME type hint. Defaults to the type inferred from the filename. If unknown, send an empty string or `application/octet-stream`. The file contents determine the stored type.',
        }),
        idempotencyKey: z.string().min(1).max(200).optional().meta({
          description:
            'Reuse it with the same account and body to recover an upload or replay its first answer; a different body returns `409`. [Uploading files](#tag/uploading-files) says what each repeat returns, with or without a key.',
        }),
        descriptors: z
          .strictObject({
            partSha256: z.array(UploadSha256Schema).min(1).optional().meta({
              description: 'SHA-256 of each part in order. Required for a multipart upload.',
            }),
          })
          .optional()
          .meta({
            description: 'Requests instructions for uploading each part. Omit for `folder_sync`.',
          }),
        agentHold: z.boolean().optional().meta({
          description:
            'Reserves the name and discards the upload after 30 minutes without a new part. Requesting `descriptors` enables this hold even if you set `agentHold` to `false`. You cannot enable it for `folder_sync`.',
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
    description: `Returns the upload’s \`status\`, received parts, uploader and, once complete, \`result\`.\n\nAn unknown or discarded upload returns \`404\` \`UPLOAD_NOT_FOUND\`. If \`data.uploadEnd\` is \`discarded\` and \`data.discardCause\` is missing, the upload may still finish. If the response includes \`data.retryAfterSeconds\`, wait that long and check again. Otherwise, recheck the status and look for the document or asset before uploading again. ${brainNotFound}`,
  },
  {
    credentials: 'api-client',
    permission: brainReadPermission,
    stability: 'beta',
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
      'Lists uploads you started in this brain, excluding discarded uploads and `folder_sync` targets. Each item matches `brains_uploads_get`. Filter by `requestId` to see uploads for a specific request.',
  },
  {
    credentials: 'api-client',
    defaultOrder: newestFirst(),
    permission: cloudBrainReadPermission,
    stability: 'beta',
    effect: 'read',
    pagination: PAGE_PAGINATION,
  },
)
  .errors({ ...uploadReadErrors, NOT_FOUND: { data: NotFoundResourceSchema } })
  .input(
    z.strictObject({
      brainId: BrainApiIdSchema,
      requestId: UploadRequestIdSchema.optional().meta({
        description: 'List only your uploads for this upload request.',
      }),
      cursor: CursorSchema,
      limit: LimitSchema,
      includeTotalCount: IncludeTotalCountSchema,
    }),
  )
  .output(UploadPageSchema);

export const completeUpload = uploadProcedure(
  {
    method: 'POST',
    path: `${uploadOne}/complete`,
    operationId: 'brains_uploads_complete',
    summary: 'Finish an upload',
    description: `Verifies the size and digests, then publishes the file: \`status\` becomes \`complete\` and \`result.kind\` is \`asset\` or \`document\`, as a text upload with \`descriptors\` can become. Repeating returns the same upload, with \`result\` as it is now.\n\n\`400\` \`CONTENT_MISMATCH\` ends a one-part upload whose \`sha256\` differs. \`409\` \`UPLOAD_STATE_CONFLICT\` lists \`missingParts\` to send; \`409\` \`CONCURRENT_OPERATION\` gives \`retryAfterSeconds\` while a document is being made. \`412\` carries the current \`etag\` when the replaced file changed. \`429\` \`BRAIN_BUSY\`: wait for \`Retry-After\`.`,
  },
  {
    credentials: 'api-client',
    permission: uploaderPermission,
    stability: 'beta',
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
  .input(
    z.strictObject({
      ...uploadRef,
      summary: changeSummary.meta({
        description:
          'One-line entry for the new document’s history, truncated to 80 characters. Resend after a `missingParts` error. Assets, duplicate completions and deduplicated uploads add no entry.',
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
    description: `Marks the upload \`incomplete\`; the file stays listed until replaced or deleted with \`brains_uploads_delete\`. Repeating returns the same answer. A completed upload returns \`409\` \`UPLOAD_STATE_CONFLICT\`; one still becoming a document returns \`409\` \`CONCURRENT_OPERATION\` with \`retryAfterSeconds\`. A \`404\` \`UPLOAD_NOT_FOUND\` with \`uploadEnd\` \`discarded\` and no \`discardCause\` means the upload may still finish: check its status and look for the file before uploading again. ${uploadRefusals}`,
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
  .errors(uploadControlErrors)
  .input(z.strictObject(uploadRef))
  .output(UploadSchema);

export const deleteUpload = uploadAnswerProcedure(
  {
    method: 'DELETE',
    path: uploadOne,
    operationId: 'brains_uploads_delete',
    summary: 'Discard an upload',
    description: `Deletes an incomplete upload, releases its filename and returns the upload’s previous \`status\`.\n\n- Deleting another account’s upload returns \`403\`.\n- Repeating a delete returns \`404\` \`UPLOAD_NOT_FOUND\`. ${brainNotFound}\n- Completed uploads return \`409\` \`UPLOAD_STATE_CONFLICT\` and stay intact. While the server creates a document, it returns \`409\` \`CONCURRENT_OPERATION\` with \`data.retryAfterSeconds\`.\n\n${uploadAttribution}`,
  },
  {
    credentials: 'api-client',
    permission: endingUploaderPermission,
    stability: 'beta',
    ifMatch: 'handler',
    effect: 'delete',
    idempotent: true,
    headers: AGENT_IDENTITY_HEADERS,
  },
)
  .errors(uploadControlErrors)
  .input(z.strictObject(uploadRef))
  .output(UploadSchema);

export const refreshUploadDescriptors = uploadAnswerProcedure(
  {
    method: 'POST',
    path: `${uploadOne}/refresh`,
    operationId: 'brains_uploads_refresh',
    summary: 'Refresh upload part requests',
    description: `Generates new \`descriptors\`, \`curl\` and \`powershell\` commands for an active upload. ${notServedLocally} ${fileWriteAttribution}\n\nA missing upload returns \`404\` \`UPLOAD_NOT_FOUND\`. An upload that ended or never requested descriptors returns \`409\` \`UPLOAD_STATE_CONFLICT\`. ${uploadRefusals}`,
  },
  {
    credentials: 'api-client',
    permission: uploaderPermission,
    stability: 'beta',
    ifMatch: 'handler',
    effect: 'action',
    idempotent: false,
    headers: AGENT_IDENTITY_HEADERS,
  },
)
  .errors(uploadControlErrors)
  .input(z.strictObject(uploadRef))
  .output(UploadRefreshedSchema);

const includeDownloadLink = booleanQuery.optional().meta({
  description:
    'Set to `true` to include `link` and `expiresAt`. Anyone with the link can download this version without signing in for up to 15 minutes. Defaults to `false`.',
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
  ...causes(...BRAIN_ACCESS_CAUSE_CODES),
  NOT_FOUND: { data: AssetMissingResourceSchema },
};

const assetReadAnswers =
  'An asset whose upload has not finished returns `200` with `status` `uploading` or `incomplete`, and `updatedAt` shows its latest progress. If Cloud cannot generate a requested download link, it returns `503`; a local server returns `link` as `null`.';

export const lookupAsset = procedure(
  {
    method: 'GET',
    path: '/v1/brains/{brainId}/assets/lookup',
    operationId: 'brains_assets_lookup',
    summary: 'Get an asset by path',
    description: `Finds an asset by \`path\` or by a document’s embedded \`reference\`, as \`brains_assets_get\` returns it, unfinished uploads included. Guest Viewers must send \`documentId\` and reach only assets it embeds.\n\nA missing or unshared asset returns \`404\` with \`data.resource\` \`asset\`; no access, or a Guest without \`documentId\`, the \`404\` of a missing brain. A member’s \`reference\` lookup in a missing document returns \`404\` with \`data.resource\` \`document\`. An unavailable document returns \`503\` for anyone; retry.`,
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
    stability: 'beta',
    effect: 'read',
  },
)
  .errors({ ...assetReadErrors, ...causes('BRAIN_BUSY') })
  .input(
    z
      .strictObject({
        brainId: fileRef.brainId,
        path: fileRef.path,
        documentId: DocumentIdSchema.optional().meta({
          description:
            'ID of the document that embeds the asset. Required for Guest Viewers and for lookups by `reference`. Use the `id` from `me_sharedDocuments_list` or the MCP `shared_with_me` tool’s `list_my_shared` operation. Brain members can still look up any asset by `path`.',
        }),
        reference: z.string().min(1).max(4096).optional().meta({
          description:
            'Exact image or file reference in the document’s current Markdown, such as `chart.png` or `../img/chart.png`. Include `documentId`.',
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
    description: `Returns an \`Asset\` by ID. ${assetReadAnswers} A missing or deleted asset returns \`404\` with \`data.resource\` \`asset\`. If you cannot view the brain, the API returns the same \`404\` as a missing brain. Guest Viewers can use \`brains_assets_lookup\` with \`documentId\`.`,
  },
  {
    credentials: 'api-client',
    permission: brainReadPermission,
    stability: 'beta',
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
