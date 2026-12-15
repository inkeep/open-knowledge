import { chmodSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DESKTOP_PRODUCTS } from '@inkeep/openknowledge-core';
import type {
  CloudCredentialStore,
  StoredCloudCredential,
} from '@inkeep/openknowledge-core/cloud-auth';
import {
  acceptEveryOrigin,
  CloudAuthError,
  createNativeAccountAuth as createFrontDoorAuth,
  createRemoteAccountAuth,
  RELAYED_ACCOUNT_AUTH_METHODS,
  serveRelayedAccountAuth,
} from '@inkeep/openknowledge-core/cloud-auth';
import {
  backgroundHostPaths,
  connectControlSocket,
  ensurePrivateRunDir,
  relayMethod,
  serveControlSocket,
  serveMethodRelay,
} from '@inkeep/openknowledge-core/server';
import { describe, expect, it, onTestFinished, vi } from 'vitest';
import type { DesktopLogger } from '../desktop-logger.ts';
import type { FrontDoorAuth } from './front-door-auth.ts';
import { createLauncherAccount } from './launcher-account.ts';
import type { CloudRuntime } from './types.ts';

const ORIGIN = 'https://worker.example.com';
const RESOURCE = `${ORIGIN}/v1/mcp`;
const ISSUER = 'https://cp.preview.inkeep.com/auth';

function idToken(claims: Record<string, unknown>): string {
  return `header.${Buffer.from(JSON.stringify(claims)).toString('base64url')}.signature`;
}

function json(body: unknown): Response {
  return new Response(JSON.stringify(body), { headers: { 'content-type': 'application/json' } });
}

function recordingLogger(): DesktopLogger & { warnings: string[] } {
  const warnings: string[] = [];
  return {
    warnings,
    info: () => {},
    warn: (_data: unknown, message?: string) => {
      warnings.push(String(message));
    },
    error: () => {},
    debug: () => {},
  };
}

function memoryStore(
  seed: Record<string, StoredCloudCredential> = {},
): CloudCredentialStore & { entries: Map<string, StoredCloudCredential> } {
  const entries = new Map(Object.entries(seed));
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

const reachableServer = (url: string) => {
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
      }),
    );
  return Promise.resolve(new Response('unexpected', { status: 500 }));
};

const UPLOADS_NOT_UNDER_TEST = {
  pending: async () => ({ pending: 0, uploading: 0, online: false }),
  settle: async () => ({ uploadsKept: false }),
};

type AccountRoute = 'in-process' | 'background-host';

interface RoutedAccount {
  readonly frontDoor: FrontDoorAuth;
  readonly cancelReachedHost: Promise<void>;
}

async function throughBackgroundHost(hostAuth: FrontDoorAuth): Promise<RoutedAccount> {
  const home = mkdtempSync(join(tmpdir(), 'ok-la-'));
  chmodSync(home, 0o700);
  onTestFinished(() => rmSync(home, { recursive: true, force: true }));
  const paths = backgroundHostPaths(DESKTOP_PRODUCTS.cloud, home);
  ensurePrivateRunDir(paths);
  const relayed = serveRelayedAccountAuth(hostAuth, async (origin, options) => ({
    signedIn: await hostAuth.ensure(origin, options),
    replacedOtherTerminalAccount: false,
  }));
  const cancelReachedHost = Promise.withResolvers<void>();
  const host = await serveControlSocket(paths, {
    hello: () => ({ pid: process.pid, port: 0, version: 'test', host: 'app' }),
    onConnectionClosed: (connection) => relayed.connectionClosed(connection.id),
    handlers: {
      'front-door': async (params, connection) => {
        const answer = await serveMethodRelay(
          relayed.forConnection(connection.id),
          RELAYED_ACCOUNT_AUTH_METHODS,
        )(params, connection);
        if (params.method === 'cancel') cancelReachedHost.resolve();
        return answer;
      },
    },
  });
  onTestFinished(() => host.close());
  const client = await connectControlSocket(paths.controlSocketPath, {
    client: 'app',
    version: 'test',
  });
  onTestFinished(() => client.close());
  return {
    frontDoor: createRemoteAccountAuth(
      relayMethod((kind, params) => client.request(kind, params), 'front-door'),
    ),
    cancelReachedHost: cancelReachedHost.promise,
  };
}

async function routed(route: AccountRoute, hostAuth: FrontDoorAuth): Promise<RoutedAccount> {
  onTestFinished(() => hostAuth.close());
  return route === 'in-process'
    ? { frontDoor: hostAuth, cancelReachedHost: Promise.resolve() }
    : await throughBackgroundHost(hostAuth);
}

async function launcher(options: {
  route?: AccountRoute;
  store?: CloudCredentialStore;
  fetchImpl: (url: string) => Promise<Response>;
  runtime?: Pick<CloudRuntime, 'signOutOrigin'> | null;
  uploads?: Parameters<typeof createLauncherAccount>[0]['uploads'];
}) {
  const logger = recordingLogger();
  const openExternal = vi.fn((_url: string) => Promise.resolve());
  const closeLoopback = vi.fn();
  const frontDoor = createFrontDoorAuth({
    logger,
    acceptsOrigin: acceptEveryOrigin,
    store: options.store ?? memoryStore(),
    keyringService: 'openknowledge-cloud-host',
    openExternal,
    publishPointer: () => {},
    forgetPointer: () => {},
    fetchImpl: options.fetchImpl,
    env: {},
    startLoopback: () => {
      const code = Promise.withResolvers<string>();
      return Promise.resolve({
        port: 51234,
        redirectUri: 'http://127.0.0.1:51234/callback',
        waitForCode: () => code.promise,
        close: () => {
          closeLoopback();
          code.reject(new CloudAuthError('sign-in-cancelled', 'Sign-in was cancelled.'));
        },
      });
    },
  });
  const route = await routed(options.route ?? 'in-process', frontDoor);
  const account = createLauncherAccount({
    frontDoor: route.frontDoor,
    logger,
    origin: () => ORIGIN,
    runtime: () => options.runtime ?? null,
    uploads: options.uploads ?? UPLOADS_NOT_UNDER_TEST,
    isAppWindow: () => true,
  });
  return { account, logger };
}

describe('launcher account', () => {
  it('keeps a saved sign-in and reports it unknown while the server cannot be reached', async () => {
    const saved: StoredCloudCredential = {
      clientId: 'ok-desktop',
      refreshToken: 'rt-saved',
      session: null,
      accessToken: null,
      accountId: 'usr_launchertest1',
      accountEmail: 'ada@example.test',
    };
    const store = memoryStore({ [`${ISSUER}|${RESOURCE}`]: saved });
    const { account } = await launcher({
      store,
      fetchImpl: () => Promise.reject(new TypeError('fetch failed')),
    });
    await expect(account.state()).resolves.toEqual({ origin: ORIGIN, status: 'unknown' });
    expect(store.entries.get(`${ISSUER}|${RESOURCE}`)).toEqual(saved);
  });

  it('reports an account with nothing saved as signed out while the server cannot be reached', async () => {
    const { account } = await launcher({
      fetchImpl: () => Promise.reject(new TypeError('fetch failed')),
    });
    await expect(account.state()).resolves.toEqual({ origin: ORIGIN, status: 'signed-out' });
  });

  it.each([
    ['in-process', 'response'],
    ['in-process', 'write'],
    ['background-host', 'response'],
    ['background-host', 'write'],
  ] as const)(
    'keeps a cancelled initial sign-in signed out after a late %s %s',
    async (route, window) => {
      const store = memoryStore();
      const started = Promise.withResolvers<void>();
      const release = Promise.withResolvers<void>();
      const write = store.write;
      store.write = async (issuer, resource, record) => {
        if (window === 'write' && !record.pendingRevocation) {
          started.resolve();
          await release.promise;
        }
        return write(issuer, resource, record);
      };
      const publishPointer = vi.fn();
      const logger = recordingLogger();
      const revoked: string[] = [];
      let authorize: URL | undefined;
      const frontDoor = createFrontDoorAuth({
        logger,
        acceptsOrigin: acceptEveryOrigin,
        store,
        keyringService: 'cancel-test',
        publishPointer,
        forgetPointer: () => {},
        openExternal: async (url) => {
          authorize = new URL(url);
        },
        env: {},
        startLoopback: async () => ({
          port: 51234,
          redirectUri: 'http://127.0.0.1:51234/callback',
          waitForCode: async () => 'code',
          close: () => {},
        }),
        fetchImpl: async (url, init) => {
          if (url === `${ISSUER}/oauth2/token`) {
            if (window === 'response') {
              started.resolve();
              await release.promise;
            }
            return json({
              access_token: 'late-access',
              refresh_token: 'late-refresh',
              expires_in: 600,
              id_token: idToken({
                iss: ISSUER,
                aud: 'ok-desktop',
                exp: Math.floor(Date.now() / 1000) + 3600,
                sub: 'usr_launchertest1',
                nonce: authorize?.searchParams.get('nonce'),
              }),
            });
          }
          if (url === `${ISSUER}/oauth2/revoke`) {
            revoked.push(new URLSearchParams(String(init?.body)).get('token') ?? '');
            return new Response(null, { status: 200 });
          }
          return reachableServer(url);
        },
      });
      const { frontDoor: accountAuth, cancelReachedHost } = await routed(route, frontDoor);
      const signingIn = new AbortController();
      const login = accountAuth.ensure(ORIGIN, { interactive: true, signal: signingIn.signal });
      const loginEnds = expect(login).rejects.toMatchObject({ code: 'sign-in-cancelled' });
      await started.promise;
      signingIn.abort();
      await cancelReachedHost;
      release.resolve();
      await loginEnds;
      await vi.waitFor(() => expect(revoked).toEqual(['late-refresh']));
      expect(publishPointer).not.toHaveBeenCalled();
      await expect(accountAuth.accountStatus(ORIGIN)).resolves.toBe('signed-out');
    },
  );

  it('does not report a sign-out it never attempted as complete', async () => {
    const { account } = await launcher({ fetchImpl: reachableServer, runtime: null });
    await expect(account.signOut('keep')).resolves.toMatchObject({ outcome: 'kept-on-device' });
  });

  it('gives the pending uploads of the account the chosen outcome before the origin is signed out, and reports their count', async () => {
    const calls: string[] = [];
    const { account } = await launcher({
      fetchImpl: reachableServer,
      runtime: {
        signOutOrigin: async (origin) => {
          calls.push(`signOutOrigin:${origin}`);
          return 'complete';
        },
      },
      uploads: {
        pending: async (origin) => {
          calls.push(`pending:${origin}`);
          return { pending: 2, uploading: 1, online: true };
        },
        settle: async (origin, choice) => {
          calls.push(`settle:${origin}:${choice}`);
          return { uploadsKept: false };
        },
      },
    });

    await expect(account.signOutPending()).resolves.toEqual({
      pending: 2,
      uploading: 1,
      online: true,
    });
    await account.signOut('discard');

    expect(calls).toEqual([
      `pending:${ORIGIN}`,
      `settle:${ORIGIN}:discard`,
      `signOutOrigin:${ORIGIN}`,
    ]);
  });

  it.each(['complete', 'server-unconfirmed'] as const)(
    'reports files a Discard had to keep beside a %s sign-out of the origin',
    async (outcome) => {
      const { account } = await launcher({
        fetchImpl: reachableServer,
        runtime: { signOutOrigin: async () => outcome },
        uploads: { ...UPLOADS_NOT_UNDER_TEST, settle: async () => ({ uploadsKept: true }) },
      });

      await expect(account.signOut('discard')).resolves.toMatchObject({
        outcome,
        uploadsKept: true,
      });
    },
  );

  it('fails the sign-out call when the sign-out itself throws', async () => {
    const { account, logger } = await launcher({
      fetchImpl: reachableServer,
      runtime: { signOutOrigin: () => Promise.reject(new Error('keyring locked')) },
    });
    await expect(account.signOut('keep')).rejects.toThrow('keyring locked');
    expect(logger.warnings).toContain('cloud.launcher-account.sign-out-failed');
  });
});
