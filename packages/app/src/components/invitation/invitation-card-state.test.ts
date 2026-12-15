import { describe, expect, test } from 'vitest';
import {
  INITIAL_INVITATION_CARD,
  type InvitationCardEvent,
  type InvitationCardState,
  type ShownInvitationActionFailure,
  transitionInvitationCard,
} from './invitation-card-state';

const UNAVAILABLE: ShownInvitationActionFailure = { reason: 'unavailable' };
const UNKNOWN: ShownInvitationActionFailure = { reason: 'unknown' };

function walk(events: readonly InvitationCardEvent[]): InvitationCardState {
  return events.reduce(transitionInvitationCard, INITIAL_INVITATION_CARD);
}

describe('the pending invitation card', () => {
  test('starts ready, with no failure on show', () => {
    expect(INITIAL_INVITATION_CARD).toEqual({
      kind: 'ready',
      failure: null,
      dialogReturnFocus: 'decline',
    });
  });

  test('accepts from a ready card and clears an earlier failure', () => {
    expect(
      walk([
        { kind: 'accept-started' },
        { kind: 'action-failed', failure: UNAVAILABLE },
        { kind: 'accept-started' },
      ]),
    ).toEqual({ kind: 'accepting' });
  });

  test('shows a failed accept, and the closing confirmation later returns focus to Decline', () => {
    expect(walk([{ kind: 'accept-started' }, { kind: 'action-failed', failure: UNKNOWN }])).toEqual(
      { kind: 'ready', failure: UNKNOWN, dialogReturnFocus: 'decline' },
    );
  });

  test('a refused join returns to a ready card with the answer controls usable', () => {
    expect(walk([{ kind: 'accept-started' }, { kind: 'answer-refused' }])).toEqual(
      INITIAL_INVITATION_CARD,
    );
  });

  test('a refused decline closes the confirmation and returns to a ready card', () => {
    expect(
      walk([{ kind: 'decline-opened' }, { kind: 'decline-started' }, { kind: 'answer-refused' }]),
    ).toEqual(INITIAL_INVITATION_CARD);
  });

  test('opens the decline confirmation with an earlier failure still on show', () => {
    expect(
      walk([
        { kind: 'accept-started' },
        { kind: 'action-failed', failure: UNAVAILABLE },
        { kind: 'decline-opened' },
      ]),
    ).toEqual({ kind: 'confirming-decline', failure: UNAVAILABLE });
  });

  test('returns focus to Decline when the confirmation is dismissed, keeping the failure on show', () => {
    expect(
      walk([
        { kind: 'accept-started' },
        { kind: 'action-failed', failure: UNAVAILABLE },
        { kind: 'decline-opened' },
        { kind: 'decline-dismissed' },
      ]),
    ).toEqual({
      kind: 'ready',
      failure: UNAVAILABLE,
      dialogReturnFocus: 'decline',
    });
  });

  test('declines once confirmed and clears an earlier failure', () => {
    expect(
      walk([
        { kind: 'accept-started' },
        { kind: 'action-failed', failure: UNAVAILABLE },
        { kind: 'decline-opened' },
        { kind: 'decline-started' },
      ]),
    ).toEqual({ kind: 'declining' });
  });

  test('shows a failed decline and sends focus to the failure as the confirmation closes', () => {
    expect(
      walk([
        { kind: 'decline-opened' },
        { kind: 'decline-started' },
        { kind: 'action-failed', failure: UNAVAILABLE },
      ]),
    ).toEqual({
      kind: 'ready',
      failure: UNAVAILABLE,
      dialogReturnFocus: 'failure',
    });
  });

  test('returns focus to Decline when a later confirmation is dismissed after a failed decline', () => {
    expect(
      walk([
        { kind: 'decline-opened' },
        { kind: 'decline-started' },
        { kind: 'action-failed', failure: UNAVAILABLE },
        { kind: 'decline-opened' },
        { kind: 'decline-dismissed' },
      ]),
    ).toEqual({
      kind: 'ready',
      failure: UNAVAILABLE,
      dialogReturnFocus: 'decline',
    });
  });

  const accepting = walk([{ kind: 'accept-started' }]);
  const confirming = walk([{ kind: 'decline-opened' }]);
  const declining = walk([{ kind: 'decline-opened' }, { kind: 'decline-started' }]);

  test.each([
    { name: 'accepting', state: accepting, event: { kind: 'accept-started' } },
    { name: 'accepting', state: accepting, event: { kind: 'decline-opened' } },
    { name: 'accepting', state: accepting, event: { kind: 'decline-dismissed' } },
    { name: 'accepting', state: accepting, event: { kind: 'decline-started' } },
    { name: 'confirming a decline', state: confirming, event: { kind: 'accept-started' } },
    { name: 'confirming a decline', state: confirming, event: { kind: 'decline-opened' } },
    {
      name: 'confirming a decline',
      state: confirming,
      event: { kind: 'action-failed', failure: UNAVAILABLE },
    },
    { name: 'declining', state: declining, event: { kind: 'accept-started' } },
    { name: 'declining', state: declining, event: { kind: 'decline-opened' } },
    { name: 'declining', state: declining, event: { kind: 'decline-dismissed' } },
    { name: 'declining', state: declining, event: { kind: 'decline-started' } },
    { name: 'confirming a decline', state: confirming, event: { kind: 'answer-refused' } },
    { name: 'ready', state: INITIAL_INVITATION_CARD, event: { kind: 'answer-refused' } },
    { name: 'ready', state: INITIAL_INVITATION_CARD, event: { kind: 'decline-dismissed' } },
    { name: 'ready', state: INITIAL_INVITATION_CARD, event: { kind: 'decline-started' } },
    {
      name: 'ready',
      state: INITIAL_INVITATION_CARD,
      event: { kind: 'action-failed', failure: UNAVAILABLE },
    },
  ] satisfies { name: string; state: InvitationCardState; event: InvitationCardEvent }[])(
    'stays $name on $event.kind',
    ({ state, event }) => {
      expect(transitionInvitationCard(state, event)).toBe(state);
    },
  );
});
