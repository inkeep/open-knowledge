import { msg, t } from '@lingui/core/macro';
import { invitationHoldUpMessage } from '@/lib/invitation-hold-up';
import type { FileInvitationForYou, InvitationForYou } from '@/lib/invitations-for-you';
import type { InvitationAnswerFailure } from '@/lib/invitations-for-you-actions';
import { namedMessage, type ProseMessage } from '@/lib/named-message';

export function invitationAnswerMessage(
  action: 'join' | 'decline',
  invitation: InvitationForYou,
  cause: InvitationAnswerFailure,
): ProseMessage | null {
  const name = invitation.workspaceName;
  const inviter = invitation.invitedBy.name;
  switch (cause) {
    case 'unusable':
      return action === 'join'
        ? namedMessage(
            msg({
              message:
                'This invitation to {name} can no longer be used. Ask {inviter} to send you a new one.',
            }),
            { name, inviter },
          )
        : null;
    case 'membership-limit':
      return action === 'join'
        ? t`You've reached the workspace membership limit.`
        : namedMessage(msg({ message: "Couldn't decline the invitation to {name}. Try again." }), {
            name,
          });
    case 'offline':
      return t`You appear to be offline. Check your connection and try again.`;
    case 'unavailable':
      return t`OpenKnowledge is temporarily unavailable. Try again in a few minutes.`;
    case 'unconfirmed':
      return action === 'join'
        ? namedMessage(
            msg({
              message:
                'OpenKnowledge did not confirm whether you joined {name}. Joining again is safe.',
            }),
            { name },
          )
        : namedMessage(msg({ message: "Couldn't decline the invitation to {name}. Try again." }), {
            name,
          });
    case 'failed':
      return action === 'join'
        ? namedMessage(msg({ message: "Couldn't join {name}. Try again." }), { name })
        : namedMessage(msg({ message: "Couldn't decline the invitation to {name}. Try again." }), {
            name,
          });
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
    case 'busy':
    case 'administrator-required':
    case 'workspace-read-only':
    case 'brain-access-blocked':
    case 'brain-setting-up':
      return action === 'join'
        ? invitationHoldUpMessage(cause, name)
        : namedMessage(msg({ message: "Couldn't decline the invitation to {name}. Try again." }), {
            name,
          });
    case 'signed-out':
      return null;
  }
}

export function fileInvitationOpenMessage(
  invitation: FileInvitationForYou,
  cause: Exclude<InvitationAnswerFailure, 'signed-out'>,
): ProseMessage;
export function fileInvitationOpenMessage(
  invitation: FileInvitationForYou,
  cause: InvitationAnswerFailure,
): ProseMessage | null;
export function fileInvitationOpenMessage(
  invitation: FileInvitationForYou,
  cause: InvitationAnswerFailure,
): ProseMessage | null {
  const file = invitation.documentTitle;
  const inviter = invitation.invitedBy.name;
  switch (cause) {
    case 'signed-out':
      return null;
    case 'unusable':
      return namedMessage(
        msg({
          message:
            'This invitation to {file} can no longer be used. Ask {inviter} to share it again.',
        }),
        { file, inviter },
      );
    case 'offline':
      return t`You appear to be offline. Check your connection and try again.`;
    case 'unavailable':
      return t`OpenKnowledge is temporarily unavailable. Try again in a few minutes.`;
    case 'unconfirmed':
    case 'failed':
    case 'membership-limit':
    case 'seat-payment-failed':
    case 'seat-billing-blocked':
    case 'seat-billing-unavailable':
    case 'busy':
    case 'administrator-required':
    case 'workspace-read-only':
    case 'brain-access-blocked':
    case 'brain-setting-up':
      return namedMessage(msg({ message: "Couldn't open {file}. Try again." }), { file });
  }
}
