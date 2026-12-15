import { describe, expect, test } from 'vitest';
import {
  stepThreadChange,
  THREAD_CHANGE_TRANSITIONS,
  type ThreadChangeEventKind,
  type ThreadChangeState,
  type ThreadChangeStateKind,
  threadChangeLabel,
} from './thread-change-machine';
import { EVENTS, STATES } from './thread-change-machine.test-helper';

type Expected = ThreadChangeState | 'removed' | `refuse:${string}`;

const EXPECTED: Record<ThreadChangeEventKind, Record<ThreadChangeStateKind, Expected>> = {
  applied: {
    shown: { kind: 'waiting', on: 'list', change: 'resolve', answer: 'applied' },
    waiting: 'refuse:answered',
  },
  unconfirmed: {
    shown: { kind: 'waiting', on: 'list', change: 'resolve', answer: 'unconfirmed' },
    waiting: 'refuse:answered',
  },
  failed: { shown: 'removed', waiting: 'refuse:answered' },
  settled: { shown: 'refuse:unanswered', waiting: 'removed' },
  abandoned: { shown: 'removed', waiting: 'removed' },
};

describe('thread change machine', () => {
  test('the table covers every event in every state', () => {
    expect(Object.keys(THREAD_CHANGE_TRANSITIONS).sort()).toEqual(Object.keys(EVENTS).sort());
    for (const row of Object.values(THREAD_CHANGE_TRANSITIONS))
      expect(Object.keys(row).sort()).toEqual(Object.keys(STATES).sort());
  });

  for (const [eventKind, row] of Object.entries(EXPECTED) as [
    ThreadChangeEventKind,
    Record<ThreadChangeStateKind, Expected>,
  ][]) {
    for (const [stateKind, expected] of Object.entries(row) as [
      ThreadChangeStateKind,
      Expected,
    ][]) {
      test(`${eventKind} in ${stateKind}`, () => {
        const { step, next } = stepThreadChange(STATES[stateKind], EVENTS[eventKind]);
        if (expected === 'removed') {
          expect(step).toEqual({ kind: 'move', to: 'removed' });
          expect(next).toBeNull();
          return;
        }
        if (typeof expected === 'string') {
          expect(step).toEqual({ kind: 'refuse', refusal: expected.slice('refuse:'.length) });
          expect(next).toBe(STATES[stateKind]);
          return;
        }
        expect(next).toEqual(expected);
        expect(step).toEqual({ kind: 'move', to: expected.kind });
      });
    }
  }

  test('an answered change stays shown until its list reads settle it, and a refused one leaves at once', () => {
    const shown: ThreadChangeState = { kind: 'shown', change: 'reopen' };
    expect(stepThreadChange(shown, { kind: 'settled' }).next).toBe(shown);
    const waiting = stepThreadChange(shown, { kind: 'unconfirmed' }).next;
    expect(waiting).toEqual({
      kind: 'waiting',
      on: 'list',
      change: 'reopen',
      answer: 'unconfirmed',
    });
    if (waiting === null) throw new Error('an unconfirmed change left before its list read');
    expect(stepThreadChange(waiting, { kind: 'failed' }).next).toBe(waiting);
    expect(stepThreadChange(waiting, { kind: 'settled' }).next).toBeNull();
    expect(stepThreadChange(shown, { kind: 'failed' }).next).toBeNull();
  });

  test('labels name the phase, what a wait is on and the change, never ids', () => {
    expect(Object.values(STATES).map(threadChangeLabel)).toEqual([
      'shown:resolve',
      'waiting:list:delete-thread',
    ]);
  });
});
