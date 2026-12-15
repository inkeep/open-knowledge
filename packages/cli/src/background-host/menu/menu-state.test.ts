import { describe, expect, test } from 'vitest';
import type { CloudSnapshot } from '../../mcp/brain/federated-brains.ts';
import {
  CLOUD_MENU_REFRESH_MS,
  CLOUD_MENU_RETRY_MS,
  CLOUD_MENU_TRANSITIONS,
  type CloudMenuEffect,
  type CloudMenuEvent,
  type CloudMenuEventKind,
  type CloudMenuKind,
  type CloudMenuState,
  type CloudReachChecking,
  cloudMenuView,
  startCloudMenu,
  stepCloudMenu,
} from './menu-state.ts';

const NOW = 1_000_000;
const checking: CloudReachChecking = { kind: 'checking', since: NOW - 5_000 };
const reading = { kind: 'reading', since: NOW - 1_000, onEvent: true, again: false } as const;
const online: CloudSnapshot = {
  reach: 'online',
  listedAt: NOW,
  origin: 'https://cloud.example',
  brains: [],
};

const STATES = {
  absent: {
    kind: 'absent',
    read: { kind: 'idle', lastAt: Number.NEGATIVE_INFINITY },
    refreshedAt: NOW,
  },
  unread: { kind: 'unread', read: reading, refreshedAt: NOW },
  'signed-in': { kind: 'signed-in', read: reading, refreshedAt: NOW },
  'signed-out': {
    kind: 'signed-out',
    reach: 'online',
    check: checking,
    read: reading,
    refreshedAt: NOW,
  },
  unknown: { kind: 'unknown', unreadable: false, read: reading, refreshedAt: NOW },
} satisfies Record<CloudMenuKind, CloudMenuState>;

const NEVER = Number.NEGATIVE_INFINITY;
const idleNever = { kind: 'idle', lastAt: NEVER } as const;
const OPENED_FROM = {
  absent: { kind: 'absent', read: idleNever, refreshedAt: 0 },
  unread: { kind: 'unread', read: idleNever, refreshedAt: 0 },
  'signed-in': { kind: 'signed-in', read: { kind: 'idle', lastAt: NOW - 1 }, refreshedAt: 0 },
  'signed-out': {
    kind: 'signed-out',
    reach: 'online',
    check: { kind: 'due' },
    read: idleNever,
    refreshedAt: 0,
  },
  unknown: { kind: 'unknown', unreadable: false, read: idleNever, refreshedAt: 0 },
} satisfies Record<CloudMenuKind, CloudMenuState>;

const from = (event: CloudMenuEventKind, state: CloudMenuKind): CloudMenuState =>
  event === 'opened' ? OPENED_FROM[state] : STATES[state];

const EVENTS = {
  opened: {
    kind: 'opened',
    now: NOW,
    listed: { ...online, listedAt: NOW - CLOUD_MENU_RETRY_MS - 1 },
  },
  'account-changed': { kind: 'account-changed', now: NOW },
  'account-read': { kind: 'account-read', now: NOW, status: 'signed-in', listedSignedOut: false },
  'account-unreadable': { kind: 'account-unreadable', now: NOW, message: 'keyring locked' },
  'reach-checked': {
    kind: 'reach-checked',
    check: checking,
    reach: { reachable: false, host: 'cloud.example', failure: 'ECONNREFUSED' },
  },
  'reach-check-failed': { kind: 'reach-check-failed', check: checking, message: 'Invalid URL' },
} satisfies Record<CloudMenuEventKind, CloudMenuEvent>;

type Expected =
  | { readonly next: CloudMenuState; readonly effects: readonly CloudMenuEffect[] }
  | 'stay'
  | 'no-account'
  | 'not-reading'
  | 'stale-check';

const idleSince = { kind: 'idle', lastAt: reading.since } as const;
const signedIn = (logged: readonly CloudMenuEffect[]): Expected => ({
  next: { kind: 'signed-in', read: idleSince, refreshedAt: NOW },
  effects: [
    ...logged,
    { kind: 'relist' },
    ...(logged.length > 0 ? [{ kind: 'push' } as const] : []),
  ],
});
const unreadable = (changedFrom: string | null): Expected => ({
  next: { kind: 'unknown', unreadable: true, read: idleSince, refreshedAt: NOW },
  effects: [
    { kind: 'log', message: 'cloud account status unreadable: keyring locked' },
    ...(changedFrom === null
      ? []
      : [
          { kind: 'log', message: `cloud account changed: ${changedFrom} -> unknown` } as const,
          { kind: 'push' } as const,
        ]),
  ],
});
const lateFailure = (state: CloudMenuState): Expected => ({
  next: state,
  effects: [{ kind: 'log', message: 'cloud reach check failed: Invalid URL' }],
});
const askedAgain = (state: CloudMenuState): Expected => ({
  next: { ...state, read: { ...reading, again: true } },
  effects: [],
});

const readingNow = { kind: 'reading', since: NOW, onEvent: false, again: false } as const;
const openedAndRead = (state: CloudMenuState): Expected => ({
  next: { ...state, read: readingNow, refreshedAt: NOW },
  effects: [{ kind: 'read-account' }, { kind: 'relist' }],
});

const EXPECTED: Record<CloudMenuEventKind, Record<CloudMenuKind, Expected>> = {
  opened: {
    absent: { next: { ...OPENED_FROM.absent, refreshedAt: NOW }, effects: [{ kind: 'relist' }] },
    unread: openedAndRead(OPENED_FROM.unread),
    'signed-in': openedAndRead(OPENED_FROM['signed-in']),
    'signed-out': {
      next: {
        ...OPENED_FROM['signed-out'],
        read: readingNow,
        check: { kind: 'checking', since: NOW },
        refreshedAt: NOW,
      },
      effects: [
        { kind: 'read-account' },
        { kind: 'check-reach', check: { kind: 'checking', since: NOW } },
        { kind: 'relist' },
      ],
    },
    unknown: openedAndRead(OPENED_FROM.unknown),
  },
  'account-changed': {
    absent: 'no-account',
    unread: askedAgain(STATES.unread),
    'signed-in': askedAgain(STATES['signed-in']),
    'signed-out': askedAgain(STATES['signed-out']),
    unknown: askedAgain(STATES.unknown),
  },
  'account-read': {
    absent: 'no-account',
    unread: signedIn([{ kind: 'log', message: 'cloud account changed: unknown -> signed-in' }]),
    'signed-in': signedIn([]),
    'signed-out': signedIn([
      { kind: 'log', message: 'cloud account changed: signed-out -> signed-in' },
    ]),
    unknown: signedIn([{ kind: 'log', message: 'cloud account changed: unknown -> signed-in' }]),
  },
  'account-unreadable': {
    absent: 'no-account',
    unread: unreadable(null),
    'signed-in': unreadable('signed-in'),
    'signed-out': unreadable('signed-out'),
    unknown: unreadable(null),
  },
  'reach-checked': {
    absent: 'no-account',
    unread: 'stay',
    'signed-in': 'stay',
    'signed-out': {
      next: {
        ...STATES['signed-out'],
        reach: 'offline',
        check: { kind: 'checked', at: checking.since },
      },
      effects: [
        {
          kind: 'log',
          message: 'cloud reach while signed out: offline (cloud.example: ECONNREFUSED)',
        },
        { kind: 'push' },
      ],
    },
    unknown: 'stay',
  },
  'reach-check-failed': {
    absent: 'no-account',
    unread: lateFailure(STATES.unread),
    'signed-in': lateFailure(STATES['signed-in']),
    'signed-out': {
      next: { ...STATES['signed-out'], check: { kind: 'checked', at: checking.since } },
      effects: [{ kind: 'log', message: 'cloud reach check failed: Invalid URL' }],
    },
    unknown: lateFailure(STATES.unknown),
  },
};

describe('the cloud menu transition table', () => {
  const cells = Object.entries(EXPECTED).flatMap(([event, row]) =>
    Object.entries(row).map(
      ([state, expected]) =>
        [event as CloudMenuEventKind, state as CloudMenuKind, expected] as const,
    ),
  );

  test('covers every event in every state', () => {
    expect(cells).toHaveLength(
      Object.keys(CLOUD_MENU_TRANSITIONS).length * Object.keys(STATES).length,
    );
  });

  test.each(cells)('%s while %s', (event, state, expected) => {
    const before = from(event, state);
    const outcome = stepCloudMenu(before, EVENTS[event]);
    if (expected === 'stay') {
      expect(outcome).toEqual({ step: { kind: 'stay' }, next: before, effects: [] });
      return;
    }
    if (typeof expected === 'string') {
      expect(outcome).toEqual({
        step: { kind: 'refuse', refusal: expected },
        next: before,
        effects: [],
      });
      return;
    }
    expect(outcome.next).toEqual(expected.next);
    expect(outcome.effects).toEqual(expected.effects);
  });
});

const idle = (lastAt: number) => ({ kind: 'idle', lastAt }) as const;

test('a menu open reads a signed-out account at most every 30 s, and a signed-in account on every open', () => {
  const signedOut: CloudMenuState = {
    kind: 'signed-out',
    reach: 'online',
    check: { kind: 'checked', at: NOW },
    read: idle(NOW - CLOUD_MENU_RETRY_MS + 1),
    refreshedAt: NOW,
  };
  const open = { kind: 'opened', now: NOW, listed: online } as const;
  expect(stepCloudMenu(signedOut, open).step).toEqual({ kind: 'stay' });
  expect(
    stepCloudMenu({ ...signedOut, read: idle(NOW - CLOUD_MENU_RETRY_MS) }, open).effects,
  ).toEqual([{ kind: 'read-account' }]);
  expect(
    stepCloudMenu({ kind: 'signed-in', read: idle(NOW - 1), refreshedAt: NOW }, open).effects,
  ).toEqual([{ kind: 'read-account' }]);
});

test('a reach check result from an earlier signed-out period is refused, and the current period checks on its own', () => {
  const earlier: CloudReachChecking = { kind: 'checking', since: NOW - 60_000 };
  const current: CloudMenuState = {
    kind: 'signed-out',
    reach: 'online',
    check: { kind: 'due' },
    read: idle(NOW),
    refreshedAt: NOW,
  };
  expect(
    stepCloudMenu(current, {
      kind: 'reach-checked',
      check: earlier,
      reach: { reachable: false, host: 'cloud.example', failure: 'ECONNREFUSED' },
    }).step,
  ).toEqual({ kind: 'refuse', refusal: 'stale-check' });
  const { next, effects } = stepCloudMenu(current, { kind: 'opened', now: NOW, listed: online });
  expect(effects).toEqual([{ kind: 'check-reach', check: { kind: 'checking', since: NOW } }]);
  expect(next).toMatchObject({ kind: 'signed-out', check: { kind: 'checking', since: NOW } });
});

test('a failed reach check from an earlier signed-out period is refused and leaves the current check in flight', () => {
  const current: CloudReachChecking = { kind: 'checking', since: NOW };
  const signedOut: CloudMenuState = {
    kind: 'signed-out',
    reach: 'online',
    check: current,
    read: idle(NOW),
    refreshedAt: NOW,
  };
  const outcome = stepCloudMenu(signedOut, {
    kind: 'reach-check-failed',
    check: { kind: 'checking', since: NOW - 60_000 },
    message: 'Invalid URL',
  });
  expect(outcome).toEqual({
    step: { kind: 'refuse', refusal: 'stale-check' },
    next: signedOut,
    effects: [],
  });
  expect(
    stepCloudMenu(outcome.next, {
      kind: 'reach-checked',
      check: current,
      reach: { reachable: false, host: 'cloud.example', failure: 'ECONNREFUSED' },
    }).next,
  ).toMatchObject({ reach: 'offline', check: { kind: 'checked', at: NOW } });
});

test('an account event during a read asks once more, and the read after it counts as an account event', () => {
  const again: CloudMenuState = {
    kind: 'signed-out',
    reach: 'offline',
    check: { kind: 'checked', at: NOW },
    read: { kind: 'reading', since: NOW - 1_000, onEvent: false, again: true },
    refreshedAt: NOW,
  };
  const { next, effects } = stepCloudMenu(again, {
    kind: 'account-read',
    now: NOW,
    status: 'signed-out',
    listedSignedOut: true,
  });
  expect(effects).toEqual([{ kind: 'read-account' }]);
  expect(next).toEqual({
    ...again,
    read: { kind: 'reading', since: NOW, onEvent: true, again: false },
  });
});

test('a first read that finds the account signed in relists only a signed-out list, while a later sign-in always relists', () => {
  const first: CloudMenuState = {
    kind: 'unread',
    read: { kind: 'reading', since: NOW, onEvent: false, again: false },
    refreshedAt: 0,
  };
  const read = (state: CloudMenuState, listedSignedOut: boolean) =>
    stepCloudMenu(state, { kind: 'account-read', now: NOW, status: 'signed-in', listedSignedOut })
      .effects;
  expect(read(first, false)).not.toContainEqual({ kind: 'relist' });
  expect(read(first, true)).toContainEqual({ kind: 'relist' });
  expect(read({ ...first, kind: 'unknown', unreadable: true }, false)).toContainEqual({
    kind: 'relist',
  });
});

test('a menu open relists a retryable or stale list after 30 s and a signed-out list after five minutes', () => {
  const at = (state: CloudMenuState, listed: CloudSnapshot, elapsed: number) =>
    stepCloudMenu(
      { ...state, refreshedAt: NOW - elapsed },
      {
        kind: 'opened',
        now: NOW,
        listed: { ...listed, listedAt: null },
      },
    ).effects.some((effect) => effect.kind === 'relist');
  const signedIn: CloudMenuState = { kind: 'signed-in', read: idle(NOW), refreshedAt: 0 };
  const signedOut: CloudMenuState = {
    kind: 'signed-out',
    reach: 'online',
    check: { kind: 'checked', at: NOW },
    read: idle(NOW),
    refreshedAt: 0,
  };
  const signedOutList: CloudSnapshot = { ...online, reach: 'signed-out' };
  const retryable: CloudSnapshot = { ...online, reach: 'unavailable', retryable: true };
  const final: CloudSnapshot = { ...online, reach: 'unavailable', retryable: false };
  expect(at(signedIn, online, CLOUD_MENU_RETRY_MS + 1)).toBe(true);
  expect(at(signedIn, signedOutList, CLOUD_MENU_RETRY_MS + 1)).toBe(true);
  expect(at(signedIn, retryable, CLOUD_MENU_RETRY_MS + 1)).toBe(true);
  expect(at(signedIn, final, CLOUD_MENU_RETRY_MS + 1)).toBe(false);
  expect(at(signedIn, final, CLOUD_MENU_REFRESH_MS + 1)).toBe(true);
  expect(at(signedOut, signedOutList, CLOUD_MENU_RETRY_MS + 1)).toBe(false);
  expect(at(signedOut, signedOutList, CLOUD_MENU_REFRESH_MS + 1)).toBe(true);
});

test('the menu shows a signed-out account as signed out or offline with no brains, and a signed-in account with a signed-out list as unknown', () => {
  const listed: CloudSnapshot = {
    ...online,
    brains: [
      { backendId: 'b-1', brain: { id: 'cloud:acme/handbook', scope: 'acme', name: 'handbook' } },
    ],
  };
  const signedOut = (reach: 'online' | 'offline'): CloudMenuState => ({
    kind: 'signed-out',
    reach,
    check: { kind: 'due' },
    read: idle(NOW),
    refreshedAt: 0,
  });
  expect(cloudMenuView(signedOut('online'), listed)).toMatchObject({
    reach: 'signed-out',
    brains: [],
    accountSignedOut: true,
  });
  expect(cloudMenuView(signedOut('offline'), listed)?.reach).toBe('offline');
  expect(cloudMenuView(signedOut('online'), { ...listed, reach: 'offline' })?.reach).toBe(
    'offline',
  );
  expect(
    cloudMenuView(
      { kind: 'signed-in', read: idle(NOW), refreshedAt: 0 },
      {
        ...listed,
        reach: 'signed-out',
      },
    ),
  ).toMatchObject({ reach: 'unknown', accountSignedOut: false });
  expect(cloudMenuView(startCloudMenu(true), listed)).toEqual({
    ...listed,
    accountSignedOut: false,
  });
  expect(cloudMenuView(startCloudMenu(true), undefined)).toBeUndefined();
});
