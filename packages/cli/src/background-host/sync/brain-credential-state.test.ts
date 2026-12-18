import { describe, expect, test } from 'vitest';
import {
  BRAIN_CREDENTIAL_UNREAD,
  type BrainCredentialEvent,
  type BrainCredentialState,
  CREDENTIAL_RENEW_LEAD_MS,
  stepBrainCredential,
  usableCredential,
} from './brain-credential-state.ts';

const NOW = 1_000_000;
const credential = { mode: 'bearer', accessToken: 'token', expiresAt: NOW + 600_000 } as const;
const renewed = { mode: 'bearer', accessToken: 'renewed', expiresAt: NOW + 900_000 } as const;

const OK = { kind: 'ok' } as const;
const RETRYING = { kind: 'retrying' } as const;
const DELETED = { kind: 'deleted' } as const;
const STATES = {
  unread: BRAIN_CREDENTIAL_UNREAD,
  held: { revision: 4, held: { kind: 'held', credential, principal: 'user-1' }, refresh: OK },
  'held, retrying': {
    revision: 4,
    held: { kind: 'held', credential, principal: 'user-1' },
    refresh: RETRYING,
  },
  'none, sign-in required': { revision: 2, held: { kind: 'none' }, refresh: OK },
  'brain deleted': { revision: 6, held: { kind: 'none' }, refresh: DELETED },
} satisfies Record<string, BrainCredentialState>;

const EVENTS = {
  'signed-out': { kind: 'signed-out' },
  'authorized, same principal': { kind: 'authorized', credential: renewed, principal: 'user-1' },
  'authorized, other principal': { kind: 'authorized', credential: renewed, principal: 'user-2' },
  'refresh-failed': { kind: 'refresh-failed', reason: 'other' },
  'refresh-failed, sign-in required': { kind: 'refresh-failed', reason: 'sign-in-required' },
  reset: { kind: 'reset' },
  'brain deleted': { kind: 'deleted' },
} satisfies Record<string, BrainCredentialEvent>;

const TIMERS = {
  renew: { kind: 'renew', inMs: renewed.expiresAt - NOW - CREDENTIAL_RENEW_LEAD_MS },
  retry: { kind: 'retry', inMs: 30_000 },
  cancel: { kind: 'cancel' },
  keep: { kind: 'keep' },
};
const heldRenewed = (principal: string) =>
  ({ kind: 'held', credential: renewed, principal }) as const;

type Expected = {
  readonly revision: number;
  readonly held: BrainCredentialState['held'];
  readonly refresh: BrainCredentialState['refresh']['kind'];
  readonly timer: keyof typeof TIMERS;
  readonly announce: boolean;
};

const NOTHING_AFTER_A_DELETION: Expected = {
  revision: 6,
  held: { kind: 'none' },
  refresh: 'deleted',
  timer: 'keep',
  announce: false,
};

const EXPECTED: Record<keyof typeof EVENTS, Record<keyof typeof STATES, Expected>> = {
  'signed-out': {
    unread: { revision: 0, held: { kind: 'none' }, refresh: 'ok', timer: 'keep', announce: true },
    held: { revision: 5, held: { kind: 'none' }, refresh: 'ok', timer: 'keep', announce: true },
    'held, retrying': {
      revision: 5,
      held: { kind: 'none' },
      refresh: 'ok',
      timer: 'keep',
      announce: true,
    },
    'none, sign-in required': {
      revision: 2,
      held: { kind: 'none' },
      refresh: 'ok',
      timer: 'keep',
      announce: true,
    },
    'brain deleted': NOTHING_AFTER_A_DELETION,
  },
  'authorized, same principal': {
    unread: {
      revision: 1,
      held: heldRenewed('user-1'),
      refresh: 'ok',
      timer: 'renew',
      announce: true,
    },
    held: {
      revision: 4,
      held: heldRenewed('user-1'),
      refresh: 'ok',
      timer: 'renew',
      announce: true,
    },
    'held, retrying': {
      revision: 4,
      held: heldRenewed('user-1'),
      refresh: 'ok',
      timer: 'renew',
      announce: true,
    },
    'none, sign-in required': {
      revision: 3,
      held: heldRenewed('user-1'),
      refresh: 'ok',
      timer: 'renew',
      announce: true,
    },
    'brain deleted': NOTHING_AFTER_A_DELETION,
  },
  'authorized, other principal': {
    unread: {
      revision: 1,
      held: heldRenewed('user-2'),
      refresh: 'ok',
      timer: 'renew',
      announce: true,
    },
    held: {
      revision: 5,
      held: heldRenewed('user-2'),
      refresh: 'ok',
      timer: 'renew',
      announce: true,
    },
    'held, retrying': {
      revision: 5,
      held: heldRenewed('user-2'),
      refresh: 'ok',
      timer: 'renew',
      announce: true,
    },
    'none, sign-in required': {
      revision: 3,
      held: heldRenewed('user-2'),
      refresh: 'ok',
      timer: 'renew',
      announce: true,
    },
    'brain deleted': NOTHING_AFTER_A_DELETION,
  },
  'refresh-failed': {
    unread: {
      revision: 0,
      held: { kind: 'none' },
      refresh: 'retrying',
      timer: 'retry',
      announce: false,
    },
    held: {
      revision: 4,
      held: { kind: 'held', credential, principal: 'user-1' },
      refresh: 'retrying',
      timer: 'retry',
      announce: false,
    },
    'held, retrying': {
      revision: 4,
      held: { kind: 'held', credential, principal: 'user-1' },
      refresh: 'retrying',
      timer: 'retry',
      announce: false,
    },
    'none, sign-in required': {
      revision: 2,
      held: { kind: 'none' },
      refresh: 'retrying',
      timer: 'retry',
      announce: false,
    },
    'brain deleted': NOTHING_AFTER_A_DELETION,
  },
  'refresh-failed, sign-in required': {
    unread: {
      revision: 0,
      held: { kind: 'none' },
      refresh: 'ok',
      timer: 'cancel',
      announce: false,
    },
    held: {
      revision: 4,
      held: { kind: 'held', credential, principal: 'user-1' },
      refresh: 'ok',
      timer: 'cancel',
      announce: false,
    },
    'held, retrying': {
      revision: 4,
      held: { kind: 'held', credential, principal: 'user-1' },
      refresh: 'ok',
      timer: 'cancel',
      announce: false,
    },
    'none, sign-in required': {
      revision: 2,
      held: { kind: 'none' },
      refresh: 'ok',
      timer: 'cancel',
      announce: false,
    },
    'brain deleted': NOTHING_AFTER_A_DELETION,
  },
  reset: {
    unread: { revision: 1, held: { kind: 'none' }, refresh: 'ok', timer: 'cancel', announce: true },
    held: { revision: 5, held: { kind: 'none' }, refresh: 'ok', timer: 'cancel', announce: true },
    'held, retrying': {
      revision: 5,
      held: { kind: 'none' },
      refresh: 'ok',
      timer: 'cancel',
      announce: true,
    },
    'none, sign-in required': {
      revision: 3,
      held: { kind: 'none' },
      refresh: 'ok',
      timer: 'cancel',
      announce: true,
    },
    'brain deleted': NOTHING_AFTER_A_DELETION,
  },
  'brain deleted': {
    unread: {
      revision: 0,
      held: { kind: 'none' },
      refresh: 'deleted',
      timer: 'cancel',
      announce: true,
    },
    held: {
      revision: 5,
      held: { kind: 'none' },
      refresh: 'deleted',
      timer: 'cancel',
      announce: true,
    },
    'held, retrying': {
      revision: 5,
      held: { kind: 'none' },
      refresh: 'deleted',
      timer: 'cancel',
      announce: true,
    },
    'none, sign-in required': {
      revision: 2,
      held: { kind: 'none' },
      refresh: 'deleted',
      timer: 'cancel',
      announce: true,
    },
    'brain deleted': NOTHING_AFTER_A_DELETION,
  },
};

describe('the per-brain credential transitions', () => {
  const cells = Object.entries(EXPECTED).flatMap(([event, row]) =>
    Object.entries(row).map(
      ([state, expected]) =>
        [event as keyof typeof EVENTS, state as keyof typeof STATES, expected] as const,
    ),
  );

  test('covers every event in every state', () => {
    expect(cells).toHaveLength(Object.keys(EVENTS).length * Object.keys(STATES).length);
  });

  test.each(cells)('%s while %s', (event, state, expected) => {
    const outcome = stepBrainCredential(STATES[state], EVENTS[event], NOW);
    const { timer, announce, refresh, ...next } = expected;
    expect(outcome.next).toEqual({ ...next, refresh: { kind: refresh } });
    expect(outcome.timer).toEqual(TIMERS[timer]);
    expect(outcome.announce).toBe(announce);
  });
});

test('a held credential is usable only until it expires, and a failing refresh keeps it usable', () => {
  const failing = stepBrainCredential(
    STATES.held,
    { kind: 'refresh-failed', reason: 'other' },
    NOW,
  ).next;
  expect(usableCredential(failing, NOW)).toEqual(credential);
  expect(usableCredential(failing, credential.expiresAt)).toBeNull();
  expect(usableCredential(BRAIN_CREDENTIAL_UNREAD, NOW)).toBeNull();
});

test('a missing-brain wait ends on sign-out and falls back to thirty seconds on any other failure', () => {
  const waiting = stepBrainCredential(
    STATES.held,
    { kind: 'refresh-failed', reason: 'not-found' },
    NOW,
  ).next;
  expect(waiting.refresh).toEqual({ kind: 'not-found', inMs: 30_000 });
  const signedOut = stepBrainCredential(waiting, { kind: 'signed-out' }, NOW);
  expect(signedOut.next.refresh).toEqual({ kind: 'ok' });
  expect(signedOut.timer).toEqual({ kind: 'cancel' });
  const doubled = stepBrainCredential(
    waiting,
    { kind: 'refresh-failed', reason: 'not-found' },
    NOW,
  ).next;
  const other = stepBrainCredential(doubled, { kind: 'refresh-failed', reason: 'other' }, NOW);
  expect(other.next.refresh).toEqual({ kind: 'retrying' });
  expect(other.timer).toEqual({ kind: 'retry', inMs: 30_000 });
});
