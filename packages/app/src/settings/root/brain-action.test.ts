import { parseDeviceBrainId } from '@inkeep/openknowledge-core/names';
import { createPublicApiClient } from '@inkeep/openknowledge-core/public-api';
import { MutationObserver, QueryClient } from '@tanstack/react-query';
import { expect, test, vi } from 'vitest';
import { PendingActionReadError } from '@/lib/data/pending-action-inputs';
import { publicApiError } from '@/test-utils/brain-api-fetch.test-helper';
import { type BrainActionDefinition, brainActionOptions, pendingBrainAction } from './brain-action';
import { brainTrashKey, restoreBrainTrashEntry } from './brain-trash';
import type { BrainSettingsPlace } from './settings-root';

const brainId = parseDeviceBrainId('5f3b2a1c-0d9e-4c8b-a7f6-1e2d3c4b5a69');
if (brainId === undefined) throw new Error('the fixture brain id does not parse');
const PLACE: BrainSettingsPlace = {
  brain: { host: 'device', brainId },
  connect: () => Promise.reject(new Error('the guard reads no brain')),
};

test('a pending restore can only be read against a list the restore reads again after every outcome that keeps it', () => {
  expect(pendingBrainAction(PLACE, restoreBrainTrashEntry, brainTrashKey(PLACE)).readKey).toEqual(
    brainTrashKey(PLACE),
  );
  expect(() => pendingBrainAction(PLACE, restoreBrainTrashEntry, ['ok-brain-elsewhere'])).toThrow(
    PendingActionReadError,
  );
});

test('a pending restore is refused against its list when the section keeps it through a failure the restore does not read the list again after', () => {
  expect(() =>
    pendingBrainAction(PLACE, restoreBrainTrashEntry, brainTrashKey(PLACE), { failed: true }),
  ).toThrow(PendingActionReadError);
});

test('a restore answered 503 under a code this build does not know is checked against the brain, which confirms it', async () => {
  const api = createPublicApiClient({
    connection: { connectionType: 'cli' },
    origin: 'https://brain.test',
    validation: 'except-outputs',
    fetch: async () =>
      publicApiError(503, 'A_CODE_THIS_BUILD_DOES_NOT_KNOW', 'A_CODE_THIS_BUILD_DOES_NOT_KNOW'),
  });
  const read = vi.fn(async () => 'restored' as const);
  const restore: BrainActionDefinition<string, unknown, 'restored'> = {
    action: 'brains.trash.restore',
    send: (connection, entryId) =>
      connection.api.brains.trash.restore({ brainId: connection.brainId, entryId }),
    read,
    landed: (answer) => answer === 'restored',
    notFoundMayNameInput: false,
    staleReads: () => [],
  };
  const place: BrainSettingsPlace = {
    ...PLACE,
    connect: async () => ({ api, brainId: 'brain-one' }),
  };

  await expect(
    new MutationObserver(new QueryClient(), brainActionOptions(place, restore)).mutate('entry-one'),
  ).resolves.toBeUndefined();
  expect(read).toHaveBeenCalledOnce();
});
