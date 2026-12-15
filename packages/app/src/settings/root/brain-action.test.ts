import { parseDeviceBrainId } from '@inkeep/openknowledge-core/names';
import { expect, test } from 'vitest';
import { PendingActionReadError } from '@/lib/data/pending-action-inputs';
import { pendingBrainAction } from './brain-action';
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
