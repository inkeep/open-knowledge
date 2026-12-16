import { msg } from '@lingui/core/macro';
import { useLingui } from '@lingui/react/macro';
import type { WorkspaceAction } from '@/lib/data/settings-access';
import { WorkspaceActionError, type WorkspaceActionFailure } from '@/lib/data/workspace-actions';
import { absoluteTime } from '@/lib/time-display';

export type InvitationAction = Extract<
  WorkspaceAction,
  'workspaces.invitations.create' | 'workspaces.invitations.resend'
>;

export function unconfirmedResendMessage(email: string) {
  return msg`It isn't clear whether the invite to ${email} was resent. Its row shows when it was last resent.`;
}

export function useInvitationFailure() {
  const { t, i18n } = useLingui();
  const limitMessage = (
    failure: Extract<WorkspaceActionFailure, { readonly kind: 'limit' }>,
  ): string => {
    const maximum = failure.maximum;
    const time = absoluteTime(failure.retryAt, i18n.locale, 'mediumDateTime') ?? '';
    switch (failure.limit) {
      case 'workspace':
        return t`Not sent: this workspace reached its limit of ${maximum} invitations in 24 hours. Try again after ${time}.`;
      case 'email':
        return t`Not sent: this address reached its limit of ${maximum} invitations from this workspace in 24 hours. Try again after ${time}.`;
      case 'inviter':
        return t`Not sent: you reached your limit of ${maximum} invitations in 24 hours. Try again after ${time}.`;
      case 'email_resends':
        return t`Not resent: this address reached its limit of ${maximum} resends an hour. Try again after ${time}.`;
      case 'inviter_resends':
        return t`Not resent: you reached your limit of ${maximum} resends an hour. Try again after ${time}.`;
    }
  };
  const refused = (action: InvitationAction): string => {
    switch (action) {
      case 'workspaces.invitations.create':
        return t`Not sent: you cannot invite people to this workspace.`;
      case 'workspaces.invitations.resend':
        return t`You can't manage invites in this workspace.`;
    }
  };
  const tryAgain = (action: InvitationAction, email: string): string => {
    switch (action) {
      case 'workspaces.invitations.create':
        return t`Couldn't send the invitation to ${email}. Try again.`;
      case 'workspaces.invitations.resend':
        return t`Couldn't resend the invitation to ${email}. Try again.`;
    }
  };
  const unshareable = (action: InvitationAction): string => {
    switch (action) {
      case 'workspaces.invitations.create':
        return t`Not sent: you can't share one of the selected brains.`;
      case 'workspaces.invitations.resend':
        return t`Not resent: you can't share one of the brains this invitation offers.`;
    }
  };
  const unanswered = (action: InvitationAction, email: string): string => {
    switch (action) {
      case 'workspaces.invitations.create':
        return t`It isn't clear whether the invite to ${email} was sent. Send it again: if it went through, it shows as already invited.`;
      case 'workspaces.invitations.resend':
        return t(unconfirmedResendMessage(email));
    }
  };
  const conflict = (action: InvitationAction, email: string): string => {
    switch (action) {
      case 'workspaces.invitations.create':
        return tryAgain(action, email);
      case 'workspaces.invitations.resend':
        return t`Couldn't resend the invitation to ${email}. If it was accepted, declined or canceled, it leaves the list. Otherwise, try again.`;
    }
  };
  return (error: unknown, action: InvitationAction, email: string): string | null => {
    if (!(error instanceof WorkspaceActionError)) return tryAgain(action, email);
    const { failure } = error;
    switch (failure.kind) {
      case 'superseded':
        return null;
      case 'workspace-unavailable':
        return t`This workspace is no longer available.`;
      case 'invitation-unavailable':
        return t`This invitation is no longer available.`;
      case 'refused':
        return refused(action);
      case 'outside-company-domains':
        return t`Not sent: members can invite only people at their own email domain.`;
      case 'limit':
        return limitMessage(failure);
      case 'unanswered':
        return unanswered(action, email);
      case 'already-member':
        return t`Not sent: ${email} is already a member of this workspace.`;
      case 'brain-unshareable':
        return unshareable(action);
      case 'busy':
        return conflict(action, email);
      case 'already-invited':
      case 'invitation-answered':
      case 'domain-refused':
      case 'brain-access-blocked':
      case 'sole-brain-owner':
      case 'gone':
      case 'failed':
        return tryAgain(action, email);
    }
  };
}
