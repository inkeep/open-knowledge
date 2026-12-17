import * as z from 'zod';
import { PUBLIC_API_COMMON_ERROR_STATUSES } from '../public-api/error-codes.ts';
import { BRAIN_ACCESS_CAUSE_CODES, BRAIN_CAUSES } from '../public-api/errors/causes/brain.ts';
import { FOLDER_SYNC_CAUSES } from '../public-api/errors/causes/folder-sync.ts';
import { type CauseCode, isRetryableCause } from '../public-api/errors/causes/index.ts';
import { ROOT_CAUSES } from '../public-api/errors/causes/root.ts';
import { TRANSFER_CAUSES } from '../public-api/errors/causes/transfer.ts';
import type { ErrorName } from '../public-api/errors/names.ts';
import {
  UPLOAD_PROBLEM_TYPES,
  type UploadErrorData,
  type UploadLifecycleProblemType,
  type UploadProblemType,
} from '../schemas/api/uploads.ts';

type HttpKindCode =
  | 'BAD_REQUEST'
  | 'UNAUTHORIZED'
  | 'FORBIDDEN'
  | 'NOT_FOUND'
  | 'CONFLICT'
  | 'PRECONDITION_FAILED'
  | 'PAYLOAD_TOO_LARGE'
  | 'TOO_MANY_REQUESTS'
  | 'INTERNAL_SERVER_ERROR'
  | 'SERVICE_UNAVAILABLE'
  | 'GATEWAY_TIMEOUT';

const UPLOAD_CAUSES = {
  ...ROOT_CAUSES,
  ...BRAIN_CAUSES,
  ...FOLDER_SYNC_CAUSES,
  ...TRANSFER_CAUSES,
} as const;

type UploadCauseCode = keyof typeof UPLOAD_CAUSES;

export type UploadAnswerCode = UploadCauseCode | HttpKindCode;

export const UPLOAD_PROBLEM_CODES = {
  'urn:openknowledge:error:invalid-request': 'BAD_REQUEST',
  'urn:openknowledge:error:content-mismatch': 'CONTENT_MISMATCH',
  'urn:openknowledge:error:part-size-mismatch': 'PART_SIZE_MISMATCH',
  'urn:openknowledge:error:forbidden': 'FORBIDDEN',
  'urn:openknowledge:error:membership-unavailable': 'UNAUTHORIZED',
  'urn:openknowledge:error:upload-not-found': 'UPLOAD_NOT_FOUND',
  'urn:openknowledge:error:upload-state-conflict': 'UPLOAD_STATE_CONFLICT',
  'urn:openknowledge:error:idempotency-key-reused': 'IDEMPOTENCY_KEY_REUSED',
  'urn:openknowledge:error:concurrent-operation': 'CONCURRENT_OPERATION',
  'urn:openknowledge:error:asset-uploading': 'ASSET_UPLOADING',
  'urn:openknowledge:error:asset-not-ready': 'ASSET_NOT_READY',
  'urn:openknowledge:error:document-not-found': 'NOT_FOUND',
  'urn:openknowledge:error:asset-not-found': 'NOT_FOUND',
  'urn:openknowledge:error:asset-name-refused': 'ASSET_NAME_REFUSED',
  'urn:openknowledge:error:not-a-folder': 'NOT_A_FOLDER',
  'urn:openknowledge:error:reserved-document-name': 'RESERVED_DOCUMENT_NAME',
  'urn:openknowledge:error:document-already-exists': 'DOCUMENT_ALREADY_EXISTS',
  'urn:openknowledge:error:name-collision': 'NAME_COLLISION',
  'urn:openknowledge:error:asset-precondition-failed': 'PRECONDITION_FAILED',
  'urn:openknowledge:error:precondition-required': 'PRECONDITION_REQUIRED',
  'urn:openknowledge:error:file-too-large': 'FILE_TOO_LARGE',
  'urn:openknowledge:error:unsupported-asset-type': 'UNSUPPORTED_ASSET_TYPE',
  'urn:openknowledge:error:rate-limited': 'TOO_MANY_REQUESTS',
  'urn:openknowledge:error:brain-busy': 'BRAIN_BUSY',
  'urn:openknowledge:error:sync-not-active': 'SYNC_NOT_ACTIVE',
  'urn:openknowledge:error:request-timeout': 'REQUEST_TIMEOUT',
  'urn:openknowledge:error:api-timeout': 'GATEWAY_TIMEOUT',
  'urn:openknowledge:error:payload-too-large': 'PAYLOAD_TOO_LARGE',
  'urn:openknowledge:error:brain-importing': 'BRAIN_IMPORTING',
  'urn:openknowledge:error:principal-mismatch': 'PRINCIPAL_MISMATCH',
  'urn:openknowledge:error:upgrade-required': 'UPGRADE_REQUIRED',
  'urn:openknowledge:error:folder-sync-binding-not-current': 'FOLDER_SYNC_BINDING_NOT_CURRENT',
  'urn:openknowledge:error:folder-sync-operation-required': 'FOLDER_SYNC_OPERATION_REQUIRED',
  'urn:openknowledge:error:unknown-brain': 'NOT_FOUND',
  'urn:openknowledge:error:api-unavailable': 'SERVICE_UNAVAILABLE',
  'urn:openknowledge:error:storage-full': 'STORAGE_FULL',
  'urn:openknowledge:error:storage-quota-exceeded': 'STORAGE_QUOTA_EXCEEDED',
  'urn:openknowledge:error:storage-limit-reached': 'STORAGE_LIMIT_REACHED',
  'urn:openknowledge:error:storage-error': 'STORAGE_ERROR',
  'urn:openknowledge:error:upload-page-link-unavailable': 'UPLOAD_PAGE_LINK_UNAVAILABLE',
  'urn:openknowledge:error:internal': 'INTERNAL_SERVER_ERROR',
  'urn:openknowledge:error:brain-open-failed': 'SERVICE_UNAVAILABLE',
} as const satisfies Record<UploadLifecycleProblemType, UploadAnswerCode>;

export type UploadProblemCode = (typeof UPLOAD_PROBLEM_CODES)[UploadLifecycleProblemType];

const HTTP_KIND_FIELDS = {
  BAD_REQUEST: ['field', 'folderSyncStagingRefusal'],
  UNAUTHORIZED: ['partTokenReason'],
  FORBIDDEN: [],
  NOT_FOUND: [],
  PRECONDITION_FAILED: ['etag'],
  PAYLOAD_TOO_LARGE: [],
  TOO_MANY_REQUESTS: ['capScope', 'agentHolds'],
  INTERNAL_SERVER_ERROR: [],
  SERVICE_UNAVAILABLE: [],
  GATEWAY_TIMEOUT: [],
} as const satisfies Record<
  Exclude<UploadProblemCode, UploadCauseCode>,
  readonly (keyof UploadErrorData)[]
>;

const HTTP_KIND_NAMES = {
  BAD_REQUEST: 'invalid-request',
  UNAUTHORIZED: 'connection-unauthorized',
  FORBIDDEN: 'forbidden',
  NOT_FOUND: 'not-found',
  PRECONDITION_FAILED: 'precondition-failed',
  PAYLOAD_TOO_LARGE: 'payload-too-large',
  TOO_MANY_REQUESTS: 'rate-limited',
  INTERNAL_SERVER_ERROR: 'internal',
  SERVICE_UNAVAILABLE: 'api-unavailable',
  GATEWAY_TIMEOUT: 'api-timeout',
} as const satisfies Record<Exclude<UploadProblemCode, UploadCauseCode>, ErrorName>;

const FIELD_ON_WIRE: Readonly<Partial<Record<string, keyof UploadErrorData>>> = {
  uploadEnd: 'reason',
};

function isHttpKind(
  code: UploadProblemCode | CauseCode,
): code is Exclude<UploadProblemCode, UploadCauseCode> {
  return Object.hasOwn(HTTP_KIND_FIELDS, code);
}

function onlyRepeatsCode(code: UploadProblemCode, reasons: unknown): boolean {
  return Array.isArray(reasons) && reasons.length === 1 && reasons[0] === code.toLowerCase();
}

function causeFields(code: UploadCauseCode): readonly string[] {
  const schema: unknown = UPLOAD_CAUSES[code].data;
  const object = schema instanceof z.ZodOptional ? schema.unwrap() : schema;
  return object instanceof z.ZodObject ? Object.keys(object.shape) : [];
}

export function uploadProblemCode(type: UploadLifecycleProblemType): UploadProblemCode {
  return UPLOAD_PROBLEM_CODES[type];
}

export function uploadProblemStatus(type: UploadLifecycleProblemType) {
  const code = uploadProblemCode(type);
  return isHttpKind(code) ? PUBLIC_API_COMMON_ERROR_STATUSES[code] : UPLOAD_CAUSES[code].status;
}

export function problemNameOfCode(code: UploadProblemCode | CauseCode): ErrorName {
  return isHttpKind(code)
    ? HTTP_KIND_NAMES[code]
    : (code.toLowerCase().replaceAll('_', '-') as ErrorName);
}

export function uploadProblemName(type: UploadLifecycleProblemType): ErrorName {
  return problemNameOfCode(uploadProblemCode(type));
}

export interface UploadProblemAnswer {
  readonly code: UploadProblemCode;
  readonly data: Readonly<Record<string, unknown>> | undefined;
}

export interface UploadProblemFields {
  readonly type: UploadLifecycleProblemType;
  readonly [field: string]: unknown;
}

export function uploadProblemAnswer(problem: UploadProblemFields): UploadProblemAnswer {
  const code = uploadProblemCode(problem.type);
  const wire: Readonly<Record<string, unknown>> = problem;
  const fields: Record<string, unknown> = {};
  if (problem.type === 'urn:openknowledge:error:asset-not-found') fields.resource = 'asset';
  if (problem.type === 'urn:openknowledge:error:document-not-found') fields.resource = 'document';
  if (problem.type === 'urn:openknowledge:error:unknown-brain') fields.resource = 'brain';
  for (const field of isHttpKind(code) ? HTTP_KIND_FIELDS[code] : causeFields(code)) {
    const value = wire[FIELD_ON_WIRE[field] ?? field];
    if (value !== undefined && !(field === 'reasons' && onlyRepeatsCode(code, value)))
      fields[field] = value;
  }
  const dataRequired = !isHttpKind(code) && UPLOAD_CAUSES[code].data instanceof z.ZodObject;
  return { code, data: dataRequired || Object.keys(fields).length > 0 ? fields : undefined };
}

export const UPLOAD_PROBLEM_NAMES: readonly ErrorName[] = [
  ...new Set(
    UPLOAD_PROBLEM_TYPES.filter((type): type is UploadLifecycleProblemType =>
      Object.hasOwn(UPLOAD_PROBLEM_CODES, type),
    ).map(uploadProblemName),
  ),
];

const PERMISSION_TYPE = 'urn:openknowledge:error:brain-action-permission';

const TYPE_BY_MISSING_RESOURCE: Readonly<Record<string, UploadProblemType>> = {
  asset: 'urn:openknowledge:error:asset-not-found',
  document: 'urn:openknowledge:error:document-not-found',
  brain: 'urn:openknowledge:error:unknown-brain',
};

const UNAVAILABLE_TYPES: ReadonlySet<string> = new Set<UploadProblemType>([
  'urn:openknowledge:error:brain-open-failed',
  'urn:openknowledge:error:brain-busy',
  'urn:openknowledge:error:api-unavailable',
]);

const UPLOAD_TYPE_BY_CODE: ReadonlyMap<string, UploadProblemType> = new Map<
  string,
  UploadProblemType
>([
  ...BRAIN_ACCESS_CAUSE_CODES.map((code) => [code, PERMISSION_TYPE] as const),
  ['BRAIN_ACTION_SUPERSEDED', 'urn:openknowledge:error:brain-action-superseded'],
  ['BRAIN_ACTION_STALE', 'urn:openknowledge:error:brain-action-stale'],
  ...(Object.entries(UPLOAD_PROBLEM_CODES) as [UploadLifecycleProblemType, string][])
    .filter(
      ([, code]) => code !== 'NOT_FOUND' && code !== 'CONFLICT' && code !== 'SERVICE_UNAVAILABLE',
    )
    .map(([type, code]) => [code, type] as const),
  ['UNAUTHORIZED', 'urn:openknowledge:error:brain-action-credential'],
]);

function isRecord(value: unknown): value is Readonly<Record<string, unknown>> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function uploadProblemOfAnswer(
  code: string,
  data: unknown,
): (Record<string, unknown> & { readonly type: UploadProblemType }) | undefined {
  const { uploadEnd, resource, reason, ...fields } = isRecord(data) ? data : {};
  if (code === 'NOT_FOUND') {
    const type =
      typeof resource === 'string' && Object.hasOwn(TYPE_BY_MISSING_RESOURCE, resource)
        ? TYPE_BY_MISSING_RESOURCE[resource]
        : undefined;
    return type === undefined ? undefined : { ...fields, type };
  }
  if (code === 'SERVICE_UNAVAILABLE')
    return {
      ...fields,
      type:
        typeof fields.type === 'string' && UNAVAILABLE_TYPES.has(fields.type)
          ? (fields.type as UploadProblemType)
          : 'urn:openknowledge:error:api-unavailable',
    };
  const type = UPLOAD_TYPE_BY_CODE.get(code);
  if (type === undefined) return undefined;
  return {
    ...fields,
    ...(reason === undefined || code === 'UPGRADE_REQUIRED' ? {} : { reason }),
    ...(uploadEnd === undefined ? {} : { reason: uploadEnd }),
    ...(type === 'urn:openknowledge:error:brain-action-stale' ? { retryable: true } : {}),
    ...(type === PERMISSION_TYPE ? { retryable: isRetryableCause(code) } : {}),
    ...(type === 'urn:openknowledge:error:brain-action-superseded' ||
    type === 'urn:openknowledge:error:brain-action-credential'
      ? { retryable: false }
      : {}),
    type,
  };
}
