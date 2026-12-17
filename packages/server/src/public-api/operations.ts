import { createHash } from 'node:crypto';
import { isDesktopChatConnection } from '@inkeep/openknowledge-core/client-version';
import {
  type AgentIdentityHeaderValues,
  CAUSES,
  type CauseCode,
  causeError,
  causeOf,
  isCauseCode,
  publicApiErrorType,
  RenamedPathSchema,
  StillMovingRefusalSchema,
} from '@inkeep/openknowledge-core/public-api';
import type { DocumentCapabilityInputs } from '@inkeep/openknowledge-core/public-api/capabilities';
import { type ProblemType, problemType } from '@inkeep/openknowledge-core/schemas/api';
import { ORPCError } from '@orpc/server';
import { z } from 'zod';
import {
  AGENT_ID_MAX_LEN,
  parseAgentBodyFields,
  type RawWriterId,
  toBroadcasterKey,
} from '../agent-id.ts';
import { normalizeSummary } from '../agent-write-summary.ts';
import type { DocumentRequestAccess } from '../brain-action-authority.ts';
import type { BrainApplication } from '../brain-application.ts';
import { BrainOperationError, CommittedChangeError } from '../brain-operation-error.ts';
import type { PageWrite } from '../brain-pages/context.ts';
import { logStrandedUnreported, StrandedAssetRenameRefusal } from '../brain-pages/problems.ts';
import { agentWriteProblem, type BrainProblem, linkCandidatesProblem } from '../brain-responses.ts';
import type { BrainBusyError } from '../brain-work-budget.ts';
import type { CommentsAuthorityContext } from '../comments/providers.ts';
import type { MintedConnectionKeys } from '../connection-keys.ts';
import {
  isContentScopeRefusal,
  isLinkEscape,
  isLinkLoop,
  SYMLINK_ESCAPE_REFUSAL,
} from '../content-scope-refusal.ts';
import type { ResolvedClient, ResolvedPrincipal } from '../identity/principal-resolver.ts';
import type { WriterActor } from '../identity/resolve-actor.ts';
import { MCP_SESSION_ID_HEADER, MCP_SESSION_NAME_HEADER } from '../mcp/agent-identity.ts';
import type { ForwardedCreator } from '../mcp/brain/generated/binding/types.ts';
import {
  type BrainCaller,
  brainCaller,
  scopedConnectionSession,
  sentApiConnection,
} from '../mcp/brain/shared/caller.ts';
import { getLogger } from '../runtime-logger.ts';
import { LinkCandidatesOverCapError } from '../storage/document-corpus-read-service.ts';
import { publicAgentAttribution } from './agent-run.ts';
import { inboundRequestId, PUBLIC_API_DEFAULT_RETRY_AFTER_SECONDS } from './boundary.ts';
import type { BrainAccessDecisionRead } from './brain-authorization.ts';
import { withoutRetryAfter, withRetryAfter } from './handler.ts';
import { recordUndeclaredAnswer } from './undeclared-answers.ts';

const PROBLEM_TYPE_PREFIX = 'urn:openknowledge:error:';

type KindCode = 'BAD_REQUEST' | 'PAYLOAD_TOO_LARGE' | 'NOT_FOUND' | 'SERVICE_UNAVAILABLE';

type FallbackCode = KindCode | 'FORBIDDEN';

export type OperationErrors = { readonly BAD_REQUEST: unknown; readonly NOT_FOUND?: unknown };

const SLUG_CAUSES: Readonly<Record<string, CauseCode>> = {
  'asset-rename-unsupported': 'NOT_IMPLEMENTED',
  'asset-delete-unsupported': 'NOT_IMPLEMENTED',
  'asset-duplicate-unsupported': 'NOT_IMPLEMENTED',
  'rollback-not-configured': 'NOT_IMPLEMENTED',
  'history-capability-unsupported': 'NOT_IMPLEMENTED',
  'backlink-index-not-configured': 'NOT_IMPLEMENTED',
  'feature-disabled': 'NOT_IMPLEMENTED',
  'trash-failed': 'STORAGE_ERROR',
  'storage-readonly': 'STORAGE_ERROR',
  'collision-exhaustion': 'STORAGE_ERROR',
  'sync-not-active': 'GIT_OPERATION_IN_PROGRESS',
  'disk-divergence': 'CONCURRENT_OVERWRITE_REFUSED',
  'branch-switched': 'CONCURRENT_OVERWRITE_REFUSED',
  'stale-target': 'CONCURRENT_OVERWRITE_REFUSED',
  'asset-rename-too-many-references': 'RENAME_TOO_MANY_DOCUMENTS',
  'shadow-not-configured': 'HISTORY_UNAVAILABLE',
  'base-unavailable': 'HISTORY_UNAVAILABLE',
  'base-unreadable': 'VERSION_UNREADABLE',
};

function problemCauses(slug: string): readonly CauseCode[] {
  const named = slug.toUpperCase().replaceAll('-', '_');
  const alias = SLUG_CAUSES[slug];
  return [...(isCauseCode(named) ? [named] : []), ...(alias === undefined ? [] : [alias])];
}

const LASTING_FALLBACKS: ReadonlySet<CauseCode> = new Set(['NOT_IMPLEMENTED']);

function fallbackCause(problem: BrainProblem): CauseCode | KindCode | undefined {
  const { status } = problem;
  const extensions = problem.options?.extensions;
  if (status === 413) return 'PAYLOAD_TOO_LARGE';
  if (status === 400 || status === 422) return 'BAD_REQUEST';
  if (status === 404) return 'NOT_FOUND';
  if (status === 409 || status === 412) return 'CONCURRENT_OVERWRITE_REFUSED';
  if (status === 501) return 'NOT_IMPLEMENTED';
  if (status === 502 || status === 503) return 'SERVICE_UNAVAILABLE';
  if (
    status === 500 &&
    (extensions?.committed !== undefined || extensions?.assetPath !== undefined)
  )
    return 'STORAGE_ERROR';
  return undefined;
}

function declares(errors: OperationErrors, code: string): boolean {
  return Object.hasOwn(errors, code);
}

type AnswerOptions = { readonly message: string; readonly data?: unknown; readonly cause: unknown };

function answer<Code extends string>(
  errors: OperationErrors,
  code: Code,
  options: AnswerOptions,
): ORPCError<Code, unknown> {
  const factory: unknown = Reflect.get(errors, code);
  if (typeof factory !== 'function') return new ORPCError(code, options);
  const made: unknown = factory(options);
  return made instanceof ORPCError
    ? (made as ORPCError<Code, unknown>)
    : new ORPCError(code, options);
}

type FallbackData = Readonly<Record<string, unknown>>;

function fallbackData(
  code: FallbackCode,
  type: ProblemType | undefined,
  data?: FallbackData,
): FallbackData | undefined {
  if (type === undefined) return data;
  const generic = publicApiErrorType(code, undefined);
  if (publicApiErrorType(code, data) !== generic) return data;
  const resolved = publicApiErrorType(code, { ...data, type });
  return resolved === generic ? data : { ...data, type: resolved };
}

function fallbackAnswer<Code extends FallbackCode>(
  errors: OperationErrors,
  code: Code,
  type: ProblemType | undefined,
  options: Omit<AnswerOptions, 'data'> & { readonly data?: FallbackData },
): ORPCError<Code, unknown> {
  const data = fallbackData(code, type, options.data);
  return answer(errors, code, {
    message: options.message,
    cause: options.cause,
    ...(data === undefined ? {} : { data }),
  });
}

function answeringCode(
  errors: OperationErrors,
  problem: BrainProblem,
): CauseCode | KindCode | undefined {
  const causes = problemCauses(problem.type.slice(PROBLEM_TYPE_PREFIX.length));
  const named = causes.find((code) => declares(errors, code));
  if (named !== undefined) return named;
  const fallback = fallbackCause(problem);
  const answered = declaredFallback(errors, fallback);
  const sent = causes[0] ?? fallback;
  if (sent !== undefined && sent !== answered) recordUndeclaredAnswer(sent, answered);
  return answered;
}

function declaredFallback(
  errors: OperationErrors,
  fallback: CauseCode | KindCode | undefined,
): CauseCode | KindCode | undefined {
  if (fallback === undefined || declares(errors, fallback)) return fallback;
  if (fallback === 'PAYLOAD_TOO_LARGE') return 'BAD_REQUEST';
  if (fallback === 'NOT_IMPLEMENTED' || fallback === 'STORAGE_ERROR') return 'SERVICE_UNAVAILABLE';
  return undefined;
}

export function problemError(errors: OperationErrors, problem: BrainProblem): unknown {
  return operationError(errors, new BrainOperationError(problem));
}

const log = getLogger('public-api.operations');

const NOT_FOUND_RESOURCES: ReadonlySet<string> = new Set(['version', 'asset']);

const NOT_FOUND_RESOURCE_BY_SLUG: Readonly<Record<string, string>> = {
  'document-not-found': 'document',
  'version-not-found': 'version',
  'asset-not-found': 'asset',
};

function dropped(field: string) {
  return ({ error }: { error: { issues: readonly z.core.$ZodIssue[] } }): undefined => {
    log.warn(
      { field, issues: error.issues.map(({ code, path }) => ({ code, path })) },
      'Dropped a malformed progress field from an operation refusal.',
    );
    return undefined;
  };
}

const ProgressSchema = z.object({
  committed: z.boolean().optional().catch(dropped('committed')),
  renamed: z.array(RenamedPathSchema).optional().catch(dropped('renamed')),
  stranded: z.array(z.string()).optional().catch(dropped('stranded')),
  kept: z.array(z.string()).optional().catch(dropped('kept')),
  assetPath: z.string().optional().catch(dropped('assetPath')),
  trashEntryIds: z.array(z.string()).optional().catch(dropped('trashEntryIds')),
  strandedDocs: z.array(z.string()).optional().catch(dropped('strandedDocs')),
  clashesWith: z.string().optional().catch(dropped('clashesWith')),
});

const PROGRESS_FIELDS: ReadonlySet<string> = new Set(Object.keys(ProgressSchema.shape));

function progressOf(extensions: Readonly<Record<string, unknown>> | undefined): FallbackData {
  if (extensions === undefined) return {};
  const {
    committed,
    renamed,
    stranded,
    kept,
    assetPath,
    strandedDocs,
    trashEntryIds,
    clashesWith,
  } = ProgressSchema.parse(extensions);
  const keptPaths = stranded ?? kept;
  return {
    ...(committed === undefined ? {} : { committed }),
    ...(renamed === undefined ? {} : { renamedPaths: renamed }),
    ...(keptPaths === undefined ? {} : { kept: keptPaths }),
    ...(assetPath === undefined ? {} : { assetPath }),
    ...(strandedDocs === undefined ? {} : { strandedDocs }),
    ...(trashEntryIds === undefined
      ? {}
      : { trashEntries: trashEntryIds.map((trashEntryId) => ({ trashEntryId })) }),
    ...(clashesWith === undefined ? {} : { clashesWith }),
  };
}

function refusalFactsOf(problem: BrainProblem): Readonly<Record<string, unknown>> {
  const extensions = problem.options?.extensions ?? {};
  const facts = Object.fromEntries(
    Object.entries(extensions).filter(([field]) => !PROGRESS_FIELDS.has(field)),
  );
  const stillMoving = StillMovingRefusalSchema.safeParse(extensions.stillMoving);
  return {
    ...facts,
    stillMoving: stillMoving.success ? stillMoving.data : undefined,
    ...progressOf(problem.options?.extensions),
  };
}

type CauseDataSchema = NonNullable<(typeof CAUSES)[CauseCode]['data']>;

function dataShape(schema: CauseDataSchema): Readonly<Record<string, unknown>> {
  return (schema instanceof z.ZodOptional ? schema.unwrap() : schema).shape;
}

export function causeDataOf(
  code: CauseCode,
  facts: Readonly<Record<string, unknown>>,
): object | undefined {
  const schema = CAUSES[code].data;
  if (schema === undefined) return undefined;
  const shape = dataShape(schema);
  const picked = Object.fromEntries(
    Object.entries(facts).filter(
      ([field, value]) => value !== undefined && Object.hasOwn(shape, field),
    ),
  );
  if (Object.keys(picked).length === 0 && schema.safeParse(undefined).success) return undefined;
  const parsed = schema.safeParse(picked);
  if (parsed.success) return parsed.data ?? picked;
  log.warn(
    { code, issues: parsed.error.issues.map(({ code: issue, path }) => ({ issue, path })) },
    'Dropped malformed fields from a refusal.',
  );
  const progress = Object.fromEntries(
    Object.entries(picked).filter(([field]) => PROGRESS_FIELDS.has(field)),
  );
  return schema.safeParse(progress).success ? progress : undefined;
}

function fieldErrorsSentence(
  extensions: Readonly<Record<string, unknown>> | undefined,
): string | undefined {
  const raw = extensions?.fieldErrors;
  if (typeof raw !== 'object' || raw === null) return undefined;
  const entries = Object.entries(raw).filter(
    (entry): entry is [string, string] => typeof entry[1] === 'string',
  );
  if (entries.length === 0) return undefined;
  return entries.map(([key, reason]) => `${key}: ${reason}`).join('; ');
}

function problemOf(cause: unknown): BrainProblem | undefined {
  if (cause instanceof BrainOperationError) return cause.problem;
  if (cause instanceof LinkCandidatesOverCapError) return linkCandidatesProblem(cause);
  return agentWriteProblem(cause, 'public-api');
}

type RetryGuidedError = Parameters<typeof withRetryAfter>[0];

function isRetryGuided(error: ORPCError<string, unknown>): error is RetryGuidedError {
  return (
    error.code === 'SERVICE_UNAVAILABLE' ||
    error.code === 'TOO_MANY_REQUESTS' ||
    causeOf(error.code)?.retryable !== false
  );
}

function lastingError(error: unknown): unknown {
  return error instanceof ORPCError && isRetryGuided(error) ? withoutRetryAfter(error) : error;
}

function strandedError(
  errors: OperationErrors,
  refusal: StrandedAssetRenameRefusal,
  requestId: string | undefined,
): unknown {
  const mapped = operationError(errors, refusal.cause, requestId);
  if (!(mapped instanceof ORPCError)) {
    logStrandedUnreported(refusal, requestId);
    return mapped;
  }
  const merged = { ...(mapped.data as object | undefined), ...refusal.extensions };
  const data = isCauseCode(mapped.code) ? causeDataOf(mapped.code, merged) : merged;
  return lastingError(
    answer(errors, mapped.code, { message: mapped.message, data, cause: mapped }),
  );
}

function committedError(
  errors: OperationErrors,
  failure: CommittedChangeError,
  requestId: string | undefined,
): unknown {
  const mapped = operationError(errors, failure.cause, requestId);
  const message =
    mapped instanceof ORPCError
      ? mapped.message
      : (problemMessageOf(failure.cause) ?? failure.message);
  if (!declares(errors, 'STORAGE_ERROR')) {
    const innerType = problemOf(failure.cause)?.type;
    const recordedInside =
      innerType !== undefined &&
      problemCauses(innerType.slice(PROBLEM_TYPE_PREFIX.length))[0] === 'STORAGE_ERROR';
    if (!recordedInside)
      recordUndeclaredAnswer(
        'STORAGE_ERROR',
        declares(errors, 'SERVICE_UNAVAILABLE')
          ? 'SERVICE_UNAVAILABLE'
          : mapped instanceof ORPCError
            ? mapped.code
            : undefined,
      );
    return declares(errors, 'SERVICE_UNAVAILABLE')
      ? withoutRetryAfter(
          fallbackAnswer(errors, 'SERVICE_UNAVAILABLE', problemOf(failure.cause)?.type, {
            message,
            cause: mapped,
          }),
        )
      : mapped;
  }
  const carried =
    mapped instanceof ORPCError && mapped.code === 'STORAGE_ERROR'
      ? (mapped.data as object | undefined)
      : undefined;
  return withoutRetryAfter(
    answer(errors, 'STORAGE_ERROR', {
      message,
      data: causeDataOf('STORAGE_ERROR', { ...carried, ...progressOf(failure.extensions) }) ?? {},
      cause: mapped,
    }),
  );
}

function problemMessage(problem: BrainProblem): string {
  const fieldErrors = fieldErrorsSentence(problem.options?.extensions);
  const identified =
    problem.options?.detail === undefined
      ? problem.title
      : `${problem.title} ${problem.options.detail}`;
  return fieldErrors === undefined ? identified : `${identified} ${fieldErrors}`;
}

function problemMessageOf(cause: unknown): string | undefined {
  const problem = problemOf(cause);
  return problem === undefined ? undefined : problemMessage(problem);
}

function notFoundData(problem: BrainProblem, slug: string): FallbackData | undefined {
  const defaultResource = NOT_FOUND_RESOURCE_BY_SLUG[slug];
  if (defaultResource === undefined) return undefined;
  const resource = problem.options?.extensions?.resource;
  return { resource: NOT_FOUND_RESOURCES.has(String(resource)) ? resource : defaultResource };
}

function tooLargeData(problem: BrainProblem): FallbackData {
  const extensions = problem.options?.extensions;
  const maxBytes = extensions?.maxBytes ?? extensions?.limit;
  const progress = progressOf(extensions);
  return {
    ...(Object.keys(progress).length === 0 ? { committed: false } : progress),
    ...(typeof extensions?.bytes === 'number' ? { bytes: extensions.bytes } : {}),
    ...(typeof maxBytes === 'number' ? { maxBytes } : {}),
  };
}

const LASTING_SLUGS: ReadonlySet<string> = new Set(['shadow-not-configured']);

function isLasting(code: CauseCode | KindCode, problem: BrainProblem): boolean {
  const extensions = problem.options?.extensions;
  const retryAfter = problem.options?.extraHeaders?.['Retry-After'];
  return (
    problem.status === 501 ||
    (isCauseCode(code) && LASTING_FALLBACKS.has(code)) ||
    LASTING_SLUGS.has(problem.type.slice(PROBLEM_TYPE_PREFIX.length)) ||
    (code === 'GIT_OPERATION_IN_PROGRESS' && retryAfter === undefined) ||
    extensions?.committed === true ||
    extensions?.assetPath !== undefined
  );
}

function guidedRetry(error: ORPCError<string, unknown>, problem: BrainProblem): unknown {
  if (!isRetryGuided(error)) return error;
  if (isLasting(error.code as CauseCode | KindCode, problem)) return withoutRetryAfter(error);
  const retryAfter = problem.options?.extraHeaders?.['Retry-After'];
  if (retryAfter !== undefined) return withRetryAfter(error, retryAfter);
  return causeOf(error.code)?.retryable === 'varies'
    ? withRetryAfter(error, String(PUBLIC_API_DEFAULT_RETRY_AFTER_SECONDS))
    : error;
}

export function operationError(
  errors: OperationErrors,
  cause: unknown,
  requestId?: string,
): unknown {
  if (cause instanceof StrandedAssetRenameRefusal) return strandedError(errors, cause, requestId);
  if (cause instanceof CommittedChangeError) return committedError(errors, cause, requestId);
  if (isContentScopeRefusal(cause)) {
    if (declares(errors, 'OUTSIDE_BRAIN'))
      return answer(errors, 'OUTSIDE_BRAIN', { message: cause.message, cause });
    recordUndeclaredAnswer(
      'OUTSIDE_BRAIN',
      declares(errors, 'FORBIDDEN') ? 'FORBIDDEN' : undefined,
    );
    return declares(errors, 'FORBIDDEN')
      ? fallbackAnswer(errors, 'FORBIDDEN', problemType('outside-brain'), {
          message: cause.message,
          cause,
        })
      : cause;
  }
  if (isLinkLoop(cause))
    return fallbackAnswer(errors, 'BAD_REQUEST', problemType('symlink-loop'), {
      message: SYMLINK_ESCAPE_REFUSAL,
      cause,
    });
  if (isLinkEscape(cause)) {
    if (declares(errors, 'PATH_ESCAPE'))
      return answer(errors, 'PATH_ESCAPE', { message: SYMLINK_ESCAPE_REFUSAL, cause });
    recordUndeclaredAnswer('PATH_ESCAPE', 'BAD_REQUEST');
    return answer(errors, 'BAD_REQUEST', { message: SYMLINK_ESCAPE_REFUSAL, cause });
  }
  if (cause instanceof z.ZodError)
    return answer(errors, 'BAD_REQUEST', {
      message: cause.issues.map((issue) => `${issue.path.join('.')}: ${issue.message}`).join('; '),
      cause,
    });
  const problem = problemOf(cause);
  if (problem === undefined) return cause;
  const code = answeringCode(errors, problem);
  if (code === undefined) return cause;
  const slug = problem.type.slice(PROBLEM_TYPE_PREFIX.length);
  const message = problemMessage(problem);
  if (code === 'PAYLOAD_TOO_LARGE')
    return fallbackAnswer(errors, code, problem.type, {
      message,
      data: tooLargeData(problem),
      cause,
    });
  if (code === 'NOT_FOUND')
    return fallbackAnswer(errors, code, problem.type, {
      message,
      data: notFoundData(problem, slug),
      cause,
    });
  if (code === 'BAD_REQUEST') return fallbackAnswer(errors, code, problem.type, { message, cause });
  if (code === 'SERVICE_UNAVAILABLE')
    return guidedRetry(fallbackAnswer(errors, code, problem.type, { message, cause }), problem);
  return guidedRetry(
    answer(errors, code, { message, data: causeDataOf(code, refusalFactsOf(problem)), cause }),
    problem,
  );
}

export function brainBusyRefusal(cause: BrainBusyError): ORPCError<'BRAIN_BUSY', unknown> {
  return withRetryAfter(
    causeError('BRAIN_BUSY', { message: cause.message, cause }),
    String(cause.retryAfterSeconds),
  );
}

export async function runOperation<T>(
  errors: OperationErrors,
  run: () => Promise<T>,
  requestId?: string,
): Promise<T> {
  try {
    return await run();
  } catch (cause) {
    throw operationError(errors, cause, requestId);
  }
}

export interface OperationContext {
  readonly resourceAccess?: DocumentRequestAccess;
  readonly getAuthorization?: BrainAccessDecisionRead;
  readonly documentCapabilityInputs?: () => Promise<DocumentCapabilityInputs>;
  readonly request: Request;
  readonly actor: CommentsAuthorityContext;
  readonly agent?: AgentRunAttribution;
  readonly agentIdentity?: AgentIdentityHeaderValues;
  readonly writer?: WriterActor;
  readonly forwardedCreator?: ForwardedCreator;
}

export type AgentRunAttribution = Pick<BrainCaller, 'actor' | 'session' | 'connectionId'>;

export interface WriterSource {
  readonly request: { readonly headers: Headers };
  readonly actor: { readonly actor: { readonly id: string } };
  readonly agent?: AgentRunAttribution;
  readonly agentIdentity?: AgentIdentityHeaderValues;
  readonly principal?: ResolvedPrincipal;
  readonly client?: ResolvedClient;
}

export function agentAttribution(context: WriterSource): AgentRunAttribution | undefined {
  if (context.agent !== undefined) return context.agent;
  if (context.agentIdentity?.kind === 'identified' && context.agentIdentity.agentName !== undefined)
    return publicAgentAttribution(
      context.actor.actor.id,
      Object.fromEntries(context.request.headers),
      {
        connectionId: context.agentIdentity.connectionId,
        agentName: context.agentIdentity.agentName,
      },
    );
  if (context.agentIdentity !== undefined) return undefined;
  if (
    !context.request.headers.has(MCP_SESSION_NAME_HEADER) ||
    !context.request.headers.has(MCP_SESSION_ID_HEADER)
  )
    return undefined;
  const caller = brainCaller(
    context.actor.actor.id,
    Object.fromEntries(context.request.headers),
    undefined,
    undefined,
    'api',
  );
  return caller.agentName === undefined ? undefined : caller;
}

export type WriterContext = OperationContext & {
  readonly principal?: ResolvedPrincipal;
  readonly client?: ResolvedClient;
};

export function unnamedConnection(context: WriterSource): string | undefined {
  if (agentAttribution(context) !== undefined) return undefined;
  return scopedConnectionSession(
    'unnamed',
    Object.fromEntries(context.request.headers),
    'api',
    context.principal,
    context.client,
  );
}

export function sentChatThread(context: OperationContext): string | undefined {
  const writer = context.writer;
  if (writer === undefined || !isDesktopChatConnection(writer.connectionType ?? undefined))
    return undefined;
  return writer.sessionId ?? undefined;
}

export function recordConnectionKeys(
  context: OperationContext,
  application: BrainApplication,
  minted: MintedConnectionKeys,
): void {
  const sent = sentApiConnection(Object.fromEntries(context.request.headers));
  if (sent !== undefined) application.sessionManager.connectionKeys?.record(sent, minted);
}

export function writerAgentId(
  context: WriterSource,
  connected: string | undefined,
  session: string,
): { readonly agentId?: string } {
  return context.agent === undefined && connected === undefined ? {} : { agentId: session };
}

export function requestWriter(context: WriterSource, attributedSession: string) {
  const connected = unnamedConnection(context);
  const session = connected ?? attributedSession;
  return { connected, session, writer: writerAgentId(context, connected, session) };
}

export function requestWriterId(
  context: WriterSource,
  attributedSession: string,
): RawWriterId | undefined {
  return parseAgentBodyFields(requestWriter(context, attributedSession).writer).suppliedWriterId;
}

export function creatorWriterId(
  context: WriterSource & { readonly forwardedCreator?: ForwardedCreator },
  attributedSession: string,
): RawWriterId | undefined {
  return context.forwardedCreator === undefined
    ? requestWriterId(context, attributedSession)
    : context.forwardedCreator.writerId;
}

const WRITER_PRINCIPAL_DIGEST_LENGTH = 12;

function writerKeyFor(actor: string, onBehalfOf?: string | null): string {
  const key = toBroadcasterKey(actor);
  if (!onBehalfOf) return key;
  const digest = createHash('sha256')
    .update(onBehalfOf)
    .digest('base64url')
    .slice(0, WRITER_PRINCIPAL_DIGEST_LENGTH);
  return `${key.slice(0, AGENT_ID_MAX_LEN - WRITER_PRINCIPAL_DIGEST_LENGTH - 1)}-${digest}`;
}

export function pageWrite(
  application: BrainApplication,
  context: OperationContext,
  summary?: string,
): PageWrite {
  const normalized = normalizeSummary(summary);
  const principal = context.actor.actor.id;
  const agent = agentAttribution(context);
  const actor = agent?.actor ?? principal;
  return {
    application,
    attribution: {
      actor,
      session: agent?.session ?? crypto.randomUUID(),
      ...(context.writer === undefined ? {} : { writer: context.writer }),
      summary: normalized.kind === 'value' ? normalized.value : undefined,
      ...(actor === principal ? {} : { onBehalfOf: principal }),
    },
    actionAccess: context.actor.actionAccess,
    writerKey: writerKeyFor(
      agent?.session ?? principal,
      actor === principal ? undefined : principal,
    ),
    requestId: inboundRequestId(context.request) ?? crypto.randomUUID(),
  };
}
