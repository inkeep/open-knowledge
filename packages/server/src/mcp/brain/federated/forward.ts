import { cloudClientOutdatedMessage } from '@inkeep/openknowledge-core/cloud-constants';
import { CLOUD_REQUEST_HEADER } from '@inkeep/openknowledge-core/cloud-request-headers';
import { cloudCheckedReleaseVersion } from '@inkeep/openknowledge-core/constants/product';
import {
  BRAIN_MISMATCH_PROBLEM_TYPE,
  BRAIN_MISMATCH_STATUS,
  type ErrorName,
  isErrorName,
  retryAfterMs,
} from '@inkeep/openknowledge-core/public-api';
import type { CallToolResult } from '@modelcontextprotocol/server';
import { publishedToolAdvisories } from '../../../advisory-spelling.ts';
import {
  currentErrorCode,
  currentErrorName,
  currentNamesAnswer,
  withUnlistedCodeNote,
} from '../shared/previous-names.ts';
import {
  BRAIN_NAMES_META_KEY,
  CLIENT_INFO_META_KEY,
  FORWARDED_CALL_META_KEY,
  MODERN_PROTOCOL_VERSION,
  SKILLS_HINT_META_KEY,
} from '../shared/protocol.ts';
import type { ToolError } from '../shared/schemas.ts';
import {
  asSentence,
  forwardedToolFailure,
  mapAnswerTextHead,
  mayHaveRunFailure,
  NOTHING_RAN_CODES,
  SERVER_OUTDATED_ADVICE,
  statesMayHaveRun,
  toolResult,
} from '../shared/tool-result.ts';
import { agentIdentityHeaders } from './identity-headers.ts';
import type { ForwardedToolCall } from './types.ts';

const TRY_AGAIN = 'Try again shortly.';

const TRANSPORT_REFUSAL_CODES: ReadonlySet<string> = new Set([
  'request-too-large',
  'origin-refused',
  'host-refused',
  'method-not-allowed',
  'token-invalid',
  'parse-error',
  'not-found',
]);

interface BrainAnswer {
  readonly text: string;
  readonly complete: boolean;
}

interface BrainPayload {
  type?: unknown;
  result?: Record<string, unknown>;
  error?: {
    message?: string;
    data?: {
      code?: string;
      retryable?: boolean;
      appliedNothing?: boolean;
      appVersion?: unknown;
      minAppVersion?: unknown;
    };
  };
}

type BrainErrorData = NonNullable<BrainPayload['error']>['data'];

function clientOutdatedMessage(
  data: BrainErrorData,
  url: string,
  updateAdvice: string | undefined,
): string | undefined {
  if (updateAdvice === undefined || data?.code !== 'client-outdated') return undefined;
  const { appVersion, minAppVersion } = data;
  if (typeof appVersion !== 'string' || typeof minAppVersion !== 'string') return undefined;
  return cloudClientOutdatedMessage(appVersion, minAppVersion, new URL(url).origin, updateAdvice);
}

async function answerOf(response: Response, signal: AbortSignal): Promise<BrainAnswer> {
  try {
    return { text: await response.text(), complete: true };
  } catch (error) {
    if (signal.aborted && error === signal.reason) throw error;
    return { text: '', complete: false };
  }
}

function payloadOf(text: string): BrainPayload | null {
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

function unansweredResult(answer: BrainAnswer): string {
  if (!answer.complete)
    return 'The brain answered, but its answer broke off before it could be read.';
  return answer.text === ''
    ? 'The brain answered without a result.'
    : 'The brain answered with something other than a result.';
}

function rateLimitDetails(response: Response, code: ErrorName) {
  if (response.status !== 429 || code !== 'rate-limited') return undefined;
  const waitMs = retryAfterMs(response.headers.get('retry-after'), Date.now());
  if (waitMs === undefined) return undefined;
  const retryAfterSeconds = Math.ceil(waitMs / 1000);
  return Number.isSafeInteger(retryAfterSeconds) ? { data: { retryAfterSeconds } } : undefined;
}

function brainFailureAdvice(
  readOnly: boolean,
  message: string,
  appliedNothing: boolean,
  retryable: boolean,
) {
  if (appliedNothing) return { message, retryable };
  if (statesMayHaveRun(message)) return { message, retryable: false };
  if (readOnly)
    return { message: retryable ? `${asSentence(message)} ${TRY_AGAIN}` : message, retryable };
  return mayHaveRunFailure('tool', message);
}

export function brainFailure(
  call: Pick<ForwardedToolCall, 'readOnly'>,
  code: ErrorName,
  message: string,
  appliedNothing: boolean,
  retryable: boolean,
): CallToolResult {
  return toolResult({
    error: { code, ...brainFailureAdvice(call.readOnly, message, appliedNothing, retryable) },
  });
}

export function toolError(code: ErrorName, message: string, retryable = false): CallToolResult {
  return toolResult({ error: { code, message, retryable } });
}

export function cancelledBeforeSending(tool: string): CallToolResult {
  return forwardedToolFailure(
    tool,
    {
      code: 'api-canceled',
      message: 'The request was cancelled before it was sent, so nothing ran.',
      retryable: true,
    },
    true,
  );
}

export const HOST_ENDING_CODE = 'host-ending' satisfies ErrorName;

export class HostEndingRefusal extends Error {
  readonly code = HOST_ENDING_CODE;

  constructor(message: string) {
    super(message);
    this.name = 'HostEndingRefusal';
  }
}

const NOT_SENT_CODES: ReadonlySet<string> = new Set([
  HOST_ENDING_CODE,
  'ECONNREFUSED',
  'EADDRNOTAVAIL',
  'ENOTFOUND',
  'EAI_AGAIN',
  'ENETUNREACH',
  'EHOSTUNREACH',
  'UND_ERR_CONNECT_TIMEOUT',
]);

const UNREACHABLE_CODES: ReadonlySet<string> = new Set([...NOT_SENT_CODES, 'ETIMEDOUT']);

const FETCH_BLOCKED_PORT = 'bad port';

function connectionFailed(error: unknown, codes: ReadonlySet<string>): boolean {
  let current: unknown = error;
  for (let depth = 0; depth < 4 && typeof current === 'object' && current !== null; depth++) {
    const code = (current as { code?: unknown }).code;
    if (typeof code === 'string' && codes.has(code)) return true;
    if (current instanceof Error && current.message === FETCH_BLOCKED_PORT) return true;
    current = (current as { cause?: unknown }).cause;
  }
  return false;
}

export function isCloudUnreachable(error: unknown): boolean {
  return connectionFailed(error, UNREACHABLE_CODES);
}

export function wasNotSent(error: unknown): boolean {
  return connectionFailed(error, NOT_SENT_CODES);
}

export interface CloudOfflineContext {
  readonly syncedFolder?: string;
  readonly lastSyncedAt?: number;
}

export function cloudOffline(project: string, context: CloudOfflineContext = {}): CallToolResult {
  const lastSyncedAt =
    context.lastSyncedAt === undefined ? undefined : new Date(context.lastSyncedAt).toISOString();
  const folder =
    context.syncedFolder === undefined
      ? ''
      : ` Its synced folder is ${context.syncedFolder}${lastSyncedAt ? `, last synced ${lastSyncedAt}` : ''}.`;
  return toolResult({
    error: {
      code: 'cloud-offline',
      message: `OpenKnowledge Cloud cannot be reached from this computer, so nothing ran on ${project}.${folder} Retrying is safe once the connection is back.`,
      retryable: true,
    },
    data: {
      project,
      ...(context.syncedFolder !== undefined ? { syncedFolder: context.syncedFolder } : {}),
      ...(lastSyncedAt !== undefined ? { lastSyncedAt } : {}),
    },
  });
}

export function unknownBrainError(qualified: string) {
  return {
    code: 'unknown-brain',
    message: `No reachable brain is named \`${qualified}\`. Call \`brains\` for the names you can use.`,
  } as const satisfies ToolError;
}

export function unknownProject(qualified: string): CallToolResult {
  const { code, message } = unknownBrainError(qualified);
  return toolError(code, message);
}

export function serializeToolCall(call: ForwardedToolCall): string {
  return JSON.stringify({
    jsonrpc: '2.0',
    id: 1,
    method: 'tools/call',
    params: {
      name: call.tool,
      arguments: call.arguments,
      _meta: {
        'io.modelcontextprotocol/protocolVersion': MODERN_PROTOCOL_VERSION,
        ...(call.client?.name === undefined
          ? {}
          : {
              [CLIENT_INFO_META_KEY]: {
                name: call.client.name,
                version: call.client.version ?? '0.0.0',
              },
            }),
        'io.modelcontextprotocol/clientCapabilities': {},
        ...(call.skillsHint && { [SKILLS_HINT_META_KEY]: call.skillsHint }),
        [BRAIN_NAMES_META_KEY]: true,
        [FORWARDED_CALL_META_KEY]: true,
      },
    },
  });
}

function releaseVersionHeader(): Record<string, string> {
  const version = cloudCheckedReleaseVersion();
  return version === undefined ? {} : { [CLOUD_REQUEST_HEADER.appVersion]: version };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function canonicalAnswerText(tool: string, text: string): string {
  return mapAnswerTextHead(text, (head) => publishedToolAdvisories(tool, head));
}

function canonicalAnswer(tool: string, result: unknown): unknown {
  if (!isRecord(result)) return result;
  const structuredContent = publishedToolAdvisories(tool, result.structuredContent);
  const originalContent = result.content;
  const content = Array.isArray(originalContent)
    ? originalContent.map((block: unknown) =>
        isRecord(block) && block.type === 'text' && typeof block.text === 'string'
          ? { ...block, text: canonicalAnswerText(tool, block.text) }
          : block,
      )
    : originalContent;
  if (structuredContent === result.structuredContent && content === originalContent) return result;
  return {
    ...result,
    ...(structuredContent === result.structuredContent ? {} : { structuredContent }),
    ...(content === originalContent ? {} : { content }),
  };
}

type ForwardErrorText =
  | { readonly boundedErrors?: boolean; readonly keepClassifiedMessages?: never }
  | { readonly boundedErrors: true; readonly keepClassifiedMessages: boolean };

export async function forwardToolCall(
  send: (request: Request) => Promise<Response>,
  url: string,
  headers: Record<string, string>,
  call: ForwardedToolCall,
  unreachable: () => CallToolResult,
  refused: () => CallToolResult = unreachable,
  options: ForwardErrorText & {
    readonly onHostAnswer?: () => void;
    readonly onHostMismatch?: () => CallToolResult | Promise<CallToolResult>;
    readonly brainServer?: true;
    readonly updateAdvice?: string;
  } = {},
): Promise<CallToolResult> {
  if (call.signal.aborted) return cancelledBeforeSending(call.tool);
  const response = await send(
    new Request(url, {
      method: 'POST',
      signal: call.signal,
      headers: {
        ...agentIdentityHeaders(call.identity),
        ...headers,
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
        'mcp-protocol-version': MODERN_PROTOCOL_VERSION,
        'mcp-method': 'tools/call',
        'mcp-name': call.tool,
        ...releaseVersionHeader(),
      },
      body: serializeToolCall(call),
    }),
  );
  if (response.status === 404) return unreachable();
  if (response.status === 401) return refused();
  const answer = await answerOf(response, call.signal);
  const payload = payloadOf(answer.text);
  if (response.status === BRAIN_MISMATCH_STATUS && payload?.type === BRAIN_MISMATCH_PROBLEM_TYPE)
    return options.onHostMismatch
      ? options.onHostMismatch()
      : toolError(
          'host-mismatch',
          'The running OpenKnowledge server serves a different brain, so nothing ran. Reconnect to the brain, then retry.',
        );
  const data = payload?.error?.data;
  if (!response.ok && data?.code === HOST_ENDING_CODE && data.appliedNothing === true)
    throw new HostEndingRefusal(payload?.error?.message ?? HOST_ENDING_CODE);
  const stale = NOTHING_RAN_CODES.has(data?.code ?? '');
  const appliedNothing = data?.appliedNothing === true || stale;
  const recognizedTransportCode = TRANSPORT_REFUSAL_CODES.has(data?.code ?? '');
  const transportRefusal = !response.ok && data?.appliedNothing === true && recognizedTransportCode;
  const hasBrainAnswer = payload?.result !== undefined || payload?.error !== undefined;
  if (response.ok || (!transportRefusal && hasBrainAnswer)) options.onHostAnswer?.();
  if (options.brainServer && currentErrorCode(data?.code ?? '') === 'unknown-tool')
    return toolError(
      'server-outdated',
      `The OpenKnowledge server running this brain has no \`${call.tool}\` tool, so nothing ran. ${SERVER_OUTDATED_ADVICE}`,
    );
  const message = clientOutdatedMessage(data, url, options.updateAdvice) ?? payload?.error?.message;
  const classified =
    transportRefusal ||
    (options.keepClassifiedMessages === true && isErrorName(currentErrorCode(data?.code ?? '')));
  const reported =
    !options.boundedErrors || stale
      ? message
      : classified
        ? message?.replace(/\s+/g, ' ').trim().slice(0, 300)
        : undefined;
  const failure = (
    code: ErrorName,
    message: string,
    retryable: boolean,
    details: Pick<ToolError, 'data'> | undefined = rateLimitDetails(response, code),
  ) =>
    forwardedToolFailure(
      call.tool,
      {
        code,
        ...brainFailureAdvice(call.readOnly, message, appliedNothing, retryable),
        ...details,
      },
      appliedNothing,
    );
  if (!response.ok) {
    if (
      response.status === 403 &&
      payload === null &&
      (/^text\/html\s*(?:;|$)/i.test(response.headers.get('content-type') ?? '') ||
        /^\s*<(?:!doctype\s+html|html)\b/i.test(answer.text))
    ) {
      const ray = response.headers.get('cf-ray');
      const cfRay = ray && /^[a-f0-9]{16}(?:-[a-z]{3})?$/i.test(ray) ? ray : undefined;
      const message =
        'The request returned HTTP 403. A proxy or firewall may have blocked it. Report this to support.';
      return failure(
        'api-blocked',
        cfRay ? `${message} Cloudflare Ray ID: ${cfRay}.` : message,
        false,
        cfRay ? { data: { cfRay } } : undefined,
      );
    }
    const quoted = options.boundedErrors
      ? ''
      : answer.text.replace(/\s+/g, ' ').trim().slice(0, 200);
    return failure(
      currentErrorName(
        data?.code ?? 'brain-unavailable',
        response.status < 500 ? 'brain-error' : 'brain-unavailable',
      ),
      withUnlistedCodeNote(
        reported ?? `The request returned HTTP ${response.status}${quoted ? `: ${quoted}` : ''}.`,
        data?.code,
      ),
      data?.retryable ?? response.status >= 500,
    );
  }
  if (payload?.result) {
    return currentNamesAnswer(
      canonicalAnswer(
        call.tool,
        Object.fromEntries(
          Object.entries(payload.result).filter(([key]) => key !== '_meta' && key !== 'resultType'),
        ),
      ),
    ) as CallToolResult;
  }
  return failure(
    currentErrorName(data?.code ?? 'brain-error', 'brain-error'),
    withUnlistedCodeNote(reported ?? unansweredResult(answer), data?.code),
    data?.retryable ?? !answer.complete,
  );
}
