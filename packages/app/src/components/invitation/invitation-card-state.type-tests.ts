import type { InvitationCardState } from './invitation-card-state';

export const focusOnShownFailure: InvitationCardState = {
  kind: 'ready',
  failure: { reason: 'unavailable' },
  dialogReturnFocus: 'failure',
};

const noFailureOnShow = { kind: 'ready', failure: null, dialogReturnFocus: 'failure' } as const;

// @ts-expect-error -- focus returns to the failure message only while a failure is on show.
export const focusOnMissingFailure: InvitationCardState = noFailureOnShow;
