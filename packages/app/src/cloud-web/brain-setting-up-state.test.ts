import { describe, expect, it } from 'vitest';
import { classifySettingUpBrain } from './brain-setting-up-state';
import type { ShellBrain } from './shell-lists';

const brainId = '11111111-2222-4333-8444-555555555555';

function listed(availability: ShellBrain['availability'], id = brainId): ShellBrain {
  return {
    brainId: id,
    name: 'Roadmap',
    description: '',
    alias: 'roadmap',
    audience: 'team',
    availability,
    lastOpenedAt: null,
  };
}

describe('a brain whose setting-up page is open', () => {
  it.each<{
    name: string;
    brains: readonly ShellBrain[] | null;
    readFailed?: boolean;
    kind: string;
  }>([
    { name: 'before the list is read', brains: null, kind: 'waiting' },
    {
      name: 'while the list shows it setting up',
      brains: [listed('setting-up')],
      kind: 'waiting',
    },
    { name: 'once the list shows it ready', brains: [listed('ready')], kind: 'recheck' },
    {
      name: 'once the list shows it unavailable',
      brains: [listed('unavailable')],
      kind: 'recheck',
    },
    { name: 'once the list no longer has it', brains: [], kind: 'recheck' },
    {
      name: 'when only another brain is setting up',
      brains: [listed('setting-up', '22222222-2222-4333-8444-555555555555')],
      kind: 'recheck',
    },
    {
      name: 'when the list read failed before any answer',
      brains: null,
      readFailed: true,
      kind: 'recheck',
    },
    {
      name: 'when the list read failed after showing it setting up',
      brains: [listed('setting-up')],
      readFailed: true,
      kind: 'recheck',
    },
  ])('$kind $name', ({ brains, readFailed = false, kind }) => {
    expect(classifySettingUpBrain(brains, readFailed, brainId)).toEqual({ kind });
  });
});
