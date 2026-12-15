import { epochMillisToIso } from '@inkeep/openknowledge-core/public-api';
import { implement } from '@orpc/server';
import { Hono } from 'hono';
import type { PrincipalResolver } from '../identity/principal-resolver.ts';
import {
  type BrainPublicAuthorizer,
  type BrainRequestContext,
  brainAuthorization,
  brainOwnership,
  createBrainPublicApiHandler,
} from './brain-authorization.ts';
import type { BrainIdOptions } from './brain-id.ts';
import { type PublicApiServedProcedures, publicApiRouteNotFound } from './handler.ts';
import type { PublicApiHost } from './host.ts';
import type { LocalCallSemantics } from './local-call-semantics.ts';
import { localV1Routes } from './local-v1-routes.ts';

interface LocalOpenedBrainsApiOptions extends BrainIdOptions {
  readonly principalResolver: PrincipalResolver;
  readonly semantics: LocalCallSemantics;
  readonly recordOpen: (principalId: string) => Promise<number>;
}

function brainPrincipalAuthorizer(
  projectId: string,
  resolver: PrincipalResolver,
): BrainPublicAuthorizer {
  return async (request) => {
    const resolution = await resolver.resolve({
      transport: 'http',
      headers: Object.fromEntries(request.headers),
    });
    if (resolution.outcome !== 'resolved') return resolution;
    return {
      outcome: 'resolved',
      context: {
        workspaceId: projectId,
        actor: { kind: 'principal', id: resolution.principal.id },
      },
      principal: resolution.principal,
      ...(resolution.client === undefined ? {} : { client: resolution.client }),
    };
  };
}

export function createLocalOpenedBrainsApi(
  options: LocalOpenedBrainsApiOptions,
): PublicApiHost & PublicApiServedProcedures {
  const os = implement(localV1Routes.openedBrains.contract).$context<BrainRequestContext>();
  const authorized = brainAuthorization({
    authorize: brainPrincipalAuthorizer(options.projectId, options.principalResolver),
  });
  const api = os.use(authorized).use(brainOwnership(options)).use(options.semantics);
  const router = os.router({
    me: {
      brains: {
        markOpened: api.me.brains.markOpened.handler(async ({ context }) => ({
          brainId: options.projectId,
          lastOpenedAt: epochMillisToIso(await options.recordOpen(context.actor.actor.id)),
        })),
      },
    },
  });
  const handler = createBrainPublicApiHandler(router, authorized);
  const app = new Hono();
  app.all(
    '/v1/me/brains/*',
    async (context) =>
      (await handler.handle(context.req.raw, { request: context.req.raw })) ??
      publicApiRouteNotFound(),
  );
  return { app, procedures: handler.procedures, routeLabel: handler.routeLabel };
}
