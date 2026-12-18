import { PUBLIC_API_BRAIN_NOT_FOUND_MESSAGE } from '@inkeep/openknowledge-core/public-api';
import { getOpenAPIMeta } from '@orpc/openapi';
import { type AnyMiddleware, type AnyProcedure, type Context, os } from '@orpc/server';
import { type BrainIdOptions, brainIdMatcher } from './brain-id.ts';

export const BRAIN_NOT_FOUND_MESSAGE = PUBLIC_API_BRAIN_NOT_FOUND_MESSAGE;

const ownershipChecks = new WeakSet<AnyMiddleware>();

function isBrainRoute(procedure: AnyProcedure): boolean {
  return getOpenAPIMeta(procedure)?.path?.includes('{brainId}') === true;
}

function requestedBrainId(input: unknown, procedure: AnyProcedure): string | undefined {
  if (getOpenAPIMeta(procedure)?.inputStructure === 'detailed') {
    if (typeof input !== 'object' || input === null || !('params' in input)) return undefined;
    input = input.params;
  }
  if (typeof input !== 'object' || input === null || !('brainId' in input)) return undefined;
  return typeof input.brainId === 'string' ? input.brainId : undefined;
}

export function brainOwnership(options: BrainIdOptions, notFoundData?: unknown) {
  const owns = brainIdMatcher(options);
  const ownership = os
    .errors({ NOT_FOUND: {} })
    .middleware(async ({ next, errors, procedure }, input: unknown) => {
      if (!isBrainRoute(procedure)) return next();
      const requested = requestedBrainId(input, procedure);
      if (requested === undefined || !owns(requested))
        throw errors.NOT_FOUND({ message: BRAIN_NOT_FOUND_MESSAGE, data: notFoundData });
      return next();
    });
  ownershipChecks.add(ownership);
  return ownership;
}

export function brainAccess<TContext extends Context>(
  allows: (projectId: string, context: TContext) => Promise<boolean>,
  notFoundData?: (projectId: string, context: TContext) => Promise<unknown>,
) {
  const access = os
    .$context<TContext>()
    .errors({ NOT_FOUND: {} })
    .middleware(async ({ context, next, errors, procedure }, input: unknown) => {
      if (!isBrainRoute(procedure)) return next();
      const requested = requestedBrainId(input, procedure);
      if (requested === undefined) throw errors.NOT_FOUND({ message: BRAIN_NOT_FOUND_MESSAGE });
      if (!(await allows(requested, context)))
        throw errors.NOT_FOUND({
          message: BRAIN_NOT_FOUND_MESSAGE,
          data: await notFoundData?.(requested, context),
        });
      return next();
    });
  ownershipChecks.add(access);
  return access;
}

export function authorizationRefusal(
  path: readonly string[],
  procedure: AnyProcedure,
  authorization: AnyMiddleware | undefined,
): string | undefined {
  const name = path.join('.');
  const order = procedure['~orpc'].orderedMiddlewares.map(({ middleware }) => middleware);
  const authorizes = authorization === undefined ? -1 : order.indexOf(authorization);
  if (authorization !== undefined && authorizes < 0) {
    return `Public API procedure "${name}" serves a route without the authorization middleware; build it from the implementer that carries it`;
  }
  if (!isBrainRoute(procedure)) return undefined;
  if (authorization === undefined) {
    return `Public API procedure "${name}" serves a brain route without an authorization middleware; build its handler with createBrainPublicApiHandler from the implementer that carries its authorization and a brainOwnership check`;
  }
  if (order.findIndex((middleware) => ownershipChecks.has(middleware)) < authorizes) {
    return `Public API procedure "${name}" serves a brain route without a brainOwnership check after its authorization; build it from the implementer that carries both`;
  }
  return undefined;
}
