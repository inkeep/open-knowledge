import {
  CLOUD_EMAIL_CODE_LENGTH,
  CLOUD_EMAIL_CODE_MINUTES,
} from '@inkeep/openknowledge-core/cloud-constants';
import { z } from 'zod';
import type { EmailCodeSendResult, EmailCodeVerifyResult } from './welcome';

type EmailProblem =
  | { readonly kind: 'invalid-email' }
  | { readonly kind: 'too-many-codes'; readonly retryAt: number }
  | { readonly kind: 'send-rate-limited' }
  | { readonly kind: 'code-not-sent' }
  | { readonly kind: 'challenge-rejected' }
  | { readonly kind: 'challenge-unavailable' }
  | { readonly kind: 'challenge-reload' }
  | { readonly kind: 'send-failed' };

type VerifyRefusal = Exclude<EmailCodeVerifyResult['status'], 'signed-in'>;

type CodeProblem = EmailProblem | { readonly kind: Exclude<VerifyRefusal, 'address-locked'> };

export type EmailCodeProblem = CodeProblem | { readonly kind: 'address-locked' };

type CodeDigits = readonly string[];

type CodeNotice =
  | { readonly kind: 'none' }
  | { readonly kind: 'resent' }
  | { readonly kind: 'problem'; readonly problem: CodeProblem };

type EmailCodeFocus =
  | { readonly target: 'email-address' }
  | { readonly target: 'digit'; readonly position: number }
  | { readonly target: 'problem' };

export type EmailCodeState = { readonly focus: EmailCodeFocus | null } & (
  | {
      readonly kind: 'entering-email';
      readonly email: string;
      readonly problem: EmailProblem | null;
    }
  | { readonly kind: 'sending-code'; readonly email: string; readonly address: string }
  | {
      readonly kind: 'entering-code';
      readonly email: string;
      readonly digits: CodeDigits;
      readonly code: 'live' | 'dead';
      readonly notice: CodeNotice;
    }
  | {
      readonly kind: 'resending-code';
      readonly email: string;
      readonly digits: CodeDigits;
      readonly code: 'live' | 'dead';
    }
  | { readonly kind: 'verifying'; readonly email: string; readonly digits: CodeDigits }
  | { readonly kind: 'locked'; readonly email: string; readonly digits: CodeDigits }
  | {
      readonly kind: 'signed-in';
      readonly email: string;
      readonly digits: CodeDigits;
    }
);

export type EmailCodeEvent =
  | { readonly kind: 'email-edited'; readonly email: string }
  | { readonly kind: 'invalid-email-submitted' }
  | { readonly kind: 'code-requested'; readonly address: string }
  | { readonly kind: 'code-sent'; readonly result: EmailCodeSendResult }
  | { readonly kind: 'digits-typed'; readonly position: number; readonly value: string }
  | { readonly kind: 'digits-pasted'; readonly value: string }
  | { readonly kind: 'digit-erased'; readonly position: number }
  | { readonly kind: 'caret-moved'; readonly position: number }
  | { readonly kind: 'verify-requested' }
  | { readonly kind: 'verify-answered'; readonly result: EmailCodeVerifyResult }
  | { readonly kind: 'different-email-chosen' }
  | { readonly kind: 'page-restored' };

type EmailCodeSubmission =
  | { readonly kind: 'none' }
  | { readonly kind: 'invalid-email' }
  | { readonly kind: 'send'; readonly address: string }
  | { readonly kind: 'verify'; readonly email: string; readonly otp: string };

const EmailSchema = z.email().max(254);

export const PendingEmailCodeSchema = z.object({
  address: EmailSchema,
  sentAt: z.number().int().nonnegative(),
});

export type PendingEmailCode = z.infer<typeof PendingEmailCodeSchema>;

const CODE_LIFETIME_MS = CLOUD_EMAIL_CODE_MINUTES * 60_000;

export const CODE_POSITIONS: readonly number[] = Array.from(
  { length: CLOUD_EMAIL_CODE_LENGTH },
  (_, index) => index,
);

const LAST_POSITION = CLOUD_EMAIL_CODE_LENGTH - 1;

export const EMPTY_DIGITS: CodeDigits = CODE_POSITIONS.map(() => '');

export function parseEmailAddress(value: string | undefined): string | null {
  const parsed = EmailSchema.safeParse(value);
  return parsed.success ? parsed.data : null;
}

export function initialEmailCodeState(email: string | null): EmailCodeState {
  return {
    kind: 'entering-email',
    email: email ?? '',
    problem: null,
    focus: { target: 'email-address' },
  };
}

export function resumedEmailCodeState(
  email: string | null,
  pending: PendingEmailCode | null,
  now: number,
): EmailCodeState {
  if (
    pending === null ||
    now >= pending.sentAt + CODE_LIFETIME_MS ||
    (email !== null && email !== pending.address)
  )
    return initialEmailCodeState(email);
  return {
    kind: 'entering-code',
    email: pending.address,
    digits: EMPTY_DIGITS,
    code: 'live',
    notice: { kind: 'none' },
    focus: digitFocus(0),
  };
}

export function verifyEndsCode(result: EmailCodeVerifyResult): boolean {
  switch (result.status) {
    case 'signed-in':
    case 'address-locked':
    case 'expired':
    case 'too-many-attempts':
      return true;
    case 'wrong-code':
    case 'challenge-rejected':
    case 'challenge-unavailable':
    case 'challenge-reload':
    case 'sign-up-closed':
    case 'rate-limited':
    case 'failed':
      return false;
  }
}

function digitsOf(value: string): string[] {
  return value.replace(/\D/g, '').slice(0, CLOUD_EMAIL_CODE_LENGTH).split('');
}

function digitFocus(position: number): EmailCodeFocus {
  return { target: 'digit', position };
}

function filledFromStart(digits: readonly string[]): {
  readonly digits: CodeDigits;
  readonly focus: EmailCodeFocus;
} {
  return {
    digits: CODE_POSITIONS.map((position) => digits[position] ?? ''),
    focus: digitFocus(Math.min(digits.length, LAST_POSITION)),
  };
}

function typedDigits(
  digits: CodeDigits,
  position: number,
  value: string,
): { readonly digits: CodeDigits; readonly focus: EmailCodeFocus | null } {
  const typed = digitsOf(value);
  if (typed.length === CLOUD_EMAIL_CODE_LENGTH) return filledFromStart(typed);
  const digit = typed.at(-1) ?? '';
  return {
    digits: digits.map((current, index) => (index === position ? digit : current)),
    focus: digit !== '' && position < LAST_POSITION ? digitFocus(position + 1) : null,
  };
}

function sendProblem(result: Exclude<EmailCodeSendResult, { status: 'sent' }>): EmailProblem {
  switch (result.status) {
    case 'invalid-email':
      return { kind: 'invalid-email' };
    case 'too-many-codes':
      return { kind: 'too-many-codes', retryAt: result.retryAt };
    case 'rate-limited':
      return { kind: 'send-rate-limited' };
    case 'not-sent':
      return { kind: 'code-not-sent' };
    case 'challenge-rejected':
    case 'challenge-unavailable':
    case 'challenge-reload':
      return { kind: result.status };
    case 'failed':
      return { kind: 'send-failed' };
  }
}

function editedDigits(
  state: EmailCodeState,
  edit: { readonly digits: CodeDigits; readonly focus: EmailCodeFocus | null },
): EmailCodeState {
  switch (state.kind) {
    case 'entering-code':
      return {
        ...state,
        ...edit,
        notice:
          state.code === 'live' && state.notice.kind === 'problem'
            ? { kind: 'none' }
            : state.notice,
      };
    case 'resending-code':
    case 'locked':
      return { ...state, ...edit };
    case 'entering-email':
    case 'sending-code':
    case 'verifying':
    case 'signed-in':
      return state;
  }
}

function digitsOfState(state: EmailCodeState): CodeDigits | null {
  switch (state.kind) {
    case 'entering-code':
    case 'resending-code':
    case 'locked':
      return state.digits;
    case 'entering-email':
    case 'sending-code':
    case 'verifying':
    case 'signed-in':
      return null;
  }
}

function answeredVerify(
  state: Extract<EmailCodeState, { kind: 'verifying' }>,
  result: EmailCodeVerifyResult,
): EmailCodeState {
  const { email, digits } = state;
  switch (result.status) {
    case 'signed-in':
      return { kind: 'signed-in', email, digits, focus: null };
    case 'address-locked':
      return { kind: 'locked', email, digits, focus: { target: 'problem' } };
    case 'wrong-code':
      return {
        kind: 'entering-code',
        email,
        digits: EMPTY_DIGITS,
        code: 'live',
        notice: { kind: 'problem', problem: { kind: result.status } },
        focus: digitFocus(0),
      };
    case 'expired':
    case 'too-many-attempts':
      return {
        kind: 'entering-code',
        email,
        digits,
        code: 'dead',
        notice: { kind: 'problem', problem: { kind: result.status } },
        focus: digitFocus(0),
      };
    case 'sign-up-closed':
    case 'rate-limited':
    case 'challenge-rejected':
    case 'challenge-unavailable':
    case 'challenge-reload':
    case 'failed':
      return {
        kind: 'entering-code',
        email,
        digits,
        code: 'live',
        notice: { kind: 'problem', problem: { kind: result.status } },
        focus: digitFocus(0),
      };
  }
}

function answeredSend(state: EmailCodeState, result: EmailCodeSendResult): EmailCodeState {
  switch (state.kind) {
    case 'sending-code':
      return result.status === 'sent'
        ? {
            kind: 'entering-code',
            email: state.address,
            digits: EMPTY_DIGITS,
            code: 'live',
            notice: { kind: 'none' },
            focus: digitFocus(0),
          }
        : {
            kind: 'entering-email',
            email: state.email,
            problem: sendProblem(result),
            focus: { target: 'email-address' },
          };
    case 'resending-code':
      return result.status === 'sent'
        ? {
            kind: 'entering-code',
            email: state.email,
            digits: EMPTY_DIGITS,
            code: 'live',
            notice: { kind: 'resent' },
            focus: digitFocus(0),
          }
        : {
            kind: 'entering-code',
            email: state.email,
            digits: state.digits,
            code: state.code,
            notice: { kind: 'problem', problem: sendProblem(result) },
            focus: digitFocus(0),
          };
    case 'entering-email':
    case 'entering-code':
    case 'verifying':
    case 'locked':
    case 'signed-in':
      return state;
  }
}

export function transitionEmailCode(state: EmailCodeState, event: EmailCodeEvent): EmailCodeState {
  switch (event.kind) {
    case 'email-edited':
      if (state.kind === 'entering-email')
        return {
          ...state,
          email: event.email,
          problem: state.problem?.kind === 'invalid-email' ? null : state.problem,
          focus: null,
        };
      if (state.kind === 'sending-code') return { ...state, email: event.email, focus: null };
      return state;
    case 'invalid-email-submitted':
      if (state.kind !== 'entering-email') return state;
      return { ...state, problem: { kind: 'invalid-email' }, focus: { target: 'email-address' } };
    case 'code-requested':
      if (state.kind === 'entering-email')
        return { kind: 'sending-code', email: state.email, address: event.address, focus: null };
      if (state.kind === 'entering-code')
        return {
          kind: 'resending-code',
          email: state.email,
          digits: state.digits,
          code: state.code,
          focus: null,
        };
      return state;
    case 'code-sent':
      return answeredSend(state, event.result);
    case 'digits-typed': {
      const digits = digitsOfState(state);
      return digits === null
        ? state
        : editedDigits(state, typedDigits(digits, event.position, event.value));
    }
    case 'digits-pasted': {
      const pasted = digitsOf(event.value);
      return pasted.length === 0 ? state : editedDigits(state, filledFromStart(pasted));
    }
    case 'digit-erased': {
      const digits = digitsOfState(state);
      if (digits === null || event.position <= 0 || digits[event.position] !== '') return state;
      return editedDigits(state, {
        digits: digits.map((current, index) => (index === event.position - 1 ? '' : current)),
        focus: digitFocus(event.position - 1),
      });
    }
    case 'caret-moved':
      if (digitsOfState(state) === null || event.position < 0 || event.position > LAST_POSITION)
        return state;
      return { ...state, focus: digitFocus(event.position) };
    case 'verify-requested':
      if (emailCodeSubmission(state).kind !== 'verify' || state.kind !== 'entering-code')
        return state;
      return { kind: 'verifying', email: state.email, digits: state.digits, focus: null };
    case 'verify-answered':
      return state.kind === 'verifying' ? answeredVerify(state, event.result) : state;
    case 'different-email-chosen':
      if (state.kind !== 'entering-code' && state.kind !== 'locked') return state;
      return {
        kind: 'entering-email',
        email: state.email,
        problem: null,
        focus: { target: 'email-address' },
      };
    case 'page-restored':
      if (state.kind !== 'signed-in') return state;
      return {
        kind: 'entering-code',
        email: state.email,
        digits: EMPTY_DIGITS,
        code: 'live',
        notice: { kind: 'none' },
        focus: digitFocus(0),
      };
  }
}

export function emailCodeSubmission(state: EmailCodeState): EmailCodeSubmission {
  switch (state.kind) {
    case 'entering-email': {
      const address = parseEmailAddress(state.email.trim());
      return address === null ? { kind: 'invalid-email' } : { kind: 'send', address };
    }
    case 'entering-code': {
      const otp = state.digits.join('');
      return state.code === 'live' && otp.length === CLOUD_EMAIL_CODE_LENGTH
        ? { kind: 'verify', email: state.email, otp }
        : { kind: 'none' };
    }
    case 'sending-code':
    case 'resending-code':
    case 'verifying':
    case 'locked':
    case 'signed-in':
      return { kind: 'none' };
  }
}

export function emailCodeProblem(state: EmailCodeState): EmailCodeProblem | null {
  switch (state.kind) {
    case 'entering-email':
      return state.problem;
    case 'entering-code':
      return state.notice.kind === 'problem' ? state.notice.problem : null;
    case 'locked':
      return { kind: 'address-locked' };
    case 'sending-code':
    case 'resending-code':
    case 'verifying':
    case 'signed-in':
      return null;
  }
}
