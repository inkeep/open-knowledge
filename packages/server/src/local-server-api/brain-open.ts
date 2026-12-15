import { localApiContract } from '@inkeep/openknowledge-core/local-api';
import { implement } from '@orpc/server';
import { type LocalCallSemantics, type LocalServerContext, localAdmission } from './implementer.ts';

export interface LocalBrainOpenApiDeps {
  retry(): Promise<boolean>;
}

export function createLocalBrainOpenApi(
  deps: LocalBrainOpenApiDeps | undefined,
  semantics: LocalCallSemantics,
) {
  const api = implement({ brainOpen: localApiContract.brainOpen })
    .$context<LocalServerContext>()
    .use(localAdmission)
    .use(semantics);
  return {
    brainOpen: {
      retry: api.brainOpen.retry.handler(async () => ({
        started: deps === undefined ? false : await deps.retry(),
      })),
    },
  };
}
