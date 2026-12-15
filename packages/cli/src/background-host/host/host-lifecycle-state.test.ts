import { HOST_STOP_REASONS, type HostStopReason } from '@inkeep/openknowledge-core/server';
import { describe, expect, test } from 'vitest';
import {
  HOST_LIFECYCLE_TRANSITIONS,
  HOST_SERVING,
  type HostLifecycleEvent,
  type HostLifecycleEventKind,
  type HostLifecycleKind,
  type HostLifecycleState,
  type HostStopAttempt,
  hostLifecycleTransition,
  hostStopReason,
  stepHostLifecycle,
  stopReasonAfter,
} from './host-lifecycle-state.ts';

const attempt: HostStopAttempt = { accepted: Promise.resolve(), finished: Promise.resolve() };
const later: HostStopAttempt = { accepted: Promise.resolve(), finished: Promise.resolve() };

const STATES: Record<HostLifecycleKind, HostLifecycleState> = {
  serving: { kind: 'serving' },
  preparing: { kind: 'preparing', reason: 'update', attempt },
  stopping: { kind: 'stopping', reason: 'update', attempt },
  stopped: { kind: 'stopped', reason: 'update', attempt },
};

const EVENTS: Record<HostLifecycleEventKind, HostLifecycleEvent> = {
  'stop-started': { kind: 'stop-started', reason: 'stop', attempt: later },
  'stop-accepted': { kind: 'stop-accepted', reason: 'quit' },
  'end-began': { kind: 'end-began', reason: 'bundle-replaced', attempt: later },
  'preparation-refused': { kind: 'preparation-refused' },
  'acceptance-failed': { kind: 'acceptance-failed' },
  'steps-finished': { kind: 'steps-finished' },
};

type Expected =
  | { readonly next: HostLifecycleState }
  | 'stay'
  | 'not-stopping'
  | 'already-stopping'
  | 'already-accepted';

const EXPECTED: Record<HostLifecycleEventKind, Record<HostLifecycleKind, Expected>> = {
  'stop-started': {
    serving: { next: { kind: 'preparing', reason: 'stop', attempt: later } },
    preparing: 'already-stopping',
    stopping: 'already-stopping',
    stopped: 'already-stopping',
  },
  'stop-accepted': {
    serving: 'not-stopping',
    preparing: { next: { kind: 'stopping', reason: 'quit', attempt } },
    stopping: { next: { kind: 'stopping', reason: 'quit', attempt } },
    stopped: 'stay',
  },
  'end-began': {
    serving: { next: { kind: 'stopping', reason: 'bundle-replaced', attempt: later } },
    preparing: 'already-stopping',
    stopping: 'already-stopping',
    stopped: 'already-stopping',
  },
  'preparation-refused': {
    serving: 'not-stopping',
    preparing: { next: { kind: 'serving' } },
    stopping: 'already-accepted',
    stopped: 'already-accepted',
  },
  'acceptance-failed': {
    serving: 'not-stopping',
    preparing: { next: { kind: 'serving' } },
    stopping: 'already-accepted',
    stopped: 'already-accepted',
  },
  'steps-finished': {
    serving: 'not-stopping',
    preparing: 'not-stopping',
    stopping: { next: { kind: 'stopped', reason: 'update', attempt } },
    stopped: 'stay',
  },
};

describe('the background process lifecycle transition table', () => {
  const cells = Object.entries(EXPECTED).flatMap(([event, row]) =>
    Object.entries(row).map(
      ([state, expected]) =>
        [event as HostLifecycleEventKind, state as HostLifecycleKind, expected] as const,
    ),
  );

  test('covers every event in every state', () => {
    expect(cells).toHaveLength(
      Object.keys(HOST_LIFECYCLE_TRANSITIONS).length * Object.keys(STATES).length,
    );
  });

  test.each(cells)('%s while %s', (event, state, expected) => {
    const outcome = stepHostLifecycle(STATES[state], EVENTS[event]);
    if (expected === 'stay') {
      expect(outcome.step).toEqual({ kind: 'stay' });
      expect(outcome.next).toBe(STATES[state]);
      expect(outcome.effects).toEqual([]);
      return;
    }
    if (typeof expected === 'string') {
      expect(outcome.step).toEqual({ kind: 'refuse', refusal: expected });
      expect(outcome.next).toBe(STATES[state]);
      expect(outcome.effects).toEqual([]);
      return;
    }
    expect(outcome.step).toEqual({ kind: 'move', next: expected.next, effects: [] });
    expect(outcome.next).toEqual(expected.next);
    expect(outcome.effects).toEqual([]);
  });
});

describe('which reason a stop ends with', () => {
  const userReasons: readonly HostStopReason[] = ['stop', 'quit'];
  test.each(
    HOST_STOP_REASONS.flatMap((current) =>
      HOST_STOP_REASONS.map((joining) => [current, joining] as const),
    ),
  )('a %s stop joined by a %s request', (current, joining) => {
    const expected =
      current === 'quit' ? 'quit' : userReasons.includes(joining) ? joining : current;
    expect(stopReasonAfter(current, joining)).toBe(expected);
  });

  test('a person who joins a stop names its reason only once the request is accepted', () => {
    const preparing = stepHostLifecycle(HOST_SERVING, {
      kind: 'stop-started',
      reason: 'update',
      attempt,
    }).next;
    expect(hostStopReason(preparing)).toBe('update');
    const refused = stepHostLifecycle(preparing, { kind: 'acceptance-failed' }).next;
    expect(refused).toEqual(HOST_SERVING);
    expect(hostStopReason(refused)).toBeNull();
  });
});

describe('what the host log records for a transition', () => {
  test('a phase change names its trigger, both phases and the stop reason', () => {
    const event: HostLifecycleEvent = { kind: 'stop-started', reason: 'quit', attempt };
    const { next } = stepHostLifecycle(HOST_SERVING, event);
    expect(hostLifecycleTransition(HOST_SERVING, next, event)).toEqual({
      event: 'background-host.lifecycle.transition',
      trigger: 'stop-started',
      from: 'serving',
      to: 'preparing',
      reason: 'quit',
    });
  });

  test('a step that changes nothing records nothing', () => {
    const stopping: HostLifecycleState = { kind: 'stopping', reason: 'quit', attempt };
    const event: HostLifecycleEvent = { kind: 'stop-accepted', reason: 'stop' };
    const { next } = stepHostLifecycle(stopping, event);
    expect(next).toBe(stopping);
    expect(hostLifecycleTransition(stopping, next, event)).toBeNull();
  });
});
