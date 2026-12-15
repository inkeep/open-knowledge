import type { InvitationActionFailure } from './invitation-data';

export type ShownInvitationActionFailure = Exclude<
  InvitationActionFailure,
  { readonly reason: 'refused' | 'signed-out' }
>;

export type InvitationCardState =
  | {
      readonly kind: 'ready';
      readonly failure: ShownInvitationActionFailure | null;
      readonly dialogReturnFocus: 'decline';
    }
  | {
      readonly kind: 'ready';
      readonly failure: ShownInvitationActionFailure;
      readonly dialogReturnFocus: 'failure';
    }
  | {
      readonly kind: 'confirming-decline';
      readonly failure: ShownInvitationActionFailure | null;
    }
  | { readonly kind: 'accepting' }
  | { readonly kind: 'declining' };

export type InvitationCardEvent =
  | { readonly kind: 'accept-started' }
  | { readonly kind: 'decline-opened' }
  | { readonly kind: 'decline-dismissed' }
  | { readonly kind: 'decline-started' }
  | { readonly kind: 'action-failed'; readonly failure: ShownInvitationActionFailure }
  | { readonly kind: 'answer-refused' };

export const INITIAL_INVITATION_CARD: InvitationCardState = {
  kind: 'ready',
  failure: null,
  dialogReturnFocus: 'decline',
};

export function transitionInvitationCard(
  state: InvitationCardState,
  event: InvitationCardEvent,
): InvitationCardState {
  switch (event.kind) {
    case 'accept-started':
      return state.kind === 'ready' ? { kind: 'accepting' } : state;
    case 'decline-opened':
      return state.kind === 'ready'
        ? { kind: 'confirming-decline', failure: state.failure }
        : state;
    case 'decline-dismissed':
      return state.kind === 'confirming-decline'
        ? { kind: 'ready', failure: state.failure, dialogReturnFocus: 'decline' }
        : state;
    case 'decline-started':
      return state.kind === 'confirming-decline' ? { kind: 'declining' } : state;
    case 'action-failed':
      if (state.kind === 'accepting')
        return { kind: 'ready', failure: event.failure, dialogReturnFocus: 'decline' };
      if (state.kind === 'declining')
        return { kind: 'ready', failure: event.failure, dialogReturnFocus: 'failure' };
      return state;
    case 'answer-refused':
      return state.kind === 'accepting' || state.kind === 'declining'
        ? INITIAL_INVITATION_CARD
        : state;
  }
}
