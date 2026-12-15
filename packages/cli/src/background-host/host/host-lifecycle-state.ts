import type { HostStopReason } from '@inkeep/openknowledge-core/server';
import {
  stepTransitionTable,
  type TransitionOutcome,
  type TransitionStep,
  type TransitionTable,
} from '../transition-table.ts';

export interface HostStopAttempt {
  readonly accepted: Promise<void>;
  readonly finished: Promise<void>;
}

export type OwnEndReason = Extract<HostStopReason, 'idle' | 'bundle-replaced'>;

export type HostLifecycleState =
  | { readonly kind: 'serving' }
  | {
      readonly kind: 'preparing';
      readonly reason: HostStopReason;
      readonly attempt: HostStopAttempt;
    }
  | {
      readonly kind: 'stopping';
      readonly reason: HostStopReason;
      readonly attempt: HostStopAttempt;
    }
  | {
      readonly kind: 'stopped';
      readonly reason: HostStopReason;
      readonly attempt: HostStopAttempt;
    };

export type HostLifecycleKind = HostLifecycleState['kind'];

export type HostLifecycleEvent =
  | {
      readonly kind: 'stop-started';
      readonly reason: HostStopReason;
      readonly attempt: HostStopAttempt;
    }
  | { readonly kind: 'stop-accepted'; readonly reason: HostStopReason }
  | { readonly kind: 'end-began'; readonly reason: OwnEndReason; readonly attempt: HostStopAttempt }
  | { readonly kind: 'preparation-refused' }
  | { readonly kind: 'acceptance-failed' }
  | { readonly kind: 'steps-finished' };

export type HostLifecycleEventKind = HostLifecycleEvent['kind'];

export type HostLifecycleRefusal = 'not-stopping' | 'already-stopping' | 'already-accepted';

export type HostLifecycleStep = TransitionStep<HostLifecycleState, HostLifecycleRefusal, never>;

const stay: HostLifecycleStep = { kind: 'stay' };
const refuse = (refusal: HostLifecycleRefusal) => ({ kind: 'refuse', refusal }) as const;

const notStopping = refuse('not-stopping');
const alreadyStopping = refuse('already-stopping');
const alreadyAccepted = refuse('already-accepted');

export const HOST_SERVING: HostLifecycleState = Object.freeze({ kind: 'serving' });

export function stopReasonAfter(
  current: HostStopReason,
  requested: HostStopReason,
): HostStopReason {
  return (requested === 'stop' || requested === 'quit') && current !== 'quit' ? requested : current;
}

export function hostStopReason(state: HostLifecycleState): HostStopReason | null {
  return state.kind === 'serving' ? null : state.reason;
}

export type HostLifecycleOutcome = TransitionOutcome<
  HostLifecycleState,
  HostLifecycleRefusal,
  never
>;

function moved(state: HostLifecycleState, next: HostLifecycleState): HostLifecycleStep {
  return next === state ? stay : { kind: 'move', next, effects: [] };
}

type StateOf<K extends HostLifecycleKind> = Extract<HostLifecycleState, { readonly kind: K }>;
type EventOf<K extends HostLifecycleEventKind> = Extract<HostLifecycleEvent, { readonly kind: K }>;

const backToServing = (state: StateOf<'preparing'>) => moved(state, HOST_SERVING);

const accepted = (
  state: StateOf<'preparing'> | StateOf<'stopping'>,
  event: EventOf<'stop-accepted'>,
) => {
  const reason = stopReasonAfter(state.reason, event.reason);
  return state.kind === 'stopping' && reason === state.reason
    ? moved(state, state)
    : moved(state, { kind: 'stopping', reason, attempt: state.attempt });
};

export const HOST_LIFECYCLE_TRANSITIONS: TransitionTable<
  HostLifecycleState,
  HostLifecycleEvent,
  HostLifecycleRefusal
> = {
  'stop-started': {
    serving: (state, event) =>
      moved(state, { kind: 'preparing', reason: event.reason, attempt: event.attempt }),
    preparing: alreadyStopping,
    stopping: alreadyStopping,
    stopped: alreadyStopping,
  },
  'stop-accepted': {
    serving: notStopping,
    preparing: accepted,
    stopping: accepted,
    stopped: stay,
  },
  'end-began': {
    serving: (state, event) =>
      moved(state, { kind: 'stopping', reason: event.reason, attempt: event.attempt }),
    preparing: alreadyStopping,
    stopping: alreadyStopping,
    stopped: alreadyStopping,
  },
  'preparation-refused': {
    serving: notStopping,
    preparing: backToServing,
    stopping: alreadyAccepted,
    stopped: alreadyAccepted,
  },
  'acceptance-failed': {
    serving: notStopping,
    preparing: backToServing,
    stopping: alreadyAccepted,
    stopped: alreadyAccepted,
  },
  'steps-finished': {
    serving: notStopping,
    preparing: notStopping,
    stopping: (state) =>
      moved(state, { kind: 'stopped', reason: state.reason, attempt: state.attempt }),
    stopped: stay,
  },
};

export function stepHostLifecycle(
  state: HostLifecycleState,
  event: HostLifecycleEvent,
): HostLifecycleOutcome {
  return stepTransitionTable(HOST_LIFECYCLE_TRANSITIONS, state, event);
}

export interface HostLifecycleTransition {
  readonly event: 'background-host.lifecycle.transition';
  readonly trigger: HostLifecycleEventKind;
  readonly from: HostLifecycleKind;
  readonly to: HostLifecycleKind;
  readonly reason: HostStopReason | null;
}

export function hostLifecycleTransition(
  before: HostLifecycleState,
  next: HostLifecycleState,
  event: HostLifecycleEvent,
): HostLifecycleTransition | null {
  const unchanged = before.kind === next.kind && hostStopReason(before) === hostStopReason(next);
  if (before === next || unchanged) return null;
  return {
    event: 'background-host.lifecycle.transition',
    trigger: event.kind,
    from: before.kind,
    to: next.kind,
    reason: hostStopReason(next),
  };
}
