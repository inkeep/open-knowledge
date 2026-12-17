import {
  PUBLIC_API_ERROR_CODES,
  PUBLIC_API_ERROR_STATUS_MAP,
  type PUBLIC_API_TRANSPORT_ERROR_CODES,
} from './error-codes.ts';
import {
  CAUSES,
  type CauseCode,
  type CauseData,
  causeOf,
  ERROR_STATUSES,
  isCauseCode,
  type Retryability,
} from './errors/causes/index.ts';
import { ERROR_NAMES, type ErrorName, PROBLEM_TYPE_PREFIX } from './errors/names.ts';

export type HttpKindErrorCode = (typeof PUBLIC_API_ERROR_CODES)[number];

export type TransportErrorCode = (typeof PUBLIC_API_TRANSPORT_ERROR_CODES)[number];

export type ErrorAnswerCode = CauseCode | HttpKindErrorCode;

export type EncodedPublicApiErrorCode = ErrorAnswerCode | TransportErrorCode;

export const PUBLIC_API_DEFAULT_RETRY_AFTER_SECONDS = '2';

export function isPublicApiRetryGuidedStatus(status: number): boolean {
  return status === 429 || status === 503;
}

export interface AnsweredRetry {
  readonly status: number;
  readonly causeRetry: Retryability | undefined;
}

export function retryAfterOfAnswer(
  answered: AnsweredRetry,
  guidance: string | number | null | undefined,
): string | undefined {
  if (guidance === null) return undefined;
  const explicit = guidance === undefined ? undefined : String(guidance);
  if (answered.causeRetry === 'varies') return explicit;
  const guided = answered.causeRetry ?? isPublicApiRetryGuidedStatus(answered.status);
  return guided ? (explicit ?? PUBLIC_API_DEFAULT_RETRY_AFTER_SECONDS) : undefined;
}

export function applyErrorPolicyHeaders(
  headers: Headers,
  answered: AnsweredRetry,
  extra?: HeadersInit,
  guidance?: string | number | null,
): Headers {
  if (extra !== undefined) {
    for (const [name, value] of new Headers(extra)) headers.set(name, value);
  }
  if (!headers.has('cache-control')) headers.set('cache-control', 'no-store');
  headers.set('x-content-type-options', 'nosniff');
  const retryAfter = retryAfterOfAnswer(answered, guidance);
  if (retryAfter !== undefined && !headers.has('retry-after'))
    headers.set('retry-after', retryAfter);
  return headers;
}

export interface HttpKindErrorData {
  readonly type: ErrorName;
  readonly [field: string]: unknown;
}

type Causes = typeof CAUSES;

type DataInput<Code extends ErrorAnswerCode> = Code extends CauseCode
  ? undefined extends CauseData<Code>
    ? { readonly data?: CauseData<Code> }
    : { readonly data: CauseData<Code> }
  : { readonly data: HttpKindErrorData };

type RetryInput<Code extends ErrorAnswerCode> = Code extends CauseCode
  ? Causes[Code]['retryable'] extends true
    ? { readonly retryAfterSeconds: number }
    : Causes[Code]['retryable'] extends false
      ? { readonly retryAfterSeconds?: never }
      : { readonly retryAfterSeconds?: number }
  : { readonly retryAfterSeconds?: number | null };

export type ErrorAnswerInput<Code extends ErrorAnswerCode> = DataInput<Code> &
  RetryInput<Code> & {
    readonly message?: string;
    readonly headers?: Readonly<Record<string, string>>;
  };

type ErrorAnswerArgs<Code extends ErrorAnswerCode> =
  Record<never, never> extends ErrorAnswerInput<Code>
    ? [input?: ErrorAnswerInput<Code>]
    : [input: ErrorAnswerInput<Code>];

export interface ErrorAnswer {
  readonly status: number;
  readonly headers: Readonly<Record<string, string>>;
  readonly body: string;
}

export interface EncodePublicApiErrorInput {
  readonly message: string;
  readonly data?: unknown;
  readonly headers?: HeadersInit;
  readonly retryAfter?: string | number | null;
}

const ENCODED_ERROR_STATUSES: Readonly<Record<EncodedPublicApiErrorCode, number>> = {
  ...PUBLIC_API_ERROR_STATUS_MAP,
  ...ERROR_STATUSES,
};

function isRecord(value: unknown): value is Readonly<Record<string, unknown>> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function answeredData(code: EncodedPublicApiErrorCode, data: unknown): unknown {
  if (isCauseCode(code) || !isRecord(data) || typeof data.type !== 'string') return data;
  const type = data.type.startsWith(PROBLEM_TYPE_PREFIX)
    ? data.type
    : `${PROBLEM_TYPE_PREFIX}${data.type}`;
  return { ...data, type };
}

function defaultMessage(code: ErrorAnswerCode, data: unknown): string {
  if (isCauseCode(code)) return CAUSES[code].summary;
  const type = isRecord(data) ? data.type : undefined;
  return typeof type === 'string' && Object.hasOwn(ERROR_NAMES, type)
    ? ERROR_NAMES[type as ErrorName]
    : code;
}

function retryAfterOf(
  retryAfterSeconds: number | null | undefined,
  data: unknown,
): number | null | undefined {
  if (retryAfterSeconds === null || typeof retryAfterSeconds === 'number') return retryAfterSeconds;
  const carried = isRecord(data) ? data.retryAfterSeconds : undefined;
  return typeof carried === 'number' ? carried : undefined;
}

export interface RuntimeErrorAnswerInput {
  readonly data?: unknown;
  readonly message?: string;
  readonly retryAfterSeconds?: number | null;
  readonly headers?: Readonly<Record<string, string>>;
}

export function encodePublicApiError(
  code: EncodedPublicApiErrorCode,
  input: EncodePublicApiErrorInput,
): ErrorAnswer {
  const status = ENCODED_ERROR_STATUSES[code];
  const data = answeredData(code, input.data);
  const headers = applyErrorPolicyHeaders(
    new Headers(),
    { status, causeRetry: causeOf(code)?.retryable },
    input.headers,
    input.retryAfter,
  );
  headers.set('content-type', 'application/json');
  return {
    status,
    headers: Object.fromEntries(headers),
    body: JSON.stringify({
      code,
      message: input.message,
      ...(data === undefined ? {} : { data }),
    }),
  };
}

function buildAnswer(code: ErrorAnswerCode, given: RuntimeErrorAnswerInput): ErrorAnswer {
  return encodePublicApiError(code, {
    message: given.message ?? defaultMessage(code, given.data),
    data: given.data,
    headers: given.headers,
    retryAfter: retryAfterOf(given.retryAfterSeconds, given.data),
  });
}

export function errorAnswer<const Code extends ErrorAnswerCode>(
  code: Code,
  ...[input]: ErrorAnswerArgs<Code>
): ErrorAnswer {
  return buildAnswer(code, input ?? {});
}

export function errorAnswerResponse<const Code extends ErrorAnswerCode>(
  code: Code,
  ...input: ErrorAnswerArgs<Code>
): Response {
  const { status, headers, body } = errorAnswer(code, ...input);
  return new Response(body, { status, headers });
}

function isHttpKindCode(code: string): code is HttpKindErrorCode {
  return PUBLIC_API_ERROR_CODES.some((known) => known === code);
}

function refusedInput(code: string, problem: string): TypeError {
  return new TypeError(`Cannot answer ${code}: ${problem}`);
}

function checkedCauseData(code: CauseCode, data: unknown): void {
  const schema = CAUSES[code].data;
  if (schema === undefined) {
    if (data !== undefined) throw refusedInput(code, 'this cause sends no data');
    return;
  }
  const parsed = schema.safeParse(data);
  if (!parsed.success) throw refusedInput(code, parsed.error.message);
  const declared: unknown = parsed.data;
  if (!isRecord(data) || !isRecord(declared)) return;
  const undeclared = Object.keys(data).filter((field) => !Object.hasOwn(declared, field));
  if (undeclared.length > 0)
    throw refusedInput(code, `this cause does not declare ${undeclared.join(', ')}`);
}

function checkedRetry(code: CauseCode, input: RuntimeErrorAnswerInput): void {
  const { retryable } = CAUSES[code];
  const retryAfter = retryAfterOf(input.retryAfterSeconds, input.data);
  if (retryable === true && typeof retryAfter !== 'number')
    throw refusedInput(code, 'a cause that is always retried sends Retry-After');
  if (retryable === false && typeof retryAfter === 'number')
    throw refusedInput(code, 'a cause that is never retried sends no Retry-After');
}

function checkedCode(code: string, input: RuntimeErrorAnswerInput): ErrorAnswerCode {
  if (isCauseCode(code)) {
    checkedCauseData(code, input.data);
    checkedRetry(code, input);
    return code;
  }
  if (!isHttpKindCode(code)) throw refusedInput(code, 'the code is not registered');
  const type = isRecord(input.data) ? input.data.type : undefined;
  if (typeof type !== 'string' || !Object.hasOwn(ERROR_NAMES, type))
    throw refusedInput(code, `data.type ${String(type)} is not a registered error name`);
  return code;
}

export function runtimeErrorAnswer(code: string, input: RuntimeErrorAnswerInput = {}): ErrorAnswer {
  return buildAnswer(checkedCode(code, input), input);
}

export function runtimeErrorAnswerResponse(
  code: string,
  input: RuntimeErrorAnswerInput = {},
): Response {
  const { status, headers, body } = runtimeErrorAnswer(code, input);
  return new Response(body, { status, headers });
}
