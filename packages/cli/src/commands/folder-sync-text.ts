import type { FolderSync, FolderSyncAction } from '@inkeep/openknowledge-core/schemas/cc1';
import { Command } from 'commander';

export const FOLDER_SYNC_COMMAND = 'folder-sync';
export const FOLDER_SYNC_BRANCH_COMMAND = `${FOLDER_SYNC_COMMAND} branch`;

export function checkedOutBranches(folderSync: FolderSync): string[] {
  return [
    ...new Set(
      folderSync.repositories.flatMap(({ checkedOutBranch }) =>
        checkedOutBranch === null ? [] : [checkedOutBranch],
      ),
    ),
  ];
}

export function switchConfirmText(folderSync: FolderSync, action: FolderSyncAction): string {
  if (action === 'resume')
    return "This brain will take the folder's files as they are. Edits you made here since sync paused are merged in; where they conflict, both versions are kept. Files only in the folder are added. Pages that aren't in the folder are removed from this brain, unless you edited them while sync was paused. Those are kept and written into the folder.";
  const target = checkedOutBranches(folderSync).join(', ');
  return `This brain will take ${target}'s files. Edits you made here since sync paused are merged in; where they conflict, both versions are kept. Files only on ${target} are added. Pages that aren't on ${target} are removed from this brain, unless you edited them while sync was paused. Those are kept and written into the folder.`;
}

export function notCheckedOutText(branch: string, checkedOut: readonly (string | null)[]): string {
  const current =
    checkedOut.length === 0
      ? 'no repository'
      : checkedOut.map((name) => name ?? 'no branch').join(', ');
  return `${branch} is not checked out (checked out: ${current}). Only the checked-out branch can be synced: check it out first.`;
}

export const FOLDER_SYNC_BRANCHES_DESCRIPTION =
  'Show the Git repositories in the folder and the branch each syncs from';

export function folderSyncBranchCommandBase(): Command {
  return new Command('branch')
    .description(
      "Sync this brain with the folder's checked-out branch, after folder sync paused for another branch",
    )
    .argument('[branch]', 'The branch you expect to sync; refused unless it is the one checked out')
    .option('-y, --yes', 'Skip the confirmation prompt');
}
