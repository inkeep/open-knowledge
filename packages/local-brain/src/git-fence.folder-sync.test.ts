import { NO_BRANCH_LOCK } from '@inkeep/openknowledge-daemon/git-coverage';
import { describe, expect, test } from 'vitest';
import { folderSyncOf } from './git-fence.ts';

const ON_FEATURE = new Map([['', 'feature']]);

describe('folderSyncOf', () => {
  test('a Git lock that clears by itself keeps the folder syncing', () => {
    expect(
      folderSyncOf(
        NO_BRANCH_LOCK,
        [{ kind: 'busy', coverageRoot: '', markers: ['index.lock'] }],
        ON_FEATURE,
      ),
    ).toEqual({
      kind: 'syncing',
      repositories: [{ path: '', lockedBranch: null, checkedOutBranch: 'feature' }],
    });
  });

  test('a merge in progress pauses with no way out the brain can take', () => {
    expect(
      folderSyncOf(
        NO_BRANCH_LOCK,
        [{ kind: 'busy', coverageRoot: '', markers: ['MERGE_HEAD'] }],
        ON_FEATURE,
      ),
    ).toEqual({
      kind: 'paused',
      repositories: [{ path: '', lockedBranch: null, checkedOutBranch: 'feature' }],
      pauses: [{ kind: 'busy', path: '', lockedBranch: null, checkedOutBranch: 'feature' }],
      action: null,
    });
  });

  test.each(['head-malformed', 'head-unreadable:EACCES', 'reftable-unreadable:EIO'])(
    'a held pass whose HEAD or refs cannot be read (%s) pauses as unreadable',
    (marker) => {
      expect(
        folderSyncOf(
          NO_BRANCH_LOCK,
          [{ kind: 'busy', coverageRoot: '', markers: [marker] }],
          ON_FEATURE,
        ),
      ).toEqual({
        kind: 'paused',
        repositories: [{ path: '', lockedBranch: null, checkedOutBranch: 'feature' }],
        pauses: [{ kind: 'unreadable', path: '', lockedBranch: null, checkedOutBranch: 'feature' }],
        action: null,
      });
    },
  );

  test('a submodule pauses at its own path', () => {
    expect(
      folderSyncOf(NO_BRANCH_LOCK, [{ kind: 'submodule', path: 'vendor/lib' }], ON_FEATURE),
    ).toMatchObject({
      kind: 'paused',
      pauses: [
        { kind: 'submodule', path: 'vendor/lib', lockedBranch: null, checkedOutBranch: null },
      ],
      action: null,
    });
  });

  test('a mismatch in a nested repository offers the switch and names both branches', () => {
    expect(
      folderSyncOf(
        NO_BRANCH_LOCK,
        [
          {
            kind: 'mismatch',
            coverageRoot: 'docs',
            lockedRef: 'refs/heads/main',
            checkedOutRef: 'refs/heads/topic',
          },
        ],
        new Map([
          ['', 'feature'],
          ['docs', 'topic'],
        ]),
      ),
    ).toMatchObject({
      kind: 'paused',
      pauses: [{ kind: 'mismatch', path: 'docs', lockedBranch: 'main', checkedOutBranch: 'topic' }],
      action: 'switch',
    });
  });
});
