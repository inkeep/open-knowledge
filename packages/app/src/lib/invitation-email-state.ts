import type { PublicApiOutputs } from '@inkeep/openknowledge-core/public-api';
import { INVITATION_EMAIL_DELIVERIES } from '@inkeep/openknowledge-core/public-api-values';

export type InvitationEmailAnswer = Pick<
  PublicApiOutputs['workspaces']['invitations']['create'],
  'emailDelivery' | 'invitationUrl'
>;

export type InvitationEmail =
  | { readonly kind: 'sent' }
  | { readonly kind: 'not-sent'; readonly invitationUrl: string }
  | { readonly kind: 'unconfirmed'; readonly invitationUrl: string };

export type InvitationLinkNeeded = Extract<InvitationEmail, { readonly invitationUrl: string }>;

export function classifyInvitationEmail(answer: InvitationEmailAnswer): InvitationEmail {
  switch (INVITATION_EMAIL_DELIVERIES.find((known) => known === answer.emailDelivery)) {
    case 'sent':
      return { kind: 'sent' };
    case 'failed':
    case 'off':
      return { kind: 'not-sent', invitationUrl: answer.invitationUrl };
    case undefined:
      return { kind: 'unconfirmed', invitationUrl: answer.invitationUrl };
  }
}
