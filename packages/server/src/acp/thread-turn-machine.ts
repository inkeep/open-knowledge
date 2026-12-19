import type { StopReason } from '@agentclientprotocol/sdk';
import type { SteerMessage } from '@inkeep/openknowledge-core/acp/thread-protocol';

export type TurnRequestId = number & { readonly __turnRequest: unique symbol };

export type TurnStop =
  | { readonly kind: 'stopped'; readonly stopReason: StopReason }
  | { readonly kind: 'failed'; readonly error: unknown };

interface LiveTurn {
  readonly startedAt: number;
  readonly open: ReadonlySet<TurnRequestId>;
  readonly stop: TurnStop | null;
}

export type ThreadTurnState =
  | { readonly kind: 'idle' }
  | ({ readonly kind: 'running' } & LiveTurn)
  | ({ readonly kind: 'stalled'; readonly silentSince: number } & LiveTurn)
  | ({ readonly kind: 'cancelling' } & LiveTurn)
  | ({ readonly kind: 'steering'; readonly steer: SteerMessage } & LiveTurn)
  | ({ readonly kind: 'unwatched-cancel-sent' } & LiveTurn)
  | ({ readonly kind: 'agent-gone' } & LiveTurn);

type LiveTurnState = Exclude<ThreadTurnState, { kind: 'idle' }>;

export type ThreadTurnStateKind = ThreadTurnState['kind'];

export type ThreadTurnEvent =
  | { readonly kind: 'started'; readonly at: number; readonly request: TurnRequestId }
  | { readonly kind: 'joined'; readonly request: TurnRequestId }
  | { readonly kind: 'settled'; readonly request: TurnRequestId; readonly stop: TurnStop | null }
  | { readonly kind: 'activity' }
  | { readonly kind: 'silent'; readonly since: number }
  | { readonly kind: 'stop' }
  | { readonly kind: 'steer'; readonly steer: SteerMessage }
  | { readonly kind: 'steer-stalled' }
  | { readonly kind: 'unwatched' }
  | { readonly kind: 'watched' }
  | { readonly kind: 'agent-lost' }
  | { readonly kind: 'abandoned' };

export type ThreadTurnEventKind = ThreadTurnEvent['kind'];

export type ThreadTurnRefusal =
  | 'no-turn'
  | 'turn-in-flight'
  | 'cancel-sent'
  | 'no-steer'
  | 'agent-gone'
  | 'not-open';

export type ThreadTurnStep =
  | { readonly kind: 'move'; readonly to: ThreadTurnStateKind }
  | { readonly kind: 'stay' }
  | { readonly kind: 'refuse'; readonly refusal: ThreadTurnRefusal }
  | { readonly kind: 'settle' };

export type ThreadTurnResult =
  | Exclude<ThreadTurnStep, { kind: 'settle' }>
  | { readonly kind: 'end'; readonly stop: TurnStop };

type Applied = Exclude<ThreadTurnStep, { kind: 'settle' }>;

const stay: Applied = { kind: 'stay' };
const settle: ThreadTurnStep = { kind: 'settle' };
const move = (to: ThreadTurnStateKind): Applied => ({ kind: 'move', to });
const refuse = (refusal: ThreadTurnRefusal): Applied => ({ kind: 'refuse', refusal });
const noTurn = refuse('no-turn');
const turnInFlight = refuse('turn-in-flight');
const cancelSent = refuse('cancel-sent');
const noSteer = refuse('no-steer');
const agentGone = refuse('agent-gone');
const notOpen = refuse('not-open');

export const THREAD_TURN_TRANSITIONS: Readonly<
  Record<ThreadTurnEventKind, Readonly<Record<ThreadTurnStateKind, ThreadTurnStep>>>
> = {
  started: {
    idle: move('running'),
    running: turnInFlight,
    stalled: turnInFlight,
    cancelling: turnInFlight,
    steering: turnInFlight,
    'unwatched-cancel-sent': turnInFlight,
    'agent-gone': turnInFlight,
  },
  joined: {
    idle: noTurn,
    running: move('running'),
    stalled: move('stalled'),
    cancelling: cancelSent,
    steering: cancelSent,
    'unwatched-cancel-sent': cancelSent,
    'agent-gone': agentGone,
  },
  settled: {
    idle: noTurn,
    running: settle,
    stalled: settle,
    cancelling: settle,
    steering: settle,
    'unwatched-cancel-sent': settle,
    'agent-gone': settle,
  },
  activity: {
    idle: stay,
    running: stay,
    stalled: move('running'),
    cancelling: stay,
    steering: stay,
    'unwatched-cancel-sent': stay,
    'agent-gone': stay,
  },
  silent: {
    idle: noTurn,
    running: move('stalled'),
    stalled: stay,
    cancelling: cancelSent,
    steering: cancelSent,
    'unwatched-cancel-sent': cancelSent,
    'agent-gone': agentGone,
  },
  stop: {
    idle: noTurn,
    running: move('cancelling'),
    stalled: move('cancelling'),
    cancelling: stay,
    steering: move('cancelling'),
    'unwatched-cancel-sent': stay,
    'agent-gone': move('cancelling'),
  },
  steer: {
    idle: noTurn,
    running: move('steering'),
    stalled: move('steering'),
    cancelling: move('steering'),
    steering: move('steering'),
    'unwatched-cancel-sent': move('steering'),
    'agent-gone': agentGone,
  },
  'steer-stalled': {
    idle: noSteer,
    running: noSteer,
    stalled: noSteer,
    cancelling: noSteer,
    steering: move('cancelling'),
    'unwatched-cancel-sent': noSteer,
    'agent-gone': noSteer,
  },
  unwatched: {
    idle: noTurn,
    running: move('unwatched-cancel-sent'),
    stalled: move('unwatched-cancel-sent'),
    cancelling: move('unwatched-cancel-sent'),
    steering: move('unwatched-cancel-sent'),
    'unwatched-cancel-sent': stay,
    'agent-gone': move('unwatched-cancel-sent'),
  },
  watched: {
    idle: stay,
    running: stay,
    stalled: stay,
    cancelling: stay,
    steering: stay,
    'unwatched-cancel-sent': move('cancelling'),
    'agent-gone': stay,
  },
  'agent-lost': {
    idle: stay,
    running: move('agent-gone'),
    stalled: move('agent-gone'),
    cancelling: stay,
    steering: move('cancelling'),
    'unwatched-cancel-sent': stay,
    'agent-gone': stay,
  },
  abandoned: {
    idle: stay,
    running: move('idle'),
    stalled: move('idle'),
    cancelling: move('idle'),
    steering: move('idle'),
    'unwatched-cancel-sent': move('idle'),
    'agent-gone': move('idle'),
  },
};

export const THREAD_TURN_IDLE: ThreadTurnState = Object.freeze({ kind: 'idle' });

function enter(state: ThreadTurnState, event: ThreadTurnEvent): ThreadTurnState {
  if (event.kind === 'started') {
    return { kind: 'running', startedAt: event.at, open: new Set([event.request]), stop: null };
  }
  if (state.kind === 'idle') return state;
  const live: LiveTurn = { startedAt: state.startedAt, open: state.open, stop: state.stop };
  switch (event.kind) {
    case 'joined':
      return { ...state, open: new Set([...state.open, event.request]) };
    case 'activity':
      return { kind: 'running', ...live };
    case 'silent':
      return { kind: 'stalled', ...live, silentSince: event.since };
    case 'stop':
    case 'steer-stalled':
    case 'watched':
      return { kind: 'cancelling', ...live };
    case 'steer':
      return { kind: 'steering', ...live, steer: event.steer };
    case 'unwatched':
      return { kind: 'unwatched-cancel-sent', ...live };
    case 'agent-lost':
      return state.kind === 'steering'
        ? { kind: 'cancelling', ...live }
        : { kind: 'agent-gone', ...live };
    case 'settled':
      return state;
    case 'abandoned':
      return THREAD_TURN_IDLE;
  }
}

const NO_PROMPT_RESULT: TurnStop = Object.freeze({
  kind: 'failed',
  error: new Error('the turn ended with no prompt result'),
});

function settleRequest(
  state: LiveTurnState,
  event: Extract<ThreadTurnEvent, { kind: 'settled' }>,
): { readonly result: ThreadTurnResult; readonly next: ThreadTurnState } {
  if (!state.open.has(event.request)) return { result: notOpen, next: state };
  const open = new Set(state.open);
  open.delete(event.request);
  const stop = event.stop ?? state.stop;
  if (open.size > 0) return { result: move(state.kind), next: { ...state, open, stop } };
  return { result: { kind: 'end', stop: stop ?? NO_PROMPT_RESULT }, next: THREAD_TURN_IDLE };
}

export function stepThreadTurn(
  state: ThreadTurnState,
  event: ThreadTurnEvent,
): { readonly result: ThreadTurnResult; readonly next: ThreadTurnState } {
  const cell = THREAD_TURN_TRANSITIONS[event.kind][state.kind];
  if (cell.kind === 'settle') {
    return event.kind === 'settled' && state.kind !== 'idle'
      ? settleRequest(state, event)
      : { result: noTurn, next: state };
  }
  return { result: cell, next: cell.kind === 'move' ? enter(state, event) : state };
}

export function turnCancelRequested(state: ThreadTurnState): boolean {
  return (
    state.kind === 'cancelling' ||
    state.kind === 'steering' ||
    state.kind === 'unwatched-cancel-sent'
  );
}

export type UndeliveredSteerHome = 'queue-head' | 'queue-head-held' | 'transcript';

const UNDELIVERED_STEER_HOME: Readonly<Record<ThreadTurnStateKind, UndeliveredSteerHome>> = {
  idle: 'transcript',
  running: 'queue-head',
  stalled: 'queue-head',
  cancelling: 'queue-head-held',
  steering: 'queue-head-held',
  'unwatched-cancel-sent': 'queue-head-held',
  'agent-gone': 'queue-head-held',
};

export function undeliveredSteerHome(
  state: ThreadTurnState,
  request: TurnRequestId,
): UndeliveredSteerHome {
  return state.kind !== 'idle' && state.open.has(request)
    ? UNDELIVERED_STEER_HOME[state.kind]
    : 'transcript';
}
