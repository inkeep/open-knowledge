import { describe, expect, test } from 'vitest';
import { diskFull, EVENTS, STATES } from './thread-saved-log-machine.test-helper.ts';
import {
  stepThreadSavedLog,
  THREAD_SAVED_LOG_TRANSITIONS,
  type ThreadSavedLogEventKind,
  type ThreadSavedLogRefusal,
  type ThreadSavedLogState,
  type ThreadSavedLogStateKind,
} from './thread-saved-log-machine.ts';

type Expected =
  | { readonly moves: ThreadSavedLogState }
  | { readonly stays: true }
  | { readonly refused: ThreadSavedLogRefusal };

const moves = (state: ThreadSavedLogState): Expected => ({ moves: state });
const stays: Expected = { stays: true };
const refused = (refusal: ThreadSavedLogRefusal): Expected => ({ refused: refusal });

const EXPECTED: Record<ThreadSavedLogEventKind, Record<ThreadSavedLogStateKind, Expected>> = {
  append: {
    open: stays,
    broken: refused('log-broken'),
    deleting: refused('deleting'),
    deleted: refused('deleted'),
    'delete-failed': refused('delete-failed'),
  },
  'write-meta': {
    open: stays,
    broken: stays,
    deleting: refused('deleting'),
    deleted: refused('deleted'),
    'delete-failed': refused('delete-failed'),
  },
  'append-failed': {
    open: moves({ kind: 'broken', failure: diskFull }),
    broken: stays,
    deleting: stays,
    deleted: stays,
    'delete-failed': stays,
  },
  delete: {
    open: moves({ kind: 'deleting' }),
    broken: moves({ kind: 'deleting' }),
    deleting: stays,
    deleted: stays,
    'delete-failed': moves({ kind: 'deleting' }),
  },
  removed: {
    open: refused('not-deleting'),
    broken: refused('not-deleting'),
    deleting: moves({ kind: 'deleted' }),
    deleted: refused('not-deleting'),
    'delete-failed': refused('not-deleting'),
  },
  'remove-failed': {
    open: refused('not-deleting'),
    broken: refused('not-deleting'),
    deleting: moves({ kind: 'delete-failed' }),
    deleted: refused('not-deleting'),
    'delete-failed': refused('not-deleting'),
  },
};

describe('thread saved log machine', () => {
  test('the table covers every event in every state', () => {
    expect(Object.keys(THREAD_SAVED_LOG_TRANSITIONS).sort()).toEqual(Object.keys(EVENTS).sort());
    for (const row of Object.values(THREAD_SAVED_LOG_TRANSITIONS))
      expect(Object.keys(row).sort()).toEqual(Object.keys(STATES).sort());
  });

  for (const [eventKind, row] of Object.entries(EXPECTED) as [
    ThreadSavedLogEventKind,
    Record<ThreadSavedLogStateKind, Expected>,
  ][]) {
    for (const [stateKind, expected] of Object.entries(row) as [
      ThreadSavedLogStateKind,
      Expected,
    ][]) {
      test(`${eventKind} in ${stateKind}`, () => {
        const before = STATES[stateKind];
        const { step, next } = stepThreadSavedLog(before, EVENTS[eventKind]);
        expect(step).toBe(THREAD_SAVED_LOG_TRANSITIONS[eventKind][stateKind]);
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

  test('a broken log keeps the first failure it saw', () => {
    const broken = stepThreadSavedLog(STATES.open, EVENTS['append-failed']).next;
    const again = stepThreadSavedLog(broken, {
      kind: 'append-failed',
      failure: { reason: 'write-failed', since: 9_000 },
    }).next;
    expect(again).toEqual({ kind: 'broken', failure: diskFull });
  });
});
