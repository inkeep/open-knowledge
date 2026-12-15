import {
  type BrainPublicApiFamily,
  brainPublicApiFamilyOfSuffix,
} from '@inkeep/openknowledge-core/public-api/brain-routes';
import type { AnyProcedure } from '@orpc/server';
import { Hono } from 'hono';
import { PUBLIC_API_CORS_ALLOW_METHODS } from '../http/api-cors.ts';
import type { BrainPublicAuthorizer, BrainRequestContext } from './brain-authorization.ts';
import {
  type PublicApiHandler,
  type PublicApiServedProcedures,
  publicApiRouteNotFound,
} from './handler.ts';

export const UNMATCHED_PUBLIC_API_ROUTE = '/v1/*';

const PREFLIGHTED_METHODS = PUBLIC_API_CORS_ALLOW_METHODS.split(', ').filter(
  (method) => method !== 'OPTIONS',
);

export interface PublicApiRouteLabels {
  routeLabel(method: string, pathname: string): Promise<string | undefined>;
}

export type PublicApiOperations = ((
  request: Request,
  authorize?: BrainPublicAuthorizer,
) => Promise<Response>) &
  PublicApiRouteLabels;

export type PublicApiFetch = ((request: Request) => Promise<Response | null>) &
  PublicApiRouteLabels;

export interface PublicApiHost extends PublicApiRouteLabels {
  readonly app: Hono;
}

export function composePublicApiHosts(...hosts: readonly PublicApiHost[]): PublicApiHost {
  const app = new Hono();
  for (const host of hosts) app.route('/', host.app);
  return {
    app,
    routeLabel: async (method, pathname) => {
      for (const host of hosts) {
        const label = await host.routeLabel(method, pathname);
        if (label !== undefined) return label;
      }
      return undefined;
    },
  };
}

export function dispatchedRouteLabel(
  ...dispatchers: readonly (PublicApiRouteLabels | undefined)[]
): (method: string, path: string) => Promise<string> {
  const dispatchedTo = async (method: string, path: string) => {
    for (const dispatcher of dispatchers) {
      const label = await dispatcher?.routeLabel(method, path);
      if (label !== undefined) return label;
    }
    return UNMATCHED_PUBLIC_API_ROUTE;
  };
  return async (method, path) => {
    if (method !== 'OPTIONS') return dispatchedTo(method, path);
    for (const preflighted of PREFLIGHTED_METHODS) {
      const label = await dispatchedTo(preflighted, path);
      if (label !== UNMATCHED_PUBLIC_API_ROUTE) return label;
    }
    return UNMATCHED_PUBLIC_API_ROUTE;
  };
}

export function publicApiOperations(
  handler: PublicApiHandler<BrainRequestContext>,
): PublicApiOperations & PublicApiServedProcedures {
  return Object.assign(
    async (request: Request, authorize?: BrainPublicAuthorizer): Promise<Response> =>
      (await handler.handle(
        request,
        authorize === undefined ? { request } : { request, authorize },
      )) ?? publicApiRouteNotFound(),
    { routeLabel: handler.routeLabel, procedures: handler.procedures },
  );
}

export function composePublicApiOperations(
  ...operations: readonly ((PublicApiOperations & PublicApiServedProcedures) | undefined)[]
): PublicApiOperations & PublicApiServedProcedures {
  const present = operations.filter((candidate) => candidate !== undefined);
  const procedures = new Map<string, AnyProcedure>();
  for (const candidate of present) {
    for (const [name, procedure] of candidate.procedures) {
      if (procedures.has(name))
        throw new Error(
          `Public API procedure "${name}" is served by more than one composed handler`,
        );
      procedures.set(name, procedure);
    }
  }
  const answering = async (method: string, pathname: string) => {
    const methods =
      method === 'OPTIONS'
        ? [method, ...PREFLIGHTED_METHODS]
        : method === 'HEAD'
          ? [method, 'GET']
          : [method];
    for (const candidate of present) {
      for (const tried of methods) {
        if ((await candidate.routeLabel(tried, pathname)) !== undefined) return candidate;
      }
    }
    return undefined;
  };
  return Object.assign(
    async (request: Request, authorize?: BrainPublicAuthorizer): Promise<Response> => {
      const candidate = await answering(request.method, new URL(request.url).pathname);
      return candidate === undefined ? publicApiRouteNotFound() : candidate(request, authorize);
    },
    {
      routeLabel: async (method: string, pathname: string) =>
        (await answering(method, pathname))?.routeLabel(method, pathname),
      procedures,
    },
  );
}

export type ServedBrainFamily = BrainPublicApiFamily | 'brain';

export type BrainPublicApiFamilies = {
  readonly [Family in ServedBrainFamily]?: PublicApiOperations & PublicApiServedProcedures;
};

const BRAIN_PATH = /^\/v1\/brains\/[^/]+$/;
const BRAIN_BY_ID_PATH = /^\/v1\/brains\/[^/]+\/(.+)$/;

export function brainPublicApiFamilyOf(pathname: string): ServedBrainFamily | undefined {
  if (BRAIN_PATH.test(pathname)) return 'brain';
  const suffix = BRAIN_BY_ID_PATH.exec(pathname)?.[1];
  return suffix === undefined ? undefined : brainPublicApiFamilyOfSuffix(suffix);
}

export function brainPublicApiFamilies(
  families: BrainPublicApiFamilies,
): PublicApiFetch & PublicApiServedProcedures {
  const forward = (pathname: string): PublicApiOperations | undefined => {
    const family = brainPublicApiFamilyOf(pathname);
    return family === undefined ? undefined : families[family];
  };
  return Object.assign(
    async (request: Request): Promise<Response | null> => {
      const operations = forward(new URL(request.url).pathname);
      return operations === undefined ? null : operations(request);
    },
    {
      routeLabel: async (method: string, pathname: string) =>
        forward(pathname)?.routeLabel(method, pathname),
      procedures: new Map(
        Object.values(families).flatMap((operations) =>
          operations === undefined ? [] : [...operations.procedures],
        ),
      ),
    },
  );
}

export function honoRouteLabel(app: Hono): PublicApiRouteLabels['routeLabel'] {
  return async (method, pathname) => {
    const [matches] = app.router.match(method === 'HEAD' ? 'GET' : method, pathname);
    const route = matches
      .map(([[, matched]]) => matched)
      .find((matched) => matched.method !== 'ALL');
    return route?.path.replaceAll(/:(\w+)/g, '{$1}');
  };
}
