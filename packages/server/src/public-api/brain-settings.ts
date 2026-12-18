import {
  type BrainSettingAccess,
  brainSettingsAnswer,
  publicApiContract,
  readableBrainSettings,
} from '@inkeep/openknowledge-core/public-api';
import type { BrainSettingsList, SettingsService } from '@inkeep/openknowledge-core/settings';
import { implement, type ORPCErrorConstructorMap } from '@orpc/server';
import type { BrainActionAccess } from '../brain-action-authority.ts';
import { FolderSyncPausedError } from '../folder-sync-pause.ts';
import type { BrainRequestContext } from './brain-authorization.ts';
import { type BrainFamilyOptions, brainFamily } from './family.ts';
import { operationError } from './operations.ts';

export type BrainSettingsService = SettingsService<BrainSettingsList>;

export interface BrainSettingsReading {
  readonly service: Pick<BrainSettingsService, 'read'>;
  readonly access: BrainSettingAccess;
}

export interface BrainSettingsHost<Context> {
  readonly read: (context: Context) => Promise<BrainSettingsReading>;
  readonly change: (context: Context) => Promise<BrainSettingsService>;
  readonly afterStored?: (context: Context) => void | Promise<void>;
}

const servedContract = { brains: { settings: publicApiContract.brains.settings } };

type BrainSettingsUpdateErrors = ORPCErrorConstructorMap<
  (typeof publicApiContract.brains.settings.update)['~orpc']['errorMap']
>;

export function brainSettingsHandlers<Context>(host: BrainSettingsHost<Context>) {
  return {
    get: async ({ context }: { context: Context }) => {
      const { service, access } = await host.read(context);
      return brainSettingsAnswer(await service.read({ canChange: true }), access);
    },
    update: async ({
      input,
      errors,
      context,
    }: {
      input: { readonly set?: unknown; readonly reset?: unknown };
      errors: BrainSettingsUpdateErrors;
      context: Context;
    }) => {
      const service = await host.change(context);
      const outcome = await service
        .change({ set: input.set, reset: input.reset })
        .catch((error: unknown) => {
          throw error instanceof FolderSyncPausedError ? operationError(errors, error) : error;
        });
      switch (outcome.kind) {
        case 'stored':
        case 'unchanged':
          if (outcome.kind === 'stored') await host.afterStored?.(context);
          return readableBrainSettings(outcome.answer, { kind: 'admitted' });
        case 'invalid':
          throw errors.BAD_REQUEST({
            message: 'Input validation failed',
            data: {
              issues: outcome.issues.map(({ path, message }) => ({ path: [...path], message })),
            },
          });
        case 'unreadable': {
          const { message, file, line, column } = outcome.unreadable;
          throw errors.SETTINGS_UNREADABLE({
            message,
            data: { location: { file, line, column }, reasons: ['settings_unreadable'] },
          });
        }
      }
    },
  };
}

export type BrainSettingsFamilyContext = BrainRequestContext & {
  readonly actor: { readonly actionAccess?: BrainActionAccess };
};

export interface BrainSettingsPublicApiOptions extends BrainFamilyOptions {
  readonly settings: BrainSettingsHost<BrainSettingsFamilyContext>;
}

export function createBrainSettingsPublicApi(options: BrainSettingsPublicApiOptions) {
  const family = brainFamily(options, { resource: 'brain' });
  const api = implement(servedContract)
    .$context<BrainRequestContext>()
    .use(family.authorized)
    .use(family.owned)
    .use(family.semantics).brains.settings;
  const handlers = brainSettingsHandlers(options.settings);
  return family.serve({
    brains: {
      settings: { get: api.get.handler(handlers.get), update: api.update.handler(handlers.update) },
    },
  });
}
