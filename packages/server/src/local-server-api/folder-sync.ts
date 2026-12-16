import { type LocalApiInputs, localApiContract } from '@inkeep/openknowledge-core/local-api';
import type { KnownFolderSync, KnownFolderSyncPause } from '@inkeep/openknowledge-core/schemas/cc1';
import { implement } from '@orpc/server';
import { type LocalCallSemantics, type LocalServerContext, localAdmission } from './implementer.ts';

export type FolderSyncSwitchAnswer =
  | { readonly outcome: 'switched'; readonly folderSync: KnownFolderSync }
  | {
      readonly outcome: 'blocked_by_git';
      readonly pauses: readonly KnownFolderSyncPause[];
      readonly description: string;
    }
  | {
      readonly outcome: 'not_checked_out';
      readonly branch: string;
      readonly checkedOutBranches: readonly (string | null)[];
    };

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
        if (deps === undefined) return NO_FOLDER;
        const answer = await deps.switchBranch(input);
        switch (answer.outcome) {
          case 'switched':
            return answer.folderSync;
          case 'blocked_by_git':
            throw errors.FOLDER_SYNC_BLOCKED_BY_GIT({
              message: NOT_SWITCHED,
              data: { pauses: [...answer.pauses], description: answer.description },
            });
          case 'not_checked_out':
            throw errors.FOLDER_SYNC_NOT_CHECKED_OUT({
              message: NOT_SWITCHED,
              data: { branch: answer.branch, checkedOutBranches: [...answer.checkedOutBranches] },
            });
        }
      }),
    },
  };
}
