import type { BrainOpenCheckFailure, BrainOpenPhase } from '@inkeep/openknowledge-core/schemas/cc1';

type CheckFailure = Pick<BrainOpenCheckFailure, 'file' | 'mismatch'>;

export type BrainOpenCheckFailures = readonly [CheckFailure, ...CheckFailure[]];

type CheckingPhase = Extract<BrainOpenPhase, { readonly phase: 'checking' }>;

export type BrainOpenGateLiveState =
  | { readonly kind: 'checking'; readonly done: number; readonly total: number }
  | { readonly kind: 'applying'; readonly shown: CheckingPhase }
  | { readonly kind: 'open' }
  | {
      readonly kind: 'failed';
      readonly failures: BrainOpenCheckFailures;
      readonly failureCount: number;
    };

export type BrainOpenGateState =
  | BrainOpenGateLiveState
  | {
      readonly kind: 'closed';
      readonly from: BrainOpenGateLiveState;
      readonly shown: BrainOpenPhase;
    };

export type BrainOpenGateStateKind = BrainOpenGateState['kind'];

export type BrainOpenGateEvent =
  | { readonly kind: 'progress'; readonly done: number; readonly total: number }
  | { readonly kind: 'check-passed' }
  | { readonly kind: 'held-applied' }
  | {
      readonly kind: 'check-failed';
      readonly failures: BrainOpenCheckFailures;
      readonly failureCount: number;
    }
  | { readonly kind: 'brain-closed' };

export type BrainOpenGateEventKind = BrainOpenGateEvent['kind'];

export type BrainOpenGateRefusal = 'not-checking' | 'not-applying';

export type BrainOpenGateStep =
  | { readonly kind: 'move'; readonly to: BrainOpenGateStateKind }
  | { readonly kind: 'stay' }
  | { readonly kind: 'refuse'; readonly refusal: BrainOpenGateRefusal };

export type BrainOpenAdmission =
  | 'admit'
  | 'hold-checking'
  | 'hold-applying'
  | 'refuse-failed'
  | 'refuse-closing';

const stay: BrainOpenGateStep = { kind: 'stay' };
const move = (to: BrainOpenGateStateKind): BrainOpenGateStep => ({ kind: 'move', to });
const notChecking: BrainOpenGateStep = { kind: 'refuse', refusal: 'not-checking' };
const notApplying: BrainOpenGateStep = { kind: 'refuse', refusal: 'not-applying' };

export const BRAIN_OPEN_GATE_TRANSITIONS: Readonly<
  Record<BrainOpenGateEventKind, Readonly<Record<BrainOpenGateStateKind, BrainOpenGateStep>>>
> = {
  progress: {
    checking: move('checking'),
    applying: notChecking,
    open: notChecking,
    failed: notChecking,
    closed: stay,
  },
  'check-passed': {
    checking: move('applying'),
    applying: notChecking,
    open: notChecking,
    failed: notChecking,
    closed: stay,
  },
  'held-applied': {
    checking: notApplying,
    applying: move('open'),
    open: notApplying,
    failed: notApplying,
    closed: move('closed'),
  },
  'check-failed': {
    checking: move('failed'),
    applying: notChecking,
    open: notChecking,
    failed: notChecking,
    closed: stay,
  },
  'brain-closed': {
    checking: move('closed'),
    applying: move('closed'),
    open: move('closed'),
    failed: move('closed'),
    closed: stay,
  },
};

export const BRAIN_OPEN_GATE_CHECKING: BrainOpenGateState = Object.freeze({
  kind: 'checking',
  done: 0,
  total: 0,
});

const OPEN: BrainOpenGateLiveState = Object.freeze({ kind: 'open' });

function livePhase(state: BrainOpenGateLiveState): BrainOpenPhase {
  switch (state.kind) {
    case 'checking':
      return { phase: 'checking', done: state.done, total: state.total };
    case 'applying':
    case 'open':
      return { phase: 'open' };
    case 'failed': {
      const [first, ...rest] = state.failures;
      return {
        phase: 'failed',
        reason: 'copy-mismatch',
        failures: [first, ...rest],
        failureCount: state.failureCount,
      };
    }
  }
}

function liveClientPhase(state: BrainOpenGateLiveState): BrainOpenPhase {
  return state.kind === 'applying' ? state.shown : livePhase(state);
}

function enter(state: BrainOpenGateState, event: BrainOpenGateEvent): BrainOpenGateState {
  if (state.kind === 'closed')
    return event.kind === 'held-applied' && state.from.kind === 'applying'
      ? { kind: 'closed', from: OPEN, shown: state.shown }
      : state;
  switch (event.kind) {
    case 'progress':
      return { kind: 'checking', done: event.done, total: event.total };
    case 'check-passed':
      return state.kind === 'checking'
        ? { kind: 'applying', shown: { phase: 'checking', done: state.done, total: state.total } }
        : state;
    case 'held-applied':
      return OPEN;
    case 'check-failed':
      return { kind: 'failed', failures: event.failures, failureCount: event.failureCount };
    case 'brain-closed':
      return { kind: 'closed', from: state, shown: liveClientPhase(state) };
  }
}

export function stepBrainOpenGate(
  state: BrainOpenGateState,
  event: BrainOpenGateEvent,
): { readonly step: BrainOpenGateStep; readonly next: BrainOpenGateState } {
  const step = BRAIN_OPEN_GATE_TRANSITIONS[event.kind][state.kind];
  return { step, next: step.kind === 'move' ? enter(state, event) : state };
}

export function brainOpenGatePhase(state: BrainOpenGateState): BrainOpenPhase {
  return livePhase(state.kind === 'closed' ? state.from : state);
}

export function brainOpenGateClientPhase(state: BrainOpenGateState): BrainOpenPhase {
  return state.kind === 'closed' ? state.shown : liveClientPhase(state);
}

function liveAdmission(state: BrainOpenGateLiveState): BrainOpenAdmission {
  switch (state.kind) {
    case 'checking':
      return 'hold-checking';
    case 'applying':
      return 'hold-applying';
    case 'open':
      return 'admit';
    case 'failed':
      return 'refuse-failed';
  }
}

export function brainOpenAdmission(state: BrainOpenGateState): BrainOpenAdmission {
  if (state.kind !== 'closed') return liveAdmission(state);
  const admission = liveAdmission(state.from);
  return admission === 'hold-checking' || admission === 'hold-applying'
    ? 'refuse-closing'
    : admission;
}

export function brainOpenGateStateOf(phase: BrainOpenPhase): BrainOpenGateState {
  switch (phase.phase) {
    case 'checking':
      return { kind: 'checking', done: phase.done, total: phase.total };
    case 'open':
      return OPEN;
    case 'failed':
      return { kind: 'failed', failures: phase.failures, failureCount: phase.failureCount };
  }
}
