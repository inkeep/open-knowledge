import { type MachineStep, move, refuse, STAY, type ThreadMachine } from '@/lib/acp/thread-machine';

export type PlanAnswer = 'approve' | 'reject';

export type TurnRequestState =
  | { readonly kind: 'idle' }
  | { readonly kind: 'answering-plan'; readonly answer: PlanAnswer; readonly turn: number }
  | { readonly kind: 'plan-answer-unsent'; readonly answer: PlanAnswer; readonly turn: number }
  | { readonly kind: 'stopping'; readonly turn: number }
  | { readonly kind: 'stop-unsent'; readonly turn: number }
  | { readonly kind: 'stop-stalled'; readonly turn: number };

export type TurnRequestStateKind = TurnRequestState['kind'];

export type TurnRequestEvent =
  | { readonly kind: 'plan-answered'; readonly answer: PlanAnswer; readonly turn: number }
  | { readonly kind: 'plan-answer-not-sent' }
  | { readonly kind: 'stop-requested'; readonly turn: number }
  | { readonly kind: 'stop-not-sent' }
  | { readonly kind: 'stop-stall-elapsed' }
  | { readonly kind: 'turn-observed'; readonly turn: number; readonly active: boolean };

export type TurnRequestEventKind = TurnRequestEvent['kind'];

export type TurnRequestRefusal =
  | 'answer-in-flight'
  | 'stop-in-flight'
  | 'stop-unsent'
  | 'not-answering'
  | 'not-stopping';

export const TURN_REQUEST_IDLE: TurnRequestState = Object.freeze({ kind: 'idle' });

export function stopRequested(state: TurnRequestState): boolean {
  return state.kind === 'stopping' || state.kind === 'stop-stalled';
}

function turnScopedStop(state: TurnRequestState): number | null {
  return state.kind === 'stopping' || state.kind === 'stop-stalled' || state.kind === 'stop-unsent'
    ? state.turn
    : null;
}

export function stepTurnRequest(
  state: TurnRequestState,
  event: TurnRequestEvent,
): MachineStep<TurnRequestState, TurnRequestRefusal> {
  switch (event.kind) {
    case 'plan-answered':
      if (state.kind === 'answering-plan') return refuse('answer-in-flight');
      if (stopRequested(state)) return refuse('stop-in-flight');
      if (state.kind === 'stop-unsent') return refuse('stop-unsent');
      return move({ kind: 'answering-plan', answer: event.answer, turn: event.turn });
    case 'plan-answer-not-sent':
      return state.kind === 'answering-plan'
        ? move({ kind: 'plan-answer-unsent', answer: state.answer, turn: state.turn })
        : refuse('not-answering');
    case 'stop-requested':
      return stopRequested(state)
        ? refuse('stop-in-flight')
        : move({ kind: 'stopping', turn: event.turn });
    case 'stop-not-sent':
      return state.kind === 'stopping'
        ? move({ kind: 'stop-unsent', turn: state.turn })
        : refuse('not-stopping');
    case 'stop-stall-elapsed':
      return state.kind === 'stopping'
        ? move({ kind: 'stop-stalled', turn: state.turn })
        : refuse('not-stopping');
    case 'turn-observed': {
      const stopTurn = turnScopedStop(state);
      if (stopTurn !== null)
        return !event.active || event.turn !== stopTurn ? move(TURN_REQUEST_IDLE) : STAY;
      return (state.kind === 'answering-plan' || state.kind === 'plan-answer-unsent') &&
        (event.active || event.turn !== state.turn)
        ? move(TURN_REQUEST_IDLE)
        : STAY;
    }
    default:
      return event satisfies never;
  }
}

export const TURN_REQUEST_MACHINE: ThreadMachine<
  TurnRequestState,
  TurnRequestEvent,
  TurnRequestRefusal,
  TurnRequestStateKind
> = {
  name: 'turn_request',
  initial: TURN_REQUEST_IDLE,
  step: stepTurnRequest,
  label: (state) => state.kind,
};
