import { createLocalApiClient } from '@inkeep/openknowledge-core/local-api';
import type { FolderSync } from '@inkeep/openknowledge-core/schemas/cc1';
import { afterEach, expect, test, vi } from 'vitest';
import { publicApiError } from '@/test-utils/brain-api-fetch.test-helper';
import { switchBrainScope } from './brain-scope';
import { getFolderSync, setFolderSync } from './folder-sync-store';
import { folderSyncWayOut, requestFolderSyncSwitch } from './folder-sync-switch';

const rig = vi.hoisted(() => ({
  switch: vi.fn<(input: { branch?: string }) => Promise<unknown>>(),
}));

vi.mock('./local-api-client', () => ({
  connectLocalApi: async () => ({ folderSync: { switch: rig.switch } }),
}));

const FIRST_BRAIN_SYNCING: FolderSync = {
  kind: 'syncing',
  repositories: [{ path: '', lockedBranch: 'feature', checkedOutBranch: 'feature' }],
};

const OTHER_BRAIN_PAUSED: FolderSync = {
  kind: 'paused',
  repositories: [{ path: 'docs', lockedBranch: 'main', checkedOutBranch: 'release' }],
  pauses: [{ kind: 'mismatch', path: 'docs', lockedBranch: 'main', checkedOutBranch: 'release' }],
  action: 'switch',
};

afterEach(() => {
  setFolderSync(undefined);
  rig.switch.mockReset();
  vi.restoreAllMocks();
});

test('a switch answer for this brain shows its new state', async () => {
  rig.switch.mockResolvedValue({ outcome: 'switched', folderSync: FIRST_BRAIN_SYNCING });

  const answer = await requestFolderSyncSwitch({
    action: 'switch',
    branches: ['feature'],
    expected: 'feature',
    confirmed: [{ path: '', branch: 'feature' }],
  });

  expect(answer).toEqual({ kind: 'switched' });
  expect(getFolderSync()).toEqual(FIRST_BRAIN_SYNCING);
});

test('a switch answer that arrives after another brain opened leaves that brain state alone', async () => {
  const answer = Promise.withResolvers<unknown>();
  rig.switch.mockReturnValue(answer.promise);
  const pending = requestFolderSyncSwitch({
    action: 'switch',
    branches: ['feature'],
    expected: 'feature',
    confirmed: [{ path: '', branch: 'feature' }],
  });
  await vi.waitFor(() => expect(rig.switch).toHaveBeenCalledOnce());

  switchBrainScope({ brainPath: '/p/other' });
  setFolderSync(OTHER_BRAIN_PAUSED);
  answer.resolve({ outcome: 'switched', folderSync: FIRST_BRAIN_SYNCING });
  await pending;

  expect(getFolderSync()).toEqual(OTHER_BRAIN_PAUSED);
});

test('a switch that runs out of time after it was sent may have been applied', async () => {
  rig.switch.mockRejectedValue(
    Object.assign(new Error('The operation timed out.'), { name: 'TimeoutError' }),
  );
  vi.spyOn(console, 'warn').mockImplementation(() => {});

  const answer = await requestFolderSyncSwitch({
    action: 'switch',
    branches: ['feature'],
    expected: 'feature',
    confirmed: [{ path: '', branch: 'feature' }],
  });

  expect(answer).toEqual({ kind: 'may-have-applied' });
});

test('a switch answered 503 under a code this build does not know may have been applied', async () => {
  const laterOutage = await createLocalApiClient({
    origin: 'http://127.0.0.1:4321',
    validation: 'full',
    fetch: async () =>
      publicApiError(503, 'A_CODE_THIS_BUILD_DOES_NOT_KNOW', 'A_CODE_THIS_BUILD_DOES_NOT_KNOW'),
  })
    .folderSync.switch({ branch: 'feature' })
    .then(
      () => expect.unreachable('the switch resolved'),
      (error: unknown) => error,
    );
  rig.switch.mockRejectedValue(laterOutage);
  vi.spyOn(console, 'warn').mockImplementation(() => {});

  const answer = await requestFolderSyncSwitch({
    action: 'switch',
    branches: ['feature'],
    expected: 'feature',
    confirmed: [{ path: '', branch: 'feature' }],
  });

  expect(answer).toEqual({ kind: 'may-have-applied' });
});

test('a paused brain offers no way out for an action this version does not know', () => {
  expect(folderSyncWayOut({ ...OTHER_BRAIN_PAUSED, action: 'rebase' })).toBeNull();
  expect(folderSyncWayOut({ ...OTHER_BRAIN_PAUSED, action: 'resume' })).toEqual({
    action: 'resume',
  });
});
