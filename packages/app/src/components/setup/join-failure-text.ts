import { msg } from '@lingui/core/macro';
import { useLingui } from '@lingui/react/macro';
import { invitationHoldUpMessage } from '@/lib/invitation-hold-up';
import { invitationAnswerMessage } from '@/lib/invitations-for-you-messages';
import { namedMessage, type ProseMessage } from '@/lib/named-message';
import type { JoinWorkspacesFailure } from './join-row';
import type { JoinFailure } from './setup-workspace';

export function useJoinFailureText(failure: JoinWorkspacesFailure | null): ProseMessage | null {
  const { t } = useLingui();

  const companyFailureMessage = (name: string, cause: JoinFailure): ProseMessage | null => {
    switch (cause.reason) {
      case 'not-eligible':
        return namedMessage(
          msg({
            message: 'You can no longer join {name}. Ask one of its admins for an invitation.',
          }),
          { name },
        );
      case 'membership-limit':
        return t`You've reached the workspace membership limit.`;
      case 'invitation-blocked':
        return namedMessage(
          msg({
            message:
              "Your pending invitation to {name} can't be used yet. Ask one of its admins to check the invitation.",
          }),
          { name },
        );
      case 'brain-access-blocked':
        return invitationHoldUpMessage('brain-access-blocked', name);
      case 'brain-setting-up':
        return invitationHoldUpMessage('brain-setting-up', name);
      case 'seat-payment-failed':
        return namedMessage(
          msg({
            message:
              "The payment for your seat in {name} didn't go through. We've let the owners know. Try again later.",
          }),
          { name },
        );
      case 'seat-billing-blocked':
        return namedMessage(
          msg({
            message:
              "Billing for {name} needs attention, so you can't join yet. Ask a workspace owner to contact support at support@openknowledge.com; trying again won't help.",
          }),
          { name },
        );
      case 'seat-billing-unavailable':
        return namedMessage(
          msg({ message: 'We could not add you to {name} right now. Try again in a moment.' }),
          { name },
        );
      case 'offline':
        return t`You appear to be offline. Check your connection and try again.`;
      case 'unavailable':
        return t`OpenKnowledge is temporarily unavailable. Try again in a few minutes.`;
      case 'unconfirmed':
        return namedMessage(
          msg({
            message:
              'OpenKnowledge did not confirm whether you joined {name}. Joining again is safe.',
          }),
          { name },
        );
      case 'failed':
        return namedMessage(msg({ message: "Couldn't join {name}. Try again." }), { name });
      case 'signed-out':
        return null;
    }
  };

  if (failure === null) return null;
  return failure.kind === 'company'
    ? companyFailureMessage(failure.name, failure.cause)
    : invitationAnswerMessage(failure.action, failure.invitation, failure.cause);
}
