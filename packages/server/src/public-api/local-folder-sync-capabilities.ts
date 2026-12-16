import { FOLDER_SYNC_PROTOCOL } from '@inkeep/openknowledge-core/public-api';
import { implement } from '@orpc/server';
import type { BrainRequestContext } from './brain-authorization.ts';
import { type BrainFamilyOptions, brainFamily } from './family.ts';
import { localV1Routes } from './local-v1-routes.ts';

export function createLocalFolderSyncCapabilitiesPublicApi(options: BrainFamilyOptions) {
  const family = brainFamily(options, { resource: 'brain' });
  const api = implement(localV1Routes.folderSync.contract)
    .$context<BrainRequestContext>()
    .use(family.authorized)
    .use(family.owned)
    .use(family.semantics).brains.folderSync;
  return family.serve({
    brains: {
      folderSync: {
        capabilities: {
          get: api.capabilities.get.handler(async ({ context }) => {
            await context.actor.actionAccess?.require();
            return { protocol: FOLDER_SYNC_PROTOCOL, operations: [] };
          }),
        },
      },
    },
  });
}
