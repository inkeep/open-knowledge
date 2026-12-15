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

const STATES = {
  unread: BRAIN_CREDENTIAL_UNREAD,
  held: { revision: 4, held: { kind: 'held', credential, principal: 'user-1' }, refresh: 'ok' },
  'held, retrying': {
    revision: 4,
    held: { kind: 'held', credential, principal: 'user-1' },
    refresh: 'retrying',
  },
  'none, sign-in required': { revision: 2, held: { kind: 'none' }, refresh: 'ok' },
} satisfies Record<string, BrainCredentialState>;

const EVENTS = {
  'signed-out': { kind: 'signed-out' },
  'authorized, same principal': { kind: 'authorized', credential: renewed, principal: 'user-1' },
  'authorized, other principal': { kind: 'authorized', credential: renewed, principal: 'user-2' },
  'refresh-failed': { kind: 'refresh-failed', signInRequired: false },
  'refresh-failed, sign-in required': { kind: 'refresh-failed', signInRequired: true },
  reset: { kind: 'reset' },
} satisfies Record<string, BrainCredentialEvent>;

const RENEW = { kind: 'renew', inMs: renewed.expiresAt - NOW - CREDENTIAL_RENEW_LEAD_MS } as const;
const heldRenewed = (principal: string) =>
  ({ kind: 'held', credential: renewed, principal }) as const;

type Expected = {
  readonly revision: number;
  readonly held: BrainCredentialState['held'];
  readonly refresh: BrainCredentialState['refresh'];
  readonly timer: string;
  readonly announce: boolean;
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
    const { timer, announce, ...next } = expected;
    expect(outcome.next).toEqual(next);
    expect(outcome.timer).toEqual(timer === 'renew' ? RENEW : { kind: timer });
    expect(outcome.announce).toBe(announce);
  });
});

test('a held credential is usable only until it expires, and a failing refresh keeps it usable', () => {
  const failing = stepBrainCredential(
    STATES.held,
    { kind: 'refresh-failed', signInRequired: false },
    NOW,
  ).next;
  expect(usableCredential(failing, NOW)).toEqual(credential);
  expect(usableCredential(failing, credential.expiresAt)).toBeNull();
  expect(usableCredential(BRAIN_CREDENTIAL_UNREAD, NOW)).toBeNull();
});
