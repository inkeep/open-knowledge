import { describe, expect, test } from 'vitest';
import {
  EMPTY_DIGITS,
  type EmailCodeEvent,
  type EmailCodeState,
  emailCodeProblem,
  emailCodeSubmission,
  initialEmailCodeState,
  parseEmailAddress,
  resumedEmailCodeState,
  transitionEmailCode,
  verifyEndsCode,
} from './email-code-state';
import type { EmailCodeVerifyResult } from './welcome';

const ADA = 'ada@example.test';

const FIRST_BOX = { target: 'digit', position: 0 } as const;

const RETRY_AT = Date.UTC(2026, 10, 11, 23, 40);

function run(state: EmailCodeState, ...events: readonly EmailCodeEvent[]): EmailCodeState {
  return events.reduce(transitionEmailCode, state);
}

function digits(code: string): readonly string[] {
  return code
    .padEnd(6, ' ')
    .split('')
    .map((digit) => digit.trim());
}

const enteringEmail = initialEmailCodeState(ADA);
const sending = run(enteringEmail, { kind: 'code-requested', address: ADA });
const enteringCode = run(sending, { kind: 'code-sent', result: { status: 'sent' } });
const complete = run(enteringCode, { kind: 'digits-pasted', value: '123456' });
const verifying = run(complete, { kind: 'verify-requested' });

function answered(result: EmailCodeVerifyResult): EmailCodeState {
  return run(verifying, { kind: 'verify-answered', result });
}

const expired = answered({ status: 'expired' });
const locked = answered({ status: 'address-locked' });
const signedIn = answered({ status: 'signed-in', href: 'https://cloud.example.test/' });

describe('reading an email address', () => {
  test.each([
    [ADA, ADA],
    ['not an address', null],
    ['', null],
    [undefined, null],
    [`${'a'.repeat(250)}@b.co`, null],
  ])('reads %j as %j', (value, address) => {
    expect(parseEmailAddress(value)).toBe(address);
  });
});

describe('the email step', () => {
  test('starts on the address the link named, with focus on it', () => {
    expect(enteringEmail).toEqual({
      kind: 'entering-email',
      email: ADA,
      problem: null,
      focus: { target: 'email-address' },
    });
    expect(initialEmailCodeState(null)).toMatchObject({ email: '' });
  });

  test('sends a code only to a valid, trimmed address', () => {
    expect(emailCodeSubmission(initialEmailCodeState(null))).toEqual({ kind: 'invalid-email' });
    expect(
      emailCodeSubmission(run(enteringEmail, { kind: 'email-edited', email: `  ${ADA} ` })),
    ).toEqual({ kind: 'send', address: ADA });
  });

  test('explains an invalid address until it is edited', () => {
    const invalid = run(initialEmailCodeState(null), { kind: 'invalid-email-submitted' });
    expect(invalid).toEqual({
      kind: 'entering-email',
      email: '',
      problem: { kind: 'invalid-email' },
      focus: { target: 'email-address' },
    });
    expect(emailCodeProblem(invalid)).toEqual({ kind: 'invalid-email' });
    expect(run(invalid, { kind: 'email-edited', email: 'a' })).toEqual({
      kind: 'entering-email',
      email: 'a',
      problem: null,
      focus: null,
    });
  });

  test('moves to the code step for the address that was sent, with focus on the first box', () => {
    expect(sending).toEqual({ kind: 'sending-code', email: ADA, address: ADA, focus: null });
    expect(emailCodeSubmission(sending)).toEqual({ kind: 'none' });
    expect(
      run(
        sending,
        { kind: 'email-edited', email: 'bea@example.test' },
        { kind: 'code-sent', result: { status: 'sent' } },
      ),
    ).toEqual(enteringCode);
    expect(enteringCode).toEqual({
      kind: 'entering-code',
      email: ADA,
      digits: EMPTY_DIGITS,
      code: 'live',
      notice: { kind: 'none' },
      focus: { target: 'digit', position: 0 },
    });
  });

  test.each([
    ['invalid-email', { status: 'invalid-email' }, { kind: 'invalid-email' }],
    [
      'too-many-codes',
      { status: 'too-many-codes', retryAt: RETRY_AT },
      { kind: 'too-many-codes', retryAt: RETRY_AT },
    ],
    ['rate-limited', { status: 'rate-limited' }, { kind: 'send-rate-limited' }],
    ['not-sent', { status: 'not-sent' }, { kind: 'code-not-sent' }],
    ['challenge-reload', { status: 'challenge-reload' }, { kind: 'challenge-reload' }],
    ['failed', { status: 'failed' }, { kind: 'send-failed' }],
  ] as const)('stays on the email step when the send answers %s', (_name, result, problem) => {
    const refused = run(sending, { kind: 'code-sent', result });
    expect(refused).toEqual({ ...enteringEmail, problem });
    expect(emailCodeProblem(refused)).toEqual(problem);
    expect(run(refused, { kind: 'email-edited', email: ADA })).toEqual({
      ...enteringEmail,
      problem: problem.kind === 'invalid-email' ? null : problem,
      focus: null,
    });
  });
});

describe('coming back to the page in the same tab', () => {
  const SENT_AT = Date.UTC(2026, 10, 12, 9, 0);
  const MINUTE = 60_000;
  const pending = { address: 'bea@example.test', sentAt: SENT_AT };

  test('starts on the email step when no code is waiting', () => {
    expect(resumedEmailCodeState(ADA, null, SENT_AT)).toEqual(enteringEmail);
    expect(resumedEmailCodeState(null, null, SENT_AT)).toEqual(initialEmailCodeState(null));
  });

  test.each([
    ['just after the send', 0],
    ['a minute before the code expires', 9],
  ])('returns to the code step for the address the code went to %s', (_when, minutes) => {
    expect(resumedEmailCodeState(null, pending, SENT_AT + minutes * MINUTE)).toEqual({
      ...enteringCode,
      email: 'bea@example.test',
    });
  });

  test('returns to the code step when the link names the address the code went to', () => {
    expect(resumedEmailCodeState('bea@example.test', pending, SENT_AT)).toEqual({
      ...enteringCode,
      email: 'bea@example.test',
    });
  });

  test('starts on the email step for the address a link names when the code went to another', () => {
    expect(resumedEmailCodeState(ADA, pending, SENT_AT)).toEqual(enteringEmail);
  });

  test.each([
    ['once the code has expired', 10],
    ['long after', 60],
  ])('starts on the email step %s', (_when, minutes) => {
    expect(resumedEmailCodeState(ADA, pending, SENT_AT + minutes * MINUTE)).toEqual(enteringEmail);
  });
});

describe('six-box code entry', () => {
  test('moves to the next box after a digit, and stays on the last', () => {
    const first = run(enteringCode, { kind: 'digits-typed', position: 0, value: '7' });
    expect(first).toMatchObject({ digits: digits('7'), focus: { target: 'digit', position: 1 } });
    expect(run(enteringCode, { kind: 'digits-typed', position: 5, value: '9' })).toMatchObject({
      digits: digits('     9'),
      focus: null,
    });
  });

  test('keeps the last digit typed into a box and drops anything else', () => {
    expect(run(enteringCode, { kind: 'digits-typed', position: 2, value: '4a8' })).toMatchObject({
      digits: digits('  8'),
      focus: { target: 'digit', position: 3 },
    });
    expect(run(complete, { kind: 'digits-typed', position: 2, value: 'x' })).toMatchObject({
      digits: digits('12 456'),
      focus: null,
    });
  });

  test('fills every box from a whole code typed or pasted into any box', () => {
    expect(run(enteringCode, { kind: 'digits-typed', position: 3, value: '654321' })).toMatchObject(
      { digits: digits('654321'), focus: { target: 'digit', position: 5 } },
    );
    expect(run(enteringCode, { kind: 'digits-pasted', value: ' 12-3 ' })).toMatchObject({
      digits: digits('123'),
      focus: { target: 'digit', position: 3 },
    });
    expect(transitionEmailCode(enteringCode, { kind: 'digits-pasted', value: 'code' })).toBe(
      enteringCode,
    );
  });

  test('erases back into the previous box from an empty one', () => {
    const partial = run(enteringCode, { kind: 'digits-pasted', value: '12' });
    expect(run(partial, { kind: 'digit-erased', position: 2 })).toMatchObject({
      digits: digits('1'),
      focus: { target: 'digit', position: 1 },
    });
    expect(transitionEmailCode(partial, { kind: 'digit-erased', position: 1 })).toBe(partial);
    expect(transitionEmailCode(partial, { kind: 'digit-erased', position: 0 })).toBe(partial);
  });

  test('moves between the boxes without leaving them', () => {
    expect(run(complete, { kind: 'caret-moved', position: 4 })).toEqual({
      ...complete,
      focus: { target: 'digit', position: 4 },
    });
    expect(transitionEmailCode(complete, { kind: 'caret-moved', position: -1 })).toBe(complete);
    expect(transitionEmailCode(complete, { kind: 'caret-moved', position: 6 })).toBe(complete);
  });
});

describe('verifying a code', () => {
  test('verifies only a whole code', () => {
    const partial = run(enteringCode, { kind: 'digits-pasted', value: '12345' });
    expect(emailCodeSubmission(partial)).toEqual({ kind: 'none' });
    expect(transitionEmailCode(partial, { kind: 'verify-requested' })).toBe(partial);
    expect(emailCodeSubmission(complete)).toEqual({ kind: 'verify', email: ADA, otp: '123456' });
    expect(verifying).toEqual({
      kind: 'verifying',
      email: ADA,
      digits: digits('123456'),
      focus: null,
    });
    expect(emailCodeSubmission(verifying)).toEqual({ kind: 'none' });
  });

  test('clears a wrong code and keeps it usable', () => {
    const wrong = answered({ status: 'wrong-code' });
    expect(wrong).toEqual({
      ...enteringCode,
      notice: { kind: 'problem', problem: { kind: 'wrong-code' } },
    });
    expect(emailCodeProblem(wrong)).toEqual({ kind: 'wrong-code' });
  });

  test.each([
    'sign-up-closed',
    'rate-limited',
    'challenge-rejected',
    'challenge-unavailable',
    'challenge-reload',
    'failed',
  ] as const)(
    'keeps a code the server answered %s with, and clears the message on an edit',
    (status) => {
      const refused = answered({ status });
      expect(refused).toEqual({
        ...complete,
        notice: { kind: 'problem', problem: { kind: status } },
        focus: FIRST_BOX,
      });
      expect(emailCodeSubmission(refused)).toEqual({ kind: 'verify', email: ADA, otp: '123456' });
      expect(run(refused, { kind: 'digits-typed', position: 5, value: '7' })).toEqual({
        ...complete,
        digits: digits('123457'),
        focus: null,
      });
    },
  );

  test.each(['expired', 'too-many-attempts'] as const)(
    'does not verify a code the server answered %s with again until a new one is sent',
    (status) => {
      const dead = answered({ status });
      expect(dead).toEqual({
        ...complete,
        code: 'dead',
        notice: { kind: 'problem', problem: { kind: status } },
        focus: FIRST_BOX,
      });
      const edited = run(dead, { kind: 'digits-typed', position: 5, value: '7' });
      expect(edited).toMatchObject({
        code: 'dead',
        notice: { kind: 'problem', problem: { kind: status } },
      });
      expect(emailCodeSubmission(edited)).toEqual({ kind: 'none' });
      expect(transitionEmailCode(edited, { kind: 'verify-requested' })).toBe(edited);
    },
  );

  test('locks the code step, with focus on the explanation, when the address is locked', () => {
    expect(locked).toEqual({
      kind: 'locked',
      email: ADA,
      digits: digits('123456'),
      focus: { target: 'problem' },
    });
    expect(emailCodeProblem(locked)).toEqual({ kind: 'address-locked' });
    expect(emailCodeSubmission(locked)).toEqual({ kind: 'none' });
    expect(run(locked, { kind: 'digits-typed', position: 0, value: '9' })).toMatchObject({
      kind: 'locked',
      digits: digits('923456'),
    });
  });

  test('keeps the signed-in code until the page comes back from the back-forward cache', () => {
    expect(signedIn).toEqual({
      kind: 'signed-in',
      email: ADA,
      digits: digits('123456'),
      focus: null,
    });
    expect(emailCodeSubmission(signedIn)).toEqual({ kind: 'none' });
    expect(run(signedIn, { kind: 'page-restored' })).toEqual(enteringCode);
  });
});

describe('which answers end the code that was sent', () => {
  const answers: {
    readonly [S in EmailCodeVerifyResult['status']]: {
      readonly result: EmailCodeVerifyResult & { readonly status: S };
      readonly ends: boolean;
    };
  } = {
    'signed-in': {
      result: { status: 'signed-in', href: 'https://cloud.example.test/' },
      ends: true,
    },
    'address-locked': { result: { status: 'address-locked' }, ends: true },
    expired: { result: { status: 'expired' }, ends: true },
    'too-many-attempts': { result: { status: 'too-many-attempts' }, ends: true },
    'wrong-code': { result: { status: 'wrong-code' }, ends: false },
    'sign-up-closed': { result: { status: 'sign-up-closed' }, ends: false },
    'rate-limited': { result: { status: 'rate-limited' }, ends: false },
    'challenge-rejected': { result: { status: 'challenge-rejected' }, ends: false },
    'challenge-unavailable': { result: { status: 'challenge-unavailable' }, ends: false },
    'challenge-reload': { result: { status: 'challenge-reload' }, ends: false },
    failed: { result: { status: 'failed' }, ends: false },
  };

  test.each(Object.values(answers))(
    '$result.status ends it: $ends, as the code step agrees',
    ({ result, ends }) => {
      expect(verifyEndsCode(result)).toBe(ends);
      const after = answered(result);
      expect(after.kind === 'entering-code' && after.code === 'live').toBe(!ends);
    },
  );
});

describe('sending a new code', () => {
  test('clears the boxes and says a new code was sent, keeping that through an edit', () => {
    const resending = run(expired, { kind: 'code-requested', address: ADA });
    expect(resending).toEqual({
      kind: 'resending-code',
      email: ADA,
      digits: digits('123456'),
      code: 'dead',
      focus: null,
    });
    expect(emailCodeProblem(resending)).toBeNull();
    expect(emailCodeSubmission(resending)).toEqual({ kind: 'none' });
    const resent = run(resending, { kind: 'code-sent', result: { status: 'sent' } });
    expect(resent).toEqual({ ...enteringCode, notice: { kind: 'resent' } });
    expect(run(resent, { kind: 'digits-typed', position: 0, value: '1' })).toMatchObject({
      notice: { kind: 'resent' },
    });
  });

  test.each([
    [
      'too-many-codes',
      { status: 'too-many-codes', retryAt: RETRY_AT },
      { kind: 'too-many-codes', retryAt: RETRY_AT },
    ],
    ['rate-limited', { status: 'rate-limited' }, { kind: 'send-rate-limited' }],
    ['not-sent', { status: 'not-sent' }, { kind: 'code-not-sent' }],
    ['failed', { status: 'failed' }, { kind: 'send-failed' }],
  ] as const)('keeps the code as it was when a resend answers %s', (_name, result, problem) => {
    expect(
      run(expired, { kind: 'code-requested', address: ADA }, { kind: 'code-sent', result }),
    ).toEqual({
      ...expired,
      notice: { kind: 'problem', problem },
    });
    expect(
      run(complete, { kind: 'code-requested', address: ADA }, { kind: 'code-sent', result }),
    ).toEqual({ ...complete, notice: { kind: 'problem', problem }, focus: FIRST_BOX });
  });

  test.each([
    ['the code step', complete],
    ['a lockout', locked],
  ])('goes back to the email step from %s', (_case, state) => {
    expect(run(state, { kind: 'different-email-chosen' })).toEqual(enteringEmail);
  });
});

describe('events that do not apply', () => {
  const resending = run(complete, { kind: 'code-requested', address: ADA });
  test.each<[string, EmailCodeState, EmailCodeEvent]>([
    ['an address edit on the code step', complete, { kind: 'email-edited', email: 'b' }],
    ['an invalid address on the code step', complete, { kind: 'invalid-email-submitted' }],
    ['a second send', sending, { kind: 'code-requested', address: ADA }],
    ['a second resend', resending, { kind: 'code-requested', address: ADA }],
    ['a resend while locked', locked, { kind: 'code-requested', address: ADA }],
    ['a resend while verifying', verifying, { kind: 'code-requested', address: ADA }],
    [
      'a send answer with nothing sent',
      complete,
      { kind: 'code-sent', result: { status: 'sent' } },
    ],
    ['a send answer while verifying', verifying, { kind: 'code-sent', result: { status: 'sent' } }],
    ['a digit on the email step', enteringEmail, { kind: 'digits-typed', position: 0, value: '1' }],
    ['a digit while sending', sending, { kind: 'digits-typed', position: 0, value: '1' }],
    ['a digit while verifying', verifying, { kind: 'digits-typed', position: 0, value: '1' }],
    ['a digit once signed in', signedIn, { kind: 'digits-typed', position: 0, value: '1' }],
    ['a paste while verifying', verifying, { kind: 'digits-pasted', value: '111111' }],
    ['an erase on the email step', enteringEmail, { kind: 'digit-erased', position: 1 }],
    ['a caret move on the email step', enteringEmail, { kind: 'caret-moved', position: 1 }],
    ['a caret move once signed in', signedIn, { kind: 'caret-moved', position: 1 }],
    ['a verify on the email step', enteringEmail, { kind: 'verify-requested' }],
    ['a second verify', verifying, { kind: 'verify-requested' }],
    ['a verify while locked', locked, { kind: 'verify-requested' }],
    [
      'a verify answer with nothing verifying',
      complete,
      { kind: 'verify-answered', result: { status: 'failed' } },
    ],
    ['another address while sending', sending, { kind: 'different-email-chosen' }],
    ['another address while verifying', verifying, { kind: 'different-email-chosen' }],
    ['another address once signed in', signedIn, { kind: 'different-email-chosen' }],
    ['a restore on the code step', complete, { kind: 'page-restored' }],
    ['a restore on the email step', enteringEmail, { kind: 'page-restored' }],
  ])('ignores %s', (_case, state, event) => {
    expect(transitionEmailCode(state, event)).toBe(state);
  });
});
