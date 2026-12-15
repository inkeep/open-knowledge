import { describe, expect, test } from 'vitest';
import {
  HANDOFFS_WRITTEN,
  type HandoffWriteEffect,
  type HandoffWriteEvent,
  type HandoffWriteState,
  stepHandoffWrites,
  unwrittenHandoffs,
} from './handoff-write-state.ts';

const STATES = {
  written: HANDOFFS_WRITTEN,
  unwritten: { kind: 'unwritten', brains: ['a'] },
  'closed, clean': { kind: 'closed', unwritten: [] },
  'closed, unwritten': { kind: 'closed', unwritten: ['a'] },
} satisfies Record<string, HandoffWriteState>;

const EVENTS = {
  saved: { kind: 'saved' },
  'save-failed': { kind: 'save-failed', brains: ['a', 'b'] },
  'retry-failed': { kind: 'retry-failed' },
  closing: { kind: 'closing' },
} satisfies Record<string, HandoffWriteEvent>;

type Expected = {
  readonly next: HandoffWriteState;
  readonly effects: readonly HandoffWriteEffect[];
  readonly lost?: readonly string[];
};

const EXPECTED: Record<keyof typeof EVENTS, Record<keyof typeof STATES, Expected>> = {
  saved: {
    written: { next: HANDOFFS_WRITTEN, effects: [] },
    unwritten: { next: HANDOFFS_WRITTEN, effects: ['cancel-retry'] },
    'closed, clean': { next: { kind: 'closed', unwritten: [] }, effects: [] },
    'closed, unwritten': { next: { kind: 'closed', unwritten: [] }, effects: [] },
  },
  'save-failed': {
    written: { next: { kind: 'unwritten', brains: ['a', 'b'] }, effects: ['arm-retry'] },
    unwritten: { next: { kind: 'unwritten', brains: ['a', 'b'] }, effects: [] },
    'closed, clean': { next: { kind: 'closed', unwritten: [] }, effects: [], lost: ['a', 'b'] },
    'closed, unwritten': {
      next: { kind: 'closed', unwritten: [] },
      effects: [],
      lost: ['a', 'b'],
    },
  },
  'retry-failed': {
    written: { next: HANDOFFS_WRITTEN, effects: [] },
    unwritten: { next: { kind: 'unwritten', brains: ['a'] }, effects: ['arm-retry'] },
    'closed, clean': { next: { kind: 'closed', unwritten: [] }, effects: [] },
    'closed, unwritten': { next: { kind: 'closed', unwritten: ['a'] }, effects: [] },
  },
  closing: {
    written: { next: { kind: 'closed', unwritten: [] }, effects: ['cancel-retry'] },
    unwritten: { next: { kind: 'closed', unwritten: ['a'] }, effects: ['cancel-retry', 'flush'] },
    'closed, clean': { next: { kind: 'closed', unwritten: [] }, effects: [] },
    'closed, unwritten': { next: { kind: 'closed', unwritten: ['a'] }, effects: [] },
  },
};

describe('the upload hand-off write transitions', () => {
  const cells = Object.entries(EXPECTED).flatMap(([event, row]) =>
    Object.entries(row).map(
      ([state, expected]) =>
        [event as keyof typeof EVENTS, state as keyof typeof STATES, expected] as const,
    ),
  );

  test('covers every event in every state', () => {
    expect(cells).toHaveLength(Object.keys(EVENTS).length * Object.keys(STATES).length);
  });

  test.each(cells)('%s while %s', (event, state, expected) => {
    expect(stepHandoffWrites(STATES[state], EVENTS[event])).toEqual({
      next: expected.next,
      effects: expected.effects,
      lost: expected.lost ?? [],
    });
  });
});

test('a failure while unwritten adds its brains once and keeps the retry already armed', () => {
  const { next, effects } = stepHandoffWrites(
    { kind: 'unwritten', brains: ['a', 'b'] },
    { kind: 'save-failed', brains: ['b', 'c'] },
  );
  expect(unwrittenHandoffs(next)).toEqual(['a', 'b', 'c']);
  expect(effects).toEqual([]);
});
