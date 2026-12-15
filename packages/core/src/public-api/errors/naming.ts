import { PROBLEM_TYPE_PREFIX, type ProblemType } from '../../schemas/api/_envelope.ts';
import { isPublicApiAnswerObject } from '../answer.ts';
import type { PublicApiErrorKind } from '../errors.ts';
import { type CauseCode, isCauseCode, nameOf } from './causes/index.ts';
import { type ErrorName, isErrorName } from './names.ts';
import { refusalReasonErrorName } from './reason-names.ts';
import { missingResourceErrorName } from './resource-names.ts';

const ERROR_NAME_BY_KIND = {
  aborted: 'api-cancelled',
  timeout: 'api-timeout',
  network: 'api-unreachable',
  unauthorized: 'connection-unauthorized',
  forbidden: 'forbidden',
  'not-found': 'not-found',
  gone: 'gone',
  conflict: 'conflict',
  'client-outdated': 'client-outdated',
  'precondition-failed': 'precondition-failed',
  'invalid-request': 'invalid-request',
  'payload-too-large': 'payload-too-large',
  'unsupported-media-type': 'unsupported-media-type',
  'rate-limited': 'rate-limited',
  unavailable: 'api-unavailable',
  'storage-full': 'storage-full',
  internal: 'internal',
  'malformed-response': 'api-unreadable',
  'brain-mismatch': 'brain-mismatch',
} as const satisfies Record<PublicApiErrorKind, ErrorName>;

export function problemTypeName(type: ProblemType): ErrorName {
  return type.slice(PROBLEM_TYPE_PREFIX.length) as ErrorName;
}

export function listedProblemTypeName(type: unknown): ErrorName | undefined {
  if (typeof type !== 'string' || !type.startsWith(PROBLEM_TYPE_PREFIX)) return undefined;
  const named = type.slice(PROBLEM_TYPE_PREFIX.length);
  return isErrorName(named) ? named : undefined;
}

export function listedErrorName(failure: {
  readonly cause?: CauseCode | undefined;
  readonly code?: string | undefined;
  readonly data?: unknown;
}): ErrorName | undefined {
  if (failure.cause !== undefined) return nameOf(failure.cause);
  if (isCauseCode(failure.code)) return nameOf(failure.code);
  return isPublicApiAnswerObject(failure.data)
    ? listedProblemTypeName(failure.data.type)
    : undefined;
}

export function agentErrorCode(failure: {
  readonly kind: PublicApiErrorKind;
  readonly cause?: CauseCode | undefined;
  readonly code?: string | undefined;
  readonly data?: unknown;
}): ErrorName {
  const { kind, data } = failure;
  const named = listedErrorName(failure);
  if (named !== undefined) return named;
  if (!isPublicApiAnswerObject(data)) return ERROR_NAME_BY_KIND[kind];
  if (kind === 'client-outdated') return ERROR_NAME_BY_KIND[kind];
  return (
    refusalReasonErrorName(data.reason) ??
    (kind === 'not-found' ? missingResourceErrorName(data.resource) : undefined) ??
    ERROR_NAME_BY_KIND[kind]
  );
}
