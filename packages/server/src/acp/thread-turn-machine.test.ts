import { describe, expect, test } from 'vitest';
import {
  END_TURN,
  EVENTS,
  JOINING,
  PROMPT,
  replacement,
  request,
  STARTING,
  STATES,
} from './thread-turn-machine.test-helper.ts';
import {
  stepThreadTurn,
  THREAD_TURN_TRANSITIONS,
  type ThreadTurnEvent,
  type ThreadTurnEventKind,
  type ThreadTurnRefusal,
  type ThreadTurnState,
  type ThreadTurnStateKind,
  type TurnStop,
  turnCancelRequested,
  type UndeliveredSteerHome,
  undeliveredSteerHome,
} from './thread-turn-machine.ts';

type Expected =
  | { readonly moves: ThreadTurnState }
  | { readonly stays: true }
  | { readonly refused: ThreadTurnRefusal }
  | { readonly ends: TurnStop };

const moves = (state: ThreadTurnState): Expected => ({ moves: state });
const stays: Expected = { stays: true };
const refused = (refusal: ThreadTurnRefusal): Expected => ({ refused: refusal });
const ends = (stop: TurnStop): Expected => ({ ends: stop });

const live = { startedAt: 1_000, open: new Set([PROMPT]), stop: null };
const joined = { startedAt: 1_000, open: new Set([PROMPT, JOINING]), stop: null };
const running: ThreadTurnState = { kind: 'running', ...live };
const cancelling: ThreadTurnState = { kind: 'cancelling', ...live };
const steering: ThreadTurnState = { kind: 'steering', ...live, steer: replacement };
const unwatched: ThreadTurnState = { kind: 'unwatched-cancel-sent', ...live };
const idle: ThreadTurnState = { kind: 'idle' };
const agentGone: ThreadTurnState = { kind: 'agent-gone', ...live };

const EXPECTED: Record<ThreadTurnEventKind, Record<ThreadTurnStateKind, Expected>> = {
  started: {
    idle: moves({ kind: 'running', startedAt: 5_000, open: new Set([STARTING]), stop: null }),
    running: refused('turn-in-flight'),
    stalled: refused('turn-in-flight'),
    cancelling: refused('turn-in-flight'),
    steering: refused('turn-in-flight'),
    'unwatched-cancel-sent': refused('turn-in-flight'),
    'agent-gone': refused('turn-in-flight'),
  },
  joined: {
    idle: refused('no-turn'),
    running: moves({ kind: 'running', ...joined }),
    stalled: moves({ kind: 'stalled', ...joined, silentSince: 1_500 }),
    cancelling: refused('cancel-sent'),
    steering: refused('cancel-sent'),
    'unwatched-cancel-sent': refused('cancel-sent'),
    'agent-gone': refused('agent-gone'),
  },
  settled: {
    idle: refused('no-turn'),
    running: ends(END_TURN),
    stalled: ends(END_TURN),
    cancelling: ends(END_TURN),
    steering: ends(END_TURN),
    'unwatched-cancel-sent': ends(END_TURN),
    'agent-gone': ends(END_TURN),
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
    running: moves({ kind: 'stalled', ...live, silentSince: 4_000 }),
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
        const { result, next } = stepThreadTurn(before, EVENTS[eventKind]);
        if ('ends' in expected) {
          expect(THREAD_TURN_TRANSITIONS[eventKind][stateKind]).toEqual({ kind: 'settle' });
          expect(result).toEqual({ kind: 'end', stop: expected.ends });
          expect(next).toEqual(idle);
          return;
        }
        expect(result).toBe(THREAD_TURN_TRANSITIONS[eventKind][stateKind]);
        if ('refused' in expected) {
          expect(result).toEqual({ kind: 'refuse', refusal: expected.refused });
          expect(next).toBe(before);
        } else if ('stays' in expected) {
          expect(result).toEqual({ kind: 'stay' });
          expect(next).toBe(before);
        } else {
          expect(result).toEqual({ kind: 'move', to: expected.moves.kind });
          expect(next).toEqual(expected.moves);
        }
      });
    }
  }

  const settled = (id: number, stop: TurnStop | null): ThreadTurnEvent => ({
    kind: 'settled',
    request: request(id),
    stop,
  });
  const twoOpen = (): ThreadTurnState =>
    stepThreadTurn(STATES.running, { kind: 'joined', request: JOINING }).next;
  const MAX_TOKENS: TurnStop = { kind: 'stopped', stopReason: 'max_tokens' };

  test('with two requests open the turn ends on the second settle, with the later prompt stop', () => {
    const first = stepThreadTurn(twoOpen(), settled(1, END_TURN));
    expect(first.result).toEqual({ kind: 'move', to: 'running' });
    expect(first.next).toEqual({
      kind: 'running',
      startedAt: 1_000,
      open: new Set([JOINING]),
      stop: END_TURN,
    });
    const second = stepThreadTurn(first.next, settled(2, MAX_TOKENS));
    expect(second.result).toEqual({ kind: 'end', stop: MAX_TOKENS });
    expect(second.next).toEqual(idle);
  });

  test('a steering request that settles last ends the turn with the earlier prompt stop', () => {
    const first = stepThreadTurn(twoOpen(), settled(1, MAX_TOKENS));
    const second = stepThreadTurn(first.next, settled(2, null));
    expect(second.result).toEqual({ kind: 'end', stop: MAX_TOKENS });
  });

  test('a steering request that settles first leaves the turn to the prompt', () => {
    const first = stepThreadTurn(twoOpen(), settled(2, null));
    expect(first.result).toEqual({ kind: 'move', to: 'running' });
    expect(first.next).toEqual(STATES.running);
    expect(stepThreadTurn(first.next, settled(1, END_TURN)).result).toEqual({
      kind: 'end',
      stop: END_TURN,
    });
  });

  test('settling the same request twice is refused the second time', () => {
    const first = stepThreadTurn(twoOpen(), settled(1, END_TURN));
    const again = stepThreadTurn(first.next, settled(1, MAX_TOKENS));
    expect(again.result).toEqual({ kind: 'refuse', refusal: 'not-open' });
    expect(again.next).toBe(first.next);
  });

  test('a request from an abandoned turn cannot settle the turn that replaced it', () => {
    const abandoned = stepThreadTurn(STATES.running, EVENTS.abandoned).next;
    expect(stepThreadTurn(abandoned, settled(1, END_TURN)).result).toEqual({
      kind: 'refuse',
      refusal: 'no-turn',
    });
    const replaced = stepThreadTurn(abandoned, EVENTS.started).next;
    const stale = stepThreadTurn(replaced, settled(1, END_TURN));
    expect(stale.result).toEqual({ kind: 'refuse', refusal: 'not-open' });
    expect(stale.next).toBe(replaced);
  });

  test('a turn that empties with no prompt result ends as failed', () => {
    const { result } = stepThreadTurn(STATES.running, settled(1, null));
    expect(result).toMatchObject({ kind: 'end', stop: { kind: 'failed' } });
  });

  test('the open requests and the recorded stop survive every move between live states', () => {
    const path: ThreadTurnEventKind[] = [
      'silent',
      'activity',
      'agent-lost',
      'stop',
      'steer',
      'steer-stalled',
      'unwatched',
      'watched',
    ];
    let state = stepThreadTurn(twoOpen(), settled(1, END_TURN)).next;
    for (const event of path) {
      const stepped = stepThreadTurn(state, EVENTS[event]);
      expect(stepped.result.kind).toBe('move');
      state = stepped.next;
      expect(state).toMatchObject({ open: new Set([JOINING]), stop: END_TURN });
    }
    expect(state.kind).toBe('cancelling');
  });

  const UNDELIVERED_HOMES: Readonly<Record<ThreadTurnStateKind, UndeliveredSteerHome>> = {
    idle: 'transcript',
    running: 'queue-head',
    stalled: 'queue-head',
    cancelling: 'queue-head-held',
    steering: 'queue-head-held',
    'unwatched-cancel-sent': 'queue-head-held',
    'agent-gone': 'queue-head-held',
  };

  test.each(Object.entries(UNDELIVERED_HOMES) as [ThreadTurnStateKind, UndeliveredSteerHome][])(
    'an undelivered steer still open in a %s turn goes to the %s',
    (kind, home) => {
      expect(undeliveredSteerHome(STATES[kind], PROMPT)).toBe(home);
    },
  );

  test('an undelivered steer the turn no longer holds goes to the transcript', () => {
    expect(undeliveredSteerHome(STATES.running, JOINING)).toBe('transcript');
  });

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
