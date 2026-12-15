import type { FolderSync } from '@inkeep/openknowledge-core/schemas/cc1';
import { afterAll, describe, expect, test } from 'vitest';
import { createTempDirFactory } from '../../../../test-support/temp-dir.test-helper.ts';
import type { LocalFolderSyncApiDeps } from './folder-sync.ts';
import { buildProcedureRig, callProcedure } from './procedure-rig.test-helper.ts';

const makeTempDir = createTempDirFactory(afterAll);

function rig(folderSync?: LocalFolderSyncApiDeps) {
  return buildProcedureRig({
    contentDir: makeTempDir('folder-sync-content-'),
    skillsHome: makeTempDir('folder-sync-skills-'),
    ...(folderSync === undefined ? {} : { folderSync }),
  });
}

const PAUSED: FolderSync = {
  kind: 'paused',
  repositories: [{ path: '', lockedBranch: 'main', checkedOutBranch: 'feature' }],
  pauses: [{ kind: 'mismatch', path: '', lockedBranch: 'main', checkedOutBranch: 'feature' }],
  action: 'switch',
};

const SYNCING_FEATURE: FolderSync = {
  kind: 'syncing',
  repositories: [{ path: '', lockedBranch: 'feature', checkedOutBranch: 'feature' }],
};

function pausedHost(requested: unknown[]): LocalFolderSyncApiDeps {
  return {
    read: () => PAUSED,
    switchBranch: async (expected) => {
      requested.push(expected);
      return expected.branch === undefined || expected.branch === 'feature'
        ? { outcome: 'switched', folderSync: SYNCING_FEATURE }
        : {
            outcome: 'refused',
            refusal: {
              reason: 'not_checked_out',
              retryable: false,
              branch: expected.branch,
              checkedOutBranches: ['feature'],
            },
          };
    },
  };
}

describe('folder sync procedures', () => {
  test('a server with no folder reads as syncing with no repositories', async () => {
    expect(await callProcedure(rig(), '/v1/local/folder-sync')).toMatchObject({
      status: 200,
      body: { kind: 'syncing', repositories: [] },
    });
  });

  test('a paused host answers its pause and the way out', async () => {
    expect(await callProcedure(rig(pausedHost([])), '/v1/local/folder-sync')).toEqual(
      expect.objectContaining({ status: 200, body: PAUSED }),
    );
  });

  test('switch passes what the caller confirmed to the host and answers its result', async () => {
    const requested: unknown[] = [];
    const api = rig(pausedHost(requested));
    const confirmed = { repositories: [{ path: '', branch: 'feature' }] };

    expect(
      await callProcedure(api, '/v1/local/folder-sync/switch', { method: 'POST', body: {} }),
    ).toMatchObject({ status: 200, body: { outcome: 'switched', folderSync: SYNCING_FEATURE } });
    expect(
      await callProcedure(api, '/v1/local/folder-sync/switch', { method: 'POST', body: confirmed }),
    ).toMatchObject({ status: 200, body: { outcome: 'switched' } });
    const refused = await callProcedure(api, '/v1/local/folder-sync/switch', {
      method: 'POST',
      body: { branch: 'main' },
    });
    expect(refused).toMatchObject({ status: 409, body: { code: 'FOLDER_SYNC_NOT_CHECKED_OUT' } });
    expect((refused.body as { readonly data: unknown }).data).toEqual({
      branch: 'main',
      checkedOutBranches: ['feature'],
    });
    expect(requested).toEqual([{}, confirmed, { branch: 'main' }]);
  });

  test('a switch Git blocks answers 409 with the pauses that block it', async () => {
    const api = rig({
      read: () => PAUSED,
      switchBranch: async () => ({
        outcome: 'refused',
        refusal: {
          reason: 'blocked_by_git',
          retryable: false,
          pauses: [{ kind: 'detached', path: '', lockedBranch: 'main', checkedOutBranch: null }],
          description: 'this folder has a detached HEAD; check out main to resume',
        },
      }),
    });
    const answer = await callProcedure(api, '/v1/local/folder-sync/switch', {
      method: 'POST',
      body: {},
    });
    expect(answer).toMatchObject({ status: 409, body: { code: 'FOLDER_SYNC_BLOCKED_BY_GIT' } });
    expect((answer.body as { readonly data: unknown }).data).toEqual({
      pauses: [{ kind: 'detached', path: '', lockedBranch: 'main', checkedOutBranch: null }],
      description: 'this folder has a detached HEAD; check out main to resume',
    });
  });
});
