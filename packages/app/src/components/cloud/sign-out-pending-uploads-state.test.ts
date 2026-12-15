import type { CloudSignOutPending } from '@inkeep/openknowledge-core/desktop-bridge';
import { describe, expect, test } from 'vitest';
import {
  IDLE_SIGN_OUT_PROMPT,
  isSignOutPromptOpen,
  type SignOutPromptEvent,
  type SignOutPromptState,
  type SignOutPromptStep,
  stepSignOutPrompt,
} from './sign-out-pending-uploads-state';

const ONLINE: CloudSignOutPending = { pending: 3, uploading: 2, online: true };
const OFFLINE: CloudSignOutPending = { pending: 3, uploading: 2, online: false };
const NOTHING: CloudSignOutPending = { pending: 0, uploading: 0, online: false };
const ALL_HELD: CloudSignOutPending = { pending: 2, uploading: 0, online: true };
const FEWER: CloudSignOutPending = { pending: 2, uploading: 1, online: true };

const idle = IDLE_SIGN_OUT_PROMPT;
const counting: SignOutPromptState = { kind: 'counting', request: 1, shown: false };
const countingShown: SignOutPromptState = { kind: 'counting', request: 1, shown: true };
const choose: SignOutPromptState = { kind: 'choose', pending: ONLINE };
const chooseOffline: SignOutPromptState = { kind: 'choose', pending: OFFLINE };
const waiting: SignOutPromptState = { kind: 'waiting', pending: ONLINE, polling: null };
const polling: SignOutPromptState = { kind: 'waiting', pending: ONLINE, polling: 2 };

const STATES = {
  idle,
  counting,
  countingShown,
  choose,
  chooseOffline,
  waiting,
  polling,
} as const satisfies Record<string, SignOutPromptState>;

const EVENTS = {
  'sign-out-asked': { kind: 'sign-out-asked', request: 1 },
  'count-slow': { kind: 'count-slow', request: 1 },
  'stale count-slow': { kind: 'count-slow', request: 9 },
  counted: { kind: 'counted', request: 1, pending: ONLINE },
  'counted nothing': { kind: 'counted', request: 1, pending: NOTHING },
  'stale counted': { kind: 'counted', request: 9, pending: ONLINE },
  'count-failed': { kind: 'count-failed', request: 1 },
  'stale count-failed': { kind: 'count-failed', request: 9 },
  'wait-chosen': { kind: 'wait-chosen' },
  'poll-started': { kind: 'poll-started', request: 2 },
  'another poll-started': { kind: 'poll-started', request: 3 },
  polled: { kind: 'polled', request: 2, pending: FEWER },
  'polled nothing uploading': { kind: 'polled', request: 2, pending: ALL_HELD },
  'stale polled': { kind: 'polled', request: 9, pending: ALL_HELD },
  'poll-failed': { kind: 'poll-failed', request: 2 },
  'stale poll-failed': { kind: 'poll-failed', request: 9 },
  'keep-chosen': { kind: 'keep-chosen' },
  'discard-chosen': { kind: 'discard-chosen' },
  'stay-chosen': { kind: 'stay-chosen' },
} as const satisfies Record<string, SignOutPromptEvent>;

type StateName = keyof typeof STATES;
type EventName = keyof typeof EVENTS;

const unchanged = (state: SignOutPromptState): SignOutPromptStep => ({ state, proceed: null });
const signsOut = (proceed: 'keep' | 'discard'): SignOutPromptStep => ({ state: idle, proceed });
const closes: SignOutPromptStep = { state: idle, proceed: null };

const MOVES: Partial<Record<StateName, Partial<Record<EventName, SignOutPromptStep>>>> = {
  idle: {
    'sign-out-asked': unchanged(counting),
  },
  counting: {
    'count-slow': unchanged(countingShown),
    counted: unchanged(choose),
    'counted nothing': signsOut('keep'),
    'count-failed': signsOut('keep'),
    'keep-chosen': signsOut('keep'),
    'stay-chosen': closes,
  },
  countingShown: {
    counted: unchanged(choose),
    'counted nothing': signsOut('keep'),
    'count-failed': signsOut('keep'),
    'keep-chosen': signsOut('keep'),
    'stay-chosen': closes,
  },
  choose: {
    'wait-chosen': unchanged(waiting),
    'keep-chosen': signsOut('keep'),
    'discard-chosen': signsOut('discard'),
    'stay-chosen': closes,
  },
  chooseOffline: {
    'keep-chosen': signsOut('keep'),
    'stay-chosen': closes,
  },
  waiting: {
    'poll-started': unchanged(polling),
    'another poll-started': unchanged({ kind: 'waiting', pending: ONLINE, polling: 3 }),
    'keep-chosen': signsOut('keep'),
    'stay-chosen': closes,
  },
  polling: {
    polled: unchanged({ kind: 'waiting', pending: FEWER, polling: null }),
    'polled nothing uploading': signsOut('keep'),
    'poll-failed': unchanged(waiting),
    'keep-chosen': signsOut('keep'),
    'stay-chosen': closes,
  },
};

describe('stepSignOutPrompt', () => {
  for (const [stateName, state] of Object.entries(STATES) as [StateName, SignOutPromptState][]) {
    for (const [eventName, event] of Object.entries(EVENTS) as [EventName, SignOutPromptEvent][]) {
      const expected = MOVES[stateName]?.[eventName] ?? unchanged(state);
      const label =
        expected.proceed !== null
          ? `signs out choosing ${expected.proceed}`
          : expected.state === state
            ? 'changes nothing'
            : `moves to ${expected.state.kind}`;
      test(`${stateName} + ${eventName} ${label}`, () => {
        expect(stepSignOutPrompt(state, event)).toEqual(expected);
      });
    }
  }

  test('choosing Wait with nothing still uploading signs out at once, keeping the held files', () => {
    expect(stepSignOutPrompt({ kind: 'choose', pending: ALL_HELD }, EVENTS['wait-chosen'])).toEqual(
      signsOut('keep'),
    );
  });

  test('a second Sign out while the first is being counted is not a second sign-out', () => {
    const first = stepSignOutPrompt(idle, { kind: 'sign-out-asked', request: 1 });
    const second = stepSignOutPrompt(first.state, { kind: 'sign-out-asked', request: 2 });
    const answeredSecond = stepSignOutPrompt(second.state, {
      kind: 'counted',
      request: 2,
      pending: NOTHING,
    });
    const answeredFirst = stepSignOutPrompt(second.state, {
      kind: 'counted',
      request: 1,
      pending: NOTHING,
    });
    expect([second.state, answeredSecond.proceed, answeredFirst.proceed]).toEqual([
      counting,
      null,
      'keep',
    ]);
  });

  test('a count or poll that answers after Stay signed in neither signs out nor reopens the dialog', () => {
    const stayed = stepSignOutPrompt(polling, EVENTS['stay-chosen']).state;
    for (const late of [
      EVENTS['polled nothing uploading'],
      EVENTS.polled,
      EVENTS['counted nothing'],
      EVENTS.counted,
      EVENTS['count-failed'],
    ])
      expect(stepSignOutPrompt(stayed, late)).toEqual(unchanged(idle));
  });
});

describe('isSignOutPromptOpen', () => {
  test('the dialog shows every question, and a count only once it has been slow', () => {
    expect(
      Object.fromEntries(
        Object.entries(STATES).map(([name, state]) => [name, isSignOutPromptOpen(state)]),
      ),
    ).toEqual({
      idle: false,
      counting: false,
      countingShown: true,
      choose: true,
      chooseOffline: true,
      waiting: true,
      polling: true,
    });
  });
});
