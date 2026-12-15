import { describe, expect, test } from 'vitest';
import {
  CARD_ACTION_TRANSITIONS,
  type CardActionEventKind,
  type CardActionState,
  type CardActionStateKind,
  cardActionLabel,
  stepCardAction,
} from './card-action-machine';
import { EVENTS, STATES } from './card-action-machine.test-helper';

type Expected = CardActionState | `refuse:${string}`;

const EXPECTED: Record<CardActionEventKind, Record<CardActionStateKind, Expected>> = {
  started: {
    idle: { kind: 'applying', action: 'delete-message' },
    applying: 'refuse:busy',
    confirming: 'refuse:busy',
  },
  applied: {
    idle: 'refuse:not-applying',
    applying: { kind: 'idle' },
    confirming: 'refuse:not-applying',
  },
  failed: {
    idle: 'refuse:not-applying',
    applying: { kind: 'idle' },
    confirming: 'refuse:not-applying',
  },
  unconfirmed: {
    idle: 'refuse:not-applying',
    applying: { kind: 'confirming', action: 'resolve' },
    confirming: 'refuse:not-applying',
  },
  listed: {
    idle: 'refuse:not-confirming',
    applying: 'refuse:not-confirming',
    confirming: { kind: 'idle' },
  },
};

describe('thread card action machine', () => {
  test('the table covers every event in every state', () => {
    expect(Object.keys(CARD_ACTION_TRANSITIONS).sort()).toEqual(Object.keys(EVENTS).sort());
    for (const row of Object.values(CARD_ACTION_TRANSITIONS))
      expect(Object.keys(row).sort()).toEqual(Object.keys(STATES).sort());
  });

  for (const [eventKind, row] of Object.entries(EXPECTED) as [
    CardActionEventKind,
    Record<CardActionStateKind, Expected>,
  ][]) {
    for (const [stateKind, expected] of Object.entries(row) as [CardActionStateKind, Expected][]) {
      test(`${eventKind} in ${stateKind}`, () => {
        const { step, next } = stepCardAction(STATES[stateKind], EVENTS[eventKind]);
        if (typeof expected === 'string') {
          expect(step).toEqual({ kind: 'refuse', refusal: expected.slice('refuse:'.length) });
          expect(next).toBe(STATES[stateKind]);
          return;
        }
        expect(next).toEqual(expected);
        expect(step).toEqual({ kind: 'move', to: next.kind });
      });
    }
  }

  test('an answered action releases the card at once; only an unconfirmed one waits for the list', () => {
    const applying = stepCardAction(STATES.idle, { kind: 'started', action: 'resolve' }).next;
    expect(stepCardAction(applying, { kind: 'applied' }).next).toEqual({ kind: 'idle' });
    const confirming = stepCardAction(applying, { kind: 'unconfirmed' }).next;
    expect(confirming).toEqual({ kind: 'confirming', action: 'resolve' });
    expect(stepCardAction(confirming, { kind: 'started', action: 'reopen' }).step).toEqual({
      kind: 'refuse',
      refusal: 'busy',
    });
    expect(stepCardAction(confirming, { kind: 'listed' }).next).toEqual({ kind: 'idle' });
  });

  test('labels name the phase and the action only', () => {
    expect(Object.values(STATES).map(cardActionLabel)).toEqual([
      'idle',
      'applying:resolve',
      'confirming:delete-thread',
    ]);
  });
});
