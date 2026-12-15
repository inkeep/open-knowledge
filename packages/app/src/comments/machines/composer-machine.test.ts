import { describe, expect, test } from 'vitest';
import {
  COMPOSER_TRANSITIONS,
  type ComposerEventKind,
  type ComposerState,
  type ComposerStateKind,
  composerInFlight,
  composerStateLabel,
  currentComposerState,
  stepComposer,
} from './composer-machine';
import { EVENTS, STATES } from './composer-machine.test-helper';

type Expected = ComposerState | `refuse:${string}`;

const EXPECTED: Record<ComposerEventKind, Record<ComposerStateKind, Expected>> = {
  check: {
    composing: { kind: 'checking', revision: 7 },
    checking: 'refuse:in-flight',
    queueing: 'refuse:in-flight',
    queued: 'refuse:already-queued',
    refused: { kind: 'checking', revision: 7 },
  },
  submit: {
    composing: { kind: 'queueing', revision: 7 },
    checking: 'refuse:in-flight',
    queueing: 'refuse:in-flight',
    queued: 'refuse:already-queued',
    refused: { kind: 'queueing', revision: 7 },
  },
  checked: {
    composing: 'refuse:not-checking',
    checking: { kind: 'queueing', revision: 4 },
    queueing: 'refuse:not-checking',
    queued: 'refuse:not-checking',
    refused: 'refuse:not-checking',
  },
  enqueued: {
    composing: 'refuse:not-in-flight',
    checking: 'refuse:not-in-flight',
    queueing: { kind: 'queued', revision: 4 },
    queued: 'refuse:not-in-flight',
    refused: 'refuse:not-in-flight',
  },
  refused: {
    composing: 'refuse:not-in-flight',
    checking: { kind: 'refused', reason: 'not-saved' },
    queueing: { kind: 'refused', reason: 'not-saved' },
    queued: 'refuse:not-in-flight',
    refused: 'refuse:not-in-flight',
  },
  kept: {
    composing: 'refuse:not-in-flight',
    checking: { kind: 'composing' },
    queueing: { kind: 'composing' },
    queued: 'refuse:not-in-flight',
    refused: 'refuse:not-in-flight',
  },
  dismissed: {
    composing: STATES.composing,
    checking: STATES.checking,
    queueing: STATES.queueing,
    queued: STATES.queued,
    refused: { kind: 'composing' },
  },
};

describe('comment composer submit machine', () => {
  test('the table covers every event in every state', () => {
    expect(Object.keys(COMPOSER_TRANSITIONS).sort()).toEqual(Object.keys(EVENTS).sort());
    for (const row of Object.values(COMPOSER_TRANSITIONS))
      expect(Object.keys(row).sort()).toEqual(Object.keys(STATES).sort());
  });

  for (const [eventKind, row] of Object.entries(EXPECTED) as [
    ComposerEventKind,
    Record<ComposerStateKind, Expected>,
  ][]) {
    for (const [stateKind, expected] of Object.entries(row) as [ComposerStateKind, Expected][]) {
      test(`${eventKind} in ${stateKind}`, () => {
        const { step, next } = stepComposer(STATES[stateKind], EVENTS[eventKind]);
        if (typeof expected === 'string') {
          expect(step).toEqual({ kind: 'refuse', refusal: expected.slice('refuse:'.length) });
          expect(next).toBe(STATES[stateKind]);
          return;
        }
        expect(next).toEqual(expected);
        if (step.kind === 'move') expect(step.to).toBe(next.kind);
        else expect(next).toBe(STATES[stateKind]);
      });
    }
  }

  test('a second submit while the first is still queueing is refused, so one edit queues once', () => {
    const first = stepComposer(STATES.composing, { kind: 'submit', revision: 3 });
    const second = stepComposer(first.next, { kind: 'submit', revision: 3 });
    expect(second.step).toEqual({ kind: 'refuse', refusal: 'in-flight' });
    expect(stepComposer(second.next, { kind: 'enqueued' }).next).toEqual({
      kind: 'queued',
      revision: 3,
    });
  });

  test('a queued revision blocks submitting it again until the draft moves on', () => {
    const queued: ComposerState = { kind: 'queued', revision: 3 };
    expect(currentComposerState(queued, 3)).toBe(queued);
    expect(currentComposerState(queued, 4)).toEqual({ kind: 'composing' });
    expect(currentComposerState(STATES.refused, 9)).toBe(STATES.refused);
  });

  test('only checking and queueing are in flight', () => {
    expect(
      (Object.keys(STATES) as ComposerStateKind[]).filter((kind) => composerInFlight(STATES[kind])),
    ).toEqual(['checking', 'queueing']);
  });

  test('labels name the refusal and never a revision', () => {
    expect(Object.values(STATES).map(composerStateLabel)).toEqual([
      'composing',
      'checking',
      'queueing',
      'queued',
      'refused:selection-changed',
    ]);
  });
});
