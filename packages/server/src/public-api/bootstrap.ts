import type { BrainBootstrapSource, BrainServer } from '@inkeep/openknowledge-core/public-api';
import { implement } from '@orpc/server';
import { principalDisplayName, type ResolvedPrincipal } from '../identity/principal-resolver.ts';
import type { BrainRequestContext } from './brain-authorization.ts';
import { type BrainFamilyOptions, brainFamily } from './family.ts';
import { localV1Routes } from './local-v1-routes.ts';

export type BrainBootstrapReader = (
  request: Request,
  principal: ResolvedPrincipal | undefined,
) => BrainBootstrapSource | Promise<BrainBootstrapSource>;

export function brainBootstrapOf(options: {
  readonly brainId: string;
  readonly server: BrainServer;
  readonly singleFile: boolean;
}): BrainBootstrapReader {
  return (request, principal) => {
    const url = new URL(request.url);
    return {
      projectId: options.brainId === 'local' ? null : options.brainId,
      collabUrl: `${url.origin.replace(/^http/, 'ws')}/collab`,
      previewUrl: null,
      port: Number(url.port) || (url.protocol === 'https:' ? 443 : 80),
      singleFile: options.singleFile,
      runtimeProfile: 'store-backed',
      searchProvider: options.server.serves.search ? 'sqlite-fts5' : null,
      commentsProvider: options.server.serves.comments ? 'sqlite-comments-v1' : null,
      suspendHiddenCollaboration: true,
      collabLiveness: options.server.collaborationKeepAlive === 'ping' ? 'ping' : null,
      agentThreads: options.server.serves.agentThreads,
      serverSkillMoves: options.server.serves.skillMoves,
      localIdentity:
        principal === undefined
          ? null
          : {
              id: principal.id,
              displayName: principalDisplayName(principal),
              displayEmail: principal.displayEmail ?? '',
              source: 'authenticated',
            },
    };
  };
}

export function createBrainBootstrapPublicApi(
  options: BrainFamilyOptions & { readonly bootstrap: BrainBootstrapReader },
) {
  const family = brainFamily(options);
  const os = implement(localV1Routes.bootstrap.contract).$context<BrainRequestContext>();
  const api = os.use(family.authorized).use(family.owned);
  return family.serve(
    os.router({
      brains: {
        bootstrap: {
          get: api.brains.bootstrap.get.handler(({ context }) =>
            options.bootstrap(context.request, context.principal),
          ),
        },
      },
    }),
  );
}
