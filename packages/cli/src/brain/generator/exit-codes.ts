import {
  isPublicApiAnswerObject,
  type PublicApiErrorKind,
  publicApiErrorKindForStatus,
  publicApiRefusalSavedChanges,
  readPublicApiRefusal,
} from '@inkeep/openknowledge-core/public-api';
import {
  isRetryableUploadProblem,
  type UploadProblemType,
} from '@inkeep/openknowledge-core/uploads';
import { CommanderError } from 'commander';

export const COMMAND_EXIT = 'openknowledge.open.failed';

export const EXIT = {
  ok: 0,
  failed: 1,
  usage: 64,
  refused: 65,
  service: 69,
  retry: 75,
  outdated: 78,
  cancelled: 130,
  terminated: 143,
} as const;

export const PUBLIC_API_EXIT_CODES: Readonly<Record<PublicApiErrorKind, number>> = {
  'invalid-request': EXIT.usage,
  'unsupported-media-type': EXIT.usage,
  'not-found': EXIT.usage,
  'brain-mismatch': EXIT.usage,
  'payload-too-large': EXIT.refused,
  conflict: EXIT.refused,
  'client-outdated': EXIT.outdated,
  'storage-full': EXIT.refused,
  forbidden: EXIT.refused,
  'precondition-failed': EXIT.refused,
  unauthorized: EXIT.service,
  network: EXIT.service,
  timeout: EXIT.service,
  aborted: EXIT.service,
  'malformed-response': EXIT.service,
  'rate-limited': EXIT.retry,
  unavailable: EXIT.retry,
  internal: EXIT.failed,
  gone: EXIT.failed,
};

export function exitForStatus(status: number | undefined): number {
  return status === undefined
    ? EXIT.service
    : PUBLIC_API_EXIT_CODES[publicApiErrorKindForStatus(status)];
}

const UPLOAD_PROBLEM_KINDS = {
  'urn:openknowledge:error:brain-action-credential': 'unauthorized',
  'urn:openknowledge:error:brain-action-permission': 'forbidden',
  'urn:openknowledge:error:brain-action-superseded': 'forbidden',
  'urn:openknowledge:error:brain-action-stale': 'unavailable',
  'urn:openknowledge:error:invalid-request': 'invalid-request',
  'urn:openknowledge:error:content-mismatch': 'invalid-request',
  'urn:openknowledge:error:part-size-mismatch': 'invalid-request',
  'urn:openknowledge:error:forbidden': 'forbidden',
  'urn:openknowledge:error:membership-unavailable': 'unauthorized',
  'urn:openknowledge:error:upload-not-found': 'not-found',
  'urn:openknowledge:error:upload-state-conflict': 'conflict',
  'urn:openknowledge:error:idempotency-key-reused': 'conflict',
  'urn:openknowledge:error:concurrent-operation': 'conflict',
  'urn:openknowledge:error:asset-uploading': 'conflict',
  'urn:openknowledge:error:asset-not-ready': 'conflict',
  'urn:openknowledge:error:asset-not-found': 'not-found',
  'urn:openknowledge:error:document-not-found': 'not-found',
  'urn:openknowledge:error:asset-name-refused': 'conflict',
  'urn:openknowledge:error:not-a-folder': 'conflict',
  'urn:openknowledge:error:reserved-document-name': 'conflict',
  'urn:openknowledge:error:document-already-exists': 'conflict',
  'urn:openknowledge:error:name-collision': 'conflict',
  'urn:openknowledge:error:asset-precondition-failed': 'precondition-failed',
  'urn:openknowledge:error:precondition-required': 'precondition-failed',
  'urn:openknowledge:error:file-too-large': 'payload-too-large',
  'urn:openknowledge:error:unsupported-asset-type': 'unsupported-media-type',
  'urn:openknowledge:error:rate-limited': 'rate-limited',
  'urn:openknowledge:error:brain-busy': 'rate-limited',
  'urn:openknowledge:error:sync-not-active': 'conflict',
  'urn:openknowledge:error:request-timeout': 'timeout',
  'urn:openknowledge:error:api-timeout': 'timeout',
  'urn:openknowledge:error:payload-too-large': 'payload-too-large',
  'urn:openknowledge:error:brain-importing': 'unavailable',
  'urn:openknowledge:error:principal-mismatch': 'conflict',
  'urn:openknowledge:error:upgrade-required': 'conflict',
  'urn:openknowledge:error:folder-sync-binding-not-current': 'conflict',
  'urn:openknowledge:error:folder-sync-operation-required': 'conflict',
  'urn:openknowledge:error:unknown-brain': 'not-found',
  'urn:openknowledge:error:api-unavailable': 'unavailable',
  'urn:openknowledge:error:storage-full': 'storage-full',
  'urn:openknowledge:error:storage-quota-exceeded': 'storage-full',
  'urn:openknowledge:error:storage-limit-reached': 'storage-full',
  'urn:openknowledge:error:storage-error': 'internal',
  'urn:openknowledge:error:upload-page-link-unavailable': 'unavailable',
  'urn:openknowledge:error:internal': 'internal',
  'urn:openknowledge:error:brain-open-failed': 'conflict',
} as const satisfies Record<UploadProblemType, PublicApiErrorKind>;

export function uploadProblemKind(type: UploadProblemType): PublicApiErrorKind {
  return UPLOAD_PROBLEM_KINDS[type];
}

export function exitForUploadProblem(type: UploadProblemType): number {
  const kind = uploadProblemKind(type);
  return kind === 'timeout' && isRetryableUploadProblem(type)
    ? EXIT.retry
    : PUBLIC_API_EXIT_CODES[kind];
}

export function exitForRefusal(data: unknown): number | undefined {
  if (publicApiRefusalSavedChanges(data)) return EXIT.failed;
  return readPublicApiRefusal(data)?.reason === 'not_supported' ? EXIT.refused : undefined;
}

export function isClientOutdatedRefusal(body: unknown): boolean {
  if (!isPublicApiAnswerObject(body) || !isPublicApiAnswerObject(body.error)) return false;
  return body.error.code === 'client-outdated';
}

export function exitWith(code: number, message = ''): CommanderError {
  return new CommanderError(code, COMMAND_EXIT, message);
}
