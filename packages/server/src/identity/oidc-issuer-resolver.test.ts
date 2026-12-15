import { sign as cryptoSign, generateKeyPairSync } from 'node:crypto';
import { describe, expect, test } from 'vitest';
import { oidcIssuerResolver } from './oidc-issuer-resolver.ts';

const { publicKey, privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
const JWK = { ...publicKey.export({ format: 'jwk' }), kid: 'test-key-1', alg: 'RS256' };
const ISSUER = 'https://as.example.test';
const AUDIENCE = 'https://ok.example.test';

function mint(claims: Record<string, unknown>, kid = 'test-key-1'): string {
  const now = Math.floor(Date.now() / 1000);
  const header = Buffer.from(JSON.stringify({ alg: 'RS256', typ: 'JWT', kid })).toString(
    'base64url',
  );
  const payload = Buffer.from(
    JSON.stringify({ iss: ISSUER, aud: AUDIENCE, exp: now + 300, iat: now, ...claims }),
  ).toString('base64url');
  const sig = cryptoSign('sha256', Buffer.from(`${header}.${payload}`), privateKey).toString(
    'base64url',
  );
  return `${header}.${payload}.${sig}`;
}

const resolver = oidcIssuerResolver({
  issuer: ISSUER,
  audience: AUDIENCE,
  fetchJwks: async () => [JWK as never],
  mapSubject: async ({ sub }) => (sub === 'known-user' ? `principal-${sub}` : null),
});

const withBearer = (token: string) =>
  ({ transport: 'http', headers: { authorization: `Bearer ${token}` } }) as const;

describe('oidcIssuerResolver — the RS half, verified end to end', () => {
  test('a valid token resolves to its mapped principal with claims-derived display', async () => {
    const token = mint({ sub: 'known-user', email: 'jane@example.com', name: 'Jane Doe' });
    expect(await resolver.resolve(withBearer(token))).toEqual({
      outcome: 'resolved',
      principal: {
        id: 'principal-known-user',
        displayEmail: 'jane@example.com',
        displayName: 'Jane Doe',
        source: `oidc:${ISSUER}`,
      },
    });
  });

  test('a forged signature is refused — our issuer, bad crypto', async () => {
    const token = mint({ sub: 'known-user' });
    const tampered = `${token.slice(0, -8)}AAAAAAAA`;
    expect((await resolver.resolve(withBearer(tampered))).outcome).toBe('refused');
  });

  test('an expired token is refused even with a valid signature', async () => {
    const past = Math.floor(Date.now() / 1000) - 3600;
    const token = mint({ sub: 'known-user', exp: past });
    expect((await resolver.resolve(withBearer(token))).outcome).toBe('refused');
  });

  test('a wrong-audience token is refused — valid, but minted for another service', async () => {
    const token = mint({ sub: 'known-user', aud: 'https://someone-else.test' });
    expect((await resolver.resolve(withBearer(token))).outcome).toBe('refused');
  });

  test("another issuer's token is anonymous, not refused — not ours to judge", async () => {
    const token = mint({ sub: 'known-user', iss: 'https://other-as.test' });
    expect((await resolver.resolve(withBearer(token))).outcome).toBe('anonymous');
  });

  test('an opaque (non-JWT) bearer is anonymous — may belong to another verifier', async () => {
    expect((await resolver.resolve(withBearer('opaque-session-token'))).outcome).toBe('anonymous');
  });

  test('a verified-but-unknown subject is refused under lookup-only mapping', async () => {
    const token = mint({ sub: 'stranger' });
    expect((await resolver.resolve(withBearer(token))).outcome).toBe('refused');
  });

  test('a JWKS outage is unavailable — never a refusal of a possibly-valid token', async () => {
    const outageResolver = oidcIssuerResolver({
      issuer: ISSUER,
      audience: AUDIENCE,
      fetchJwks: async () => {
        throw new Error('jwks endpoint down');
      },
      mapSubject: async ({ sub }) => `principal-${sub}`,
    });
    const verdict = await outageResolver.resolve(withBearer(mint({ sub: 'known-user' })));
    expect(verdict.outcome).toBe('unavailable');

    expect((await resolver.resolve(withBearer(mint({ sub: 'known-user' })))).outcome).toBe(
      'resolved',
    );
  });

  test('no credential at all is anonymous', async () => {
    expect((await resolver.resolve({ transport: 'http', headers: {} })).outcome).toBe('anonymous');
  });
});
