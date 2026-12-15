import { describe, expect, test } from 'vitest';
import {
  SYNC_RUN_TRANSITIONS,
  SYNC_STOPPED,
  type SyncRunEvent,
  type SyncRunEventKind,
  type SyncRunKind,
  type SyncRunState,
  stepSyncRun,
} from './sync-run-state.ts';

const folders = Promise.resolve();
const otherFolders = Promise.resolve();

const RUNNING: SyncRunState = { kind: 'running' };
const CLOSED: SyncRunState = { kind: 'closed' };

const STATES: Record<SyncRunKind, SyncRunState> = {
  stopped: SYNC_STOPPED,
  running: RUNNING,
  stopping: { kind: 'stopping', folders },
  closing: { kind: 'closing', folders },
  closed: CLOSED,
};

const EVENTS: Record<SyncRunEventKind, SyncRunEvent> = {
  start: { kind: 'start' },
  'stop-started': { kind: 'stop-started', folders: otherFolders },
  'stop-settled': { kind: 'stop-settled', folders },
  'close-started': { kind: 'close-started', folders: otherFolders },
  'close-refused': { kind: 'close-refused', folders },
  'close-cancelled': { kind: 'close-cancelled', folders },
  disposed: { kind: 'disposed' },
};

type Expected = SyncRunState | 'stay' | 'already-closing' | 'closed';

const EXPECTED: Record<SyncRunEventKind, Record<SyncRunKind, Expected>> = {
  start: { stopped: RUNNING, running: 'stay', stopping: 'stay', closing: 'stay', closed: 'stay' },
  'stop-started': {
    stopped: 'stay',
    running: { kind: 'stopping', folders: otherFolders },
    stopping: 'stay',
    closing: 'stay',
    closed: 'stay',
  },
  'stop-settled': {
    stopped: 'stay',
    running: 'stay',
    stopping: SYNC_STOPPED,
    closing: 'stay',
    closed: 'stay',
  },
  'close-started': {
    stopped: { kind: 'closing', folders: otherFolders },
    running: { kind: 'closing', folders: otherFolders },
    stopping: { kind: 'closing', folders: otherFolders },
    closing: 'already-closing',
    closed: 'closed',
  },
  'close-refused': {
    stopped: 'stay',
    running: 'stay',
    stopping: 'stay',
    closing: SYNC_STOPPED,
    closed: 'stay',
  },
  'close-cancelled': {
    stopped: 'stay',
    running: 'stay',
    stopping: 'stay',
    closing: SYNC_STOPPED,
    closed: 'stay',
  },
  disposed: {
    stopped: CLOSED,
    running: CLOSED,
    stopping: CLOSED,
    closing: CLOSED,
    closed: 'stay',
  },
};

describe('the folder sync run transition table', () => {
  const cells = Object.entries(EXPECTED).flatMap(([event, row]) =>
    Object.entries(row).map(
      ([state, expected]) => [event as SyncRunEventKind, state as SyncRunKind, expected] as const,
    ),
  );

  test('covers every event in every state', () => {
    expect(cells).toHaveLength(
      Object.keys(SYNC_RUN_TRANSITIONS).length * Object.keys(STATES).length,
    );
  });

  test.each(cells)('%s while %s', (event, state, expected) => {
    const outcome = stepSyncRun(STATES[state], EVENTS[event]);
    if (expected === 'stay') {
      expect(outcome).toEqual({ step: { kind: 'stay' }, next: STATES[state], effects: [] });
      return;
    }
    if (typeof expected === 'string') {
      expect(outcome.step).toEqual({ kind: 'refuse', refusal: expected });
      expect(outcome.next).toBe(STATES[state]);
      return;
    }
    expect(outcome.step).toEqual({ kind: 'move', next: expected, effects: [] });
    expect(outcome.next).toEqual(expected);
  });
});

test.each(['close-refused', 'close-cancelled'] as const)(
  'a %s for an earlier close leaves a newer close in place',
  (kind) => {
    const newer: SyncRunState = { kind: 'closing', folders: otherFolders };
    expect(stepSyncRun(newer, { kind, folders })).toEqual({
      step: { kind: 'refuse', refusal: 'stale-close' },
      next: newer,
      effects: [],
    });
  },
);

test('a stop that settles after a newer stop leaves the newer stop in place', () => {
  const newer: SyncRunState = { kind: 'stopping', folders: otherFolders };
  expect(stepSyncRun(newer, { kind: 'stop-settled', folders })).toEqual({
    step: { kind: 'refuse', refusal: 'stale-stop' },
    next: newer,
    effects: [],
  });
});
