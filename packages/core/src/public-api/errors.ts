import {
  createORPCErrorFromJson,
  isDefinedError,
  MalformedResponseError,
  ORPCError,
  ResponseError,
} from '@orpc/client';
import { ValidationError } from '@orpc/contract';
import * as z from 'zod';
import { type ProblemType, problemType } from '../schemas/api/_envelope.ts';
import { retryAfterMs } from '../utils/retry-after.ts';
import { isPublicApiAnswerObject } from './answer.ts';
import {
  AssetLinkRemovalProgressSchema,
  AssetLinkRewriteProgressSchema,
  type LinkIndexUnavailable,
  LinkIndexUnavailableSchema,
  type SearchRefused,
  SearchRefusedSchema,
  type SearchUnavailable,
  SearchUnavailableSchema,
} from './brain-content-schemas.ts';
import type { BrainRequestRefusalAnswer } from './brain-request-refusal.ts';
import { PUBLIC_API_ERROR_STATUS_MAP } from './error-codes.ts';
import {
  CAUSES,
  type Cause,
  type CauseCode,
  type CauseData,
  causeOf,
  ERROR_STATUSES,
  isCauseCode,
  nameOf,
} from './errors/causes/index.ts';
import { agentErrorCode, listedProblemTypeName } from './errors/naming.ts';
import { OperationUnavailableSchema } from './families/shared.ts';
import { isContentControlAdmissionIssue } from './input-validation-issues.ts';
import { isValidRequestId, REQUEST_ID_HEADER } from './request-id.ts';
import {
  AccountDeactivatedRefusalSchema,
  ClientOutdatedRefusalSchema,
  NOT_FOUND_RESOURCES,
  type NotFoundResource,
  NotFoundResourceSchema,
  PrincipalMismatchRefusalSchema,
  SCOPE_NOT_FOUND_RESOURCES,
  type ScopeNotFound,
  ScopeNotFoundSchema,
} from './schemas.ts';

export { isPublicApiAnswerObject } from './answer.ts';
export { causeError } from './errors/causes/cause-error.ts';
export {
  CAUSES,
  type CauseCode,
  type CauseData,
  type CauseErrorMap,
  causeOf,
  causes,
  ERROR_STATUSES,
  isCauseCode,
  isRetryableCause,
  nameOf,
  type RetryAfterCauseCode,
  type Retryability,
  type RetryableCauseCode,
} from './errors/causes/index.ts';
export { ERROR_NAMES, type ErrorName, isErrorName } from './errors/names.ts';
export {
  agentErrorCode,
  listedErrorName,
  listedProblemTypeName,
  problemTypeName,
} from './errors/naming.ts';
export { refusalReasonErrorName } from './errors/reason-names.ts';

export type PublicApiErrorKind =
  | 'aborted'
  | 'timeout'
  | 'network'
  | 'unauthorized'
  | 'forbidden'
  | 'not-found'
  | 'gone'
  | 'conflict'
  | 'client-outdated'
  | 'precondition-failed'
  | 'invalid-request'
  | 'payload-too-large'
  | 'unsupported-media-type'
  | 'rate-limited'
  | 'unavailable'
  | 'brain-mismatch'
  | 'storage-full'
  | 'internal'
  | 'malformed-response';

type PublicApiAnswerKind = Exclude<PublicApiErrorKind, 'network' | 'malformed-response'>;

type PublicApiGatewayKind = 'timeout' | 'network' | 'malformed-response';

type PublicApiErrorFacts =
  | {
      readonly source: 'api';
      readonly kind: PublicApiAnswerKind;
      readonly code: string;
      readonly status: number;
    }
  | {
      readonly source: 'gateway';
      readonly kind: PublicApiGatewayKind;
      readonly code: string;
      readonly status: number | undefined;
    }
  | {
      readonly source: 'response';
      readonly kind: 'malformed-response';
      readonly code: string | undefined;
      readonly status: undefined;
    }
  | {
      readonly source: 'transport';
      readonly kind: 'timeout' | 'network' | 'aborted';
      readonly code: undefined;
      readonly status: undefined;
    }
  | {
      readonly source: 'client';
      readonly kind: 'invalid-request';
      readonly code: string;
      readonly status: number;
    }
  | {
      readonly source: 'client';
      readonly kind: 'internal';
      readonly code: undefined;
      readonly status: undefined;
    }
  | {
      readonly source: 'unknown';
      readonly kind: 'internal';
      readonly code: undefined;
      readonly status: undefined;
    };

type ThrownErrorFacts = Exclude<PublicApiErrorFacts, { readonly source: 'api' }>;

type ORPCErrorFacts = Exclude<
  PublicApiErrorFacts,
  | { readonly source: 'transport' | 'unknown' }
  | { readonly source: 'client'; readonly kind: 'internal' }
>;

export type PublicApiErrorSource = PublicApiErrorFacts['source'];

interface LegacyRefusalFields {
  readonly reason?: string;
  readonly retryable?: boolean;
  readonly type: ProblemType;
}

type LegacyCauseData<Code extends CauseCode> = (CauseData<Code> extends undefined
  ? unknown
  : NonNullable<CauseData<Code>>) &
  LegacyRefusalFields;

type ListedCause = {
  [Code in CauseCode]: { readonly cause: Code; readonly data: LegacyCauseData<Code> };
}[CauseCode];

export type PublicApiErrorClassification =
  | (Extract<ORPCErrorFacts, { readonly source: 'api' }> & {
      readonly defined: true;
    } & ListedCause)
  | (Extract<ORPCErrorFacts, { readonly source: 'api' | 'client' }> & {
      readonly defined: true;
      readonly cause?: undefined;
      readonly laterCause?: string;
      readonly data: unknown;
    })
  | (Extract<ORPCErrorFacts, { readonly source: 'api' }> & {
      readonly defined: false;
      readonly cause?: undefined;
      readonly data: unknown;
    })
  | (ThrownErrorFacts & { readonly defined: false; readonly cause?: undefined });

type KnownErrorCode = keyof typeof PUBLIC_API_ERROR_STATUS_MAP;

const KIND_BY_CODE = {
  BAD_REQUEST: 'invalid-request',
  UNAUTHORIZED: 'unauthorized',
  PAYMENT_REQUIRED: 'forbidden',
  FORBIDDEN: 'forbidden',
  NOT_FOUND: 'not-found',
  METHOD_NOT_SUPPORTED: 'invalid-request',
  NOT_ACCEPTABLE: 'invalid-request',
  TIMEOUT: 'timeout',
  CONFLICT: 'conflict',
  GONE: 'gone',
  PRECONDITION_FAILED: 'precondition-failed',
  PAYLOAD_TOO_LARGE: 'payload-too-large',
  UNSUPPORTED_MEDIA_TYPE: 'unsupported-media-type',
  MISDIRECTED_REQUEST: 'brain-mismatch',
  UNPROCESSABLE_CONTENT: 'invalid-request',
  PRECONDITION_REQUIRED: 'precondition-failed',
  TOO_MANY_REQUESTS: 'rate-limited',
  CLIENT_CLOSED_REQUEST: 'aborted',
  INTERNAL_SERVER_ERROR: 'internal',
  NOT_IMPLEMENTED: 'internal',
  BAD_GATEWAY: 'unavailable',
  SERVICE_UNAVAILABLE: 'unavailable',
  GATEWAY_TIMEOUT: 'timeout',
  INSUFFICIENT_STORAGE: 'storage-full',
} as const satisfies Record<KnownErrorCode, PublicApiAnswerKind>;

const KINDS_ONLY_A_CODE_NAMES: ReadonlySet<PublicApiErrorKind> = new Set(['brain-mismatch']);

const KIND_BY_STATUS: ReadonlyMap<number, PublicApiAnswerKind> = new Map(
  (Object.keys(KIND_BY_CODE) as KnownErrorCode[])
    .filter((code) => !KINDS_ONLY_A_CODE_NAMES.has(KIND_BY_CODE[code]))
    .map((code) => [PUBLIC_API_ERROR_STATUS_MAP[code], KIND_BY_CODE[code]]),
);

function answerKindForStatus(status: number): PublicApiAnswerKind {
  return KIND_BY_STATUS.get(status) ?? (status < 500 ? 'invalid-request' : 'internal');
}

export function publicApiErrorKindForStatus(status: number): PublicApiErrorKind {
  return status >= 400 && status < 600 ? answerKindForStatus(status) : 'malformed-response';
}

export function publicApiGatewayErrorKind(status: number | undefined): PublicApiGatewayKind {
  if (status === 408 || status === 504) return 'timeout';
  if (status === 429 || (status !== undefined && status >= 500 && status < 600)) return 'network';
  return 'malformed-response';
}

const MAY_HAVE_APPLIED: ReadonlySet<PublicApiErrorKind> = new Set([
  'timeout',
  'network',
  'aborted',
  'malformed-response',
]);

function answersUnknownServerFault(failure: {
  readonly source: PublicApiErrorSource;
  readonly code?: string | undefined;
  readonly status?: number | undefined;
  readonly laterCause?: string | undefined;
}): boolean {
  return (
    failure.source === 'api' &&
    failure.status !== undefined &&
    failure.status >= 500 &&
    (failure.laterCause !== undefined ||
      (failure.code !== undefined && !Object.hasOwn(ERROR_STATUSES, failure.code)))
  );
}

export function publicApiCallMayHaveApplied(failure: {
  readonly source: PublicApiErrorSource;
  readonly kind: PublicApiErrorKind;
}): boolean {
  return (
    MAY_HAVE_APPLIED.has(failure.kind) ||
    (failure.kind === 'internal' && failure.source !== 'client')
  );
}

export function publicApiChangeMayHaveApplied(failure: {
  readonly source: PublicApiErrorSource;
  readonly kind: PublicApiErrorKind;
  readonly code?: string | undefined;
  readonly status?: number | undefined;
  readonly laterCause?: string | undefined;
}): boolean {
  return publicApiCallMayHaveApplied(failure) || answersUnknownServerFault(failure);
}

export type PublicApiRefusal = z.infer<typeof OperationUnavailableSchema>;

export function readPublicApiRefusal(data: unknown): PublicApiRefusal | undefined {
  return OperationUnavailableSchema.safeParse(data).data;
}

export function readSearchUnavailable(data: unknown): SearchUnavailable | undefined {
  return SearchUnavailableSchema.safeParse(data).data;
}

export function readLinkIndexUnavailable(data: unknown): LinkIndexUnavailable | undefined {
  return LinkIndexUnavailableSchema.safeParse(data).data;
}

export function readSearchRefused(data: unknown): SearchRefused | undefined {
  return SearchRefusedSchema.safeParse(data).data;
}

export function publicApiRefusalApplied(refusal: PublicApiRefusal | undefined): boolean {
  return (
    refusal !== undefined &&
    (('committed' in refusal && refusal.committed === true) ||
      ('assetPath' in refusal && refusal.assetPath !== undefined))
  );
}

function assetLinkProgressMade(data: unknown): boolean {
  const changed =
    AssetLinkRewriteProgressSchema.safeParse(data).data?.rewrittenDocs ??
    AssetLinkRemovalProgressSchema.safeParse(data).data?.removedDocs ??
    [];
  return changed.length > 0;
}

export function publicApiRefusalSavedChanges(data: unknown): boolean {
  return publicApiRefusalApplied(readPublicApiRefusal(data)) || assetLinkProgressMade(data);
}

const MALFORMED_RESPONSE_CODE = 'MALFORMED_ORPC_RESPONSE';
const TIMEOUT_LINK_MESSAGE_PREFIX = 'Request timed out after ';

type ThrownFailure = 'network' | 'aborted' | 'unreadable' | 'unsent';

const thrownFailures = new WeakMap<object, ThrownFailure>();

export function recordThrownFailure(error: unknown, failure: ThrownFailure): void {
  if (typeof error === 'object' && error !== null && thrownFailures.get(error) !== 'unsent')
    thrownFailures.set(error, failure);
}

const refusalRetryAfter = new WeakMap<Error, string>();

export function recordRefusalRetryAfter(error: unknown, retryAfter: string): void {
  if (error instanceof ORPCError || error instanceof MalformedResponseError)
    refusalRetryAfter.set(error, retryAfter);
}

export function publicApiRefusalSentRetryAfter(error: unknown): boolean {
  return error instanceof Error && refusalRetryAfter.has(error);
}

export function publicApiRefusalRetryAfterMs(error: unknown, now: number): number | undefined {
  return error instanceof Error ? retryAfterMs(refusalRetryAfter.get(error), now) : undefined;
}

export function publicApiCallNotSent<Failure>(error: Failure): Failure {
  recordThrownFailure(error, 'unsent');
  return error;
}

const scopeEndedReasons = new WeakSet<object>();

export function publicApiScopeEnded<Reason extends object>(reason: Reason): Reason {
  scopeEndedReasons.add(reason);
  return reason;
}

export function isPublicApiScopeEnded(error: unknown): boolean {
  return typeof error === 'object' && error !== null && scopeEndedReasons.has(error);
}

function ownValue<T extends object>(record: T, key: string): T[keyof T] | undefined {
  return Object.hasOwn(record, key) ? record[key as keyof T] : undefined;
}

function isValidationFailure(
  error: ORPCError<string, unknown>,
  code: string,
): error is ORPCError<string, unknown> & { cause: ValidationError } {
  return error.code === code && error.cause instanceof ValidationError;
}

const UpgradeRequiredRefusalSchema = z.object({ reason: z.literal('upgrade_required') });

function refusesOutdatedClient(data: unknown): boolean {
  return (
    ClientOutdatedRefusalSchema.safeParse(data).success ||
    UpgradeRequiredRefusalSchema.safeParse(data).success
  );
}

function answeredStatus(error: ORPCError<string, unknown>): number {
  const listed = ownValue(ERROR_STATUSES, error.code);
  if (listed !== undefined) return listed;
  return error.cause instanceof ResponseError ? error.cause.response.status : 500;
}

const LEGACY_CODE_BY_STATUS: ReadonlyMap<number, KnownErrorCode> = new Map(
  (Object.keys(PUBLIC_API_ERROR_STATUS_MAP) as KnownErrorCode[]).map((code) => [
    PUBLIC_API_ERROR_STATUS_MAP[code],
    code,
  ]),
);

function legacyCodeOf(status: number): KnownErrorCode {
  return (
    LEGACY_CODE_BY_STATUS.get(status) ?? (status >= 500 ? 'INTERNAL_SERVER_ERROR' : 'BAD_REQUEST')
  );
}

function legacyRefusalFields(
  cause: Cause,
  type: ProblemType,
  data: Readonly<Record<string, unknown>>,
  sentRetryAfter: boolean,
): LegacyRefusalFields {
  const reason =
    typeof cause.legacyReason === 'function' ? cause.legacyReason(data) : cause.legacyReason;
  const retryable = cause.retryable === 'varies' ? sentRetryAfter : cause.retryable;
  return reason === null ? { type } : { reason, retryable, type };
}

function causeClassification(
  error: ORPCError<string, unknown>,
  code: CauseCode,
): PublicApiErrorClassification {
  const cause: Cause = CAUSES[code];
  const legacyCode = legacyCodeOf(cause.status);
  const facts = {
    kind: KIND_BY_CODE[legacyCode],
    source: 'api',
    code: legacyCode,
    status: cause.status,
  } as const;
  const type = problemType(nameOf(code));
  const read =
    cause.data === undefined ? { success: true, data: {} } : cause.data.safeParse(error.data);
  if (!read.success) return { ...facts, defined: false, data: { type } };
  const data = read.data ?? {};
  const legacyData = {
    ...data,
    ...legacyRefusalFields(cause, type, data, publicApiRefusalSentRetryAfter(error)),
  };
  const kind =
    legacyCode === 'CONFLICT' && refusesOutdatedClient(legacyData) ? 'client-outdated' : facts.kind;
  return {
    ...facts,
    kind,
    defined: true,
    cause: code,
    data: legacyData,
  } as PublicApiErrorClassification;
}

function orpcErrorFacts(error: ORPCError<string, unknown>): ORPCErrorFacts {
  const code = error.code;
  if (isValidationFailure(error, 'INTERNAL_SERVER_ERROR')) {
    return error.cause.invalidData === undefined
      ? { kind: 'malformed-response', source: 'gateway', code, status: undefined }
      : { kind: 'malformed-response', source: 'response', code, status: undefined };
  }
  const status = answeredStatus(error);
  if (isValidationFailure(error, 'BAD_REQUEST'))
    return { kind: 'invalid-request', source: 'client', code, status };
  if (code === 'CONFLICT' && isDefinedError(error) && refusesOutdatedClient(error.data))
    return { kind: 'client-outdated', source: 'api', code, status };
  return {
    kind: ownValue(KIND_BY_CODE, code) ?? answerKindForStatus(status),
    source: 'api',
    code,
    status,
  };
}

const CAUSE_CODE_SPELLING = /^[A-Z][A-Z0-9_]*[A-Z0-9]$/;

const UNEXPECTED_FAILURE_STATUS = PUBLIC_API_ERROR_STATUS_MAP.INTERNAL_SERVER_ERROR;

function laterCauseClassification(
  error: ORPCError<string, unknown>,
): PublicApiErrorClassification | undefined {
  const { code } = error;
  if (!(error.cause instanceof ResponseError) || !CAUSE_CODE_SPELLING.test(code)) return undefined;
  if (Object.hasOwn(ERROR_STATUSES, code)) return undefined;
  const { status } = error.cause.response;
  if (status < 400 || status >= 600 || status === UNEXPECTED_FAILURE_STATUS) return undefined;
  const legacyCode = legacyCodeOf(status);
  const data = isPublicApiAnswerObject(error.data) ? error.data : {};
  return {
    kind: KIND_BY_CODE[legacyCode],
    source: 'api',
    code: legacyCode,
    status,
    defined: true,
    laterCause: code,
    data: {
      ...data,
      reason: code.toLowerCase(),
      retryable: publicApiRefusalSentRetryAfter(error),
    },
  };
}

function thrownName(error: unknown): string | undefined {
  if (typeof error !== 'object' || error === null || !('name' in error)) return undefined;
  return typeof error.name === 'string' ? error.name : undefined;
}

function thrownMessage(error: unknown): string {
  if (typeof error !== 'object' || error === null || !('message' in error)) return '';
  return typeof error.message === 'string' ? error.message : '';
}

type TransportFailure = Extract<PublicApiErrorClassification, { readonly source: 'transport' }>;

export function publicApiTransportFailure(kind: TransportFailure['kind']): TransportFailure {
  return { kind, source: 'transport', code: undefined, status: undefined, defined: false };
}

export const PUBLIC_API_UNREADABLE_ANSWER: Extract<
  PublicApiErrorClassification,
  { readonly source: 'response' }
> = {
  kind: 'malformed-response',
  source: 'response',
  code: undefined,
  status: undefined,
  defined: false,
};

const THROWN_FACTS: Readonly<Record<ThrownFailure, ThrownErrorFacts>> = {
  network: publicApiTransportFailure('network'),
  aborted: publicApiTransportFailure('aborted'),
  unreadable: PUBLIC_API_UNREADABLE_ANSWER,
  unsent: { kind: 'internal', source: 'client', code: undefined, status: undefined },
};

const UNLABELLED_FACTS: ThrownErrorFacts = {
  kind: 'internal',
  source: 'unknown',
  code: undefined,
  status: undefined,
};

const FETCH_TIMEOUT_CAUSE_CODES: ReadonlySet<string> = new Set([
  'UND_ERR_HEADERS_TIMEOUT',
  'UND_ERR_BODY_TIMEOUT',
]);

function isFetchTimeout(error: unknown): boolean {
  if (thrownName(error) !== 'TypeError') return false;
  const cause: unknown = (error as { cause?: unknown }).cause;
  const code = typeof cause === 'object' && cause !== null ? Reflect.get(cause, 'code') : undefined;
  return typeof code === 'string' && FETCH_TIMEOUT_CAUSE_CODES.has(code);
}

function thrownFacts(error: unknown): ThrownErrorFacts {
  const failure =
    typeof error === 'object' && error !== null ? thrownFailures.get(error) : undefined;
  if (failure === 'unsent') return THROWN_FACTS.unsent;
  if (isPublicApiScopeEnded(error)) return publicApiTransportFailure('aborted');
  switch (thrownName(error)) {
    case 'AbortError':
      return publicApiTransportFailure(
        thrownMessage(error).startsWith(TIMEOUT_LINK_MESSAGE_PREFIX) ? 'timeout' : 'aborted',
      );
    case 'TimeoutError':
      return publicApiTransportFailure('timeout');
  }
  if (isFetchTimeout(error)) return publicApiTransportFailure('timeout');
  return failure === undefined ? UNLABELLED_FACTS : THROWN_FACTS[failure];
}

function undeclaredProblemType(data: unknown): { readonly type: ProblemType } | undefined {
  const name = isPublicApiAnswerObject(data) ? listedProblemTypeName(data.type) : undefined;
  return name === undefined ? undefined : { type: problemType(name) };
}

function malformedResponseFacts(error: MalformedResponseError): ThrownErrorFacts {
  const { status } = error.response;
  return {
    kind: publicApiGatewayErrorKind(status),
    source: 'gateway',
    code: MALFORMED_RESPONSE_CODE,
    status,
  };
}

export function classifyPublicApiError(error: unknown): PublicApiErrorClassification {
  if (error instanceof MalformedResponseError)
    return { ...malformedResponseFacts(error), defined: false };
  if (error instanceof ORPCError) {
    if (isCauseCode(error.code)) return causeClassification(error, error.code);
    const later = laterCauseClassification(error);
    if (later !== undefined) return later;
    const facts = orpcErrorFacts(error);
    if ((facts.source === 'api' || facts.source === 'client') && isDefinedError(error))
      return { ...facts, defined: true, data: error.data };
    return facts.source === 'api'
      ? { ...facts, defined: false, data: undeclaredProblemType(error.data) }
      : { ...facts, defined: false };
  }
  return { ...thrownFacts(error), defined: false };
}

export function isPrincipalMismatchRefusal(error: unknown): boolean {
  return (
    error instanceof ORPCError &&
    (error.code === 'PRINCIPAL_MISMATCH' ||
      (error.code === 'CONFLICT' && PrincipalMismatchRefusalSchema.safeParse(error.data).success))
  );
}

export function isAccountDeactivatedRefusal(error: unknown): boolean {
  return (
    error instanceof ORPCError &&
    (error.code === 'ACCOUNT_DEACTIVATED' ||
      (error.code === 'FORBIDDEN' && AccountDeactivatedRefusalSchema.safeParse(error.data).success))
  );
}

export function isListingCursorRefused(error: unknown): boolean {
  const { source, code } = classifyPublicApiError(error);
  return source === 'api' && code === 'PRECONDITION_FAILED';
}

export const PUBLIC_API_BRAIN_NOT_FOUND_MESSAGE = 'Project not found';

export const PUBLIC_API_ROUTE_NOT_FOUND_MESSAGE = 'Route not found';

const ROUTE_NOT_FOUND_PROBLEM_TYPE = problemType('not-found');

function carriesOnlyRouteNotFoundType(data: unknown): boolean {
  if (data === undefined) return true;
  return (
    isPublicApiAnswerObject(data) &&
    Object.keys(data).length === 1 &&
    data.type === ROUTE_NOT_FOUND_PROBLEM_TYPE
  );
}

function namesMissingResource(error: unknown): boolean {
  return (
    error instanceof ORPCError &&
    isPublicApiAnswerObject(error.data) &&
    typeof error.data.resource === 'string'
  );
}

export function isPublicApiRouteNotFound(error: unknown): boolean {
  const failure = classifyPublicApiError(error);
  if (failure.source !== 'api' && failure.source !== 'client') return false;
  if (failure.code !== 'NOT_FOUND') return false;
  if (!failure.defined) return !namesMissingResource(error);
  return (
    carriesOnlyRouteNotFoundType(failure.data) &&
    error instanceof Error &&
    error.message === PUBLIC_API_ROUTE_NOT_FOUND_MESSAGE
  );
}

async function gatewayProblemType(error: unknown): Promise<unknown> {
  const body: unknown = error instanceof MalformedResponseError ? error.response.body : undefined;
  try {
    const problem: unknown =
      body instanceof ReadableStream ? await new Response(body).json() : body;
    return typeof problem === 'object' && problem !== null
      ? Reflect.get(problem, 'type')
      : undefined;
  } catch {
    return undefined;
  }
}

export async function isPublicApiServedWithoutRoute(error: unknown): Promise<boolean> {
  const failure = classifyPublicApiError(error);
  if (failure.source === 'gateway') {
    return (
      failure.status === 404 && (await gatewayProblemType(error)) === ROUTE_NOT_FOUND_PROBLEM_TYPE
    );
  }
  const resource = publicApiNotFoundResource(error);
  if (resource !== undefined) return resource === 'brain';
  return isPublicApiRouteNotFound(error);
}

const LEGACY_NOT_FOUND_RESOURCES: ReadonlyMap<string, NotFoundResource> = new Map([
  ['Document not found', 'document'],
  [PUBLIC_API_BRAIN_NOT_FOUND_MESSAGE, 'brain'],
]);

function knownResource<const Known extends readonly string[]>(
  known: Known,
  data: { readonly resource: string } | undefined,
): Known[number] | undefined {
  return known.find((resource) => resource === data?.resource);
}

export function scopeNotFoundResource(error: unknown): ScopeNotFound['resource'] | undefined {
  const failure = classifyPublicApiError(error);
  if (failure.source !== 'api' || failure.code !== 'NOT_FOUND' || !failure.defined)
    return undefined;
  return knownResource(SCOPE_NOT_FOUND_RESOURCES, ScopeNotFoundSchema.safeParse(failure.data).data);
}

export function documentNotFoundError(): ORPCError<'NOT_FOUND', { resource: 'document' }> {
  return createORPCErrorFromJson({
    defined: true,
    code: 'NOT_FOUND',
    message: 'Document not found',
    data: { resource: 'document' },
  });
}

export function publicApiNotFoundResource(error: unknown): NotFoundResource | undefined {
  const failure = classifyPublicApiError(error);
  if (failure.source !== 'api' || failure.code !== 'NOT_FOUND') return undefined;
  if (failure.defined)
    return knownResource(NOT_FOUND_RESOURCES, NotFoundResourceSchema.safeParse(failure.data).data);
  if (!(error instanceof ORPCError)) return undefined;
  if (error.data !== undefined)
    return knownResource(NOT_FOUND_RESOURCES, NotFoundResourceSchema.safeParse(error.data).data);
  return LEGACY_NOT_FOUND_RESOURCES.get(error.message);
}

function issueField(path: ValidationError['issues'][number]['path']): string {
  return (path ?? [])
    .map((segment) => String(typeof segment === 'object' ? segment.key : segment))
    .join('.');
}

export interface PublicApiRequestIssue {
  readonly field: string;
  readonly message: string;
}

function isIssue(value: unknown): value is ValidationError['issues'][number] {
  return (
    typeof value === 'object' &&
    value !== null &&
    typeof Reflect.get(value, 'message') === 'string' &&
    (Reflect.get(value, 'path') === undefined || Array.isArray(Reflect.get(value, 'path')))
  );
}

function requestIssue(issue: ValidationError['issues'][number]): PublicApiRequestIssue {
  return { field: issueField(issue.path), message: issue.message };
}

export function publicApiRequestIssues(error: unknown): readonly PublicApiRequestIssue[] {
  if (!(error instanceof ORPCError) || error.code !== 'BAD_REQUEST') return [];
  if (error.cause instanceof ValidationError) return error.cause.issues.map(requestIssue);
  const issues: unknown =
    typeof error.data === 'object' && error.data !== null
      ? Reflect.get(error.data, 'issues')
      : undefined;
  return Array.isArray(issues) ? issues.filter(isIssue).map(requestIssue) : [];
}

export function publicApiContentControlAdmission(error: unknown): boolean {
  if (!(error instanceof ORPCError) || error.code !== 'BAD_REQUEST') return false;
  if (error.cause instanceof ValidationError)
    return error.cause.issues.some(isContentControlAdmissionIssue);
  return (
    typeof error.data === 'object' &&
    error.data !== null &&
    Reflect.get(error.data, 'contentControlAdmission') === true
  );
}

const REFUSAL_DETAIL_KEY = 'detail' satisfies keyof BrainRequestRefusalAnswer;

export function publicApiFailureDetail(error: unknown): string | undefined {
  const issues = publicApiRequestIssues(error);
  if (issues.length > 0) {
    return issues
      .map((issue) => (issue.field === '' ? issue.message : `${issue.field}: ${issue.message}`))
      .join('; ');
  }
  const failure = classifyPublicApiError(error);
  const detail: unknown =
    failure.defined && typeof failure.data === 'object' && failure.data !== null
      ? Reflect.get(failure.data, REFUSAL_DETAIL_KEY)
      : undefined;
  return typeof detail === 'string' ? detail : undefined;
}

export function publicApiResponseIssueFields(error: unknown): readonly string[] {
  if (!(error instanceof ORPCError) || !isValidationFailure(error, 'INTERNAL_SERVER_ERROR')) {
    return [];
  }
  return error.cause.issues.map((issue) => issueField(issue.path));
}

function publicApiCodeKind(code: string, data: unknown): PublicApiErrorKind {
  if (code === 'CONFLICT' && refusesOutdatedClient(data)) return 'client-outdated';
  const cause = causeOf(code);
  if (cause !== undefined) return answerKindForStatus(cause.status);
  return ownValue(KIND_BY_CODE, code) ?? 'internal';
}

export function publicApiErrorType(code: string, data: unknown): ProblemType {
  return problemType(agentErrorCode({ kind: publicApiCodeKind(code, data), code, data }));
}

export function publicApiErrorReference(error: unknown): string | undefined {
  if (!(error instanceof ORPCError) || error.code !== 'INTERNAL_SERVER_ERROR') return undefined;
  const { cause } = error;
  if (!(cause instanceof ResponseError)) return undefined;
  const requestId = cause.response.headers[REQUEST_ID_HEADER];
  return typeof requestId === 'string' && isValidRequestId(requestId) ? requestId : undefined;
}
