import type {
  FolderSync,
  FolderSyncAction,
  FolderSyncPause,
  FolderSyncPauseKind,
} from './schemas/folder-sync.ts';
import { escapeNameForDisplay } from './unsafe-name-characters.ts';

const ACTION_ALLOWING_PAUSES: ReadonlySet<string> = new Set<FolderSyncPauseKind>([
  'lock_unreadable',
  'mismatch',
  'ref_missing',
  'repository_changed',
  'git_removed',
]);

export function folderSyncAction(
  pauses: readonly Pick<FolderSyncPause, 'kind'>[],
  repositoryCount: number,
): FolderSyncAction | null {
  if (!pauses.every(({ kind }) => ACTION_ALLOWING_PAUSES.has(kind))) return null;
  return repositoryCount === 0 ? 'resume' : 'switch';
}

export interface FolderSyncPauseAdvice {
  readonly cause: string;
  readonly wayOut: string;
}

export function agentFacingPause(folderSync: FolderSync | undefined): FolderSyncPause | undefined {
  return folderSync?.kind === 'paused'
    ? folderSync.pauses.find(({ kind }) => kind !== 'busy')
    : undefined;
}

function displayed(pause: FolderSyncPause): FolderSyncPause {
  const { lockedBranch, checkedOutBranch } = pause;
  return {
    ...pause,
    path: escapeNameForDisplay(pause.path),
    lockedBranch: lockedBranch === null ? null : escapeNameForDisplay(lockedBranch),
    checkedOutBranch: checkedOutBranch === null ? null : escapeNameForDisplay(checkedOutBranch),
  };
}

function where(pause: FolderSyncPause): string {
  return pause.path === '' ? 'The folder' : `The repository at ${pause.path}`;
}

function switchTo(checkedOut: string | null): string {
  return checkedOut === null ? '' : `, or to switch the brain to ${checkedOut}`;
}

export function folderSyncGitStep(pause: FolderSyncPause): string | undefined {
  return gitStep(displayed(pause));
}

function gitStep(pause: FolderSyncPause): string | undefined {
  const locked = pause.lockedBranch;
  switch (pause.kind) {
    case 'lock_unreadable':
      return undefined;
    case 'mismatch':
      return `check out ${locked ?? 'the branch this brain syncs from'}`;
    case 'detached':
      return `check out ${locked ?? 'a branch'}`;
    case 'ref_missing':
      return `restore the branch ${locked ?? ''}`;
    case 'repository_changed':
      return 'restore the original repository';
    case 'git_removed':
      return 'restore the repository';
    case 'unreadable':
      return 'make the repository readable again';
    case 'submodule':
      return 'remove the submodule';
    case 'busy':
      return 'finish or abort the Git operation';
    default:
      return undefined;
  }
}

export function folderSyncPauseAdvice(raw: FolderSyncPause): FolderSyncPauseAdvice {
  const pause = displayed(raw);
  const locked = pause.lockedBranch;
  const checkedOut = pause.checkedOutBranch;
  const syncsFrom = locked === null ? '' : ` this brain syncs from ${locked}`;
  const askTo = `Ask the user to ${gitStep(pause)}`;
  switch (pause.kind) {
    case 'lock_unreadable':
      return {
        cause:
          "This brain's record of which branch it syncs from can't be read, so folder sync is paused",
        wayOut: `Ask the user to sync this brain from ${checkedOut ?? 'the checked-out branch'}`,
      };
    case 'mismatch':
      return {
        cause: `${where(pause)} is on branch ${checkedOut ?? 'another branch'} but${syncsFrom || ' this brain syncs from another branch'}, so folder sync is paused`,
        wayOut: `${askTo}${switchTo(checkedOut)}`,
      };
    case 'detached':
      return {
        cause: `${where(pause)} has no branch checked out (a detached HEAD), so folder sync is paused`,
        wayOut: askTo,
      };
    case 'ref_missing':
      return {
        cause: `The branch ${locked ?? ''} this brain syncs from no longer exists${checkedOut === null ? '' : ` and the folder is on ${checkedOut}`}, so folder sync is paused`,
        wayOut: `${askTo}${switchTo(checkedOut)}`,
      };
    case 'repository_changed':
      return {
        cause: `${where(pause)} is a different Git repository than the one this brain syncs from, so folder sync is paused`,
        wayOut: `${askTo}${switchTo(checkedOut)}`,
      };
    case 'git_removed':
      return {
        cause: `${where(pause)} lost its Git repository while folder sync was paused${locked === null ? '' : ` on ${locked}`}`,
        wayOut: `${askTo}, or to resume sync`,
      };
    case 'unreadable':
      return {
        cause: `The Git metadata of ${pause.path === '' ? 'the folder' : `the repository at ${pause.path}`} cannot be read, so folder sync is paused`,
        wayOut: askTo,
      };
    case 'submodule':
      return {
        cause: `The folder holds a Git submodule at ${pause.path}, which folder sync does not follow, so folder sync is paused`,
        wayOut: askTo,
      };
    case 'busy':
      return {
        cause: `A Git operation such as a merge or rebase is in progress in ${pause.path === '' ? 'the folder' : `the repository at ${pause.path}`}, so folder sync is paused`,
        wayOut: askTo,
      };
    default:
      return {
        cause: `Folder sync is paused in ${pause.path === '' ? 'the folder' : `the repository at ${pause.path}`} for a reason this version of OpenKnowledge does not recognize (${escapeNameForDisplay(pause.kind)})`,
        wayOut: 'Ask the user to update OpenKnowledge, then check folder sync again',
      };
  }
}

export function execFolderSyncWarning(folderSync: FolderSync | undefined): string | undefined {
  const pause = agentFacingPause(folderSync);
  if (pause === undefined) return undefined;
  const { cause, wayOut } = folderSyncPauseAdvice(pause);
  return `${cause}. These files show the folder's checked-out branch, not this brain: an edit made with write or edit is saved in the brain and does not reach these files until folder sync resumes, so do not read a file to check an edit. ${wayOut}.`;
}

export function folderSyncRefusalMessage(
  action: string,
  pause: FolderSyncPause,
  description: string,
): string {
  const { kind, lockedBranch, checkedOutBranch } = displayed(pause);
  return kind === 'mismatch' && lockedBranch !== null && checkedOutBranch !== null
    ? `${action} isn't available while the folder is on ${checkedOutBranch}; check out ${lockedBranch}, or sync ${checkedOutBranch} instead.`
    : `${action} isn't available while folder sync is paused: ${description}.`;
}
