import { describe, expect, test } from 'vitest';
import {
  stepTurnRequest,
  stopRequested,
  type TurnRequestEvent,
  type TurnRequestEventKind,
  type TurnRequestState,
  type TurnRequestStateKind,
} from './thread-turn-request-state';

const STATES: Record<TurnRequestStateKind, TurnRequestState> = {
  idle: { kind: 'idle' },
  'answering-plan': { kind: 'answering-plan', answer: 'approve', turn: 3 },
  'plan-answer-unsent': { kind: 'plan-answer-unsent', answer: 'approve', turn: 3 },
  stopping: { kind: 'stopping', turn: 3 },
  'stop-unsent': { kind: 'stop-unsent', turn: 3 },
  'stop-stalled': { kind: 'stop-stalled', turn: 3 },
};

const EVENTS: Record<TurnRequestEventKind, TurnRequestEvent> = {
  'plan-answered': { kind: 'plan-answered', answer: 'reject', turn: 5 },
  'plan-answer-not-sent': { kind: 'plan-answer-not-sent' },
  'stop-requested': { kind: 'stop-requested', turn: 5 },
  'stop-not-sent': { kind: 'stop-not-sent' },
  'stop-stall-elapsed': { kind: 'stop-stall-elapsed' },
  'turn-observed': { kind: 'turn-observed', turn: 3, active: true },
};

type Expected = TurnRequestState | 'stay' | `refuse:${string}`;

const IDLE: TurnRequestState = { kind: 'idle' };
const STOPPING_NEW: TurnRequestState = { kind: 'stopping', turn: 5 };

const EXPECTED: Record<TurnRequestEventKind, Record<TurnRequestStateKind, Expected>> = {
  'plan-answered': {
    idle: { kind: 'answering-plan', answer: 'reject', turn: 5 },
    'answering-plan': 'refuse:answer-in-flight',
    'plan-answer-unsent': { kind: 'answering-plan', answer: 'reject', turn: 5 },
    stopping: 'refuse:stop-in-flight',
    'stop-unsent': 'refuse:stop-unsent',
    'stop-stalled': 'refuse:stop-in-flight',
  },
  'plan-answer-not-sent': {
    idle: 'refuse:not-answering',
    'answering-plan': { kind: 'plan-answer-unsent', answer: 'approve', turn: 3 },
    'plan-answer-unsent': 'refuse:not-answering',
    stopping: 'refuse:not-answering',
    'stop-unsent': 'refuse:not-answering',
    'stop-stalled': 'refuse:not-answering',
  },
  'stop-requested': {
    idle: STOPPING_NEW,
    'answering-plan': STOPPING_NEW,
    'plan-answer-unsent': STOPPING_NEW,
    stopping: 'refuse:stop-in-flight',
    'stop-unsent': STOPPING_NEW,
    'stop-stalled': 'refuse:stop-in-flight',
  },
  'stop-not-sent': {
    idle: 'refuse:not-stopping',
    'answering-plan': 'refuse:not-stopping',
    'plan-answer-unsent': 'refuse:not-stopping',
    stopping: { kind: 'stop-unsent', turn: 3 },
    'stop-unsent': 'refuse:not-stopping',
    'stop-stalled': 'refuse:not-stopping',
  },
  'stop-stall-elapsed': {
    idle: 'refuse:not-stopping',
    'answering-plan': 'refuse:not-stopping',
    'plan-answer-unsent': 'refuse:not-stopping',
    stopping: { kind: 'stop-stalled', turn: 3 },
    'stop-unsent': 'refuse:not-stopping',
    'stop-stalled': 'refuse:not-stopping',
  },
  'turn-observed': {
    idle: 'stay',
    'answering-plan': IDLE,
    'plan-answer-unsent': IDLE,
    stopping: 'stay',
    'stop-unsent': 'stay',
    'stop-stalled': 'stay',
  },
};

describe('agent chat turn request machine', () => {
  for (const [eventKind, row] of Object.entries(EXPECTED) as [
    TurnRequestEventKind,
    Record<TurnRequestStateKind, Expected>,
  ][]) {
    for (const [stateKind, expected] of Object.entries(row) as [TurnRequestStateKind, Expected][]) {
      test(`${eventKind} in ${stateKind}`, () => {
        const step = stepTurnRequest(STATES[stateKind], EVENTS[eventKind]);
        if (expected === 'stay') expect(step).toEqual({ kind: 'stay' });
        else if (typeof expected === 'string')
          expect(step).toEqual({ kind: 'refuse', refusal: expected.slice('refuse:'.length) });
        else expect(step).toEqual({ kind: 'move', next: expected });
      });
    }
  }

  test('the expectations cover every event in every state', () => {
    for (const row of Object.values(EXPECTED))
      expect(Object.keys(row).sort()).toEqual(Object.keys(STATES).sort());
    expect(Object.keys(EXPECTED).sort()).toEqual(Object.keys(EVENTS).sort());
  });

  test('a stop belongs to its turn: it ends when that turn ends or another turn is running', () => {
    for (const kind of ['stopping', 'stop-unsent', 'stop-stalled'] as const) {
      expect(
        stepTurnRequest(STATES[kind], { kind: 'turn-observed', turn: 3, active: false }),
      ).toEqual({ kind: 'move', next: IDLE });
      expect(
        stepTurnRequest(STATES[kind], { kind: 'turn-observed', turn: 4, active: true }),
      ).toEqual({ kind: 'move', next: IDLE });
    }
  });

  test('a plan answer waits until a turn runs, or one has come and gone since it was sent', () => {
    for (const kind of ['answering-plan', 'plan-answer-unsent'] as const) {
      expect(
        stepTurnRequest(STATES[kind], { kind: 'turn-observed', turn: 3, active: false }),
      ).toEqual({ kind: 'stay' });
      expect(
        stepTurnRequest(STATES[kind], { kind: 'turn-observed', turn: 4, active: false }),
      ).toEqual({ kind: 'move', next: IDLE });
    }
  });

  test('a stop that never left the client can be tried again and does not wait out the stall', () => {
    const unsent = stepTurnRequest(STATES.stopping, { kind: 'stop-not-sent' });
    if (unsent.kind !== 'move') throw new Error('an unsent stop moves');
    expect(stepTurnRequest(unsent.next, { kind: 'stop-stall-elapsed' })).toEqual({
      kind: 'refuse',
      refusal: 'not-stopping',
    });
    expect(stopRequested(unsent.next)).toBe(false);
    expect(stepTurnRequest(unsent.next, { kind: 'stop-requested', turn: 3 })).toEqual({
      kind: 'move',
      next: { kind: 'stopping', turn: 3 },
    });
  });

  test('a stop counts as requested until the turn ends, stalled or not', () => {
    expect(
      (Object.keys(STATES) as TurnRequestStateKind[]).filter((kind) => stopRequested(STATES[kind])),
    ).toEqual(['stopping', 'stop-stalled']);
  });
});
