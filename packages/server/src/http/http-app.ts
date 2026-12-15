import type { IncomingMessage, ServerResponse } from 'node:http';
import { getRequestListener, type HttpBindings } from '@hono/node-server';
import { RESPONSE_ALREADY_SENT } from '@hono/node-server/utils/response';
import { Hono } from 'hono';
import { honoPath } from '../api-contract.ts';
import { type ConfigApi, configApiPaths } from '../config-api.ts';
import { tripsForwardedHeaderTripwire, warnForwardedHeaderRefusalOnce } from '../ingress-policy.ts';
import type { PinoLogger } from '../logger.ts';
import { BRAIN_MCP_PATH } from '../mcp/brain/shared/contract.ts';
import { applyApiRequestBoundary, respondForbidden } from './api-boundary.ts';
import { withApiRequestTelemetry } from './api-telemetry.ts';
import { isUnanswered } from './client-disconnect.ts';
import { errorResponse } from './error-response.ts';
import type { McpDispatch } from './mcp-route.ts';
import { REQUEST_ID_HEADER } from './request-id.ts';

export const HEALTH_PROBE_PATH = '/healthz';

interface NativeApiHandle {
  paths: readonly string[];
  endpoints: readonly string[];
  dispatch: (req: IncomingMessage, res: ServerResponse) => Promise<boolean>;
}

export type SurfaceAdmissionCaller = 'mcp-mount' | 'native-api-surface' | 'native-mcp-surface';

export function admitRequestSurface(
  req: IncomingMessage,
  res: ServerResponse,
  handler: SurfaceAdmissionCaller,
  log?: PinoLogger,
): boolean {
  if (tripsForwardedHeaderTripwire(req)) {
    if (log !== undefined) {
      warnForwardedHeaderRefusalOnce(log, handler);
    }
    respondForbidden(
      req,
      res,
      'host-not-allowed',
      'Proxied request refused: a local server serves only this machine and refuses requests that carry a forwarding header such as X-Forwarded-For. To reach a brain from another machine, use OpenKnowledge Cloud.',
      { handler },
    );
    return false;
  }
  return true;
}

export function assertSingleRouterOwnership(
  nativePaths: readonly string[],
  legacyRoutes: Readonly<Record<string, unknown>>,
): void {
  const doubleRouted = nativePaths.filter((p) => !p.includes('*') && p in legacyRoutes);
  const wildcardPrefixes = nativePaths.filter((p) => p.endsWith('/*')).map((p) => p.slice(0, -1));
  const shadowed = Object.keys(legacyRoutes)
    .filter((key) => wildcardPrefixes.some((prefix) => key.startsWith(prefix)))
    .map((key) => `${key} (under a native wildcard)`);
  const conflicts = [...doubleRouted, ...shadowed];
  if (conflicts.length > 0) {
    throw new Error(
      `route(s) present in both the legacy dispatch record and a native route group: ${conflicts.join(', ')}`,
    );
  }

  const seen = new Set<string>();
  const nativeDuplicates: string[] = [];
  for (const p of nativePaths) {
    if (seen.has(p)) nativeDuplicates.push(p);
    seen.add(p);
  }
  const nativeShadowed = nativePaths
    .filter((p) => wildcardPrefixes.some((prefix) => p !== `${prefix}*` && p.startsWith(prefix)))
    .map((p) => `${p} (under a native wildcard)`);
  const nativeConflicts = [...new Set([...nativeDuplicates, ...nativeShadowed])];
  if (nativeConflicts.length > 0) {
    throw new Error(
      `route(s) claimed by more than one native route group: ${nativeConflicts.join(', ')}`,
    );
  }
}

function isApiPath(url: string | undefined): boolean {
  return (url?.split('?')[0] ?? '').startsWith('/api/');
}

export interface CreateHttpAppOptions {
  configApi?: ConfigApi;
  ephemeral?: boolean;
  legacyDispatch: (req: IncomingMessage, res: ServerResponse) => void;
  contentDispatch: (req: IncomingMessage, res: ServerResponse) => void;
  nativeApi?: NativeApiHandle;
  projectMcpDispatch?: McpDispatch;
  log: PinoLogger;
}

export interface HttpAppHandle {
  requestListener: (req: IncomingMessage, res: ServerResponse) => void;
  mountedPaths: readonly string[];
}

export function writeHealthResponse(req: IncomingMessage, res: ServerResponse): void {
  if (req.method !== 'GET' && req.method !== 'HEAD') {
    errorResponse(res, 405, 'urn:openknowledge:error:method-not-allowed', 'Method not allowed.', {
      handler: 'health',
      extraHeaders: { Allow: 'GET, HEAD' },
    });
    return;
  }
  res.writeHead(200, {
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
    'Content-Type': 'text/plain; charset=utf-8',
  });
  res.end('ok');
}

export function createHttpApp(opts: CreateHttpAppOptions): HttpAppHandle {
  const app = new Hono<{ Bindings: HttpBindings }>();

  app.onError((err, c) => {
    const res = c.env.outgoing;
    opts.log.error({ err }, 'Unhandled router handler error');
    if (!res.headersSent && !res.writableEnded && !res.destroyed) {
      errorResponse(res, 500, 'urn:openknowledge:error:internal', 'Internal server error.', {
        handler: 'http-app',
        cause: err,
      });
    } else if (!res.writableEnded) {
      res.end();
    }
    return RESPONSE_ALREADY_SENT;
  });

  app.all(HEALTH_PROBE_PATH, (c) => {
    writeHealthResponse(c.env.incoming, c.env.outgoing);
    return RESPONSE_ALREADY_SENT;
  });

  const dispatchFallback = (req: IncomingMessage, res: ServerResponse): void => {
    if (!isApiPath(req.url)) {
      opts.contentDispatch(req, res);
      return;
    }
    opts.legacyDispatch(req, res);
  };

  const brainMcpDispatch = opts.projectMcpDispatch;
  if (brainMcpDispatch !== undefined) {
    app.all(BRAIN_MCP_PATH, (c) => {
      const req = c.env.incoming;
      const res = c.env.outgoing;
      if (req.url?.split('?')[0] !== BRAIN_MCP_PATH) {
        dispatchFallback(req, res);
        return RESPONSE_ALREADY_SENT;
      }
      if (!admitRequestSurface(req, res, 'native-mcp-surface', opts.log)) {
        return RESPONSE_ALREADY_SENT;
      }
      brainMcpDispatch(req, res);
      return RESPONSE_ALREADY_SENT;
    });
  }

  if (opts.configApi !== undefined) {
    for (const path of configApiPaths) {
      app.use(path, async (c, next) => {
        const req = c.env.incoming;
        const res = c.env.outgoing;
        if (!admitRequestSurface(req, res, 'native-api-surface', opts.log)) {
          return RESPONSE_ALREADY_SENT;
        }
        const boundary = applyApiRequestBoundary(req, res, {
          log: opts.log,
          ephemeral: opts.ephemeral,
          routeTemplate: path,
          isApiRequest: true,
          isMutating: false,
          allowedMethods: 'GET, HEAD, OPTIONS',
        });
        if (boundary.handled) return RESPONSE_ALREADY_SENT;
        if (boundary.requestId !== undefined) {
          c.req.raw.headers.set(REQUEST_ID_HEADER, boundary.requestId);
        }
        await withApiRequestTelemetry(
          req,
          {
            getStatus: () => c.res.status,
            response: res,
            method: boundary.method,
            requestId: boundary.requestId,
            routeTemplate: path,
            url: req.url?.split('?')[0] ?? path,
          },
          next,
        );
      });
    }
    app.route('/', opts.configApi);
  }

  const nativeApi = opts.nativeApi;
  if (nativeApi !== undefined) {
    for (const path of nativeApi.paths) {
      app.all(honoPath(path), async (c) => {
        const req = c.env.incoming;
        const res = c.env.outgoing;
        if (!admitRequestSurface(req, res, 'native-api-surface', opts.log)) {
          return RESPONSE_ALREADY_SENT;
        }
        try {
          const handled = await nativeApi.dispatch(req, res);
          if (!handled) dispatchFallback(req, res);
        } catch (err) {
          opts.log.error({ err }, 'Unhandled onRequest error');
          if (isUnanswered(res)) {
            errorResponse(res, 500, 'urn:openknowledge:error:internal', 'Internal server error.', {
              handler: 'native-api-catch',
              cause: err,
            });
          } else if (!res.writableEnded) {
            res.end();
          }
        }
        return RESPONSE_ALREADY_SENT;
      });
    }
  }

  app.all('*', (c) => {
    dispatchFallback(c.env.incoming, c.env.outgoing);
    return RESPONSE_ALREADY_SENT;
  });

  return {
    requestListener: getRequestListener(app.fetch, { overrideGlobalObjects: false }),
    mountedPaths: [...new Set(app.routes.map((route) => route.path))],
  };
}
