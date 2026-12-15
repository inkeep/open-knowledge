import { describe, expect, test } from 'vitest';
import {
  PRINCIPAL_TRANSITIONS,
  type PrincipalEventKind,
  type PrincipalReadFailure,
  type PrincipalState,
  type PrincipalStateKind,
  principalFailureRetries,
  principalStateLabel,
  stepPrincipal,
} from './principal-machine';
import { EVENTS, me, other, STATES } from './principal-machine.test-helper';

const EXPECTED: Record<
  PrincipalEventKind,
  Record<PrincipalStateKind, PrincipalState | 'refused'>
> = {
  'read-started': {
    resolving: STATES.resolving,
    failed: { kind: 'retrying', failures: 2, reason: 'unreachable' },
    retrying: STATES.retrying,
    known: STATES.known,
  },
  'read-succeeded': {
    resolving: { kind: 'known', principal: other },
    failed: 'refused',
    retrying: { kind: 'known', principal: other },
    known: { kind: 'known', principal: other },
  },
  'read-failed': {
    resolving: { kind: 'failed', failures: 1, reason: 'unreadable' },
    failed: 'refused',
    retrying: { kind: 'failed', failures: 3, reason: 'unreadable' },
    known: STATES.known,
  },
  'bind-failed': {
    resolving: { kind: 'failed', failures: 1, reason: 'identity-refused' },
    failed: 'refused',
    retrying: { kind: 'failed', failures: 3, reason: 'identity-refused' },
    known: STATES.known,
  },
};

describe('principal readiness machine', () => {
  test('the table covers every event in every state', () => {
    expect(Object.keys(PRINCIPAL_TRANSITIONS).sort()).toEqual(Object.keys(EVENTS).sort());
    for (const row of Object.values(PRINCIPAL_TRANSITIONS))
      expect(Object.keys(row).sort()).toEqual(Object.keys(STATES).sort());
  });

  for (const [eventKind, row] of Object.entries(EXPECTED) as [
    PrincipalEventKind,
    Record<PrincipalStateKind, PrincipalState | 'refused'>,
  ][]) {
    for (const [stateKind, expected] of Object.entries(row) as [
      PrincipalStateKind,
      PrincipalState | 'refused',
    ][]) {
      test(`${eventKind} in ${stateKind}`, () => {
        const { step, next } = stepPrincipal(STATES[stateKind], EVENTS[eventKind]);
        if (expected === 'refused') {
          expect(step).toEqual({ kind: 'refuse', refusal: 'no-read-in-flight' });
          expect(next).toBe(STATES[stateKind]);
          return;
        }
        expect(next).toEqual(expected);
        if (step.kind === 'move') expect(next.kind).toBe(step.to);
        else expect(next).toBe(STATES[stateKind]);
      });
    }
  }

  test('a failed read never loses a principal that was already known', () => {
    const { next } = stepPrincipal(STATES.known, { kind: 'read-failed', reason: 'unreachable' });
    expect(next).toEqual({ kind: 'known', principal: me });
  });

  test('only a transport failure or an answered temporary outage retries on its own', () => {
    const reasons: PrincipalReadFailure[] = [
      'unreachable',
      'unavailable',
      'throttled',
      'refused',
      'rejected',
      'server-error',
      'unreadable',
      'internal',
      'identity-refused',
    ];
    expect(reasons.filter(principalFailureRetries)).toEqual(['unreachable', 'unavailable']);
  });

  test('labels name the failure reason and nothing unbounded', () => {
    const states: PrincipalState[] = [
      STATES.resolving,
      { kind: 'failed', failures: 7, reason: 'unreachable' },
      { kind: 'failed', failures: 1, reason: 'unreadable' },
      STATES.retrying,
      STATES.known,
    ];
    expect(states.map(principalStateLabel)).toEqual([
      'resolving',
      'failed:unreachable',
      'failed:unreadable',
      'retrying',
      'known',
    ]);
  });
});
