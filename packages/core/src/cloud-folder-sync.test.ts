import { describe, expect, test } from 'vitest';
import { cloudFolderGitPause, cloudFolderSyncOf } from './cloud-folder-sync.ts';
import { folderSyncAction } from './folder-sync-advice.ts';

function row(coverageRoot: string | null, state: string, cause: string | null = null) {
  return { coverageRoot, state, expectedRef: 'refs/heads/main', actualRef: null, cause };
}

function branchHold(rows: readonly ReturnType<typeof row>[]) {
  return {
    kind: 'branch-mismatch',
    since: 1,
    detail: { source: 'git-coverage', associations: JSON.stringify(rows) },
  };
}

describe('the way out of a Cloud folder sync pause', () => {
  test.each([
    [['mismatch'], 1, 'switch'],
    [['mismatch', 'git_removed'], 1, 'switch'],
    [['ref_missing', 'repository_changed'], 2, 'switch'],
    [['git_removed'], 0, 'resume'],
    [['mismatch', 'detached'], 1, null],
    [['git_removed', 'busy'], 0, null],
    [['submodule'], 1, null],
    [['unreadable'], 1, null],
  ] as const)('%j with %i repositories in the folder gives %s', (kinds, repositories, action) => {
    expect(
      folderSyncAction(
        kinds.map((kind) => ({ kind })),
        repositories,
      ),
    ).toBe(action);
  });

  test('a hold names each pause and the way out from all of its rows', () => {
    expect(cloudFolderGitPause(branchHold([row('', 'repository-unavailable')]))).toMatchObject({
      pauses: [{ kind: 'git_removed', path: '', lockedBranch: 'main' }],
      action: 'resume',
    });
    expect(cloudFolderGitPause(branchHold([row('', 'detached')]))).toMatchObject({
      pauses: [{ kind: 'detached' }],
      action: null,
    });
    expect(
      cloudFolderGitPause(
        branchHold([row('', 'repository-unavailable'), { ...row('docs', 'eligible') }]),
      ),
    ).toMatchObject({ action: 'switch' });
    expect(cloudFolderGitPause(branchHold([]))).toBeNull();
  });

  test('a coverage answer lists repositories and pauses by path, and a settling row is no pause', () => {
    const head = { kind: 'branch', ref: 'refs/heads/dev' };
    expect(
      cloudFolderSyncOf({
        repositories: [
          { coverageRoot: 'b', head, chosenRef: 'refs/heads/main' },
          { coverageRoot: 'a', head: { kind: 'detached' }, chosenRef: null },
        ],
        associations: [
          row('b', 'branch-mismatch'),
          row('a', 'unverified', 'git-settling'),
          row('', 'repository-unavailable'),
        ],
      }),
    ).toEqual({
      kind: 'paused',
      repositories: [
        { path: 'a', lockedBranch: null, checkedOutBranch: null },
        { path: 'b', lockedBranch: 'main', checkedOutBranch: 'dev' },
      ],
      pauses: [
        { kind: 'git_removed', path: '', lockedBranch: 'main', checkedOutBranch: null },
        { kind: 'mismatch', path: 'b', lockedBranch: 'main', checkedOutBranch: null },
      ],
      action: 'switch',
    });
  });
});
