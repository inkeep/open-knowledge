import { describe, expect, test } from 'vitest';
import {
  COMPOSER_SESSION_TRANSITIONS,
  type ComposerSessionEventKind,
  type ComposerSessionState,
  type ComposerSessionStateKind,
  composerSessionLabel,
  composerSessionShows,
  stepComposerSession,
} from './composer-session-machine';
import { EVENTS, OTHER_SELECTION, SELECTION, STATES } from './composer-session-machine.test-helper';

const OPENED: ComposerSessionState = {
  kind: 'open',
  id: 'second',
  docId: 'doc-1',
  selection: OTHER_SELECTION,
};
const UNBOUND: ComposerSessionState = {
  kind: 'waiting',
  on: 'document',
  id: 'third',
  selection: OTHER_SELECTION,
};
const CLOSED: ComposerSessionState = { kind: 'closed' };

const EXPECTED: Record<
  ComposerSessionEventKind,
  Record<ComposerSessionStateKind, ComposerSessionState | 'stay'>
> = {
  opened: { closed: OPENED, waiting: OPENED, open: OPENED },
  'opened-unbound': { closed: UNBOUND, waiting: UNBOUND, open: UNBOUND },
  submitted: { closed: 'stay', waiting: CLOSED, open: CLOSED },
  dismissed: { closed: 'stay', waiting: CLOSED, open: CLOSED },
  'document-resolved': {
    closed: 'stay',
    waiting: { kind: 'open', id: 'first', docId: 'doc-1', selection: SELECTION },
    open: 'stay',
  },
  'document-replaced': { closed: 'stay', waiting: CLOSED, open: CLOSED },
};

describe('selection composer session machine', () => {
  test('the table covers every event in every state', () => {
    expect(Object.keys(COMPOSER_SESSION_TRANSITIONS).sort()).toEqual(Object.keys(EVENTS).sort());
    for (const row of Object.values(COMPOSER_SESSION_TRANSITIONS))
      expect(Object.keys(row).sort()).toEqual(Object.keys(STATES).sort());
  });

  for (const [eventKind, row] of Object.entries(EXPECTED) as [
    ComposerSessionEventKind,
    Record<ComposerSessionStateKind, ComposerSessionState | 'stay'>,
  ][]) {
    for (const [stateKind, expected] of Object.entries(row) as [
      ComposerSessionStateKind,
      ComposerSessionState | 'stay',
    ][]) {
      test(`${eventKind} in ${stateKind}`, () => {
        const { step, next } = stepComposerSession(STATES[stateKind], EVENTS[eventKind]);
        if (expected === 'stay') {
          expect(step).toEqual({ kind: 'stay' });
          expect(next).toBe(STATES[stateKind]);
          return;
        }
        expect(next).toEqual(expected);
        expect(step).toEqual({ kind: 'move', to: next.kind });
      });
    }
  }

  test('a session shows while it waits for a document, then beside its own document or while the id is briefly unknown', () => {
    const bound = stepComposerSession(STATES.waiting, EVENTS['document-resolved']).next;

    expect(composerSessionShows(STATES.closed, 'doc-1')).toBe(false);
    expect(composerSessionShows(STATES.waiting, null)).toBe(true);
    expect(composerSessionShows(bound, 'doc-1')).toBe(true);
    expect(composerSessionShows(bound, 'doc-2')).toBe(false);
    expect(composerSessionShows(bound, null)).toBe(true);
  });

  test('labels name the session and the wait for a document, never ids or text', () => {
    expect(Object.values(STATES).map(composerSessionLabel)).toEqual([
      'closed',
      'waiting:document',
      'open',
    ]);
  });
});
