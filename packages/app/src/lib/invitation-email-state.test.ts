import { describe, expect, it } from 'vitest';
import { classifyInvitationEmail } from './invitation-email-state';

const invitationUrl = 'https://cloud.test/invitations/inv_1';

describe('classifyInvitationEmail', () => {
  it.each([
    ['sent', { kind: 'sent' }],
    ['failed', { kind: 'not-sent', invitationUrl }],
    ['queued', { kind: 'unconfirmed', invitationUrl }],
  ] as const)('reads %s on an unfamiliar invitation kind', (emailDelivery, expected) => {
    expect(
      classifyInvitationEmail({
        kind: 'unknown',
        raw: { kind: 'group', emailDelivery, invitationUrl },
      }),
    ).toEqual(expected);
  });

  it.each([
    [
      'a workspace email the provider accepted',
      { invitationUrl, emailDelivery: 'sent' },
      { kind: 'sent' },
    ],
    [
      'a workspace email the provider refused or never answered',
      { invitationUrl, emailDelivery: 'failed' },
      { kind: 'not-sent', invitationUrl },
    ],
    [
      'a deployment that sends no invitation emails',
      { invitationUrl, emailDelivery: 'off' },
      { kind: 'not-sent', invitationUrl },
    ],
    [
      'a file invitation with an unrecognized delivery status',
      { invitationUrl, emailDelivery: 'deferred' },
      { kind: 'unconfirmed', invitationUrl },
    ],
    [
      'a delivery value this client does not know',
      { invitationUrl, emailDelivery: 'queued' },
      { kind: 'unconfirmed', invitationUrl },
    ],
    [
      'a file invitation email that went',
      { invitationUrl, emailDelivery: 'sent' },
      { kind: 'sent' },
    ],
    [
      'a file invitation email that did not go',
      { invitationUrl, emailDelivery: 'failed' },
      { kind: 'not-sent', invitationUrl },
    ],
  ] as const)('reads %s', (_case, answer, expected) => {
    expect(classifyInvitationEmail(answer)).toEqual(expected);
  });
});
