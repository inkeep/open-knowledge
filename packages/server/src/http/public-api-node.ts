import type { IncomingMessage, ServerResponse } from 'node:http';
import { getRequestListener, type Http2Bindings, type HttpBindings } from '@hono/node-server';
import {
  assetDownloadPath,
  assetDownloadRoute,
} from '@inkeep/openknowledge-core/public-api/brain-routes';
import { Hono } from 'hono';
import type { PinoLogger } from '../logger.ts';
import {
  isPublicApiPath,
  newPublicApiFailureInstance,
  publicApiFailureRecord,
  publicApiRefusalResponse,
  publicApiRouteNotFound,
} from '../public-api/handler.ts';
import {
  dispatchedRouteLabel,
  type PublicApiFetch,
  type PublicApiHost,
  type PublicApiRouteLabels,
  UNMATCHED_PUBLIC_API_ROUTE,
} from '../public-api/host.ts';
import { getLogger } from '../runtime-logger.ts';
import { applyApiRequestBoundary } from './api-boundary.ts';
import { PUBLIC_API_CORS_ALLOW_METHODS } from './api-cors.ts';
import { withApiRequestTelemetry } from './api-telemetry.ts';
import { recordApiAccess } from './brain-http-boundary.ts';
import { admitRequestSurface } from './http-app.ts';
import { getRequestId, withForwardedRequestId } from './request-id.ts';

export interface PublicApiNodeHandlerOptions {
  log: PinoLogger;
  ephemeral?: boolean;
  projectPublicApi?: PublicApiFetch;
}

export type LocalPublicApi = (request: Request) => Promise<Response>;

const READ_METHODS: ReadonlySet<string> = new Set(['GET', 'HEAD', 'OPTIONS']);

export function createPublicApiFetch(
  { app }: PublicApiHost,
  opts: Pick<PublicApiNodeHandlerOptions, 'log' | 'projectPublicApi'>,
): (request: Request, env?: HttpBindings | Http2Bindings) => Promise<Response> {
  const brainPublicApi = opts.projectPublicApi;
  return async (request, env) => {
    if (brainPublicApi === undefined) return app.fetch(request, env);
    let brainResponse: Response | null;
    try {
      brainResponse = await brainPublicApi(request);
    } catch (cause) {
      const instance = newPublicApiFailureInstance();
      opts.log.error(
        publicApiFailureRecord({
          procedure: undefined,
          code: 'INTERNAL_SERVER_ERROR',
          status: 500,
          cause,
          context: { request },
          instance,
        }),
        'project public API request failed',
      );
      return publicApiRefusalResponse('INTERNAL_SERVER_ERROR', undefined, { instance });
    }
    return brainResponse ?? app.fetch(request, env);
  };
}

function dispatchedPathRoute(
  routeLabel: (method: string, path: string) => Promise<string>,
  method: string,
  path: string,
): Promise<string> {
  const dispatchedPath = URL.parse(`http://localhost${path}`)?.pathname;
  return dispatchedPath === undefined
    ? Promise.resolve(UNMATCHED_PUBLIC_API_ROUTE)
    : routeLabel(method, dispatchedPath);
}

const ASSET_DOWNLOAD_ROUTE_LABELS: PublicApiRouteLabels = {
  routeLabel: async (_method, pathname) => {
    const route = assetDownloadRoute('GET', pathname);
    return route === undefined ? undefined : assetDownloadPath(route.form);
  },
};

export function recordRefusedPublicApiAccess(
  request: IncomingMessage,
  response: ServerResponse,
  refusal: { readonly started: number; readonly routes?: PublicApiRouteLabels },
): void {
  const path = request.url?.split('?')[0];
  const requestId = getRequestId(request);
  if (path === undefined || requestId === undefined || !isPublicApiPath(path)) return;
  const method = request.method ?? 'GET';
  const status = response.statusCode;
  const record = (route: string) =>
    recordApiAccess({ requestId, method, route, status, started: refusal.started });
  void dispatchedPathRoute(
    dispatchedRouteLabel(ASSET_DOWNLOAD_ROUTE_LABELS, refusal.routes),
    method,
    path,
  ).then(record, (error: unknown) => {
    getLogger('http').error(
      { err: error, requestId },
      'A refused public API request could not be given its route',
    );
    record(UNMATCHED_PUBLIC_API_ROUTE);
  });
}

export function createPublicApiNodeHandler(
  host: PublicApiHost,
  opts: PublicApiNodeHandlerOptions,
): (request: IncomingMessage, response: ServerResponse) => Promise<boolean> {
  const listener = getRequestListener(withForwardedRequestId(createPublicApiFetch(host, opts)), {
    overrideGlobalObjects: false,
  });
  const routeLabel = dispatchedRouteLabel(opts.projectPublicApi, host);
  return async (request, response) => {
    const path = request.url?.split('?')[0];
    if (path === undefined || !isPublicApiPath(path)) return false;
    if (!admitRequestSurface(request, response, 'native-api-surface', opts.log)) return true;
    const method = request.method ?? 'GET';
    const route = await dispatchedPathRoute(routeLabel, method, path);
    const boundary = applyApiRequestBoundary(request, response, {
      log: opts.log,
      ephemeral: opts.ephemeral,
      routeTemplate: route,
      isApiRequest: true,
      isMutating: !READ_METHODS.has(method),
      allowedMethods: PUBLIC_API_CORS_ALLOW_METHODS,
    });
    if (boundary.handled) return true;
    await withApiRequestTelemetry(
      request,
      {
        getStatus: () => response.statusCode,
        response,
        method: boundary.method,
        requestId: boundary.requestId,
        routeTemplate: route,
        url: path,
      },
      () => listener(request, response),
    );
    return true;
  };
}

export function createBrainPublicApiNodeHandler(
  brainPublicApi: PublicApiFetch,
  opts: Omit<PublicApiNodeHandlerOptions, 'projectPublicApi'>,
): (request: IncomingMessage, response: ServerResponse) => Promise<boolean> {
  const app = new Hono();
  app.all(
    '/v1/brains/*',
    async (c) => (await brainPublicApi(c.req.raw)) ?? publicApiRouteNotFound(),
  );
  const handle = createPublicApiNodeHandler(
    { app, routeLabel: (method, path) => brainPublicApi.routeLabel(method, path) },
    opts,
  );
  return async (request, response) =>
    request.url?.startsWith('/v1/brains/') === true ? handle(request, response) : false;
}
