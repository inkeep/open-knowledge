import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createCloudTokenProvider } from '@inkeep/openknowledge-core/cloud-auth';
import { requestCloudTokenResult } from '@inkeep/openknowledge-core/cloud-token-client';
import {
  type FederatedMcpPointer,
  readFederatedMcpPointer,
  serveCloudTokens,
  writeFederatedMcpPointer,
} from '@inkeep/openknowledge-core/server';
import { afterEach, expect, test, vi } from 'vitest';
import { harness, ISSUER, memoryStore, ORIGIN, RESOURCE } from './front-door-auth.test-helper.ts';

const cleanups: (() => Promise<unknown>)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

async function serving(h: ReturnType<typeof harness>, pointer?: FederatedMcpPointer) {
  const home = await mkdtemp(join(tmpdir(), 'ok-aw-'));
  cleanups.push(() => rm(home, { recursive: true, force: true }));
  cleanups.push(async () => h.auth.close());
  if (pointer) writeFederatedMcpPointer(home, pointer);
  const server = await serveCloudTokens(
    home,
    createCloudTokenProvider(h.auth, {
      readPointer: () => readFederatedMcpPointer(home),
    }),
  );
  cleanups.push(() => new Promise((resolve) => server.close(resolve)));
  return home;
}

test('real account provider -> socket -> typed client preserves the auth failure distinction', async () => {
  const first = harness();
  await first.auth.ensure(ORIGIN, { interactive: true });
  const live = await serving(first);
  expect(await requestCloudTokenResult(live, RESOURCE)).toMatchObject({
    kind: 'token',
    token: 'at-1',
  });
  for (const [refresh, expected] of [
    ['unavailable', 'renewal-failed'],
    ['invalid_grant', 'signed-out'],
  ] as const) {
    const h = harness(first.store, refresh);
    expect(await requestCloudTokenResult(await serving(h), RESOURCE)).toEqual({ kind: expected });
    expect(h.openExternal).not.toHaveBeenCalled();
  }
  const absent = harness();
  expect(await requestCloudTokenResult(await serving(absent), RESOURCE)).toEqual({
    kind: 'signed-out',
  });
});

test.each(['not-a-url', `${RESOURCE}?token=synthetic-secret`, `${ORIGIN}/projects`, 'file:///mcp'])(
  'rejects unsupported resource without authentication: %s',
  async (resource) => {
    const h = harness();
    const provider = createCloudTokenProvider(h.auth);
    expect(await provider(resource)).toEqual({ kind: 'bad-request' });
    expect(h.fetchImpl).not.toHaveBeenCalled();
  },
);

test('projects only the access token and expiry and never forwards raw provider exceptions', async () => {
  const token = {
    accessToken: 'synthetic-access',
    expiresAt: 42,
    clientId: 'client',
    issuer: ISSUER,
    refreshToken: 'synthetic-refresh',
    projectToken: 'synthetic-project',
  };
  expect(
    await createCloudTokenProvider({ accountTokenResult: async () => ({ kind: 'token', token }) })(
      RESOURCE,
    ),
  ).toEqual({ kind: 'token', token: { token: 'synthetic-access', expiresAt: 42 } });
  expect(
    await createCloudTokenProvider({
      accountTokenResult: async () => {
        throw new Error('synthetic-secret');
      },
    })(RESOURCE),
  ).toEqual({ kind: 'unavailable' });
});

test('provider timeout leaves shared renewal alive for another waiter and does not open a browser', async () => {
  const seeded = harness();
  await seeded.auth.ensure(ORIGIN, { interactive: true });
  const { promise: held, resolve: release } = Promise.withResolvers<void>();
  const fetchImpl = vi.fn(async (url: string, init?: RequestInit) => {
    if (url === `${ISSUER}/oauth2/token`) await held;
    return seeded.fetchImpl(url, init);
  });
  const h = harness(seeded.store, 'ok', 'ok', { fetchImpl });
  cleanups.push(async () => h.auth.close());
  expect(await h.auth.accountTokenResult(ORIGIN, { timeoutMs: 20 })).toEqual({ kind: 'timeout' });
  const next = h.auth.accountTokenResult(ORIGIN, { timeoutMs: 1000 });
  release();
  expect((await next).kind).toBe('token');
  expect(fetchImpl.mock.calls.filter(([url]) => url === `${ISSUER}/oauth2/token`)).toHaveLength(1);
  expect(h.openExternal).not.toHaveBeenCalled();
});

test('store failures remain unavailable and untrusted issuers require sign-in without leaking diagnostics', async () => {
  const store = memoryStore();
  const canary = 'synthetic-failure-secret';
  store.read = async () => {
    throw new Error(canary);
  };
  const logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() };
  const h = harness(store, 'ok', 'ok', { logger });
  expect(await requestCloudTokenResult(await serving(h), RESOURCE)).toEqual({
    kind: 'unavailable',
  });
  expect(
    JSON.stringify([
      logger.info.mock.calls,
      logger.warn.mock.calls,
      logger.error.mock.calls,
      logger.debug.mock.calls,
    ]),
  ).not.toContain(canary);
  const foreignIssuer = 'https://foreign.example/auth';
  const untrusted = harness(memoryStore(), 'ok', 'ok', {
    logger,
    env: {},
    fetchImpl: async (url) =>
      new Response(
        JSON.stringify(
          url === `${ORIGIN}/.well-known/oauth-protected-resource/mcp`
            ? { resource: `${ORIGIN}/mcp`, authorization_servers: [foreignIssuer] }
            : {
                issuer: foreignIssuer,
                authorization_endpoint: `${foreignIssuer}/oauth2/authorize`,
                token_endpoint: `${foreignIssuer}/oauth2/token`,
                code_challenge_methods_supported: ['S256'],
              },
        ),
        { headers: { 'content-type': 'application/json' } },
      ),
  });
  expect((await untrusted.auth.accountTokenResult(ORIGIN)).kind).toBe('signed-out');
  expect(logger.warn).toHaveBeenCalledWith(
    { resource: RESOURCE, issuer: foreignIssuer },
    'cloud.front-door.issuer-untrusted',
  );
});

test('a real provider deadline survives the wire as timeout before the client budget', async () => {
  const h = harness(memoryStore(), 'ok', 'ok', { fetchImpl: () => new Promise(() => {}) });
  const home = await mkdtemp(join(tmpdir(), 'ok-at-'));
  cleanups.push(() => rm(home, { recursive: true, force: true }));
  const server = await serveCloudTokens(
    home,
    createCloudTokenProvider({
      accountTokenResult: (origin) => h.auth.accountTokenResult(origin, { timeoutMs: 20 }),
    }),
    { timeoutMs: 200 },
  );
  cleanups.push(() => new Promise((resolve) => server.close(resolve)));
  expect(await requestCloudTokenResult(home, RESOURCE, { timeoutMs: 1000 })).toEqual({
    kind: 'timeout',
  });
});

const API_RESOURCE = 'https://cp.preview.inkeep.com/v1';
const pointer: FederatedMcpPointer = {
  resource: RESOURCE,
  issuer: ISSUER,
  keyringService: 'openknowledge-cloud-host',
};

test('API and native MCP return the same credential over the real socket', async () => {
  const h = harness();
  await h.auth.ensure(ORIGIN, { interactive: true });
  const home = await serving(h, pointer);
  const api = await requestCloudTokenResult(home, API_RESOURCE);
  expect(api).toEqual({
    kind: 'token',
    token: 'at-1',
    expiresAt: 1_700_000_600_000,
    accountId: 'usr_desktoptest01',
  });
  expect(await requestCloudTokenResult(home, RESOURCE)).toEqual({
    kind: 'token',
    token: 'at-1',
    expiresAt: 1_700_000_600_000,
    accountId: 'usr_desktoptest01',
  });
  expect(await requestCloudTokenResult(home, API_RESOURCE)).toEqual(api);
  expect(h.tokenForms).toHaveLength(1);
  await h.auth.signOut(ORIGIN);
  expect(await requestCloudTokenResult(home, API_RESOURCE)).toEqual({ kind: 'signed-out' });
  expect(h.openExternal).toHaveBeenCalledTimes(1);
});

test.each([
  ['unavailable', 'renewal-failed'],
  ['invalid_grant', 'signed-out'],
] as const)(
  'API requests preserve %s renewal as %s before attempting exchange',
  async (refresh, kind) => {
    const first = harness();
    await first.auth.ensure(ORIGIN, { interactive: true });
    const h = harness(first.store, refresh);
    expect(await requestCloudTokenResult(await serving(h, pointer), API_RESOURCE)).toEqual({
      kind,
    });
    expect(h.tokenForms).toHaveLength(1);
    expect(h.tokenForms[0]?.get('grant_type')).toBe('refresh_token');
    expect(h.openExternal).not.toHaveBeenCalled();
  },
);

test.each([
  `${API_RESOURCE}/`,
  `${API_RESOURCE}?token=synthetic-secret`,
  `${API_RESOURCE}#fragment`,
  'https://foreign.example/v1',
  'https://cp.preview.inkeep.com:444/v1',
  'https://user:secret@cp.preview.inkeep.com/v1',
  'http://cp.preview.inkeep.com/v1',
  'file:///v1',
])('API resource matching rejects %s before authentication', async (resource) => {
  const h = harness();
  expect(await requestCloudTokenResult(await serving(h, pointer), resource)).toEqual({
    kind: 'bad-request',
  });
  expect(h.fetchImpl).not.toHaveBeenCalled();
  expect(h.openExternal).not.toHaveBeenCalled();
});

test('an API request with no saved pointer stays signed out without discovery', async () => {
  const h = harness();
  expect(await requestCloudTokenResult(await serving(h), API_RESOURCE)).toEqual({
    kind: 'signed-out',
  });
  expect(h.fetchImpl).not.toHaveBeenCalled();
  expect(h.openExternal).not.toHaveBeenCalled();
});

test('a stale pointer cannot send a different issuer account token to exchange', async () => {
  const h = harness();
  await h.auth.ensure(ORIGIN, { interactive: true });
  const home = await serving(h, { ...pointer, issuer: 'https://old-issuer.example/auth' });
  expect(await requestCloudTokenResult(home, 'https://old-issuer.example/v1')).toEqual({
    kind: 'unavailable',
  });
  expect(h.tokenForms).toHaveLength(1);
});
