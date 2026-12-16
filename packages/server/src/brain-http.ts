import { Hono } from 'hono';
import { METHOD_NAME_ALL } from 'hono/router';
import { brainHttpBoundary, registeredRouteLabel } from './http/brain-http-boundary.ts';
import { problem } from './http/problem.ts';
import type { RequestPrincipalBindings } from './identity/principal-resolver.ts';
import type { OriginAdmission } from './ingress-policy.ts';

export { problem } from './http/problem.ts';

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

export function createBrainHttp(identity: {
  readonly origin?: string;
  readonly isOriginAllowed?: (origin: string, host: string | undefined) => boolean;
  readonly admitOrigin?: (
    origin: string,
    method: string,
    host: string | undefined,
  ) => OriginAdmission;
  readonly unmatchedApi?: (method: string, path: string) => Response | undefined;
}) {
  const app = new Hono<{
    Bindings: RequestPrincipalBindings;
    Variables: { requestId: string };
  }>();
  app.use(
    '/api/*',
    brainHttpBoundary({
      routeLabel: registeredRouteLabel([]),
      origin: identity.origin,
      isOriginAllowed: identity.isOriginAllowed,
      ...(identity.admitOrigin === undefined ? {} : { admitOrigin: identity.admitOrigin }),
    }),
  );
  app.all(
    '/api/*',
    (context) =>
      identity.unmatchedApi?.(context.req.method, context.req.path) ??
      problem(404, 'urn:openknowledge:error:not-found', 'API endpoint not found.'),
  );
  return app;
}
