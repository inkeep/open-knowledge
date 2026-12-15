import { createHash, randomBytes } from 'node:crypto';
import { z } from 'zod';
import { isEmailAddress } from '../public-api/string-formats.ts';
import type { FetchLike } from './discovery.ts';
import { CloudAuthError } from './errors.ts';

const TOKEN_ENDPOINT_TIMEOUT_MS = 15_000;

/** STOP: these two codes mean the `client_id` is no longer accepted, so they carry their own error code. */
const CLIENT_REJECTED_ERRORS: ReadonlySet<string> = new Set([
  'invalid_client',
  'unauthorized_client',
]);

function isTimeout(err: unknown): boolean {
  const name = (err as Error | undefined)?.name;
  return name === 'TimeoutError' || name === 'AbortError';
}

export interface PkcePair {
  readonly verifier: string;
  readonly challenge: string;
}

export interface IdTokenAccount {
  readonly accountId: string;
  readonly accountEmail: string | null;
}

export interface TokenSet {
  readonly accessToken: string;
  readonly refreshToken: string | null;
  readonly expiresAt: number;
  readonly account: IdTokenAccount | null;
}

export interface SignInTokenSet extends TokenSet {
  readonly account: IdTokenAccount;
}

export type IdTokenRefusal =
  | 'missing'
  | 'unreadable'
  | 'issuer'
  | 'audience'
  | 'expired'
  | 'nonce'
  | 'subject';

export class CloudIdTokenRefusedError extends CloudAuthError {
  readonly refusal: IdTokenRefusal;

  constructor(code: 'sign-in-failed' | 'refresh-token-invalid', refusal: IdTokenRefusal) {
    super(
      code,
      `The token endpoint answered with an id token this sign-in does not accept (${refusal}).`,
    );
    this.name = 'CloudIdTokenRefusedError';
    this.refusal = refusal;
  }
}

type IdTokenCheck =
  | {
      readonly kind: 'sign-in';
      readonly issuer: string;
      readonly clientId: string;
      readonly nonce: string;
    }
  | {
      readonly kind: 'renewal';
      readonly issuer: string;
      readonly clientId: string;
      readonly accountId: string;
    };

export function randomUrlSafe(byteLength = 32): string {
  return randomBytes(byteLength).toString('base64url');
}

export function createPkcePair(verifier: string = randomUrlSafe(32)): PkcePair {
  return {
    verifier,
    challenge: createHash('sha256').update(verifier).digest('base64url'),
  };
}

export interface AuthorizeUrlInput {
  readonly authorizationEndpoint: string;
  readonly clientId: string;
  readonly redirectUri: string;
  readonly state: string;
  readonly nonce: string;
  readonly codeChallenge: string;
  readonly resource: string;
  readonly scope: string;
}

export function buildAuthorizeUrl(input: AuthorizeUrlInput): string {
  const url = new URL(input.authorizationEndpoint);
  url.searchParams.set('response_type', 'code');
  url.searchParams.set('prompt', 'consent');
  url.searchParams.set('client_id', input.clientId);
  url.searchParams.set('redirect_uri', input.redirectUri);
  url.searchParams.set('scope', input.scope);
  url.searchParams.set('state', input.state);
  url.searchParams.set('nonce', input.nonce);
  url.searchParams.set('code_challenge', input.codeChallenge);
  url.searchParams.set('code_challenge_method', 'S256');
  url.searchParams.set('resource', input.resource);
  return url.toString();
}

const IdTokenClaimsSchema = z.record(z.string(), z.unknown());

function idTokenClaims(idToken: string): Readonly<Record<string, unknown>> | null {
  const payload = idToken.split('.')[1];
  if (!payload) return null;
  try {
    const claims = IdTokenClaimsSchema.safeParse(
      JSON.parse(Buffer.from(payload, 'base64url').toString('utf8')),
    );
    return claims.success ? claims.data : null;
  } catch {
    return null;
  }
}

function checkedAccount(
  claims: Readonly<Record<string, unknown>>,
  check: IdTokenCheck,
  now: number,
): IdTokenAccount | IdTokenRefusal {
  const { iss, aud, exp, sub, nonce, email } = claims;
  if (iss !== check.issuer) return 'issuer';
  const audiences = Array.isArray(aud) ? aud : [aud];
  if (audiences.length !== 1 || audiences[0] !== check.clientId) return 'audience';
  if (typeof exp !== 'number' || exp * 1000 <= now) return 'expired';
  if (typeof sub !== 'string' || sub.length === 0) return 'subject';
  if (check.kind === 'sign-in' && nonce !== check.nonce) return 'nonce';
  if (check.kind === 'renewal' && sub !== check.accountId) return 'subject';
  return {
    accountId: sub,
    accountEmail: typeof email === 'string' && isEmailAddress(email) ? email : null,
  };
}

/** WARN: the id token's signature is not verified, so read one only from the answer of the issuer's own token endpoint over TLS. */
function idTokenAccount(idToken: string | null, check: IdTokenCheck, now: number): IdTokenAccount {
  const code = check.kind === 'sign-in' ? 'sign-in-failed' : 'refresh-token-invalid';
  const claims = idToken === null ? null : idTokenClaims(idToken);
  if (claims === null)
    throw new CloudIdTokenRefusedError(code, idToken === null ? 'missing' : 'unreadable');
  const account = checkedAccount(claims, check, now);
  if (typeof account === 'string') throw new CloudIdTokenRefusedError(code, account);
  return account;
}

interface TokenAnswer {
  readonly accessToken: string;
  readonly refreshToken: string | null;
  readonly expiresAt: number;
  readonly idToken: string | null;
}

async function readTokenResponse(response: Response, now: number): Promise<TokenAnswer> {
  let body: unknown;
  try {
    body = await response.json();
  } catch {
    body = null;
  }
  const record = typeof body === 'object' && body !== null ? (body as Record<string, unknown>) : {};

  if (!response.ok) {
    const error = typeof record.error === 'string' ? record.error : `status ${response.status}`;
    const description =
      typeof record.error_description === 'string' ? record.error_description : error;
    const code = CLIENT_REJECTED_ERRORS.has(error)
      ? 'client-invalid'
      : error === 'invalid_grant'
        ? 'refresh-token-invalid'
        : 'sign-in-failed';
    throw new CloudAuthError(code, `Token endpoint refused the request (${error}): ${description}`);
  }

  const accessToken = record.access_token;
  if (typeof accessToken !== 'string' || accessToken.length === 0) {
    throw new CloudAuthError('sign-in-failed', 'Token endpoint returned no access token.');
  }
  const expiresIn = typeof record.expires_in === 'number' ? record.expires_in : 1800;
  const refreshToken =
    typeof record.refresh_token === 'string' && record.refresh_token.length > 0
      ? record.refresh_token
      : null;

  return {
    accessToken,
    refreshToken,
    expiresAt: now + expiresIn * 1000,
    idToken: typeof record.id_token === 'string' ? record.id_token : null,
  };
}

async function postTokenRequest(
  tokenEndpoint: string,
  form: URLSearchParams,
  fetchImpl: FetchLike,
  now: number,
  failureCode: 'sign-in-failed' | 'token-refresh-failed',
): Promise<TokenAnswer> {
  let response: Response;
  try {
    response = await fetchImpl(tokenEndpoint, {
      method: 'POST',
      headers: {
        'content-type': 'application/x-www-form-urlencoded',
        accept: 'application/json',
      },
      body: form.toString(),
      signal: AbortSignal.timeout(TOKEN_ENDPOINT_TIMEOUT_MS),
    });
  } catch (err) {
    if (isTimeout(err))
      throw new CloudAuthError(
        'cloud-unreachable',
        `Token endpoint did not answer within ${TOKEN_ENDPOINT_TIMEOUT_MS}ms.`,
      );
    throw new CloudAuthError(failureCode, `Token endpoint unreachable: ${(err as Error).message}`);
  }
  return readTokenResponse(response, now);
}

export interface ExchangeCodeInput {
  readonly tokenEndpoint: string;
  readonly issuer: string;
  readonly clientId: string;
  readonly code: string;
  readonly codeVerifier: string;
  readonly nonce: string;
  readonly redirectUri: string;
  readonly resource: string;
  readonly fetchImpl?: FetchLike;
  readonly now?: () => number;
}

export async function exchangeCode(input: ExchangeCodeInput): Promise<SignInTokenSet> {
  const form = new URLSearchParams({
    grant_type: 'authorization_code',
    client_id: input.clientId,
    code: input.code,
    code_verifier: input.codeVerifier,
    redirect_uri: input.redirectUri,
    resource: input.resource,
  });
  const now = (input.now ?? Date.now)();
  const { idToken, ...tokens } = await postTokenRequest(
    input.tokenEndpoint,
    form,
    input.fetchImpl ?? (globalThis.fetch as FetchLike),
    now,
    'sign-in-failed',
  );
  return {
    ...tokens,
    account: idTokenAccount(
      idToken,
      { kind: 'sign-in', issuer: input.issuer, clientId: input.clientId, nonce: input.nonce },
      now,
    ),
  };
}

export interface RefreshInput {
  readonly tokenEndpoint: string;
  readonly issuer: string;
  readonly clientId: string;
  readonly accountId: string;
  readonly refreshToken: string;
  readonly resource: string;
  readonly fetchImpl?: FetchLike;
  readonly now?: () => number;
}

export async function refreshTokens(input: RefreshInput): Promise<TokenSet> {
  const form = new URLSearchParams({
    grant_type: 'refresh_token',
    client_id: input.clientId,
    refresh_token: input.refreshToken,
    resource: input.resource,
  });
  const now = (input.now ?? Date.now)();
  const { idToken, ...tokens } = await postTokenRequest(
    input.tokenEndpoint,
    form,
    input.fetchImpl ?? (globalThis.fetch as FetchLike),
    now,
    'token-refresh-failed',
  );
  return {
    ...tokens,
    account:
      idToken === null
        ? null
        : idTokenAccount(
            idToken,
            {
              kind: 'renewal',
              issuer: input.issuer,
              clientId: input.clientId,
              accountId: input.accountId,
            },
            now,
          ),
  };
}

export interface RevokeInput {
  readonly revocationEndpoint: string | null;
  readonly clientId: string | null;
  readonly refreshToken: string;
  readonly fetchImpl?: FetchLike;
}

export async function revokeRefreshToken(
  input: RevokeInput,
): Promise<{ revoked: true } | { revoked: false; retryable: boolean; reason: string }> {
  if (!input.revocationEndpoint)
    return { revoked: false, retryable: false, reason: 'no-revocation-endpoint' };
  if (!input.clientId) return { revoked: false, retryable: false, reason: 'no-client-id' };
  const fetchImpl = input.fetchImpl ?? (globalThis.fetch as FetchLike);
  const form = new URLSearchParams({
    token: input.refreshToken,
    token_type_hint: 'refresh_token',
    client_id: input.clientId,
  });
  try {
    const response = await fetchImpl(input.revocationEndpoint, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: form.toString(),
      signal: AbortSignal.timeout(TOKEN_ENDPOINT_TIMEOUT_MS),
    });
    if (!response.ok)
      return {
        revoked: false,
        retryable: response.status === 408 || response.status === 429 || response.status >= 500,
        reason: `status ${response.status}`,
      };
    return { revoked: true };
  } catch (err) {
    return {
      revoked: false,
      retryable: true,
      reason: err instanceof Error && err.name === 'TimeoutError' ? 'timeout' : 'network-error',
    };
  }
}
