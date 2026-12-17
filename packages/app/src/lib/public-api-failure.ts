import { RENDERER_LOG_MAX_MESSAGE_BYTES } from '@inkeep/openknowledge-core/logging/renderer-log';
import { scrubSecrets } from '@inkeep/openknowledge-core/logging/secret-scrub';
import {
  classifyPublicApiError,
  isPublicApiAnswerObject,
  listPublicApiProcedures,
  PUBLIC_API_ERROR_STATUS_MAP,
  PUBLIC_API_UNREADABLE_ANSWER,
  type PublicApiClient,
  type PublicApiErrorClassification,
  type PublicApiErrorKind,
  type PublicApiErrorSource,
  publicApiCallMayHaveApplied,
  publicApiChangeMayHaveApplied,
  publicApiContract,
  publicApiRefusalSavedChanges,
} from '@inkeep/openknowledge-core/public-api';
import type { ProblemType } from '@inkeep/openknowledge-core/schemas/api';
import { t } from '@lingui/core/macro';
import { getBrainOpenState } from './brain-open-store';
import { isFailedOpenRefusal } from './parse-api-error';

export type SharedPublicApiFailureReason =
  | 'unauthenticated'
  | 'forbidden'
  | 'client-outdated'
  | 'unavailable'
  | 'unreachable'
  | 'unreadable'
  | 'gateway'
  | 'unconfirmed';

export type PublicApiCallEffect = 'read' | 'write';

declare const fromContract: unique symbol;

export interface PublicApiCall<Procedure = unknown> {
  readonly procedure: string;
  readonly effect: PublicApiCallEffect;
  readonly method: string;
  readonly brainScoped: boolean;
  readonly select: (api: PublicApiClient) => Procedure;
  readonly [fromContract]: true;
}

const contractProcedures = listPublicApiProcedures(publicApiContract);

export function publicApiCall<Procedure>(
  select: (api: PublicApiClient) => Procedure,
): PublicApiCall<Procedure> {
  const node: unknown = select(publicApiContract as unknown as PublicApiClient);
  const entry = contractProcedures.find((candidate) => candidate.procedure === node);
  if (entry === undefined) throw new Error('A public API call must name one contract procedure.');
  return {
    procedure: entry.path.join('.'),
    effect: entry.meta.effect === 'read' ? 'read' : 'write',
    method: entry.route.method,
    brainScoped: entry.route.path.startsWith('/v1/brains/{brainId}/'),
    select,
  } as PublicApiCall<Procedure>;
}

type FailurePair<Classification> = Classification extends PublicApiErrorClassification
  ? Pick<Classification, 'kind' | 'source'>
  : never;

export type PublicApiFailurePair = FailurePair<PublicApiErrorClassification>;

const SHARED_REASONS: ReadonlyMap<PublicApiErrorKind, SharedPublicApiFailureReason> = new Map([
  ['unauthorized', 'unauthenticated'],
  ['forbidden', 'forbidden'],
  ['client-outdated', 'client-outdated'],
  ['unavailable', 'unavailable'],
  ['rate-limited', 'unavailable'],
  ['timeout', 'unreachable'],
  ['network', 'unreachable'],
  ['aborted', 'unreachable'],
  ['malformed-response', 'unreadable'],
]);

export function publicApiFailureReason<Verdict extends string>(
  failure: PublicApiFailurePair,
  verdicts: ReadonlyMap<PublicApiErrorKind, Verdict>,
  call: PublicApiCall,
): SharedPublicApiFailureReason | Verdict | 'request-failed' {
  if (call.effect === 'write' && publicApiChangeMayHaveApplied(failure)) return 'unconfirmed';
  if (failure.source === 'gateway') return 'gateway';
  return SHARED_REASONS.get(failure.kind) ?? verdicts.get(failure.kind) ?? 'request-failed';
}

export function failureMayHaveApplied(
  failure: Parameters<typeof publicApiChangeMayHaveApplied>[0],
  effect: PublicApiCallEffect,
): boolean {
  return effect === 'write'
    ? publicApiChangeMayHaveApplied(failure)
    : publicApiCallMayHaveApplied(failure);
}

export function answeredUnknownServerFault(
  failure: Parameters<typeof publicApiChangeMayHaveApplied>[0],
): boolean {
  return publicApiChangeMayHaveApplied(failure) && !publicApiCallMayHaveApplied(failure);
}

export function writeOutcomeUnknown(answer: { readonly status: number }): boolean {
  return (
    answer.status === PUBLIC_API_ERROR_STATUS_MAP.TIMEOUT ||
    answer.status === PUBLIC_API_ERROR_STATUS_MAP.BAD_GATEWAY ||
    answer.status === PUBLIC_API_ERROR_STATUS_MAP.GATEWAY_TIMEOUT
  );
}

export function thrownAsLostConnection(error: unknown): boolean {
  const failure = classifyPublicApiError(error);
  if (failure.kind === 'internal')
    return failure.source === 'unknown' && error instanceof TypeError;
  return failure.source === 'transport' && failure.kind === 'network';
}

export function publicApiWriteDidNotApply(failure: PublicApiErrorClassification): boolean {
  if (failure.source === 'client') return true;
  if (!failure.defined) return failure.source === 'api' && failure.kind === 'payload-too-large';
  return (
    !writeOutcomeUnknown(failure) &&
    !publicApiChangeMayHaveApplied(failure) &&
    !publicApiRefusalSavedChanges(failure.data)
  );
}

export function thrownWriteMayHaveApplied(error: unknown): boolean {
  const failure = classifyPublicApiError(error);
  if (failure.kind === 'internal')
    return failure.source === 'unknown' && error instanceof TypeError;
  return publicApiChangeMayHaveApplied(failure);
}

export function unreadableAnswerFacts(answer: unknown): PublicApiFailurePair {
  return answer === undefined
    ? { source: 'gateway', kind: 'malformed-response' }
    : PUBLIC_API_UNREADABLE_ANSWER;
}

export function answerIssueFields(
  issues: readonly { readonly path: readonly PropertyKey[] }[],
): readonly string[] {
  return issues.map((issue) => issue.path.map(String).join('.'));
}

export function warnUnlabelledPublicApiFailure(
  area: string,
  procedure: string,
  failure: PublicApiFailurePair,
  error: unknown,
): void {
  if (failure.source !== 'unknown' && !(failure.source === 'client' && failure.kind === 'internal'))
    return;
  warnPublicApiCallWithoutAnswer(area, procedure, failure.source, error);
}

function warnPublicApiCallWithoutAnswer(
  area: string,
  procedure: string,
  source: PublicApiFailurePair['source'],
  error: unknown,
): void {
  console.warn(`[${area}] public API call failed without an answer from the API`, {
    procedure,
    source,
    name: error instanceof Error ? error.name : typeof error,
  });
}

interface LoggedError {
  readonly name?: string;
  readonly message?: string;
  readonly stack?: string;
  readonly nameChars?: number;
  readonly messageChars?: number;
  readonly stackChars?: number;
}

interface PublicApiFailureDescription {
  readonly kind: PublicApiErrorKind;
  readonly source: PublicApiErrorSource;
  readonly status: number | null;
  readonly code: string | null;
  readonly problemType: string | null;
  readonly reason: string | null;
  readonly error: LoggedError;
}

const ANSWER_TOKEN = /^[\w.:-]{1,64}$/;

function answerToken(data: Readonly<Record<string, unknown>> | undefined, key: string) {
  const value = data?.[key];
  return typeof value === 'string' && ANSWER_TOKEN.test(value) ? value : null;
}

function answeredData(
  error: unknown,
  failure: PublicApiErrorClassification,
): Readonly<Record<string, unknown>> | undefined {
  if (failure.source !== 'api' && failure.source !== 'client') return undefined;
  const data: unknown =
    typeof error === 'object' && error !== null ? Reflect.get(error, 'data') : undefined;
  return isPublicApiAnswerObject(data) ? data : undefined;
}

function loggedError(error: unknown): LoggedError {
  if (!(error instanceof Error)) return { name: typeof error };
  return {
    name: error.name,
    message: error.message,
    ...(typeof error.stack === 'string' ? { stack: error.stack } : {}),
  };
}

function shorterErrors({ name, message, stack }: LoggedError): LoggedError[] {
  const stackChars = stack === undefined ? {} : { stackChars: stack.length };
  const messageChars = message === undefined ? {} : { messageChars: message.length };
  return [
    { name, ...(message === undefined ? {} : { message }), ...stackChars },
    { name, ...messageChars, ...stackChars },
    { ...(name === undefined ? {} : { nameChars: name.length }), ...messageChars, ...stackChars },
  ];
}

function fitsConsoleCapture(line: string): boolean {
  return scrubSecrets(line).length <= RENDERER_LOG_MAX_MESSAGE_BYTES;
}

export function describePublicApiFailure(error: unknown): PublicApiFailureDescription {
  const failure = classifyPublicApiError(error);
  const data = answeredData(error, failure);
  return {
    kind: failure.kind,
    source: failure.source,
    status: failure.status ?? null,
    code: failure.code ?? null,
    problemType: answerToken(data, 'type'),
    reason: answerToken(data, 'reason'),
    error: loggedError(error),
  };
}

export function warnPublicApiFailure(
  event: string,
  error: unknown,
  context: { readonly read: string },
): void {
  const { error: logged, ...failure } = describePublicApiFailure(error);
  const lines = [logged, ...shorterErrors(logged)].map((loggedError) =>
    JSON.stringify({ event, read: context.read, ...failure, error: loggedError }),
  );
  console.warn(lines.find(fitsConsoleCapture) ?? lines[lines.length - 1]);
}

const unreadableAnswerListeners = new Set<() => void>();

export function subscribeUnreadablePublicApiAnswers(listener: () => void): () => void {
  unreadableAnswerListeners.add(listener);
  return () => {
    unreadableAnswerListeners.delete(listener);
  };
}

export function warnUnreadablePublicApiResponse(
  area: string,
  procedure: string,
  status: number | null,
  fields: readonly string[],
): void {
  console.warn(`[${area}] public API response this build cannot read`, {
    procedure,
    status,
    fields,
  });
  for (const listener of unreadableAnswerListeners) listener();
}

const BRAIN_BUSY = 'urn:openknowledge:error:brain-busy' satisfies ProblemType;

function busyWhileOpening(type: unknown): boolean {
  return type === BRAIN_BUSY && getBrainOpenState().phase === 'checking';
}

export function refusedWhileOpening(error: unknown): boolean {
  const failure = classifyPublicApiError(error);
  return (
    failure.defined && isPublicApiAnswerObject(failure.data) && busyWhileOpening(failure.data.type)
  );
}

export function openingWriteGuidance(): string {
  return t`Finishing opening. You can edit in a few seconds.`;
}

export function refusedAfterFailedOpen(error: unknown): boolean {
  const failure = classifyPublicApiError(error);
  return failure.defined && isFailedOpenRefusal(failure.data);
}

export function failedOpenWriteGuidance(): string {
  return t`This brain couldn't finish opening, so editing is off.`;
}

export function brainOpenRefusalTitle(body: unknown): string | undefined {
  if (isFailedOpenRefusal(body)) return failedOpenWriteGuidance();
  if (
    body !== null &&
    typeof body === 'object' &&
    busyWhileOpening((body as { type?: unknown }).type)
  )
    return openingWriteGuidance();
  return undefined;
}
