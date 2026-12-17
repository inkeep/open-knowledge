import { isDeepStrictEqual } from 'node:util';
import type { OpenAPIV3_1 } from '@orpc/openapi';
import { z } from 'zod';
import { CLIENT_CONNECTION_TYPES } from '../client-version.ts';
import { ImportAttemptIdSchema, ResourceIdSchemas } from '../resource-ids.ts';
import { type ProblemType, problemType } from '../schemas/api/_envelope.ts';
import {
  StorageUsageSchema,
  UPLOAD_PART_TOKEN_REASONS,
  UploadPartResponseSchema,
} from '../schemas/api/uploads.ts';
import { CONNECTION_TYPE_PARAMETER } from './agent-headers.ts';
import { credentialPolicySecurity } from './credential-policy.ts';
import { BRAIN_ACCESS_CAUSE_CODES } from './errors/causes/brain.ts';
import { brainAccessCauses } from './errors/causes/brain-access.ts';
import type { CauseCode } from './errors/causes/index.ts';
import type { ErrorName } from './errors/names.ts';
import { problemTypeField } from './errors/problem-type-field.ts';
import {
  FILE_TRANSFER_IMPORT_ROUTES,
  FILE_TRANSFER_OPERATIONS,
  FILE_TRANSFER_UPLOAD_PART,
  FILE_TRANSFER_UPLOAD_USAGE,
  type FileTransferOperation,
} from './file-transfer-routes.ts';
import { FOLDER_SYNC_IDENTITY_HEADER } from './folder-sync-refusals.ts';
import {
  GUARD_REFUSALS,
  type GuardErrorCode,
  type GuardedOperation,
  type GuardRefusal,
  RETRY_AFTER_HEADERS,
} from './guard-refusals.ts';
import { ImportReceiptSchema } from './import-receipt.ts';
import {
  IMPORT_FORMAT_VERSION,
  IMPORT_RECORD_KINDS,
  ImportBatchSchema,
  ImportManifestSchema,
} from './import-records.ts';
import { InputValidationIssuesSchema } from './input-validation-issues.ts';
import type { ListedError } from './openapi-document-builders.ts';
import {
  brainRelationAction,
  type PublicApiPermission,
  renderPermissionDescription,
} from './permission.ts';
import { idFormsDescription } from './resource-id-descriptions.ts';
import { responseEnum } from './response-enum.ts';

const memberPermission = {
  requires: brainRelationAction('can_view'),
  text: '`can_view` on the brain.',
} satisfies PublicApiPermission;
const editingUploaderPermission = {
  requires: {
    kind: 'upload-uploader',
    membership: brainRelationAction('can_edit'),
    identity: 'upload.uploadedBy',
  },
  text: 'Requires `can_edit` on the brain. Only the account that started the upload can send parts.',
} satisfies PublicApiPermission;
const importPermission = {
  requires: {
    kind: 'brain-import-creator',
    membership: brainRelationAction('can_edit'),
    identity: 'bootstrap.initialMembership.active-owner-subject',
  },
  text: 'Requires `can_edit` on the brain. Only the original Owner who created the brain for this import can perform this operation.',
} satisfies PublicApiPermission;

const cancelPermission = {
  requires: { ...importPermission.requires, membership: brainRelationAction('can_view') },
  text: 'Requires `can_view` on the brain. Only the account that started the import can cancel it.',
} satisfies PublicApiPermission;

const string = z.string();
const count = z.number().int().nonnegative();
const digest = z.string().regex(/^[0-9a-f]{64}$/);
const importIdField = ImportAttemptIdSchema.meta({
  description: 'UUID used to register the import. Reuse it in all subsequent requests.',
});
const batchNumber = z.number().int().positive();
const namedReceipt = ImportReceiptSchema;
const state = z
  .object({
    status: responseEnum(['importing', 'sealed', 'canceled'], {
      description:
        'An `importing` brain accepts batches and assets. The `status` changes to `sealed` on completion or `canceled` after cancellation or expiry and removal of imported records.',
    }),
    id: importIdField.meta({
      description: 'UUID supplied as `importId` during registration.',
    }),
    nextBatchNumber: batchNumber.meta({
      description:
        'Next batch number, starting at 1. Equals `batches + 1` when all batches are applied. Resets to 1 on cancellation or expiry.',
    }),
    batches: count.meta({ description: 'Total batches in the manifest.' }),
    assets: count.meta({
      description: 'Assets stored so far. Resets to 0 on cancellation or expiry.',
    }),
    ownerPrincipalId: string.meta({
      description:
        'Cloud account ID of the importing Owner. The server maps all `ownerLocalIds` to this ID.',
    }),
    receipt: namedReceipt.nullable().meta({
      description: 'Verification receipt once `status` is `sealed`, or `null` beforehand.',
    }),
  })
  .meta({ description: 'Import status after registration or cancellation.' });

function problemTypes(...names: readonly [ErrorName, ...ErrorName[]]) {
  return z
    .enum(names.map(problemType) as [ProblemType, ...ProblemType[]])
    .meta({ description: problemTypeField.type.description });
}

export const TransferInvalidRequestSchema = z
  .object({
    type: problemTypes('invalid-request'),
    field: string.optional().meta({
      description: 'The header, path parameter or request field that caused the error.',
    }),
    issues: InputValidationIssuesSchema.shape.issues.optional(),
  })
  .meta({
    id: 'FileTransferInvalidRequest',
    description:
      'Why the request is invalid. `field` names the header or parameter at fault. Invalid import bodies and download dispositions list problems in `issues`.',
  });

const PartTokenRefusalSchema = z
  .object({
    type: problemTypes('connection-unauthorized'),
    partTokenReason: responseEnum(UPLOAD_PART_TOKEN_REASONS).optional().meta({
      description:
        'Why the part token was refused: `expired` (refresh, then send missing parts), `superseded` (use the latest descriptors), `upload_ended` (start a new upload) or `upload_complete` (repeat completion).',
    }),
  })
  .meta({ id: 'PartTokenRefusal', description: 'Why the credential was refused.' });

const ImportNotFoundSchema = z
  .object({
    resource: z.literal('import').meta({ description: 'Always `import`.' }),
    type: problemTypes('import-not-found'),
  })
  .meta({ id: 'ImportNotFound', description: 'The brain holds no import with this `importId`.' });

const ImportSizeLimitSchema = z
  .object({
    type: problemTypes('payload-too-large'),
    committed: z.literal(false).meta({ description: 'The request made no changes.' }),
    maxBytes: z.number().int().positive().optional().meta({
      description: 'Maximum request size in bytes: 8 MiB for JSON, 20 MiB for an asset.',
    }),
  })
  .meta({ id: 'ImportSizeLimit', description: 'The import request body is too large.' });

const ImportRecordRefusalSchema = z
  .object({
    type: problemTypes('invalid-record', 'orphaned-folder', 'batch-rejected', 'asset-conflict'),
    recordIndex: count.optional().meta({
      description: 'Zero-based index in `records` of the entry that caused the error.',
    }),
    field: string.optional().meta({
      description: 'Record field that caused the error, such as `createdAt` or `sequence`.',
    }),
    path: string.optional().meta({
      description:
        'Path of the item that caused the error. For `case_clash` or `name_collision`, the existing item’s path.',
    }),
    recordReason: responseEnum(['invalid_created_at', 'name_collision', 'case_clash'])
      .optional()
      .meta({
        description:
          'Why the record is invalid: `invalid_created_at`, `name_collision` (two Markdown documents share a name) or `case_clash` (names differ only by case or Unicode form). For other values, fix the record named by `recordIndex`.',
      }),
  })
  .meta({
    id: 'ImportRecordRefusal',
    description:
      'Records the import cannot apply: an invalid record (`invalid-record`), a record whose folder is missing (`orphaned-folder`), a batch the brain refused (`batch-rejected`) or a conflicting asset (`asset-conflict`). Nothing was applied.',
  });

interface TransferError {
  readonly code: GuardErrorCode;
  readonly data?: z.ZodType;
  readonly headers?: GuardRefusal['headers'];
  readonly meaning?: string;
}

const causeErrors = (...codes: readonly CauseCode[]): TransferError[] =>
  codes.map((code) => ({ code }));

const ACCESS_ERRORS = causeErrors(...BRAIN_ACCESS_CAUSE_CODES);

function uploadAccessErrors(permission: PublicApiPermission) {
  const access = brainAccessCauses(permission);
  return ACCESS_ERRORS.filter(({ code }) => Object.hasOwn(access, code));
}

const PART_TOKEN_ERROR: TransferError = {
  code: 'UNAUTHORIZED',
  data: PartTokenRefusalSchema,
  headers: GUARD_REFUSALS['credential-required'].headers,
  meaning:
    'Credentials are missing or invalid. A refused part token says why in `data.partTokenReason`; an older, malformed or deleted-upload token returns `404`.',
};

const INVALID_REQUEST: TransferError = {
  code: 'BAD_REQUEST',
  data: TransferInvalidRequestSchema,
  meaning: 'The request is invalid. Check `data.field` or `data.issues`.',
};

const RATE_LIMITED: TransferError = { code: 'TOO_MANY_REQUESTS', headers: RETRY_AFTER_HEADERS };

const IMPORT_NOT_FOUND: TransferError = {
  code: 'NOT_FOUND',
  data: ImportNotFoundSchema,
  meaning: 'The import does not exist.',
};

const IMPORT_TOO_LARGE: TransferError = {
  code: 'PAYLOAD_TOO_LARGE',
  data: ImportSizeLimitSchema,
  meaning: 'The request body exceeds the import size limit.',
};

function ifMatchFailed(
  id: string,
  type: 'precondition-failed' | 'asset-precondition-failed',
): TransferError {
  return {
    code: 'PRECONDITION_FAILED',
    data: z.object({ type: problemTypes(type) }).meta({
      id,
      description: 'The target did not satisfy `If-Match`.',
    }),
    meaning: 'The target did not satisfy `If-Match`. Only `*` can match a transfer resource.',
  };
}

const IMPORT_IF_MATCH_FAILED = ifMatchFailed('ImportPreconditionFailed', 'precondition-failed');

const UPLOAD_IF_MATCH_FAILED = ifMatchFailed(
  'UploadPartPreconditionFailed',
  'asset-precondition-failed',
);

const RECORD_REFUSED: TransferError = {
  code: 'UNPROCESSABLE_CONTENT',
  data: ImportRecordRefusalSchema,
  meaning: 'The records in the request cannot be imported. Check `data.type` for the cause.',
};

const IMPORT_BOUNDARY_ERRORS = [
  ...ACCESS_ERRORS,
  IMPORT_IF_MATCH_FAILED,
  ...causeErrors('NOT_AN_IMPORT'),
];

const IMPORT_JSON_ERRORS = [...IMPORT_BOUNDARY_ERRORS, INVALID_REQUEST, IMPORT_TOO_LARGE];

const IMPORT_ATTEMPT_ERRORS = [
  IMPORT_NOT_FOUND,
  ...causeErrors('IMPORT_NOT_ACTIVE', 'IMPORT_ALREADY_SEALED'),
];

const TRANSFER_ERRORS: Readonly<
  Record<FileTransferOperation['operationId'], readonly TransferError[]>
> = {
  brains_uploads_usage_get: [...uploadAccessErrors(memberPermission), UPLOAD_IF_MATCH_FAILED],
  brains_uploads_parts_upload: [
    ...uploadAccessErrors({
      ...editingUploaderPermission,
      requires: editingUploaderPermission.requires.membership,
    }),
    UPLOAD_IF_MATCH_FAILED,
    PART_TOKEN_ERROR,
    INVALID_REQUEST,
    RATE_LIMITED,
    { code: 'FORBIDDEN' },
    ...causeErrors(
      'CONTENT_MISMATCH',
      'PART_SIZE_MISMATCH',
      'UPLOAD_NOT_FOUND',
      'REQUEST_TIMEOUT',
      'UPLOAD_STATE_CONFLICT',
      'CONCURRENT_OPERATION',
      'ASSET_NAME_REFUSED',
      'UNSUPPORTED_ASSET_TYPE',
      'STORAGE_ERROR',
    ),
  ],
  brains_imports_register: [
    ...IMPORT_JSON_ERRORS,
    ...causeErrors(
      'IMPORT_ALREADY_SEALED',
      'IMPORT_ATTEMPT_MISMATCH',
      'IMPORT_ATTEMPT_ACTIVE',
      'IMPORT_DESTINATION_NOT_EMPTY',
      'IMPORT_CLEANUP_PENDING',
      'IMPORT_VERSION_INCOMPATIBLE',
    ),
  ],
  brains_imports_delete: [
    ...IMPORT_BOUNDARY_ERRORS,
    ...IMPORT_ATTEMPT_ERRORS,
    INVALID_REQUEST,
    ...causeErrors('IMPORT_ATTEMPT_ACTIVE', 'STORAGE_ERROR'),
  ],
  brains_imports_batches_submit: [
    ...IMPORT_JSON_ERRORS,
    ...IMPORT_ATTEMPT_ERRORS,
    RECORD_REFUSED,
    ...causeErrors(
      'IMPORT_BATCH_CONFLICT',
      'IMPORT_BATCH_OUT_OF_ORDER',
      'IMPORT_PATH_REFUSED',
      'STORAGE_FULL',
    ),
  ],
  brains_imports_asset_upload: [
    ...IMPORT_BOUNDARY_ERRORS,
    ...IMPORT_ATTEMPT_ERRORS,
    INVALID_REQUEST,
    IMPORT_TOO_LARGE,
    RATE_LIMITED,
    ...causeErrors(
      'CONTENT_MISMATCH',
      'REQUEST_TIMEOUT',
      'IMPORT_BATCHES_INCOMPLETE',
      'ASSET_NAME_REFUSED',
      'IMPORT_PATH_REFUSED',
      'STORAGE_ERROR',
      'STORAGE_FULL',
      'STORAGE_QUOTA_EXCEEDED',
    ),
  ],
  brains_imports_seal: [
    ...IMPORT_JSON_ERRORS,
    ...IMPORT_ATTEMPT_ERRORS,
    RECORD_REFUSED,
    ...causeErrors(
      'IMPORT_BATCHES_INCOMPLETE',
      'IMPORT_RECEIPT_MISMATCH',
      'IMPORT_DOCUMENT_TOO_LARGE',
      'STORAGE_FULL',
    ),
  ],
};

export const FILE_TRANSFER_ERRORS: readonly ListedError[] = Object.entries(TRANSFER_ERRORS).flatMap(
  ([operationId, errors]) =>
    errors.map(({ code, data, headers = {}, meaning }) => ({
      code,
      headers,
      appliesTo: (operation: GuardedOperation) => operation.operationId === operationId,
      ...(data === undefined ? {} : { data }),
      ...(meaning === undefined ? {} : { meaning }),
    })),
);

const schemas = {
  FileTransferUploadPart: UploadPartResponseSchema,
  FileTransferStorageUsage: StorageUsageSchema,
  FileTransferImportManifest: ImportManifestSchema,
  FileTransferImportBatch: ImportBatchSchema,
  FileTransferImportRegister: z
    .strictObject({
      manifest: ImportManifestSchema.meta({ description: 'Manifest from the source export.' }),
    })
    .meta({
      description: 'Starts an import. Reuse the same `importId` and manifest to resume it.',
    }),
  FileTransferImportBatchRequest: z
    .strictObject({
      batch: ImportBatchSchema.meta({ description: 'The batch to apply.' }),
    })
    .meta({ description: 'One batch of import records.' }),
  FileTransferImportSeal: z
    .strictObject({
      expectedDigest: digest.meta({
        description:
          'Receipt SHA-256 computed independently from the source export. Never copy the digest from a server error response.',
      }),
    })
    .meta({ description: 'Verifies the imported data against the source.' }),
  FileTransferImportState: state,
  FileTransferImportBatchResult: z
    .object({
      nextBatchNumber: batchNumber.meta({
        description: 'Next batch number. Equals `batches + 1` once all batches are applied.',
      }),
      duplicate: z.boolean().meta({
        description:
          '`true` if the server already applied an identical batch. The retry changes nothing.',
      }),
    })
    .meta({ description: 'Result of applying or retrying a batch.' }),
  FileTransferImportAssetResult: z
    .object({
      path: string.meta({ description: 'Asset path, as sent.' }),
      sha256: digest.meta({
        description: 'SHA-256 of the uploaded asset bytes.',
      }),
      ext: string.meta({
        description: 'File extension inferred from the contents, without the dot, such as `png`.',
      }),
      byteLength: count.meta({ description: 'Size of the asset in bytes.' }),
      deduped: z.boolean().meta({
        description: '`true` if the import already stored the same file at this path.',
      }),
    })
    .meta({
      description:
        'Asset bytes uploaded for this import. Sealing registers the asset in the brain.',
    }),
  FileTransferImportSealed: z
    .object({
      status: z.literal('sealed').meta({ description: 'Always `sealed`.' }),
      id: importIdField.meta({ description: 'Import UUID supplied during registration.' }),
      receipt: namedReceipt,
      assets: count.meta({
        description: 'Number of assets registered when the import was sealed.',
      }),
      assetRecords: z
        .array(
          z
            .object({
              path: string.meta({ description: 'Brain-relative path of the asset.' }),
              assetId: string.meta({ description: 'Assigned asset ID.' }),
            })
            .meta({ description: 'Imported asset and its assigned ID.' }),
        )
        .meta({ description: 'Asset ID assigned to each imported asset.' }),
    })
    .meta({
      description: 'Verified import. Sealing the same import again returns the same response.',
    }),
};

function ref(name: keyof typeof schemas): OpenAPIV3_1.SchemaObject {
  return { $ref: `#/components/schemas/${name}` };
}

const json = (name: keyof typeof schemas): OpenAPIV3_1.RequestBodyObject => ({
  required: true,
  content: { 'application/json': { schema: ref(name) } },
});
const binary: OpenAPIV3_1.RequestBodyObject = {
  required: true,
  content: { 'application/octet-stream': { schema: { type: 'string', format: 'binary' } } },
};
const response = (name: keyof typeof schemas, description: string): OpenAPIV3_1.ResponseObject => ({
  description,
  content: { 'application/json': { schema: ref(name) } },
});
const header = (
  name: string,
  description: string,
  required = false,
  schema: OpenAPIV3_1.SchemaObject = { type: 'string' },
): OpenAPIV3_1.ParameterObject => ({ in: 'header', name, description, required, schema });
const ifMatch = (target: string) =>
  header(
    'If-Match',
    `Use \`*\` to require ${target}. This resource has no HTTP \`ETag\`, so quoted tags always fail. A failed condition returns \`412\`.`,
  );
const binaryHeaders = [
  header('Content-Length', 'Exact number of bytes in this body.', true, {
    type: 'integer',
    minimum: 0,
  }),
  header(
    'openknowledge-sha256',
    'SHA-256 of this body, as 64 lowercase hexadecimal digits.',
    true,
    {
      type: 'string',
      pattern: '^[0-9a-f]{64}$',
    },
  ),
];
function convertedSchema(schema: z.ZodType, io: 'input' | 'output'): z.core.JSONSchema.BaseSchema {
  const { $schema: _dialect, ...converted } = z.toJSONSchema(schema, { io });
  return converted;
}

function openApiSchema(schema: z.ZodType, io: 'input' | 'output'): OpenAPIV3_1.SchemaObject {
  return convertedSchema(schema, io) as OpenAPIV3_1.SchemaObject;
}

const REQUEST_FIELD_MODELS = [
  { body: 'FileTransferImportRegister', field: 'manifest', model: 'FileTransferImportManifest' },
  { body: 'FileTransferImportBatchRequest', field: 'batch', model: 'FileTransferImportBatch' },
] as const satisfies readonly {
  body: keyof typeof schemas;
  field: string;
  model: keyof typeof schemas;
}[];

function referringToFieldModels(
  converted: Record<string, z.core.JSONSchema.BaseSchema>,
): Record<string, OpenAPIV3_1.SchemaObject> {
  for (const { body, field, model } of REQUEST_FIELD_MODELS) {
    const properties = converted[body]?.properties;
    const inlined = properties?.[field];
    const published = converted[model];
    if (properties === undefined || typeof inlined !== 'object' || published === undefined)
      throw new Error(`${body}.${field} is not the ${model} model`);
    const { description, ...inline } = inlined;
    const { description: _modelDescription, $defs: _lifted, ...shape } = published;
    if (!isDeepStrictEqual(inline, shape))
      throw new Error(`${body}.${field} is not the ${model} model`);
    properties[field] = { $ref: `#/components/schemas/${model}`, description };
  }
  return converted as Record<string, OpenAPIV3_1.SchemaObject>;
}

const uploadId: OpenAPIV3_1.ParameterObject = {
  in: 'path',
  name: 'uploadId',
  required: true,
  description: `Use \`id\` from \`brains_uploads_create\` or \`uploadId\` from an active MCP \`path\` upload. ${idFormsDescription('upload')}`,
  schema: openApiSchema(ResourceIdSchemas.upload, 'input'),
};
const importId: OpenAPIV3_1.ParameterObject = {
  in: 'path',
  name: 'importId',
  required: true,
  description:
    'UUID you choose when registering the import. Use it for every request in that import.',
  schema: openApiSchema(ImportAttemptIdSchema, 'input'),
};
const brain: OpenAPIV3_1.ParameterObject = {
  in: 'path',
  name: 'brainId',
  required: true,
  description: `Brain ID only. ${idFormsDescription('brain')} For aliases, use \`/v1/workspaces/{workspaceId}/brains/{brainId}\`. See [File transfer](#tag/file-transfer) for authentication requirements.`,
  schema: { type: 'string' },
};

const methodNotAllowed: OpenAPIV3_1.ResponseObject = {
  description:
    'Unsupported HTTP method. The response is plain text. See `Allow` for supported methods.',
  headers: { Allow: { description: 'Supported HTTP methods.', schema: { type: 'string' } } },
};

function operation(
  operationId: FileTransferOperation['operationId'],
  summary: string,
  description: string,
  permission: PublicApiPermission,
  extra: Partial<Omit<OpenAPIV3_1.OperationObject, 'description' | 'x-openknowledge'>>,
): OpenAPIV3_1.OperationObject {
  const transfer = FILE_TRANSFER_OPERATIONS.find((entry) => entry.operationId === operationId);
  if (transfer === undefined) throw new Error(`${operationId} is not a file-transfer operation`);
  return {
    operationId,
    summary,
    tags: [fileTransferTag.name],
    security: credentialPolicySecurity(transfer.credentials),
    'x-stability-level': 'stable',
    parameters: [brain],
    ...extra,
    description: renderPermissionDescription(description, permission),
    'x-openknowledge': { permission },
    responses: {
      405: methodNotAllowed,
      ...extra.responses,
    },
  };
}

export const fileTransferErrors = [
  '- **Request bodies.** Send JSON as `application/json` and raw bytes as `application/octet-stream`. Avoid `multipart/form-data`.',
  '- **File types.** The API determines the type from the contents or, for empty files, the filename. Uploads that belong in a document, such as Markdown, code, configuration, text or diagrams, return `415` if you try to store them as files.',
  '- **Version checks.** A failed replacement condition returns the current version in the `ETag` header. A completed upload reports the version it stored as `result.storedEtag`, which stays the same after someone replaces the file, while `result.asset.etag` is the file’s current version. A create answer of kind `existing_asset` gives the file’s current version as `asset.etag`; a create repeated with your own `idempotencyKey` replays that first answer unchanged. Send a tag as `ifMatch` to replace only the version it names.',
  '- **Account mismatch.** If `openknowledge-expected-principal-id` differs from the authenticated account, the server returns `409` `PRINCIPAL_MISMATCH` with the `openknowledge-auth-error` header.',
].join('\n');

export const fileTransferTag = {
  name: 'file_transfer',
  'x-displayName': 'File transfer',
  description: [
    'Use these cloud endpoints for [file uploads](#tag/uploading-files). They have their own [size limits and retry rules](#tag/errors-and-limits) and use the standard error format. The standard 1 MiB limit does not apply. A [local server](#tag/local-server) serves only the upload part endpoint.',
    [
      '- **Uploads.** Check storage at `/v1/brains/{brainId}/uploads/usage`. Send each part with `PUT` to `/v1/brains/{brainId}/uploads/{uploadId}/parts/{partNumber}`. The create and refresh responses include these URLs. Use the JSON operations under Upload to manage the upload.',
      '- **Aliases.** You can also use `/v1/workspaces/{workspaceId}/brains/{brainId}` with IDs or aliases, for example `/v1/workspaces/acme/brains/handbook/uploads/usage`. This form does not accept the token from a part request.',
      '- **Authentication.** Use your [access token](#tag/authentication). For part uploads by brain ID, you can also use the upload’s part token. The same [origin restrictions](#tag/errors-and-limits) apply to both.',
      '- **Permissions.** Reading usage requires `can_view`. Only the uploader can send parts and needs `can_edit`.',
      '- **Success.** Uploading a part returns `200`, including on retries.',
    ].join('\n'),
  ].join('\n\n'),
};

export const fileTransferGuides = [
  {
    name: 'Uploading files',
    description: [
      'Use `/v1/brains/{brainId}/uploads` to manage uploads. Send the file contents to the [File transfer](#tag/file-transfer) endpoint.',
      [
        '1. **Start the upload.** Call `brains_uploads_create` with a stable `idempotencyKey` and a JSON body of up to 16 KiB. If `kind` is `existing_asset` or `existing_document`, skip the remaining steps. Otherwise, use the returned `id` as `uploadId`.',
        '2. **Send the parts.** Use `PUT` with raw bytes, `Content-Length` and `openknowledge-sha256` for each part. In `single` mode, send the whole file as part 1. In `parts` mode, send `partCount` parts of `partSize` bytes each. The last part can be smaller. Send at most `maxConcurrentParts` at once.',
        '3. **Finish the upload.** Call `brains_uploads_complete`. You can safely repeat this request.',
      ].join('\n'),
      [
        '- **Limits.** Check `uploadLimits.maxSize` in `brains_server_get` for the maximum file size. A single-part upload is at most 20 MiB. For larger files, multipart parts are 8 MiB each except the last.',
        '- **Resuming.** Retry with the same account, `idempotencyKey` and body. If you get an upload ID, check `status` with `brains_uploads_get`. For `complete`, use `result`. Resume only if the status is `uploading`. If you requested `descriptors`, call `brains_uploads_refresh` for new part requests. Resend only parts missing from `partsReceived`, using identical bytes. Respect `Retry-After`.',
        '- **Repeating a create with your key.** An `existing_asset` or `existing_document` first response is replayed unchanged, with its `asset` or `document` as it was then. After the upload completed, a repeat returns `201` with `kind: "upload"` and the same `id`. Once that file is no longer in the brain, a repeat starts a new upload for a `new` target and returns `404` with `data.resource` `asset` for a `replace` target.',
        '- **Repeating a create without a key.** If you request `descriptors` without a key, the server derives one from the request. While the previous upload is `uploading`, a repeat returns it with fresh part requests. Once it is `complete`, a repeat returns `200` with `existing_asset`, its `uploadId` and the asset as it is now, or `existing_document` when the upload made a Markdown document that still matches. If the asset is no longer in the brain, a repeat starts a new upload for a `new` target and returns `404` with `data.resource` `asset` for a `replace` target. After `incomplete`, a repeat starts a new upload.',
        '- **Expiry.** Uploads with `descriptors` or `agentHold` expire after 30 minutes without a new part. Other uploads expire after 24 hours of inactivity. All uploads expire within six days of creation.',
        '- **Stopping.** Call `brains_uploads_delete` to discard the upload and release the filename. This does not create a document or insert a link.',
      ].join('\n'),
    ].join('\n\n'),
  },
];

export const fileTransferOpenApi: {
  paths: OpenAPIV3_1.PathsObject;
  components: {
    schemas: Record<string, OpenAPIV3_1.SchemaObject>;
  };
} = {
  paths: {
    [FILE_TRANSFER_UPLOAD_USAGE.path]: {
      [FILE_TRANSFER_UPLOAD_USAGE.method]: operation(
        'brains_uploads_usage_get',
        'Get brain asset storage',
        'Returns asset storage: stored assets, their earlier versions, deleted assets until cleanup finishes, and space reserved for active uploads (`reservedBytes`). `usedBytes` can be higher than `usage.assetStorage.used` from `brains_get`, which counts only current assets. Each upload is checked against `limitBytes` when it starts: one that reaches `warnAtBytes` returns a `storage_near_limit` warning, and one that would exceed `limitBytes` returns `507` `STORAGE_QUOTA_EXCEEDED`. Unlike `stopBytes` in `brains_usage_get`, `limitBytes` has no `full` state to wait out. For document storage, see `brains_usage_get`.',
        memberPermission,
        {
          parameters: [brain, ifMatch('current storage usage for this brain')],
          responses: { 200: response('FileTransferStorageUsage', 'Current storage figures.') },
        },
      ),
    },
    [FILE_TRANSFER_UPLOAD_PART.path]: {
      [FILE_TRANSFER_UPLOAD_PART.method]: operation(
        'brains_uploads_parts_upload',
        'Send an upload part',
        'Sends one part as raw bytes. Calculate SHA-256 for this part only. Resending a part replaces it while the upload is active. If its digest differs from the declared value, the API returns `400` `CONTENT_MISMATCH`.\n\nFor `409` `CONCURRENT_OPERATION`, wait for the delay in `Retry-After` and check `data.concurrencyReason`.\n\n- For `brain_busy`, `part_busy` or `part_interrupted`, resend this part with identical bytes.\n- For `parts_reset`, resend all parts starting with part 1.',
        editingUploaderPermission,
        {
          parameters: [
            brain,
            uploadId,
            ifMatch('a part already received at this number for this upload'),
            {
              in: 'path',
              name: 'partNumber',
              required: true,
              description:
                'Part number from 1 to `partCount`. For `single` uploads, send the entire file as part 1.',
              schema: { type: 'integer', minimum: 1, maximum: 99999 },
            },
            ...binaryHeaders,
            header(
              CONNECTION_TYPE_PARAMETER.name,
              'Which OpenKnowledge app sent the part. A part may leave it out: the upload is credited to the writer named when it was created. A value not listed is refused with `400`.',
              false,
              { type: 'string', enum: [...CLIENT_CONNECTION_TYPES] },
            ),
            header(
              FOLDER_SYNC_IDENTITY_HEADER.protocol,
              'Folder sync protocol version. Only the OpenKnowledge folder sync client needs this header. When enforcement is enabled, a missing or unsupported version from that client returns `409` `UPGRADE_REQUIRED`.',
            ),
            header(
              FOLDER_SYNC_IDENTITY_HEADER.binding,
              'The synced folder, as `<bindingId>.<incarnationId>`. Only the OpenKnowledge folder sync client needs this header. When enforcement is enabled, it must match the upload’s binding, or the request returns `409` `UPGRADE_REQUIRED`, `FOLDER_SYNC_BINDING_NOT_CURRENT` or `FOLDER_SYNC_OPERATION_REQUIRED`.',
            ),
          ],
          requestBody: binary,
          responses: { 200: response('FileTransferUploadPart', 'Part recorded.') },
        },
      ),
    },
    [FILE_TRANSFER_IMPORT_ROUTES.register.path]: {
      [FILE_TRANSFER_IMPORT_ROUTES.register.method]: operation(
        'brains_imports_register',
        'Register or resume a brain import',
        `Starts an import in an empty brain or resumes an existing import. Use the manifest from a matching release. Set \`formatVersion\` to ${IMPORT_FORMAT_VERSION} and match the destination’s \`migrationTag\`.\n\nReuse the same \`importId\` and manifest to get the current \`status\` and \`nextBatchNumber\`. A different manifest returns \`409\` \`IMPORT_ATTEMPT_MISMATCH\`. A different ID during an active import returns \`409\` \`IMPORT_ATTEMPT_ACTIVE\`. If you get \`409\` \`IMPORT_CLEANUP_PENDING\`, call \`DELETE\` with the previous \`importId\`, or register again after \`Retry-After\`.`,
        importPermission,
        {
          parameters: [brain, importId, ifMatch('an active import with this ID')],
          requestBody: json('FileTransferImportRegister'),
          responses: {
            200: response('FileTransferImportState', 'Existing import resumed.'),
            201: response('FileTransferImportState', 'Import registered.'),
          },
        },
      ),
      [FILE_TRANSFER_IMPORT_ROUTES.cancel.method]: operation(
        'brains_imports_delete',
        'Cancel an unfinished import',
        'Cancels the import, removes staged assets and imported records, and sets `status` to `canceled`. Repeating `DELETE` finishes any pending cleanup and returns `200`.\n\n- `404` `NOT_FOUND` with `data.resource` `import` means the import ID is unknown.\n- `409` `IMPORT_ALREADY_SEALED` means the import is complete.\n- `409` `IMPORT_ATTEMPT_ACTIVE` means another import is in progress.\n- After `503` `STORAGE_ERROR`, retry after `Retry-After` until you receive `200`. New registrations return `409` `IMPORT_CLEANUP_PENDING` until cleanup finishes.',
        cancelPermission,
        {
          parameters: [brain, importId, ifMatch('an active or canceled import with this ID')],
          responses: {
            200: response('FileTransferImportState', 'Import canceled and staged content removed.'),
          },
        },
      ),
    },
    [FILE_TRANSFER_IMPORT_ROUTES.batch.path]: {
      [FILE_TRANSFER_IMPORT_ROUTES.batch.method]: operation(
        'brains_imports_batches_submit',
        'Import a batch of records',
        `Imports one batch of records of a single \`kind\`, from batch 1, in dependency order: ${IMPORT_RECORD_KINDS.join(', ')}. A failed batch changes nothing; check \`data.recordIndex\` and \`data.field\`.\n\nAn identical resend returns \`duplicate=true\`, a reused number with other data \`IMPORT_BATCH_CONFLICT\`, and a skipped number \`IMPORT_BATCH_OUT_OF_ORDER\`; both give \`data.expectedBatchNumber\`. Reaching \`stopBytes\` returns \`STORAGE_FULL\`; leave room for each page’s Markdown at sealing.`,
        importPermission,
        {
          parameters: [
            brain,
            importId,
            ifMatch('a batch already applied at this number for this import'),
            {
              in: 'path',
              name: 'batchNumber',
              required: true,
              description:
                'Batch number from 1 to the manifest’s `batches`. Send batches in order.',
              schema: { type: 'integer', minimum: 1 },
            },
          ],
          requestBody: json('FileTransferImportBatchRequest'),
          responses: {
            200: response(
              'FileTransferImportBatchResult',
              'Batch applied or recognized as an exact replay.',
            ),
          },
        },
      ),
    },
    [FILE_TRANSFER_IMPORT_ROUTES.asset.path]: {
      [FILE_TRANSFER_IMPORT_ROUTES.asset.method]: operation(
        'brains_imports_asset_upload',
        'Import asset bytes',
        'After sending all batches, upload each asset as a single raw request body. URL-encode its relative `path` in the query. Reusing the same path and hash returns `deduped=true`. Sealing registers the asset. A `408` `REQUEST_TIMEOUT` means the server did not store the asset. Resend it.',
        importPermission,
        {
          parameters: [
            brain,
            importId,
            ifMatch('an attachment already stored at this path for this import'),
            {
              in: 'query',
              name: 'path',
              required: true,
              description: 'URL-encoded asset path relative to the brain root.',
              schema: { type: 'string' },
            },
            ...binaryHeaders,
            header(
              'openknowledge-skill-file',
              'Set to `1` for a companion file in a folder with an imported `SKILL.md`; it cannot be named `SKILL.md` in any case. It is stored unchanged and served as an `application/octet-stream` attachment, without registering it for agent discovery.',
              false,
              { type: 'string', const: '1' },
            ),
          ],
          requestBody: binary,
          responses: { 200: response('FileTransferImportAssetResult', 'Asset bytes stored.') },
        },
      ),
    },
    [FILE_TRANSFER_IMPORT_ROUTES.seal.path]: {
      [FILE_TRANSFER_IMPORT_ROUTES.seal.method]: operation(
        'brains_imports_seal',
        'Verify and seal an import',
        [
          'Verifies the imported data, registers the assets and makes the brain available. Send all batches before sealing. Repeating a successful request returns the saved receipt.\n\nFor `IMPORT_RECEIPT_MISMATCH`, the server returns its receipt in `data.receipt` and leaves the import open. For `STORAGE_FULL`, cancel the import and start a smaller one in the same brain.',
          'Calculate `expectedDigest` independently from the source.',
        ].join('\n\n'),
        importPermission,
        {
          parameters: [brain, importId, ifMatch('an active or sealed import with this ID')],
          requestBody: json('FileTransferImportSeal'),
          responses: {
            200: response(
              'FileTransferImportSealed',
              'Import sealed. Includes the receipt and the asset ID for each path.',
            ),
          },
        },
      ),
    },
  },
  components: {
    schemas: {
      ...referringToFieldModels(
        Object.fromEntries(
          Object.entries(schemas).map(([name, schema]) => {
            const io =
              name.includes('Request') ||
              name.endsWith('Create') ||
              name.endsWith('Register') ||
              name.endsWith('Seal') ||
              name.endsWith('Manifest') ||
              name.endsWith('Batch')
                ? 'input'
                : 'output';
            return [name, convertedSchema(schema, io)];
          }),
        ),
      ),
    },
  },
};
