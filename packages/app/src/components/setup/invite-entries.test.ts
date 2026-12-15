import { describe, expect, test } from 'vitest';
import { checkInviteEntry } from './invite-entries';

describe('invite entries', () => {
  test('an entry is one address to invite, or the reason it cannot be invited', () => {
    expect(checkInviteEntry(' Ana@Acme.com ', 'me@acme.com')).toEqual({
      email: 'ana@acme.com',
      problem: null,
    });
    expect(checkInviteEntry('not-an-email', 'me@acme.com')).toEqual({
      email: null,
      problem: 'invalid',
    });
    expect(checkInviteEntry('Me@Acme.com', 'me@acme.com')).toEqual({
      email: null,
      problem: 'own-email',
    });
  });

  test('an entry holding two addresses is invalid rather than sent as two', () => {
    expect(checkInviteEntry('ana@acme.com,bo@acme.com', 'me@acme.com')).toEqual({
      email: null,
      problem: 'invalid',
    });
  });
});
