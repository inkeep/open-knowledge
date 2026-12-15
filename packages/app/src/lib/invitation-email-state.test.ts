import { describe, expect, it } from 'vitest';
import { classifyInvitationEmail } from './invitation-email-state';

const invitationUrl = 'https://cloud.test/invitations/inv_1';

describe('classifyInvitationEmail', () => {
  it.each([
    ['a workspace email the provider accepted', { emailDelivery: 'sent' }, { kind: 'sent' }],
    [
      'a workspace email the provider refused or never answered',
      { emailDelivery: 'failed' },
      { kind: 'not-sent', invitationUrl },
    ],
    [
      'a deployment that sends no invitation emails',
      { emailDelivery: 'off' },
      { kind: 'not-sent', invitationUrl },
    ],
    ['an answer from a server that does not report the email', {}, { kind: 'unknown' }],
    [
      'a delivery value this client does not know',
      { emailDelivery: 'queued' },
      { kind: 'unconfirmed', invitationUrl },
    ],
    ['a file invitation email that went', { emailSent: true }, { kind: 'sent' }],
    [
      'a file invitation email that did not go',
      { emailSent: false },
      { kind: 'not-sent', invitationUrl },
    ],
  ])('reads %s', (_case, answer, expected) => {
    expect(classifyInvitationEmail({ invitationUrl, ...answer })).toEqual(expected);
  });
});
