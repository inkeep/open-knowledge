import { describe, expect, test } from 'vitest';
import { EVENTS, replacement, STATES } from './thread-turn-machine.test-helper.ts';
import {
  stepThreadTurn,
  THREAD_TURN_TRANSITIONS,
  type ThreadTurnEventKind,
  type ThreadTurnRefusal,
  type ThreadTurnState,
  type ThreadTurnStateKind,
  turnCancelRequested,
} from './thread-turn-machine.ts';

type Expected =
  | { readonly moves: ThreadTurnState }
  | { readonly stays: true }
  | { readonly refused: ThreadTurnRefusal };

const moves = (state: ThreadTurnState): Expected => ({ moves: state });
const stays: Expected = { stays: true };
const refused = (refusal: ThreadTurnRefusal): Expected => ({ refused: refusal });

const running: ThreadTurnState = { kind: 'running', startedAt: 1_000 };
const cancelling: ThreadTurnState = { kind: 'cancelling', startedAt: 1_000 };
const steering: ThreadTurnState = { kind: 'steering', startedAt: 1_000, steer: replacement };
const unwatched: ThreadTurnState = { kind: 'unwatched-cancel-sent', startedAt: 1_000 };
const idle: ThreadTurnState = { kind: 'idle' };
const agentGone: ThreadTurnState = { kind: 'agent-gone', startedAt: 1_000 };

const EXPECTED: Record<ThreadTurnEventKind, Record<ThreadTurnStateKind, Expected>> = {
  started: {
    idle: moves({ kind: 'running', startedAt: 5_000 }),
    running: refused('turn-in-flight'),
    stalled: refused('turn-in-flight'),
    cancelling: refused('turn-in-flight'),
    steering: refused('turn-in-flight'),
    'unwatched-cancel-sent': refused('turn-in-flight'),
    'agent-gone': refused('turn-in-flight'),
  },
  activity: {
    idle: stays,
    running: stays,
    stalled: moves(running),
    cancelling: stays,
    steering: stays,
    'unwatched-cancel-sent': stays,
    'agent-gone': stays,
  },
  silent: {
    idle: refused('no-turn'),
    running: moves({ kind: 'stalled', startedAt: 1_000, silentSince: 4_000 }),
    stalled: stays,
    cancelling: refused('cancel-sent'),
    steering: refused('cancel-sent'),
    'unwatched-cancel-sent': refused('cancel-sent'),
    'agent-gone': refused('agent-gone'),
  },
  stop: {
    idle: refused('no-turn'),
    running: moves(cancelling),
    stalled: moves(cancelling),
    cancelling: stays,
    steering: moves(cancelling),
    'unwatched-cancel-sent': stays,
    'agent-gone': moves(cancelling),
  },
  steer: {
    idle: refused('no-turn'),
    running: moves(steering),
    stalled: moves(steering),
    cancelling: moves(steering),
    steering: moves(steering),
    'unwatched-cancel-sent': moves(steering),
    'agent-gone': refused('agent-gone'),
  },
  'steer-stalled': {
    idle: refused('no-steer'),
    running: refused('no-steer'),
    stalled: refused('no-steer'),
    cancelling: refused('no-steer'),
    steering: moves(cancelling),
    'unwatched-cancel-sent': refused('no-steer'),
    'agent-gone': refused('no-steer'),
  },
  unwatched: {
    idle: refused('no-turn'),
    running: moves(unwatched),
    stalled: moves(unwatched),
    cancelling: moves(unwatched),
    steering: moves(unwatched),
    'unwatched-cancel-sent': stays,
    'agent-gone': moves(unwatched),
  },
  watched: {
    idle: stays,
    running: stays,
    stalled: stays,
    cancelling: stays,
    steering: stays,
    'unwatched-cancel-sent': moves(cancelling),
    'agent-gone': stays,
  },
  'agent-lost': {
    idle: stays,
    running: moves(agentGone),
    stalled: moves(agentGone),
    cancelling: stays,
    steering: moves(cancelling),
    'unwatched-cancel-sent': stays,
    'agent-gone': stays,
  },
  ended: {
    idle: refused('no-turn'),
    running: moves(idle),
    stalled: moves(idle),
    cancelling: moves(idle),
    steering: moves(idle),
    'unwatched-cancel-sent': moves(idle),
    'agent-gone': moves(idle),
  },
  abandoned: {
    idle: stays,
    running: moves(idle),
    stalled: moves(idle),
    cancelling: moves(idle),
    steering: moves(idle),
    'unwatched-cancel-sent': moves(idle),
    'agent-gone': moves(idle),
  },
};

describe('thread turn machine', () => {
  test('the table covers every event in every state', () => {
    expect(Object.keys(THREAD_TURN_TRANSITIONS).sort()).toEqual(Object.keys(EVENTS).sort());
    for (const row of Object.values(THREAD_TURN_TRANSITIONS))
      expect(Object.keys(row).sort()).toEqual(Object.keys(STATES).sort());
  });

  for (const [eventKind, row] of Object.entries(EXPECTED) as [
    ThreadTurnEventKind,
    Record<ThreadTurnStateKind, Expected>,
  ][]) {
    for (const [stateKind, expected] of Object.entries(row) as [ThreadTurnStateKind, Expected][]) {
      test(`${eventKind} in ${stateKind}`, () => {
        const before = STATES[stateKind];
        const { step, next } = stepThreadTurn(before, EVENTS[eventKind]);
        expect(step).toBe(THREAD_TURN_TRANSITIONS[eventKind][stateKind]);
        if ('refused' in expected) {
          expect(step).toEqual({ kind: 'refuse', refusal: expected.refused });
          expect(next).toBe(before);
        } else if ('stays' in expected) {
          expect(step).toEqual({ kind: 'stay' });
          expect(next).toBe(before);
        } else {
          expect(step).toEqual({ kind: 'move', to: expected.moves.kind });
          expect(next).toEqual(expected.moves);
        }
      });
    }
  }

  test('a turn keeps the time it started through every state it passes', () => {
    const path: ThreadTurnEventKind[] = [
      'silent',
      'activity',
      'steer',
      'steer-stalled',
      'unwatched',
    ];
    let state = stepThreadTurn(STATES.idle, EVENTS.started).next;
    for (const event of path) {
      state = stepThreadTurn(state, EVENTS[event]).next;
      expect(state).toMatchObject({ startedAt: 5_000 });
    }
  });

  test('only a turn the agent was asked to stop counts as cancelled when it ends', () => {
    const cancelled = (Object.values(STATES) as ThreadTurnState[])
      .filter(turnCancelRequested)
      .map((state) => state.kind);
    expect(cancelled).toEqual(['cancelling', 'steering', 'unwatched-cancel-sent']);
  });
});
