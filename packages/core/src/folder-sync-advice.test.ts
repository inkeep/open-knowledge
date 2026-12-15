import { describe, expect, test } from 'vitest';
import {
  agentFacingPause,
  execFolderSyncWarning,
  folderSyncAction,
  folderSyncGitStep,
  folderSyncPauseAdvice,
  folderSyncRefusalMessage,
} from './folder-sync-advice.ts';
import type { FolderSync, FolderSyncPause } from './schemas/folder-sync.ts';

const MISMATCH: FolderSyncPause = {
  kind: 'mismatch',
  path: '',
  lockedBranch: 'main',
  checkedOutBranch: 'feature',
};

function paused(...pauses: [FolderSyncPause, ...FolderSyncPause[]]): FolderSync {
  return { kind: 'paused', repositories: [], pauses, action: 'switch' };
}

describe('folder sync advice for agents', () => {
  test('a branch mismatch names the locked and checked-out branches and both ways out', () => {
    expect(folderSyncPauseAdvice(MISMATCH)).toEqual({
      cause:
        'The folder is on branch feature but this brain syncs from main, so folder sync is paused',
      wayOut: 'Ask the user to check out main, or to switch the brain to feature',
    });
  });

  test('a Git operation alone is not a pause agents are told about', () => {
    expect(
      agentFacingPause(
        paused({ kind: 'busy', path: '', lockedBranch: 'main', checkedOutBranch: 'main' }),
      ),
    ).toBeUndefined();
    expect(agentFacingPause({ kind: 'syncing', repositories: [] })).toBeUndefined();
    expect(agentFacingPause(undefined)).toBeUndefined();
  });

  test('the branch cause wins over a Git operation in progress', () => {
    expect(
      agentFacingPause(
        paused(
          { kind: 'busy', path: '', lockedBranch: 'main', checkedOutBranch: 'main' },
          MISMATCH,
        ),
      ),
    ).toEqual(MISMATCH);
  });

  test('the exec warning says file reads show the other branch and never asks to re-read', () => {
    const warning = execFolderSyncWarning(paused(MISMATCH));
    expect(warning).toBe(
      "The folder is on branch feature but this brain syncs from main, so folder sync is paused. These files show the folder's checked-out branch, not this brain: an edit made with write or edit is saved in the brain and does not reach these files until folder sync resumes, so do not read a file to check an edit. Ask the user to check out main, or to switch the brain to feature.",
    );
    expect(warning).not.toMatch(/re-read/i);
  });

  test('a removed repository offers resuming sync', () => {
    expect(
      folderSyncPauseAdvice({
        kind: 'git_removed',
        path: '',
        lockedBranch: 'main',
        checkedOutBranch: null,
      }),
    ).toEqual({
      cause: 'The folder lost its Git repository while folder sync was paused on main',
      wayOut: 'Ask the user to restore the repository, or to resume sync',
    });
  });

  test('a writer refused on another branch names both branches and both ways out', () => {
    expect(folderSyncRefusalMessage('Uploading an attachment', MISMATCH, 'unused')).toBe(
      "Uploading an attachment isn't available while the folder is on feature; check out main, or sync feature instead.",
    );
  });

  describe('names that hide characters', () => {
    const HIDDEN: FolderSyncPause = {
      kind: 'mismatch',
      path: 'docs\nsub',
      lockedBranch: 'ma\u{E0041}in',
      checkedOutBranch: 'feat​ure',
    };
    const UNSAFE = /[\n​\u{E0000}-\u{E007F}]/u;

    test('pause advice spells hidden characters in branch names and paths', () => {
      expect(folderSyncPauseAdvice(HIDDEN)).toEqual({
        cause:
          'The repository at docs\\u000asub is on branch feat\\u200bure but this brain syncs from ma\\u{e0041}in, so folder sync is paused',
        wayOut:
          'Ask the user to check out ma\\u{e0041}in, or to switch the brain to feat\\u200bure',
      });
      expect(
        folderSyncPauseAdvice({
          kind: 'submodule',
          path: 'vendor\nlib',
          lockedBranch: null,
          checkedOutBranch: null,
        }).cause,
      ).toBe(
        'The folder holds a Git submodule at vendor\\u000alib, which folder sync does not follow, so folder sync is paused',
      );
    });

    test('the exec warning, Git step and refusal carry no hidden character', () => {
      expect(execFolderSyncWarning(paused(HIDDEN))).not.toMatch(UNSAFE);
      expect(folderSyncGitStep({ ...HIDDEN, kind: 'ref_missing' })).toBe(
        'restore the branch ma\\u{e0041}in',
      );
      expect(folderSyncRefusalMessage('Adding an attachment', HIDDEN, 'unused')).toBe(
        "Adding an attachment isn't available while the folder is on feat\\u200bure; check out ma\\u{e0041}in, or sync feat\\u200bure instead.",
      );
    });
  });

  test('a pause this version does not know names its kind and asks for an update', () => {
    const unknown: FolderSyncPause = {
      kind: 'sparse\ncheckout',
      path: 'docs',
      lockedBranch: 'main',
      checkedOutBranch: 'main',
    };
    expect(folderSyncPauseAdvice(unknown)).toEqual({
      cause:
        'Folder sync is paused in the repository at docs for a reason this version of OpenKnowledge does not recognize (sparse\\u000acheckout)',
      wayOut: 'Ask the user to update OpenKnowledge, then check folder sync again',
    });
    expect(folderSyncGitStep(unknown)).toBeUndefined();
  });

  test('a pause this version does not know offers no way out', () => {
    expect(folderSyncAction([{ kind: 'mismatch' }, { kind: 'sparse-checkout' }], 1)).toBeNull();
    expect(folderSyncAction([{ kind: 'mismatch' }], 1)).toBe('switch');
    expect(folderSyncAction([{ kind: 'git_removed' }], 0)).toBe('resume');
    expect(folderSyncAction([{ kind: 'detached' }], 1)).toBeNull();
  });

  test('a writer refused for any other pause gives the fence description', () => {
    expect(
      folderSyncRefusalMessage(
        'Importing this folder',
        { kind: 'detached', path: '', lockedBranch: null, checkedOutBranch: null },
        'this folder has a detached HEAD',
      ),
    ).toBe(
      "Importing this folder isn't available while folder sync is paused: this folder has a detached HEAD.",
    );
  });
});
