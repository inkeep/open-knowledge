import {
  DOCUMENT_OPEN_BYTE_LIMIT,
  decodeBase64,
  documentSourceBytes,
  type FrontmatterPatch,
  growsPastPageLine,
} from '@inkeep/openknowledge-core';
import { type DocumentPath, storedDocumentPath } from '@inkeep/openknowledge-core/document-path';
import type { PublicApiInputs } from '@inkeep/openknowledge-core/public-api';
import {
  BRAIN_ACCESS_CAUSE_CODES,
  causeError,
  causeOf,
  listPublicApiProcedures,
  publicApiContract,
  readSnakeCaseEnumValue,
  replyWarnings,
} from '@inkeep/openknowledge-core/public-api';
import { documentCapabilities } from '@inkeep/openknowledge-core/public-api/capabilities';
import {
  PUBLIC_WRITE_NEXT_STEPS,
  PUBLIC_WRITE_OUTCOMES,
} from '@inkeep/openknowledge-core/schemas/api';
import {
  SLIDE_ASSET_TAG_HEADER,
  SlidePreviewError,
} from '@inkeep/openknowledge-core/slides-preview';
import { validateDestinationPath } from '@inkeep/openknowledge-core/util/doc-name';
import { extractHeadings } from '@inkeep/openknowledge-core/utils/heading-scan';
import { implement, ORPCError } from '@orpc/server';
import { parseAgentBodyFields, toBroadcasterKey } from '../agent-id.ts';
import { normalizeSummary } from '../agent-write-summary.ts';
import { ifMatchSatisfied } from '../asset-conditional.ts';
import type { BrainApplication } from '../brain-application.ts';
import { catalogRouteScope, createFileRefusal } from '../brain-create-route.ts';
import { admittedPath, linkedParentPath, linkedPath, storedPath } from '../brain-document-name.ts';
import {
  type BrainEditKind,
  refuseRenamedAway,
  SeveralMatchesError,
  StaleEtagError,
} from '../brain-editing.ts';
import {
  BrainOperationError,
  CommittedChangeError,
  operationProblem,
} from '../brain-operation-error.ts';
import {
  createBrainDocument,
  DocumentImportTooLargeError,
  FILE_UPLOAD_GUIDANCE,
  type ImportedFileUpload,
  type ImportedRequestAnswer,
  importBrainDocument,
  isLostNameRestoreRefusal,
  restoreBrainVersion,
} from '../brain-pages/index.ts';
import { BrainOperationRefusal } from '../brain-request-refusal.ts';
import {
  historyRefusalProblem,
  publicEditWarnings,
  summaryResponseFields,
} from '../brain-responses.ts';
import { undoRefusedBeforeStarting } from '../brain-undo.ts';
import { BrainBusyError, documentClosingRefusal } from '../brain-work-budget.ts';
import { cursorDigest } from '../cursor-digest.ts';
import { requireEffectiveDocumentAuthority } from '../document-action-authority.ts';
import { createDocumentItemReader, type DocumentItemReader } from '../document-listing.ts';
import { fileItemsOf } from '../file-listing.ts';
import type { FolderSyncAdmission } from '../folder-sync/admission.ts';
import { admitFolderSyncPathRequest } from '../folder-sync/refusal.ts';
import type { ResolvedClient, ResolvedPrincipal } from '../identity/principal-resolver.ts';
import { writerPresenceKey } from '../identity/writer-presence-key.ts';
import type { LinkGraphReads } from '../link-graph-reads.ts';
import { type AgentPresenceWriter, agentWritePresence } from '../mcp/brain/shared/presence.ts';
import { computeOrphanHints } from '../orphan-hints.ts';
import { QuarantinedPageOpenError } from '../resident-limit.ts';
import { getLogger } from '../runtime-logger.ts';
import { type DocId, parseDocId } from '../storage/doc-id.ts';
import type { DocumentReadService } from '../storage/document-read-service.ts';
import {
  AgentWriteRefusedError,
  type DocRegistry,
  QuarantinedDocumentError,
} from '../storage/providers.ts';
import { setActiveSpanAttributes } from '../telemetry-api.ts';
import { documentEtag } from '../version-hash.ts';
import type { WriteAdvisoryGate } from '../write-advisory-gate.ts';
import { inboundRequestId, PUBLIC_API_DEFAULT_RETRY_AFTER_SECONDS } from './boundary.ts';
import {
  type BrainAbandonedWorkOptions,
  type BrainAuthorizationOptions,
  type BrainRequestContext,
  brainAuthorization,
  brainHandlerOptions,
  brainOwnership,
  createBrainPublicApiHandler,
} from './brain-authorization.ts';
import type { BrainIdOptions } from './brain-id.ts';
import {
  changedNothing,
  createDocumentEditIdempotency,
  type DocumentEditIdempotency,
  type DocumentEditLimit,
  ForgottenAnswerError,
  refusedBeforeWriting,
} from './document-edits.ts';
import { type BrainCallSemanticsOptions, callSemanticsOf } from './family.ts';
import {
  causeDetail,
  logExpectedRefusalAtInfo,
  type PublicApiErrorFactories,
  withoutRetryAfter,
  withRetryAfter,
} from './handler.ts';
import { publicApiOperations } from './host.ts';
import { createKeyedChanges, type KeyedChanges } from './keyed-changes.ts';
import { runKeyedOperation } from './keyed-operation.ts';
import { localV1Routes } from './local-v1-routes.ts';
import type { BrainNamespacePublicApiOptions } from './namespace.ts';
import {
  agentAttribution,
  brainBusyRefusal,
  type OperationContext,
  type OperationErrors,
  operationError,
  pageWrite,
  recordConnectionKeys,
  requestWriter,
  requestWriterId,
  runOperation,
  sentChatThread,
  unnamedConnection,
} from './operations.ts';
import { withRequestAgent } from './request-agent-fields.ts';
import {
  type BrainVersionHistory,
  publicVersionEntry,
  VersionHistoryUnsupportedError,
  versionHistoryFailure,
  versionHistoryPageRequest,
  versionPage,
} from './version-history.ts';

type ContentEditInputs = PublicApiInputs['brains']['documents']['content'];

type DocumentEditRequest<Kind extends BrainEditKind> = Kind extends 'agent-write-md'
  ? ContentEditInputs['write']
  : Kind extends 'agent-patch'
    ? ContentEditInputs['findReplace']
    : ContentEditInputs['frontmatter']['patch'];

type DocumentEditBody<Kind extends BrainEditKind> = Kind extends 'agent-write-md'
  ? {
      readonly markdown: ContentEditInputs['write']['content'];
      readonly position: ContentEditInputs['write']['mode'];
    }
  : Kind extends 'agent-patch'
    ? {
        readonly find: ContentEditInputs['findReplace']['find'];
        readonly replace: ContentEditInputs['findReplace']['replace'];
        readonly occurrence?: ContentEditInputs['findReplace']['occurrence'];
      }
    : {
        readonly patch: FrontmatterPatch;
        readonly listChanges?: ContentEditInputs['frontmatter']['patch']['listChanges'];
      };

export interface SlideSourceReader {
  read(request: {
    readonly documentId: DocId;
    readonly subject: string;
    readonly ifNoneMatch?: string;
    readonly assetTag?: string;
  }): Promise<
    { readonly etag: string; readonly body?: ReadableStream<Uint8Array<ArrayBuffer>> } | undefined
  >;
}

export interface BrainDocumentsPublicApiOptions
  extends BrainIdOptions,
    BrainAuthorizationOptions,
    BrainAbandonedWorkOptions,
    BrainCallSemanticsOptions {
  readonly documents: Pick<DocumentReadService, 'exists' | 'readDoc'> &
    Partial<Pick<DocumentReadService, 'admit'>>;
  readonly registry: Pick<
    DocRegistry,
    | 'list'
    | 'catalogSnapshot'
    | 'resolveDocSpelling'
    | 'idForPath'
    | 'pathForId'
    | 'folderGraph'
    | 'recordedTimes'
  > &
    Partial<Pick<DocRegistry, 'pathForId' | 'resolveLinkedPath' | 'symlinkAt' | 'documentFacts'>>;
  readonly documentItem?: DocumentItemReader;
  readonly files?: BrainNamespacePublicApiOptions['files'];
  readonly history?: BrainVersionHistory;
  readonly slideSource?: SlideSourceReader;
  readonly folderSync?: FolderSyncAdmission;
  readonly contentScopeOf?: (documentPath: string) => 'in-scope' | 'out-of-scope' | 'retired';
  readonly application?: BrainApplication;
  readonly uploadFile?: ImportedFileUpload;
  readonly answerUploadRequest?: ImportedRequestAnswer;
  readonly agentPresence?: AgentPresenceWriter;
  readonly keyedChanges?: KeyedChanges;
  readonly documentEditIdempotency?: DocumentEditIdempotency;
  readonly orphanHints?: {
    readonly links: Pick<LinkGraphReads, 'backlinks'>;
    readonly gate: WriteAdvisoryGate;
  };
}

type DocumentErrors = PublicApiErrorFactories<'BAD_REQUEST'>;
type ScopeErrors = {
  readonly SERVICE_UNAVAILABLE: (options: {
    readonly message: string;
  }) => ORPCError<'SERVICE_UNAVAILABLE', unknown>;
};
type ReadScopeErrors = OperationErrors & ScopeErrors & { readonly BRAIN_BUSY: unknown };

type SelectedDocument =
  | { readonly found: true; readonly documentPath: DocumentPath; readonly requested: DocumentPath }
  | { readonly found: false; readonly documentPath?: DocumentPath };

const MISSING_BRAIN = { resource: 'brain' } as const;
const DOCUMENT_NOT_FOUND: {
  readonly message: string;
  readonly data: { readonly resource: 'document' };
} = {
  message: 'Document not found',
  data: { resource: 'document' },
};
const VERSION_NOT_FOUND = {
  message: 'Version not found',
  data: { resource: 'version' },
} as const;
const ACCESS_REFUSAL_CODES: ReadonlySet<string> = new Set([
  'FORBIDDEN',
  ...BRAIN_ACCESS_CAUSE_CODES,
]);

function accessRefusal(errors: object, error: unknown): unknown {
  if (!(error instanceof ORPCError) || error.defined || !ACCESS_REFUSAL_CODES.has(error.code))
    return error;
  const forbidden = error.code === 'FORBIDDEN';
  if (forbidden && error.data !== undefined)
    getLogger('public-api.document-edits').warn(
      { code: error.code },
      'Dropped data from a project access refusal.',
    );
  const factory: unknown = Reflect.get(errors, error.code);
  const options = {
    message: error.message,
    ...(forbidden || error.data === undefined ? {} : { data: error.data }),
    cause: error,
  };
  return typeof factory === 'function' ? factory(options) : error;
}

const NO_HISTORY = 'This brain does not keep version history';
const SERVER_RETIRED = 'The server is shutting down.';

function requestPresenceKey(context: OperationContext, session: string): string {
  return context.writer === undefined
    ? toBroadcasterKey(session)
    : writerPresenceKey(context.writer);
}

function recordExistence(documentPath: DocumentPath, found: boolean): void {
  setActiveSpanAttributes({
    'doc.name': documentPath,
    'api.document.existence_source': found ? 'seam' : 'none',
  });
}

function parseDocumentPath(errors: DocumentErrors & OperationErrors, raw: string): DocumentPath {
  try {
    return admittedPath(raw);
  } catch (error) {
    if (
      error instanceof BrainOperationError &&
      error.problem.type === 'urn:openknowledge:error:reserved-document-name'
    )
      throw operationError(errors, error);
    throw errors.BAD_REQUEST({ message: 'Invalid document name' });
  }
}

function revisionCursor(query: string, revision: string, offset: number): string {
  return btoa(JSON.stringify([cursorDigest(query), revision, offset]));
}

function readRevisionCursor(
  cursor: string | undefined,
): { readonly digest: string; readonly revision: string; readonly offset: number } | undefined {
  if (cursor === undefined) return undefined;
  try {
    const decoded: unknown = JSON.parse(atob(cursor));
    if (!Array.isArray(decoded) || decoded.length !== 3) return undefined;
    const [digest, revision, offset] = decoded;
    return typeof digest === 'string' &&
      typeof revision === 'string' &&
      Number.isSafeInteger(offset) &&
      offset >= 0
      ? { digest, revision, offset }
      : undefined;
  } catch {
    return undefined;
  }
}

const HEADINGS_CURSOR_PREFIX = 'h1.';
const INVALID_HEADINGS_CURSOR = 'This cursor is not a nextCursor from the heading list.';
const HEADINGS_CURSOR_ELSEWHERE =
  'This cursor was issued for another document. List its headings again from the first page.';
const HEADINGS_CHANGED =
  'The headings changed after this cursor was issued. List them again from the first page.';

function headingsPageOffset(
  errors: PublicApiErrorFactories<'BAD_REQUEST' | 'PRECONDITION_FAILED'>,
  cursor: string | undefined,
  documentId: string,
  headings: string,
): number {
  if (cursor === undefined) return 0;
  const position = cursor.startsWith(HEADINGS_CURSOR_PREFIX)
    ? readRevisionCursor(cursor.slice(HEADINGS_CURSOR_PREFIX.length))
    : undefined;
  if (position === undefined || position.offset === 0)
    throw errors.BAD_REQUEST({ message: INVALID_HEADINGS_CURSOR });
  if (position.digest !== cursorDigest(documentId))
    throw errors.PRECONDITION_FAILED({ message: HEADINGS_CURSOR_ELSEWHERE });
  if (position.revision !== headings)
    throw errors.PRECONDITION_FAILED({ message: HEADINGS_CHANGED });
  return position.offset;
}

const log = getLogger('public-api.document-edits');

const editOutcomes = {
  applied: 'applied',
  keyReused: 'key-reused',
  staleEtag: 'stale-etag',
  refused: 'refused',
  forgotten: 'forgotten',
  error: 'error',
} as const;

type EditOutcome = (typeof editOutcomes)[keyof typeof editOutcomes] | `${DocumentEditLimit}-full`;

export const DOCUMENT_SCOPED_OPERATION_IDS: readonly string[] = listPublicApiProcedures({
  operation0: publicApiContract.brains.documents.get,
  operation1: publicApiContract.brains.documents.lookup,
  operation2: publicApiContract.brains.documents.content.get,
  operation3: publicApiContract.brains.documents.content.lookup,
  operation4: publicApiContract.brains.documents.headings.list,
  operation5: publicApiContract.brains.documents.content.write,
  operation6: publicApiContract.brains.documents.content.findReplace,
  operation7: publicApiContract.brains.documents.content.frontmatter.patch,
}).map((entry) => entry.route.operationId);

function publicOutcomeFields(answer: { readonly outcome?: string; readonly nextStep?: string }) {
  return {
    outcome: readSnakeCaseEnumValue(PUBLIC_WRITE_OUTCOMES, answer.outcome),
    nextStep: readSnakeCaseEnumValue(PUBLIC_WRITE_NEXT_STEPS, answer.nextStep),
  };
}

const reportDocumentsFailure = logExpectedRefusalAtInfo(
  (failure) => failure.cause instanceof ORPCError && isLostNameRestoreRefusal(failure.cause.cause),
  'Public API restore refused because the document lost its name while the restore ran',
);

export function createBrainDocumentsPublicApi(options: BrainDocumentsPublicApiOptions) {
  const os = implement(localV1Routes.documents.contract).$context<BrainRequestContext>();
  const authorized = brainAuthorization(options, DOCUMENT_SCOPED_OPERATION_IDS);
  const api = os
    .use(authorized)
    .use(brainOwnership(options, MISSING_BRAIN))
    .use(callSemanticsOf(options));
  const inScope = (errors: ScopeErrors, documentPath: DocumentPath) => {
    const scope = options.contentScopeOf?.(documentPath) ?? 'in-scope';
    if (scope === 'retired')
      throw withoutRetryAfter(errors.SERVICE_UNAVAILABLE({ message: SERVER_RETIRED }));
    return scope === 'in-scope';
  };
  const documentAuthority = async (
    context: OperationContext,
    documentPath: DocumentPath,
    permission: 'can_view' | 'can_edit',
    requested: DocumentPath = documentPath,
  ) => {
    if (!context.resourceAccess?.documentAccess) return undefined;
    const throughLink = options.registry.resolveLinkedPath?.(requested) !== undefined;
    const authority = await requireEffectiveDocumentAuthority(
      { ...context.resourceAccess, documentAccess: context.resourceAccess.documentAccess },
      context.actor.actionAccess,
      () => ({
        documentId: throughLink ? undefined : options.registry.idForPath(documentPath),
        exists: options.documents.exists(documentPath),
      }),
      permission,
    );
    if (permission === 'can_edit') context.resourceAccess.documentAccess.assertAvailable?.();
    return authority;
  };
  const readWithDocument = async (
    errors: ReadScopeErrors,
    context: OperationContext,
    documentPath: DocumentPath,
    requested: DocumentPath,
  ) => {
    const authority = await documentAuthority(context, documentPath, 'can_view', requested);
    const read = inScope(errors, documentPath)
      ? await options.documents.readDoc(documentPath).catch((error: unknown): never => {
          if (error instanceof QuarantinedDocumentError)
            throw operationError(errors, new QuarantinedPageOpenError(documentPath));
          if (!(error instanceof BrainBusyError)) throw error;
          throw brainBusyRefusal(error);
        })
      : ({ ok: false } as const);
    const document = read.ok ? await documentItem(context, documentPath) : undefined;
    authority?.assertCurrent();
    return { read, document };
  };
  const write = (context: OperationContext, summary?: string) => {
    if (options.application === undefined)
      throw operationProblem(501, 'not-implemented', 'This server does not change documents.');
    return pageWrite(options.application, context, summary);
  };
  const orphanHintsOf = async (documentId: string, context: OperationContext) => {
    const orphanHints = options.orphanHints;
    const documentPath = options.registry.pathForId(parseDocId(documentId));
    if (
      orphanHints === undefined ||
      documentPath === undefined ||
      context.resourceAccess?.scope === 'documents'
    )
      return [];
    const hints =
      (await computeOrphanHints(documentPath, {
        backlinks: (name) => orphanHints.links.backlinks(name, { unindexed: false }),
        documents: () => options.registry.list(),
        gate: orphanHints.gate,
      })) ?? [];
    if (hints.length === 0) return [];
    return orphanHints.gate.runDeferringFailures(
      'orphan-hints',
      async () => {
        const answered = await Promise.all(
          hints.map(async (hint) => ({
            kind: hint.type,
            message: hint.message,
            candidates: (
              await Promise.all(
                hint.parentCandidates.map((candidate) => documentItem(context, candidate)),
              )
            ).filter((candidate) => candidate !== undefined),
          })),
        );
        return answered.filter((hint) => hint.candidates.length > 0);
      },
      () => [],
    );
  };
  const idempotency = options.documentEditIdempotency ?? createDocumentEditIdempotency();
  const keyedChanges = options.keyedChanges ?? createKeyedChanges();
  const markCreatedByAgent = (
    context: OperationContext,
    page: Pick<ReturnType<typeof write>, 'application' | 'attribution'>,
    documentPath: DocumentPath,
  ): void => {
    if (options.agentPresence === undefined) return;
    let agentName: string | undefined;
    try {
      ({ agentName } = withRequestAgent({ input: {}, context }));
    } catch (refusal) {
      if (refusal instanceof BrainOperationRefusal) return;
      throw refusal;
    }
    const { connected, session, writer } = requestWriter(context, page.attribution.session);
    if (context.agent === undefined && agentName === undefined && connected === undefined) return;
    const agent = parseAgentBodyFields({
      ...writer,
      ...(agentName === undefined ? {} : { agentName }),
    });
    const presenceKey = requestPresenceKey(context, session);
    page.application.sessionManager.linkPresence(presenceKey, toBroadcasterKey(session));
    recordConnectionKeys(context, page.application, {
      ...(agent.suppliedWriterId === undefined ? {} : { session: agent.suppliedWriterId }),
      presence: presenceKey,
    });
    const thread = sentChatThread(context);
    const presence = agentWritePresence(
      options.agentPresence,
      presenceKey,
      thread === undefined ? agent : { ...agent, threadId: thread },
      context.actor.actor.id,
    );
    presence.writing(documentPath);
    presence.settled();
  };
  const edit = async <Kind extends BrainEditKind>(
    kind: Kind,
    documentPath: DocumentPath,
    input: DocumentEditRequest<Kind>,
    body: DocumentEditBody<Kind>,
    context: OperationContext & {
      readonly principal?: ResolvedPrincipal;
      readonly client?: ResolvedClient;
    },
    errors: Parameters<typeof runOperation>[0] & {
      readonly BAD_REQUEST: (options: {
        message: string;
        cause: unknown;
      }) => ORPCError<'BAD_REQUEST', unknown>;
      readonly IDEMPOTENCY_KEY_REUSED: unknown;
      readonly PRECONDITION_FAILED: (options: {
        message: string;
        data: { etag: string };
      }) => unknown;
    },
    severalMatches?: (error: SeveralMatchesError) => unknown,
  ) => {
    const { idempotencyKey, ...reference } = input;
    const ifMatchHeader = context.request.headers.get('if-match');
    const condition = ifMatchHeader === null ? {} : { ifMatchHeader };
    setActiveSpanAttributes({
      'api.document.edit.kind': kind,
      'api.document.edit.caller': context.actor.actor.id,
    });
    let keyRefusal:
      | typeof editOutcomes.keyReused
      | typeof editOutcomes.refused
      | typeof editOutcomes.forgotten
      | `${DocumentEditLimit}-full`
      | undefined;
    let replayed = false;
    const ended = (outcome: EditOutcome) =>
      setActiveSpanAttributes({
        'api.document.edit.outcome': outcome,
        'api.document.edit.replayed': replayed,
      });
    try {
      const documentEditAuthority = context.resourceAccess?.documentAccess
        ? await runOperation(errors, () =>
            documentAuthority(
              context,
              storedPath(options.registry, admittedPath(documentPath)),
              'can_edit',
              admittedPath(documentPath),
            ),
          ).catch((error: unknown) => {
            throw refusedBeforeWriting(error);
          })
        : undefined;
      await capabilitiesBeforeWriting(context);
      let agentName: string | undefined;
      try {
        ({ agentName } = withRequestAgent({ input: {}, context }));
      } catch (refusal) {
        if (!(refusal instanceof BrainOperationRefusal)) throw refusal;
        throw errors.BAD_REQUEST({ message: refusal.message, cause: refusal });
      }
      const connected = unnamedConnection(context);
      const run = agentAttribution(context);
      const callerSession =
        connected ?? (run?.connectionId === undefined ? undefined : run.session);
      const flashThread = sentChatThread(context);
      const { answer, replay } = await idempotency.run(
        {
          kind,
          idempotencyKey,
          request: { ...reference, ...condition },
          context,
          session: callerSession,
        },
        {
          reused: (message) => {
            keyRefusal = editOutcomes.keyReused;
            return causeError('IDEMPOTENCY_KEY_REUSED', { message });
          },
          full: (limit, message, retryAfterSeconds) => {
            keyRefusal = `${limit}-full`;
            return withRetryAfter(causeError('BRAIN_BUSY', { message }), String(retryAfterSeconds));
          },
          forgotten: (error) => {
            log.warn(
              {
                documentPath: documentPath,
                kind,
                requestId: inboundRequestId(context.request),
                answerLength: error.answerLength,
                projectBudget: error.projectBudget,
                callerBudget: error.callerBudget,
                over: [...error.over],
                reportedCommit: error.reportedCommit,
              },
              'Dropped a settled edit answer that no longer fit the remembered-answer budget.',
            );
          },
          replayed: (error) => {
            replayed = true;
            if (!(error instanceof ForgottenAnswerError)) {
              if (!(error instanceof ORPCError) || changedNothing(error)) return error;
              const { code } = error;
              if (code !== 'SERVICE_UNAVAILABLE' && causeOf(code)?.retryable === undefined)
                return error;
              if (causeOf(code)?.retryable === false) return error;
              return withoutRetryAfter(
                new ORPCError(code as 'SERVICE_UNAVAILABLE', {
                  message: error.message,
                  data: error.data,
                  cause: error,
                }),
              );
            }
            keyRefusal = editOutcomes.forgotten;
            return withoutRetryAfter(
              causeError(
                'STORAGE_ERROR',
                error.reportedCommit
                  ? {
                      message:
                        'The change was applied, but the server no longer remembers its answer because the remembered answers filled the budget. Do not send this change again, even if the document no longer shows it.',
                      data: { committed: true },
                    }
                  : {
                      message:
                        'The first attempt failed, and the server no longer remembers its answer because the remembered answers filled the budget. Read the document before repeating this change.',
                    },
              ),
            );
          },
        },
        () =>
          runOperation(errors, async () => {
            const { application, attribution, actionAccess } = write(context, input.summary);
            const { session, writer } = requestWriter(context, attribution.session);
            const agent = parseAgentBodyFields({
              ...writer,
              ...(agentName === undefined ? {} : { agentName }),
            });
            const presenceKey =
              options.agentPresence === undefined ||
              (context.agent === undefined && agentName === undefined && connected === undefined)
                ? undefined
                : requestPresenceKey(context, session);
            if (presenceKey !== undefined)
              application.sessionManager.linkPresence(presenceKey, toBroadcasterKey(session));
            recordConnectionKeys(context, application, {
              ...(agent.suppliedWriterId === undefined ? {} : { session: agent.suppliedWriterId }),
              ...(presenceKey === undefined ? {} : { presence: presenceKey }),
            });
            const edited = await application
              .editDocumentWithSource({
                kind,
                body: { ...body, summary: input.summary },
                documentPath,
                documentId: input.documentId,
                sessionId: session,
                refuseMissing: true,
                ...(kind === 'agent-write-md' ? { refuseStoredFile: true } : {}),
                agent,
                actor: attribution.actor,
                summary: normalizeSummary(input.summary),
                attribution,
                refusalHandler: 'public-api',
                refusedBeforeWriting,
                ...(options.agentPresence === undefined || presenceKey === undefined
                  ? {}
                  : {
                      presence: agentWritePresence(
                        options.agentPresence,
                        presenceKey,
                        flashThread === undefined ? agent : { ...agent, threadId: flashThread },
                        context.actor.actor.id,
                      ),
                    }),
                ...(callerSession === undefined
                  ? {}
                  : {
                      flash: {
                        agentId: requestPresenceKey(context, callerSession),
                        ...(flashThread === undefined ? {} : { threadId: flashThread }),
                        principalId: context.actor.actor.id,
                      },
                    }),
                ...(context.resourceAccess === undefined
                  ? {}
                  : { resourceAccess: context.resourceAccess }),
                ...(actionAccess === undefined ? {} : { actionAccess }),
                ...(input.ifMatch === undefined ? {} : { ifMatch: input.ifMatch }),
                ...condition,
              })
              .catch((error: unknown) => {
                throw accessRefusal(errors, error);
              });
            try {
              setActiveSpanAttributes({ 'doc.name': edited.documentPath });
              const currentName =
                options.registry.pathForId(parseDocId(input.documentId)) ?? edited.documentPath;
              const document = await documentItem(context, currentName);
              if (document === undefined)
                throw new Error(`The edited document ${currentName} has no document item.`);
              return {
                ...edited.answer,
                warnings: undefined,
                ...replyWarnings(publicEditWarnings(edited.answer.warnings)),
                ...publicOutcomeFields(edited.answer),
                document: { ...document, size: documentSourceBytes(edited.source) },
                etag: documentEtag(document.id, edited.source),
                sessionId: session,
                hints:
                  kind === 'agent-write-md' ? await orphanHintsOf(document.id, context) : undefined,
              };
            } catch (error) {
              throw new CommittedChangeError(error, 'answer', {});
            }
          }).catch((error: unknown) => {
            if (error instanceof StaleEtagError)
              throw errors.PRECONDITION_FAILED({
                message: error.message,
                data: { etag: error.currentEtag },
              });
            if (error instanceof SeveralMatchesError && severalMatches !== undefined)
              throw severalMatches(error);
            throw error;
          }),
      );
      replayed = replay === 'replayed';
      try {
        documentEditAuthority?.assertCurrent();
      } catch (error) {
        throw operationError(
          errors,
          new CommittedChangeError(error, 'answer', {}),
          inboundRequestId(context.request),
        );
      }
      ended(editOutcomes.applied);
      return answer;
    } catch (error) {
      const committed =
        error instanceof ORPCError &&
        typeof error.data === 'object' &&
        error.data !== null &&
        'committed' in error.data &&
        error.data.committed === true;
      if (committed) setActiveSpanAttributes({ 'api.document.edit.committed': true });
      if (committed && !replayed) {
        log.error(
          {
            documentPath: documentPath,
            kind,
            requestId: inboundRequestId(context.request),
            ...(error instanceof ORPCError && error.cause !== undefined
              ? { cause: causeDetail(error.cause) }
              : {}),
          },
          'A document edit failed after its change was committed.',
        );
      }
      ended(
        keyRefusal ??
          (changedNothing(error)
            ? error instanceof ORPCError && error.code === 'PRECONDITION_FAILED'
              ? editOutcomes.staleEtag
              : editOutcomes.refused
            : editOutcomes.error),
      );
      throw error;
    }
  };
  const historyTargetOfId = (
    errors: ScopeErrors & { readonly NOT_FOUND: (options: typeof DOCUMENT_NOT_FOUND) => unknown },
    documentId: string,
  ): DocId => {
    const docId = parseDocId(documentId);
    const documentPath = options.registry.pathForId(docId);
    if (documentPath !== undefined && !inScope(errors, documentPath))
      throw errors.NOT_FOUND(DOCUMENT_NOT_FOUND);
    return docId;
  };
  const readDocumentItem =
    options.documentItem ??
    createDocumentItemReader({
      registry: {
        idForPath: (name) => options.registry.idForPath(name),
        recordedTimes: () => options.registry.recordedTimes(),
        catalogSnapshot: () => options.registry.catalogSnapshot?.() ?? [],
        documentFacts: (id: DocId) => options.registry.documentFacts?.(id),
        pathForId: (id) => options.registry.pathForId(id),
      },
    });
  const documentItem = async (context: OperationContext, documentPath: DocumentPath) => {
    const item = await readDocumentItem(documentPath);
    if (item === undefined) return undefined;
    const capabilityInputs = await context.documentCapabilityInputs?.();
    return {
      ...item,
      brainId: options.projectId,
      ...(capabilityInputs === undefined
        ? {}
        : { capabilities: documentCapabilities(capabilityInputs).capabilities }),
    };
  };
  const importedItem = async (
    context: OperationContext,
    imported: Awaited<ReturnType<typeof importBrainDocument>>,
    size: number,
  ) => {
    if (imported.kind === 'page') {
      const name = options.registry.pathForId(imported.id);
      const item = name === undefined ? undefined : await documentItem(context, name);
      if (item?.id !== imported.id)
        throw new Error(`No document item was built for ${imported.path}`);
      return { ...item, size };
    }
    const files = options.files;
    const row = await files?.namespace.fileById('asset', imported.asset.id);
    if (files === undefined || row?.kind !== 'asset')
      throw new Error(`No asset was found for ${imported.asset.path}`);
    const [item] = await fileItemsOf(files.items, [row], false);
    if (item?.kind !== 'asset')
      throw new Error(`No asset item was built for ${imported.asset.path}`);
    return {
      ...item,
      brainId: options.projectId,
      assetReason: imported.storedFileReason ?? item.assetReason,
    };
  };
  const capabilitiesBeforeWriting = async (context: OperationContext): Promise<void> => {
    await context.documentCapabilityInputs?.().catch((error: unknown): never => {
      throw refusedBeforeWriting(error);
    });
  };
  const documentAtPath = async (
    errors: DocumentErrors & ReadScopeErrors,
    path: string,
    admitFromDisk: boolean,
  ): Promise<SelectedDocument> => {
    const requested = parseDocumentPath(errors, path);
    if (options.registry.symlinkAt?.(path) !== undefined)
      return { found: false, documentPath: requested };
    const name = storedDocumentPath(linkedPath(options.registry, requested));
    const { documents } = options;
    if (
      admitFromDisk &&
      documents.admit !== undefined &&
      options.registry.resolveDocSpelling?.(name) === undefined &&
      inScope(errors, name)
    ) {
      if (options.application?.sessionManager.isClosingDocument(name))
        throw operationError(errors, documentClosingRefusal());
      await documents.admit(name).catch((error: unknown): never => {
        if (!(error instanceof BrainBusyError)) throw error;
        throw brainBusyRefusal(error);
      });
    }
    const documentPath = options.registry.resolveDocSpelling?.(name) ?? name;
    return options.registry.idForPath(documentPath) !== undefined && inScope(errors, documentPath)
      ? { found: true, documentPath, requested }
      : { found: false, documentPath: requested };
  };
  const documentOfId = (errors: ScopeErrors, documentId: string): SelectedDocument => {
    const documentPath = options.registry.pathForId(parseDocId(documentId));
    return documentPath !== undefined && inScope(errors, documentPath)
      ? { found: true, documentPath, requested: documentPath }
      : { found: false };
  };
  const restoreTargetOfId = (
    errors: ScopeErrors & { readonly NOT_FOUND: (options: typeof DOCUMENT_NOT_FOUND) => unknown },
    documentId: string,
  ): DocumentPath => {
    const selected = documentOfId(errors, documentId);
    if (!selected.found) throw errors.NOT_FOUND(DOCUMENT_NOT_FOUND);
    return selected.documentPath;
  };
  const assertMayLearnMissing = async (context: OperationContext) => {
    if (context.resourceAccess?.documentAccess)
      await requireEffectiveDocumentAuthority(
        { ...context.resourceAccess, documentAccess: context.resourceAccess.documentAccess },
        context.actor.actionAccess,
        () => ({ documentId: undefined, exists: false }),
        'can_view',
      );
  };
  const refuseMissing = async (
    errors: { readonly NOT_FOUND: (options: typeof DOCUMENT_NOT_FOUND) => unknown },
    context: OperationContext,
    missing: Extract<SelectedDocument, { found: false }>,
  ): Promise<unknown> => {
    await assertMayLearnMissing(context);
    if (missing.documentPath === undefined) return errors.NOT_FOUND(DOCUMENT_NOT_FOUND);
    recordExistence(missing.documentPath, false);
    const movedTo = options.application?.renamedOnDiskTo?.(missing.documentPath);
    const movedId = movedTo === undefined ? undefined : options.registry.idForPath(movedTo);
    if (movedTo === undefined || movedId === undefined) return errors.NOT_FOUND(DOCUMENT_NOT_FOUND);
    return errors.NOT_FOUND({
      ...DOCUMENT_NOT_FOUND,
      message: `Document not found: ${missing.documentPath} was renamed to ${movedTo}. Read it at its new path.`,
    });
  };
  const foundDocument = async (
    errors: { readonly NOT_FOUND: (options: typeof DOCUMENT_NOT_FOUND) => unknown },
    context: OperationContext,
    selected: SelectedDocument,
  ) => {
    if (!selected.found) throw await refuseMissing(errors, context, selected);
    return selected;
  };
  const creationPath = (path: string): string => {
    if (!validateDestinationPath(path).ok) return path;
    return linkedParentPath(options.registry, path);
  };
  const describeDocument = async (
    errors: ReadScopeErrors & {
      readonly NOT_FOUND: (options: typeof DOCUMENT_NOT_FOUND) => unknown;
    },
    context: OperationContext,
    documentPath: DocumentPath,
    requested: DocumentPath,
  ) => {
    const authority = await documentAuthority(context, documentPath, 'can_view', requested);
    const item = options.documents.exists(documentPath)
      ? await documentItem(context, documentPath)
      : undefined;
    authority?.assertCurrent();
    recordExistence(documentPath, item !== undefined);
    if (item === undefined) throw errors.NOT_FOUND(DOCUMENT_NOT_FOUND);
    return item;
  };
  const readContent = async (
    errors: ReadScopeErrors & {
      readonly NOT_FOUND: (options: typeof DOCUMENT_NOT_FOUND) => unknown;
    },
    context: OperationContext,
    documentPath: DocumentPath,
    requested: DocumentPath,
  ) => {
    const { read, document } = await readWithDocument(errors, context, documentPath, requested);
    recordExistence(documentPath, read.ok);
    if (!read.ok || document === undefined) throw errors.NOT_FOUND(DOCUMENT_NOT_FOUND);
    return { document, content: read.content, etag: documentEtag(document.id, read.content) };
  };
  const history = (): BrainVersionHistory => {
    if (options.history === undefined) throw new VersionHistoryUnsupportedError(NO_HISTORY);
    return options.history;
  };

  const router = os.router({
    brains: {
      files: {
        import: api.brains.files.import.handler(async ({ input, errors, context }) => {
          await admitFolderSyncPathRequest(options.folderSync, context);
          await capabilitiesBeforeWriting(context);
          return runKeyedOperation(
            keyedChanges,
            { operation: 'brains_files_import', input, context },
            errors,
            () =>
              runOperation(errors, async () => {
                const page = write(context, input.summary);
                const bytes = decodeBase64(input.base64, { trailingBits: 'ignore' });
                if (bytes === undefined)
                  throw operationProblem(400, 'invalid-request', 'Send the file as padded base64.');
                const suppliedWriterId = requestWriterId(context, page.attribution.session);
                const imported = await importBrainDocument(
                  page,
                  {
                    path: creationPath(input.path),
                    bytes,
                    ...(input.uploadRequestId === undefined
                      ? {}
                      : {
                          request: {
                            requestId: input.uploadRequestId,
                            ...(input.channel === undefined ? {} : { channel: input.channel }),
                          },
                        }),
                    credential: {
                      ...(context.principal?.sessionId === undefined
                        ? {}
                        : { sessionId: context.principal.sessionId }),
                      ...(context.client?.id === undefined ? {} : { clientId: context.client.id }),
                    },
                    ...(suppliedWriterId === undefined ? {} : { suppliedWriterId }),
                  },
                  options.uploadFile,
                  options.answerUploadRequest,
                ).catch((error: unknown): never => {
                  if (!(error instanceof DocumentImportTooLargeError)) throw error;
                  throw errors.PAYLOAD_TOO_LARGE({
                    message: error.message,
                    data: { bytes: bytes.byteLength, maxBytes: error.maxBytes, committed: false },
                  });
                });
                try {
                  const body = await importedItem(context, imported, bytes.byteLength);
                  return imported.deduped
                    ? { status: 200 as const, body }
                    : { status: 201 as const, body };
                } catch (error) {
                  if (imported.deduped && input.uploadRequestId === undefined)
                    throw withRetryAfter(
                      causeError('STORAGE_ERROR', {
                        message:
                          'The existing file could not be read back. No change was made. Retry the import.',
                        data: { committed: false },
                        cause: error,
                      }),
                      String(PUBLIC_API_DEFAULT_RETRY_AFTER_SECONDS),
                    );
                  throw new CommittedChangeError(error, 'answer', {});
                }
              }),
          );
        }),
      },
      documents: {
        get: api.brains.documents.get.handler(async ({ input, errors, context }) => {
          const { documentPath, requested } = await foundDocument(
            errors,
            context,
            documentOfId(errors, input.documentId),
          );
          return describeDocument(errors, context, documentPath, requested);
        }),
        lookup: api.brains.documents.lookup.handler(async ({ input, errors, context }) => {
          const { documentPath, requested } = await foundDocument(
            errors,
            context,
            await documentAtPath(errors, input.path, false),
          );
          return describeDocument(errors, context, documentPath, requested);
        }),
        content: {
          get: api.brains.documents.content.get.handler(async ({ input, errors, context }) => {
            const { documentPath, requested } = await foundDocument(
              errors,
              context,
              documentOfId(errors, input.documentId),
            );
            return readContent(errors, context, documentPath, requested);
          }),
          lookup: api.brains.documents.content.lookup.handler(
            async ({ input, errors, context }) => {
              const { documentPath, requested } = await foundDocument(
                errors,
                context,
                await documentAtPath(errors, input.path, true),
              );
              return readContent(errors, context, documentPath, requested);
            },
          ),
          write: api.brains.documents.content.write.handler(async ({ input, errors, context }) => {
            const { documentPath } = await foundDocument(
              errors,
              context,
              documentOfId(errors, input.documentId),
            );
            const answer = await edit(
              'agent-write-md',
              documentPath,
              input,
              { markdown: input.content, position: input.mode },
              context,
              errors,
            );
            return {
              ...answer,
              hints: context.resourceAccess?.scope === 'documents' ? [] : (answer.hints ?? []),
            };
          }),
          findReplace: api.brains.documents.content.findReplace.handler(
            async ({ input, errors, context }) => {
              const { documentPath } = await foundDocument(
                errors,
                context,
                documentOfId(errors, input.documentId),
              );
              return edit(
                'agent-patch',
                documentPath,
                input,
                {
                  find: input.find,
                  replace: input.replace,
                  ...(input.occurrence === undefined ? {} : { occurrence: input.occurrence }),
                },
                context,
                errors,
                (error) =>
                  errors.SEVERAL_MATCHES({
                    message: error.message,
                    data: {
                      matchCount: error.matchCount,
                      lines: [...error.lines],
                      etag: error.currentEtag,
                    },
                  }),
              );
            },
          ),
          frontmatter: {
            patch: api.brains.documents.content.frontmatter.patch.handler(
              async ({ input, errors, context }) => {
                const { documentPath } = await foundDocument(
                  errors,
                  context,
                  documentOfId(errors, input.documentId),
                );
                return edit(
                  'frontmatter-patch',
                  documentPath,
                  input,
                  {
                    patch: {
                      ...input.set,
                      ...Object.fromEntries((input.remove ?? []).map((key) => [key, null])),
                    },
                    ...(input.listChanges === undefined ? {} : { listChanges: input.listChanges }),
                  },
                  context,
                  errors,
                );
              },
            ),
          },
        },
        headings: {
          list: api.brains.documents.headings.list.handler(async ({ input, errors, context }) => {
            const { documentPath, requested } = await foundDocument(
              errors,
              context,
              documentOfId(errors, input.documentId),
            );
            const { read, document } = await readWithDocument(
              errors,
              context,
              documentPath,
              requested,
            );
            recordExistence(documentPath, read.ok);
            if (!read.ok || document === undefined) throw errors.NOT_FOUND(DOCUMENT_NOT_FOUND);
            const headings = (
              document.documentType === 'text' ? [] : extractHeadings(read.content)
            ).map(({ level, text, slug }) => ({ level, text, slug }));
            const listed = cursorDigest(JSON.stringify(headings));
            const offset = headingsPageOffset(errors, input.cursor, document.id, listed);
            const page = headings.slice(offset, offset + input.limit);
            return {
              document,
              items: page,
              nextCursor:
                offset + page.length < headings.length
                  ? `${HEADINGS_CURSOR_PREFIX}${revisionCursor(document.id, listed, offset + page.length)}`
                  : null,
              ...(input.includeTotalCount ? { totalCount: headings.length } : {}),
            };
          }),
        },
        create: api.brains.documents.create.handler(async ({ input, errors, context }) => {
          await admitFolderSyncPathRequest(options.folderSync, context);
          await capabilitiesBeforeWriting(context);
          return runKeyedOperation(
            keyedChanges,
            { operation: 'brains_documents_create', input, context },
            errors,
            () =>
              runOperation(errors, async () => {
                const page = write(context, input.summary);
                const path = creationPath(input.path);
                if (options.registry.symlinkAt?.(path) !== undefined)
                  throw operationProblem(
                    409,
                    'name-collision',
                    `A link already occupies '${path}'.`,
                  );
                const source = input.content;
                const bytes = documentSourceBytes(source);
                const splitOrUpload = /\.mdx?$/i.test(path)
                  ? 'Split the content into linked pages without losing text, or shorten it with the user’s approval.'
                  : FILE_UPLOAD_GUIDANCE;
                const tooLarge = (maxBytes: number, remedy: string) =>
                  errors.PAYLOAD_TOO_LARGE({
                    message: `${path} would be ${bytes} UTF-8 bytes, over the ${maxBytes}-byte limit for creating it as a document, so nothing was created. ${remedy}`,
                    data: { committed: false, bytes, maxBytes },
                  });
                const routed = createFileRefusal(
                  path,
                  source,
                  catalogRouteScope(page.application.docRegistry),
                );
                const fileRefusal =
                  options.uploadFile === undefined && routed !== 'not-a-document'
                    ? undefined
                    : routed;
                if (fileRefusal === 'over-edit-limit')
                  throw tooLarge(DOCUMENT_OPEN_BYTE_LIMIT, splitOrUpload);
                if (fileRefusal === 'not-a-document')
                  throw operationProblem(
                    400,
                    'document-type-unsupported',
                    `${path} can only be stored as an attachment. ${FILE_UPLOAD_GUIDANCE}`,
                  );
                if (fileRefusal === 'page-collision')
                  throw operationProblem(
                    409,
                    'name-collision',
                    `A Markdown document already uses the name '${path}'.`,
                  );
                if (fileRefusal === 'kept-as-file')
                  throw operationProblem(
                    400,
                    'invalid-request',
                    `${path} would be kept as a read-only file, not a document, because of its location, so it cannot be created here.`,
                  );
                const pageLine = page.application.pageGrowthLimit;
                if (pageLine !== undefined && growsPastPageLine(0, bytes, pageLine))
                  throw tooLarge(pageLine, splitOrUpload);
                if (
                  agentAttribution(context) !== undefined ||
                  unnamedConnection(context) !== undefined
                )
                  refuseRenamedAway(page.application, storedDocumentPath(path));
                const suppliedWriterId = requestWriterId(context, page.attribution.session);
                const { documentPath } = await createBrainDocument(page, {
                  path,
                  content: source,
                  ...(suppliedWriterId === undefined ? {} : { suppliedWriterId }),
                }).catch((error: unknown): never => {
                  if (
                    error instanceof AgentWriteRefusedError &&
                    error.reason === 'document-too-large' &&
                    error.size !== undefined
                  )
                    throw tooLarge(error.size.limit, splitOrUpload);
                  throw error;
                });
                try {
                  markCreatedByAgent(context, page, documentPath);
                  const document = await documentItem(context, documentPath);
                  if (document === undefined)
                    throw new Error(`The created document ${documentPath} has no document item.`);
                  const advice = await page.application.writeAdvice(
                    documentPath,
                    normalizeSummary(input.summary),
                    source,
                    context.resourceAccess?.scope === 'documents',
                  );
                  return {
                    document: { ...document, size: bytes },
                    etag: documentEtag(document.id, source),
                    summary: advice.summary,
                    ...replyWarnings(publicEditWarnings(advice.warnings)),
                    brokenLinks: advice.brokenLinks,
                    brokenLinkSuppression: advice.brokenLinkSuppression,
                    hints: await orphanHintsOf(document.id, context),
                  };
                } catch (error) {
                  throw new CommittedChangeError(error, 'answer', {});
                }
              }),
          );
        }),
        undo: api.brains.documents.undo.handler(async ({ input, errors, context }) => {
          await capabilitiesBeforeWriting(context);
          return runKeyedOperation(
            keyedChanges,
            { operation: 'brains_documents_undo', input, context },
            errors,
            () =>
              runOperation(errors, async () => {
                const documentPath = restoreTargetOfId(errors, input.documentId);
                const documentId = parseDocId(input.documentId);
                const { application, attribution, actionAccess } = write(context);
                const undone = await runOperation(errors, () =>
                  application.undoDocument(
                    { documentPath, documentId, sessionId: input.sessionId, steps: input.steps },
                    attribution,
                    actionAccess,
                    'public-api',
                  ),
                ).catch((error: unknown) => {
                  if (!(error instanceof ORPCError)) {
                    if (!undoRefusedBeforeStarting(error)) throw error;
                    throw new ORPCError('INTERNAL_SERVER_ERROR', {
                      message: error instanceof Error ? error.message : String(error),
                      data: { committed: false },
                      cause: error,
                    });
                  }
                  if (undoRefusedBeforeStarting(error)) throw refusedBeforeWriting(error);
                  if (!undoRefusedBeforeStarting(error.cause)) throw error;
                  const uncommitted = refusedBeforeWriting(error.cause);
                  throw uncommitted === error.cause ? refusedBeforeWriting(error) : uncommitted;
                });
                const committed = (cause: unknown) =>
                  undone.undoneSteps === 0 ? cause : new CommittedChangeError(cause, 'answer', {});
                const currentName = options.registry.pathForId(documentId);
                if (currentName === undefined)
                  throw committed(errors.NOT_FOUND(DOCUMENT_NOT_FOUND));
                const document = await documentItem(context, currentName).catch(
                  (error: unknown) => {
                    throw committed(error);
                  },
                );
                if (document === undefined)
                  throw committed(
                    new Error(`The undone document ${currentName} has no document item.`),
                  );
                return {
                  document: { ...document, size: documentSourceBytes(undone.source) },
                  undoneSteps: undone.undoneSteps,
                  undone: undone.undone,
                  ...publicOutcomeFields(undone),
                  ...(undone.saved === undefined ? {} : { saved: undone.saved }),
                  detail: undone.detail,
                };
              }),
          );
        }),
        slideSource: {
          get: api.brains.documents.slideSource.get.handler(async ({ input, errors, context }) => {
            const { documentId } = input.params;
            await foundDocument(errors, context, documentOfId(errors, documentId));
            if (options.slideSource === undefined)
              throw new Error('This host was started without a slide source reader');
            const header = (name: string) =>
              [input.headers?.[name]].flat().find((value) => !!value);
            const source = await options.slideSource
              .read({
                documentId: parseDocId(documentId),
                subject: context.actor.actor.id,
                ifNoneMatch: header('if-none-match'),
                assetTag: header(SLIDE_ASSET_TAG_HEADER),
              })
              .catch((error: unknown): never => {
                if (!(error instanceof SlidePreviewError)) throw error;
                throw causeError('SLIDE_SOURCE_REFUSED', {
                  message: 'The slide preview cannot show this deck.',
                  data: { diagnostic: error.diagnostic },
                });
              });
            if (source === undefined) throw errors.NOT_FOUND(DOCUMENT_NOT_FOUND);
            const { etag, body } = source;
            return body === undefined
              ? { status: 304 as const, headers: { etag } }
              : {
                  status: 200 as const,
                  headers: { etag, 'content-type': 'application/json' as const },
                  body,
                };
          }),
        },
        versions: {
          restore: api.brains.documents.versions.restore.handler(({ input, errors, context }) =>
            runOperation(errors, async () => {
              const documentId = parseDocId(input.documentId);
              const condition = context.request.headers.get('if-match');
              const restored = await restoreBrainVersion(write(context, input.summary), {
                documentPath: restoreTargetOfId(errors, input.documentId),
                docId: documentId,
                version: input.version,
                ...(condition !== null &&
                  condition !== '*' && {
                    assertSource: (source: string) => {
                      const current = documentEtag(documentId, source);
                      if (!ifMatchSatisfied(condition, current, true))
                        throw new StaleEtagError(current);
                    },
                  }),
              }).catch((error: unknown) => {
                if (error instanceof StaleEtagError)
                  throw errors.PRECONDITION_FAILED({
                    message: error.message,
                    data: { etag: error.currentEtag },
                  });
                throw error;
              });
              const committed = (cause: unknown) =>
                restored.version === null ? cause : new CommittedChangeError(cause, 'answer', {});
              const currentName = options.registry.pathForId(documentId);
              if (currentName === undefined) throw committed(errors.NOT_FOUND(DOCUMENT_NOT_FOUND));
              const document = await documentItem(context, currentName).catch((error: unknown) => {
                throw committed(error);
              });
              if (document === undefined)
                throw committed(
                  new Error(`The restored document ${currentName} has no document item.`),
                );
              return {
                document: { ...document, size: documentSourceBytes(restored.source) },
                version: restored.version,
                etag: documentEtag(document.id, restored.source),
                summary:
                  restored.version === null
                    ? null
                    : summaryResponseFields(normalizeSummary(input.summary)).response,
              };
            }),
          ),
          list: api.brains.documents.versions.list.handler(async ({ input, errors, context }) => {
            const docId = historyTargetOfId(errors, input.documentId);
            const paging = versionHistoryPageRequest(errors, input.cursor);
            let listing: Awaited<ReturnType<BrainVersionHistory['listHistory']>>;
            try {
              listing = await history().listHistory({
                docId,
                limit: input.limit,
                ...paging,
              });
            } catch (error) {
              throw versionHistoryFailure(errors, error, {
                requestId: inboundRequestId(context.request),
                docId: input.documentId,
              });
            }
            if (listing.document === 'absent') throw errors.NOT_FOUND(DOCUMENT_NOT_FOUND);
            const page = versionPage(listing, paging.offset, {
              brainId: options.projectId,
              documentId: docId,
            });
            return input.includeTotalCount ? { ...page, totalCount: listing.total } : page;
          }),
          get: api.brains.documents.versions.get.handler(async ({ input, errors, context }) => {
            const docId = historyTargetOfId(errors, input.documentId);
            let read: Awaited<ReturnType<BrainVersionHistory['readVersionContent']>>;
            try {
              read = await history().readVersionContent({
                docId,
                version: input.version,
                withEntry: true,
              });
            } catch (error) {
              throw versionHistoryFailure(errors, error, {
                requestId: inboundRequestId(context.request),
                docId: input.documentId,
                version: input.version,
              });
            }
            if (!read.ok) {
              switch (read.reason) {
                case 'not-found':
                  throw errors.NOT_FOUND(
                    read.document === 'absent' ? DOCUMENT_NOT_FOUND : VERSION_NOT_FOUND,
                  );
                case 'unavailable':
                case 'version-unreadable':
                  throw operationError(
                    errors,
                    new BrainOperationError(historyRefusalProblem(read)),
                  );
              }
            }
            if (read.saturated)
              getLogger('history').warn(
                { docId: input.documentId, version: read.version },
                'History replay exceeded its bound.',
              );
            if (read.entry === undefined)
              throw new Error('The version read did not return its editing period.');
            return {
              ...publicVersionEntry(read.entry, { brainId: options.projectId, documentId: docId }),
              version: read.version,
              content: read.content,
            };
          }),
        },
      },
    },
  });

  const handler = createBrainPublicApiHandler(router, authorized, {
    ...brainHandlerOptions(options),
    onFailure: reportDocumentsFailure,
  });
  return publicApiOperations(handler);
}
