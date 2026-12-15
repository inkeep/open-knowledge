import { describe, expect, test } from 'vitest';
import {
  OUTSTANDING_PUSH_NONE,
  OUTSTANDING_PUSH_TRANSITIONS,
  type OutstandingPushEvent,
  type OutstandingPushEventKind,
  type OutstandingPushState,
  type OutstandingPushStateKind,
  stepOutstandingPush,
} from './outstanding-push-machine.ts';

const STATES: Record<OutstandingPushStateKind, OutstandingPushState> = {
  none: OUTSTANDING_PUSH_NONE,
  pending: { kind: 'pending', content: 'first', settledSeq: 4 },
  rebased: { kind: 'rebased', content: 'first' },
  unidentified: { kind: 'unidentified' },
  landed: { kind: 'landed' },
};

const EVENTS: Record<OutstandingPushEventKind, OutstandingPushEvent> = {
  pushed: { kind: 'pushed', content: 'second' },
  'landing-pushed': { kind: 'landing-pushed' },
  recovered: { kind: 'recovered', content: 'recovered' },
  'recovered-unidentified': { kind: 'recovered-unidentified' },
  included: { kind: 'included' },
  excluded: { kind: 'excluded' },
  'replica-read': { kind: 'replica-read', content: 'replica' },
  accepted: { kind: 'accepted' },
  'baseline-settled': { kind: 'baseline-settled', seq: 9 },
  acked: { kind: 'acked' },
  dropped: { kind: 'dropped' },
};

type Expected = OutstandingPushState | 'stay';
type Row = Record<OutstandingPushStateKind, Expected>;

const none: OutstandingPushState = { kind: 'none' };
const landed: OutstandingPushState = { kind: 'landed' };
const unidentified: OutstandingPushState = { kind: 'unidentified' };

const onlyFromNone = (entered: OutstandingPushState): Row => ({
  none: entered,
  pending: 'stay',
  rebased: 'stay',
  unidentified: 'stay',
  landed: 'stay',
});

const onlyFromPending = (entered: OutstandingPushState): Row => ({
  none: 'stay',
  pending: entered,
  rebased: 'stay',
  unidentified: 'stay',
  landed: 'stay',
});

const ends: Row = {
  none: 'stay',
  pending: none,
  rebased: none,
  unidentified: none,
  landed: none,
};

const pushedAgain: OutstandingPushState = { kind: 'pending', content: 'second' };

const EXPECTED: Record<OutstandingPushEventKind, Row> = {
  pushed: {
    none: pushedAgain,
    pending: pushedAgain,
    rebased: pushedAgain,
    unidentified: pushedAgain,
    landed: pushedAgain,
  },
  'landing-pushed': onlyFromNone(unidentified),
  recovered: onlyFromNone({ kind: 'pending', content: 'recovered' }),
  'recovered-unidentified': onlyFromNone(unidentified),
  included: onlyFromPending(landed),
  excluded: onlyFromPending({ kind: 'rebased', content: 'first' }),
  'replica-read': onlyFromPending({ kind: 'pending', content: 'replica' }),
  accepted: {
    none: 'stay',
    pending: landed,
    rebased: landed,
    unidentified: landed,
    landed: 'stay',
  },
  'baseline-settled': onlyFromPending({ kind: 'pending', content: 'first', settledSeq: 9 }),
  acked: ends,
  dropped: ends,
};

describe('the outstanding push transition table', () => {
  const cells = Object.entries(EXPECTED).flatMap(([event, row]) =>
    Object.entries(row).map(
      ([state, expected]) =>
        [event as OutstandingPushEventKind, state as OutstandingPushStateKind, expected] as const,
    ),
  );

  test('covers every event in every state', () => {
    const tableKinds = new Set(
      Object.values(OUTSTANDING_PUSH_TRANSITIONS).flatMap((row) => Object.keys(row)),
    );
    expect(new Set(Object.values(STATES).map((state) => state.kind))).toEqual(tableKinds);
    expect(cells).toHaveLength(
      Object.keys(OUTSTANDING_PUSH_TRANSITIONS).length * Object.keys(STATES).length,
    );
  });

  test.each(cells)('%s while %s', (event, kind, expected) => {
    const state = STATES[kind];
    const { step, next } = stepOutstandingPush(state, EVENTS[event]);
    expect(step).toBe(OUTSTANDING_PUSH_TRANSITIONS[event][kind]);
    if (expected === 'stay') {
      expect(step).toEqual({ kind: 'stay' });
      expect(next).toBe(state);
      return;
    }
    expect(step).toEqual({ kind: 'move', to: expected.kind });
    expect(next).toEqual(expected);
  });
});
