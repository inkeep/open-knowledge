import { describe, expect, test } from 'vitest';
import {
  COORDINATOR_LIFECYCLE_TRANSITIONS,
  COORDINATOR_STARTING,
  type CoordinatorLifecycleEvent,
  type CoordinatorLifecycleEventKind,
  type CoordinatorLifecycleRefusal,
  type CoordinatorLifecycleState,
  type CoordinatorLifecycleStateKind,
  coordinatorActivated,
  coordinatorInputsClosed,
  coordinatorStopRequested,
  stepCoordinatorLifecycle,
} from './coordinator-lifecycle-machine.ts';

const firstActivation = Promise.resolve();
const secondActivation = Promise.resolve();
const firstStop = Promise.resolve();
const secondStop = Promise.resolve();

const STATES: Record<CoordinatorLifecycleStateKind, CoordinatorLifecycleState> = {
  starting: COORDINATOR_STARTING,
  'held-at-start': { kind: 'held-at-start' },
  activating: { kind: 'activating', activation: firstActivation },
  'activating-held': { kind: 'activating-held', activation: firstActivation },
  'waiting-for-initial-scan': { kind: 'waiting-for-initial-scan' },
  active: { kind: 'active' },
  stopping: { kind: 'stopping', done: firstStop },
  draining: { kind: 'draining', done: firstStop },
  stopped: { kind: 'stopped' },
  'stop-refused': { kind: 'stop-refused' },
};

const EVENTS: Record<CoordinatorLifecycleEventKind, CoordinatorLifecycleEvent> = {
  held: { kind: 'held' },
  'activation-started': { kind: 'activation-started', activation: secondActivation },
  activated: { kind: 'activated' },
  'activation-ended': { kind: 'activation-ended' },
  'schedule-started': { kind: 'schedule-started' },
  'stop-requested': { kind: 'stop-requested', done: secondStop },
  'inputs-closed': { kind: 'inputs-closed' },
  'stop-finished': { kind: 'stop-finished' },
  'stop-failed': { kind: 'stop-failed' },
  'stop-refused': { kind: 'stop-refused' },
};

type Expected = CoordinatorLifecycleState | 'stay' | CoordinatorLifecycleRefusal;
type Row = Record<CoordinatorLifecycleStateKind, Expected>;

const stopStates = (expected: Expected) => ({
  stopping: expected,
  draining: expected,
  stopped: expected,
  'stop-refused': expected,
});

const beforeStop = (expected: Expected) => ({
  starting: expected,
  'held-at-start': expected,
  activating: expected,
  'activating-held': expected,
  'waiting-for-initial-scan': expected,
  active: expected,
});

const stoppingWith = (done: Promise<void>): CoordinatorLifecycleState => ({
  kind: 'stopping',
  done,
});

const EXPECTED: Record<CoordinatorLifecycleEventKind, Row> = {
  held: {
    starting: { kind: 'held-at-start' },
    'held-at-start': 'stay',
    activating: 'activating',
    'activating-held': 'activating',
    'waiting-for-initial-scan': 'activated',
    active: 'activated',
    ...stopStates('stopping'),
  },
  'activation-started': {
    starting: { kind: 'activating', activation: secondActivation },
    'held-at-start': { kind: 'activating-held', activation: secondActivation },
    activating: 'activating',
    'activating-held': 'activating',
    'waiting-for-initial-scan': 'activated',
    active: 'activated',
    ...stopStates('stopping'),
  },
  activated: {
    starting: 'not-activating',
    'held-at-start': 'not-activating',
    activating: { kind: 'waiting-for-initial-scan' },
    'activating-held': { kind: 'active' },
    'waiting-for-initial-scan': 'stay',
    active: 'stay',
    ...stopStates('stopping'),
  },
  'activation-ended': {
    starting: 'stay',
    'held-at-start': 'stay',
    activating: { kind: 'starting' },
    'activating-held': { kind: 'held-at-start' },
    'waiting-for-initial-scan': 'stay',
    active: 'stay',
    ...stopStates('stay'),
  },
  'schedule-started': {
    starting: 'not-activated',
    'held-at-start': 'stay',
    activating: 'not-activated',
    'activating-held': 'stay',
    'waiting-for-initial-scan': { kind: 'active' },
    active: 'stay',
    ...stopStates('stay'),
  },
  'stop-requested': {
    ...beforeStop(stoppingWith(secondStop)),
    stopping: 'stopping',
    draining: 'stopping',
    stopped: 'stopping',
    'stop-refused': { kind: 'draining', done: secondStop },
  },
  'inputs-closed': {
    ...beforeStop('not-stopping'),
    stopping: { kind: 'draining', done: firstStop },
    draining: 'stay',
    stopped: 'not-stopping',
    'stop-refused': 'not-stopping',
  },
  'stop-finished': {
    ...beforeStop('not-stopping'),
    stopping: { kind: 'stopped' },
    draining: { kind: 'stopped' },
    stopped: 'not-stopping',
    'stop-refused': 'not-stopping',
  },
  'stop-failed': {
    ...beforeStop('not-stopping'),
    stopping: { kind: 'stopped' },
    draining: { kind: 'stopped' },
    stopped: 'not-stopping',
    'stop-refused': 'not-stopping',
  },
  'stop-refused': {
    ...beforeStop('not-stopping'),
    stopping: { kind: 'stop-refused' },
    draining: { kind: 'stop-refused' },
    stopped: 'not-stopping',
    'stop-refused': 'not-stopping',
  },
};

describe('the coordinator lifecycle transition table', () => {
  const cells = Object.entries(EXPECTED).flatMap(([event, row]) =>
    Object.entries(row).map(
      ([state, expected]) =>
        [
          event as CoordinatorLifecycleEventKind,
          state as CoordinatorLifecycleStateKind,
          expected,
        ] as const,
    ),
  );

  test('covers every event in every state', () => {
    const tableKinds = new Set(
      Object.values(COORDINATOR_LIFECYCLE_TRANSITIONS).flatMap((row) => Object.keys(row)),
    );
    expect(new Set(Object.values(STATES).map((state) => state.kind))).toEqual(tableKinds);
    expect(cells).toHaveLength(
      Object.keys(COORDINATOR_LIFECYCLE_TRANSITIONS).length * Object.keys(STATES).length,
    );
  });

  test.each(cells)('%s while %s', (event, kind, expected) => {
    const state = STATES[kind];
    const { step, next } = stepCoordinatorLifecycle(state, EVENTS[event]);
    expect(step).toBe(COORDINATOR_LIFECYCLE_TRANSITIONS[event][kind]);
    if (expected === 'stay') {
      expect(step).toEqual({ kind: 'stay' });
      expect(next).toBe(state);
      return;
    }
    if (typeof expected === 'string') {
      expect(step).toEqual({ kind: 'refuse', refusal: expected });
      expect(next).toBe(state);
      return;
    }
    expect(step).toEqual({ kind: 'move', to: expected.kind });
    expect(next).toEqual(expected);
    if ('done' in expected) expect((next as { done: unknown }).done).toBe(expected.done);
    if ('activation' in expected)
      expect((next as { activation: unknown }).activation).toBe(expected.activation);
  });
});

describe('what the coordinator reads from its lifecycle', () => {
  test('a stop counts as requested from the request onward, including after a refused stop', () => {
    expect(Object.values(STATES).map(coordinatorStopRequested)).toEqual([
      false,
      false,
      false,
      false,
      false,
      false,
      true,
      true,
      true,
      true,
    ]);
  });

  test('inputs count as closed once draining starts and stay closed after the stop ends or is refused', () => {
    expect(Object.values(STATES).map(coordinatorInputsClosed)).toEqual([
      false,
      false,
      false,
      false,
      false,
      false,
      false,
      true,
      true,
      true,
    ]);
  });

  test('the coordinator counts as activated only while it waits for its initial scan or is active', () => {
    expect(Object.values(STATES).map(coordinatorActivated)).toEqual([
      false,
      false,
      false,
      false,
      true,
      true,
      false,
      false,
      false,
      false,
    ]);
  });
});
