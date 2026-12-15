import type { IncomingMessage, ServerResponse } from 'node:http';
import { getRequestListener } from '@hono/node-server';
import { type ConfigApi, configApiPaths } from '../config-api.ts';
import type { PinoLogger } from '../logger.ts';
import { applyApiRequestBoundary } from './api-boundary.ts';
import { withApiRequestTelemetry } from './api-telemetry.ts';
import { admitRequestSurface } from './http-app.ts';
import { withForwardedRequestId } from './request-id.ts';

export interface ConfigApiNodeHandlerOptions {
  log: PinoLogger;
  ephemeral?: boolean;
}

export function createConfigApiNodeHandler(
  app: ConfigApi,
  opts: ConfigApiNodeHandlerOptions,
): (request: IncomingMessage, response: ServerResponse) => Promise<boolean> {
  const listener = getRequestListener(
    withForwardedRequestId((request, env) => app.fetch(request, env)),
    { overrideGlobalObjects: false },
  );

  return async (request, response) => {
    const path = request.url?.split('?')[0];
    if (path === undefined || !configApiPaths.some((apiPath) => apiPath === path)) return false;
    if (!admitRequestSurface(request, response, 'native-api-surface', opts.log)) return true;
    const boundary = applyApiRequestBoundary(request, response, {
      log: opts.log,
      ephemeral: opts.ephemeral,
      routeTemplate: path,
      isApiRequest: true,
      isMutating: false,
      allowedMethods: 'GET, HEAD, OPTIONS',
    });
    if (boundary.handled) return true;
    await withApiRequestTelemetry(
      request,
      {
        getStatus: () => response.statusCode,
        response,
        method: boundary.method,
        requestId: boundary.requestId,
        routeTemplate: path,
        url: path,
      },
      () => listener(request, response),
    );
    return true;
  };
}
