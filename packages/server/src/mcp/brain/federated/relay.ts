import { CLOUD_DESKTOP } from '@inkeep/openknowledge-core/constants/product';
import {
  agentErrorCode,
  causeOf,
  classifyPublicApiError,
  decodeRefusal,
  ERROR_STATUSES,
  type ErrorName,
  isAcceptedUndeclaredRefusal,
  listedErrorName,
  PUBLIC_API_UNREADABLE_ANSWER,
  type PublicApiErrorClassification,
  publicApiCallMayHaveApplied,
  publicApiChangeMayHaveApplied,
  publicApiErrorReference,
  publicApiRefusalApplied,
  publicApiRefusalSentRetryAfter,
  readPublicApiRefusal,
} from '@inkeep/openknowledge-core/public-api';
import { getLogger } from '../../../runtime-logger.ts';
import type { ToolError } from '../shared/schemas.ts';
import {
  asSentence,
  failureMessage,
  forwardedToolFailure,
  mayHaveRunFailure,
  mayHaveRunReadFirst,
  mayHaveRunUnreadable,
  toolResult,
} from '../shared/tool-result.ts';
import {
  type FederatedApiFailureFacts,
  type FederatedFailure,
  type FederatedHostFailure,
  federatedFailureOf,
  type RetryAdvice,
  retryAdviceOf,
  retryAfterAdvice,
} from './failure.ts';
import { wasNotSent } from './forward.ts';

type Outcome =
  | FederatedHostFailure
  | 'unreachable'
  | 'timeout'
  | 'cancelled'
  | 'blocked'
  | 'unsent';

type Step = 'call' | 'unsent' | 'listing' | 'project';

interface Relayed {
  readonly code: ErrorName;
  readonly retryable: boolean;
  readonly what: (voice: RelayVoice) => string;
  readonly next: string;
  readonly beforeCall?: (voice: RelayVoice) => string;
  readonly nextAfter?: (seconds: number) => string;
  readonly readFirstWait?: (seconds: number | undefined) => string;
}

export interface RelayVoice {
  readonly api: string;
  readonly service: string;
  readonly routeMessages?: true;
  readonly unknownOutcome?: string;
}

export interface GeneratedCall {
  readonly tool: string;
  readonly route: string;
  readonly project: string;
}

const CLOUD = CLOUD_DESKTOP.productName;

const CLOUD_VOICE: RelayVoice = { api: `the ${CLOUD} API`, service: CLOUD };

export function cloudApiVoice(unknownOutcome: string | undefined): RelayVoice {
  return unknownOutcome === undefined ? CLOUD_VOICE : { ...CLOUD_VOICE, unknownOutcome };
}

const log = getLogger('mcp:federated-relay');

function capitalized(text: string): string {
  return `${text.charAt(0).toUpperCase()}${text.slice(1)}`;
}

const NOTHING_RAN: Readonly<Record<Exclude<Step, 'call'>, string>> = {
  unsent: 'The API call was not sent, so nothing was applied.',
  listing: 'The brain list could not be read, so nothing ran.',
  project: 'The brain could not be reached, so nothing ran.',
};

const LASTING_NEXT = 'Tell the user rather than retrying.';

function seconds(count: number): string {
  return `${count} second${count === 1 ? '' : 's'}`;
}

function waitThenRetry(count: number): string {
  return `Wait ${seconds(count)}, then try again.`;
}

const BACK_OFF =
  'If it is still overloaded, wait twice as long before each further try, and tell the user if it lasts more than a minute.';

const OVERLOAD_WINDOW = 'at least 10 seconds';

function overloadReadFirstWait(count: number | undefined): string {
  return `Wait ${count === undefined ? OVERLOAD_WINDOW : seconds(count)} before that read. ${BACK_OFF}`;
}

const OUTCOMES: Readonly<Record<Outcome, Relayed>> = {
  refused: {
    code: 'connection-unauthorized',
    retryable: false,
    what: () => 'This connection is no longer authorized.',
    next: 'Reconnect to continue.',
  },
  unavailable: {
    code: 'api-unavailable',
    retryable: true,
    what: ({ api }) => `${capitalized(api)} is unavailable.`,
    next: 'Try again shortly.',
    nextAfter: waitThenRetry,
  },
  unreachable: {
    code: 'api-unreachable',
    retryable: true,
    what: ({ api }) => `The connection to ${api} failed.`,
    next: 'Try again shortly.',
    nextAfter: waitThenRetry,
  },
  'rate-limited': {
    code: 'rate-limited',
    retryable: true,
    what: ({ api }) => `${capitalized(api)} is receiving too many requests.`,
    next: 'Wait a moment, then try again.',
    nextAfter: waitThenRetry,
  },
  timeout: {
    code: 'api-timeout',
    retryable: true,
    what: ({ api }) => `${capitalized(api)} did not answer in time.`,
    next: 'Try again.',
  },
  cancelled: {
    code: 'api-cancelled',
    retryable: true,
    what: () => 'The API call was cancelled before it finished.',
    next: 'Try again.',
    beforeCall: () => 'The request was cancelled before it finished. Try again.',
  },
  unreadable: {
    code: 'api-unreadable',
    retryable: false,
    what: () => 'The API answered, but its response could not be read.',
    next: LASTING_NEXT,
    beforeCall: ({ api }) =>
      `${capitalized(api)} answered with a list this server cannot read. Tell the user rather than retrying.`,
  },
  blocked: {
    code: 'api-blocked',
    retryable: false,
    what: ({ api }) =>
      `Something between this server and ${api} answered in its place, such as a proxy, firewall or sign-in page.`,
    next: LASTING_NEXT,
  },
  overloaded: {
    code: 'api-overloaded',
    retryable: true,
    what: ({ service }) => `${capitalized(service)} is overloaded.`,
    next: `Wait ${OVERLOAD_WINDOW}, then try again. ${BACK_OFF}`,
    nextAfter: (count) => `${waitThenRetry(count)} ${BACK_OFF}`,
    readFirstWait: overloadReadFirstWait,
  },
  failed: {
    code: 'internal',
    retryable: false,
    what: ({ service }) => `The call failed inside ${service}.`,
    next: LASTING_NEXT,
    beforeCall: ({ service }) =>
      `The request failed inside ${service}. Tell the user rather than retrying.`,
  },
  unsent: {
    code: 'api-not-sent',
    retryable: false,
    what: () => 'The API call failed before it was sent, so nothing was applied.',
    next: LASTING_NEXT,
    beforeCall: () => 'The request failed before it was sent. Tell the user rather than retrying.',
  },
};

export const RELAYED_ERROR_CODES: readonly ErrorName[] = Object.values(OUTCOMES).map(
  (relayed) => relayed.code,
);

const HOST_MAY_HAVE_APPLIED: ReadonlySet<FederatedHostFailure> = new Set([
  'overloaded',
  'failed',
  'unreadable',
]);

type ApiFacts = Extract<FederatedApiFailureFacts, { readonly source: 'api' }>;

type AnswerFacts = Extract<
  FederatedApiFailureFacts,
  { readonly source: 'gateway' | 'response' | 'transport' }
>;

const API_OUTCOMES: Readonly<Partial<Record<ApiFacts['kind'], Outcome>>> = {
  unauthorized: 'refused',
  unavailable: 'unavailable',
  'rate-limited': 'rate-limited',
  timeout: 'timeout',
  aborted: 'cancelled',
};

interface Guidance {
  readonly voice: RelayVoice;
  readonly retry?: RetryAdvice | undefined;
  readonly said?: string | undefined;
  readonly named?: ErrorName | undefined;
}

function sentence(what: string, next: string | undefined): string {
  return next === undefined ? what : `${what} ${next}`;
}

function changeMayHaveApplied(voice: RelayVoice, what: string, advice?: string) {
  return voice.unknownOutcome === undefined
    ? mayHaveRunFailure('change', what, advice)
    : mayHaveRunUnreadable('change', what, voice.unknownOutcome);
}

function relayedOutcome(
  outcome: Outcome,
  step: Step,
  read: boolean,
  mayHaveApplied: boolean,
  { voice, retry, said, named }: Guidance,
): ToolError {
  const relayed = OUTCOMES[outcome];
  const code = named ?? relayed.code;
  const lasting = retry?.kind === 'lasting';
  const retryable = relayed.retryable && !lasting;
  const what = said ?? relayed.what(voice);
  const next = lasting
    ? LASTING_NEXT
    : retry?.kind === 'after' && relayed.nextAfter
      ? relayed.nextAfter(retry.seconds)
      : said === undefined
        ? relayed.next
        : undefined;
  if (step !== 'call')
    return {
      code,
      message: `${NOTHING_RAN[step]} ${(said === undefined ? relayed.beforeCall?.(voice) : undefined) ?? sentence(what, next)}`,
      retryable,
    };
  if (!read && mayHaveApplied) {
    const readFirstWait =
      lasting || voice.unknownOutcome !== undefined ? undefined : relayed.readFirstWait;
    return {
      code,
      ...(readFirstWait === undefined
        ? changeMayHaveApplied(voice, what, retryable ? undefined : next)
        : mayHaveRunReadFirst(
            'change',
            what,
            readFirstWait(retry?.kind === 'after' ? retry.seconds : undefined),
          )),
    };
  }
  return { code, message: sentence(what, next), retryable };
}

function answerOutcome(facts: AnswerFacts): Outcome {
  switch (facts.kind) {
    case 'timeout':
      return 'timeout';
    case 'network':
      return 'unreachable';
    case 'aborted':
      return 'cancelled';
    case 'malformed-response':
      return facts.source === 'gateway' ? 'blocked' : 'unreadable';
  }
}

function relayedFacts(
  facts: FederatedApiFailureFacts,
  step: Step,
  read: boolean,
  guidance: Guidance,
): ToolError {
  const mayHaveApplied = read
    ? publicApiCallMayHaveApplied(facts)
    : publicApiChangeMayHaveApplied(facts);
  if (facts.source === 'gateway' || facts.source === 'response' || facts.source === 'transport')
    return relayedOutcome(answerOutcome(facts), step, read, mayHaveApplied, guidance);
  if (facts.source === 'client' && facts.kind === 'internal')
    return relayedOutcome('unsent', step, read, mayHaveApplied, { voice: guidance.voice });
  if (facts.source === 'unknown')
    return relayedOutcome('failed', step, read, mayHaveApplied, { voice: guidance.voice });
  const outcome = facts.source === 'api' ? API_OUTCOMES[facts.kind] : undefined;
  const said = guidance.voice.routeMessages === true ? facts.message : undefined;
  if (outcome)
    return relayedOutcome(outcome, step, read, mayHaveApplied, {
      ...guidance,
      said,
      named: listedErrorName(facts),
    });
  const message = facts.message ?? 'The API call failed.';
  const unexpected = facts.source === 'api' && facts.kind === 'internal';
  const answered = { code: agentErrorCode(facts), status: facts.status };
  if (step !== 'call')
    return { ...answered, message: `${NOTHING_RAN[step]} ${message}`, retryable: unexpected };
  if (!read && mayHaveApplied)
    return { ...answered, ...changeMayHaveApplied(guidance.voice, message) };
  return { ...answered, message, retryable: unexpected };
}

function notSent(error: ToolError): ToolError {
  return error.retryable === true || error.code === OUTCOMES.refused.code
    ? error
    : { ...error, code: OUTCOMES.unsent.code };
}

function relayedFailure(
  failure: FederatedFailure,
  step: Step,
  read: boolean,
  voice: RelayVoice = CLOUD_VOICE,
): ToolError {
  const at = step === 'call' && failure.unsent === true ? 'unsent' : step;
  const retry = retryAfterAdvice(failure.retryAfterSeconds);
  const error =
    failure.host !== undefined
      ? relayedOutcome(failure.host, at, read, HOST_MAY_HAVE_APPLIED.has(failure.host), {
          voice,
          retry,
        })
      : relayedFacts(failure.api, at, read, { voice, retry });
  return withRateLimitDelay(at === 'unsent' ? notSent(error) : error, retry);
}

function withRateLimitDelay(error: ToolError, retry: RetryAdvice | undefined): ToolError {
  if (error.code !== 'rate-limited' || retry?.kind !== 'after') return error;
  return { ...error, data: { ...error.data, retryAfterSeconds: retry.seconds } };
}

function withMessage(
  failure: PublicApiErrorClassification,
  error: unknown,
): FederatedApiFailureFacts {
  return failure.source === 'api' ||
    (failure.source === 'client' && failure.kind === 'invalid-request')
    ? { ...failure, message: failureMessage(error) }
    : failure;
}

function withReference(error: ToolError, reference: string | undefined): ToolError {
  if (reference === undefined) return error;
  return {
    ...error,
    message: `${asSentence(error.message)} Reference: ${reference}. Give the user this reference to quote when reporting the failure.`,
    reference,
  };
}

const KEYED_RETRY_ADVISED = new WeakSet<ToolError>();

function keyedRetry(error: ToolError, read: boolean, mayHaveApplied: boolean): ToolError {
  if (error.retryable === true || (!read && mayHaveApplied)) KEYED_RETRY_ADVISED.add(error);
  return error;
}

export function keyedRetryAdvised(error: ToolError): boolean {
  return KEYED_RETRY_ADVISED.has(error);
}

function declaredRetryable(
  failure: PublicApiErrorClassification,
  error: unknown,
): boolean | undefined {
  const retryable = causeOf(failure.cause)?.retryable;
  if (retryable !== undefined)
    return retryable === 'varies' ? publicApiRefusalSentRetryAfter(error) : retryable;
  if (!failure.defined) return undefined;
  const { data } = failure;
  return (decodeRefusal(data).reason !== null || isAcceptedUndeclaredRefusal(data)) &&
    isRecord(data) &&
    typeof data.retryable === 'boolean'
    ? data.retryable
    : undefined;
}

const LATER_CAUSE_SPELLING = /^[A-Z][A-Z0-9_]*[A-Z0-9]$/;

function laterCauseRetryable(error: unknown): boolean | undefined {
  if (!(error instanceof Error) || !('code' in error) || typeof error.code !== 'string')
    return undefined;
  if (!LATER_CAUSE_SPELLING.test(error.code) || Object.hasOwn(ERROR_STATUSES, error.code))
    return undefined;
  return publicApiRefusalSentRetryAfter(error);
}

function relayedData(
  failure: PublicApiErrorClassification,
): Readonly<Record<string, unknown>> | undefined {
  if (!failure.defined || !isRecord(failure.data)) return undefined;
  if (failure.cause === undefined) return failure.data;
  const { reason: _reason, retryable: _retryable, type: _type, ...own } = failure.data;
  return Object.keys(own).length === 0 ? undefined : own;
}

function refusalLasts(data: unknown): boolean {
  const refusal = readPublicApiRefusal(data);
  return publicApiRefusalApplied(refusal) || refusal?.reason === 'not_supported';
}

export function unreadableAnswer(read: boolean, voice: RelayVoice = CLOUD_VOICE) {
  return toolResult({
    error: keyedRetry(
      relayedFacts(PUBLIC_API_UNREADABLE_ANSWER, 'call', read, { voice }),
      read,
      publicApiCallMayHaveApplied(PUBLIC_API_UNREADABLE_ANSWER),
    ),
  });
}

interface BrainCallOutcome {
  readonly what: string;
  readonly next: string;
  readonly retryable: boolean;
  readonly nextAfter?: (seconds: number) => string;
  readonly readFirstWait?: (seconds: number | undefined) => string;
}

const NOT_SENT =
  'The call to the brain was not sent: the connection was refused or its address could not be reached, so nothing ran. Retrying is safe.';

const INTERRUPTED: BrainCallOutcome = {
  what: 'The call to the brain failed before its answer arrived.',
  next: 'Try again shortly.',
  retryable: true,
};

const BRAIN_CALL_OUTCOMES: Readonly<Partial<Record<FederatedHostFailure, BrainCallOutcome>>> = {
  overloaded: {
    what: `${CLOUD} is overloaded, so the call to the brain did not finish.`,
    next: OUTCOMES.overloaded.next,
    nextAfter: OUTCOMES.overloaded.nextAfter,
    readFirstWait: overloadReadFirstWait,
    retryable: true,
  },
  failed: {
    what: `The call to the brain failed inside ${CLOUD}.`,
    next: OUTCOMES.failed.next,
    retryable: false,
  },
};

function thrownName(error: unknown): string {
  if (typeof error === 'object' && error !== null && 'name' in error)
    return typeof error.name === 'string' ? error.name : typeof error.name;
  return error === null ? 'null' : typeof error;
}

function recordUnlabelledBrainCall(tool: string, error: unknown): void {
  log.warn(
    {
      event: 'federated.call-failed',
      operation: tool,
      source: classifyPublicApiError(error).source,
      cause: { name: thrownName(error) },
    },
    '[federated] a project call failed without a classification and is relayed as interrupted',
  );
}

export function projectCallFailed(
  tool: string,
  error: unknown,
  readOnly: boolean,
  signal: AbortSignal,
) {
  const labelled = federatedFailureOf(error);
  if (labelled === undefined && signal.aborted && error === signal.reason)
    return forwardedToolFailure(
      tool,
      {
        code: 'api-cancelled',
        ...(readOnly
          ? { message: 'The call was cancelled before it finished.', retryable: true }
          : mayHaveRunFailure('tool', 'The call was cancelled after it was sent.')),
      },
      false,
    );
  if (labelled === undefined && wasNotSent(error)) {
    log.warn(
      { event: 'federated.call-not-sent', operation: tool, cause: { name: thrownName(error) } },
      '[federated] a project call could not be sent and is relayed as safe to retry',
    );
    return forwardedToolFailure(
      tool,
      { code: 'brain-unavailable', message: NOT_SENT, retryable: true },
      true,
    );
  }
  if (labelled === undefined) recordUnlabelledBrainCall(tool, error);
  const host = labelled?.host;
  const outcome = (host === undefined ? undefined : BRAIN_CALL_OUTCOMES[host]) ?? INTERRUPTED;
  const wait = labelled?.retryAfterSeconds;
  const next =
    wait !== undefined && outcome.nextAfter !== undefined ? outcome.nextAfter(wait) : outcome.next;
  return forwardedToolFailure(
    tool,
    {
      code: 'brain-unavailable',
      ...(readOnly
        ? { message: `${outcome.what} ${next}`, retryable: outcome.retryable }
        : outcome.readFirstWait === undefined
          ? mayHaveRunFailure('tool', outcome.what, outcome.retryable ? undefined : next)
          : mayHaveRunReadFirst('tool', outcome.what, outcome.readFirstWait(wait))),
    },
    false,
  );
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function relayedApiErrorCode(error: unknown, read: boolean): ErrorName {
  return apiCallFailed(error, read).structuredContent.error.code;
}

export function relayedApiRetryable(error: unknown, read: boolean): boolean {
  return apiCallFailed(error, read).structuredContent.error.retryable === true;
}

export function relayedApiMessage(error: unknown, read: boolean): string {
  return apiCallFailed(error, read).structuredContent.error.message;
}

function recordGeneratedCallFailure(
  call: GeneratedCall,
  failure: PublicApiErrorClassification,
  error: unknown,
) {
  const fields = {
    event: 'mcp.generated-call-failed',
    operation: call.tool,
    route: call.route,
    brainId: call.project,
    source: failure.source,
    cause: { name: thrownName(error), message: failureMessage(error) },
  };
  const message = '[mcp] a generated tool call failed before its route answered';
  if (failure.kind === 'aborted') log.info(fields, message);
  else log.warn(fields, message);
}

export function apiCallFailed(
  error: unknown,
  read: boolean,
  voice: RelayVoice = CLOUD_VOICE,
  call?: GeneratedCall,
) {
  const labelled = federatedFailureOf(error);
  if (labelled)
    return toolResult({
      error: keyedRetry(
        relayedFailure(labelled, 'call', read, voice),
        read,
        labelled.host === undefined
          ? read
            ? publicApiCallMayHaveApplied(labelled.api)
            : publicApiChangeMayHaveApplied(labelled.api)
          : labelled.unsent !== true && HOST_MAY_HAVE_APPLIED.has(labelled.host),
      ),
    });
  const failure = classifyPublicApiError(error);
  if (call !== undefined && failure.source !== 'api')
    recordGeneratedCallFailure(call, failure, error);
  const declared = declaredRetryable(failure, error) ?? laterCauseRetryable(error);
  const advice = retryAdviceOf(error);
  const mayHaveApplied = read
    ? publicApiCallMayHaveApplied(failure)
    : publicApiChangeMayHaveApplied(failure);
  const readFirst = !read && mayHaveApplied && 'laterCause' in failure;
  const relayed = readFirst
    ? {
        code: agentErrorCode(failure),
        status: failure.status,
        ...changeMayHaveApplied(voice, failureMessage(error)),
      }
    : failure.defined &&
        (declared === false || refusalLasts(failure.data) || advice?.kind === 'unscheduled')
      ? {
          code: agentErrorCode(failure),
          status: failure.status,
          message: failureMessage(error),
          retryable: false,
        }
      : relayedFacts(withMessage(failure, error), 'call', read, {
          voice,
          retry: declared === true && advice?.kind === 'lasting' ? undefined : advice,
        });
  const data = relayedData(failure);
  const result = withReference(
    {
      ...relayed,
      ...(declared === true && !readFirst ? { retryable: true } : {}),
      ...(data === undefined ? {} : { data }),
    },
    publicApiErrorReference(error),
  );
  return toolResult({
    error: keyedRetry(withRateLimitDelay(result, advice), read, mayHaveApplied),
  });
}

export function brainsUnavailable(error: unknown) {
  const labelled = federatedFailureOf(error);
  if (labelled) return toolResult({ error: relayedFailure(labelled, 'listing', true) });
  const failure = classifyPublicApiError(error);
  if (failure.source !== 'client' && failure.source !== 'unknown')
    return toolResult({
      error: relayedFacts(withMessage(failure, error), 'listing', true, { voice: CLOUD_VOICE }),
    });
  return toolResult({
    error: {
      code: 'brains-unavailable',
      message: `The brain list could not be read, so nothing ran: ${failureMessage(error)}`,
      retryable: true,
    },
  });
}

export function brainUnreachable(failure: FederatedFailure) {
  return toolResult({ error: relayedFailure(failure, 'project', true) });
}
