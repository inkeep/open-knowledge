import { once } from 'node:events';
import { createServer, IncomingMessage, type Server, ServerResponse } from 'node:http';
import type { Socket } from 'node:net';
import type { Duplex } from 'node:stream';
import { getRequestListener } from '@hono/node-server';
import {
  BRAIN_ID_HEADER,
  BRAIN_ID_QUERY_PARAM,
  BRAIN_MISMATCH_PROBLEM_TYPE,
  BRAIN_MISMATCH_STATUS,
  GUARD_REFUSALS,
} from '@inkeep/openknowledge-core/public-api';
import { errorAnswer } from '@inkeep/openknowledge-core/public-api/error-answer';
import { problemType } from '@inkeep/openknowledge-core/schemas/api';
import {
  type AcpThreadManager,
  type AdmitPageOrigin,
  ATTACH_PROBE_ROUTE,
  admitRequestSurface,
  answerUndispatchedPublicApi,
  brainPublicApiFamilyOf,
  COLLAB_UPGRADE_ROUTES,
  createCollaborationHost,
  createPublicApiDocs,
  errorResponse,
  getLogger,
  HOST_NOT_ADMITTED_REMEDIATION,
  isHostAdmitted,
  isOpaqueOrigin,
  isPeerAdmitted,
  PUBLIC_API_CORS_EXPOSE_HEADERS,
  PUBLIC_API_DOC_PATHS,
  type PublicApiRouteLabels,
  problemResponse,
  publicApiRouteNotFound,
  recordApiProblem,
  recordRefusedPublicApiAccess,
  rememberRequestId,
  resolveRequestId,
  respondForbidden,
  ServerShuttingDownError,
  type SurfaceAdmissionCaller,
  stampedRequestId,
  tripsForwardedHeaderTripwire,
  writeErrorAnswer,
} from '@inkeep/openknowledge-server';
import { BRAIN_MCP_PATH } from '@inkeep/openknowledge-server/brain-mcp';
import {
  fetchRequestId,
  isPublicApiPath,
  REQUEST_ID_HEADER,
} from '@inkeep/openknowledge-server/public-api-boundary';
import { publicApiErrorEnvelope } from '@inkeep/openknowledge-server/public-api-handler';
import {
  answerAppOriginPreflight,
  fromAppOrigin,
  grantAppOrigin,
  withdrawAppOriginGrant,
} from './app-origin-grant.ts';
import type { RunningNodeBrain } from './boot.ts';
import { publicApiOriginRefusal } from './browser-api.ts';
import { localOriginRules } from './local-admission.ts';
import type { HostLocalApi } from './local-api.ts';
import {
  answerServerStopping,
  boundShutdown,
  closeHttpServer,
  isBrainApiRead,
  SHUTDOWN_TIMEOUT_MS,
  serverStoppingAnswer,
  trackHttpConnections,
} from './shutdown.ts';

const PUBLIC_API_DOC_ROUTES: ReadonlySet<string> = new Set(PUBLIC_API_DOC_PATHS);
const COLLAB_ROUTES: ReadonlySet<string> = new Set([...COLLAB_UPGRADE_ROUTES, ATTACH_PROBE_ROUTE]);
const MCP_PATHS: ReadonlySet<string> = new Set(['/mcp', BRAIN_MCP_PATH]);
const BRAIN_MISMATCH_TITLE = 'This server serves another brain.';
const BRAIN_MISMATCH_DETAIL = 'The request names a different brain from this server. Nothing ran.';

function requestNamesAnotherBrain(request: IncomingMessage, brainId: string): boolean {
  const header = request.headers[BRAIN_ID_HEADER];
  const query = new URLSearchParams(request.url?.split('?').slice(1).join('?'));
  const names = [
    ...(Array.isArray(header) ? header : [header]),
    ...query.getAll(BRAIN_ID_QUERY_PARAM),
  ];
  return names.some((name) => name !== undefined && name !== '' && name !== brainId);
}

export function isCollabUpgradePath(path: string | undefined): boolean {
  return path !== undefined && COLLAB_ROUTES.has(path);
}

export interface NativeApiPath {
  readonly publicApi: boolean;
  readonly docs: boolean;
  readonly local: boolean;
  readonly unknownPublicApi: boolean;
}

export function nativeApiPathOf(
  path: string,
  ownsLocal: (path: string) => boolean,
): NativeApiPath | undefined {
  const publicApi = brainPublicApiFamilyOf(path) !== undefined;
  const docs = PUBLIC_API_DOC_ROUTES.has(path);
  const local = ownsLocal(path);
  const unknownPublicApi = path.startsWith('/v1/') && !publicApi && !docs && !local;
  if (
    !path.startsWith('/api/') &&
    !MCP_PATHS.has(path) &&
    !publicApi &&
    !docs &&
    !local &&
    !unknownPublicApi
  )
    return undefined;
  return { publicApi, docs, local, unknownPublicApi };
}

export function admitsNativeIngress(request: IncomingMessage): boolean {
  return (
    !tripsForwardedHeaderTripwire(request) &&
    isHostAdmitted(request.headers.host) &&
    isPeerAdmitted(request.socket.remoteAddress)
  );
}

export function refuseNativeIngress(
  request: IncomingMessage,
  response: ServerResponse,
  log: ReturnType<typeof getLogger>,
  handler: string,
  surface: SurfaceAdmissionCaller,
  routes?: PublicApiRouteLabels,
): void {
  const started = Date.now();
  response.setHeader('connection', 'close');
  if (!isPeerAdmitted(request.socket.remoteAddress))
    respondForbidden(request, response, 'loopback-required', 'Loopback required.', { handler });
  else if (admitRequestSurface(request, response, surface, log))
    respondForbidden(request, response, 'host-not-allowed', 'Host header not allowed.', {
      handler,
      detail: HOST_NOT_ADMITTED_REMEDIATION,
    });
  recordRefusedPublicApiAccess(request, response, { started, routes });
}

function identifyRefusedPublicApi(
  request: IncomingMessage,
  response: ServerResponse,
  routes: PublicApiRouteLabels,
): string {
  const started = Date.now();
  const requestId = resolveRequestId(request);
  rememberRequestId(request, requestId);
  response.once('close', () =>
    recordRefusedPublicApiAccess(request, response, { started, routes }),
  );
  return requestId;
}

export function opaqueMcpOriginRefusal(
  request: Request,
  admitApiOrigin: AdmitPageOrigin,
): Response | undefined {
  const path = new URL(request.url).pathname;
  const origin = request.headers.get('origin');
  if (!MCP_PATHS.has(path) || origin === null || !isOpaqueOrigin(origin)) return undefined;
  const admission = admitApiOrigin(origin, request.method, new URL(request.url).host);
  if (admission.admitted) return undefined;
  return problemResponse(403, 'urn:openknowledge:error:invalid-origin', 'Origin not allowed.', {
    detail: admission.detail,
    requestId: fetchRequestId(request),
    onProblem: (problem, requestId) =>
      recordApiProblem(problem, {
        handler: path === BRAIN_MCP_PATH ? 'brain-mcp' : 'mcp',
        requestId,
      }),
  });
}

export function createPublicApiDocsListener(admitApiOrigin: AdmitPageOrigin) {
  const docsApp = createPublicApiDocs();
  return getRequestListener(async (request) => {
    const origin = request.headers.get('origin');
    const admission =
      origin === null
        ? undefined
        : admitApiOrigin(origin, request.method, new URL(request.url).host);
    const response = await answerUndispatchedPublicApi(request, (identified) =>
      admission === undefined || admission.admitted
        ? docsApp.fetch(identified)
        : publicApiOriginRefusal(identified, admission.detail),
    );
    response.headers.append('Vary', 'Origin');
    return response;
  });
}

export const REFUSED_BODY_DRAIN_BYTES = 16 * 1024 * 1024;
export const REFUSED_BODY_DRAIN_MS = 2_000;

type DrainStop = 'byte-limit' | 'deadline';
type DrainOutcome = DrainStop | 'body-end' | 'peer-ended' | 'error';
type Drained<Outcome extends DrainOutcome> = { outcome: Outcome; discardedBytes: number };

function isDrainStop(outcome: DrainOutcome): outcome is DrainStop {
  return outcome === 'byte-limit' || outcome === 'deadline';
}

const absorbRefusedSocketError = () => undefined;

function untilDeadline(deadlineAt: number): { raced: Promise<void>; release: () => void } {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const release = () => {
    if (timer !== undefined) clearTimeout(timer);
    timer = undefined;
  };
  const raced = new Promise<void>((resolve) => {
    timer = setTimeout(resolve, Math.max(0, deadlineAt - Date.now()));
  });
  return { raced, release };
}

function discardUnreadBody(
  incoming: IncomingMessage,
  allowance: number,
  deadlineAt: number,
): Promise<Drained<DrainOutcome>> {
  if (incoming.destroyed) return Promise.resolve({ outcome: 'peer-ended', discardedBytes: 0 });
  if (incoming.complete) return Promise.resolve({ outcome: 'body-end', discardedBytes: 0 });
  return new Promise((resolve) => {
    let discarded = 0;
    const settle = (outcome: DrainOutcome) => {
      clearTimeout(deadline);
      incoming.off('data', discard);
      incoming.off('end', onEnd);
      incoming.off('close', onClose);
      incoming.off('error', onError);
      if (isDrainStop(outcome)) incoming.pause();
      resolve({ outcome, discardedBytes: discarded });
    };
    const discard = (chunk: Buffer) => {
      for (const listener of incoming.listeners('data'))
        if (listener !== discard) incoming.off('data', listener as (chunk: Buffer) => void);
      discarded += chunk.byteLength;
      if (discarded > allowance) settle('byte-limit');
      else incoming.resume();
    };
    const onEnd = () => settle('body-end');
    const onClose = () => settle('peer-ended');
    const onError = () => settle('error');
    const deadline = setTimeout(() => settle('deadline'), Math.max(0, deadlineAt - Date.now()));
    incoming.on('data', discard);
    incoming.once('end', onEnd);
    incoming.once('close', onClose);
    incoming.once('error', onError);
    incoming.resume();
  });
}

function lingeringDiscard(
  socket: Socket,
  allowance: number,
  deadlineAt: number,
): Promise<Drained<DrainStop | 'peer-ended'>> {
  if (socket.destroyed) return Promise.resolve({ outcome: 'peer-ended', discardedBytes: 0 });
  return new Promise((resolve) => {
    let discarded = 0;
    const { raced, release } = untilDeadline(deadlineAt);
    const finish = (outcome: DrainStop | 'peer-ended') => {
      socket.off('data', discard);
      socket.off('close', onEnded);
      socket.off('end', onEnded);
      release();
      socket.pause();
      resolve({ outcome, discardedBytes: discarded });
    };
    const discard = (chunk: Buffer) => {
      discarded += chunk.length;
      if (discarded > allowance) finish('byte-limit');
    };
    const onEnded = () => finish('peer-ended');
    void raced.then(() => finish('deadline'));
    socket.once('close', onEnded);
    socket.once('end', onEnded);
    socket.on('data', discard);
    socket.resume();
  });
}

async function closingRefusal(
  response: Response,
  incoming: IncomingMessage,
  outgoing: ServerResponse,
  log: ReturnType<typeof getLogger>,
  peersCompleted: () => Promise<void>,
): Promise<Response> {
  outgoing.shouldKeepAlive = false;
  const deadlineAt = Date.now() + REFUSED_BODY_DRAIN_MS;
  const body = new Uint8Array(await response.arrayBuffer());
  const headers = new Headers(response.headers);
  headers.set('content-length', String(body.byteLength));
  const record = (reason: DrainStop, discardedBytes: number) =>
    log.info(
      { reason, discardedBytes, status: response.status },
      'Node brain stopped draining a refused request body',
    );
  const drain = discardUnreadBody(incoming, REFUSED_BODY_DRAIN_BYTES, deadlineAt).then(
    (drained) => {
      if (isDrainStop(drained.outcome)) record(drained.outcome, drained.discardedBytes);
      return drained;
    },
  );
  let sent = false;
  return new Response(
    new ReadableStream<Uint8Array>({
      async pull(controller) {
        if (!sent) {
          sent = true;
          controller.enqueue(body);
          return;
        }
        const drained = await drain;
        {
          const { raced, release } = untilDeadline(deadlineAt);
          try {
            await Promise.race([peersCompleted(), raced]);
          } finally {
            release();
          }
        }
        const allowance = REFUSED_BODY_DRAIN_BYTES - drained.discardedBytes;
        if (drained.outcome === 'body-end' && allowance > 0) {
          const linger = await lingeringDiscard(incoming.socket, allowance, deadlineAt);
          if (linger.outcome === 'byte-limit')
            record(linger.outcome, drained.discardedBytes + linger.discardedBytes);
        }
        controller.close();
      },
    }),
    { status: response.status, statusText: response.statusText, headers },
  );
}

function connectionRequestOf(request: IncomingMessage): Request {
  const headers = new Headers();
  for (const [name, values] of Object.entries(request.headers)) {
    if (Array.isArray(values)) for (const value of values) headers.append(name, value);
    else if (values !== undefined) headers.set(name, values);
  }
  return new Request(new URL(request.url ?? '/collab', `http://${request.headers.host}`), {
    headers,
  });
}

export function attachNodeBrain(
  server: Server,
  brain: RunningNodeBrain,
  options: {
    timeoutMs?: number;
    acpThreadManager?: AcpThreadManager | null;
    keepaliveGraceMs?: number;
    localApi?: Pick<HostLocalApi, 'owns' | 'handle' | 'routeLabel'>;
  } = {},
) {
  const { timeoutMs = SHUTDOWN_TIMEOUT_MS, localApi } = options;
  const log = getLogger('node-brain');
  let stopping = false;
  const shutdown = new AbortController();
  const closing = new WeakSet<Duplex>();
  const earlier = new WeakMap<Socket, Promise<void>>();
  const peersOf = new WeakMap<Socket, Promise<void>[]>();
  const turns = new WeakMap<IncomingMessage, { decided: () => void; done: Promise<void> }>();
  const closeAware = (honoListener: ReturnType<typeof getRequestListener>) => {
    const run = (request: IncomingMessage, response: ServerResponse): Promise<void> => {
      const socket = request.socket;
      const { promise: decided, resolve: decisionResolve } = Promise.withResolvers<void>();
      const { promise: done, resolve: doneResolve } = Promise.withResolvers<void>();
      turns.set(request, { decided: decisionResolve, done });
      const peers = peersOf.get(socket) ?? [];
      peers.push(done);
      peersOf.set(socket, peers);
      const settleDone = () => {
        doneResolve();
        const held = peersOf.get(socket);
        if (held === undefined) return;
        const index = held.indexOf(done);
        if (index !== -1) held.splice(index, 1);
      };
      const turn = (earlier.get(socket) ?? Promise.resolve()).then(() => {
        if (closing.has(socket)) {
          request.resume();
          decisionResolve();
          settleDone();
          return;
        }
        const handled = honoListener(request, response);
        void handled.then(
          () => {
            decisionResolve();
            settleDone();
          },
          () => {
            decisionResolve();
            settleDone();
          },
        );
      });
      earlier.set(
        socket,
        turn.then(() => decided),
      );
      return turn;
    };
    return run;
  };
  const deliver = (
    response: Response,
    incoming: unknown,
    outgoing: unknown,
  ): Response | Promise<Response> => {
    if (
      response.status < 400 ||
      !(incoming instanceof IncomingMessage) ||
      incoming.complete ||
      !(outgoing instanceof ServerResponse)
    )
      return response;
    closing.add(incoming.socket);
    incoming.socket.on('error', absorbRefusedSocketError);
    const turn = turns.get(incoming);
    turn?.decided();
    const own = turn?.done;
    return closingRefusal(response, incoming, outgoing, log, async () => {
      const peers = (peersOf.get(incoming.socket) ?? []).filter((peer) => peer !== own);
      await Promise.all(peers);
    });
  };
  const answerBeforeReadingBody = (
    request: IncomingMessage,
    response: ServerResponse,
    answer: Response,
  ): void =>
    void closeAware(getRequestListener(() => deliver(answer, request, response)))(
      request,
      response,
    );
  const origins = localOriginRules();
  const refuseMismatchedBrain = (
    request: IncomingMessage,
    response: ServerResponse,
    brainId: string,
  ): boolean => {
    if (!requestNamesAnotherBrain(request, brainId)) return false;
    const headers = new Headers({ connection: 'close' });
    const origin = request.headers.origin;
    if (origin !== undefined) {
      const admission = origins.admitApiOrigin(origin, request.method, request.headers.host);
      if (admission.admitted && admission.corsGrant) {
        headers.set('Access-Control-Allow-Origin', origin);
        headers.set('Vary', 'Origin');
      }
    }
    const path = request.url?.split('?')[0] ?? '';
    if (!isPublicApiPath(path)) {
      const requestId = stampedRequestId(request);
      headers.set(REQUEST_ID_HEADER, requestId);
      answerBeforeReadingBody(
        request,
        response,
        problemResponse(BRAIN_MISMATCH_STATUS, BRAIN_MISMATCH_PROBLEM_TYPE, BRAIN_MISMATCH_TITLE, {
          detail: BRAIN_MISMATCH_DETAIL,
          headers,
          onProblem: (problem) =>
            recordApiProblem(problem, { handler: 'brain-identity', requestId }),
        }),
      );
      return true;
    }
    const routes = localApi?.owns(path) === true ? localApi : brain.publicApiRoutes;
    const requestId = identifyRefusedPublicApi(request, response, routes);
    headers.set(REQUEST_ID_HEADER, requestId);
    if (headers.has('Access-Control-Allow-Origin')) {
      headers.set('Access-Control-Expose-Headers', PUBLIC_API_CORS_EXPOSE_HEADERS);
    }
    const refusal = GUARD_REFUSALS['brain-mismatch'];
    const type = problemType(refusal.problem);
    recordApiProblem(
      {
        type,
        title: BRAIN_MISMATCH_TITLE,
        status: BRAIN_MISMATCH_STATUS,
        detail: BRAIN_MISMATCH_DETAIL,
      },
      { handler: 'brain-identity', requestId },
    );
    const envelope = publicApiErrorEnvelope(
      refusal.code,
      `${BRAIN_MISMATCH_TITLE} ${BRAIN_MISMATCH_DETAIL}`,
      { headers },
    );
    answerBeforeReadingBody(
      request,
      response,
      new Response(envelope.body, { status: envelope.status, headers: envelope.headers }),
    );
    return true;
  };
  const listener = closeAware(
    getRequestListener(async (request, { incoming, outgoing }) => {
      const path = new URL(request.url).pathname;
      const response =
        opaqueMcpOriginRefusal(request, origins.admitApiOrigin) ??
        (await brain.fetch(
          new Request(request, {
            signal:
              MCP_PATHS.has(path) || isBrainApiRead(request.method, path)
                ? AbortSignal.any([request.signal, shutdown.signal])
                : request.signal,
          }),
        ));
      return deliver(response, incoming, outgoing);
    }),
  );
  const routeNotFound = closeAware(
    getRequestListener((request) =>
      answerUndispatchedPublicApi(request, () => publicApiRouteNotFound()),
    ),
  );
  const docs = createPublicApiDocsListener(origins.admitApiOrigin);
  const serveContent = (request: IncomingMessage, response: ServerResponse, next: () => void) => {
    const assets = brain.assets;
    if (stopping || !assets) return next();
    if (!admitsNativeIngress(request))
      return refuseNativeIngress(request, response, log, 'content-asset-gate', 'mcp-mount');
    const granted = fromAppOrigin(request);
    if (granted) grantAppOrigin(response);
    try {
      assets.serveContent(request, response, () => {
        if (granted) withdrawAppOriginGrant(response);
        next();
      });
    } catch (error) {
      if (response.headersSent) {
        log.error(
          { err: error, handler: 'content-asset' },
          'Content response failed after it started',
        );
        response.destroy();
        return;
      }
      errorResponse(response, 500, 'urn:openknowledge:error:internal', 'Internal server error.', {
        handler: 'content-asset',
        cause: error,
        extraHeaders: { connection: 'close' },
      });
    }
  };
  const holdsClosingRefusal = (socket: Duplex) => closing.has(socket);
  const consumedByClosingRefusal = (request: IncomingMessage) => {
    if (!closing.has(request.socket)) return false;
    request.resume();
    return true;
  };
  const middleware = (request: IncomingMessage, response: ServerResponse, next: () => void) => {
    if (consumedByClosingRefusal(request)) return;
    if (refuseMismatchedBrain(request, response, brain.brainId)) return;
    const path = request.url?.split('?')[0] ?? '';
    const native = nativeApiPathOf(path, (owned) => localApi?.owns(owned) === true);
    if (native === undefined) return next();
    const { publicApi, docs: publicApiDocs, local, unknownPublicApi } = native;
    const assets = brain.assets;
    const assetHandler = assets?.handlerFor(request);
    if (stopping || !admitsNativeIngress(request)) {
      if (stopping && assetHandler === undefined) {
        if (isPublicApiPath(path)) {
          const answer = serverStoppingAnswer(
            identifyRefusedPublicApi(
              request,
              response,
              local && localApi !== undefined ? localApi : brain.publicApiRoutes,
            ),
          );
          response.writeHead(answer.status, { ...answer.headers, connection: 'close' });
          response.end(answer.body);
        } else {
          response.writeHead(503, { connection: 'close' });
          response.end();
        }
        return;
      }
      if (stopping && assetHandler !== undefined) answerServerStopping(response, assetHandler);
      else
        refuseNativeIngress(
          request,
          response,
          log,
          assetHandler ?? 'native-api-surface',
          'native-api-surface',
          local ? localApi : publicApi ? brain.publicApiRoutes : undefined,
        );
      return;
    }
    if (publicApiDocs) return void closeAware(docs)(request, response);
    const origin = request.headers.origin;
    if (assetHandler !== undefined && origin !== undefined) {
      const admission = origins.admitApiOrigin(
        origin,
        request.method ?? 'GET',
        request.headers.host,
      );
      if (!admission.admitted) {
        if (isPublicApiPath(path)) {
          const requestId = identifyRefusedPublicApi(request, response, brain.publicApiRoutes);
          void closeAware(
            getRequestListener((refused) => {
              refused.headers.set(REQUEST_ID_HEADER, requestId);
              return deliver(
                publicApiOriginRefusal(refused, admission.detail, assetHandler),
                request,
                response,
              );
            }),
          )(request, response);
        } else
          answerBeforeReadingBody(
            request,
            response,
            problemResponse(403, 'urn:openknowledge:error:invalid-origin', 'Origin not allowed.', {
              detail: admission.detail,
              headers: { connection: 'close' },
              requestId: stampedRequestId(request),
              onProblem: (problem, requestId) =>
                recordApiProblem(problem, { handler: assetHandler, requestId }),
            }),
          );
        return;
      }
    }
    if (assetHandler !== undefined && fromAppOrigin(request)) {
      if (request.method === 'OPTIONS') return answerAppOriginPreflight(response);
      grantAppOrigin(response);
    }
    if (local) response.setHeader('Vary', 'Origin');
    const routes = async (): Promise<boolean> =>
      (local && localApi !== undefined && (await localApi.handle(request, response))) ||
      (assets !== undefined && (await assets.handle(request, response)));
    void routes().then(
      (handled) => {
        if (!handled) void (unknownPublicApi ? routeNotFound : listener)(request, response);
      },
      (error: unknown) => {
        const handler = assetHandler ?? 'local-api';
        if (response.headersSent) {
          log.error({ err: error, handler }, 'Host route response failed after it started');
          response.destroy();
          return;
        }
        writeErrorAnswer(
          response,
          errorAnswer('INTERNAL_SERVER_ERROR', {
            data: { type: 'internal' },
            message: 'Internal server error.',
            headers: { connection: 'close' },
          }),
          {
            handler,
            type: 'urn:openknowledge:error:internal',
            title: 'Internal server error.',
            cause: error,
          },
        );
      },
    );
  };
  const collaboration = createCollaborationHost({
    hocuspocus: brain.runtime.hocuspocus,
    log,
    sessionManager: brain.runtime.application.sessionManager,
    agentPresenceBroadcaster: brain.runtime.agentPresence,
    acpThreadManager: options.acpThreadManager ?? null,
    toConnectionRequest: connectionRequestOf,
    keepaliveCleanup: 'recorded',
    ...(options.keepaliveGraceMs === undefined
      ? {}
      : { keepaliveGraceMs: options.keepaliveGraceMs }),
  });
  const upgrade = (request: IncomingMessage, socket: Duplex, head: Buffer) => {
    if (!isCollabUpgradePath(request.url?.split('?')[0])) return;
    if (socket.destroyed || holdsClosingRefusal(socket)) return;
    if (requestNamesAnotherBrain(request, brain.brainId)) {
      log.warn(
        {
          url: request.url,
          refusal: 'brain-mismatch',
          type: BRAIN_MISMATCH_PROBLEM_TYPE,
          host: request.headers.host,
          origin: request.headers.origin,
          remoteAddress: request.socket.remoteAddress,
        },
        `[collab] ${request.url?.split('?')[0]} upgrade refused`,
      );
      socket.on('error', absorbRefusedSocketError);
      socket.end(
        `HTTP/1.1 ${BRAIN_MISMATCH_STATUS} Misdirected Request\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`,
        () => socket.destroy(),
      );
      return;
    }
    if (stopping) {
      socket.destroy();
      return;
    }
    collaboration.handleUpgrade(request, socket, head);
  };
  server.on('upgrade', upgrade);
  let closePromise: Promise<void> | undefined;
  return {
    middleware,
    refuseMismatchedBrain,
    consumedByClosingRefusal,
    holdsClosingRefusal,
    serveContent,
    close() {
      closePromise ??= (async () => {
        stopping = true;
        shutdown.abort(new ServerShuttingDownError());
        server.off('upgrade', upgrade);
        let failure: { readonly error: unknown } | undefined;
        try {
          await boundShutdown(collaboration.shutdown(), 'Collaboration shutdown', timeoutMs);
        } catch (error) {
          failure = { error };
        }
        for (const socket of collaboration.wss.clients) socket.terminate();
        try {
          await boundShutdown(
            new Promise<void>((resolve, reject) =>
              collaboration.wss.close((error) => (error ? reject(error) : resolve())),
            ),
            'WebSocket listener shutdown',
            timeoutMs,
          );
        } catch (error) {
          failure ??= { error };
        }
        if (failure) throw failure.error;
      })();
      return closePromise;
    },
  };
}

export async function listenNodeBrain(
  brain: RunningNodeBrain,
  port = 0,
  timeoutMs = SHUTDOWN_TIMEOUT_MS,
) {
  const server = createServer();
  trackHttpConnections(server);
  let closePromise: Promise<void> | undefined;
  const attachment = attachNodeBrain(server, brain, { timeoutMs });
  server.on('upgrade', (request, socket) => {
    if (
      closePromise !== undefined ||
      (!isCollabUpgradePath(request.url?.split('?')[0]) && !attachment.holdsClosingRefusal(socket))
    )
      socket.destroy();
  });
  server.on('request', (request, response) => {
    attachment.middleware(request, response, () =>
      attachment.serveContent(request, response, () => {
        response.writeHead(404);
        response.end();
      }),
    );
  });
  server.requestTimeout = 30_000;
  server.headersTimeout = 10_000;
  server.listen(port, '127.0.0.1');
  try {
    await once(server, 'listening');
  } catch (error) {
    await attachment.close();
    throw error;
  }
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('Expected a TCP listener');
  return {
    url: `http://127.0.0.1:${address.port}`,
    close() {
      closePromise ??= (async () => {
        const closed = closeHttpServer(server, timeoutMs);
        const results = await Promise.allSettled([closed, attachment.close()]);
        const errors = results.flatMap((result) =>
          result.status === 'rejected' ? [result.reason] : [],
        );
        if (errors.length) throw new AggregateError(errors, 'Node listener shutdown failed');
      })();
      return closePromise;
    },
  };
}
