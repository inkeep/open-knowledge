import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import {
  acceptEveryOrigin,
  accountTokenOrThrow,
  type CloudCredentialStore,
  createCloudCredentialStore,
  createNativeAccountAuth as createFrontDoorAuth,
  type StoredCloudCredential,
} from '@inkeep/openknowledge-core/cloud-auth';
import type { FederatedMcpPointer } from '@inkeep/openknowledge-core/server';
import { Project, SyntaxKind } from 'ts-morph';
import { describe, expect, it, vi } from 'vitest';
import type { DesktopLogger } from '../desktop-logger.ts';
import { createTerminalQuitDrain } from '../terminal-quit-drain.ts';

const ORIGIN = 'https://worker.example.com';
const RESOURCE = `${ORIGIN}/v1/mcp`;
const ISSUER = 'https://cp.preview.inkeep.com/auth';
const NOW = 1_700_000_000_000;
const ACCOUNT_ID = 'usr_desktoptest01';

function idToken(claims: Record<string, unknown>): string {
  return `header.${Buffer.from(JSON.stringify(claims)).toString('base64url')}.signature`;
}

function json(body: unknown): Response {
  return new Response(JSON.stringify(body), { headers: { 'content-type': 'application/json' } });
}

const silent: DesktopLogger = { info: () => {}, warn: () => {}, error: () => {}, debug: () => {} };

function memoryStore(): CloudCredentialStore & { entries: Map<string, StoredCloudCredential> } {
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

function keyringNeverLoaded(): CloudCredentialStore {
  return createCloudCredentialStore({
    logger: silent,
    env: {},
    loadKeyring: () => Promise.reject(new Error('no secret service')),
  });
}

function harness(
  store = memoryStore(),
  refresh: 'ok' | 'invalid_grant' | 'unavailable' = 'ok',
  revoke: 'ok' | 'down' = 'ok',
  scopesSupported?: readonly string[],
  logger: DesktopLogger = silent,
) {
  const tokenForms: URLSearchParams[] = [];
  const revokeForms: URLSearchParams[] = [];
  const rotated = new Set<string>();
  const replays: string[] = [];
  const refused = () =>
    new Response(JSON.stringify({ error: 'invalid_grant' }), {
      status: 400,
      headers: { 'content-type': 'application/json' },
    });
  const settleToken = (form: URLSearchParams, respond: () => Response): Response => {
    if (form.get('grant_type') !== 'refresh_token') return respond();
    const presented = form.get('refresh_token') ?? '';
    if (rotated.has(presented)) replays.push(presented);
    if (replays.length > 0) return refused();
    const response = respond();
    if (response.ok) rotated.add(presented);
    return response;
  };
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
      const form = new URLSearchParams(String(init?.body ?? ''));
      revokeForms.push(form);
      const token = form.get('token') ?? '';
      if (rotated.has(token)) {
        replays.push(token);
        return Promise.resolve(new Response(null, { status: 400 }));
      }
      return Promise.resolve(new Response(null, { status: revoke === 'ok' ? 200 : 503 }));
    }
    if (url === `${ISSUER}/oauth2/token`) {
      const form = new URLSearchParams(String(init?.body ?? ''));
      tokenForms.push(form);
      return Promise.resolve(
        settleToken(form, () => {
          if (form.get('grant_type') === 'refresh_token' && refresh !== 'ok')
            return refresh === 'invalid_grant' ? refused() : new Response('down', { status: 503 });
          return json({
            access_token: `at-${tokenForms.length}`,
            refresh_token: `rt-${tokenForms.length}`,
            expires_in: 600,
            id_token: issuedIdToken(form.get('client_id')),
          });
        }),
      );
    }
    return Promise.resolve(new Response('unexpected', { status: 500 }));
  });
  const openExternal = vi.fn((_url: string) => Promise.resolve());
  const issuedIdToken = (clientId: string | null) => {
    const authorize = openExternal.mock.calls.at(-1)?.[0];
    return idToken({
      iss: ISSUER,
      aud: clientId,
      exp: Math.floor(clock / 1000) + 3600,
      sub: ACCOUNT_ID,
      nonce: authorize ? new URL(authorize).searchParams.get('nonce') : undefined,
    });
  };
  const pointers: FederatedMcpPointer[] = [];
  const forgotten: string[] = [];
  const timers: { fn: () => void; ms: number }[] = [];
  const activeTimers = new Set<unknown>();
  let clock = NOW;
  let pointer: FederatedMcpPointer | null = null;
  const closeLoopback = vi.fn();
  const startLoopback = vi.fn(() =>
    Promise.resolve({
      port: 51234,
      redirectUri: 'http://127.0.0.1:51234/callback',
      waitForCode: () => Promise.resolve('code-1'),
      close: closeLoopback,
    }),
  );
  const auth = createFrontDoorAuth({
    logger,
    acceptsOrigin: acceptEveryOrigin,
    store,
    keyringService: 'openknowledge-cloud-host',
    openExternal,
    publishPointer: (value) => {
      pointer = value;
      pointers.push(value);
    },
    forgetPointer: (resource) => {
      pointer = null;
      forgotten.push(resource);
    },
    fetchImpl,
    env: {},
    now: () => clock,
    setTimer: (fn, ms) => {
      const timer = {
        fn: () => {
          activeTimers.delete(timer);
          fn();
        },
        ms,
      };
      timers.push(timer);
      activeTimers.add(timer);
      return timer;
    },
    clearTimer: (handle) => {
      activeTimers.delete(handle);
    },
    startLoopback,
  });
  return {
    auth,
    store,
    tokenForms,
    revokeForms,
    replays,
    settleToken,
    openExternal,
    pointers,
    forgotten,
    timers,
    fetchImpl,
    activeTimers,
    startLoopback,
    closeLoopback,
    pointer: () => pointer,
    idToken: () => issuedIdToken('ok-desktop'),
    advance: (ms: number) => {
      clock += ms;
    },
  };
}

function holdRequest(h: ReturnType<typeof harness>, endpoint = `${ISSUER}/oauth2/token`) {
  const started = Promise.withResolvers<void>();
  const response = Promise.withResolvers<Response>();
  const fetch = h.fetchImpl.getMockImplementation();
  let held = false;
  h.fetchImpl.mockImplementation((url, init) => {
    if (url === endpoint && !held) {
      held = true;
      started.resolve();
      if (url !== `${ISSUER}/oauth2/token`) return response.promise;
      const form = new URLSearchParams(String(init?.body ?? ''));
      h.tokenForms.push(form);
      return response.promise.then((res) => h.settleToken(form, () => res));
    }
    if (!fetch) throw new Error('Missing test fetch');
    return fetch(url, init);
  });
  return { started: started.promise, response };
}

function holdWrite(store: ReturnType<typeof memoryStore>) {
  const started = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const write = store.write;
  store.write = async (issuer, resource, record) => {
    store.write = write;
    started.resolve();
    await release.promise;
    return write(issuer, resource, record);
  };
  return { started: started.promise, release };
}

const drain = () => new Promise<void>((resolve) => setImmediate(resolve));

describe('front-door sign-in', () => {
  it('signs in once for the front-door resource, stores it and publishes the pointer', async () => {
    const h = harness();
    expect(await h.auth.ensure(ORIGIN, { interactive: true })).toBe(true);
    expect(h.openExternal).toHaveBeenCalledTimes(1);
    const authorize = new URL(h.openExternal.mock.calls[0]?.[0] ?? '');
    expect(authorize.searchParams.get('resource')).toBe('https://cp.preview.inkeep.com/v1');
    expect(h.tokenForms[0]?.get('grant_type')).toBe('authorization_code');
    expect(h.tokenForms[0]?.get('resource')).toBe('https://cp.preview.inkeep.com/v1');
    expect(h.store.entries.get(`${ISSUER}|${RESOURCE}`)).toMatchObject({
      clientId: 'ok-desktop',
      refreshToken: 'rt-1',
      accessToken: { token: 'at-1', expiresAt: NOW + 600_000 },
      session: null,
    });
    expect(h.pointers).toEqual([
      { resource: RESOURCE, issuer: ISSUER, keyringService: 'openknowledge-cloud-host' },
    ]);
    expect(h.timers[0]?.ms).toBe(540_000);
  });

  it('renews on its timer with the stored refresh token', async () => {
    const h = harness();
    await h.auth.ensure(ORIGIN, { interactive: true });
    h.timers[0]?.fn();
    await vi.waitFor(() => expect(h.tokenForms).toHaveLength(2));
    expect(h.tokenForms[1]?.get('grant_type')).toBe('refresh_token');
    expect(h.tokenForms[1]?.get('refresh_token')).toBe('rt-1');
    await vi.waitFor(() =>
      expect(h.store.entries.get(`${ISSUER}|${RESOURCE}`)?.accessToken?.token).toBe('at-2'),
    );
  });

  it('stops renewing once the refresh token is refused, and keeps retrying a transient failure', async () => {
    const refused = harness(memoryStore(), 'invalid_grant');
    await refused.auth.ensure(ORIGIN, { interactive: true });
    refused.timers[0]?.fn();
    await vi.waitFor(() => expect(refused.tokenForms).toHaveLength(2));
    await vi.waitFor(() => expect(refused.forgotten).toEqual([RESOURCE]));
    expect(refused.timers).toHaveLength(1);
    expect(refused.store.entries.has(`${ISSUER}|${RESOURCE}`)).toBe(false);

    const down = harness(memoryStore(), 'unavailable');
    await down.auth.ensure(ORIGIN, { interactive: true });
    down.timers[0]?.fn();
    await vi.waitFor(() => expect(down.timers).toHaveLength(2));
  });

  it('resumes from a stored login without opening a browser', async () => {
    const first = harness();
    await first.auth.ensure(ORIGIN, { interactive: true });
    const second = harness(first.store);
    expect(await second.auth.ensure(ORIGIN, { interactive: false })).toBe(true);
    expect(second.openExternal).not.toHaveBeenCalled();
    expect(second.tokenForms[0]?.get('grant_type')).toBe('refresh_token');
  });

  it('a refused stored refresh signs agents out, then an interactive request signs in again', async () => {
    const first = harness();
    await first.auth.ensure(ORIGIN, { interactive: true });
    const second = harness(first.store, 'invalid_grant');
    expect(await second.auth.ensure(ORIGIN, { interactive: false })).toBe(false);
    expect(second.forgotten).toEqual([RESOURCE]);
    expect(second.store.entries.has(`${ISSUER}|${RESOURCE}`)).toBe(false);
    expect(await second.auth.ensure(ORIGIN, { interactive: true })).toBe(true);
    expect(second.openExternal).toHaveBeenCalledTimes(1);
  });

  it.each([true, false])(
    'logs a refused stored refresh as a sign-out only while the attempt is current: %s',
    async (current) => {
      const first = harness();
      await first.auth.ensure(ORIGIN, { interactive: true });
      const warn = vi.fn();
      const second = harness(first.store, 'invalid_grant', 'ok', undefined, { ...silent, warn });
      const held = holdRequest(second);
      const controller = new AbortController();
      const pending = second.auth
        .ensure(ORIGIN, { interactive: false, signal: controller.signal })
        .catch((err: unknown) => err);
      await held.started;
      if (!current) controller.abort();
      held.response.resolve(
        new Response(JSON.stringify({ error: 'invalid_grant' }), {
          status: 400,
          headers: { 'content-type': 'application/json' },
        }),
      );
      if (current) expect(await pending).toBe(false);
      else expect(await pending).toMatchObject({ code: 'sign-in-cancelled' });
      await drain();
      const signedOut = warn.mock.calls.filter(
        ([, event]) => event === 'cloud.front-door.signed-out',
      );
      expect(signedOut).toEqual(
        current
          ? [[{ resource: RESOURCE, code: 'refresh-token-invalid' }, 'cloud.front-door.signed-out']]
          : [],
      );
    },
  );

  it('never opens a browser when not interactive and nothing is stored', async () => {
    const h = harness();
    expect(await h.auth.ensure(ORIGIN, { interactive: false })).toBe(false);
    expect(h.openExternal).not.toHaveBeenCalled();
    expect(h.pointers).toEqual([]);
  });
});

describe('whether the account is signed in', () => {
  it('reports a live sign-in, and a refused or missing one as signed out', async () => {
    const first = harness();
    await first.auth.ensure(ORIGIN, { interactive: true });
    expect(await first.auth.accountStatus(ORIGIN)).toBe('signed-in');
    expect(await harness(first.store, 'invalid_grant').auth.accountStatus(ORIGIN)).toBe(
      'signed-out',
    );
    expect(await harness().auth.accountStatus(ORIGIN)).toBe('signed-out');
  });

  it('reports a stored sign-in the server could not renew as unknown, and keeps it', async () => {
    const first = harness();
    await first.auth.ensure(ORIGIN, { interactive: true });
    const warnings: string[] = [];
    const offline = harness(first.store, 'unavailable', 'ok', undefined, {
      ...silent,
      warn: (_data, message) => warnings.push(message),
    });
    expect(await offline.auth.accountStatus(ORIGIN)).toBe('unknown');
    expect(offline.store.entries.has(`${ISSUER}|${RESOURCE}`)).toBe(true);
    expect(warnings).toContain('cloud.front-door.stored-refresh-failed');
  });

  it('reports an account that never signed in as signed out when Cloud cannot be reached', async () => {
    const h = harness();
    h.fetchImpl.mockImplementation(() => Promise.reject(new TypeError('fetch failed')));
    expect(await h.auth.accountStatus(ORIGIN)).toBe('signed-out');
  });

  it('reports signed out when the keyring cannot be loaded', async () => {
    const warnings: string[] = [];
    const h = harness(keyringNeverLoaded(), 'ok', 'ok', undefined, {
      ...silent,
      warn: (_data, message) => warnings.push(message),
    });
    expect(await h.auth.accountStatus(ORIGIN)).toBe('signed-out');
    expect(warnings).toContain('cloud.front-door.status-store-unreadable');
    const offline = harness(keyringNeverLoaded());
    offline.fetchImpl.mockImplementation(() => Promise.reject(new TypeError('fetch failed')));
    expect(await offline.auth.accountStatus(ORIGIN)).toBe('signed-out');
  });

  it('reports a saved sign-in the keyring cannot read right now as unknown, and keeps it', async () => {
    const first = harness();
    await first.auth.ensure(ORIGIN, { interactive: true });
    const warnings: string[] = [];
    const locked = harness(
      { ...first.store, read: () => Promise.reject(new Error('keychain locked')) },
      'ok',
      'ok',
      undefined,
      { ...silent, warn: (_data, message) => warnings.push(message) },
    );
    expect(await locked.auth.accountStatus(ORIGIN)).toBe('unknown');
    expect(first.store.entries.has(`${ISSUER}|${RESOURCE}`)).toBe(true);
    expect(warnings).toContain('cloud.front-door.status-store-unreadable');
  });

  it('reports a sign-in from this launch as unknown when neither Cloud nor the keyring answers', async () => {
    const h = harness();
    await h.auth.ensure(ORIGIN, { interactive: true });
    h.advance(3_600_000);
    h.fetchImpl.mockImplementation(() => Promise.reject(new TypeError('fetch failed')));
    const unavailable = keyringNeverLoaded();
    h.store.read = (issuer, url) => unavailable.read(issuer, url);
    h.store.list = () => unavailable.list();
    expect(await h.auth.accountStatus(ORIGIN)).toBe('unknown');
  });

  it('reports a stored sign-in as unknown when Cloud cannot be reached at all, and keeps it', async () => {
    const first = harness();
    await first.auth.ensure(ORIGIN, { interactive: true });
    const offline = harness(first.store);
    offline.fetchImpl.mockImplementation(() => Promise.reject(new TypeError('fetch failed')));
    expect(await offline.auth.accountStatus(ORIGIN)).toBe('unknown');
    expect(offline.store.entries.has(`${ISSUER}|${RESOURCE}`)).toBe(true);
  });

  it('reports a sign-out still waiting on the server as signed out when Cloud cannot be reached', async () => {
    const first = harness(memoryStore(), 'ok', 'down');
    await first.auth.ensure(ORIGIN, { interactive: true });
    await first.auth.signOut(ORIGIN).catch(() => {});
    expect(first.store.entries.get(`${ISSUER}|${RESOURCE}`)?.pendingRevocation).toBeTruthy();
    const offline = harness(first.store);
    offline.fetchImpl.mockImplementation(() => Promise.reject(new TypeError('fetch failed')));
    expect(await offline.auth.accountStatus(ORIGIN)).toBe('signed-out');
  });
});

describe('the account token behind one sign-in', () => {
  it('revokes the rotated token without restoring or publishing it when logout overtakes a refresh', async () => {
    const h = harness();
    await h.auth.ensure(ORIGIN, { interactive: true });
    const held = holdRequest(h);
    h.timers[0]?.fn();
    await held.started;
    const logout = h.auth.signOut(ORIGIN);
    held.response.resolve(
      json({ access_token: 'late-at', refresh_token: 'late-rt', expires_in: 600 }),
    );
    await logout;
    await drain();
    expect(h.revokeForms.map((form) => form.get('token'))).toEqual(['late-rt']);
    expect(h.replays).toEqual([]);
    expect(h.store.entries.size).toBe(0);
    expect(h.pointers).toHaveLength(1);
    expect(h.timers).toHaveLength(1);
    expect(
      await h.auth.apiToken(ORIGIN, { interactive: false }).then(accountTokenOrThrow),
    ).toBeNull();
  });

  it('hands out the live token without renewing it again', async () => {
    const h = harness();
    await h.auth.ensure(ORIGIN, { interactive: true });
    const token = await h.auth.apiToken(ORIGIN, { interactive: false }).then(accountTokenOrThrow);
    expect(token).toEqual({
      accessToken: 'at-1',
      expiresAt: NOW + 600_000,
      clientId: 'ok-desktop',
      issuer: ISSUER,
      accountId: 'usr_desktoptest01',
    });
    expect(h.tokenForms).toHaveLength(1);
  });

  it('never opens a browser for a quiet request, and does when asked to', async () => {
    const h = harness();
    expect(
      await h.auth.apiToken(ORIGIN, { interactive: false }).then(accountTokenOrThrow),
    ).toBeNull();
    expect(h.openExternal).not.toHaveBeenCalled();
    expect(
      (await h.auth.apiToken(ORIGIN, { interactive: true }).then(accountTokenOrThrow))?.accessToken,
    ).toBe('at-1');
    expect(h.openExternal).toHaveBeenCalledTimes(1);
  });

  it('signing out forgets the token, the stored sign-in and the pointer', async () => {
    const h = harness();
    await h.auth.ensure(ORIGIN, { interactive: true });
    await h.auth.signOut(ORIGIN);
    expect(h.store.entries.size).toBe(0);
    expect(h.forgotten).toEqual([RESOURCE]);
    expect(
      await h.auth.apiToken(ORIGIN, { interactive: false }).then(accountTokenOrThrow),
    ).toBeNull();
  });

  it('signing out revokes the refresh token on the server', async () => {
    const h = harness();
    await h.auth.ensure(ORIGIN, { interactive: true });
    await h.auth.signOut(ORIGIN);
    expect(h.revokeForms).toHaveLength(1);
    expect(h.revokeForms[0]?.get('token')).toBe('rt-1');
    expect(h.revokeForms[0]?.get('token_type_hint')).toBe('refresh_token');
    expect(h.revokeForms[0]?.get('client_id')).toBe('ok-desktop');
  });

  it('revokes a stored sign-in that this run never loaded', async () => {
    const store = memoryStore();
    await harness(store).auth.ensure(ORIGIN, { interactive: true });
    const h = harness(store);
    await h.auth.signOut(ORIGIN);
    expect(h.revokeForms[0]?.get('token')).toBe('rt-1');
    expect(store.entries.size).toBe(0);
  });

  it('still signs out locally when the server cannot revoke, and says so', async () => {
    const h = harness(memoryStore(), 'ok', 'down');
    await h.auth.ensure(ORIGIN, { interactive: true });
    await expect(h.auth.signOut(ORIGIN)).resolves.toBe('pending');
    expect(h.store.entries.get(`${ISSUER}|${RESOURCE}`)).toMatchObject({
      pendingRevocation: { endpoint: `${ISSUER}/oauth2/revoke` },
      accessToken: null,
      session: null,
    });
    await expect(h.auth.apiToken(ORIGIN, { interactive: false })).resolves.toEqual({
      kind: 'renewal-failed',
    });
    const restarted = harness(h.store);
    expect(
      await restarted.auth.apiToken(ORIGIN, { interactive: false }).then(accountTokenOrThrow),
    ).toBeNull();
    expect(restarted.revokeForms[0]?.get('token')).toBe('rt-1');
    expect(restarted.tokenForms).toHaveLength(0);
    expect(h.store.entries.size).toBe(0);
    expect(h.forgotten).toEqual([RESOURCE]);
  });
});

const API_SCOPES = [
  'account:read',
  'account:write',
  'projects:read',
  'projects:write',
  'members:read',
];

describe('API scopes and the /v1 token', () => {
  it('asks for sign-in scopes only from an issuer that advertises no API scopes', async () => {
    const h = harness();
    await h.auth.ensure(ORIGIN, { interactive: true });
    const authorize = new URL(h.openExternal.mock.calls[0]?.[0] ?? '');
    expect(authorize.searchParams.get('scope')).toBe('openid profile email offline_access');
  });

  it('ignores obsolete custom permission scopes advertised by an older issuer', async () => {
    const h = harness(memoryStore(), 'ok', 'ok', ['openid', ...API_SCOPES, 'unrelated:scope']);
    await h.auth.ensure(ORIGIN, { interactive: true });
    const authorize = new URL(h.openExternal.mock.calls[0]?.[0] ?? '');
    expect(authorize.searchParams.get('scope')).toBe('openid profile email offline_access');
  });

  it('reuses the directly issued API credential without token exchange and forgets it on sign-out', async () => {
    const h = harness();
    await h.auth.ensure(ORIGIN, { interactive: true });
    const api = await h.auth.apiToken(ORIGIN, { interactive: false }).then(accountTokenOrThrow);
    expect(api).toMatchObject({ accessToken: 'at-1', clientId: 'ok-desktop', issuer: ISSUER });
    expect(h.tokenForms[0]?.get('resource')).toBe('https://cp.preview.inkeep.com/v1');
    expect(await h.auth.apiToken(ORIGIN, { interactive: false }).then(accountTokenOrThrow)).toBe(
      api,
    );
    expect(h.tokenForms).toHaveLength(1);
    await h.auth.signOut(ORIGIN);
    expect(
      await h.auth.apiToken(ORIGIN, { interactive: false }).then(accountTokenOrThrow),
    ).toBeNull();
  });

  it('hands out no /v1 token before anyone has signed in', async () => {
    const h = harness();
    expect(
      await h.auth.apiToken(ORIGIN, { interactive: false }).then(accountTokenOrThrow),
    ).toBeNull();
    expect(h.tokenForms).toHaveLength(0);
  });
});

describe('account auth interleavings', () => {
  it('does no work for a waiter that was already cancelled', async () => {
    const h = harness();
    await expect(
      h.auth.ensure(ORIGIN, { interactive: true, signal: AbortSignal.abort() }),
    ).rejects.toMatchObject({ code: 'sign-in-cancelled' });
    expect(h.fetchImpl).not.toHaveBeenCalled();
    expect(h.openExternal).not.toHaveBeenCalled();
    expect(h.store.entries.size).toBe(0);
    expect(h.pointers).toEqual([]);
    expect(h.timers).toEqual([]);
  });

  it('cancels a pending callback without exchanging its late code', async () => {
    const h = harness();
    const waiting = Promise.withResolvers<void>();
    const code = Promise.withResolvers<string>();
    h.startLoopback.mockResolvedValue({
      port: 51234,
      redirectUri: 'http://127.0.0.1:51234/callback',
      waitForCode: () => {
        waiting.resolve();
        return code.promise;
      },
      close: h.closeLoopback,
    });
    const controller = new AbortController();
    const pending = h.auth
      .ensure(ORIGIN, { interactive: true, signal: controller.signal })
      .catch((err: unknown) => err);
    await waiting.promise;
    controller.abort();
    expect(await pending).toMatchObject({ code: 'sign-in-cancelled' });
    expect(h.closeLoopback).toHaveBeenCalled();
    code.resolve('late-code');
    await drain();
    expect(h.tokenForms).toEqual([]);
    expect(h.store.entries.size).toBe(0);
    expect(h.pointers).toEqual([]);
    expect(h.timers).toEqual([]);
  });

  it('drains a cancelled rotation before starting another and preserves the newer attempt latch', async () => {
    const h = harness();
    await h.auth.ensure(ORIGIN, { interactive: true });
    const held = holdRequest(h);
    const controller = new AbortController();
    const first = h.auth
      .ensure(ORIGIN, { interactive: false, signal: controller.signal })
      .catch((err: unknown) => err);
    await held.started;
    controller.abort();
    expect(await first).toMatchObject({ code: 'sign-in-cancelled' });
    const nextResponse = holdRequest(h);
    const second = h.auth.ensure(ORIGIN, { interactive: true });
    await drain();
    expect(h.fetchImpl.mock.calls.filter(([url]) => url === `${ISSUER}/oauth2/token`)).toHaveLength(
      2,
    );
    held.response.resolve(
      json({ access_token: 'first-at', refresh_token: 'first-rt', expires_in: 600 }),
    );
    await nextResponse.started;
    expect(h.tokenForms.at(-1)?.get('refresh_token')).toBe('first-rt');
    const third = h.auth.ensure(ORIGIN, { interactive: false });
    await drain();
    expect(h.fetchImpl.mock.calls.filter(([url]) => url === `${ISSUER}/oauth2/token`)).toHaveLength(
      3,
    );
    nextResponse.response.resolve(
      json({ access_token: 'current', refresh_token: 'current', expires_in: 600 }),
    );
    expect(await Promise.all([second, third])).toEqual([true, true]);
    expect(h.store.entries.get(`${ISSUER}|${RESOURCE}`)?.accessToken?.token).toBe('current');
    expect(h.pointers).toHaveLength(2);
    expect(h.activeTimers.size).toBe(1);
    expect(h.replays).toEqual([]);
  });

  it.each(['timer-first', 'demand-first'] as const)(
    'shares one rotation across all renewal callers: %s',
    async (order) => {
      const h = harness();
      await h.auth.ensure(ORIGIN, { interactive: true });
      h.advance(540_000);
      const held = holdRequest(h);
      if (order === 'timer-first') h.timers[0]?.fn();
      const interactive = h.auth.ensure(ORIGIN, { interactive: true });
      const quiet = h.auth.ensure(ORIGIN, { interactive: false }).catch((error: unknown) => error);
      const token = h.auth.apiToken(ORIGIN, { interactive: false }).then(accountTokenOrThrow);
      if (order === 'demand-first') h.timers[0]?.fn();
      await held.started;
      await drain();
      expect(
        h.fetchImpl.mock.calls.filter(([url]) => url === `${ISSUER}/oauth2/token`),
      ).toHaveLength(2);
      held.response.resolve(
        json({ access_token: 'rotated', refresh_token: 'successor', expires_in: 600 }),
      );
      expect(await Promise.all([interactive, quiet])).toEqual([true, true]);
      expect((await token)?.accessToken).toBe('rotated');
      expect(h.store.entries.get(`${ISSUER}|${RESOURCE}`)?.refreshToken).toBe('successor');
      expect(h.pointers).toHaveLength(2);
      expect(h.activeTimers.size).toBe(1);
      expect(h.openExternal).toHaveBeenCalledTimes(1);
    },
  );

  it.each([true, false])(
    'keeps interaction permission per waiter, interactive first: %s',
    async (interactiveFirst) => {
      const h = harness();
      const code = Promise.withResolvers<string>();
      h.startLoopback.mockResolvedValue({
        port: 51234,
        redirectUri: 'http://127.0.0.1:51234/callback',
        waitForCode: () => code.promise,
        close: h.closeLoopback,
      });
      const first = h.auth.ensure(ORIGIN, { interactive: interactiveFirst });
      const second = h.auth.ensure(ORIGIN, { interactive: !interactiveFirst });
      const quiet = interactiveFirst ? second : first;
      const interactive = interactiveFirst ? first : second;
      expect(await quiet).toBe(false);
      await drain();
      expect(await h.auth.ensure(ORIGIN, { interactive: false })).toBe(false);
      expect(h.openExternal).toHaveBeenCalledTimes(1);
      expect(h.pointers).toEqual([]);
      code.resolve('callback');
      expect(await interactive).toBe(true);
      expect(h.store.entries.size).toBe(1);
      expect(h.activeTimers.size).toBe(1);
    },
  );

  it('cancelling one browser waiter leaves the other waiter and login alive', async () => {
    const h = harness();
    const held = holdRequest(h);
    const controller = new AbortController();
    const first = h.auth
      .ensure(ORIGIN, { interactive: true, signal: controller.signal })
      .catch((err: unknown) => err);
    const second = h.auth.ensure(ORIGIN, { interactive: true });
    await held.started;
    controller.abort();
    expect(await first).toMatchObject({ code: 'sign-in-cancelled' });
    expect(h.closeLoopback).not.toHaveBeenCalled();
    held.response.resolve(
      json({
        access_token: 'shared',
        refresh_token: 'shared-rt',
        expires_in: 600,
        id_token: h.idToken(),
      }),
    );
    expect(await second).toBe(true);
    expect(h.openExternal).toHaveBeenCalledTimes(1);
    expect(h.store.entries.get(`${ISSUER}|${RESOURCE}`)?.accessToken?.token).toBe('shared');
    expect(h.pointers).toHaveLength(1);
    expect(h.activeTimers.size).toBe(1);
  });

  it('cancelling an interactive waiter does not cancel a quiet renewal or authorize browser fallback', async () => {
    const first = harness();
    await first.auth.ensure(ORIGIN, { interactive: true });
    const h = harness(first.store);
    const held = holdRequest(h);
    const controller = new AbortController();
    const interactive = h.auth
      .ensure(ORIGIN, { interactive: true, signal: controller.signal })
      .catch((err: unknown) => err);
    const quiet = h.auth.ensure(ORIGIN, { interactive: false }).catch((error: unknown) => error);
    await held.started;
    controller.abort();
    held.response.resolve(new Response('unavailable', { status: 503 }));
    expect(await interactive).toMatchObject({ code: 'sign-in-cancelled' });
    expect(await quiet).toMatchObject({ code: 'sign-in-failed' });
    expect(h.openExternal).not.toHaveBeenCalled();
    expect(h.store.entries.get(`${ISSUER}|${RESOURCE}`)?.refreshToken).toBe('rt-1');
  });

  it.each(['logout', 'cancel', 'close'] as const)(
    'revokes an accepted initial browser exchange when superseded by %s',
    async (action) => {
      const h = harness();
      const held = holdRequest(h);
      const controller = new AbortController();
      const pending = h.auth
        .ensure(ORIGIN, { interactive: true, signal: controller.signal })
        .catch((err: unknown) => err);
      await held.started;
      let cleanup: Promise<void> = Promise.resolve();
      if (action === 'logout') cleanup = h.auth.signOut(ORIGIN);
      else if (action === 'close') cleanup = h.auth.close();
      else controller.abort();
      expect(await pending).toMatchObject({ code: 'sign-in-cancelled' });
      held.response.resolve(
        json({
          access_token: 'late',
          refresh_token: 'late-rt',
          expires_in: 600,
          id_token: h.idToken(),
        }),
      );
      await cleanup;
      await drain();
      expect(h.store.entries.get(`${ISSUER}|${RESOURCE}`)?.refreshToken).toBe(undefined);
      expect(h.revokeForms.map((form) => form.get('token'))).toEqual(['late-rt']);
      expect(h.pointer()).toBeNull();
      expect(h.pointers).toEqual([]);
      expect(h.activeTimers.size).toBe(0);
      expect(h.timers).toEqual([]);
      expect(h.closeLoopback).toHaveBeenCalled();
    },
  );

  it.each(['logout', 'cancel', 'close'] as const)(
    'revokes an already-started initial login write when superseded by %s',
    async (action) => {
      const h = harness();
      const held = holdWrite(h.store);
      const controller = new AbortController();
      const pending = h.auth
        .ensure(ORIGIN, { interactive: true, signal: controller.signal })
        .catch((err: unknown) => err);
      await held.started;
      let cleanup: Promise<void> = Promise.resolve();
      if (action === 'logout') cleanup = h.auth.signOut(ORIGIN);
      else if (action === 'close') cleanup = h.auth.close();
      else controller.abort();
      expect(await pending).toMatchObject({ code: 'sign-in-cancelled' });
      held.release.resolve();
      await cleanup;
      await drain();
      expect(h.store.entries.get(`${ISSUER}|${RESOURCE}`)?.refreshToken).toBe(undefined);
      expect(h.revokeForms.map((form) => form.get('token'))).toEqual(['rt-1']);
      expect(h.pointers).toEqual([]);
      expect(h.pointer()).toBeNull();
      expect(h.timers).toEqual([]);
      expect(h.activeTimers.size).toBe(0);
    },
  );

  it.each([
    ['cancel', 'request'],
    ['cancel', 'write'],
    ['close', 'request'],
    ['close', 'write'],
  ] as const)(
    'keeps the rotated credential when %s overtakes the renewal %s',
    async (action, window) => {
      const h = harness();
      await h.auth.ensure(ORIGIN, { interactive: true });
      const request = window === 'request' ? holdRequest(h) : null;
      const write = window === 'write' ? holdWrite(h.store) : null;
      const controller = new AbortController();
      const pending = h.auth
        .ensure(ORIGIN, { interactive: false, signal: controller.signal })
        .catch((err: unknown) => err);
      await (request ?? write)?.started;
      let settled = false;
      const cleanup = (
        action === 'close' ? h.auth.close() : Promise.resolve(controller.abort())
      ).then(() => {
        settled = true;
      });
      await drain();
      expect(settled).toBe(action === 'cancel');
      request?.response.resolve(
        json({ access_token: 'rotated-at', refresh_token: 'rotated-rt', expires_in: 600 }),
      );
      write?.release.resolve();
      await cleanup;
      expect(await pending).toMatchObject({ code: 'sign-in-cancelled' });
      const successor = request ? 'rotated-rt' : 'rt-2';
      await vi.waitFor(() =>
        expect(h.store.entries.get(`${ISSUER}|${RESOURCE}`)?.refreshToken).toBe(successor),
      );
      expect(h.pointers).toHaveLength(1);
      expect(h.activeTimers.size).toBe(0);
      if (action === 'cancel') {
        expect(await h.auth.ensure(ORIGIN, { interactive: false })).toBe(true);
        expect(h.tokenForms.at(-1)?.get('refresh_token')).toBe(successor);
      }
      expect(h.replays).toEqual([]);
    },
  );

  it('orders logout clearing after an in-flight write and before a new login', async () => {
    const h = harness();
    await h.auth.ensure(ORIGIN, { interactive: true });
    const held = holdWrite(h.store);
    const old = h.auth.ensure(ORIGIN, { interactive: false }).catch((err: unknown) => err);
    await held.started;
    const logout = h.auth.signOut(ORIGIN);
    expect(h.pointer()).toBeNull();
    expect(h.activeTimers.size).toBe(0);
    const next = h.auth.ensure(ORIGIN, { interactive: true });
    held.release.resolve();
    await logout;
    expect(await old).toMatchObject({ code: 'sign-in-cancelled' });
    expect(await next).toBe(true);
    expect(h.store.entries.get(`${ISSUER}|${RESOURCE}`)?.accessToken?.token).toBe('at-3');
    expect(h.pointers).toHaveLength(2);
    expect(h.activeTimers.size).toBe(1);
    expect(h.openExternal).toHaveBeenCalledTimes(2);
    expect(h.revokeForms.map((form) => form.get('token'))).toEqual(['rt-2']);
    expect(h.replays).toEqual([]);
  });

  it('invalidates pending discovery before logout performs its own network await', async () => {
    const h = harness();
    const endpoint = `${ORIGIN}/.well-known/oauth-protected-resource/mcp`;
    const held = holdRequest(h, endpoint);
    const pending = h.auth.ensure(ORIGIN, { interactive: true }).catch((err: unknown) => err);
    await held.started;
    await h.auth.signOut(ORIGIN);
    expect(await pending).toMatchObject({ code: 'sign-in-cancelled' });
    held.response.resolve(json({ resource: `${ORIGIN}/mcp`, authorization_servers: [ISSUER] }));
    await drain();
    expect(h.openExternal).not.toHaveBeenCalled();
    expect(h.store.entries.size).toBe(0);
    expect(h.pointers).toEqual([]);
    expect(h.timers).toEqual([]);
  });

  it('disposal closes a late listener without opening the browser', async () => {
    const h = harness();
    const started = Promise.withResolvers<void>();
    const listener = Promise.withResolvers<Awaited<ReturnType<typeof h.startLoopback>>>();
    h.startLoopback.mockImplementation(() => {
      started.resolve();
      return listener.promise;
    });
    const pending = h.auth.ensure(ORIGIN, { interactive: true }).catch((err: unknown) => err);
    await started.promise;
    await h.auth.close();
    listener.resolve({
      port: 51234,
      redirectUri: 'http://127.0.0.1:51234/callback',
      waitForCode: () => Promise.resolve('late'),
      close: h.closeLoopback,
    });
    await drain();
    expect(await pending).toMatchObject({ code: 'sign-in-cancelled' });
    expect(h.closeLoopback).toHaveBeenCalled();
    expect(h.openExternal).not.toHaveBeenCalled();
    expect(h.store.entries.size).toBe(0);
    expect(h.pointers).toEqual([]);
    expect(h.timers).toEqual([]);
    await expect(h.auth.ensure(ORIGIN, { interactive: true })).rejects.toMatchObject({
      code: 'sign-in-cancelled',
    });
  });

  it('keeps usable credentials on a transient timer failure and never retries after logout', async () => {
    const h = harness(memoryStore(), 'unavailable');
    await h.auth.ensure(ORIGIN, { interactive: true });
    const previous = h.store.entries.get(`${ISSUER}|${RESOURCE}`);
    h.timers[0]?.fn();
    await drain();
    expect(h.store.entries.get(`${ISSUER}|${RESOURCE}`)).toEqual(previous);
    expect(
      (await h.auth.apiToken(ORIGIN, { interactive: false }).then(accountTokenOrThrow))
        ?.accessToken,
    ).toBe('at-1');
    expect(h.activeTimers.size).toBe(1);
    expect(h.timers.at(-1)?.ms).toBe(60_000);
    const held = holdRequest(h);
    h.timers.at(-1)?.fn();
    await held.started;
    const logout = h.auth.signOut(ORIGIN);
    held.response.resolve(new Response('unavailable', { status: 503 }));
    await logout;
    await drain();
    expect(h.store.entries.size).toBe(0);
    expect(h.pointer()).toBeNull();
    expect(h.activeTimers.size).toBe(0);
    expect(h.timers).toHaveLength(2);
  });
});

describe('logout recovery', () => {
  it('preserves pending revocation when the keyring cannot read it back', async () => {
    const h = harness();
    await h.auth.ensure(ORIGIN, { interactive: true });
    const read = h.store.read;
    h.store.read = async (issuer, resource) => {
      const stored = await read(issuer, resource);
      if (stored?.pendingRevocation) throw new Error('keyring locked');
      return stored;
    };
    await expect(h.auth.signOut(ORIGIN)).rejects.toThrow('keyring locked');
    expect(h.revokeForms).toHaveLength(0);
    expect(h.store.entries.get(`${ISSUER}|${RESOURCE}`)?.pendingRevocation).toBeDefined();
    h.store.read = read;
    const restarted = harness(h.store);
    expect(await restarted.auth.signOut(ORIGIN)).toBe('revoked');
    expect(restarted.revokeForms[0]?.get('token')).toBe('rt-1');
  });

  it('resumes pending revocation after restarting offline and later recovering without another account action', async () => {
    const first = harness(memoryStore(), 'ok', 'down');
    await first.auth.ensure(ORIGIN, { interactive: true });
    expect(await first.auth.signOut(ORIGIN)).toBe('pending');
    await first.auth.close();
    const restarted = harness(first.store, 'ok', 'down');
    expect(await restarted.auth.accountStatus(ORIGIN)).toBe('signed-out');
    expect(restarted.activeTimers.size).toBe(1);
    const fetch = restarted.fetchImpl.getMockImplementation();
    assert.ok(fetch);
    restarted.fetchImpl.mockImplementation((url, init) =>
      url === `${ISSUER}/oauth2/revoke`
        ? Promise.resolve(new Response(null, { status: 200 }))
        : fetch(url, init),
    );
    restarted.timers.at(-1)?.fn();
    await vi.waitFor(() => expect(restarted.store.entries.size).toBe(0));
    expect(restarted.tokenForms).toEqual([]);
    expect(restarted.openExternal).not.toHaveBeenCalled();
    expect(restarted.pointers).toEqual([]);
    await restarted.auth.close();
  });

  it('keeps retrying pending revocation until the issuer recovers', async () => {
    const h = harness(memoryStore(), 'ok', 'down');
    await h.auth.ensure(ORIGIN, { interactive: true });
    expect(await h.auth.signOut(ORIGIN)).toBe('pending');
    h.timers.at(-1)?.fn();
    await vi.waitFor(() => expect(h.revokeForms).toHaveLength(2));
    await vi.waitFor(() => expect(h.activeTimers.size).toBe(1));
    const fetch = h.fetchImpl.getMockImplementation();
    assert.ok(fetch);
    h.fetchImpl.mockImplementation((url, init) =>
      url === `${ISSUER}/oauth2/revoke`
        ? Promise.resolve(new Response(null, { status: 200 }))
        : fetch(url, init),
    );
    h.timers.at(-1)?.fn();
    await vi.waitFor(() => expect(h.store.entries.size).toBe(0));
    expect(h.tokenForms).toHaveLength(1);
    expect(h.activeTimers.size).toBe(0);
    expect(h.openExternal).toHaveBeenCalledTimes(1);
  });
});

describe('rejected credentials', () => {
  it('refreshes a rejected unexpired account credential and ignores late refusal of its predecessor', async () => {
    const h = harness();
    const first = await h.auth.apiToken(ORIGIN, { interactive: true }).then(accountTokenOrThrow);
    assert.ok(first);
    h.auth.rejectToken(ORIGIN, first.accessToken);
    const next = await h.auth.apiToken(ORIGIN, { interactive: false }).then(accountTokenOrThrow);
    expect(next?.accessToken).not.toBe(first?.accessToken);
    expect(h.tokenForms[1]?.get('grant_type')).toBe('refresh_token');
    h.auth.rejectToken(ORIGIN, first.accessToken);
    expect(await h.auth.apiToken(ORIGIN, { interactive: false }).then(accountTokenOrThrow)).toBe(
      next,
    );
    expect(h.tokenForms).toHaveLength(2);
  });

  it('does not open a second browser flow when refresh is temporarily unavailable', async () => {
    const first = harness();
    await first.auth.ensure(ORIGIN, { interactive: true });
    const restarted = harness(first.store, 'unavailable');
    await expect(restarted.auth.ensure(ORIGIN, { interactive: true })).rejects.toMatchObject({
      code: 'sign-in-failed',
    });
    expect(restarted.openExternal).not.toHaveBeenCalled();
    expect(restarted.store.entries.get(`${ISSUER}|${RESOURCE}`)?.refreshToken).toBe('rt-1');
  });
});

it('reports a scheduled renewal without a refresh token once, without retrying', async () => {
  const warn = vi.fn();
  const h = harness(memoryStore(), 'ok', 'ok', undefined, { ...silent, warn });
  const held = holdRequest(h);
  const login = h.auth.ensure(ORIGIN, { interactive: true });
  await held.started;
  held.response.resolve(
    json({ access_token: 'account-without-refresh', expires_in: 600, id_token: h.idToken() }),
  );
  expect(await login).toBe(true);
  h.timers[0]?.fn();
  await drain();
  expect(warn).toHaveBeenCalledExactlyOnceWith(
    { resource: RESOURCE, reason: 'refresh-token-missing' },
    'cloud.front-door.renew-failed',
  );
  expect(h.activeTimers.size).toBe(0);
  expect(h.tokenForms).toHaveLength(1);
  h.advance(600_000);
  expect(
    await h.auth.apiToken(ORIGIN, { interactive: false }).then(accountTokenOrThrow),
  ).toBeNull();
  expect(warn).toHaveBeenCalledTimes(1);
  await h.auth.close();
});

describe('typed noninteractive account access', () => {
  it('distinguishes absent and refused grants from failed renewal without opening the browser', async () => {
    const absent = harness();
    expect(await absent.auth.accountTokenResult(ORIGIN)).toEqual({ kind: 'signed-out' });
    expect(absent.openExternal).not.toHaveBeenCalled();
    const signedIn = harness();
    await signedIn.auth.ensure(ORIGIN, { interactive: true });
    const down = harness(signedIn.store, 'unavailable');
    expect(await down.auth.accountTokenResult(ORIGIN)).toEqual({ kind: 'renewal-failed' });
    expect(down.openExternal).not.toHaveBeenCalled();
    expect(down.store.entries.size).toBe(1);
    const refused = harness(signedIn.store, 'invalid_grant');
    expect(await refused.auth.accountTokenResult(ORIGIN)).toEqual({ kind: 'signed-out' });
    expect(refused.store.entries.size).toBe(0);
    expect(refused.openExternal).not.toHaveBeenCalled();
  });

  it('returns the live account token through the typed method', async () => {
    const h = harness();
    await h.auth.ensure(ORIGIN, { interactive: true });
    expect(await h.auth.accountTokenResult(ORIGIN)).toEqual({
      kind: 'token',
      token: {
        accessToken: 'at-1',
        expiresAt: NOW + 600_000,
        clientId: 'ok-desktop',
        issuer: ISSUER,
        accountId: 'usr_desktoptest01',
      },
    });
  });
});

it('closes the active browser listener before waiting for a held recovery scan', async () => {
  const h = harness();
  const listening = Promise.withResolvers<void>();
  const code = Promise.withResolvers<string>();
  h.startLoopback.mockImplementation(async () => {
    return {
      port: 51234,
      redirectUri: 'http://127.0.0.1:51234/callback',
      waitForCode: () => {
        listening.resolve();
        return code.promise;
      },
      close: () => {
        h.closeLoopback();
        code.reject(new Error('closed'));
      },
    };
  });
  const login = h.auth.ensure(ORIGIN, { interactive: true }).catch((error: unknown) => error);
  await listening.promise;
  const listed = Promise.withResolvers<readonly { issuer: string; projectUrl: string }[]>();
  h.store.list = () => listed.promise;
  const recovery = h.auth.resumePendingRevocations();
  const closing = h.auth.close();
  try {
    expect(h.closeLoopback).toHaveBeenCalled();
  } finally {
    listed.resolve([]);
    await Promise.all([recovery, closing]);
  }
  expect(await login).toMatchObject({ code: 'sign-in-cancelled' });
});

it('the production quit drain waits for the rotated account credential to reach storage', async () => {
  const h = harness();
  await h.auth.ensure(ORIGIN, { interactive: true });
  const write = holdWrite(h.store);
  const renewal = h.auth.ensure(ORIGIN, { interactive: false }).catch((error: unknown) => error);
  await write.started;
  const source = new Project({ useInMemoryFileSystem: true }).createSourceFile(
    'index.ts',
    readFileSync(new URL('../index.ts', import.meta.url), 'utf8'),
  );
  const initializer = source
    .getDescendantsOfKind(SyntaxKind.VariableDeclaration)
    .find((declaration) => declaration.getName() === 'runTerminalQuitDrain')
    ?.getInitializerOrThrow();
  if (!initializer) throw new Error('Missing Desktop quit drain');
  const quit = vi.fn();
  const deferred: (() => void)[] = [];
  const slidesDrained = Promise.withResolvers<void>();
  const closeSlides = vi.fn(() => slidesDrained.promise);
  const context: { run?: ReturnType<typeof createTerminalQuitDrain> } = {};
  Object.assign(context, {
    createTerminalQuitDrain,
    setImmediate: (callback: () => void) => deferred.push(callback),
    terminalReaper: undefined,
    wm: undefined,
    cloudSlides: { closeAll: closeSlides },
    localCloudSlides: { close: () => Promise.resolve() },
    cloudFolderBindings: undefined,
    cloudFrontDoor: h.auth,
    chatAttachmentSources: undefined,
    brainFileJudge: { dispose: () => Promise.resolve() },
    nativeUpdateQuitPending: false,
    autoUpdaterHandle: undefined,
    cloudBackgroundHost: undefined,
    app: { quit },
    getLogger: () => silent,
  });
  try {
    runInNewContext(`run = ${initializer.getText()}`, context);
    if (!context.run) throw new Error('Quit drain did not initialize');
    const preventDefault = vi.fn();
    expect(context.run({ preventDefault })).toBe(true);
    await drain();
    expect(preventDefault).toHaveBeenCalledTimes(1);
    expect(quit).not.toHaveBeenCalled();
    expect(deferred).toHaveLength(0);
    expect(h.store.entries.get(`${ISSUER}|${RESOURCE}`)?.refreshToken).toBe('rt-1');
    expect(closeSlides).toHaveBeenCalledTimes(1);
    write.release.resolve();
    await drain();
    expect(deferred).toHaveLength(0);
    slidesDrained.resolve();
    await vi.waitFor(() => expect(deferred).toHaveLength(1));
    deferred[0]?.();
    expect(quit).toHaveBeenCalledTimes(1);
    expect(h.store.entries.get(`${ISSUER}|${RESOURCE}`)?.refreshToken).toBe('rt-2');
    expect(await renewal).toMatchObject({ code: 'sign-in-cancelled' });
  } finally {
    slidesDrained.resolve();
    write.release.resolve();
    await h.auth.close();
  }
});
