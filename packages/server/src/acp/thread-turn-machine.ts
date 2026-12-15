import type { SteerMessage } from '@inkeep/openknowledge-core/acp/thread-protocol';

export type ThreadTurnState =
  | { readonly kind: 'idle' }
  | { readonly kind: 'running'; readonly startedAt: number }
  | { readonly kind: 'stalled'; readonly startedAt: number; readonly silentSince: number }
  | { readonly kind: 'cancelling'; readonly startedAt: number }
  | { readonly kind: 'steering'; readonly startedAt: number; readonly steer: SteerMessage }
  | { readonly kind: 'unwatched-cancel-sent'; readonly startedAt: number }
  | { readonly kind: 'agent-gone'; readonly startedAt: number };

export type ThreadTurnStateKind = ThreadTurnState['kind'];

export type ThreadTurnEvent =
  | { readonly kind: 'started'; readonly at: number }
  | { readonly kind: 'activity' }
  | { readonly kind: 'silent'; readonly since: number }
  | { readonly kind: 'stop' }
  | { readonly kind: 'steer'; readonly steer: SteerMessage }
  | { readonly kind: 'steer-stalled' }
  | { readonly kind: 'unwatched' }
  | { readonly kind: 'watched' }
  | { readonly kind: 'agent-lost' }
  | { readonly kind: 'ended' }
  | { readonly kind: 'abandoned' };

export type ThreadTurnEventKind = ThreadTurnEvent['kind'];

export type ThreadTurnRefusal =
  | 'no-turn'
  | 'turn-in-flight'
  | 'cancel-sent'
  | 'no-steer'
  | 'agent-gone';

export type ThreadTurnStep =
  | { readonly kind: 'move'; readonly to: ThreadTurnStateKind }
  | { readonly kind: 'stay' }
  | { readonly kind: 'refuse'; readonly refusal: ThreadTurnRefusal };

const stay: ThreadTurnStep = { kind: 'stay' };
const move = (to: ThreadTurnStateKind): ThreadTurnStep => ({ kind: 'move', to });
const refuse = (refusal: ThreadTurnRefusal): ThreadTurnStep => ({ kind: 'refuse', refusal });
const noTurn = refuse('no-turn');
const turnInFlight = refuse('turn-in-flight');
const cancelSent = refuse('cancel-sent');
const noSteer = refuse('no-steer');
const agentGone = refuse('agent-gone');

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
  ended: {
    idle: noTurn,
    running: move('idle'),
    stalled: move('idle'),
    cancelling: move('idle'),
    steering: move('idle'),
    'unwatched-cancel-sent': move('idle'),
    'agent-gone': move('idle'),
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
  if (event.kind === 'started') return { kind: 'running', startedAt: event.at };
  if (state.kind === 'idle') return state;
  const { startedAt } = state;
  switch (event.kind) {
    case 'activity':
      return { kind: 'running', startedAt };
    case 'silent':
      return { kind: 'stalled', startedAt, silentSince: event.since };
    case 'stop':
    case 'steer-stalled':
    case 'watched':
      return { kind: 'cancelling', startedAt };
    case 'steer':
      return { kind: 'steering', startedAt, steer: event.steer };
    case 'unwatched':
      return { kind: 'unwatched-cancel-sent', startedAt };
    case 'agent-lost':
      return state.kind === 'steering'
        ? { kind: 'cancelling', startedAt }
        : { kind: 'agent-gone', startedAt };
    case 'ended':
    case 'abandoned':
      return THREAD_TURN_IDLE;
  }
}

export function stepThreadTurn(
  state: ThreadTurnState,
  event: ThreadTurnEvent,
): { readonly step: ThreadTurnStep; readonly next: ThreadTurnState } {
  const step = THREAD_TURN_TRANSITIONS[event.kind][state.kind];
  return { step, next: step.kind === 'move' ? enter(state, event) : state };
}

export function turnCancelRequested(state: ThreadTurnState): boolean {
  return (
    state.kind === 'cancelling' ||
    state.kind === 'steering' ||
    state.kind === 'unwatched-cancel-sent'
  );
}
