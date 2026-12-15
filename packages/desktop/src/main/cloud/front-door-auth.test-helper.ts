import type {
  CloudCredentialStore,
  StoredCloudCredential,
} from '@inkeep/openknowledge-core/cloud-auth';
import {
  acceptEveryOrigin,
  createNativeAccountAuth as createFrontDoorAuth,
} from '@inkeep/openknowledge-core/cloud-auth';
import type { FederatedMcpPointer } from '@inkeep/openknowledge-core/server';
import { vi } from 'vitest';
import type { DesktopLogger } from '../desktop-logger.ts';

export const ORIGIN = 'https://worker.example.com';
export const RESOURCE = `${ORIGIN}/v1/mcp`;
export const ISSUER = 'https://control.inkeep.com/auth';
const NOW = 1_700_000_000_000;
const ACCOUNT_ID = 'usr_desktoptest01';

function idToken(claims: Record<string, unknown>): string {
  return `header.${Buffer.from(JSON.stringify(claims)).toString('base64url')}.signature`;
}

function json(body: unknown): Response {
  return new Response(JSON.stringify(body), { headers: { 'content-type': 'application/json' } });
}

const silent: DesktopLogger = { info: () => {}, warn: () => {}, error: () => {}, debug: () => {} };

export function memoryStore(): CloudCredentialStore & {
  entries: Map<string, StoredCloudCredential>;
} {
  const entries = new Map<string, StoredCloudCredential>();
  return {
    entries,
    backend: () => Promise.resolve('keyring'),
    read: (issuer, url) => Promise.resolve(entries.get(`${issuer}|${url}`) ?? null),
    write: (issuer, url, record) => {
      entries.set(`${issuer}|${url}`, record);
      return Promise.resolve('durable' as const);
    },
    clear: (issuer, url) => {
      entries.delete(`${issuer}|${url}`);
      return Promise.resolve();
    },
    list: () =>
      Promise.resolve(
        [...entries.keys()].map((key) => ({
          issuer: key.slice(0, key.indexOf('|')),
          projectUrl: key.slice(key.indexOf('|') + 1),
        })),
      ),
  };
}

export function harness(
  store = memoryStore(),
  refresh: 'ok' | 'invalid_grant' | 'unavailable' = 'ok',
  revoke: 'ok' | 'down' = 'ok',
  overrides: Partial<Parameters<typeof createFrontDoorAuth>[0]> = {},
  scopesSupported?: readonly string[],
) {
  const now = overrides.now ?? (() => NOW);
  const tokenForms: URLSearchParams[] = [];
  const revokeForms: URLSearchParams[] = [];
  const fetchImpl = vi.fn((url: string, init?: RequestInit) => {
    if (url === `${ORIGIN}/.well-known/oauth-protected-resource/mcp`)
      return Promise.resolve(json({ resource: `${ORIGIN}/mcp`, authorization_servers: [ISSUER] }));
    if (url === `${ISSUER}/.well-known/openid-configuration`)
      return Promise.resolve(
        json({
          issuer: ISSUER,
          authorization_endpoint: `${ISSUER}/oauth2/authorize`,
          token_endpoint: `${ISSUER}/oauth2/token`,
          revocation_endpoint: `${ISSUER}/oauth2/revoke`,
          code_challenge_methods_supported: ['S256'],
          authorization_response_iss_parameter_supported: true,
          ...(scopesSupported ? { scopes_supported: scopesSupported } : {}),
        }),
      );
    if (url === `${ISSUER}/oauth2/revoke`) {
      revokeForms.push(new URLSearchParams(String(init?.body ?? '')));
      return Promise.resolve(new Response(null, { status: revoke === 'ok' ? 200 : 503 }));
    }
    if (url === `${ISSUER}/oauth2/token`) {
      const form = new URLSearchParams(String(init?.body ?? ''));
      tokenForms.push(form);
      if (form.get('grant_type') === 'refresh_token' && refresh !== 'ok')
        return Promise.resolve(
          refresh === 'invalid_grant'
            ? new Response(JSON.stringify({ error: 'invalid_grant' }), {
                status: 400,
                headers: { 'content-type': 'application/json' },
              })
            : new Response('down', { status: 503 }),
        );
      const authorize = openExternal.mock.calls.at(-1)?.[0];
      return Promise.resolve(
        json({
          access_token: `at-${tokenForms.length}`,
          refresh_token: `rt-${tokenForms.length}`,
          expires_in: 600,
          id_token: idToken({
            iss: ISSUER,
            aud: form.get('client_id'),
            exp: Math.floor(now() / 1000) + 3600,
            sub: ACCOUNT_ID,
            nonce: authorize ? new URL(authorize).searchParams.get('nonce') : undefined,
          }),
        }),
      );
    }
    return Promise.resolve(new Response('unexpected', { status: 500 }));
  });
  const openExternal = vi.fn((_url: string) => Promise.resolve());
  const pointers: FederatedMcpPointer[] = [];
  const forgotten: string[] = [];
  const timers: { fn: () => void; ms: number }[] = [];
  const auth = createFrontDoorAuth({
    logger: silent,
    store,
    keyringService: 'openknowledge-cloud-host',
    acceptsOrigin: acceptEveryOrigin,
    openExternal,
    publishPointer: (pointer) => pointers.push(pointer),
    forgetPointer: (resource) => forgotten.push(resource),
    fetchImpl,
    env: { OK_CLOUD_ORIGIN: ORIGIN, OK_CLOUD_ISSUER: ISSUER },
    now,
    setTimer: (fn, ms) => {
      timers.push({ fn, ms });
      return timers.length;
    },
    clearTimer: () => {},
    startLoopback: () =>
      Promise.resolve({
        port: 51234,
        redirectUri: 'http://127.0.0.1:51234/callback',
        waitForCode: () => Promise.resolve('code-1'),
        close: () => {},
      }),
    ...overrides,
  });
  return {
    auth,
    store,
    tokenForms,
    revokeForms,
    openExternal,
    pointers,
    forgotten,
    timers,
    fetchImpl,
  };
}
