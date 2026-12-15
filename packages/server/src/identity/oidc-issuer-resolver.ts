import { createPublicKey, verify as cryptoVerify } from 'node:crypto';
import type {
  PrincipalResolution,
  PrincipalResolver,
  ResolvedClient,
} from './principal-resolver.ts';
import { bearerFromHeaders } from './principal-resolver.ts';

interface Jwk {
  readonly kty: string;
  readonly kid?: string;
  readonly alg?: string;
  readonly [key: string]: unknown;
}

export interface OidcIssuerResolverOptions {
  readonly issuer: string;

  readonly audience: string | readonly string[];

  readonly fetchJwks?: () => Promise<readonly Jwk[]>;

  readonly mapSubject: (claims: {
    readonly sub: string;
    readonly email?: string;
    readonly name?: string;
  }) => Promise<string | null>;

  readonly clockToleranceSec?: number;
}

const b64url = (s: string): Buffer => Buffer.from(s, 'base64url');

function defaultJwksFetcher(issuer: string): () => Promise<readonly Jwk[]> {
  return async () => {
    const disco = await fetch(`${issuer.replace(/\/$/, '')}/.well-known/openid-configuration`);
    const { jwks_uri } = (await disco.json()) as { jwks_uri: string };
    const jwks = await fetch(jwks_uri);
    const { keys } = (await jwks.json()) as { keys: Jwk[] };
    return keys;
  };
}

function verifySignature(jwk: Jwk, alg: string, signingInput: string, signature: Buffer): boolean {
  const key = createPublicKey({ key: jwk as never, format: 'jwk' });
  if (alg === 'RS256') {
    return cryptoVerify('sha256', Buffer.from(signingInput), key, signature);
  }
  if (alg === 'ES256') {
    return cryptoVerify(
      'sha256',
      Buffer.from(signingInput),
      { key, dsaEncoding: 'ieee-p1363' },
      signature,
    );
  }
  if (alg === 'EdDSA') {
    return cryptoVerify(null, Buffer.from(signingInput), key, signature);
  }
  return false;
}

function clientFromClaims(claims: Record<string, unknown>): ResolvedClient | undefined {
  const raw = claims.client_id ?? claims.azp;
  if (typeof raw !== 'string' || raw.length === 0) return undefined;
  const scope = claims.scope;

  const grantType =
    typeof claims.sub === 'string'
      ? claims.sub === raw
        ? 'client_credentials'
        : 'authorization_code'
      : undefined;
  return {
    id: raw,
    ...(grantType ? { grantType } : {}),
    ...(typeof scope === 'string' ? { scopes: scope.split(/\s+/).filter(Boolean) } : {}),
    ...(typeof claims.jti === 'string' ? { tokenFingerprint: claims.jti } : {}),
    ...(typeof claims.iat === 'number' ? { tokenIssuedAt: claims.iat * 1000 } : {}),
    ...(typeof claims.exp === 'number' ? { tokenExpiresAt: claims.exp * 1000 } : {}),
  };
}

export function oidcIssuerResolver(options: OidcIssuerResolverOptions): PrincipalResolver {
  const fetchJwks = options.fetchJwks ?? defaultJwksFetcher(options.issuer);
  const tolerance = options.clockToleranceSec ?? 60;
  let cachedKeys: readonly Jwk[] | null = null;

  async function keysFor(kid: string | undefined): Promise<readonly Jwk[]> {
    if (cachedKeys !== null) {
      const hit = cachedKeys.filter((k) => kid === undefined || k.kid === kid);
      if (hit.length > 0) return hit;
    }
    cachedKeys = await fetchJwks();
    return cachedKeys.filter((k) => kid === undefined || k.kid === kid);
  }

  return {
    name: `oidc:${options.issuer}`,
    async resolve(evidence): Promise<PrincipalResolution> {
      const token = evidence.tokenCredential ?? bearerFromHeaders(evidence.headers);
      if (token === undefined) return { outcome: 'anonymous', reason: 'channel-not-handled' };

      const parts = token.split('.');
      if (parts.length !== 3) {
        return { outcome: 'anonymous', reason: 'channel-not-handled' };
      }
      let header: { alg?: string; kid?: string };
      let claims: Record<string, unknown>;
      try {
        header = JSON.parse(b64url(parts[0]).toString('utf8'));
        claims = JSON.parse(b64url(parts[1]).toString('utf8'));
      } catch {
        return { outcome: 'refused', reason: 'malformed-credential' };
      }

      if (claims.iss !== options.issuer) {
        return { outcome: 'anonymous', reason: 'channel-not-handled' };
      }

      const alg = header.alg ?? '';
      let candidates: readonly Jwk[];
      try {
        candidates = await keysFor(header.kid);
      } catch (err) {
        return {
          outcome: 'unavailable',
          reason: `jwks-fetch-failed: ${err instanceof Error ? err.message : String(err)}`,
        };
      }
      const signingInput = `${parts[0]}.${parts[1]}`;
      const signature = b64url(parts[2]);
      const verified = candidates.some((k) => {
        try {
          return verifySignature(k, alg, signingInput, signature);
        } catch {
          return false;
        }
      });
      if (!verified) return { outcome: 'refused', reason: 'unknown-credential' };

      const now = Math.floor(Date.now() / 1000);
      const exp = typeof claims.exp === 'number' ? claims.exp : 0;
      const nbf = typeof claims.nbf === 'number' ? claims.nbf : 0;
      if (exp !== 0 && now > exp + tolerance) {
        return { outcome: 'refused', reason: 'unknown-credential' };
      }
      if (nbf !== 0 && now < nbf - tolerance) {
        return { outcome: 'refused', reason: 'unknown-credential' };
      }
      const accepted = Array.isArray(options.audience) ? options.audience : [options.audience];
      const aud = claims.aud;
      const audOk = Array.isArray(aud)
        ? aud.some((a) => accepted.includes(a as string))
        : accepted.includes(aud as string);
      if (!audOk) return { outcome: 'refused', reason: 'unknown-credential' };

      const sub = typeof claims.sub === 'string' ? claims.sub : '';
      if (sub.length === 0) return { outcome: 'refused', reason: 'malformed-credential' };

      const name =
        typeof claims.name === 'string' && claims.name.length > 0
          ? claims.name
          : typeof claims.preferred_username === 'string'
            ? claims.preferred_username
            : undefined;
      const principal = await options.mapSubject({
        sub,
        email: typeof claims.email === 'string' ? claims.email : undefined,
        name,
      });
      if (principal === null) return { outcome: 'refused', reason: 'unknown-credential' };
      const client = clientFromClaims(claims);
      return {
        outcome: 'resolved',
        principal: {
          id: principal,
          displayEmail: typeof claims.email === 'string' ? claims.email : undefined,
          displayName: typeof claims.name === 'string' ? claims.name : undefined,
          source: `oidc:${options.issuer}`,
        },
        ...(client !== undefined ? { client } : {}),
      };
    },
  };
}
