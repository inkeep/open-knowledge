import {
  AgentUndoRequestSchema,
  AgentUndoSuccessSchema,
  CLIENT_RUNTIME_VERSION_FALLBACK,
  type FileOpsCapabilitiesRecord,
  PROTOCOL_VERSION,
  type ServerInfoBrainCapabilities,
} from '@inkeep/openknowledge-core';
import {
  type BrainActionDeclaration,
  normalizeAgentDisplayName,
  validateAgentConnectionId,
} from '@inkeep/openknowledge-core/public-api';
import type { KnownFolderSync } from '@inkeep/openknowledge-core/schemas/cc1';
import type { UploadLimits } from '@inkeep/openknowledge-core/uploads';
import { type Context, type Handler, Hono, type MiddlewareHandler } from 'hono';
import { METHOD_NAME_ALL } from 'hono/router';
import { z } from 'zod';
import { agentWriteSession, parseAgentBodyFields, toBroadcasterKey } from './agent-id.ts';
import { normalizeSummary } from './agent-write-summary.ts';
import { withBrainActionScope } from './brain-action-authority.ts';
import {
  brainCreateFolderOperation,
  brainCreatePageOperation,
  brainDeletePathOperation,
  brainDuplicatePathOperation,
  brainRenamePathOperation,
  brainRollbackOperation,
  brainServerInfoGetOperation,
} from './brain-api-contract.ts';
import type { BrainApplication } from './brain-application.ts';
import { linkedPath } from './brain-document-name.ts';
import { brainOpenRefusalProblem, brainShuttingDownProblem } from './brain-open-answer.ts';
import { BrainOpenRefusal } from './brain-open-refusal.ts';
import { BrainOperationError, CommittedChangeError } from './brain-operation-error.ts';
import {
  createBrainFolder,
  createBrainPage,
  deleteBrainPath,
  duplicateBrainPath,
  type ImportedFileUpload,
  logStrandedUnreported,
  moveBrainPath,
  type PageWrite,
  restoreBrainVersion,
  StrandedAssetRenameRefusal,
} from './brain-pages/index.ts';
import { agentWriteProblem, type BrainProblem, linkCandidatesProblem } from './brain-responses.ts';
import { retiringRouteDeprecation } from './brain-retiring-routes.ts';
import {
  isContentScopeRefusal,
  isLinkEscape,
  SYMLINK_ESCAPE_REFUSAL,
} from './content-scope-refusal.ts';
import { declaredActionAccess, PAGE_ROUTES } from './entry-actions.ts';
import {
  boundFolderIdentityOf,
  type FolderSyncAdmission,
  type FolderSyncCredential,
} from './folder-sync/admission.ts';
import { folderSyncRefusalProblem } from './folder-sync/refusal.ts';
import { brainHttpBoundary, registeredRouteLabel } from './http/brain-http-boundary.ts';
import { validateApiRequest } from './http/fetch-request.ts';
import { problemResponse, validatedJsonResponse } from './http/fetch-response.ts';
import { failedAfterChange, keyedHttpChange } from './http/keyed-http-change.ts';
import { problem } from './http/problem.ts';
import { validationProblemOptions } from './http/request-validation.ts';
import {
  type PrincipalResolution,
  type PrincipalResolver,
  principalDisplayName,
  type RequestPrincipalBindings,
} from './identity/principal-resolver.ts';
import { resolveActor, type WriterActor } from './identity/resolve-actor.ts';
import type { OriginAdmission } from './ingress-policy.ts';
import type { WriteAdmission } from './mutation-gate.ts';
import { classifyOperationError } from './operation-tracing.ts';
import { createKeyedChanges, type KeyedChanges } from './public-api/keyed-changes.ts';
import { attributionHeaderRefusal } from './public-api/request-agent-fields.ts';
import { getLogger } from './runtime-logger.ts';
import type { ServerMutationShuttingDownError } from './server-content-policy.ts';
import { LinkCandidatesOverCapError } from './storage/document-corpus-read-service.ts';
import { NotImplementedError } from './storage/not-implemented-error.ts';

export { problem } from './http/problem.ts';

export interface BrainAdmission {
  admit(request: Request, resolution: PrincipalResolution): Promise<boolean>;
}

function credentialOf(resolution: PrincipalResolution): FolderSyncCredential {
  if (resolution.outcome !== 'resolved')
    return { principalId: undefined, effectiveActor: 'principal' };
  return {
    principalId: resolution.principal.id,
    sessionId: resolution.principal.sessionId,
    clientId: resolution.client?.id,
    effectiveActor: 'principal',
  };
}

function resolvedWriter(
  resolution: Extract<PrincipalResolution, { readonly outcome: 'resolved' }>,
  request: Request,
): WriterActor {
  const actor = resolveActor({
    principalId: resolution.principal.id,
    client: resolution.client,
    headers: Object.fromEntries(request.headers),
  });
  if (actor.kind === 'refused')
    throw new BrainOperationError({
      status: 400,
      type: 'urn:openknowledge:error:invalid-request',
      title: actor.detail,
      options: { detail: actor.detail },
    });
  const refused = attributionHeaderRefusal(request);
  if (refused !== undefined)
    throw new BrainOperationError({
      status: 400,
      type: 'urn:openknowledge:error:invalid-request',
      title: refused.message,
      options: { detail: refused.detail },
    });
  return actor.actor;
}

function bodyAgentWriter(
  writer: WriterActor,
  agent: ReturnType<typeof parseAgentBodyFields>,
  body: Record<string, unknown>,
): WriterActor {
  if (agent.rawAgentId === undefined) return writer;
  const bodyName =
    typeof body.agentName === 'string' ? normalizeAgentDisplayName(agent.displayName) : null;
  return {
    ...writer,
    sessionId: validateAgentConnectionId(agent.rawAgentId),
    sessionName: bodyName ?? writer.sessionName ?? normalizeAgentDisplayName(agent.displayName),
  };
}

function domainProblem(failure: BrainProblem): Response {
  return problem(failure.status, failure.type, failure.title, failure.options);
}

async function responseWithExtensions(
  response: Response,
  extensions: Record<string, unknown>,
  undeliverable: () => void,
  partialWarning?: { readonly title?: string },
): Promise<Response> {
  const body: unknown = await response
    .clone()
    .json()
    .catch(() => undefined);
  if (typeof body !== 'object' || body === null || Array.isArray(body)) {
    undeliverable();
    return response;
  }
  const headers = new Headers(response.headers);
  headers.delete('content-length');
  const result = { ...body, ...extensions };
  const partial =
    result.committed === true ||
    (Array.isArray(result.strandedDocs) && result.strandedDocs.length > 0);
  if (partial && partialWarning) {
    const alreadyPartial =
      ('committed' in body && body.committed === true) ||
      ('strandedDocs' in body && Array.isArray(body.strandedDocs) && body.strandedDocs.length > 0);
    result.title =
      partialWarning.title ??
      (alreadyPartial && 'title' in body && typeof body.title === 'string'
        ? body.title
        : 'Part of the change was applied. Inspect the result before continuing.');
  }
  return new Response(JSON.stringify(result), {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
}

interface JsonSuccessOperation {
  responses: {
    200: { content: { 'application/json': { schema: z.ZodType } } };
  };
}

async function brainJsonResponse(
  operation: JsonSuccessOperation,
  value: unknown,
): Promise<Response> {
  const result = await validatedJsonResponse(
    operation.responses[200].content['application/json'].schema,
    value,
  );
  if (!result.success) throw result.error;
  return result.response;
}

const READ_METHODS: ReadonlySet<string> = new Set(['GET', 'HEAD', 'OPTIONS']);
const ROUTED_METHODS: ReadonlySet<string> = new Set(['GET', 'POST', 'PUT', 'DELETE']);

export function servedApiRoutes(app: {
  readonly routes: readonly { readonly method: string; readonly path: string }[];
}): readonly string[] {
  return [
    ...new Set(
      app.routes
        .filter(({ method, path }) => method !== METHOD_NAME_ALL && path.startsWith('/api/'))
        .map(({ method, path }) => `${method} ${path}`),
    ),
  ].sort();
}

function isShuttingDown(error: unknown): error is ServerMutationShuttingDownError {
  return error instanceof Error && error.name === 'ServerMutationShuttingDownError';
}

export function createBrainHttp(
  application: BrainApplication,
  identity: {
    resolver: PrincipalResolver;
    admission: BrainAdmission;
    serverInstanceId: string;
    origin?: string;
    isOriginAllowed?: (origin: string, host: string | undefined) => boolean;
    admitOrigin?: (origin: string, method: string, host: string | undefined) => OriginAdmission;
    runtimeVersion?: string;
    collabClients?: () => number;
    currentDiskAckSVs?: () => Record<string, string>;
    currentBranch?: () => string | undefined;
    folderSyncState?: () => KnownFolderSync | undefined;
    editorOpenByteLimit?: number | null;
    legacyConflictRecords?: boolean;
    rebuildBackup?: string;
    setAsideBrainDatabase?: string;
    earlierBrainDatabases?: readonly string[];
    contentTrashRetentionDays?: number;
    brainCapabilities?: ServerInfoBrainCapabilities;
    linkGraph?: boolean;
    agentThreads?: boolean;
    assetSurface?: {
      readonly upload: boolean;
      readonly uploadLimits?: UploadLimits;
    };
    uploadFile?: ImportedFileUpload;
    folderSync?: FolderSyncAdmission;
    unmatchedApi?: (method: string, path: string) => Response | undefined;
    writeAdmission?: WriteAdmission;
    keyedChanges?: KeyedChanges;
  },
) {
  const keyedChanges = identity.keyedChanges ?? createKeyedChanges();
  type Environment = {
    Bindings: RequestPrincipalBindings;
    Variables: { resolution: PrincipalResolution; requestId: string };
  };
  const app = new Hono<Environment>();
  const declaredAccess = (context: Context<Environment>, declaration: BrainActionDeclaration) => {
    const permissions = context.env?.actionAccess;
    return permissions === undefined ? undefined : declaredActionAccess(permissions, declaration);
  };
  let routeLabel = registeredRouteLabel([]);
  const methodsByPath = new Map<string, Set<string>>();
  app.use('/api/*', retiringRouteDeprecation());
  app.use(
    '/api/*',
    brainHttpBoundary({
      routeLabel: (pathname) => routeLabel(pathname),
      origin: identity.origin,
      isOriginAllowed: identity.isOriginAllowed,
      ...(identity.admitOrigin === undefined ? {} : { admitOrigin: identity.admitOrigin }),
    }),
  );
  const writeAdmission = identity.writeAdmission;
  if (writeAdmission !== undefined)
    app.use('/api/*', async (context, next) => {
      if (READ_METHODS.has(context.req.method)) return next();
      if (methodsByPath.get(routeLabel(context.req.path))?.has(context.req.method) !== true)
        return next();
      try {
        await writeAdmission.admit(() => next(), { signal: context.req.raw.signal });
      } catch (error) {
        if (error instanceof BrainOpenRefusal) return brainOpenRefusalProblem(error);
        if (isShuttingDown(error)) return brainShuttingDownProblem(error);
        throw error;
      }
    });
  app.onError((thrown, context) => errorResponse(thrown, context, new URL(context.req.url)));
  async function actionRefusalResponse(
    error: unknown,
    context: Context<Environment>,
    url: URL,
  ): Promise<Response | undefined> {
    if (
      error instanceof CommittedChangeError ||
      error instanceof StrandedAssetRenameRefusal ||
      error instanceof BrainOperationError
    ) {
      const refusal = await actionRefusalResponse(error.cause, context, url);
      if (!refusal) return undefined;
      const extensions: Readonly<Record<string, unknown>> =
        error instanceof BrainOperationError
          ? (error.problem.options?.extensions ?? {})
          : error.extensions;
      return responseWithExtensions(
        refusal,
        extensions,
        () => {
          if (error instanceof StrandedAssetRenameRefusal)
            logStrandedUnreported(error, context.get('requestId'));
          else
            getLogger('http').error(
              {
                event: 'brain-action.partial-result-unreported',
                requestId: context.get('requestId'),
                route: routeLabel(url.pathname),
              },
              'A project action refusal could not carry the partial result',
            );
        },
        {
          title:
            error instanceof BrainOperationError &&
            (extensions.committed === true ||
              (Array.isArray(extensions.strandedDocs) && extensions.strandedDocs.length > 0))
              ? error.problem.title
              : undefined,
        },
      );
    }
    return context.env?.actionRefusal?.(error, { requestId: context.get('requestId') });
  }
  async function errorResponse(
    thrown: unknown,
    context: Context<Environment>,
    url: URL,
  ): Promise<Response> {
    const refusal = await actionRefusalResponse(thrown, context, url);
    if (refusal) return refusal;
    if (thrown instanceof CommittedChangeError) {
      const failure = await errorResponse(thrown.cause, context, url);
      return responseWithExtensions(failure, thrown.extensions, () =>
        getLogger('http').error(
          {
            event: 'committed-change.report-unreported',
            requestId: context.get('requestId'),
            route: routeLabel(url.pathname),
          },
          'A failure after a committed change could not carry the committed report',
        ),
      );
    }
    const error = thrown instanceof StrandedAssetRenameRefusal ? thrown.cause : thrown;

    if (error instanceof BrainOperationError) return domainProblem(error.problem);
    if (error instanceof LinkCandidatesOverCapError)
      return domainProblem(linkCandidatesProblem(error));
    if (error instanceof z.ZodError)
      return problem(
        400,
        'urn:openknowledge:error:invalid-request',
        'Invalid request body.',
        validationProblemOptions(error),
      );
    if (error instanceof URIError)
      return problem(400, 'urn:openknowledge:error:invalid-request', error.message);
    if (isContentScopeRefusal(error))
      return problem(
        403,
        'urn:openknowledge:error:path-escape',
        'Path is outside this server’s content scope.',
        { detail: error.message },
      );
    if (isLinkEscape(error))
      return problem(400, 'urn:openknowledge:error:path-escape', SYMLINK_ESCAPE_REFUSAL);
    const failure = agentWriteProblem(error, url.pathname.slice('/api/'.length));
    if (failure) return domainProblem(failure);
    if (error instanceof NotImplementedError)
      return problem(
        503,
        'urn:openknowledge:error:history-capability-unsupported',
        'This server does not keep version history for this brain.',
        { detail: 'UNSUPPORTED_HISTORY_CAPABILITY' },
      );
    getLogger('http').error(
      {
        requestId: context.get('requestId'),
        route: routeLabel(url.pathname),
        error_kind: classifyOperationError(error),
      },
      'Project request failed',
    );
    return problem(
      500,
      'urn:openknowledge:error:internal',
      url.pathname === '/api/rollback' ? 'Failed to roll back.' : 'Internal server error.',
    );
  }
  app.use('/api/*', async (context, next) => {
    const request = context.req.raw;
    const resolution =
      context.env?.principal ??
      (await identity.resolver.resolve({
        transport: 'http',
        headers: Object.fromEntries(request.headers),
      }));
    if (resolution.outcome === 'refused')
      return problem(401, 'urn:openknowledge:error:identity-refused', 'Credential refused.');
    if (resolution.outcome === 'unavailable')
      return problem(
        503,
        'urn:openknowledge:error:identity-unavailable',
        'Identity verification unavailable.',
      );
    if (!(await identity.admission.admit(request, resolution)))
      return problem(403, 'urn:openknowledge:error:forbidden', 'Project admission denied.');
    const authority = await context.env?.actionAccess?.require('can_view');
    authority?.assertCurrent();
    context.set('resolution', resolution);
    await withBrainActionScope(context.env?.actionAccess, next);
  });
  const getOnly: Handler<Environment> = (context, next) =>
    context.req.method === 'GET'
      ? next()
      : problem(405, 'urn:openknowledge:error:method-not-allowed', 'Method not allowed.', {
          extraHeaders: { Allow: 'GET' },
        });
  app.get(brainServerInfoGetOperation.path, getOnly, async () => {
    const currentBranch = identity.currentBranch?.();
    const folderSync = identity.folderSyncState?.();
    const fileOps = {
      createPage: application.createDocument !== undefined,
      createFolder: application.createFolder !== undefined,
      rename: application.renameDocuments !== undefined,
      delete: application.deleteDocuments !== undefined,
      duplicate: 'duplicatePath' in application && application.duplicatePath !== undefined,
      upload: identity.assetSurface?.upload === true,
      assetRename: application.docRegistry.renameAssetRecord !== undefined,
      assetDelete: application.docRegistry.deleteAssetRecord !== undefined,
      assetDuplicate: application.docRegistry.duplicateAssetRecord !== undefined,
    } satisfies FileOpsCapabilitiesRecord;
    const skillsRevision = await application.skills?.revision().catch(() => undefined);
    return brainJsonResponse(brainServerInfoGetOperation, {
      serverInstanceId: identity.serverInstanceId,
      runtimeProfile: 'store-backed',
      protocolVersion: PROTOCOL_VERSION,
      runtimeVersion: identity.runtimeVersion ?? CLIENT_RUNTIME_VERSION_FALLBACK,
      ...(currentBranch === undefined ? {} : { currentBranch }),
      ...(folderSync === undefined ? {} : { folderSync }),
      historyCapability: application.historyStore.capability,
      storeOwnsDocIdentity: true,
      documentCreation: {
        initialContent: application.createDocumentWithContent !== undefined,
        editorOpenByteLimit: identity.editorOpenByteLimit ?? null,
      },
      fileOps,
      ...(identity.brainCapabilities === undefined
        ? {}
        : { brainCapabilities: identity.brainCapabilities }),
      ...(identity.linkGraph === undefined ? {} : { linkGraph: identity.linkGraph }),
      ...(identity.agentThreads === undefined ? {} : { agentThreads: identity.agentThreads }),
      search: { query: application.searchService !== undefined },
      ...(skillsRevision === undefined ? {} : { skillsRevision }),
      ...(identity.collabClients === undefined ? {} : { collabClients: identity.collabClients() }),
      ...(identity.currentDiskAckSVs === undefined
        ? {}
        : { currentDiskAckSVs: identity.currentDiskAckSVs() }),
      ...(identity.legacyConflictRecords === undefined
        ? {}
        : { legacyConflictRecords: identity.legacyConflictRecords }),
      ...(identity.rebuildBackup === undefined ? {} : { rebuildBackup: identity.rebuildBackup }),
      ...(identity.setAsideBrainDatabase === undefined
        ? {}
        : {
            setAsideBrainDatabase: identity.setAsideBrainDatabase,
            setAsideProjectDatabase: identity.setAsideBrainDatabase,
          }),
      ...(identity.earlierBrainDatabases === undefined
        ? {}
        : {
            earlierBrainDatabases: [...identity.earlierBrainDatabases],
            earlierProjectDatabases: [...identity.earlierBrainDatabases],
          }),
      ...(identity.assetSurface?.uploadLimits === undefined
        ? {}
        : { uploadLimits: identity.assetSurface.uploadLimits }),
      ...(identity.contentTrashRetentionDays === undefined
        ? {}
        : { contentTrash: { retentionDays: identity.contentTrashRetentionDays } }),
      ...(application.docRegistry.catalogTrash?.() === undefined ? {} : { deleteUndo: true }),
    });
  });
  async function prepareWrite(context: Context<Environment>, declaration: BrainActionDeclaration) {
    const request = context.req.raw;
    const resolution = context.get('resolution');
    if (resolution.outcome !== 'resolved')
      return problem(401, 'urn:openknowledge:error:identity-refused', 'Authentication required.');
    const requestId = context.get('requestId');
    const parsed = await validateApiRequest(
      {
        body: {
          required: true,
          content: { 'application/json': { schema: z.record(z.string(), z.unknown()) } },
        },
      },
      request,
      {},
    );
    if (!parsed.success)
      return problemResponse(parsed.problem.status, parsed.problem.type, parsed.problem.title, {
        detail: parsed.problem.detail,
      });
    const body = parsed.value.body;
    const agent = parseAgentBodyFields(body);
    const actor = agent.suppliedWriterId ?? resolution.principal.id;
    const summary = normalizeSummary(body.summary);
    if (summary.kind === 'invalid')
      return problem(400, 'urn:openknowledge:error:invalid-request', 'Summary must be a string.');
    const attribution = {
      actor,
      session: agentWriteSession(agent.rawAgentId),
      summary: summary.kind === 'value' ? summary.value : undefined,
      ...(agent.suppliedWriterId ? { onBehalfOf: resolution.principal.id } : {}),
      writer: bodyAgentWriter(resolvedWriter(resolution, request), agent, body),
    };
    return {
      body,
      agent,
      actor,
      summary,
      attribution,
      requestId,
      actionAccess: declaredAccess(context, declaration),
      displayName: principalDisplayName(resolution.principal),
      headers: request.headers,
      credential: credentialOf(resolution),
    };
  }
  type PreparedWrite = Exclude<Awaited<ReturnType<typeof prepareWrite>>, Response>;
  function writeHandler(
    declaration: BrainActionDeclaration,
    run: (write: PreparedWrite) => Promise<Response>,
  ): Handler<Environment> {
    return async (context) => {
      const write = await prepareWrite(context, declaration);
      return write instanceof Response ? write : run(write);
    };
  }
  const pageWrite = (write: PreparedWrite): PageWrite => ({
    application,
    attribution: write.attribution,
    actionAccess: write.actionAccess,
    writerKey: toBroadcasterKey(write.agent.rawAgentId ?? write.actor),
    requestId: write.requestId,
  });
  const legacyPathRoute: MiddlewareHandler<Environment> = async (context, next) => {
    const resolution = context.get('resolution');
    const refusal = await identity.folderSync?.admitRequest(
      context.req.raw.headers,
      resolution.outcome === 'resolved' ? resolution.principal.id : undefined,
      'legacy-path',
    );
    if (refusal !== undefined) return folderSyncRefusalProblem(refusal);
    await next();
  };
  const pageRoute = <Operation extends JsonSuccessOperation & { readonly path: string }>(
    operation: Operation,
    declaration: BrainActionDeclaration,
    run: (
      write: PageWrite,
      body: Record<string, unknown>,
      prepared: PreparedWrite,
    ) => Promise<unknown>,
    admission: 'any-client' | 'folder-sync-refused' = 'any-client',
    keyed?: string,
  ) => {
    const handler: Handler<Environment> = async (context) => {
      const write = await prepareWrite(context, declaration);
      if (write instanceof Response) return write;
      const respond = async () => {
        const value = await run(pageWrite(write), write.body, write);
        return brainJsonResponse(operation, value).catch((error: unknown) => {
          throw failedAfterChange(error);
        });
      };
      if (keyed === undefined) return respond();
      const resolution = context.get('resolution');
      return keyedHttpChange(
        keyedChanges,
        {
          caller: resolution.outcome === 'resolved' ? resolution.principal.id : 'unresolved',
          operation: keyed,
          body: write.body,
        },
        respond,
      );
    };
    if (admission === 'folder-sync-refused') app.post(operation.path, legacyPathRoute, handler);
    else app.post(operation.path, handler);
  };
  pageRoute(
    brainCreateFolderOperation,
    PAGE_ROUTES.createFolder,
    (write, body) =>
      createBrainFolder(
        write,
        brainCreateFolderOperation.request.body.content['application/json'].schema.parse(body).path,
      ),
    'folder-sync-refused',
    'brains_folders_create',
  );
  pageRoute(
    brainCreatePageOperation,
    PAGE_ROUTES.createPage,
    async (write, body, prepared) => {
      const parsed =
        brainCreatePageOperation.request.body.content['application/json'].schema.parse(body);
      const input = { ...parsed, path: linkedPath(write.application.docRegistry, parsed.path) };
      const boundFolder =
        input.executable === true
          ? await boundFolderIdentityOf(identity.folderSync, prepared.headers, {
              ...prepared.credential,
              effectiveActor: prepared.agent.rawAgentId === undefined ? 'principal' : 'agent',
            })
          : undefined;
      const noteIgnoredBit = (created: { readonly docName: string }) => {
        if (input.executable === true && boundFolder === undefined)
          getLogger('http').info(
            {
              event: 'document.executable.ignored',
              principalId: write.attribution.onBehalfOf ?? write.attribution.actor,
              docName: created.docName,
            },
            'An executable bit sent to create a page without a bound folder identity was ignored',
          );
        return created;
      };
      const mode = boundFolder === undefined ? {} : { boundFolder };
      return noteIgnoredBit(
        await createBrainPage(
          write,
          {
            path: input.path,
            ...(input.content === undefined ? {} : { content: input.content }),
            ...mode,
            ...(prepared.agent.suppliedWriterId === undefined
              ? {}
              : { suppliedWriterId: prepared.agent.suppliedWriterId }),
          },
          identity.uploadFile,
        ),
      );
    },
    'folder-sync-refused',
    'brains_documents_create',
  );
  app.post(
    '/api/agent-undo',
    writeHandler(PAGE_ROUTES.undo, async ({ body, attribution, actionAccess }) => {
      const input = AgentUndoRequestSchema.parse(body);
      const scope = input.scope === 'file' ? 'session' : (input.scope ?? 'last');
      const { docName, undone, detail, outcome, saved, nextStep } = await application.undoDocument(
        {
          docName: input.docName ?? '',
          sessionId: input.connectionId,
          steps: scope === 'session' ? 'all' : scope === 'last' ? 1 : (input.count ?? 0),
        },
        attribution,
        actionAccess,
      );
      return Response.json(
        AgentUndoSuccessSchema.parse({ docName, scope, undone, detail, outcome, saved, nextStep }),
      );
    }),
  );
  pageRoute(
    brainRenamePathOperation,
    PAGE_ROUTES.move,
    (write, body) =>
      moveBrainPath(
        write,
        brainRenamePathOperation.request.body.content['application/json'].schema.parse(body),
      ),
    'folder-sync-refused',
    'brains_folders_move',
  );
  pageRoute(
    brainDeletePathOperation,
    PAGE_ROUTES.delete,
    (write, body) => {
      const request =
        brainDeletePathOperation.request.body.content['application/json'].schema.parse(body);
      return deleteBrainPath(write, {
        kind: request.kind,
        path: request.path,
        ...(request.permanent === true ? { permanent: true } : {}),
      });
    },
    'folder-sync-refused',
    'brains_folders_delete',
  );
  pageRoute(
    brainDuplicatePathOperation,
    PAGE_ROUTES.duplicate,
    (write, body, prepared) => {
      const request =
        brainDuplicatePathOperation.request.body.content['application/json'].schema.parse(body);
      return duplicateBrainPath(write, {
        kind: request.kind,
        path: request.path,
        suppliedWriterId: prepared.agent.suppliedWriterId,
      });
    },
    'folder-sync-refused',
    'brains_folders_duplicate',
  );
  pageRoute(brainRollbackOperation, PAGE_ROUTES.restoreVersion, async (write, body) => {
    const request =
      brainRollbackOperation.request.body.content['application/json'].schema.parse(body);
    const { restoredAt } = await restoreBrainVersion(write, request);
    return { restoredFrom: request.version, timestamp: restoredAt, warnings: [] };
  });

  for (const route of app.routes) {
    if (!ROUTED_METHODS.has(route.method)) continue;
    const methods = methodsByPath.get(route.path) ?? new Set<string>();
    methods.add(route.method);
    methodsByPath.set(route.path, methods);
  }
  routeLabel = registeredRouteLabel(methodsByPath.keys());
  for (const [path, methods] of methodsByPath) {
    app.all(path, () =>
      problem(405, 'urn:openknowledge:error:method-not-allowed', 'Method not allowed.', {
        extraHeaders: { Allow: [...methods].join(', ') },
      }),
    );
  }
  app.all(
    '/api/*',
    (context) =>
      identity.unmatchedApi?.(context.req.method, context.req.path) ??
      problem(
        501,
        'urn:openknowledge:error:feature-disabled',
        'This feature is disabled in the store-backed runtime.',
      ),
  );
  return app;
}
