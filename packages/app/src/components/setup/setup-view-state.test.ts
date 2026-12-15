import { describe, expect, test } from 'vitest';
import { deriveSetupView, type SetupViewInputs, viewHoldsCreate } from './setup-view-state';

const JOIN: SetupViewInputs = {
  step: 'join',
  checkFailed: false,
  joinHasContent: true,
  sharedFilesShown: false,
  stayOnCreate: false,
};

describe('the join-or-create view', () => {
  test.each([
    ['a failed check shows both', { checkFailed: true }, 'both', 'setup'],
    [
      'a failed check shows both on the create step',
      { checkFailed: true, step: 'create' },
      'both',
      'setup',
    ],
    ['something to join shows the join step', {}, 'join', 'join'],
    ['the create step shows create', { step: 'create' }, 'create', 'create'],
    ['nothing to join shows create', { joinHasContent: false }, 'create', 'create'],
    ['the details step shows details', { step: 'details' }, 'details', 'setup'],
    [
      'a failed check leaves the details step alone',
      { checkFailed: true, step: 'details' },
      'details',
      'setup',
    ],
    [
      'the join-details step shows join-details',
      { step: 'join-details' },
      'join-details',
      'join-details',
    ],
    [
      'a failed check and shared files leave the join-details step alone',
      { step: 'join-details', checkFailed: true, sharedFilesShown: true },
      'join-details',
      'join-details',
    ],
    ['held on create after nothing to join', { stayOnCreate: true }, 'create', 'create'],
    ['shared files keep the page heading on join', { sharedFilesShown: true }, 'join', 'setup'],
    [
      'shared files keep the page heading on create',
      { step: 'create', sharedFilesShown: true },
      'create',
      'setup',
    ],
  ] as const)('%s', (_name, change, kind, heading) => {
    expect(deriveSetupView({ ...JOIN, ...change })).toEqual({ kind, heading });
  });

  test.each([
    ['holds create on the join step with nothing to join', { joinHasContent: false }, true],
    ['lets the join step show with something to join', {}, false],
    [
      'does not hold create when the check failed',
      { joinHasContent: false, checkFailed: true },
      false,
    ],
    ['does not hold create on the create step', { joinHasContent: false, step: 'create' }, false],
    ['does not hold create twice', { joinHasContent: false, stayOnCreate: true }, false],
  ] as const)('%s', (_name, change, holds) => {
    expect(viewHoldsCreate({ ...JOIN, ...change })).toBe(holds);
  });
});
