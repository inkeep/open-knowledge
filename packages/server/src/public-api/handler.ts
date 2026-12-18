import { fnv1aDigest } from '@inkeep/openknowledge-core/bridge/hash-util';
import {
  type CauseCode,
  type CauseData,
  capacityWarningOf,
  causeError,
  causeOf,
  ERROR_STATUSES,
  getPublicApiMeta,
  isBrainWriteProcedure,
  isCauseCode,
  isContentControlAdmissionIssue,
  isPublicApiAnswerObject,
  PUBLIC_API_COMMON_ERROR_STATUSES,
  PUBLIC_API_ERROR_CODES,
  PUBLIC_API_ROUTE_NOT_FOUND_MESSAGE,
  PUBLIC_API_TRANSPORT_ERROR_CODES,
  type PublicApiMeta,
  publicApiDeprecationHeaders,
  publicApiErrorType,
  type RetryAfterCauseCode,
  type Retryability,
  replyWarnings,
  unsupportedSortOf,
} from '@inkeep/openknowledge-core/public-api';
import {
  type AnsweredRetry,
  applyErrorPolicyHeaders,
  encodePublicApiError,
} from '@inkeep/openknowledge-core/public-api/error-answer';
import { DOCUMENT_IMPORT_MAX_BODY_BYTES } from '@inkeep/openknowledge-core/schemas/api';
import { SKILL_INLINE_IMPORT_MAX_BODY_BYTES } from '@inkeep/openknowledge-core/skills-catalog/companion-bytes';
import { CLOUD_UPLOAD_REQUEST_MAX_BODY_BYTES } from '@inkeep/openknowledge-core/uploads';
import { boundedCauseCode } from '@inkeep/openknowledge-core/util/cause-code';
import { cloneORPCError } from '@orpc/client';
import { type AnyProcedureContract, ValidationError } from '@orpc/contract';
import { getOpenAPIMeta } from '@orpc/openapi';
import { OpenAPIHandler, type OpenAPIHandlerOptions } from '@orpc/openapi/fetch';
import { OpenAPIMatcher } from '@orpc/openapi/standard';
import {
  type AnyMiddleware,
  type AnyProcedure,
  type AnyRouter,
  type Context,
  Lazy,
  ORPCError,
  Procedure,
  type Router,
} from '@orpc/server';
import {
  RequestLimitHandlerPlugin,
  ResponseHeadersPlugin,
  type ResponseHeadersPluginContext,
} from '@orpc/server/plugins';
import { ifMatchSatisfied } from '../asset-conditional.ts';
import {
  isJsonContentType,
  isStructuredJsonContentType,
  JSON_MEDIA_TYPE,
} from '../http/json-media-type.ts';
import { MAX_BODY_BYTES } from '../http/request-body-policy.ts';
import {
  type CloudflareErrorKind,
  cloudflareMessageKind,
  isRpcMethodMissing,
} from '../operation-error-kind.ts';
import { getLogger } from '../runtime-logger.ts';
import { type BrainCapacityReader, readCapacityNotice } from '../storage/brain-capacity.ts';
import {
  inboundRequestId,
  isPublicApiFailureStatus,
  isValidRequestId,
  PUBLIC_API_ERROR_STATUS,
  type PublicApiErrorCode,
  publicApiCodeForStatus,
  REQUEST_ID_HEADER,
  WRITE_TIMEOUT_MS,
} from './boundary.ts';
import { authorizationRefusal } from './brain-ownership.ts';
import { withClosedResponseEnums } from './closed-response-schema.ts';
import { withEarlierCloudAppAnswer } from './earlier-cloud-app-answers.ts';
import { carriesPollutingKey, POLLUTING_INPUT_MESSAGE } from './polluting-input.ts';
import { answeringOperation } from './undeclared-answers.ts';

export { isJsonContentType } from '../http/json-media-type.ts';
export {
  fetchRequestId,
  fetchRequestWithId,
  inboundRequestId,
  isPublicApiFailureStatus,
  isPublicApiPath,
  isPublicApiRetryGuidedStatus,
  isValidRequestId,
  PUBLIC_API_DEFAULT_RETRY_AFTER_SECONDS,
  PUBLIC_API_ERROR_STATUS,
  type PublicApiErrorCode,
  publicApiCodeForStatus,
  REQUEST_ID_HEADER,
} from './boundary.ts';

export const PUBLIC_API_FAILURE_CODES = [
  'INTERNAL_SERVER_ERROR',
  'SERVICE_UNAVAILABLE',
  'GATEWAY_TIMEOUT',
  'INSUFFICIENT_STORAGE',
] as const satisfies readonly PublicApiErrorCode[];

export type PublicApiFailureCode = (typeof PUBLIC_API_FAILURE_CODES)[number];

type CommonErrorCode = keyof typeof PUBLIC_API_COMMON_ERROR_STATUSES;

export interface PublicApiProcedureInfo {
  readonly path: readonly string[];
  readonly procedure: AnyProcedure;
  readonly meta: PublicApiMeta | undefined;
}

export interface PublicApiFailure<T extends Context> {
  readonly procedure: string | undefined;
  readonly code: string;
  readonly status: number;
  readonly cause: unknown;
  readonly context: T;
  readonly requestId?: string;
}

export interface PublicApiHandlerOptions<T extends Context> {
  readonly authorization?: AnyMiddleware;
  readonly maxBodyBytes?: number;
  readonly timeoutMs?: (procedure: PublicApiProcedureInfo) => number | undefined;
  readonly onFailure?: (failure: PublicApiFailure<T>) => void;
  readonly onDispatch?: (procedure: PublicApiProcedureInfo) => void;
  readonly onAbandoned?: (work: Promise<unknown>, context: T) => void;
  readonly capacity?: BrainCapacityReader;
}

export interface PublicApiResponseInit {
  readonly headers?: HeadersInit;
}

export type PublicApiErrorData =
  | Readonly<Record<string, string | boolean | readonly string[]>>
  | NonNullable<CauseData<'SETTINGS_UNREADABLE'>>;

export interface PublicApiErrorEnvelope {
  readonly status: number;
  readonly headers: Readonly<Record<string, string>>;
  readonly body: string;
}

export interface PublicApiServedProcedures {
  readonly procedures: ReadonlyMap<string, AnyProcedure>;
}

export interface PublicApiHandler<T extends Context> extends PublicApiServedProcedures {
  routeLabel(method: string, pathname: string): Promise<string | undefined>;
  handle(request: Request, context: T, init?: PublicApiResponseInit): Promise<Response | undefined>;
}

export type PublicApiErrorFactories<Code extends string> = {
  readonly [K in Code]: (options?: {
    readonly message?: string;
    readonly cause?: unknown;
  }) => ORPCError<K, unknown>;
};

const log = getLogger('public-api');

const REGISTERED_CODES: ReadonlySet<string> = new Set([
  ...PUBLIC_API_ERROR_CODES,
  ...PUBLIC_API_TRANSPORT_ERROR_CODES,
]);
const NODE_DEFECT_CODE = /^ERR_/;
const ERROR_CLASS_NAME = /^[A-Za-z_$][\w$]{0,63}$/;
const MAX_CAUSE_DEPTH = 8;
const STACK_FRAME = /^\s+at (?:(.+?) \()?(.+?):(\d+):(\d+)\)?$/;
const LOCATOR_CALLER = /^[\w$.<>[\] ]{1,80}$/;
const LOCATOR_FILE = /^[\w@.+:-]{1,100}(?:\/[\w@.+:-]{1,100})?:\d+:\d+$/;
const MAX_LOCATOR_FRAMES = 5;
const MAX_LOCATOR_LENGTH = 512;
const STACK_FRAME_LINE = /^\s+at /;
const RUNTIME_FLAGS = ['retryable', 'overloaded', 'remote', 'durableObjectReset'] as const;
type RuntimeFlag = (typeof RUNTIME_FLAGS)[number];

function isPublicApiErrorCode(code: string): code is PublicApiErrorCode {
  return REGISTERED_CODES.has(code);
}

function answeredKindCode(code: string): PublicApiErrorCode {
  if (isPublicApiErrorCode(code)) return code;
  const cause = causeOf(code);
  return cause === undefined ? 'INTERNAL_SERVER_ERROR' : publicApiCodeForStatus(cause.status);
}

function failureRequestId(context: Context): string | undefined {
  const carried: unknown = context.requestId;
  if (typeof carried === 'string' && isValidRequestId(carried)) return carried;
  const request: unknown = context.request;
  return request instanceof Request ? inboundRequestId(request) : undefined;
}

function withRequestId(context: Context): { readonly requestId?: string } {
  const requestId = failureRequestId(context);
  return requestId === undefined ? {} : { requestId };
}

function errorName(value: unknown): string {
  if (!(value instanceof Error)) return typeof value;
  return ERROR_CLASS_NAME.test(value.name) ? value.name : 'Error';
}

function wrappedCause(value: unknown): unknown {
  let node = value;
  for (let depth = 0; depth < MAX_CAUSE_DEPTH; depth += 1) {
    if (!(node instanceof ORPCError) || !(node.cause instanceof Error)) return node;
    node = node.cause;
  }
  return node;
}

function causeChainCode(value: unknown): string | undefined {
  const visited = new Set<object>();
  let node = value;
  while (typeof node === 'object' && node !== null && !visited.has(node)) {
    if (visited.size === MAX_CAUSE_DEPTH) return undefined;
    visited.add(node);
    const code = node instanceof ORPCError ? undefined : boundedCauseCode(node);
    if (code !== undefined) return code;
    node = 'cause' in node ? node.cause : undefined;
  }
  return undefined;
}

function runtimeFailure(value: unknown): CloudflareErrorKind | undefined {
  const visited = new Set<object>();
  let node = value;
  while (typeof node === 'object' && node !== null && !visited.has(node)) {
    if (visited.size === MAX_CAUSE_DEPTH) return undefined;
    visited.add(node);
    if (isRpcMethodMissing(node)) return 'rpc-method-missing';
    const kind = node instanceof Error ? cloudflareMessageKind(node.message) : undefined;
    if (kind !== undefined) return kind;
    node = 'cause' in node ? node.cause : undefined;
  }
  return undefined;
}

export function causeDetail(value: unknown): {
  readonly name: string;
  readonly code?: string;
  readonly runtime?: CloudflareErrorKind;
} {
  const name = errorName(wrappedCause(value));
  const code = causeChainCode(value);
  const runtime = runtimeFailure(value);
  return {
    name,
    ...(code === undefined ? {} : { code }),
    ...(runtime === undefined ? {} : { runtime }),
  };
}

function messageDigest(value: unknown): string | undefined {
  const visited = new Set<object>();
  let node = value;
  while (typeof node === 'object' && node !== null && !visited.has(node)) {
    if (visited.size === MAX_CAUSE_DEPTH) return undefined;
    visited.add(node);
    if (node instanceof Error && typeof node.message === 'string' && node.message !== '')
      return fnv1aDigest(node.message.replace(/\d+/g, '0'));
    node = 'cause' in node ? node.cause : undefined;
  }
  return undefined;
}

function frameCount(value: unknown): number | undefined {
  if (!(value instanceof Error) || typeof value.stack !== 'string') return undefined;
  return value.stack.split('\n').filter((line) => STACK_FRAME_LINE.test(line)).length;
}

function runtimeFlags(value: unknown): Partial<Record<RuntimeFlag, boolean>> {
  if (!(value instanceof Error)) return {};
  return Object.fromEntries(
    RUNTIME_FLAGS.flatMap((flag) => {
      const set: unknown = Reflect.get(value, flag);
      return typeof set === 'boolean' ? [[flag, set]] : [];
    }),
  );
}

function stackFrames(error: Error, stack: string): string | undefined {
  if (error.message === '') return stack.slice(stack.indexOf('\n') + 1);
  const header = stack.indexOf(`${error.message}\n`);
  return header === -1 ? undefined : stack.slice(header + error.message.length + 1);
}

function locatorFrame(line: string): string | undefined {
  const frame = STACK_FRAME.exec(line);
  if (frame === null) return undefined;
  const [, caller, file = '', row, column] = frame;
  const location = `${file.split(/[\\/]/).filter(Boolean).slice(-2).join('/')}:${row}:${column}`;
  if (!LOCATOR_FILE.test(location)) return undefined;
  return caller !== undefined && LOCATOR_CALLER.test(caller) ? `${caller} (${location})` : location;
}

function throwSite(value: unknown): string | undefined {
  if (!(value instanceof Error) || typeof value.stack !== 'string') return undefined;
  const frames = stackFrames(value, value.stack);
  if (frames === undefined) return undefined;
  let locator = '';
  let kept = 0;
  for (const line of frames.split('\n')) {
    if (kept === MAX_LOCATOR_FRAMES) break;
    const frame = locatorFrame(line);
    if (frame === undefined) continue;
    const next = locator === '' ? frame : `${locator}\n${frame}`;
    if (next.length > MAX_LOCATOR_LENGTH) break;
    locator = next;
    kept += 1;
  }
  return locator === '' ? undefined : locator;
}

export interface PublicApiCauseDetail {
  readonly name: string;
  readonly code?: string;
  readonly runtime?: CloudflareErrorKind;
  readonly stack?: string;
  readonly messageDigest?: string;
  readonly frames?: number;
  readonly retryable?: boolean;
  readonly overloaded?: boolean;
  readonly remote?: boolean;
  readonly durableObjectReset?: boolean;
}

export type PublicApiCauseRule = (
  cause: unknown,
  code: PublicApiErrorCode | undefined,
) => PublicApiCauseDetail;

const UNLOCATED_ANSWERS: ReadonlySet<PublicApiErrorCode> = new Set<PublicApiErrorCode>([
  'BAD_REQUEST',
  'PAYLOAD_TOO_LARGE',
  'CLIENT_CLOSED_REQUEST',
  'GATEWAY_TIMEOUT',
]);

function locatedCause(detail: PublicApiCauseDetail, cause: unknown): PublicApiCauseDetail {
  const stack = throwSite(cause);
  const located = stack === undefined ? detail : { ...detail, stack };
  if (detail.code !== undefined || detail.runtime !== undefined) return located;
  const fault = wrappedCause(cause);
  if (throwSite(fault) !== undefined) return located;
  const digest = messageDigest(fault);
  if (digest !== undefined) return { ...located, messageDigest: digest };
  const frames = frameCount(fault);
  return { ...located, ...(frames === undefined ? {} : { frames }), ...runtimeFlags(fault) };
}

export function publicApiFailureCause(cause: unknown, code: PublicApiErrorCode | undefined) {
  const detail = causeDetail(cause);
  return code === 'INTERNAL_SERVER_ERROR' ? locatedCause(detail, cause) : detail;
}

export function publicApiFaultCause(
  cause: unknown,
  answered: PublicApiErrorCode | undefined,
): PublicApiCauseDetail {
  const detail = causeDetail(cause);
  if (answered !== undefined && UNLOCATED_ANSWERS.has(answered)) return detail;
  if (answered === 'INTERNAL_SERVER_ERROR') return locatedCause(detail, cause);
  if (detail.code !== undefined && !NODE_DEFECT_CODE.test(detail.code)) return detail;
  return locatedCause(detail, cause);
}

export function publicApiFailureRecord(
  failure: PublicApiFailure<Context>,
  describe: PublicApiCauseRule = publicApiFailureCause,
) {
  return {
    procedure: failure.procedure,
    code: failure.code,
    status: failure.status,
    ...(failure.requestId === undefined
      ? withRequestId(failure.context)
      : { requestId: failure.requestId }),
    ...(failure.cause === undefined
      ? {}
      : {
          cause: describe(
            failure.cause,
            failure.code === 'WRITE_OUTCOME_UNKNOWN' ? undefined : answeredKindCode(failure.code),
          ),
        }),
  };
}

export interface PublicApiFailureFields {
  readonly route?: string;
  readonly stage?: string;
  readonly reason?: string;
  readonly upstreamStatus?: number;
  readonly error_kind?: string;
  readonly brainId?: string;
  readonly overloaded?: boolean;
  readonly retryable?: boolean;
}

export function logPublicApiFailure(
  failure: PublicApiFailure<Context>,
  fields: PublicApiFailureFields = {},
): void {
  const record = { ...publicApiFailureRecord(failure), ...fields };
  if (failure.code === 'CLIENT_CLOSED_REQUEST') {
    log.info(record, 'Public API client closed the request');
    return;
  }
  log.error(record, 'Public API request failed');
}

export function logExpectedRefusalAtInfo(
  isExpected: (failure: PublicApiFailure<Context>) => boolean,
  message: string,
  otherwise: (failure: PublicApiFailure<Context>) => void = logPublicApiFailure,
): (failure: PublicApiFailure<Context>) => void {
  return (failure) => {
    if (isExpected(failure)) log.info(publicApiFailureRecord(failure), message);
    else otherwise(failure);
  };
}

function logSinkFailure(failure: PublicApiFailure<Context>, sinkError: unknown): void {
  try {
    log.error(
      { ...publicApiFailureRecord(failure), sinkError: { name: errorName(sinkError) } },
      'Public API failure sink failed',
    );
  } catch {}
}

function warnWriteOverrun(procedure: string, context: Context, budgetMs: number): void {
  try {
    log.warn(
      { procedure, ...withRequestId(context), budgetMs },
      'Public API write passed its budget',
    );
  } catch {}
}

function warnAbandonedFailure(procedure: string, context: Context, fault: unknown): void {
  try {
    log.warn(
      { procedure, ...withRequestId(context), cause: causeDetail(fault) },
      'Public API read failed after it was abandoned',
    );
  } catch {}
}

type HeaderRecord = Readonly<Record<string, string | readonly string[] | undefined>>;

interface ReadDeadline {
  readonly reason: DOMException;
  readonly at: number;
}

interface CallState {
  readonly ifMatch: string | null;
  readonly deadline: ReadDeadline | undefined;
  readonly requestId: string | undefined;
  reported: boolean;
  createStatus?: 200 | 201;
  fault: { readonly error: unknown } | undefined;
}

export const READ_TIMEOUT_MS = 15_000;
const MAX_TIMER_DELAY_MS = 2_147_483_647;
const UNSUPPORTED_MEDIA_MESSAGE = `The request body must use the ${JSON_MEDIA_TYPE} media type`;
const KIB = 1024;
const MIB = KIB * KIB;
const BODYLESS_METHODS: ReadonlySet<string> = new Set(['GET', 'HEAD']);
const BODY_HINT_HEADER = 'standard-server';
const ZERO_LENGTH = /^0+$/;
const ABANDONED = Symbol('abandoned');
const CALLS = new WeakMap<AbortSignal, CallState>();

export function ifMatchHeader(signal: AbortSignal | undefined): string | null {
  return signal === undefined ? null : (CALLS.get(signal)?.ifMatch ?? null);
}

export function requiresExistingTarget(signal: AbortSignal | undefined): boolean {
  return ifMatchHeader(signal) === '*';
}

export function enforceIfMatch(signal: AbortSignal | undefined, etag?: string): void {
  if (!ifMatchSatisfied(ifMatchHeader(signal), etag, true)) throw ifMatchFailed();
}

export function ifMatchFailed() {
  return new ORPCError('PRECONDITION_FAILED', {
    message: 'The target does not satisfy If-Match. Read it again before retrying.',
  });
}
type RetryGuidedCode = 'SERVICE_UNAVAILABLE' | 'TOO_MANY_REQUESTS' | RetryAfterCauseCode;

const RETRY_AFTER = Symbol('retry-after');
const RETRY_GUIDANCE = new WeakMap<AbortSignal, string | null>();
const REQUEST_IDS = new WeakMap<AbortSignal, string>();

const ANSWERING_OPERATION_IDS = new WeakMap<AbortSignal, string>();
const STREAMED_ANSWERS = new WeakSet<AbortSignal>();

const CAUSE_RETRY = new WeakMap<AbortSignal, Retryability>();

const RECORDED_FAULTS = new WeakSet<object>();
const AS_THROWN = Symbol('as-thrown');
const WITHOUT_CAPACITY_FIGURES = new WeakSet<Request>();

export class ServerShuttingDownError extends Error {
  constructor() {
    super('The server is shutting down.');
    this.name = 'ServerShuttingDownError';
  }
}

function guided<E extends ORPCError<RetryGuidedCode, unknown>>(
  error: E,
  retryAfter: string | null,
): E {
  Object.defineProperty(error, RETRY_AFTER, { value: retryAfter, configurable: true });
  return error;
}

const LOST_WRITE_ANSWERS = new WeakSet<ORPCError<string, unknown>>();

export function lostWriteAnswer(
  message: string,
  cause?: unknown,
): ORPCError<'WRITE_OUTCOME_UNKNOWN', undefined> {
  const error = causeError('WRITE_OUTCOME_UNKNOWN', {
    message,
    ...(cause === undefined ? {} : { cause }),
  });
  LOST_WRITE_ANSWERS.add(error);
  return error;
}

export function withoutRetryAfter<E extends ORPCError<RetryGuidedCode, unknown>>(error: E): E {
  return guided(error, null);
}

export function withholdCapacityFigures(request: Request): void {
  WITHOUT_CAPACITY_FIGURES.add(request);
}

function capacityFor(
  context: Context,
  capacity: BrainCapacityReader | undefined,
): BrainCapacityReader | undefined {
  const request: unknown = context.request;
  return request instanceof Request && WITHOUT_CAPACITY_FIGURES.has(request) ? undefined : capacity;
}

export function withRetryAfter<E extends ORPCError<RetryGuidedCode, unknown>>(
  error: E,
  retryAfter: string,
): E {
  return guided(error, retryAfter);
}

function pinnedAsThrown(thrown: unknown): ORPCError<string, unknown> {
  const error =
    thrown instanceof ORPCError
      ? thrown
      : new ORPCError('INTERNAL_SERVER_ERROR', { cause: thrown });
  if (!Object.hasOwn(error, AS_THROWN)) Object.defineProperty(error, AS_THROWN, { value: error });
  return error;
}

function asThrown(answered: ORPCError<string, unknown>): ORPCError<string, unknown> {
  const thrown: unknown = Reflect.get(answered, AS_THROWN);
  return thrown instanceof ORPCError ? thrown : answered;
}

function retryAfterOf(error: unknown): string | null | undefined {
  if (!(error instanceof ORPCError) || !(RETRY_AFTER in error)) return undefined;
  const retryAfter = error[RETRY_AFTER];
  return typeof retryAfter === 'string' ? retryAfter : null;
}

export function withFailureRecord<E extends ORPCError<string, unknown>>(error: E): E {
  RECORDED_FAULTS.add(error);
  return error;
}

export function hasFailureRecord(error: unknown): boolean {
  return error instanceof ORPCError && RECORDED_FAULTS.has(error);
}

function recordsFailure(error: unknown, status: number): boolean {
  return isPublicApiFailureStatus(status) || hasFailureRecord(error);
}

export function publicApiDefaultTimeoutMs(procedure: AnyProcedure): number {
  return getPublicApiMeta(procedure)?.effect === 'read' ? READ_TIMEOUT_MS : WRITE_TIMEOUT_MS;
}

export function publicApiRemainingMs(signal: AbortSignal | undefined): number | undefined {
  const deadlineAt = signal === undefined ? undefined : CALLS.get(signal)?.deadline?.at;
  return deadlineAt === undefined
    ? undefined
    : Math.max(0, Math.floor(deadlineAt - performance.now()));
}

const UNMAPPED_ERROR_STATUS = PUBLIC_API_ERROR_STATUS.INTERNAL_SERVER_ERROR;

const CHOOSES_SUCCESS_STATUS = new WeakSet<object>();

export interface CreatedOrExisting<Answer> {
  readonly created: boolean;
  readonly answer: Answer;
}

export function answeringCreatedOrExisting<
  Options extends { readonly signal?: AbortSignal | undefined },
  Answer,
>(
  handle: (options: Options) => Promise<CreatedOrExisting<Answer>>,
): (options: Options) => Promise<Answer> {
  const answering = async (options: Options) => {
    const { created, answer } = await handle(options);
    const call = options.signal === undefined ? undefined : CALLS.get(options.signal);
    if (call !== undefined) call.createStatus = created ? 201 : 200;
    return answer;
  };
  CHOOSES_SUCCESS_STATUS.add(answering);
  return answering;
}

function successStatusRefusal(
  path: readonly string[],
  procedure: AnyProcedure,
): string | undefined {
  const declared = getPublicApiMeta(procedure)?.successStatuses;
  if (declared === undefined || getOpenAPIMeta(procedure)?.outputStructure === 'detailed')
    return undefined;
  const chooses = CHOOSES_SUCCESS_STATUS.has(procedure['~orpc'].handler);
  if (declared.length > 1 && !chooses)
    return `Public API procedure "${path.join('.')}" declares ${declared.join(' and ')} but its handler cannot choose between them; build it with answeringCreatedOrExisting`;
  if (declared.length === 1 && chooses)
    return `Public API procedure "${path.join('.')}" declares only ${declared.join('')} but its handler chooses between 200 and 201`;
  return undefined;
}

function statusOf(code: string): number {
  if (isPublicApiErrorCode(code)) return PUBLIC_API_ERROR_STATUS[code];
  const cause = causeOf(code);
  if (cause !== undefined) return cause.status;
  return Object.hasOwn(PUBLIC_API_COMMON_ERROR_STATUSES, code)
    ? PUBLIC_API_COMMON_ERROR_STATUSES[code as CommonErrorCode]
    : UNMAPPED_ERROR_STATUS;
}

type AnsweredCode = PublicApiErrorCode | CauseCode;

function canonicalMessage(code: AnsweredCode): string {
  return new ORPCError(code).message;
}

function withProblemType<Body extends { readonly code: string; readonly data?: unknown }>(
  body: Body,
): Body {
  const { data } = body;
  if (isCauseCode(body.code) || (data !== undefined && !isPlainObject(data))) return body;
  return { ...body, data: { ...data, type: publicApiErrorType(body.code, data) } };
}

function refusesContentControl(error: ORPCError<string, unknown>): boolean {
  return (
    error.code === 'BAD_REQUEST' &&
    error.cause instanceof ValidationError &&
    error.cause.issues.some(isContentControlAdmissionIssue)
  );
}

function answeredBody(error: ORPCError<string, unknown>) {
  const { defined: _defined, ...body } = error.toJSON();
  if (!refusesContentControl(error) || !isPlainObject(body.data)) return withProblemType(body);
  return withProblemType({ ...body, data: { ...body.data, contentControlAdmission: true } });
}

function envelopeBody(code: AnsweredCode, message: string, data?: PublicApiErrorData) {
  return withProblemType({ code, message, data });
}

function maskedBody(code: string) {
  const registered: AnsweredCode =
    isPublicApiErrorCode(code) || isCauseCode(code) ? code : 'INTERNAL_SERVER_ERROR';
  return envelopeBody(registered, canonicalMessage(registered));
}

function applyPolicyHeaders(
  headers: Headers,
  answered: AnsweredRetry,
  init: PublicApiResponseInit | undefined,
  guidance?: string | null,
): Headers {
  return applyErrorPolicyHeaders(headers, answered, init?.headers, guidance);
}

export function publicApiErrorEnvelope(
  code: AnsweredCode,
  message: string,
  init?: PublicApiResponseInit,
  data?: PublicApiErrorData,
): PublicApiErrorEnvelope {
  const payload = envelopeBody(code, message, data);
  return encodePublicApiError(code, {
    message: payload.message,
    data: payload.data,
    headers: init?.headers,
  });
}

function envelopeResponse(envelope: PublicApiErrorEnvelope): Response {
  return new Response(envelope.body, { status: envelope.status, headers: envelope.headers });
}

export function publicApiRefusalResponse(
  code: AnsweredCode,
  init?: PublicApiResponseInit,
  data?: PublicApiErrorData,
): Response {
  return envelopeResponse(publicApiErrorEnvelope(code, canonicalMessage(code), init, data));
}

function bodyTooLargeMessage(maxBodyBytes: number): string {
  return `The request body exceeds the ${byteSize(maxBodyBytes)} limit`;
}

export function publicApiBodyTooLargeResponse(
  maxBodyBytes: number,
  init?: PublicApiResponseInit,
): Response {
  return envelopeResponse(
    publicApiErrorEnvelope('PAYLOAD_TOO_LARGE', bodyTooLargeMessage(maxBodyBytes), init),
  );
}

export function publicApiRouteNotFound(init?: PublicApiResponseInit): Response {
  return envelopeResponse(
    publicApiErrorEnvelope('NOT_FOUND', PUBLIC_API_ROUTE_NOT_FOUND_MESSAGE, init),
  );
}

function headerValue(headers: HeaderRecord, name: string): string | undefined {
  const value = headers[name];
  return typeof value === 'string' ? value : value?.join(', ');
}

function carriesBody(method: string, headers: HeaderRecord): boolean {
  if (headerValue(headers, 'transfer-encoding') !== undefined) return true;
  const length = headerValue(headers, 'content-length');
  if (length !== undefined) return !ZERO_LENGTH.test(length.trim());
  return !BODYLESS_METHODS.has(method) && headerValue(headers, 'content-type') !== undefined;
}

function refusesBody(method: string, headers: HeaderRecord): boolean {
  if (!carriesBody(method, headers)) return false;
  const hint = headerValue(headers, BODY_HINT_HEADER);
  return (
    !isJsonContentType(headerValue(headers, 'content-type')) ||
    (hint !== undefined && hint !== 'json')
  );
}

function bodyReadOnDemand(request: Request): ReadableStream<Uint8Array> {
  let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
  return new ReadableStream<Uint8Array>(
    {
      async pull(controller) {
        reader ??= request.body?.getReader();
        const next = await reader?.read();
        if (next === undefined || next.done) controller.close();
        else controller.enqueue(next.value);
      },
      cancel: (reason) => reader?.cancel(reason),
    },
    { highWaterMark: 0 },
  );
}

function decodedAsJson(request: Request): Request {
  if (
    BODYLESS_METHODS.has(request.method) ||
    request.headers.has(BODY_HINT_HEADER) ||
    !isStructuredJsonContentType(request.headers.get('content-type') ?? undefined)
  )
    return request;
  const headers = new Headers(request.headers);
  headers.set(BODY_HINT_HEADER, 'json');
  return new Request(request.url, {
    method: request.method,
    headers,
    body: bodyReadOnDemand(request),
    signal: request.signal,
    duplex: 'half',
  } as RequestInit);
}

function isCancellation(cause: unknown, signal: AbortSignal): boolean {
  return cause === signal.reason || errorName(cause) === 'AbortError';
}

function maskedCode(
  cause: unknown,
  signal: AbortSignal | undefined,
  call: CallState | undefined,
): PublicApiErrorCode {
  if (!signal?.aborted) return 'INTERNAL_SERVER_ERROR';
  if (call?.deadline !== undefined && signal.reason === call.deadline.reason) {
    return 'GATEWAY_TIMEOUT';
  }
  return isCancellation(cause, signal) ? 'CLIENT_CLOSED_REQUEST' : 'INTERNAL_SERVER_ERROR';
}

function maskedError(
  cause: unknown,
  signal: AbortSignal | undefined,
  call: CallState | undefined,
): ORPCError<PublicApiErrorCode, undefined> {
  return new ORPCError(maskedCode(cause, signal, call), { cause });
}

function shutdownRefusal(
  procedure: AnyProcedure,
  reason: ServerShuttingDownError,
): ORPCError<'SERVICE_UNAVAILABLE', undefined> {
  const refusal: ORPCError<'SERVICE_UNAVAILABLE', undefined> = new ORPCError(
    'SERVICE_UNAVAILABLE',
    { message: reason.message, cause: reason },
  );
  return Object.assign(refusal, {
    defined: Object.hasOwn(procedure['~orpc'].errorMap, refusal.code),
  });
}

function startReadDeadline(inbound: AbortSignal, budget: number) {
  const reason = new DOMException(`Deadline of ${budget}ms exceeded`, 'TimeoutError');
  const controller = new AbortController();
  return {
    signal: AbortSignal.any([inbound, controller.signal]),
    deadline: { reason, at: performance.now() + budget },
    timer: setTimeout(() => controller.abort(reason), budget),
  };
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return (
    typeof value === 'object' && value !== null && Object.getPrototypeOf(value) === Object.prototype
  );
}

const STORAGE_FULL_CAUSES: ReadonlySet<string> = new Set<CauseCode>([
  'STORAGE_FULL',
  'STORAGE_LIMIT_REACHED',
]);

function withStorageFullFigures(
  error: ORPCError<string, unknown>,
  capacity: BrainCapacityReader | undefined,
): ORPCError<string, unknown> {
  if (STORAGE_FULL_CAUSES.has(error.code)) {
    const data = isPlainObject(error.data) ? error.data : {};
    const notice = data.capacity === undefined ? readCapacityNotice(capacity) : undefined;
    if (notice?.state !== 'full') return error;
    return Object.assign(cloneORPCError(error), { data: { ...data, capacity: notice } });
  }
  if (error.code !== 'INSUFFICIENT_STORAGE') return error;
  if (!isPlainObject(error.data) || error.data.reason !== 'storage_full') return error;
  const notice = readCapacityNotice(capacity);
  return Object.assign(cloneORPCError(error), {
    data: {
      ...error.data,
      retryable: false,
      ...(notice?.state === 'full' ? { capacity: notice } : {}),
    },
  });
}

function asUnsupportedSort(error: unknown, procedure: AnyProcedure): unknown {
  if (
    !(error instanceof ORPCError) ||
    error.code !== 'BAD_REQUEST' ||
    !(error.cause instanceof ValidationError)
  )
    return error;
  const refused = unsupportedSortOf(error.cause.issues, procedure['~orpc'].inputSchemas ?? []);
  if (refused === undefined) return error;
  return causeError('UNSUPPORTED_SORT', {
    message: `\`${refused.field}\` must be one of ${refused.allowed.map((value) => `\`${value}\``).join(', ')}.`,
    data: { field: refused.field, allowed: [...refused.allowed] },
    cause: error,
  });
}

function keepsOwnCode(error: ORPCError<string, unknown>): boolean {
  return (
    error.defined ||
    !isPublicApiFailureStatus(statusOf(error.code)) ||
    isPublicApiErrorCode(error.code) ||
    isCauseCode(error.code)
  );
}

function procedureBudget(
  info: PublicApiProcedureInfo,
  override: PublicApiHandlerOptions<Context>['timeoutMs'],
): number {
  const requested = override?.(info);
  return requested !== undefined && requested > 0 && requested <= MAX_TIMER_DELAY_MS
    ? requested
    : publicApiDefaultTimeoutMs(info.procedure);
}

function byteSize(bytes: number): string {
  if (bytes % MIB === 0) return `${bytes / MIB} MiB`;
  if (bytes % KIB === 0) return `${bytes / KIB} KiB`;
  return `${bytes} bytes`;
}

const SKILL_IMPORT_PATH = /^\/v1\/(?:workspaces\/[^/]+\/)?brains\/[^/]+\/skills\/import$/;
const FILE_IMPORT_PATH = /^\/v1\/(?:workspaces\/[^/]+\/)?brains\/[^/]+\/files\/import$/;
const UPLOAD_REQUEST_PATH =
  /^\/v1\/(?:workspaces\/[^/]+\/)?brains\/[^/]+\/uploads(?:\/[^/]+\/(?:complete|refresh|end))?$/;

export const PUBLIC_API_LARGEST_BODY_BYTES = Math.max(
  MAX_BODY_BYTES,
  DOCUMENT_IMPORT_MAX_BODY_BYTES,
  SKILL_INLINE_IMPORT_MAX_BODY_BYTES,
);

export function publicApiRouteBodyLimit(method: string, pathname: string): number {
  if (method !== 'POST') return MAX_BODY_BYTES;
  if (SKILL_IMPORT_PATH.test(pathname)) return SKILL_INLINE_IMPORT_MAX_BODY_BYTES;
  if (FILE_IMPORT_PATH.test(pathname)) return DOCUMENT_IMPORT_MAX_BODY_BYTES;
  if (UPLOAD_REQUEST_PATH.test(pathname)) return CLOUD_UPLOAD_REQUEST_MAX_BODY_BYTES;
  return MAX_BODY_BYTES;
}

function bodyCeiling(maxBodyBytes: number | undefined): number {
  if (maxBodyBytes === undefined) return MAX_BODY_BYTES;
  if (Number.isSafeInteger(maxBodyBytes) && maxBodyBytes > 0) return maxBodyBytes;
  throw new RangeError(`maxBodyBytes must be a positive integer, received ${maxBodyBytes}`);
}

const PREVIEW_CHUNK_BYTES = 64 * KIB;
const MAX_JSON_ESCAPE_BYTES = 6;
const PREVIEW_STRING_UNITS = Math.floor((PREVIEW_CHUNK_BYTES - 2) / MAX_JSON_ESCAPE_BYTES);

function* previewJson(value: unknown): Generator<string> {
  if (typeof value === 'string' && value.length > PREVIEW_STRING_UNITS) {
    yield '"';
    for (let start = 0; start < value.length; ) {
      let end = Math.min(start + PREVIEW_STRING_UNITS, value.length);
      const last = value.charCodeAt(end - 1);
      if (end < value.length && last >= 0xd800 && last <= 0xdbff) end--;
      yield JSON.stringify(value.slice(start, end)).slice(1, -1);
      start = end;
    }
    yield '"';
  } else if (Array.isArray(value)) {
    yield '[';
    for (const [i, item] of value.entries()) {
      if (i > 0) yield ',';
      yield* previewJson(item === undefined ? null : item);
    }
    yield ']';
  } else if (isPublicApiAnswerObject(value)) {
    yield '{';
    let first = true;
    for (const [key, item] of Object.entries(value)) {
      if (item === undefined) continue;
      if (!first) yield ',';
      first = false;
      yield* previewJson(key);
      yield ':';
      yield* previewJson(item);
    }
    yield '}';
  } else {
    yield JSON.stringify(value);
  }
}

const previewEncoder = new TextEncoder();

function joinedBytes(parts: readonly Uint8Array[], size: number): Uint8Array {
  const joined = new Uint8Array(size);
  let offset = 0;
  for (const part of parts) {
    joined.set(part, offset);
    offset += part.byteLength;
  }
  return joined;
}

function* previewChunks(body: Record<string, unknown>) {
  let parts: Uint8Array[] = [];
  let bytes = 0;
  for (const text of previewJson(body)) {
    const part = previewEncoder.encode(text);
    if (bytes + part.byteLength > PREVIEW_CHUNK_BYTES) {
      yield joinedBytes(parts, bytes);
      parts = [];
      bytes = 0;
    }
    parts.push(part);
    bytes += part.byteLength;
  }
  yield joinedBytes(parts, bytes);
}

function streamPreview(body: Record<string, unknown>, signal: AbortSignal) {
  const chunks = previewChunks(body);
  return new ReadableStream<Uint8Array>(
    {
      pull(controller) {
        signal.throwIfAborted();
        const chunk = chunks.next();
        if (chunk.done) controller.close();
        else controller.enqueue(chunk.value);
      },
      cancel() {
        chunks.return();
      },
    },
    { highWaterMark: 0 },
  );
}

function settleUnlessAborted<V>(
  work: Promise<V>,
  signal: AbortSignal,
): Promise<V | typeof ABANDONED> {
  return new Promise((resolve, reject) => {
    const abandon = () => resolve(ABANDONED);
    signal.addEventListener('abort', abandon, { once: true });
    if (signal.aborted) abandon();
    work.then(resolve, reject).finally(() => signal.removeEventListener('abort', abandon));
  });
}

export function* publicApiRouterProcedures(
  node: unknown,
  path: readonly string[] = [],
): Generator<{ readonly path: readonly string[]; readonly procedure: AnyProcedure }> {
  if (node instanceof Procedure) {
    yield { path, procedure: node };
    return;
  }
  if (node instanceof Lazy) {
    throw new TypeError(
      `Public API router entry "${path.join('.')}" is lazy, so its procedures cannot be checked`,
    );
  }
  if (typeof node !== 'object' || node === null) return;
  for (const [key, child] of Object.entries(node)) {
    yield* publicApiRouterProcedures(child, [...path, key]);
  }
}

function runsMiddlewareTwice(procedure: AnyProcedure): boolean {
  const middlewares = procedure['~orpc'].orderedMiddlewares.map(({ middleware }) => middleware);
  return new Set(middlewares).size !== middlewares.length;
}

function publicApiRouteLabel(router: AnyRouter): PublicApiHandler<Context>['routeLabel'] {
  const matcher = new OpenAPIMatcher(router);
  return async (method, pathname) => {
    if (!pathname.startsWith('/')) return undefined;
    const matched = await matcher.match(method, pathname as `/${string}`, undefined);
    return matched === undefined ? undefined : getOpenAPIMeta(matched.procedure)?.path;
  };
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function openApiContractSummary(contract: AnyProcedureContract | AnyProcedure | undefined): string {
  if (contract === undefined) return 'unavailable';
  try {
    const meta = getOpenAPIMeta(contract);
    return `method=${String(meta?.method)} path=${String(meta?.path)} prefix=${String(meta?.prefix)}`;
  } catch (error) {
    return `unreadable=${errorMessage(error)}`;
  }
}

function openApiHandlerBuildDiagnostics(router: AnyRouter): string {
  let path: readonly string[] = [];
  let contract: AnyProcedureContract | AnyProcedure | undefined;
  try {
    new OpenAPIMatcher(router, {
      filter: (candidate, candidatePath) => {
        path = candidatePath;
        contract = candidate;
        return true;
      },
    });
    return 'diagnostic matcher build passed without identifying a route';
  } catch (error) {
    const route = path.length === 0 ? '<unknown>' : path.join('.');
    return `route=${route} contract=${openApiContractSummary(contract)} matcher=${errorMessage(error)}`;
  }
}

export function assertNoDuplicateMiddleware(router: AnyRouter): void {
  for (const { path, procedure } of publicApiRouterProcedures(router)) {
    if (runsMiddlewareTwice(procedure)) {
      throw new Error(
        `Public API procedure "${path.join('.')}" runs the same middleware more than once; build the router from the implementer that does not carry the middleware`,
      );
    }
  }
}

export function createPublicApiPolicyHandler<T extends Context>(
  router: Router<T>,
  options: PublicApiHandlerOptions<T> = {},
): PublicApiHandler<T> {
  assertNoDuplicateMiddleware(router);
  const procedures = new Map<string, AnyProcedure>();
  for (const { path, procedure } of publicApiRouterProcedures(router)) {
    const refusal =
      authorizationRefusal(path, procedure, options.authorization) ??
      successStatusRefusal(path, procedure);
    if (refusal !== undefined) throw new Error(refusal);
    procedures.set(path.join('.'), procedure);
  }
  const maxBodySize = bodyCeiling(options.maxBodyBytes);
  const sink = options.onFailure ?? logPublicApiFailure;
  const report = (failure: PublicApiFailure<T>): void => {
    try {
      const pending: unknown = sink(failure);
      if (pending instanceof Promise) {
        pending.catch((sinkError: unknown) => logSinkFailure(failure, sinkError));
      }
    } catch (sinkError) {
      logSinkFailure(failure, sinkError);
    }
  };
  const reportCall = (call: CallState | undefined, failure: PublicApiFailure<T>): void => {
    if (call?.reported) return;
    if (call !== undefined) call.reported = true;
    report(call?.requestId === undefined ? failure : { ...failure, requestId: call.requestId });
  };

  const buildHandler = (maxBodySize: number) => {
    const tooLargeMessage = bodyTooLargeMessage(maxBodySize);
    const handlerOptions: OpenAPIHandlerOptions<T> = {
      errorStatuses: ERROR_STATUSES,
      plugins: [new ResponseHeadersPlugin(), new RequestLimitHandlerPlugin({ maxBodySize })],
      interceptors: [
        async ({ next }) => {
          try {
            return await next();
          } catch (error) {
            throw pinnedAsThrown(error);
          }
        },
        async (interceptor) => {
          const info: PublicApiProcedureInfo = {
            path: interceptor.path,
            procedure: interceptor.procedure,
            meta: getPublicApiMeta(interceptor.procedure),
          };
          options.onDispatch?.(info);
          const operationId = getOpenAPIMeta(interceptor.procedure)?.operationId;
          if (interceptor.request.signal !== undefined && operationId !== undefined)
            ANSWERING_OPERATION_IDS.set(interceptor.request.signal, operationId);
          const { resHeaders } = interceptor.context as ResponseHeadersPluginContext;
          for (const [name, value] of publicApiDeprecationHeaders(interceptor.procedure))
            resHeaders?.set(name, value);
          if (refusesBody(interceptor.request.method, interceptor.request.headers)) {
            throw new ORPCError('UNSUPPORTED_MEDIA_TYPE', { message: UNSUPPORTED_MEDIA_MESSAGE });
          }
          const procedure = interceptor.path.join('.');
          const budget = procedureBudget(info, options.timeoutMs);
          const read = info.meta?.effect === 'read';
          const inbound = interceptor.request.signal ?? AbortSignal.any([]);
          const { signal, deadline, timer } = read
            ? startReadDeadline(inbound, budget)
            : {
                signal: inbound,
                deadline: undefined,
                timer: setTimeout(
                  () => warnWriteOverrun(procedure, interceptor.context, budget),
                  budget,
                ),
              };
          const call: CallState = {
            ifMatch: headerValue(interceptor.request.headers, 'if-match')?.trim() ?? null,
            deadline,
            requestId: REQUEST_IDS.get(inbound),
            reported: false,
            fault: undefined,
          };
          CALLS.set(signal, call);
          let decodeFailed = false;
          try {
            const work = answeringOperation(operationId, () =>
              interceptor.next({
                ...interceptor,
                request: { ...interceptor.request, signal },
                decodeInput: async () => {
                  try {
                    return await interceptor.decodeInput();
                  } catch (error) {
                    decodeFailed = true;
                    if (error instanceof ORPCError && error.code === 'PAYLOAD_TOO_LARGE') {
                      throw new ORPCError('PAYLOAD_TOO_LARGE', {
                        message: tooLargeMessage,
                        cause: error,
                      });
                    }
                    throw error;
                  }
                },
              }),
            );
            if (!read) {
              const response = await work;
              return call.createStatus === undefined ||
                (response.status !== 200 && response.status !== 201)
                ? response
                : { ...response, status: call.createStatus };
            }
            const settled = await settleUnlessAborted(work, signal);
            if (settled !== ABANDONED) {
              if (
                ((settled.status >= 200 && settled.status < 300) || settled.status === 304) &&
                !ifMatchSatisfied(call.ifMatch, headerValue(settled.headers, 'etag'), true)
              )
                throw ifMatchFailed();
              if (
                info.meta?.streamPreviewJson === true &&
                settled.status === 200 &&
                isPublicApiAnswerObject(settled.body) &&
                Array.isArray(settled.body.files)
              ) {
                STREAMED_ANSWERS.add(inbound);
                return {
                  ...settled,
                  headers: { ...settled.headers, 'content-type': JSON_MEDIA_TYPE },
                  body: streamPreview(settled.body, signal),
                };
              }
              return settled;
            }
            options.onAbandoned?.(work, interceptor.context);
            work.catch((error: unknown) => {
              const fault = call.fault === undefined ? error : call.fault.error;
              if (fault !== signal.reason) {
                warnAbandonedFailure(procedure, interceptor.context, fault);
              }
            });
            const visible =
              signal.reason instanceof ServerShuttingDownError
                ? shutdownRefusal(interceptor.procedure, signal.reason)
                : maskedError(signal.reason, signal, call);
            reportCall(call, {
              procedure,
              code: visible.code,
              status: statusOf(visible.code),
              cause: signal.reason,
              context: interceptor.context,
            });
            throw visible;
          } catch (error) {
            const retryAfter = retryAfterOf(error);
            if (retryAfter !== undefined) RETRY_GUIDANCE.set(inbound, retryAfter);
            const answeredCause = error instanceof ORPCError ? causeOf(error.code) : undefined;
            if (answeredCause !== undefined) CAUSE_RETRY.set(inbound, answeredCause.retryable);
            const code =
              error instanceof ORPCError
                ? error.code
                : decodeFailed
                  ? undefined
                  : 'INTERNAL_SERVER_ERROR';
            if (code !== undefined && recordsFailure(error, statusOf(code))) {
              reportCall(call, {
                procedure,
                code,
                status: statusOf(code),
                cause: error,
                context: interceptor.context,
              });
            }
            throw error;
          } finally {
            clearTimeout(timer);
          }
        },
      ],
      clientInterceptors: [
        ({ input, next }) => {
          if (carriesPollutingKey(input))
            throw new ORPCError('BAD_REQUEST', { message: POLLUTING_INPUT_MESSAGE });
          return next();
        },
        async (client) => {
          try {
            return await client.next();
          } catch (thrown) {
            const error = asUnsupportedSort(thrown, client.procedure);
            const call = client.signal === undefined ? undefined : CALLS.get(client.signal);
            if (call !== undefined) call.fault = { error };
            const visible =
              error instanceof ORPCError && keepsOwnCode(error)
                ? error
                : maskedError(error, client.signal, call);
            const status = statusOf(visible.code);
            const answered = withStorageFullFigures(
              visible,
              capacityFor(client.context, options.capacity),
            );
            if (visible !== error || recordsFailure(visible, status)) {
              reportCall(call, {
                procedure: client.path.join('.'),
                code: visible.code,
                status,
                cause: error,
                context: client.context,
              });
            }
            throw answered;
          }
        },
        (client) => {
          const procedure = withClosedResponseEnums(client.procedure);
          const brainWrite = isBrainWriteProcedure(procedure);
          const meta = getPublicApiMeta(procedure);
          const checkWrite =
            meta?.effect !== 'read' &&
            meta?.ifMatch !== 'handler' &&
            ifMatchHeader(client.signal) !== null;
          if (!brainWrite && !checkWrite) return client.next({ ...client, procedure });
          const detailed = getOpenAPIMeta(procedure)?.outputStructure === 'detailed';
          const definition = procedure['~orpc'];
          return client.next({
            ...client,
            procedure: new Procedure({
              ...definition,
              handler: async (call, input) => {
                if (checkWrite) enforceIfMatch(client.signal);
                const output = await definition.handler(call, input);
                if (!brainWrite || !isPlainObject(output)) return output;
                const notice = readCapacityNotice(capacityFor(call.context, options.capacity));
                if (notice === undefined) return output;
                const body = detailed ? output.body : output;
                if (!isPlainObject(body)) return output;
                const own = Array.isArray(body.warnings) ? body.warnings : [];
                const answer = { ...body, ...replyWarnings([...own, capacityWarningOf(notice)]) };
                return detailed ? { ...output, body: answer } : answer;
              },
            }),
          });
        },
      ],
      errorResponseBodyEncoder: (answered) => {
        const error = asThrown(answered);
        return isPublicApiFailureStatus(statusOf(error.code)) &&
          !error.defined &&
          !LOST_WRITE_ANSWERS.has(error)
          ? maskedBody(error.code)
          : answeredBody(error);
      },
    };
    try {
      return new OpenAPIHandler<T>(router, handlerOptions);
    } catch (error) {
      throw new Error(
        `Failed to build public API OpenAPI handler: ${errorMessage(error)}; ${openApiHandlerBuildDiagnostics(router)}`,
        { cause: error },
      );
    }
  };
  const handler = buildHandler(maxBodySize);
  const routeHandlers = new Map([[maxBodySize, handler]]);
  const handlerFor = (method: string, pathname: string) => {
    if (options.maxBodyBytes !== undefined) return handler;
    const limit = publicApiRouteBodyLimit(method, pathname);
    const built = routeHandlers.get(limit);
    if (built !== undefined) return built;
    const fresh = buildHandler(limit);
    routeHandlers.set(limit, fresh);
    return fresh;
  };
  return {
    procedures,
    routeLabel: publicApiRouteLabel(router),
    async handle(inbound, context, init) {
      const answeredId = new Headers(init?.headers).get(REQUEST_ID_HEADER);
      const requestId =
        (answeredId !== null && isValidRequestId(answeredId) ? answeredId : undefined) ??
        failureRequestId(context) ??
        inboundRequestId(inbound) ??
        crypto.randomUUID();
      try {
        const request = decodedAsJson(inbound);
        REQUEST_IDS.set(request.signal, requestId);
        const selected = handlerFor(request.method, new URL(request.url).pathname);
        const result = await selected.handle(request, { context });
        if (!result.matched) return undefined;
        const { headers, status } = result.response;
        const operationId = ANSWERING_OPERATION_IDS.get(request.signal);
        if (STREAMED_ANSWERS.has(request.signal)) headers.delete(BODY_HINT_HEADER);
        applyPolicyHeaders(
          headers,
          { status, causeRetry: CAUSE_RETRY.get(request.signal) },
          init,
          RETRY_GUIDANCE.get(request.signal),
        );
        if (isPublicApiFailureStatus(status) && !headers.has(REQUEST_ID_HEADER))
          headers.set(REQUEST_ID_HEADER, requestId);
        return await withEarlierCloudAppAnswer(result.response, operationId, request.headers);
      } catch (cause) {
        report({
          procedure: undefined,
          code: 'INTERNAL_SERVER_ERROR',
          status: statusOf('INTERNAL_SERVER_ERROR'),
          cause,
          context,
          requestId,
        });
        const answered = publicApiRefusalResponse('INTERNAL_SERVER_ERROR', init);
        if (!answered.headers.has(REQUEST_ID_HEADER))
          answered.headers.set(REQUEST_ID_HEADER, requestId);
        return answered;
      }
    },
  };
}
