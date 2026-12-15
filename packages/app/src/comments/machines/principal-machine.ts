import type { PrincipalIdentity } from '@/lib/principal-identity';

export type PrincipalReadFailure =
  | 'unreachable'
  | 'unavailable'
  | 'throttled'
  | 'refused'
  | 'rejected'
  | 'server-error'
  | 'unreadable'
  | 'internal'
  | 'identity-refused';

interface PrincipalFailurePolicy {
  readonly retriesOnItsOwn: boolean;
  readonly temporary: boolean;
}

const FAILURE_POLICY: Readonly<Record<PrincipalReadFailure, PrincipalFailurePolicy>> = {
  unreachable: { retriesOnItsOwn: true, temporary: true },
  unavailable: { retriesOnItsOwn: true, temporary: true },
  throttled: { retriesOnItsOwn: false, temporary: true },
  refused: { retriesOnItsOwn: false, temporary: false },
  rejected: { retriesOnItsOwn: false, temporary: false },
  'server-error': { retriesOnItsOwn: false, temporary: false },
  unreadable: { retriesOnItsOwn: false, temporary: false },
  internal: { retriesOnItsOwn: false, temporary: false },
  'identity-refused': { retriesOnItsOwn: false, temporary: false },
};

export function principalFailureRetries(reason: PrincipalReadFailure): boolean {
  return FAILURE_POLICY[reason].retriesOnItsOwn;
}

export function principalFailureIsTemporary(reason: PrincipalReadFailure): boolean {
  return FAILURE_POLICY[reason].temporary;
}

export type PrincipalState =
  | { readonly kind: 'resolving' }
  | { readonly kind: 'failed'; readonly failures: number; readonly reason: PrincipalReadFailure }
  | { readonly kind: 'retrying'; readonly failures: number; readonly reason: PrincipalReadFailure }
  | { readonly kind: 'known'; readonly principal: PrincipalIdentity };

export type PrincipalStateKind = PrincipalState['kind'];

export type PrincipalEvent =
  | { readonly kind: 'read-started' }
  | { readonly kind: 'read-succeeded'; readonly principal: PrincipalIdentity }
  | {
      readonly kind: 'read-failed';
      readonly reason: Exclude<PrincipalReadFailure, 'identity-refused'>;
    }
  | { readonly kind: 'bind-failed' };

export type PrincipalEventKind = PrincipalEvent['kind'];

export type PrincipalRefusal = 'no-read-in-flight';

export type PrincipalStep =
  | { readonly kind: 'move'; readonly to: PrincipalStateKind }
  | { readonly kind: 'stay' }
  | { readonly kind: 'refuse'; readonly refusal: PrincipalRefusal };

const stay: PrincipalStep = { kind: 'stay' };
const move = (to: PrincipalStateKind): PrincipalStep => ({ kind: 'move', to });
const noReadInFlight: PrincipalStep = { kind: 'refuse', refusal: 'no-read-in-flight' };

export const PRINCIPAL_TRANSITIONS: Readonly<
  Record<PrincipalEventKind, Readonly<Record<PrincipalStateKind, PrincipalStep>>>
> = {
  'read-started': {
    resolving: stay,
    failed: move('retrying'),
    retrying: stay,
    known: stay,
  },
  'read-succeeded': {
    resolving: move('known'),
    failed: noReadInFlight,
    retrying: move('known'),
    known: move('known'),
  },
  'read-failed': {
    resolving: move('failed'),
    failed: noReadInFlight,
    retrying: move('failed'),
    known: stay,
  },
  'bind-failed': {
    resolving: move('failed'),
    failed: noReadInFlight,
    retrying: move('failed'),
    known: stay,
  },
};

export const PRINCIPAL_RESOLVING: PrincipalState = Object.freeze({ kind: 'resolving' });

function failuresSoFar(state: PrincipalState): number {
  return state.kind === 'failed' || state.kind === 'retrying' ? state.failures : 0;
}

function enter(state: PrincipalState, event: PrincipalEvent): PrincipalState {
  switch (event.kind) {
    case 'read-started':
      return state.kind === 'failed'
        ? { kind: 'retrying', failures: state.failures, reason: state.reason }
        : state;
    case 'read-succeeded':
      return { kind: 'known', principal: event.principal };
    case 'read-failed':
      return { kind: 'failed', failures: failuresSoFar(state) + 1, reason: event.reason };
    case 'bind-failed':
      return { kind: 'failed', failures: failuresSoFar(state) + 1, reason: 'identity-refused' };
  }
}

export function stepPrincipal(
  state: PrincipalState,
  event: PrincipalEvent,
): { readonly step: PrincipalStep; readonly next: PrincipalState } {
  const step = PRINCIPAL_TRANSITIONS[event.kind][state.kind];
  return { step, next: step.kind === 'move' ? enter(state, event) : state };
}

export type PrincipalStateLabel =
  | 'resolving'
  | `failed:${PrincipalReadFailure}`
  | 'retrying'
  | 'known';

export function principalStateLabel(state: PrincipalState): PrincipalStateLabel {
  switch (state.kind) {
    case 'failed':
      return `failed:${state.reason}`;
    case 'resolving':
    case 'retrying':
    case 'known':
      return state.kind;
  }
}
