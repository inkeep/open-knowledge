import { IncomingMessage } from 'node:http';
import { getPublicApiMeta } from '@inkeep/openknowledge-core/public-api';
import { os } from '@orpc/server';
import { crossSiteWithoutOrigin, isAllowedApiOrigin } from '../api-origin.ts';
import { hasForwardingHeaders } from '../ingress-policy.ts';
import { isLoopbackAddress } from '../loopback.ts';
import type { localCallSemantics } from '../public-api/local-call-semantics.ts';

export interface LocalServerContext {
  readonly request: Request;
  readonly incoming?: IncomingMessage;
}

export type LocalCallSemantics = ReturnType<typeof localCallSemantics>;

function originNotAdmitted({ headers }: IncomingMessage): boolean {
  return headers.origin !== undefined && !isAllowedApiOrigin(headers.origin, headers.host);
}

export const localAdmission = os
  .$context<LocalServerContext>()
  .errors({ FORBIDDEN: {}, NOT_FOUND: {} })
  .middleware(async ({ context, procedure, next, errors }) => {
    const requires = getPublicApiMeta(procedure)?.permission.requires;
    if (requires?.kind !== 'local-server')
      throw new Error('A local server procedure must declare the local-server permission');
    const { incoming } = context;
    if (incoming !== undefined && crossSiteWithoutOrigin((name) => incoming.headers[name]))
      throw errors.FORBIDDEN({ message: 'A page on another origin sent this request.' });
    const { admission } = requires;
    switch (admission) {
      case 'managed-instance':
        throw errors.NOT_FOUND({
          message: 'This operation is available only on a managed server.',
        });
      case 'ingress':
        return next();
      case 'loopback': {
        const { incoming } = context;
        if (incoming === undefined || !isLoopbackAddress(incoming.socket.remoteAddress))
          throw errors.FORBIDDEN({ message: 'Loopback required.' });
        if (hasForwardingHeaders(incoming))
          throw errors.FORBIDDEN({
            message:
              'Loopback required. This request carries forwarding headers, so a proxy sent it.',
          });
        if (originNotAdmitted(incoming))
          throw errors.FORBIDDEN({
            message: 'Loopback required. A page on another origin sent this request.',
          });
        return next();
      }
      default:
        throw new Error(`Unhandled local server admission: ${String(admission satisfies never)}`);
    }
  });

export function incomingOf(env: unknown): IncomingMessage | undefined {
  if (typeof env !== 'object' || env === null || !('incoming' in env)) return undefined;
  return env.incoming instanceof IncomingMessage ? env.incoming : undefined;
}
