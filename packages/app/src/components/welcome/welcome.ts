import {
  CLOUD_EMAIL_CODE_LIMIT_REACHED,
  CLOUD_EMAIL_CODE_NOT_SENT,
  CLOUD_EMAIL_CODE_SEND_LIMIT_REACHED,
  CLOUD_EMAIL_NOT_VERIFIED,
  CLOUD_SIGN_IN_METHODS_PATH,
  CLOUD_SIGN_UP_CLOSED,
  CLOUD_TURNSTILE_REQUIRED,
  CLOUD_TURNSTILE_RESPONSE_HEADER,
  CLOUD_TURNSTILE_UNAVAILABLE,
  CLOUD_TURNSTILE_VERIFICATION_FAILED,
  CLOUD_WELCOME_PATH,
  type CloudSignInMethods,
  type CloudSocialProvider,
  CONTROL_PLANE_CLIENT_TIMEOUT_MS,
  isCloudSocialProvider,
  parseCloudSignInMethods,
} from '@inkeep/openknowledge-core/cloud-constants';
import { isUnauthorized } from '@/components/launcher/web-launcher-data';
import { endAccountSession } from '@/lib/data/resource';
import { connectPublicApi } from '@/lib/public-api-client';
import { parseEmailAddress } from './email-code-state';
import { parseResumeTarget, type ResumeLocation, resumeHref } from './resume-target-state';

export const SOCIAL_PROVIDER_NAMES: Readonly<Record<CloudSocialProvider, string>> = {
  google: 'Google',
  microsoft: 'Microsoft',
  github: 'GitHub',
};

type SignInChallengeRefusal = 'challenge-rejected' | 'challenge-unavailable' | 'challenge-reload';

export type WelcomeError =
  | 'cancelled'
  | 'admin-consent'
  | 'unverified-email'
  | 'sign-up-closed'
  | 'provider-unavailable'
  | 'session-expired'
  | SignInChallengeRefusal
  | 'failed';

const SWITCH_ACCOUNT_PARAM = 'switchAccount';
const NOTICE_PARAM = 'notice';
const ACCOUNT_DELETED_NOTICE = 'account-deleted';
const ARRIVAL_TIMEOUT_MS = 3_000;

export interface WelcomeQuery {
  readonly switchAccount: boolean;
  readonly hideLastLoginMethod: boolean;
  readonly email: string | null;
  readonly emailCode: boolean;
  readonly error: WelcomeError | null;
  readonly provider: CloudSocialProvider | null;
  readonly accountDeleted: boolean;
}

export type EmailCodeSendResult =
  | { readonly status: 'sent' }
  | { readonly status: 'invalid-email' }
  | { readonly status: 'too-many-codes'; readonly retryAt: number }
  | { readonly status: 'rate-limited' }
  | { readonly status: 'not-sent' }
  | { readonly status: SignInChallengeRefusal }
  | { readonly status: 'failed' };

export type EmailCodeVerifyResult =
  | { readonly status: 'signed-in'; readonly href: string }
  | {
      readonly status:
        | 'wrong-code'
        | 'expired'
        | 'too-many-attempts'
        | 'address-locked'
        | 'sign-up-closed'
        | 'rate-limited'
        | SignInChallengeRefusal
        | 'failed';
    };

export type SocialSignInResult =
  | { readonly status: 'started'; readonly href: string }
  | { readonly status: SignInChallengeRefusal | 'failed' };

const EMAIL_CODE_REFUSALS: ReadonlyMap<
  string,
  Exclude<EmailCodeVerifyResult['status'], 'signed-in'>
> = new Map([
  ['INVALID_OTP', 'wrong-code'],
  ['OTP_EXPIRED', 'expired'],
  ['TOO_MANY_ATTEMPTS', 'too-many-attempts'],
  [CLOUD_EMAIL_CODE_LIMIT_REACHED, 'address-locked'],
  [CLOUD_SIGN_UP_CLOSED, 'sign-up-closed'],
]);

const ADMIN_CONSENT_ERRORS = new Set(['consent_required', 'admin_consent_required']);
const ADMIN_CONSENT_DESCRIPTION = /AADSTS(65001|90094|90095)\b/;
const CANCELLED_ERRORS = new Set(['access_denied']);
const UNVERIFIED_ERRORS = new Set([
  CLOUD_EMAIL_NOT_VERIFIED,
  'email_not_found',
  'account_not_linked',
]);
const EXPIRED_ERRORS = new Set([
  'state_not_found',
  'state_mismatch',
  'state_security_mismatch',
  'please_restart_the_process',
  'invalid_callback_request',
  'no_code',
  'no_callback_url',
]);
const UNAVAILABLE_ERRORS = new Set([
  'invalid_code',
  'unable_to_get_user_info',
  'oauth_provider_not_found',
  'temporarily_unavailable',
  'server_error',
  'internal_server_error',
]);

function welcomeError(
  error: string | null,
  description: string | null,
  provider: CloudSocialProvider | null,
): WelcomeError | null {
  if (error === null) return null;
  if (
    provider === 'microsoft' &&
    (ADMIN_CONSENT_ERRORS.has(error) || ADMIN_CONSENT_DESCRIPTION.test(description ?? ''))
  )
    return 'admin-consent';
  if (CANCELLED_ERRORS.has(error)) return 'cancelled';
  if (UNVERIFIED_ERRORS.has(error)) return 'unverified-email';
  if (error === CLOUD_SIGN_UP_CLOSED) return 'sign-up-closed';
  if (EXPIRED_ERRORS.has(error)) return 'session-expired';
  if (UNAVAILABLE_ERRORS.has(error)) return 'provider-unavailable';
  console.warn('[welcome] unrecognized sign-in error', { error, description, provider });
  return 'failed';
}

function resumeHrefFor(location: ResumeLocation): string {
  return resumeHref(parseResumeTarget(location), location.origin);
}

export function readWelcomeQuery(search: string): WelcomeQuery {
  const query = new URLSearchParams(search);
  const named = query.get('provider');
  const provider = isCloudSocialProvider(named) ? named : null;
  const switchAccount = query.get(SWITCH_ACCOUNT_PARAM) === 'true';
  return {
    switchAccount,
    hideLastLoginMethod: query.has('invitation') || query.has('email') || switchAccount,
    email: parseEmailAddress(query.get('email')?.trim()),
    emailCode: query.get('method') === 'email',
    error: welcomeError(query.get('error'), query.get('error_description'), provider),
    provider,
    accountDeleted: query.get(NOTICE_PARAM) === ACCOUNT_DELETED_NOTICE,
  };
}

export function welcomeMethodHref(
  location: Pick<Location, 'pathname' | 'search' | 'hash'>,
  method: 'email' | null,
): string {
  const query = new URLSearchParams(location.search);
  if (method === null) query.delete('method');
  else query.set('method', method);
  return `${location.pathname}${query.size > 0 ? `?${query}` : ''}${location.hash}`;
}

export function welcomeHref(
  params: Readonly<Record<string, string | null | undefined>>,
  { switchAccount = false }: { readonly switchAccount?: boolean } = {},
): string {
  const query = new URLSearchParams();
  for (const [key, value] of Object.entries(params)) if (value) query.set(key, value);
  if (switchAccount) query.set(SWITCH_ACCOUNT_PARAM, 'true');
  const search = query.toString();
  return search ? `${CLOUD_WELCOME_PATH}?${search}` : CLOUD_WELCOME_PATH;
}

export function accountDeletedWelcomeHref(): string {
  return welcomeHref({ [NOTICE_PARAM]: ACCOUNT_DELETED_NOTICE });
}

export async function loadSignInMethods(signal: AbortSignal): Promise<CloudSignInMethods | null> {
  const response = await fetch(CLOUD_SIGN_IN_METHODS_PATH, {
    credentials: 'same-origin',
    cache: 'no-store',
    signal: AbortSignal.any([signal, AbortSignal.timeout(CONTROL_PLANE_CLIENT_TIMEOUT_MS)]),
  }).catch((error: unknown) => {
    if (!signal.aborted) console.warn('[welcome] sign-in methods unavailable', error);
    return null;
  });
  if (!response) return null;
  const body: unknown = await response.json().catch(() => null);
  if (!response.ok) {
    console.warn('[welcome] sign-in methods refused', {
      status: response.status,
      code: errorCode(body),
    });
    return null;
  }
  const methods = parseCloudSignInMethods(body);
  if (methods === null) console.warn('[welcome] sign-in methods answer was not usable');
  return methods;
}

export async function resolveWelcomeArrival(
  location: ResumeLocation,
  query: WelcomeQuery,
  signal: AbortSignal,
): Promise<string | null> {
  if (signal.aborted) return null;
  const deadline = new AbortController();
  const arrivalSignal = AbortSignal.any([signal, deadline.signal]);
  const aborted = Promise.withResolvers<null>();
  const onAbort = () => aborted.resolve(null);
  arrivalSignal.addEventListener('abort', onAbort, { once: true });
  const timeout = setTimeout(() => deadline.abort(), ARRIVAL_TIMEOUT_MS);
  try {
    return await Promise.race([
      readWelcomeArrival(location, query, arrivalSignal),
      aborted.promise,
    ]);
  } finally {
    clearTimeout(timeout);
    arrivalSignal.removeEventListener('abort', onAbort);
  }
}

async function readWelcomeArrival(
  location: ResumeLocation,
  query: WelcomeQuery,
  signal: AbortSignal,
): Promise<string | null> {
  const api = await connectPublicApi({ validation: 'except-outputs' }).catch((error: unknown) => {
    console.warn('[welcome] OpenKnowledge Cloud client unavailable', error);
    return undefined;
  });
  if (api === undefined || signal.aborted) return null;
  try {
    await api.me.get(undefined, { signal });
  } catch (error) {
    if (signal.aborted) return null;
    if (isUnauthorized(error)) await endAccountSession();
    else console.warn('[welcome] account unavailable', error);
    return null;
  }
  if (signal.aborted) return null;
  if (query.switchAccount || query.error !== null || query.accountDeleted || query.emailCode)
    return null;
  const target = parseResumeTarget(location);
  if (target.kind === 'authorize') return null;
  if (
    target.kind === 'page' &&
    new URL(target.path, location.origin).pathname.replace(/\/+$/, '') === CLOUD_WELCOME_PATH
  )
    return `${location.origin}/`;
  return resumeHref(target, location.origin);
}

function errorCode(body: unknown): string | null {
  return typeof body === 'object' &&
    body !== null &&
    'code' in body &&
    typeof body.code === 'string'
    ? body.code
    : null;
}

function signInChallengeRefusal(
  code: string | null | undefined,
): SignInChallengeRefusal | undefined {
  switch (code) {
    case CLOUD_TURNSTILE_REQUIRED:
      return 'challenge-reload';
    case CLOUD_TURNSTILE_VERIFICATION_FAILED:
      return 'challenge-rejected';
    case CLOUD_TURNSTILE_UNAVAILABLE:
      return 'challenge-unavailable';
  }
}

function authRequestSignal(signal: AbortSignal | undefined): AbortSignal {
  const timeout = AbortSignal.timeout(CONTROL_PLANE_CLIENT_TIMEOUT_MS);
  return signal === undefined ? timeout : AbortSignal.any([signal, timeout]);
}

function authPostHeaders(challengeToken: string | null): Headers {
  const headers = new Headers({ 'content-type': 'application/json' });
  if (challengeToken !== null) headers.set(CLOUD_TURNSTILE_RESPONSE_HEADER, challengeToken);
  return headers;
}

async function postEmailCode(
  path: string,
  body: Record<string, string>,
  challengeToken: string | null,
  signal: AbortSignal | undefined,
): Promise<{
  readonly status: number;
  readonly code: string | null;
  readonly retryAfterSeconds: number | null;
} | null> {
  const response = await fetch(path, {
    method: 'POST',
    headers: authPostHeaders(challengeToken),
    credentials: 'same-origin',
    body: JSON.stringify(body),
    signal: authRequestSignal(signal),
  }).catch((error: unknown) => {
    if (!signal?.aborted) console.warn('[welcome] email code request failed', { path, error });
    return null;
  });
  if (!response) return null;
  const answer: unknown = await response.json().catch(() => null);
  const retryAfterSeconds = Number(response.headers.get('x-retry-after'));
  return {
    status: response.status,
    code: errorCode(answer),
    retryAfterSeconds:
      Number.isFinite(retryAfterSeconds) && retryAfterSeconds > 0 ? retryAfterSeconds : null,
  };
}

const RETRY_TIME_STEP_MS = 60_000;

export function wholeMinuteAtOrAfter(at: number): number {
  return Math.ceil(at / RETRY_TIME_STEP_MS) * RETRY_TIME_STEP_MS;
}

export async function sendEmailCode(
  email: string,
  challengeToken: string | null = null,
  signal?: AbortSignal,
): Promise<EmailCodeSendResult> {
  const answer = await postEmailCode(
    '/auth/email-otp/send-verification-otp',
    { email, type: 'sign-in' },
    challengeToken,
    signal,
  );
  if (answer?.status === 200) return { status: 'sent' };
  const challengeRefusal = signInChallengeRefusal(answer?.code);
  if (challengeRefusal !== undefined) return { status: challengeRefusal };
  if (answer?.code === CLOUD_EMAIL_CODE_SEND_LIMIT_REACHED && answer.retryAfterSeconds !== null)
    return {
      status: 'too-many-codes',
      retryAt: wholeMinuteAtOrAfter(Date.now() + answer.retryAfterSeconds * 1000),
    };
  if (answer?.status === 429) return { status: 'rate-limited' };
  if (answer?.code === CLOUD_EMAIL_CODE_NOT_SENT) return { status: 'not-sent' };
  if (answer?.code === 'INVALID_EMAIL') return { status: 'invalid-email' };
  if (answer) console.warn('[welcome] email code send refused', answer);
  return { status: 'failed' };
}

export async function verifyEmailCode(
  email: string,
  otp: string,
  location: Pick<Location, 'origin' | 'search' | 'hash'>,
  challengeToken: string | null,
  signal?: AbortSignal,
): Promise<EmailCodeVerifyResult> {
  const href = resumeHrefFor(location);
  const answer = await postEmailCode(
    '/auth/sign-in/email-otp',
    { email, otp, callbackURL: href },
    challengeToken,
    signal,
  );
  if (answer?.status === 200) return { status: 'signed-in', href };
  const challengeRefusal = signInChallengeRefusal(answer?.code);
  if (challengeRefusal !== undefined) return { status: challengeRefusal };
  const refusal = answer?.code ? EMAIL_CODE_REFUSALS.get(answer.code) : undefined;
  if (refusal) return { status: refusal };
  if (answer?.status === 429) return { status: 'rate-limited' };
  if (answer) console.warn('[welcome] email code sign-in refused', answer);
  return { status: 'failed' };
}

function retryURL(
  location: Pick<Location, 'origin' | 'pathname' | 'search' | 'hash'>,
  provider: string,
) {
  const query = new URLSearchParams(location.search);
  query.delete('error');
  query.delete('error_description');
  query.set('provider', provider);
  return `${location.origin}${location.pathname}?${query}${location.hash}`;
}

export async function startSocialSignIn(
  provider: CloudSocialProvider,
  location: Pick<Location, 'origin' | 'pathname' | 'search' | 'hash'>,
  email: string | null,
  challengeToken: string | null = null,
  signal?: AbortSignal,
): Promise<SocialSignInResult> {
  const response = await fetch('/auth/sign-in/social', {
    method: 'POST',
    headers: authPostHeaders(challengeToken),
    credentials: 'same-origin',
    body: JSON.stringify({
      provider,
      callbackURL: resumeHrefFor(location),
      errorCallbackURL: retryURL(location, provider),
      ...(email
        ? {
            loginHint: email,
            ...(provider === 'github' ? { additionalParams: { login: email } } : {}),
          }
        : {}),
    }),
    signal: authRequestSignal(signal),
  }).catch((error: unknown) => {
    if (!signal?.aborted) console.warn('[welcome] sign-in could not start', { provider, error });
    return null;
  });
  if (!response) return { status: 'failed' };
  const body: unknown = await response.json().catch(() => null);
  if (!response.ok) {
    const code = errorCode(body);
    console.warn('[welcome] sign-in start refused', {
      provider,
      status: response.status,
      code: code !== null && /^[A-Z][A-Z0-9_]{0,63}$/.test(code) ? code : null,
    });
    return { status: signInChallengeRefusal(code) ?? 'failed' };
  }
  if (
    typeof body === 'object' &&
    body !== null &&
    'url' in body &&
    typeof body.url === 'string' &&
    URL.canParse(body.url) &&
    new URL(body.url).protocol === 'https:'
  )
    return { status: 'started', href: body.url };
  console.warn('[welcome] sign-in start answer was not usable', { provider });
  return { status: 'failed' };
}
