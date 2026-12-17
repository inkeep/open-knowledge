import type { PublicApiOutputs, UnknownVariant } from '@inkeep/openknowledge-core/public-api';
import { INVITATION_EMAIL_DELIVERIES } from '@inkeep/openknowledge-core/public-api-values';

export type InvitationEmailAnswer = Pick<
  Exclude<PublicApiOutputs['workspaces']['invitations']['create'], { kind: 'unknown' }>,
  'emailDelivery' | 'invitationUrl'
>;

export type InvitationEmail =
  | { readonly kind: 'sent' }
  | { readonly kind: 'not-sent'; readonly invitationUrl: string | null }
  | { readonly kind: 'unconfirmed'; readonly invitationUrl: string | null };

export type InvitationLinkNeeded = Exclude<InvitationEmail, { kind: 'sent' }>;

export function classifyInvitationEmail(
  answer: InvitationEmailAnswer | UnknownVariant,
): InvitationEmail {
  const { invitationUrl, emailDelivery } = 'raw' in answer ? answer.raw : answer;
  const protocol = typeof invitationUrl === 'string' ? URL.parse(invitationUrl)?.protocol : null;
  const link =
    typeof invitationUrl === 'string' && (protocol === 'https:' || protocol === 'http:')
      ? invitationUrl
      : null;
  switch (INVITATION_EMAIL_DELIVERIES.find((known) => known === emailDelivery)) {
    case 'sent':
      return { kind: 'sent' };
    case 'failed':
    case 'off':
      return { kind: 'not-sent', invitationUrl: link };
    case undefined:
      return { kind: 'unconfirmed', invitationUrl: link };
  }
}
