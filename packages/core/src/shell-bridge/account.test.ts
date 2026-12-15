import { describe, expect, test } from 'vitest';
import { AccountRequestSchema, AccountResultSchema } from './account.ts';

describe('signing in and out from a window', () => {
  test.each([
    { kind: 'sign-in', signInId: 's1' },
    { kind: 'stop-waiting-for-sign-in', signInId: 's1' },
    { kind: 'sign-out' },
    { kind: 'sign-out', pending: 'keep' },
    { kind: 'sign-out', pending: 'discard' },
    { kind: 'sign-out-pending' },
  ])('a page may ask to $kind', (request) => {
    expect(AccountRequestSchema.safeParse(request).success).toBe(true);
  });

  test.each([
    ['a sign-in with no id for its wait', { kind: 'sign-in' }],
    [
      'a sign-in that names the Cloud to sign in to',
      { kind: 'sign-in', signInId: 's1', origin: 'https://evil.example' },
    ],
    [
      'a sign-in that names where to come back to',
      { kind: 'sign-in', signInId: 's1', returnTo: '/x' },
    ],
    ['a sign-out that names an account', { kind: 'sign-out', accountId: 'usr_1' }],
    [
      'a sign-out with a choice for pending files other than keep or discard',
      { kind: 'sign-out', pending: 'wait' },
    ],
    [
      'a count of pending files that names a Cloud',
      { kind: 'sign-out-pending', origin: 'https://evil.example' },
    ],
  ])('refuses %s', (_case, request) => {
    expect(AccountRequestSchema.safeParse(request).success).toBe(false);
  });

  test.each([
    { kind: 'signed-in', replacedOtherTerminalAccount: false },
    { kind: 'signed-in', replacedOtherTerminalAccount: true },
    { kind: 'not-signed-in' },
    { kind: 'stopped-waiting' },
    { kind: 'refused', refusal: 'account-deactivated' },
    { kind: 'background-process-needs-you' },
  ])('a sign-in answers $kind', (result) => {
    expect(AccountResultSchema.safeParse({ kind: 'sign-in', result }).success).toBe(true);
  });

  test.each([
    { kind: 'signed-out', serverConfirmed: true, uploadsKept: false },
    { kind: 'signed-out', serverConfirmed: false, uploadsKept: true },
    { kind: 'background-process-needs-you', uploadsKept: true },
  ])(
    'a sign-out answers $kind, saying whether files the person chose to discard were kept',
    (result) => {
      expect(AccountResultSchema.safeParse({ kind: 'sign-out', result }).success).toBe(true);
    },
  );

  test.each([
    { kind: 'signed-out', serverConfirmed: true },
    { kind: 'background-process-needs-you' },
  ])('a sign-out answer that does not say whether files were kept is refused ($kind)', (result) => {
    expect(AccountResultSchema.safeParse({ kind: 'sign-out', result }).success).toBe(false);
  });

  test('the count of pending files answers how many are pending and uploading, and whether the Cloud can be reached', () => {
    const result = { pending: 2, uploading: 1, online: true };
    expect(AccountResultSchema.safeParse({ kind: 'sign-out-pending', result }).success).toBe(true);
  });
});
