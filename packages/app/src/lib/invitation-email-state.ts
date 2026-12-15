import { INVITATION_EMAIL_DELIVERIES } from '@inkeep/openknowledge-core/public-api-values';

export interface InvitationEmailAnswer {
  readonly invitationUrl: string;
  readonly emailSent?: boolean;
  readonly emailDelivery?: string;
}

export type InvitationEmail =
  | { readonly kind: 'sent' }
  | { readonly kind: 'not-sent'; readonly invitationUrl: string }
  | { readonly kind: 'unconfirmed'; readonly invitationUrl: string }
  | { readonly kind: 'unknown' };

export type InvitationLinkNeeded = Extract<InvitationEmail, { readonly invitationUrl: string }>;

export function classifyInvitationEmail(answer: InvitationEmailAnswer): InvitationEmail {
  const notSent = { kind: 'not-sent', invitationUrl: answer.invitationUrl } as const;
  if (answer.emailSent !== undefined) return answer.emailSent ? { kind: 'sent' } : notSent;
  if (answer.emailDelivery == null) return { kind: 'unknown' };
  switch (INVITATION_EMAIL_DELIVERIES.find((known) => known === answer.emailDelivery)) {
    case 'sent':
      return { kind: 'sent' };
    case 'failed':
    case 'off':
      return notSent;
    case undefined:
      return { kind: 'unconfirmed', invitationUrl: answer.invitationUrl };
  }
}
