import { describe, expect, test } from 'vitest';
import {
  NOTIFICATION_POLL_IDLE,
  NOTIFICATION_POLL_TRANSITIONS,
  type NotificationPollEffect,
  type NotificationPollEventKind,
  type NotificationPollKind,
  stepNotificationPoll,
} from './poll-state.ts';

type Expected =
  | readonly [NotificationPollKind, ...NotificationPollEffect[]]
  | 'stay'
  | 'closed'
  | 'not-polling';

const EXPECTED: Record<NotificationPollEventKind, Record<NotificationPollKind, Expected>> = {
  subscribed: {
    idle: ['polling', 'start-round'],
    waiting: ['polling', 'cancel-timer', 'start-round'],
    polling: ['polling-again'],
    'polling-again': 'stay',
    'polling-abandoned': ['polling-again'],
    closed: 'closed',
  },
  emptied: {
    idle: 'stay',
    waiting: ['idle', 'cancel-timer'],
    polling: ['polling-abandoned', 'abort-round'],
    'polling-again': ['polling-abandoned', 'abort-round'],
    'polling-abandoned': 'stay',
    closed: 'stay',
  },
  due: {
    idle: 'stay',
    waiting: ['polling', 'start-round'],
    polling: 'stay',
    'polling-again': 'stay',
    'polling-abandoned': 'stay',
    closed: 'stay',
  },
  'round-ended': {
    idle: 'not-polling',
    waiting: 'not-polling',
    polling: ['waiting', 'arm'],
    'polling-again': ['polling', 'start-round'],
    'polling-abandoned': ['idle'],
    closed: 'stay',
  },
  closed: {
    idle: ['closed'],
    waiting: ['closed', 'cancel-timer'],
    polling: ['closed', 'abort-round'],
    'polling-again': ['closed', 'abort-round'],
    'polling-abandoned': ['closed'],
    closed: 'stay',
  },
};

describe('the notification poll transition table', () => {
  const cells = Object.entries(EXPECTED).flatMap(([event, row]) =>
    Object.entries(row).map(
      ([state, expected]) =>
        [event as NotificationPollEventKind, state as NotificationPollKind, expected] as const,
    ),
  );

  test('covers every event in every state', () => {
    expect(cells).toHaveLength(
      Object.keys(NOTIFICATION_POLL_TRANSITIONS).length *
        Object.keys(NOTIFICATION_POLL_TRANSITIONS.closed).length,
    );
  });

  test.each(cells)('%s while %s', (event, state, expected) => {
    const from = { kind: state };
    const outcome = stepNotificationPoll(from, { kind: event });
    if (expected === 'stay') {
      expect(outcome).toEqual({ step: { kind: 'stay' }, next: from, effects: [] });
      return;
    }
    if (typeof expected === 'string') {
      expect(outcome).toEqual({
        step: { kind: 'refuse', refusal: expected },
        next: from,
        effects: [],
      });
      return;
    }
    const [to, ...effects] = expected;
    expect(outcome).toEqual({
      step: { kind: 'move', next: { kind: to }, effects },
      next: { kind: to },
      effects,
    });
  });
});

test('one subscriber coming and going runs one round, waits, and stops polling once nobody listens', () => {
  const visited: string[] = [];
  let state = NOTIFICATION_POLL_IDLE;
  for (const kind of ['subscribed', 'round-ended', 'due', 'emptied', 'round-ended'] as const) {
    const { step, next } = stepNotificationPoll(state, { kind });
    state = next;
    visited.push(step.kind === 'move' ? [next.kind, ...step.effects].join(' ') : step.kind);
  }
  expect(visited).toEqual([
    'polling start-round',
    'waiting arm',
    'polling start-round',
    'polling-abandoned abort-round',
    'idle',
  ]);
});
