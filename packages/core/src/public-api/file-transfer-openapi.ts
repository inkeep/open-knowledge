import { isDeepStrictEqual } from 'node:util';
import type { OpenAPIV3_1 } from '@orpc/openapi';
import { z } from 'zod';
import { CLIENT_CONNECTION_TYPES } from '../client-version.ts';
import { ARCHIVE_MAX_TEXT_BYTES } from '../constants/cloud.ts';
import { ImportAttemptIdSchema, ResourceIdSchemas } from '../resource-ids.ts';
import {
  DescribedProblemDetailsSchema,
  type ProblemType,
  problemType,
} from '../schemas/api/_envelope.ts';
import {
  StorageUsageSchema,
  type UploadLifecycleProblemType,
  UploadPartResponseSchema,
  UploadProblemSchema,
  type UploadProblemType,
} from '../schemas/api/uploads.ts';
import {
  problemNameOfCode,
  uploadProblemName,
  uploadProblemStatus,
} from '../uploads/problem-answer.ts';
import { CONNECTION_TYPE_PARAMETER } from './agent-headers.ts';
import { BrainAuthorizationRefusalSchema } from './brain-content-schemas.ts';
import { brainRefusalReasons } from './capabilities.ts';
import { credentialPolicySecurity } from './credential-policy.ts';
import { BRAIN_ACCESS_CAUSE_CODES } from './errors/causes/brain.ts';
import { CAUSES, type CauseCode, ERROR_STATUSES, nameOf } from './errors/causes/index.ts';
import type { ErrorName } from './errors/names.ts';
import { CapacityNoticeSchema } from './families/capacity.ts';
import {
  FILE_TRANSFER_IMPORT_ROUTES,
  FILE_TRANSFER_OPERATIONS,
  FILE_TRANSFER_UPLOAD_PART,
  FILE_TRANSFER_UPLOAD_USAGE,
  type FileTransferImportOperation,
  type FileTransferOperation,
} from './file-transfer-routes.ts';
import { FOLDER_SYNC_IDENTITY_HEADER } from './folder-sync-refusals.ts';
import {
  type GuardedOperation,
  type GuardRefusal,
  guardRefusalsOf,
  RETRY_AFTER_HEADERS,
} from './guard-refusals.ts';
import {
  IMPORT_FORMAT_VERSION,
  IMPORT_PATH_REASONS,
  IMPORT_RECORD_KINDS,
  ImportBatchSchema,
  ImportManifestSchema,
  UNSEALED_IMPORT_EXPIRY_MS,
} from './import-records.ts';
import { PROBLEM_MODEL } from './openapi-unlisted.ts';
import {
  brainRelationAction,
  type PublicApiPermission,
  renderPermissionDescription,
} from './permission.ts';
import { narrowedProblem, problemFamily, problemModelSchema } from './problem-model.ts';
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

const UNSEALED_IMPORT_EXPIRY_HOURS = UNSEALED_IMPORT_EXPIRY_MS / (60 * 60 * 1000);
const string = z.string();
const count = z.number().int().nonnegative();
const digest = z.string().regex(/^[0-9a-f]{64}$/);
const importIdField = ImportAttemptIdSchema.meta({
  description: 'UUID used to register the import. Reuse it in all subsequent requests.',
});
const batchNumber = z.number().int().positive();
const receipt = z
  .object({
    formatVersion: z.literal(1).meta({ description: 'Receipt encoding version. Always `1`.' }),
    digest: digest.meta({
      description:
        'SHA-256 of the entire receipt stream in lowercase hexadecimal. The server compares it with `expectedDigest` when sealing the import.',
    }),
    counts: z
      .object({
        folders: count.meta({ description: 'Active folders.' }),
        docs: count.meta({ description: 'Active documents.' }),
        symlinks: count.meta({ description: 'Active symbolic links.' }),
        updates: count.meta({ description: 'Updates to active documents.' }),
        events: count.meta({ description: 'Catalog events excluding assets.' }),
        threads: count.meta({ description: 'Comment threads.' }),
        messages: count.meta({ description: 'Comment messages.' }),
      })
      .meta({
        id: 'ImportReceiptCounts',
        description: 'Imported record counts by type.',
      }),
    documents: z
      .array(
        z
          .object({
            documentId: string.meta({ description: 'ID of the imported document.' }),
            digest: digest.meta({
              description:
                'SHA-256 of the document’s `D`, `U` and `X` lines in lowercase hexadecimal.',
            }),
          })
          .meta({ description: 'Digest of a single document.' }),
      )
      .meta({
        id: 'ImportReceiptDocuments',
        description: 'Per-document digests, ordered by `documentId`.',
      }),
  })
  .meta({
    description:
      'Summarizes imported folders, documents, history and comments. Excludes assets. See [Import receipt](#tag/import-receipt) for the encoding.',
  });
const namedReceipt = receipt.meta({ id: 'FileTransferImportReceipt' });
const state = z
  .object({
    status: responseEnum(['importing', 'sealed', 'cancelled'], {
      description:
        'An `importing` brain accepts batches and assets. The `status` changes to `sealed` on completion or `cancelled` after cancellation or expiry and removal of imported records.',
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
    receipt: namedReceipt
      .nullable()
      .meta({ description: 'Receipt for a sealed import, or `null` until it is sealed.' }),
  })
  .meta({ description: 'Import status after registration or cancellation.' });

const ACTION_REFUSAL_CODES = [...BRAIN_ACCESS_CAUSE_CODES, 'UNAUTHORIZED'] as const;

const actionRefusals: readonly ErrorName[] = ACTION_REFUSAL_CODES.map(problemNameOfCode);

const actionRefusalStatus: Readonly<Partial<Record<ErrorName, number>>> = Object.fromEntries(
  ACTION_REFUSAL_CODES.map((code) => [problemNameOfCode(code), ERROR_STATUSES[code]]),
);

const importRefusalStatus: Readonly<Partial<Record<ErrorName, number>>> = {
  ...actionRefusalStatus,
  'invalid-request': 400,
  'content-mismatch': 400,
  'not-an-import': 404,
  'import-not-found': 404,
  'request-timeout': 408,
  'not-importing': 409,
  'already-sealed': 409,
  'attempt-mismatch': 409,
  'attempt-active': 409,
  'destination-not-empty': 409,
  'batch-conflict': 409,
  'out-of-order': 409,
  'unexpected-batch': 409,
  'batches-incomplete': 409,
  'asset-path-taken': 409,
  'receipt-mismatch': 409,
  'cleanup-pending': 409,
  'payload-too-large': 413,
  'format-version': 422,
  'source-schema-newer': 422,
  'source-schema-older': 422,
  'invalid-record': 422,
  'orphaned-folder': 422,
  'reserved-path': 422,
  'secret-path': 422,
  'batch-rejected': 422,
  'document-too-large': 422,
  'invalid-asset-path': 422,
  'asset-conflict': 422,
  'rate-limited': 429,
  'storage-error': 503,
  'storage-full': 507,
  'storage-limit-reached': 507,
};

type ImportRefusalCode = ErrorName;

function importRefusalStatusOf(code: ImportRefusalCode): number {
  const status = importRefusalStatus[code];
  if (status === undefined) throw new Error(`The ${code} import error has no status`);
  return status;
}

function declaredRefusals(codes: readonly ImportRefusalCode[]): ImportRefusalCode[] {
  return (Object.keys(importRefusalStatus) as ImportRefusalCode[]).filter((code) =>
    codes.includes(code),
  );
}

function problemTypes(codes: readonly ErrorName[]): [ProblemType, ...ProblemType[]] {
  return codes.map(problemType) as [ProblemType, ...ProblemType[]];
}

type UploadRefusalCode = UploadProblemType extends `urn:openknowledge:error:${infer Code}`
  ? Code
  : never;

function uploadProblemType(code: UploadRefusalCode): UploadLifecycleProblemType {
  return `urn:openknowledge:error:${code}` as UploadLifecycleProblemType;
}

const uploadRefusalStatus = new Map<ErrorName, number>();

function publishedUploadRefusal(code: UploadRefusalCode): ErrorName {
  const type = uploadProblemType(code);
  const name = uploadProblemName(type);
  uploadRefusalStatus.set(name, uploadProblemStatus(type));
  return name;
}

function uploadRefusalStatusOf(name: ErrorName): number {
  const status = uploadRefusalStatus.get(name) ?? actionRefusalStatus[name];
  if (status === undefined) throw new Error(`The ${name} upload error has no status`);
  return status;
}

function uploadOperationRefusals(codes: readonly UploadRefusalCode[]): ErrorName[] {
  return [...new Set([...actionRefusals, ...codes.map(publishedUploadRefusal)])].sort(
    (a, b) => uploadRefusalStatusOf(a) - uploadRefusalStatusOf(b) || a.localeCompare(b),
  );
}

type UploadTransferOperation = 'usage' | 'part';

const uploadRefusals = {
  usage: [],
  part: [
    'invalid-request',
    'content-mismatch',
    'part-size-mismatch',
    'forbidden',
    'upload-not-found',
    'api-timeout',
    'upload-state-conflict',
    'concurrent-operation',
    'asset-uploading',
    'asset-name-refused',
    'unsupported-asset-type',
    'rate-limited',
    'storage-error',
    'internal',
  ],
} as const satisfies Record<UploadTransferOperation, readonly UploadRefusalCode[]>;

const UPLOAD_PROBLEM = problemFamily(
  'UploadProblem',
  UploadProblemSchema,
  'Upload error in `application/problem+json` format. Optional fields depend on the error type.',
);

function uploadProblem(operation: UploadTransferOperation): OpenAPIV3_1.SchemaObject {
  return narrowedProblem(
    UploadProblemSchema.extend({
      type: z.enum(problemTypes(uploadOperationRefusals(uploadRefusals[operation]))),
    }),
    { family: UPLOAD_PROBLEM },
  );
}

const importBoundaryRefusals = [
  'insufficient-role',
  'not-an-import',
  'brain-action-stale',
] as const satisfies readonly ImportRefusalCode[];
const importJsonRefusals = [
  ...importBoundaryRefusals,
  'invalid-request',
  'payload-too-large',
] as const satisfies readonly ImportRefusalCode[];
const importAttemptRefusals = [
  'import-not-found',
  'not-importing',
  'already-sealed',
] as const satisfies readonly ImportRefusalCode[];

const importRefusals = {
  register: [
    ...importJsonRefusals,
    'already-sealed',
    'attempt-mismatch',
    'attempt-active',
    'destination-not-empty',
    'cleanup-pending',
    'format-version',
    'source-schema-newer',
    'source-schema-older',
    'storage-limit-reached',
  ],
  cancel: [
    ...importBoundaryRefusals,
    ...importAttemptRefusals,
    'attempt-active',
    'invalid-request',
    'storage-error',
  ],
  batch: [
    ...importJsonRefusals,
    ...importAttemptRefusals,
    'batch-conflict',
    'out-of-order',
    'unexpected-batch',
    'invalid-record',
    'orphaned-folder',
    'reserved-path',
    'secret-path',
    'batch-rejected',
    'storage-full',
  ],
  asset: [
    ...importBoundaryRefusals,
    ...importAttemptRefusals,
    'invalid-request',
    'request-timeout',
    'batches-incomplete',
    'asset-path-taken',
    'payload-too-large',
    'invalid-asset-path',
    'content-mismatch',
    'rate-limited',
    'storage-error',
    'storage-full',
  ],
  seal: [
    ...importJsonRefusals,
    ...importAttemptRefusals,
    'batches-incomplete',
    'receipt-mismatch',
    'invalid-record',
    'batch-rejected',
    'document-too-large',
    'asset-conflict',
    'storage-full',
  ],
} as const satisfies Record<FileTransferImportOperation, readonly ImportRefusalCode[]>;

function importOperationRefusals(operation: FileTransferImportOperation): ImportRefusalCode[] {
  return declaredRefusals([...importRefusals[operation], ...actionRefusals]);
}

function importProblem(operation: FileTransferImportOperation): OpenAPIV3_1.SchemaObject {
  return narrowedProblem(
    ImportProblemSchema.extend({
      type: z.enum(problemTypes(importOperationRefusals(operation))),
    }),
    { family: IMPORT_PROBLEM },
  );
}

const importProblemDetails = {
  permission: BrainAuthorizationRefusalSchema.shape.permission,
  retryable: BrainAuthorizationRefusalSchema.shape.retryable.optional().meta({
    description:
      'Whether to retry the error. Only `brain-action-stale` (`503`) and `request-timeout` (`408`) support retries.',
  }),
  reasons: brainRefusalReasons(
    'a `type` naming a refused brain permission, such as `urn:openknowledge:error:insufficient-role`,',
  ).optional(),
  capacity: CapacityNoticeSchema.optional().meta({
    description:
      'Storage usage before a `storage-full` error. Omitted if the brain was in the `ok` state. If the state was `near_full`, this request would have reached `stopBytes`. Its `message` matches `detail`. Earlier batches remain until the import is cancelled or expires.',
  }),
  issues: z.array(string).optional().meta({
    description:
      'Up to 20 validation errors for `invalid-request`. Each entry uses `path: message`, where `path` identifies a request field such as `batch.records.3.createdAt`.',
  }),
  expectedBatchNumber: batchNumber.optional().meta({
    description: 'Next batch number for `batch-conflict`, `out-of-order` or `batches-incomplete`.',
  }),
  batches: count.optional().meta({
    description: 'Batch count from the manifest for `unexpected-batch` or `batches-incomplete`.',
  }),
  reason: responseEnum(IMPORT_PATH_REASONS).optional().meta({
    description:
      'Why: `invalid_path` or `reserved_path` (invalid path or multi-segment name), `secret_path` (credentials such as `.env`), `ignored_path` (temporary or AppleDouble), `case_clash` (differ only by case or Unicode form), `name_collision` (two Markdown documents share a name). For others, rename or omit the item.',
  }),
  path: string.optional().meta({
    description:
      'Path that caused the error: the existing item’s for `asset-path-taken`, `case_clash` or `name_collision` (asset names ignore case), the incoming item’s for `invalid_path`, `reserved-path`, `secret-path` or `document-too-large`. Document paths include `extension`, `.md` when null.',
  }),
  recordIndex: count.optional().meta({
    description:
      'Zero-based index in `records` of the entry that caused `invalid-record`, `orphaned-folder`, `reserved-path`, `secret-path` or `batch-rejected`.',
  }),
  field: string.optional().meta({
    description: 'Request field that caused the error, such as `name` or `sequence`.',
  }),
  receipt: namedReceipt
    .optional()
    .meta({ description: 'Actual receipt for `receipt-mismatch`. The import stays open.' }),
  limitBytes: count.optional().meta({
    description:
      'Maximum request size in bytes for `payload-too-large`. JSON requests allow 8 MiB. For assets, `detail` includes the filename and size limit.',
  }),
};

const ImportProblemSchema = DescribedProblemDetailsSchema.extend(importProblemDetails);

const IMPORT_PROBLEM = problemFamily(
  'ImportProblem',
  ImportProblemSchema,
  'Import error in `application/problem+json` format. Optional fields depend on the error type.',
);

function guardedTransfer(operation: FileTransferOperation): GuardedOperation {
  return {
    operationId: operation.operationId,
    method: operation.method.toUpperCase(),
    path: operation.path,
    effect: undefined,
  };
}

function guardProblem(refusal: GuardRefusal): ErrorName {
  if (refusal.problem === undefined)
    throw new Error(
      `The ${refusal.code} guard refusal fronts a file transfer but has no problem type`,
    );
  return refusal.problem;
}

const TRANSFER_GUARD_REFUSALS = guardRefusalsOf('cloud').filter((refusal) =>
  FILE_TRANSFER_OPERATIONS.some((operation) => refusal.appliesTo(guardedTransfer(operation))),
);

const GUARD_PROBLEM_TYPES = [...new Set(TRANSFER_GUARD_REFUSALS.map(guardProblem))].map(
  problemType,
) as [ProblemType, ...ProblemType[]];

function guardRefusalProblem(): OpenAPIV3_1.SchemaObject {
  return narrowedProblem(
    DescribedProblemDetailsSchema.extend({ type: z.enum(GUARD_PROBLEM_TYPES) }),
    { description: 'The request failed before the transfer began. Check `type` for the cause.' },
  );
}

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
          'Receipt digest from the source brain as 64 lowercase hexadecimal digits. Compute it independently. Never copy the digest from a server response.',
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
        description: 'SHA-256 of the asset bytes, as 64 lowercase hexadecimal digits.',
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
      id: importIdField.meta({ description: 'ID of the sealed import.' }),
      receipt: namedReceipt,
      assets: count.meta({
        description: 'Number of assets registered when the import was sealed.',
      }),
      assetRecords: z
        .array(
          z
            .object({
              path: string.meta({ description: 'Brain-relative path of the asset.' }),
              assetId: string.meta({ description: 'ID of the registered asset.' }),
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
const etag: OpenAPIV3_1.HeaderObject = {
  description:
    'Current quoted asset tag if the replacement condition fails. Successful uploads return their tags in the JSON body instead.',
  schema: { type: 'string' },
};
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
  description: `Upload ID from the create response (\`id\`). ${idFormsDescription('upload')}`,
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

function refusalResponses<Code extends string>(
  codes: readonly Code[],
  statusOf: (code: Code) => number,
  respond: (status: number, codes: readonly Code[]) => OpenAPIV3_1.ResponseObject,
): OpenAPIV3_1.ResponsesObject {
  const grouped = new Map<number, Code[]>();
  for (const code of codes)
    grouped.set(statusOf(code), [...(grouped.get(statusOf(code)) ?? []), code]);
  return Object.fromEntries(
    [...grouped].map(([status, refused]) => [
      String(status),
      {
        ...respond(status, refused),
        'x-openknowledge-problem-types': { handler: refused, guard: [] },
      },
    ]),
  );
}

const authenticationChallenge: OpenAPIV3_1.HeaderObject = {
  description: 'Bearer authentication challenge.',
  schema: { type: 'string' },
};

const retryBearingRefusalCodes: ReadonlySet<ErrorName> = new Set<ErrorName>([
  'upload-not-found',
  'rate-limited',
  ...(Object.keys(CAUSES) as CauseCode[])
    .filter((code) => CAUSES[code].retryable !== false)
    .map((code) => nameOf(code) as ErrorName),
]);

function refusalHeaders(codes: readonly ErrorName[], refusals: readonly GuardRefusal[] = []) {
  const headers: Record<string, OpenAPIV3_1.HeaderObject> = {};
  const sent = new Map<string, { header: OpenAPIV3_1.HeaderObject; problems: Set<ErrorName> }>();
  function addHeader(name: string, header: OpenAPIV3_1.HeaderObject, problem: ErrorName) {
    const entry = sent.get(name) ?? { header, problems: new Set<ErrorName>() };
    entry.problems.add(problem);
    sent.set(name, entry);
  }

  for (const code of codes)
    if (retryBearingRefusalCodes.has(code))
      addHeader('Retry-After', RETRY_AFTER_HEADERS['Retry-After'], code);
  if (codes.includes('connection-unauthorized'))
    addHeader('WWW-Authenticate', authenticationChallenge, 'connection-unauthorized');
  if (codes.includes('precondition-failed')) headers.ETag = etag;
  for (const refusal of refusals)
    for (const [name, header] of Object.entries(refusal.headers))
      addHeader(name, header, guardProblem(refusal));

  for (const [name, { header, problems }] of sent) {
    const names = [...problems]
      .toSorted()
      .map((problem) => `\`${problem}\``)
      .join(', ');
    headers[name] = {
      ...header,
      description: `${header.description ?? ''} May accompany ${names}.`.trim(),
    };
  }
  return Object.keys(headers).length > 0 ? { headers } : {};
}

const uploadErrors = (operation: UploadTransferOperation) =>
  refusalResponses(
    uploadOperationRefusals(uploadRefusals[operation]),
    uploadRefusalStatusOf,
    (_status, refused) => ({
      description: `Possible error names include ${refused.join(', ')}.`,
      content: {
        'application/problem+json': { schema: uploadProblem(operation) },
      },
      ...refusalHeaders(refused),
    }),
  );

const importErrors = (operation: FileTransferImportOperation) =>
  refusalResponses(
    importOperationRefusals(operation),
    importRefusalStatusOf,
    (_status, refused) => ({
      description: `Possible error names include ${refused.join(', ')}.`,
      content: {
        'application/problem+json': { schema: importProblem(operation) },
      },
      ...refusalHeaders(refused),
    }),
  );

const methodNotAllowed: OpenAPIV3_1.ResponseObject = {
  description:
    'Unsupported HTTP method. The response is plain text. See `Allow` for supported methods.',
  headers: { Allow: { description: 'Supported HTTP methods.', schema: { type: 'string' } } },
};

export interface ProblemTypeListing<Name extends string = string> {
  readonly handler: readonly Name[];
  readonly guard: readonly Name[];
}

type RefusalResponse = OpenAPIV3_1.ResponseObject & {
  readonly 'x-openknowledge-problem-types'?: ProblemTypeListing<ErrorName>;
};

function guardResponse(
  handler: RefusalResponse | undefined,
  refusals: readonly GuardRefusal[],
): RefusalResponse {
  const guard = [...new Set(refusals.map(guardProblem))].toSorted();
  const handled = handler?.content?.['application/problem+json']?.schema;
  const handlerTypes = handler?.['x-openknowledge-problem-types']?.handler ?? [];
  const added = guard.filter((type) => !handlerTypes.includes(type));
  return {
    description: `Possible error names include ${[...handlerTypes, ...added].join(', ')}.`,
    content: {
      'application/problem+json': {
        schema:
          handled === undefined
            ? guardRefusalProblem()
            : {
                anyOf: [handled, guardRefusalProblem()],
                description: 'Check `type` for the cause and `detail` for an explanation.',
              },
      },
    },
    ...refusalHeaders(handlerTypes, refusals),
    'x-openknowledge-problem-types': { handler: handlerTypes, guard },
  };
}

function withGuardRefusals(
  operationId: FileTransferOperation['operationId'],
  errors: OpenAPIV3_1.ResponsesObject,
): OpenAPIV3_1.ResponsesObject {
  const transfer = FILE_TRANSFER_OPERATIONS.find((entry) => entry.operationId === operationId);
  if (transfer === undefined) throw new Error(`${operationId} is not a file-transfer operation`);
  const byStatus = new Map<string, GuardRefusal[]>();
  for (const refusal of TRANSFER_GUARD_REFUSALS)
    if (refusal.appliesTo(guardedTransfer(transfer))) {
      const status = String(ERROR_STATUSES[refusal.code]);
      byStatus.set(status, [...(byStatus.get(status) ?? []), refusal]);
    }
  const responses: Record<string, unknown> = { ...errors };
  for (const [status, refusals] of byStatus)
    responses[status] = guardResponse(responses[status] as RefusalResponse | undefined, refusals);
  return responses as OpenAPIV3_1.ResponsesObject;
}

function operation(
  operationId: FileTransferOperation['operationId'],
  summary: string,
  description: string,
  permission: PublicApiPermission,
  errors: OpenAPIV3_1.ResponsesObject,
  extra: Partial<Omit<OpenAPIV3_1.OperationObject, 'description' | 'x-openknowledge'>>,
): OpenAPIV3_1.OperationObject {
  const transfer = FILE_TRANSFER_OPERATIONS.find((entry) => entry.operationId === operationId);
  if (transfer === undefined) throw new Error(`${operationId} is not a file-transfer operation`);
  return {
    operationId,
    summary,
    tags: ['File transfer'],
    security: credentialPolicySecurity(transfer.credentials),
    'x-stability-level': 'beta',
    parameters: [brain],
    ...extra,
    description: renderPermissionDescription(description, permission),
    'x-openknowledge': { permission },
    responses: {
      ...withGuardRefusals(operationId, errors),
      405: methodNotAllowed,
      ...extra.responses,
    },
  };
}

export const fileTransferErrors = [
  '- **Request bodies.** Send JSON as `application/json` and raw bytes as `application/octet-stream`. Avoid `multipart/form-data`.',
  '- **File types.** The API determines the type from the contents or, for empty files, the filename. Uploads that belong in a document, such as Markdown, code, configuration, text or diagrams, return `415` if you try to store them as files.',
  '- **Errors.** Expect `application/problem+json` except for `405`, which uses plain text. Check `type` for the error name prefixed with `urn:openknowledge:error:` and `detail` for an explanation.',
  '- **Version checks.** A failed replacement condition returns the current version in the `ETag` header. A completed upload reports the version it stored as `result.storedEtag`, which stays the same after someone replaces the file, while `result.asset.etag` is the file’s current version. A create answer of kind `existing_asset` gives the file’s current version as `asset.etag`; a create repeated with your own `idempotencyKey` replays that first answer unchanged. Send a tag as `ifMatch` to replace only the version it names.',
  '- **Retries.** If the response includes `Retry-After`, wait that many seconds before retrying. A missing header doesn’t mean a write is safe to repeat.',
  '- **Account mismatch.** If `openknowledge-expected-principal-id` differs from the authenticated account, the server returns `409` `principal-mismatch` with the `openknowledge-auth-error` header.',
].join('\n');

export const fileTransferTag = {
  name: 'File transfer',
  description: [
    'Use these cloud endpoints for [file uploads](#tag/uploading-files) and [brain imports](#tag/importing-a-brain). They have their own [size limits, errors and retry rules](#tag/errors-and-limits). The standard 1 MiB limit does not apply. A [local server](#tag/local-server) serves only the upload part endpoint.',
    [
      '- **Uploads.** Check storage at `/v1/brains/{brainId}/uploads/usage`. Send each part with `PUT` to `/v1/brains/{brainId}/uploads/{uploadId}/parts/{partNumber}`. The create and refresh responses include these URLs. Use the JSON operations under Upload to manage the upload.',
      '- **Imports.** Choose a UUID for `importId` and use `/v1/brains/{brainId}/imports/{importId}`.',
      '- **Aliases.** You can also use `/v1/workspaces/{workspaceId}/brains/{brainId}` with IDs or aliases, for example `/v1/workspaces/acme/brains/handbook/uploads/usage`. This form does not accept the token from a part request.',
      '- **Authentication.** Use your [access token](#tag/authentication). For part uploads by brain ID, you can also use the upload’s part token. The same [origin restrictions](#tag/errors-and-limits) apply to both.',
      '- **Permissions.** Reading usage requires `can_view`. Only the uploader can send parts and needs `can_edit`. Only the original Owner can manage an import. Cancellation requires `can_view`. Other import operations require `can_edit`.',
      '- **Success.** Import registration returns `201` for a new import and `200` when resuming one. Upload parts, import batches and import assets return `200` on success, including retries.',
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
        '- **Repeating a create with your key.** An `existing_asset` or `existing_document` first answer is replayed unchanged, with its `asset` or `document` as it was then. After the upload completed, a repeat returns `201` with `kind: "upload"` and the same `id`. Once that file is no longer in the brain, a repeat starts a new upload for a `new` target and returns `404` with `data.resource` `asset` for a `replace` target.',
        '- **Repeating a create without a key.** If you request `descriptors` without a key, the server derives one from the request. While the previous upload is `uploading`, a repeat returns it with fresh part requests. Once it is `complete`, a repeat returns `200` with `existing_asset`, its `uploadId` and the asset as it is now, or `existing_document` when the upload made a Markdown document that still matches. If the asset is no longer in the brain, a repeat starts a new upload for a `new` target and returns `404` with `data.resource` `asset` for a `replace` target. After `incomplete`, a repeat starts a new upload.',
        '- **Expiry.** Uploads with `descriptors` or `agentHold` expire after 30 minutes without a new part. Other uploads expire after 24 hours of inactivity. All uploads expire within six days of creation.',
        '- **Stopping.** Call `brains_uploads_end` to stop the upload or `brains_uploads_delete` to discard it and release the filename. Neither operation creates a document or inserts a link.',
      ].join('\n'),
    ].join('\n\n'),
  },
  {
    name: 'Importing a brain',
    description: [
      'Import an OpenKnowledge export into a new cloud brain. To add individual Markdown files, use the document API.',
      [
        '1. **Create an empty brain** with `POST /v1/workspaces/{workspaceId}/brains` and `contentSource` set to `local_import`.',
        '2. **Register the import.** Choose a UUID for `importId` and send the manifest to `PUT /v1/brains/{brainId}/imports/{importId}`. The export’s `migrationTag` must match the destination.',
        '3. **Send the batches.** Call `PUT …/imports/{importId}/batches/{batchNumber}` in order, starting at 1.',
        '4. **Send the assets** to `PUT …/imports/{importId}/asset`.',
        '5. **Seal the import.** Calculate `expectedDigest` from the source using [Import receipt](#tag/import-receipt). Send it to `POST …/imports/{importId}/seal`.',
      ].join('\n'),
      'To cancel the import and remove its data, call `DELETE …/imports/{importId}`.',
      [
        '- **Size limits.** Each JSON body can contain at most 8 MiB and each asset at most 20 MiB. Measure each JSON batch in UTF-8 bytes. Split oversized batches before registration, which fixes the batch count.',
        '- **Records.** Use one record type per batch, as defined in `FileTransferImportBatch`. Encode bytes as base64. Use RFC 3339 timestamps between `0000-01-01T00:00:00.000Z` and `9999-12-31T23:59:59.999Z` with up to three fractional digits. The import maps local owner IDs to the destination owner. Use a matching OpenKnowledge release to preserve document history.',
        `- **Document history.** For \`document_update\` and \`document_update_chunk\`, set \`epoch\` to the document’s \`currentEpoch\`. Each update’s \`actedAt\` must be at or after \`1970-01-01T00:00:00.000Z\`. Limit \`session\` and \`summary\` to ${ARCHIVE_MAX_TEXT_BYTES / 1024} KiB of UTF-8 text each.`,
        '- **Retries.** You can repeat each step. Resubmit the same `importId` and manifest to get the next batch number. The server skips identical batches and stores each asset with the same path and hash once. Repeating a seal returns the saved receipt. Repeating a cancellation returns `cancelled`.',
        `- **Expiry.** An unsealed import expires ${UNSEALED_IMPORT_EXPIRY_HOURS} hours after its last progress. Only the registration that starts the import, an applied batch and a newly stored asset count as progress. Expiry removes the imported records and staged assets, and later batch, asset and seal requests return \`409\` \`not-importing\`. Registering the same \`importId\` again starts over from batch 1, so send every batch and asset again.`,
        '- **During import.** Most other endpoints for this brain return `503` `brain-importing` until you seal the import. Follow `Retry-After` when present.',
        '- **After cancellation or expiry.** Wait for cleanup before starting another import. If registration returns `409` `cleanup-pending`, call `DELETE` with the previous `importId` to finish cleanup, or register again later.',
      ].join('\n'),
      'If the brain has no import or the `importId` is wrong, batch, asset and seal requests return `404` `import-not-found`. Cancellation does too unless the brain is sealed or another import is active.',
      '### Import conflicts (`409`)',
      [
        '| Type | Meaning |',
        '| --- | --- |',
        '| `not-importing` | The import was cancelled or expired. |',
        '| `attempt-active` | Registration or cancellation used a different `importId` from the active import. |',
        '| `attempt-mismatch` | This `importId` was registered with a different manifest. |',
        '| `already-sealed` | The import is finished. |',
        '| `cleanup-pending` | Cleanup for the cancelled or expired import is in progress. |',
      ].join('\n'),
      '**Verifying the import**\n\nCalculate `expectedDigest` from the normalized catalog, history, comments and folders. Exclude assets and request metadata. If sealing returns `receipt-mismatch`, check the source data and calculation. Never substitute the server’s digest.',
    ].join('\n\n'),
  },
  {
    name: 'Import receipt',
    description: [
      'Calculate `expectedDigest` before sealing an [import](#tag/importing-a-brain).',
      '### 1. Map the original IDs',
      'Map contributor IDs before computing the receipt.',
      [
        '- Convert valid `principal-<UUID>` IDs to `local-<UUID>` with a lowercase UUID. Existing `local-<UUID>` IDs must already be lowercase. Normalize `ownerLocalIds` the same way and skip invalid entries.',
        '- Keep the destination owner ID. Map each normalized ID in `ownerLocalIds` to it.',
        '- Keep `file-system`, `openknowledge-service`, `ok-generator` and IDs starting with `git-author-` or `agent-`.',
        '- For each remaining ID, hash the UTF-8 string `ok-import-contributor` followed by a NUL byte and the original ID. Use the first 32 lowercase hexadecimal digits of the SHA-256 hash.',
        '- Map `createdBy` in `comment_thread` and `comment_message`, and `principalId` in `catalog_event`, `document_update`, `comment_thread` and `comment_message`.',
        '- Leave out each `comment_thread` whose `createdBy` starts with `agent-`, with every `comment_message` in it, and each other `comment_message` whose `createdBy` starts with `agent-`. A `comment_message` whose thread the import never supplies is still refused.',
        '- Set `createdBy` to the destination owner for private threads. Each message keeps its own mapped author.',
        '- Leave null values unchanged.',
      ].join('\n'),
      '### 2. Encode each line',
      [
        '- For receipt format version 1, encode every line in UTF-8 and end it with a newline.',
        '- Separate the tag and each field with `|`.',
        '- Encode null as `∅` and bytes as `b:` followed by their SHA-256 hash. Convert timestamps to integer Unix milliseconds. Use `JSON.stringify` for all other values.',
        '- Write hashes in lowercase hexadecimal.',
        '- Treat missing author fields as null.',
      ].join('\n'),
      '### 3. Build the receipt',
      [
        'Sort each group by `id`. Write the groups in the order below. Parentheses show field order. Use `|` between fields in the actual receipt.\n\n1. **Folders.** Write `F(id, parentFolderId, name)`.',
        '2. **Documents.** Write `d(id, digest)` for each document. The digest is the SHA-256 hash of these lines in order.\n   - Start with `D(id, parentFolderId, name, currentEpoch)`.\n   - Add one `U(epoch, sequence, sha256(updateBytes), session, actedAt, summary, principalId, actorClientId, actorConnectionType, actorSessionId, actorSessionName)` per update, sorted by `epoch` and `sequence`. Append each `document_update_chunk` to the initial bytes in `chunkIndex` order before hashing the update.\n   - End with `X(sha256(source))`, where `source` is the replayed Y.Text content for the current epoch.',
        '3. **Symbolic links.** Write `L(id, parentFolderId, name, target, targetKind)`. Use `page` for `document`, `file` for `asset` and keep other values unchanged.',
        '4. **Catalog events.** Write `E(id, documentId, folderId, symlinkId, operation, fromName, toName, session, actedAt, summary, principalId, actorClientId, actorConnectionType, actorSessionId, actorSessionName)`.',
        '5. **Comment threads.** Write `T(id, documentId, target, visibility, createdBy, status, createdAt, updatedAt, principalId, actorClientId, actorConnectionType, actorSessionId, actorSessionName)`.',
        '6. **Comment messages.** Write `M(id, threadId, createdBy, sha256(body), createdAt, updatedAt, principalId, actorClientId, actorConnectionType, actorSessionId, actorSessionName)`.',
      ].join('\n'),
      'Set `expectedDigest` to the SHA-256 hash of the complete receipt stream.',
      '### Example',
      'Register a single folder with `batches=1`, `counts={"folder":1}`, `ownerLocalIds=[]`, `formatVersion=3` and the matching migration tag and count. Send this request body to `batches/1`.\n\n```json\n{\n  "batch": {\n    "kind": "folder",\n    "records": [{\n      "id": "11111111-1111-4111-8111-111111111111",\n      "parentFolderId": null,\n      "name": "Imported",\n      "nameFold": "Imported",\n      "sortKey": null,\n      "sortUnicodeKey": null,\n      "sortUpperRank": null,\n      "sortLowerRank": null,\n      "contentModifiedAt": "2026-12-01T09:30:00.000Z",\n      "createdAt": "2026-12-01T09:30:00.000Z",\n      "updatedAt": "2026-12-01T09:30:00.000Z"\n    }]\n  }\n}\n```\n\nThe receipt contains one line, `F|"11111111-1111-4111-8111-111111111111"|∅|"Imported"`, followed by a newline. Its SHA-256 is `5a90977b4422da34e831313845d35a901eeb5d8621cf597203a933a254dc09f5`. Uploading `Imported/example.png` after this batch leaves the digest unchanged. Use the same `importId` and this digest to seal the import.',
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
        'Returns asset storage: stored assets, their earlier versions, deleted assets until cleanup finishes, and space reserved for active uploads (`reservedBytes`). `usedBytes` can be higher than `usage.assetStorage.used` from `brains_get`, which counts only current assets. Each upload is checked against `limitBytes` when it starts: one that reaches `warnAtBytes` returns a `storage_near_limit` warning, and one that would exceed `limitBytes` returns `507` `storage-quota-exceeded`. Unlike `stopBytes` in `brains_space_get`, `limitBytes` has no `full` state to wait out. For document storage, see `brains_space_get`.',
        memberPermission,
        uploadErrors('usage'),
        {
          parameters: [brain],
          responses: { 200: response('FileTransferStorageUsage', 'Current storage figures.') },
        },
      ),
    },
    [FILE_TRANSFER_UPLOAD_PART.path]: {
      [FILE_TRANSFER_UPLOAD_PART.method]: operation(
        'brains_uploads_parts_update',
        'Send an upload part',
        'Sends one part as raw bytes. Calculate SHA-256 for this part only. Resending a part replaces it while the upload is active. If its digest differs from the declared value, the API returns `400` `content-mismatch`.\n\nFor `409` `concurrent-operation`, wait for the delay in `Retry-After` and check `concurrencyReason`.\n\n- For `brain_busy`, `part_busy` or `part_interrupted`, resend this part with identical bytes.\n- For `parts_reset`, resend all parts starting with part 1.',
        editingUploaderPermission,
        uploadErrors('part'),
        {
          parameters: [
            brain,
            uploadId,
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
              'Folder sync protocol version. Only the OpenKnowledge folder sync client needs this header. When enforcement is enabled, a missing or unsupported version from that client returns `409` `upgrade-required`.',
            ),
            header(
              FOLDER_SYNC_IDENTITY_HEADER.binding,
              'The synced folder, as `<bindingId>.<incarnationId>`. Only the OpenKnowledge folder sync client needs this header. When enforcement is enabled, it must match the upload’s binding, or the request returns `409` `upgrade-required`, `folder-sync-binding-not-current` or `folder-sync-operation-required`.',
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
        `Starts an import in an empty brain or resumes an existing import. Use the manifest from a matching release. Set \`formatVersion\` to ${IMPORT_FORMAT_VERSION} and match the destination’s \`migrationTag\`.\n\nReuse the same \`importId\` and manifest to get the current \`status\` and \`nextBatchNumber\`. A different manifest returns \`409\` \`attempt-mismatch\`. A different ID during an active import returns \`409\` \`attempt-active\`. If you get \`409\` \`cleanup-pending\`, call \`DELETE\` with the previous \`importId\`, or register again later.`,
        importPermission,
        importErrors('register'),
        {
          parameters: [brain, importId],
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
        'Cancels the import, removes staged assets and imported records, and sets `status` to `cancelled`. Repeating `DELETE` finishes any pending cleanup and returns `200`.\n\n- `404` `import-not-found` means the import ID is unknown.\n- `409` `already-sealed` means the import is complete.\n- `409` `attempt-active` means another import is in progress.\n- After `503` `storage-error`, retry until you receive `200`. New registrations return `409` `cleanup-pending` until cleanup finishes.',
        cancelPermission,
        importErrors('cancel'),
        {
          parameters: [brain, importId],
          responses: {
            200: response(
              'FileTransferImportState',
              'Import cancelled and staged content removed.',
            ),
          },
        },
      ),
    },
    [FILE_TRANSFER_IMPORT_ROUTES.batch.path]: {
      [FILE_TRANSFER_IMPORT_ROUTES.batch.method]: operation(
        'brains_imports_batches_update',
        'Import a batch of records',
        `Imports one batch of records of a single \`kind\`, from batch 1, in dependency order: ${IMPORT_RECORD_KINDS.join(', ')}. A failed batch changes nothing; check \`recordIndex\` and \`field\`.\n\nAn identical resend returns \`duplicate=true\`, a reused number with other data \`batch-conflict\`, and a skipped number \`out-of-order\`. Reaching \`stopBytes\` returns \`storage-full\`; leave room for each page’s Markdown at sealing.`,
        importPermission,
        importErrors('batch'),
        {
          parameters: [
            brain,
            importId,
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
        'brains_imports_asset_update',
        'Import asset bytes',
        'After sending all batches, upload each asset as a single raw request body. URL-encode its relative `path` in the query. Reusing the same path and hash returns `deduped=true`. Sealing registers the asset. A `408` `request-timeout` means the server did not store the asset. Resend it.',
        importPermission,
        importErrors('asset'),
        {
          parameters: [
            brain,
            importId,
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
          'Verifies the imported data, registers the assets and makes the brain available. Send all batches before sealing. Repeating a successful request returns the saved receipt.\n\nFor `receipt-mismatch`, the server returns its receipt and leaves the import open. For `storage-full`, cancel the import and start a smaller one in the same brain.',
          'Calculate `expectedDigest` independently from the source. See [Import receipt](#tag/import-receipt).',
        ].join('\n\n'),
        importPermission,
        importErrors('seal'),
        {
          parameters: [brain, importId],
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
      [PROBLEM_MODEL]: problemModelSchema(),
      [UPLOAD_PROBLEM.name]: UPLOAD_PROBLEM.schema,
      [IMPORT_PROBLEM.name]: IMPORT_PROBLEM.schema,
    },
  },
};
