import { ProblemDetailsSchema } from '@inkeep/openknowledge-core';
import type { MiddlewareHandler } from 'hono';
import { BrainOperationError, CommittedChangeError } from '../brain-operation-error.ts';
import type { OriginAdmission } from '../ingress-policy.ts';
import { classifyOperationError } from '../operation-tracing.ts';
import type { BrainPublicAuthorizer } from '../public-api/brain-authorization.ts';
import {
  dispatchedRouteLabel,
  type PublicApiOperations,
  type PublicApiRouteLabels,
} from '../public-api/host.ts';
import { getLogger } from '../runtime-logger.ts';
import { CommittedWriteBookkeepingError, CommittedWriteReplayError } from '../storage/providers.ts';
import { API_CORS_ALLOW_HEADERS, API_CORS_ALLOW_METHODS } from './api-cors.ts';
import { recordApiProblem } from './api-problem.ts';
import { withApiRequestTelemetry } from './api-telemetry.ts';
import { fetchRequestId, fetchRequestWithId, REQUEST_ID_HEADER } from './fetch-request-id.ts';
import { problemResponse } from './fetch-response.ts';

const BRAIN_CORS_ALLOW_HEADERS = `${API_CORS_ALLOW_HEADERS}, Mcp-Method, Mcp-Name, MCP-Protocol-Version`;

export function brainHttpBoundary(options: {
  routeLabel: (pathname: string) => string;
  problemHandler?: string;
  origin?: string;
  isOriginAllowed?: (origin: string, host: string | undefined) => boolean;
  admitOrigin?: (origin: string, method: string, host: string | undefined) => OriginAdmission;
  originRefusalDetail?: (origin: string) => string;
}): MiddlewareHandler<{ Variables: { requestId: string } }> {
  return async (context, next) => {
    const request = context.req.raw;
    const url = new URL(request.url);
    const requestId = fetchRequestId(request);
    const route = options.routeLabel(url.pathname);
    const started = Date.now();
    const failure = () =>
      context.error instanceof CommittedChangeError && context.error.cause instanceof Error
        ? context.error.cause
        : context.error;
    context.set('requestId', requestId);
    await withApiRequestTelemetry(
      { headers: Object.fromEntries(request.headers) },
      {
        method: request.method,
        requestId,
        routeTemplate: route,
        url: route,
        scheme: url.protocol.slice(0, -1),
        getStatus: () => context.res.status,
        getError: failure,
      },
      async () => {
        const origin = request.headers.get('origin');
        const admission: OriginAdmission | { readonly admitted: false; readonly detail?: string } =
          origin === null
            ? { admitted: true, corsGrant: true }
            : options.admitOrigin
              ? options.admitOrigin(origin, request.method, url.host)
              : (options.isOriginAllowed?.(origin, url.host) ??
                  origin === (options.origin ?? url.origin))
                ? { admitted: true, corsGrant: true }
                : { admitted: false, detail: options.originRefusalDetail?.(origin) };
        if (!admission.admitted) {
          context.res = problemResponse(
            403,
            'urn:openknowledge:error:invalid-origin',
            'Origin not allowed.',
            {
              detail: admission.detail,
            },
          );
        } else if (request.method === 'OPTIONS') {
          context.res = context.body(null, 204);
        } else {
          await next();
        }
        context.res.headers.set('x-request-id', requestId);
        context.res.headers.set('Cache-Control', 'no-store');
        context.res.headers.set('X-Content-Type-Options', 'nosniff');
        context.res.headers.append('Vary', 'Origin');
        if (admission.admitted && admission.corsGrant) {
          if (origin) context.res.headers.set('Access-Control-Allow-Origin', origin);
          context.res.headers.set('Access-Control-Allow-Methods', API_CORS_ALLOW_METHODS);
          context.res.headers.set('Access-Control-Allow-Headers', BRAIN_CORS_ALLOW_HEADERS);
          context.res.headers.set('Access-Control-Expose-Headers', REQUEST_ID_HEADER);
        }
        if (context.res.headers.get('content-type')?.startsWith('application/problem+json')) {
          const problem = ProblemDetailsSchema.parse(await context.res.clone().json());
          const error = failure();
          const committedFailure =
            error instanceof BrainOperationError &&
            (error.cause instanceof CommittedWriteReplayError ||
              error.cause instanceof CommittedWriteBookkeepingError)
              ? error.cause
              : undefined;
          recordApiProblem(problem, {
            handler: options.problemHandler ?? apiProblemHandler(route),
            requestId,
            ...(committedFailure ? { cause: committedFailure } : {}),
            ...(error === undefined ? {} : { errorKind: classifyOperationError(error) }),
          });
        }
        recordApiAccess({
          requestId,
          method: request.method,
          route,
          status: context.res.status,
          started,
        });
      },
    );
  };
}

function apiProblemHandler(route: string): string {
  return route.slice('/api/'.length);
}

export function registeredRouteLabel(paths: Iterable<string>): (pathname: string) => string {
  const exact = new Set<string>();
  const templates: string[][] = [];
  for (const path of paths) {
    if (path.includes('*')) continue;
    if (path.includes('/:')) templates.push(path.split('/'));
    else exact.add(path);
  }
  return (pathname) => {
    if (exact.has(pathname)) return pathname;
    const segments = pathname.split('/');
    const template = templates.find(
      (candidate) =>
        candidate.length === segments.length &&
        candidate.every(
          (segment, index) =>
            segment === segments[index] || (segment.startsWith(':') && segments[index] !== ''),
        ),
    );
    return template?.join('/') ?? '/api/*';
  };
}

function stampRequestId(response: Response, requestId: string): Response {
  if (response.headers.get(REQUEST_ID_HEADER) === requestId) return response;
  const headers = new Headers(response.headers);
  headers.set(REQUEST_ID_HEADER, requestId);
  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
}

export async function brainPublicApiBoundary(
  request: Request,
  serve: PublicApiOperations,
  authorize?: BrainPublicAuthorizer,
): Promise<Response> {
  const url = new URL(request.url);
  const requestId = fetchRequestId(request);
  const route = await dispatchedRouteLabel(serve)(request.method, url.pathname);
  const started = Date.now();
  let status = 500;
  return withApiRequestTelemetry(
    { headers: Object.fromEntries(request.headers) },
    {
      method: request.method,
      requestId,
      routeTemplate: route,
      url: url.pathname,
      scheme: url.protocol.slice(0, -1),
      getStatus: () => status,
    },
    async () => {
      try {
        const response = await serve(fetchRequestWithId(request, requestId), authorize);
        status = response.status;
        return stampRequestId(response, requestId);
      } finally {
        recordApiAccess({ requestId, method: request.method, route, status, started });
      }
    },
  );
}

export function recordApiAccess(access: {
  readonly requestId: string;
  readonly method: string;
  readonly route: string;
  readonly status: number;
  readonly started: number;
}): void {
  getLogger('http').info(
    {
      event: 'api.access',
      requestId: access.requestId,
      method: access.method,
      route: access.route,
      status: access.status,
      durationMs: Date.now() - access.started,
    },
    'API request completed',
  );
}

export function answerUndispatchedPublicApi(
  request: Request,
  answer: (request: Request) => Response | Promise<Response>,
  labels?: PublicApiRouteLabels,
): Promise<Response> {
  return brainPublicApiBoundary(
    request,
    Object.assign(async (identified: Request) => answer(identified), {
      routeLabel: async (method: string, pathname: string) => labels?.routeLabel(method, pathname),
    }),
  );
}
