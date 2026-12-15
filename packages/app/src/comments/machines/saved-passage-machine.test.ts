import { describe, expect, test } from 'vitest';
import {
  SAVED_PASSAGE_TRANSITIONS,
  type SavedPassageEventKind,
  type SavedPassageState,
  type SavedPassageStateKind,
  stepSavedPassage,
} from './saved-passage-machine';
import { after, before, EVENTS, STATES } from './saved-passage-machine.test-helper';

const EXPECTED: Record<
  SavedPassageEventKind,
  Record<SavedPassageStateKind, SavedPassageState | 'stay' | 'refused'>
> = {
  listed: {
    unread: { kind: 'listed', passage: after },
    listed: { kind: 'listed', passage: after },
    reading: { kind: 'listed', passage: after },
    read: { kind: 'listed', passage: after },
    failed: { kind: 'listed', passage: after },
  },
  'read-started': {
    unread: { kind: 'reading', previous: null },
    listed: { kind: 'reading', previous: before },
    reading: 'stay',
    read: { kind: 'reading', previous: before },
    failed: { kind: 'reading', previous: before },
  },
  'read-succeeded': {
    unread: 'refused',
    listed: 'refused',
    reading: { kind: 'read', passage: { kind: 'lost', reason: null } },
    read: 'refused',
    failed: 'refused',
  },
  'read-failed': {
    unread: 'refused',
    listed: 'refused',
    reading: { kind: 'failed', previous: before },
    read: 'refused',
    failed: 'refused',
  },
};

describe('saved passage machine', () => {
  test('the table covers every event in every state', () => {
    expect(Object.keys(SAVED_PASSAGE_TRANSITIONS).sort()).toEqual(Object.keys(EVENTS).sort());
    for (const row of Object.values(SAVED_PASSAGE_TRANSITIONS))
      expect(Object.keys(row).sort()).toEqual(Object.keys(STATES).sort());
  });

  for (const [eventKind, row] of Object.entries(EXPECTED) as [
    SavedPassageEventKind,
    Record<SavedPassageStateKind, SavedPassageState | 'stay' | 'refused'>,
  ][]) {
    for (const [stateKind, expected] of Object.entries(row) as [
      SavedPassageStateKind,
      SavedPassageState | 'stay' | 'refused',
    ][]) {
      test(`${eventKind} in ${stateKind}`, () => {
        const { step, next } = stepSavedPassage(STATES[stateKind], EVENTS[eventKind]);
        if (expected === 'refused') {
          expect(step).toEqual({ kind: 'refuse', refusal: 'no-read-in-flight' });
          expect(next).toBe(STATES[stateKind]);
          return;
        }
        if (expected === 'stay') {
          expect(step).toEqual({ kind: 'stay' });
          expect(next).toBe(STATES[stateKind]);
          return;
        }
        expect(step).toEqual({ kind: 'move', to: expected.kind });
        expect(next).toEqual(expected);
      });
    }
  }

  test('a failed read keeps the passage that a read before it returned', () => {
    const reading = stepSavedPassage(
      { kind: 'read', passage: { kind: 'lost', reason: null } },
      { kind: 'read-started' },
    );
    expect(stepSavedPassage(reading.next, { kind: 'read-failed' }).next).toEqual({
      kind: 'failed',
      previous: { kind: 'lost', reason: null },
    });
  });
});
