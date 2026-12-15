import {
  type KnownFolderSyncSwitchRefusal,
  type LocalApiInputs,
  localApiContract,
} from '@inkeep/openknowledge-core/local-api';
import type { KnownFolderSync } from '@inkeep/openknowledge-core/schemas/cc1';
import { implement } from '@orpc/server';
import { type LocalCallSemantics, type LocalServerContext, localAdmission } from './implementer.ts';

export type FolderSyncSwitchAnswer =
  | { readonly outcome: 'switched'; readonly folderSync: KnownFolderSync }
  | { readonly outcome: 'refused'; readonly refusal: KnownFolderSyncSwitchRefusal };

export interface LocalFolderSyncApiDeps {
  read(): KnownFolderSync;
  switchBranch(expected: LocalApiInputs['folderSync']['switch']): Promise<FolderSyncSwitchAnswer>;
}

const NOT_SWITCHED = 'Folder sync did not switch to the checked-out branch; nothing changed.';

const NO_FOLDER: KnownFolderSync = { kind: 'syncing', repositories: [] };

export function createLocalFolderSyncApi(
  deps: LocalFolderSyncApiDeps | undefined,
  semantics: LocalCallSemantics,
) {
  const api = implement({ folderSync: localApiContract.folderSync })
    .$context<LocalServerContext>()
    .use(localAdmission)
    .use(semantics);
  return {
    folderSync: {
      get: api.folderSync.get.handler(() => deps?.read() ?? NO_FOLDER),
      switch: api.folderSync.switch.handler(async ({ input, errors }) => {
        if (deps === undefined) return { outcome: 'switched' as const, folderSync: NO_FOLDER };
        const answer = await deps.switchBranch(input);
        if (answer.outcome === 'switched') return answer;
        const { refusal } = answer;
        switch (refusal.reason) {
          case 'blocked_by_git':
            throw errors.FOLDER_SYNC_BLOCKED_BY_GIT({
              message: NOT_SWITCHED,
              data: { pauses: refusal.pauses, description: refusal.description },
            });
          case 'not_checked_out':
            throw errors.FOLDER_SYNC_NOT_CHECKED_OUT({
              message: NOT_SWITCHED,
              data: { branch: refusal.branch, checkedOutBranches: refusal.checkedOutBranches },
            });
        }
      }),
    },
  };
}
