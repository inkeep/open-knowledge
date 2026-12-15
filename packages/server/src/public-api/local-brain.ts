import type { LocalBrain } from '@inkeep/openknowledge-core/public-api';
import { implement } from '@orpc/server';
import { errnoCodeOf } from '../fs-errno.ts';
import type { BrainRequestContext } from './brain-authorization.ts';
import { type BrainFamilyOptions, brainFamily } from './family.ts';
import { localV1Routes } from './local-v1-routes.ts';

export interface LocalBrainDetails {
  readonly name: string;
  readonly description: string;
}

export interface LocalBrainDetailsChange {
  readonly name?: string;
  readonly description?: string;
}

export interface LocalBrainIdentity {
  readonly folder: string;
  alias(): string | undefined;
  readDetails(): Promise<LocalBrainDetails>;
  updateDetails(change: LocalBrainDetailsChange): Promise<LocalBrainDetails>;
  changeAlias(alias: string): Promise<'changed' | 'unchanged' | 'taken' | 'busy'>;
}

export interface LocalBrainPublicApiOptions extends BrainFamilyOptions {
  readonly brain: LocalBrainIdentity;
}

export function localAliasTaken(alias: string): string {
  return `The alias \`${alias}\` belongs to another brain. Nothing was changed.`;
}

export const LOCAL_ALIAS_BUSY =
  'Another alias change for local brains on this computer is still going on. Nothing was changed; retry shortly.';

export function localRenameAfterAlias(alias: string, cause: unknown): string {
  const named = errnoCodeOf(cause) ?? (cause instanceof Error ? cause.name : 'an unknown error');
  return `The alias changed to \`${alias}\`, but the new name or description could not be written (${named}). Retry without the alias.`;
}

export function createLocalBrainPublicApi(options: LocalBrainPublicApiOptions) {
  const { brain } = options;
  const family = brainFamily(options);
  const api = implement(localV1Routes.brain.contract)
    .$context<BrainRequestContext>()
    .use(family.authorized)
    .use(family.owned)
    .use(family.semantics).brains;
  const answer = ({ name, description }: LocalBrainDetails): LocalBrain => {
    const alias = brain.alias();
    return {
      kind: 'local',
      id: options.projectId,
      name,
      alias: alias ?? null,
      description,
      folder: brain.folder,
    };
  };
  return family.serve({
    brains: {
      get: api.get.handler(async () => answer(await brain.readDetails())),
      update: api.update.handler(async ({ input, errors }) => {
        const change =
          input.alias === undefined
            ? undefined
            : { alias: input.alias, outcome: await brain.changeAlias(input.alias) };
        if (change?.outcome === 'taken')
          throw errors.ALIAS_TAKEN({ message: localAliasTaken(change.alias) });
        if (change?.outcome === 'busy')
          throw errors.CONCURRENT_OPERATION({ message: LOCAL_ALIAS_BUSY });
        if (input.name === undefined && input.description === undefined)
          return answer(await brain.readDetails());
        try {
          return answer(
            await brain.updateDetails({
              ...(input.name === undefined ? {} : { name: input.name }),
              ...(input.description === undefined ? {} : { description: input.description }),
            }),
          );
        } catch (cause) {
          if (change?.outcome !== 'changed') throw cause;
          throw errors.RENAME_INCOMPLETE({
            message: localRenameAfterAlias(change.alias, cause),
            data: { applied: { alias: change.alias } },
            cause,
          });
        }
      }),
    },
  });
}
