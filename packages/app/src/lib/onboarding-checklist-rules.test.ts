import { describe, expect, test } from 'vitest';
import {
  checklistProgress,
  deviceChecklistStarts,
  someoneInvited,
} from './onboarding-checklist-rules';

describe('the checklist for brains on this computer', () => {
  test.each([
    { when: 'on home with no brains', brainCount: 0, brainOpen: false, openBrainFiles: null },
    {
      when: 'in the only brain, while it is empty',
      brainCount: 1,
      brainOpen: true,
      openBrainFiles: 0,
    },
  ])('starts $when', (facts) => {
    expect(deviceChecklistStarts(facts)).toBe(true);
  });

  test.each([
    {
      when: 'before the brains are listed',
      brainCount: null,
      brainOpen: false,
      openBrainFiles: null,
    },
    {
      when: 'on home beside a brain whose files are unknown',
      brainCount: 1,
      brainOpen: false,
      openBrainFiles: null,
    },
    {
      when: 'in an empty brain beside another brain',
      brainCount: 2,
      brainOpen: true,
      openBrainFiles: 0,
    },
    {
      when: 'in the only brain once it has a file',
      brainCount: 1,
      brainOpen: true,
      openBrainFiles: 1,
    },
    {
      when: 'in the only brain before its files are counted',
      brainCount: 1,
      brainOpen: true,
      openBrainFiles: null,
    },
  ])('does not start $when', (facts) => {
    expect(deviceChecklistStarts(facts)).toBe(false);
  });
});

const PENDING = { kind: 'workspace', status: 'pending' } as const;
const YOU = { user: { userId: 'usr_you' } };
const THEM = { user: { userId: 'usr_them' } };

describe('whether someone has been invited to a workspace', () => {
  test.for([
    ['nobody but you, and no invitations', [YOU], [], false],
    ['another member', [YOU, THEM], [], true],
    ['another member, before you are listed', [THEM], [], true],
    ['a pending workspace invitation', [YOU], [PENDING], true],
    ['only an accepted invitation', [YOU], [{ kind: 'workspace', status: 'accepted' }], false],
    ['only a pending document invitation', [YOU], [{ kind: 'document', status: 'pending' }], false],
    ['only an invitation of a kind this app does not know', [YOU], [{ kind: 'unknown' }], false],
  ] as const)('%s', ([, members, invitations, invited]) => {
    expect(someoneInvited({ you: YOU.user.userId, members, invitations })).toBe(invited);
  });
});

describe('checklist progress', () => {
  test('counts Invite someone only where it shows', () => {
    expect(
      checklistProgress({ brain: true, file: false, invited: false, usedAgents: true }),
    ).toEqual({ done: 2, total: 4 });
    expect(
      checklistProgress({ brain: true, file: false, invited: null, usedAgents: true }),
    ).toEqual({ done: 2, total: 3 });
  });
});
