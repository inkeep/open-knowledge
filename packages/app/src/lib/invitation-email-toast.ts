import type { MessageDescriptor } from '@lingui/core';
import { msg, plural, t } from '@lingui/core/macro';
import { renderEntityName } from '@/components/entity-name';
import { copyLinkWithToast } from '@/lib/copy-text-with-toast';
import type { InvitationEmail, InvitationLinkNeeded } from '@/lib/invitation-email-state';
import { renderLocalizedMessage } from '@/lib/render-localized-message';
import { toast } from '@/lib/toast';

export type InvitationChange = 'created' | 'renewed';

function notEmailedMessage(change: InvitationChange): MessageDescriptor {
  switch (change) {
    case 'created':
      return msg`Invitation created, but the email didn't send. Copy the link to share it.`;
    case 'renewed':
      return msg`Invitation renewed, but the email didn't send. Copy the link to share it.`;
  }
}

function unconfirmedEmailMessage(change: InvitationChange): MessageDescriptor {
  switch (change) {
    case 'created':
      return msg`Invitation created, but OpenKnowledge couldn't confirm the email sent. Copy the link to share it.`;
    case 'renewed':
      return msg`Invitation renewed, but OpenKnowledge couldn't confirm the email sent. Copy the link to share it.`;
  }
}

export function invitationLinkMessage(
  change: InvitationChange,
  delivery: InvitationLinkNeeded,
): MessageDescriptor {
  if (delivery.invitationUrl === null)
    return delivery.kind === 'not-sent'
      ? msg`Invitation created, but the email didn't send.`
      : msg`Invitation created, but OpenKnowledge couldn't confirm the email sent.`;
  return delivery.kind === 'not-sent' ? notEmailedMessage(change) : unconfirmedEmailMessage(change);
}

function showInvitationLinkToast(
  change: InvitationChange,
  email: string,
  delivery: InvitationLinkNeeded,
): void {
  const { invitationUrl } = delivery;
  toast.show({
    title: t(invitationLinkMessage(change, delivery)),
    tone: 'warning',
    description: renderEntityName(email),
    lifetime: { kind: 'until-closed' },
    actions:
      invitationUrl === null
        ? undefined
        : {
            main: {
              kind: 'act',
              label: t`Copy link`,
              onSelect: () => copyLinkWithToast(invitationUrl),
            },
          },
  });
}

export function announceInvitationEmail(
  change: InvitationChange,
  email: string,
  delivery: InvitationEmail,
): void {
  if (delivery.kind === 'not-sent' || delivery.kind === 'unconfirmed') {
    showInvitationLinkToast(change, email, delivery);
    return;
  }
  const invited = email;
  toast.show({
    title:
      change === 'created'
        ? renderLocalizedMessage(msg({ message: 'Invite sent to {invited}' }), {
            invited: renderEntityName(invited),
          })
        : renderLocalizedMessage(msg({ message: 'Invite resent to {email}' }), {
            email: renderEntityName(email),
          }),
    tone: 'success',
  });
}

export interface DeliveredInvitation {
  readonly email: string;
  readonly delivery: InvitationEmail;
}

export function announceInvitationsSent(delivered: readonly DeliveredInvitation[]): void {
  const [only] = delivered;
  if (delivered.length === 1 && only !== undefined) {
    announceInvitationEmail('created', only.email, only.delivery);
    return;
  }
  const emailed: DeliveredInvitation[] = [];
  for (const entry of delivered) {
    const { delivery } = entry;
    if (delivery.kind === 'not-sent' || delivery.kind === 'unconfirmed')
      showInvitationLinkToast('created', entry.email, delivery);
    else emailed.push(entry);
  }
  if (emailed.length > 0)
    toast.show({
      title: t`${plural(emailed.length, { one: 'Invite sent to # person', other: 'Invites sent to # people' })}`,
      tone: 'success',
    });
}
