import { classifyPublicApiError } from '@inkeep/openknowledge-core/public-api';
import type { FolderSyncPause } from '@inkeep/openknowledge-core/schemas/cc1';
import { t } from '@lingui/core/macro';
import { getFolderSync } from './folder-sync-store';

const FOLDER_SYNC_PAUSED_TYPE = 'urn:openknowledge:error:sync-not-active';

function refusalType(error: Error): unknown {
  if (!('data' in error)) return undefined;
  const { data } = error;
  return typeof data === 'object' && data !== null && 'type' in data ? data.type : undefined;
}

function isFolderSyncPausedRefusal(error: unknown): boolean {
  let current = error;
  while (current instanceof Error) {
    if (refusalType(current) === FOLDER_SYNC_PAUSED_TYPE) return true;
    if (classifyPublicApiError(current).cause === 'GIT_OPERATION_IN_PROGRESS') return true;
    current = current.cause;
  }
  return false;
}

export function folderSyncPausedMessage(error: unknown): string | undefined {
  return isFolderSyncPausedRefusal(error) ? folderSyncPausedReason() : undefined;
}

export function folderSyncPausedReason(): string {
  const folderSync = getFolderSync();
  if (folderSync?.kind !== 'paused') return t`Folder sync is paused.`;
  if (folderSync.pauses.some(({ kind }) => kind === 'lock_unreadable'))
    return t`Sync is paused. This brain's record of which branch it syncs from can't be read.`;
  return [t`Folder sync is paused.`, ...folderSync.pauses.flatMap(pauseSentence)].join(' ');
}

function pauseSentence(pause: FolderSyncPause): string | [] {
  const { path, lockedBranch, checkedOutBranch } = pause;
  const where = path === '' ? t`The folder` : t`The repository at ${path}`;
  switch (pause.kind) {
    case 'lock_unreadable':
      return t`Sync is paused. This brain's record of which branch it syncs from can't be read.`;
    case 'mismatch':
      return lockedBranch === null || checkedOutBranch === null
        ? t`${where} is on another branch than the one this brain syncs from.`
        : t`${where} is on ${checkedOutBranch}; this brain syncs from ${lockedBranch}.`;
    case 'ref_missing':
      return lockedBranch === null
        ? t`${where} no longer has the branch this brain syncs from.`
        : t`${lockedBranch} no longer exists.`;
    case 'detached':
      return t`${where} has no branch checked out. Check out a branch to resume sync.`;
    case 'repository_changed':
      return t`${where} is now a different Git repository than the one this brain syncs from.`;
    case 'git_removed':
      return t`${where} no longer has a Git repository.`;
    case 'busy':
      return t`${where} has a Git operation in progress, such as a merge or rebase. Sync resumes when it ends.`;
    case 'unreadable':
      return t`${where} has Git data that can't be read.`;
    case 'submodule':
      return t`The folder holds a Git submodule at ${path}, which folder sync can't follow. Remove the submodule to resume sync.`;
    default:
      return [];
  }
}
