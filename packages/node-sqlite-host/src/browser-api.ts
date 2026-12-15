import { randomUUID } from 'node:crypto';
import type { LocalIdentity } from '@inkeep/openknowledge-core/config-api';
import { GUARD_REFUSALS, listsLocalGuardRefusal } from '@inkeep/openknowledge-core/public-api';
import { problemType } from '@inkeep/openknowledge-core/schemas/api';
import {
  APP_SHELL_ORIGIN,
  answerUndispatchedPublicApi,
  brainPublicApiBoundary,
  brainPublicApiFamilyOf,
  LOCAL_PIN_PRINCIPAL_SOURCE,
  type LocalBrainIdentity,
  type LocalUploads,
  type PublicApiServedProcedures,
  principalDisplayName,
  type ResolvedPrincipal,
  recordApiProblem,
} from '@inkeep/openknowledge-server';
import type {
  BrainRuntime,
  BrainRuntimeOptions,
  SearchService,
} from '@inkeep/openknowledge-server/brain-runtime';
import {
  type AuthorizedCommentsProviders,
  createAuthorizedCommentsProviders,
} from '@inkeep/openknowledge-server/comments-api';
import { configApiPaths, createConfigApi } from '@inkeep/openknowledge-server/config-api';
import {
  fetchRequestId,
  isPublicApiPath,
  REQUEST_ID_HEADER,
} from '@inkeep/openknowledge-server/public-api-boundary';
import { publicApiErrorEnvelope } from '@inkeep/openknowledge-server/public-api-handler';
import {
  commentDocumentPermissions,
  createCommentsService,
  type NodeBrainDb,
  readPersistedCommentPassages,
} from '@inkeep/openknowledge-sqlite-storage/node-storage';
import type { SlideSourceApi } from '@inkeep/openknowledge-sqlite-storage/slides/source-api';
import { createAgentReplyAnnouncer } from './agent-reply-announcer.ts';
import { APP_ORIGIN_GRANT, APP_ORIGIN_PREFLIGHT } from './app-origin-grant.ts';

const ORIGIN_NOT_ALLOWED = 'Origin not allowed.';

export function publicApiOriginRefusal(
  request: Request,
  detail: string | undefined,
  handler = 'native-api-surface',
): Response {
  const requestId = fetchRequestId(request);
  const refusal = GUARD_REFUSALS['origin-not-allowed'];
  const type = problemType(refusal.problem);
  recordApiProblem(
    {
      type,
      title: ORIGIN_NOT_ALLOWED,
      status: 403,
      instance: `urn:uuid:${randomUUID()}`,
      ...(detail === undefined ? {} : { detail }),
    },
    { handler, requestId },
  );
  const envelope = publicApiErrorEnvelope(
    refusal.code,
    detail === undefined ? ORIGIN_NOT_ALLOWED : `${ORIGIN_NOT_ALLOWED} ${detail}`,
    {
      headers: { [REQUEST_ID_HEADER]: requestId },
      defined: listsLocalGuardRefusal(
        'origin-not-allowed',
        request.method,
        new URL(request.url).pathname,
      ),
    },
  );
  return new Response(envelope.body, { status: envelope.status, headers: envelope.headers });
}

export function createBrowserApi(options: {
  db: NodeBrainDb;
  brainId: string;
  slideSource: SlideSourceApi;
  brainName?: string;
  serverSkillMoves: boolean;
  singleFile: boolean;
  search?: { service: SearchService };
  runtime: BrainRuntime;
  principalResolver: BrainRuntimeOptions['principalResolver'];
  isOriginAllowed?: (origin: string, host: string | undefined) => boolean;
  admitOrigin?: BrainRuntimeOptions['admitApiOrigin'];
  localBrain?: LocalBrainIdentity;
  uploads?: LocalUploads;
  localIdentity?: LocalIdentity;
}): {
  comments: AuthorizedCommentsProviders;
  servedPublicApi: PublicApiServedProcedures;
  publicApi: ReturnType<BrainRuntime['withHostFamilies']>;
  fetch(request: Request): Promise<Response>;
} {
  const originRefusal = (
    request: Request,
    origin: string,
  ): { readonly detail: string | undefined } | undefined => {
    if (options.admitOrigin) {
      const admission = options.admitOrigin(origin, request.method, new URL(request.url).host);
      return admission.admitted ? undefined : { detail: admission.detail };
    }
    const { host, origin: own } = new URL(request.url);
    const allowed = options.isOriginAllowed?.(origin, host) ?? origin === own;
    return allowed ? undefined : { detail: undefined };
  };
  const store = createCommentsService({ db: options.db, workspaceId: options.brainId });
  const comments = createAuthorizedCommentsProviders({
    store,
    readPersistedPassages: (docId, threads) =>
      readPersistedCommentPassages(options.db, options.brainId, docId, threads),
    documents: commentDocumentPermissions({ db: options.db, workspaceId: options.brainId }),
    onMutationCommitted: (audience) =>
      options.runtime.cc1Broadcaster.signal(
        'comments',
        audience.kind === 'principal' ? { principalId: audience.principalId } : undefined,
      ),
    onCommentEvent: createAgentReplyAnnouncer({
      store,
      broadcaster: options.runtime.cc1Broadcaster,
    }),
  });
  const hostFamilies = options.runtime.createPublicApiFamilies(
    {},
    {
      comments: { providers: comments },
      slideSource: options.slideSource,
      ...(options.localBrain === undefined ? {} : { localBrain: options.localBrain }),
      ...(options.uploads === undefined ? {} : { uploads: options.uploads }),
    },
  );
  const commentsPublicApi = hostFamilies.comments;
  const brainPublicApi = hostFamilies.brain;
  const { uploads: uploadsPublicApi, assets: assetsPublicApi } = hostFamilies;
  const resolvedFor = new WeakMap<Request, ResolvedPrincipal>();
  const identityOf = (principal: ResolvedPrincipal): LocalIdentity =>
    options.localIdentity !== undefined &&
    principal.source === LOCAL_PIN_PRINCIPAL_SOURCE &&
    options.localIdentity.id === principal.id
      ? options.localIdentity
      : {
          id: principal.id,
          displayName: principalDisplayName(principal),
          displayEmail: principal.displayEmail ?? '',
          source: 'authenticated',
        };
  const config = createConfigApi({
    config: (request) => {
      const url = new URL(request.url);
      const resolved = resolvedFor.get(request);
      return {
        collabUrl: `${url.origin.replace(/^http/, 'ws')}/collab`,
        previewUrl: null,
        port: Number(url.port) || (url.protocol === 'https:' ? 443 : 80),
        singleFile: options.singleFile,
        runtimeProfile: 'store-backed',
        ...(options.search ? { searchProvider: 'sqlite-fts5' } : {}),
        ...(options.singleFile ? {} : { commentsProvider: 'sqlite-comments-v1' as const }),
        suspendHiddenCollaboration: true,
        ...(options.serverSkillMoves ? { serverSkillMoves: true } : {}),
        projectId: options.brainId,
        ...(options.brainName ? { projectName: options.brainName } : {}),
        ...(resolved === undefined ? {} : { localIdentity: identityOf(resolved) }),
      };
    },
  });
  const publicApi = options.runtime.withHostFamilies({
    ...(commentsPublicApi === undefined ? {} : { comments: commentsPublicApi }),
    ...(brainPublicApi === undefined ? {} : { brain: brainPublicApi }),
    ...(uploadsPublicApi === undefined ? {} : { uploads: uploadsPublicApi }),
    ...(assetsPublicApi === undefined ? {} : { assets: assetsPublicApi }),
    documents: hostFamilies.documents,
  });
  return {
    comments,
    publicApi,
    servedPublicApi: {
      procedures: new Map(
        Object.values(hostFamilies).flatMap((family) =>
          family === undefined ? [] : [...family.procedures],
        ),
      ),
    },
    async fetch(request: Request): Promise<Response> {
      const path = new URL(request.url).pathname;
      if (request.headers.get('origin') !== APP_SHELL_ORIGIN || !isAppOriginGrantedPath(path))
        return dispatch(request, path);
      if (request.method === 'OPTIONS') return appOriginPreflight();
      return withAppOriginCors(await dispatch(request, path));
    },
  };

  async function dispatch(request: Request, path: string): Promise<Response> {
    const origin = request.headers.get('origin');
    const refusal = origin === null ? undefined : originRefusal(request, origin);
    if (refusal !== undefined)
      return isPublicApiPath(path)
        ? answerUndispatchedPublicApi(
            request,
            (identified) => publicApiOriginRefusal(identified, refusal.detail),
            publicApi.servedPublicApi,
          )
        : new Response('Origin not allowed', { status: 403 });
    if (configApiPaths.some((candidate) => candidate === path)) {
      const resolution = await options.principalResolver.resolve({
        transport: 'http',
        headers: Object.fromEntries(request.headers),
      });
      if (resolution.outcome !== 'resolved')
        return new Response('Identity required', { status: 403 });
      resolvedFor.set(request, resolution.principal);
      return config.fetch(request);
    }
    if (commentsPublicApi && brainPublicApiFamilyOf(path) === 'comments')
      return brainPublicApiBoundary(request, commentsPublicApi);
    if (brainPublicApi && brainPublicApiFamilyOf(path) === 'brain')
      return brainPublicApiBoundary(request, brainPublicApi);
    const family = brainPublicApiFamilyOf(path);
    if (family === 'uploads' || family === 'assets' || family === 'documents')
      return publicApi.httpApi(request);
    return options.runtime.httpApi(request);
  }
}

const APP_ORIGIN_GRANTED_API_PATHS: ReadonlySet<string> = new Set(configApiPaths);

export function isAppOriginGrantedPath(path: string): boolean {
  return isPublicApiPath(path) || APP_ORIGIN_GRANTED_API_PATHS.has(path);
}

function appOriginPreflight(): Response {
  return new Response(null, { status: 204, headers: { ...APP_ORIGIN_PREFLIGHT, Vary: 'Origin' } });
}

function withAppOriginCors(response: Response): Response {
  const granted = new Response(response.body, response);
  for (const [name, value] of Object.entries(APP_ORIGIN_GRANT)) granted.headers.set(name, value);
  if (!granted.headers.get('vary')?.includes('Origin')) granted.headers.append('Vary', 'Origin');
  return granted;
}
