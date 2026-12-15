import { describe, expect, it } from 'vitest';
import type { ShellBrain } from './shell-lists';
import {
  classifyWorkspaceHome,
  SETTING_UP_POLL_AFTER_FAILURE_MS,
  SETTING_UP_POLL_MS,
  settingUpPoll,
} from './workspace-home-state';

function brain(name: string, availability: ShellBrain['availability']): ShellBrain {
  return {
    brainId: `prj_${name}`,
    name,
    description: '',
    alias: name.toLowerCase(),
    audience: 'team',
    availability,
    lastOpenedAt: null,
  };
}

const ready = brain('Handbook', 'ready');
const settingUp = brain('Roadmap', 'setting-up');
const unavailable = brain('Archive', 'unavailable');

describe('classifyWorkspaceHome', () => {
  it.each([
    { read: 'not answered yet', brains: null, failed: false, view: { kind: 'loading' } },
    { read: 'failed with nothing shown', brains: null, failed: true, view: { kind: 'failed' } },
    { read: 'answered with no brains', brains: [], failed: false, view: { kind: 'empty' } },
    {
      read: 'not answered yet while they reopen',
      brains: null,
      failed: false,
      wait: 'restoring',
      view: { kind: 'restoring' },
    },
    {
      read: 'failed with nothing shown while they reopen',
      brains: null,
      failed: true,
      wait: 'restoring',
      view: { kind: 'failed' },
    },
    {
      read: 'answered with no brains while they reopen',
      brains: [],
      failed: false,
      wait: 'restoring',
      view: { kind: 'restoring' },
    },
    {
      read: 'answered with brains while others reopen',
      brains: [ready],
      failed: false,
      wait: 'restoring',
      view: { kind: 'listed', brains: [ready] },
    },
    {
      read: 'not answered yet while their permission change is pending',
      brains: null,
      failed: false,
      wait: 'membership',
      view: { kind: 'membership-pending' },
    },
    {
      read: 'failed before answering while their permission change is pending',
      brains: null,
      failed: true,
      wait: 'membership',
      view: { kind: 'failed' },
    },
    {
      read: 'answered with no brains while their permission change is pending',
      brains: [],
      failed: false,
      wait: 'membership',
      view: { kind: 'membership-pending' },
    },
    {
      read: 'answered with brains while their permission change is pending',
      brains: [ready],
      failed: false,
      wait: 'membership',
      view: { kind: 'listed', brains: [ready] },
    },
    {
      read: 'answered with brains',
      brains: [ready, settingUp],
      failed: false,
      view: { kind: 'listed', brains: [ready, settingUp] },
    },
    {
      read: 'failed again after listing brains',
      brains: [ready],
      failed: true,
      view: { kind: 'listed', brains: [ready] },
    },
    {
      read: 'failed again after answering with no brains',
      brains: [],
      failed: true,
      view: { kind: 'failed' },
    },
    {
      read: 'failed again after answering with no brains while they reopen',
      brains: [],
      failed: true,
      wait: 'restoring',
      view: { kind: 'restoring' },
    },
  ] as const)('shows $view.kind when the list read $read', (row) => {
    const wait = 'wait' in row ? row.wait : null;
    expect(classifyWorkspaceHome(row.brains, row.failed, wait)).toEqual(row.view);
  });

  it.each([
    { read: 'answered with brains', brains: [ready], failed: false, view: { kind: 'loading' } },
    { read: 'answered with no brains', brains: [], failed: false, view: { kind: 'loading' } },
    { read: 'failed with nothing shown', brains: null, failed: true, view: { kind: 'loading' } },
    {
      read: 'answered with no brains while they reopen',
      brains: [],
      failed: false,
      wait: 'restoring',
      view: { kind: 'restoring' },
    },
    {
      read: 'failed before answering while their permission change is pending',
      brains: null,
      failed: true,
      wait: 'membership',
      view: { kind: 'failed' },
    },
    {
      read: 'answered with brains while their permission change is pending',
      brains: [ready],
      failed: false,
      wait: 'membership',
      view: { kind: 'listed', brains: [ready] },
    },
  ] as const)('shows $view.kind when the list read $read before the shared files settle', (row) => {
    const wait = 'wait' in row ? row.wait : null;
    expect(classifyWorkspaceHome(row.brains, row.failed, wait, true)).toEqual(row.view);
  });
});

describe('settingUpPoll', () => {
  it.each([
    { when: 'nothing is listed yet', brains: null, poll: false },
    { when: 'every brain is ready', brains: [ready, unavailable], poll: false },
    { when: 'a brain is setting up', brains: [ready, settingUp], poll: SETTING_UP_POLL_MS },
  ])('when $when and the last read answered, the list poll is $poll', ({ brains, poll }) => {
    expect(settingUpPoll(brains, false)).toBe(poll);
  });

  it.each([
    { when: 'every brain is ready', brains: [ready], poll: false },
    {
      when: 'a brain is setting up',
      brains: [settingUp],
      poll: SETTING_UP_POLL_AFTER_FAILURE_MS,
    },
  ])('when $when and the last read failed, the list poll is $poll', ({ brains, poll }) => {
    expect(settingUpPoll(brains, true)).toBe(poll);
  });

  it('polls less often after a failed read than after an answered one', () => {
    expect(SETTING_UP_POLL_AFTER_FAILURE_MS).toBeGreaterThan(SETTING_UP_POLL_MS);
  });
});
