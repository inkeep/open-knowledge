import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import {
  buildAuthorizeUrl,
  createPkcePair,
  exchangeCode,
  randomUrlSafe,
  refreshTokens,
  revokeRefreshToken,
} from './oauth-flow.ts';

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

const ISSUER = 'https://cp.preview.inkeep.com/auth';
const NOW = 1_000_000;

function idToken(claims: Record<string, unknown>): string {
  return `header.${Buffer.from(JSON.stringify(claims)).toString('base64url')}.signature`;
}

const signInClaims = {
  iss: ISSUER,
  aud: 'ok-desktop',
  exp: NOW / 1000 + 600,
  sub: 'usr_signedin0001',
  nonce: 'nonce-1',
  email: 'person@example.com',
};

describe('createPkcePair', () => {
  it('derives an S256 challenge from the verifier', () => {
    const pair = createPkcePair('a-known-verifier');
    expect(pair.challenge).toBe(
      createHash('sha256').update('a-known-verifier').digest('base64url'),
    );
    expect(pair.challenge).not.toContain('=');
  });

  it('generates a fresh url-safe verifier each time', () => {
    const first = createPkcePair();
    const second = createPkcePair();
    expect(first.verifier).not.toBe(second.verifier);
    expect(first.verifier).toMatch(/^[A-Za-z0-9_-]+$/);
  });
});

describe('randomUrlSafe', () => {
  it('produces url-safe values of the requested entropy', () => {
    expect(randomUrlSafe(24)).toMatch(/^[A-Za-z0-9_-]+$/);
    expect(randomUrlSafe(8)).not.toBe(randomUrlSafe(8));
  });
});

describe('buildAuthorizeUrl', () => {
  it.each(['ok-cli', 'ok-desktop'])(
    '%s requests confirmation with PKCE, state, nonce and exactly one resource',
    (clientId) => {
      const url = new URL(
        buildAuthorizeUrl({
          authorizationEndpoint: 'https://cp.preview.inkeep.com/auth/oauth2/authorize',
          clientId,
          redirectUri: 'http://127.0.0.1:51234/callback',
          state: 'state-1',
          nonce: 'nonce-1',
          codeChallenge: 'challenge-1',
          resource: 'https://cp.preview.inkeep.com/v1',
          scope: 'openid profile email offline_access',
        }),
      );
      expect(url.searchParams.get('response_type')).toBe('code');
      expect(url.searchParams.get('prompt')).toBe('consent');
      expect(url.searchParams.get('code_challenge_method')).toBe('S256');
      expect(url.searchParams.get('code_challenge')).toBe('challenge-1');
      expect(url.searchParams.get('state')).toBe('state-1');
      expect(url.searchParams.get('nonce')).toBe('nonce-1');
      expect(url.searchParams.getAll('resource')).toEqual(['https://cp.preview.inkeep.com/v1']);
      expect(url.searchParams.get('redirect_uri')).toBe('http://127.0.0.1:51234/callback');
    },
  );
});

describe('token requests', () => {
  const tokenEndpoint = 'https://cp.preview.inkeep.com/auth/oauth2/token';

  const exchange = (answer: Record<string, unknown>) =>
    exchangeCode({
      tokenEndpoint,
      issuer: ISSUER,
      clientId: 'ok-desktop',
      code: 'code-1',
      codeVerifier: 'verifier-1',
      nonce: 'nonce-1',
      redirectUri: 'http://127.0.0.1:5000/callback',
      resource: 'https://cp.preview.inkeep.com/v1',
      now: () => NOW,
      fetchImpl: () => Promise.resolve(jsonResponse({ access_token: 'at', ...answer })),
    });

  const renew = (answer: Record<string, unknown>) =>
    refreshTokens({
      tokenEndpoint,
      issuer: ISSUER,
      clientId: 'ok-desktop',
      accountId: 'usr_signedin0001',
      refreshToken: 'rt-old',
      resource: 'https://cp.preview.inkeep.com/v1',
      now: () => NOW,
      fetchImpl: () => Promise.resolve(jsonResponse({ access_token: 'at-2', ...answer })),
    });

  it('sends the public-client code exchange with no secret', async () => {
    let sentBody = '';
    const tokens = await exchangeCode({
      tokenEndpoint,
      issuer: ISSUER,
      clientId: 'ok-desktop',
      code: 'code-1',
      codeVerifier: 'verifier-1',
      nonce: 'nonce-1',
      redirectUri: 'http://127.0.0.1:5000/callback',
      resource: 'https://cp.preview.inkeep.com/v1',
      now: () => NOW,
      fetchImpl: (_url, init) => {
        sentBody = String(init?.body ?? '');
        return Promise.resolve(
          jsonResponse({
            access_token: 'at',
            refresh_token: 'rt',
            expires_in: 600,
            id_token: idToken(signInClaims),
          }),
        );
      },
    });

    const form = new URLSearchParams(sentBody);
    expect(form.get('grant_type')).toBe('authorization_code');
    expect(form.get('client_id')).toBe('ok-desktop');
    expect(form.get('code_verifier')).toBe('verifier-1');
    expect(form.get('resource')).toBe('https://cp.preview.inkeep.com/v1');
    expect(form.get('client_secret')).toBeNull();
    expect(tokens).toMatchObject({ accessToken: 'at', refreshToken: 'rt', expiresAt: 1_600_000 });
  });

  it('takes the account from the id token of a sign-in: its subject, and its email for display', async () => {
    expect((await exchange({ id_token: idToken(signInClaims) })).account).toEqual({
      accountId: 'usr_signedin0001',
      accountEmail: 'person@example.com',
    });
    const { email: _email, ...noEmail } = signInClaims;
    expect(
      (await exchange({ id_token: idToken({ ...noEmail, aud: ['ok-desktop'] }) })).account,
    ).toEqual({ accountId: 'usr_signedin0001', accountEmail: null });
    expect(
      (await exchange({ id_token: idToken({ ...signInClaims, email: 'not-an-email' }) })).account,
    ).toEqual({ accountId: 'usr_signedin0001', accountEmail: null });
  });

  it.each([
    ['carries no id token', {}, 'missing'],
    ['carries an id token that cannot be read', { id_token: 'not-a-jwt' }, 'unreadable'],
    [
      'names another issuer',
      { id_token: idToken({ ...signInClaims, iss: `${ISSUER}/` }) },
      'issuer',
    ],
    [
      'was issued for another client',
      { id_token: idToken({ ...signInClaims, aud: ['ok-cli'] }) },
      'audience',
    ],
    [
      'was issued for another client beside this one',
      { id_token: idToken({ ...signInClaims, aud: ['ok-cli', 'ok-desktop'] }) },
      'audience',
    ],
    ['has expired', { id_token: idToken({ ...signInClaims, exp: NOW / 1000 }) }, 'expired'],
    [
      'belongs to another sign-in',
      { id_token: idToken({ ...signInClaims, nonce: 'nonce-2' }) },
      'nonce',
    ],
    ['names no account', { id_token: idToken({ ...signInClaims, sub: '' }) }, 'subject'],
  ])('a sign-in whose answer %s does not complete', async (_name, answer, refusal) => {
    await expect(exchange(answer)).rejects.toMatchObject({ code: 'sign-in-failed', refusal });
  });

  it('keeps the saved account through a renewal answer with no id token, and reads the account from one that carries it', async () => {
    expect((await renew({})).account).toBeNull();
    const { nonce: _nonce, ...renewed } = signInClaims;
    expect((await renew({ id_token: idToken(renewed) })).account).toEqual({
      accountId: 'usr_signedin0001',
      accountEmail: 'person@example.com',
    });
  });

  it.each([
    ['names another account', { sub: 'usr_someoneelse1' }, 'subject'],
    ['names another issuer', { iss: 'https://elsewhere.example/auth' }, 'issuer'],
    ['was issued for another client', { aud: 'ok-cli' }, 'audience'],
    ['has expired', { exp: NOW / 1000 - 1 }, 'expired'],
  ])(
    'a renewal answer whose id token %s is not accepted, as a refused renewal',
    async (_name, claims, refusal) => {
      await expect(
        renew({ id_token: idToken({ ...signInClaims, ...claims }) }),
      ).rejects.toMatchObject({
        code: 'refresh-token-invalid',
        refusal,
      });
    },
  );

  it('classifies invalid_grant on refresh as an invalid refresh token', async () => {
    await expect(
      refreshTokens({
        tokenEndpoint,
        issuer: ISSUER,
        clientId: 'ok-desktop',
        accountId: 'usr_signedin0001',
        refreshToken: 'rt',
        resource: 'https://cp.preview.inkeep.com/v1',
        fetchImpl: () => Promise.resolve(jsonResponse({ error: 'invalid_grant' }, 400)),
      }),
    ).rejects.toMatchObject({ code: 'refresh-token-invalid' });
  });

  it('classifies an unreachable token endpoint as a refresh failure', async () => {
    await expect(
      refreshTokens({
        tokenEndpoint,
        issuer: ISSUER,
        clientId: 'ok-desktop',
        accountId: 'usr_signedin0001',
        refreshToken: 'rt',
        resource: 'https://cp.preview.inkeep.com/v1',
        fetchImpl: () => Promise.reject(new Error('ECONNRESET')),
      }),
    ).rejects.toMatchObject({ code: 'token-refresh-failed' });
  });

  it('keeps the rotated refresh token from a refresh response', async () => {
    const tokens = await refreshTokens({
      tokenEndpoint,
      issuer: ISSUER,
      clientId: 'ok-desktop',
      accountId: 'usr_signedin0001',
      refreshToken: 'rt-old',
      resource: 'https://cp.preview.inkeep.com/v1',
      now: () => 0,
      fetchImpl: () =>
        Promise.resolve(
          jsonResponse({ access_token: 'at-2', refresh_token: 'rt-new', expires_in: 300 }),
        ),
    });
    expect(tokens.refreshToken).toBe('rt-new');
    expect(tokens.expiresAt).toBe(300_000);
  });

  it('assumes the 30-minute access token lifetime when a refresh response omits expires_in', async () => {
    const tokens = await refreshTokens({
      tokenEndpoint,
      issuer: ISSUER,
      clientId: 'ok-desktop',
      accountId: 'usr_signedin0001',
      refreshToken: 'rt-old',
      resource: 'https://cp.preview.inkeep.com/v1',
      now: () => 0,
      fetchImpl: () =>
        Promise.resolve(jsonResponse({ access_token: 'at-2', refresh_token: 'rt-new' })),
    });
    expect(tokens.expiresAt).toBe(30 * 60_000);
  });
});

describe('revokeRefreshToken', () => {
  it('reports a skipped revocation when the server demands client auth', async () => {
    const outcome = await revokeRefreshToken({
      revocationEndpoint: 'https://cp.preview.inkeep.com/auth/oauth2/revoke',
      clientId: 'ok-desktop',
      refreshToken: 'rt',
      fetchImpl: () => Promise.resolve(new Response('', { status: 401 })),
    });
    expect(outcome).toEqual({ revoked: false, retryable: false, reason: 'status 401' });
  });

  it('reports a skipped revocation when no endpoint is published', async () => {
    const outcome = await revokeRefreshToken({
      revocationEndpoint: null,
      clientId: 'ok-desktop',
      refreshToken: 'rt',
    });
    expect(outcome).toEqual({ revoked: false, retryable: false, reason: 'no-revocation-endpoint' });
  });
});
