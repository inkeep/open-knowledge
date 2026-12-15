import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DESKTOP_PRODUCTS } from '@inkeep/openknowledge-core';
import {
  type AccountSignInStep,
  CLOUD_KEYRING_SERVICE,
  createCloudCredentialStore,
  createCloudTokenProvider,
  createRemoteAccountAuth,
  RELAYED_ACCOUNT_AUTH_METHODS,
  serveRelayedAccountAuth,
} from '@inkeep/openknowledge-core/cloud-auth';
import {
  backgroundHostPaths,
  connectControlSocket,
  credentialPersistence,
  relayMethod,
  serveControlSocket,
  serveMethodRelay,
} from '@inkeep/openknowledge-core/server';
import { expect, test } from 'vitest';
import { harness, memoryStore, ORIGIN } from './front-door-auth.test-helper.ts';

const logger = { info: () => {}, warn: () => {}, debug: () => {}, error: () => {} };

function relayFor(auth: Parameters<typeof serveRelayedAccountAuth>[0]) {
  const signIn: AccountSignInStep = async (origin, options) => ({
    signedIn: await auth.ensure(origin, options),
    replacedOtherTerminalAccount: false,
  });
  return serveRelayedAccountAuth(auth, signIn);
}

async function connectedAccount(initiallyUnavailable = false) {
  let now = 1_700_000_000_000;
  const home = await mkdtemp(join(tmpdir(), 'ok-auth-outcomes-'));
  const paths = backgroundHostPaths(DESKTOP_PRODUCTS.cloud, home);
  const vault = new Map<string, string>();
  let locked = false;
  let keyringUnavailable = initiallyUnavailable;
  const openStore = () =>
    createCloudCredentialStore({
      logger,
      persistence: credentialPersistence(join(home, 'persistence'), CLOUD_KEYRING_SERVICE),
      loadKeyring: async () => {
        if (keyringUnavailable) throw new Error('keyring service unavailable');
        return {
          findCredentialsAsync: async () => [...vault.keys()].map((account) => ({ account })),
          Entry: class {
            readonly account: string;
            constructor(_service: string, account: string) {
              this.account = account;
            }
            getPassword() {
              return vault.get(this.account) ?? null;
            }
            setPassword(value: string) {
              if (locked) throw new Error('keyring locked');
              vault.set(this.account, value);
            }
            deletePassword() {
              return vault.delete(this.account);
            }
          },
        };
      },
    });
  const openBroker = () =>
    harness(memoryStore(), 'ok', 'ok', {
      clientKind: 'desktop',
      now: () => now,
      store: openStore(),
    });
  let broker = openBroker();
  let relay = relayFor(broker.auth);
  const host = await serveControlSocket(paths, {
    hello: () => ({ pid: process.pid, port: 24819, version: '1.2.3', host: 'app' }),
    handlers: {
      'front-door': (params, connection) =>
        serveMethodRelay(relay.forConnection(connection.id), RELAYED_ACCOUNT_AUTH_METHODS)(
          params,
          connection,
        ),
    },
  });
  const client = await connectControlSocket(paths.controlSocketPath, {
    client: 'app',
    version: '1.2.3',
  });
  const remote = createRemoteAccountAuth(
    relayMethod((kind, params) => client.request(kind, params), 'front-door'),
  );
  await broker.auth.ensure(ORIGIN, { interactive: true });
  return {
    get broker() {
      return broker;
    },
    async restartWithUnsavedSuccessor(unavailable = false) {
      locked = true;
      await broker.auth.ensure(ORIGIN, { interactive: false });
      await broker.auth.close();
      locked = false;
      keyringUnavailable = unavailable;
      broker = openBroker();
      relay = relayFor(broker.auth);
    },
    restoreKeyring() {
      keyringUnavailable = false;
    },
    remote,
    advance() {
      now += 600_001;
    },
    async close() {
      client.close();
      await host.close();
      await broker.auth.close();
      await rm(home, { recursive: true, force: true });
    },
  };
}

test('the host socket preserves interactive auth error codes', async () => {
  const h = await connectedAccount();
  try {
    h.advance();
    h.broker.fetchImpl.mockRejectedValue(new TypeError('Synthetic connection interruption'));
    await expect(h.remote.apiToken(ORIGIN, { interactive: true })).rejects.toMatchObject({
      code: 'token-refresh-failed',
      unreachable: false,
    });
  } finally {
    await h.close();
  }
});

test('cancelling a token request over the host socket remains cancellation', async () => {
  const h = await connectedAccount();
  const response = Promise.withResolvers<Response>();
  try {
    h.advance();
    const started = Promise.withResolvers<void>();
    h.broker.fetchImpl.mockImplementation(() => {
      started.resolve();
      return response.promise;
    });
    const controller = new AbortController();
    const pending = h.remote.apiToken(ORIGIN, { interactive: false, signal: controller.signal });
    await started.promise;
    controller.abort();
    await expect(pending).rejects.toMatchObject({ code: 'sign-in-cancelled' });
  } finally {
    response.resolve(new Response('temporarily unavailable', { status: 503 }));
    await h.close();
  }
});

test.each(['stale', 'missing', 'unavailable'] as const)(
  'a %s saved credential after restart asks the account to sign in again',
  async (storage) => {
    const h = await connectedAccount(storage === 'missing');
    try {
      await h.restartWithUnsavedSuccessor(storage === 'unavailable');
      if (storage === 'unavailable') {
        expect(await h.remote.apiToken(ORIGIN, { interactive: false })).toEqual({
          kind: 'signed-out',
        });
        expect(await h.remote.accountStatus(ORIGIN)).toBe('signed-out');
        h.restoreKeyring();
      }
      expect(await h.remote.apiToken(ORIGIN, { interactive: false })).toEqual({
        kind: 'sign-in-required',
      });
      expect(await h.remote.accountStatus(ORIGIN)).toBe('signed-out');
      expect(await createCloudTokenProvider(h.remote)(`${ORIGIN}/v1/mcp`)).toEqual({
        kind: 'signed-out',
      });
      expect(h.broker.tokenForms).toHaveLength(0);
      expect(await h.remote.ensure(ORIGIN, { interactive: true })).toBe(true);
      expect(h.broker.revokeForms).toHaveLength(storage === 'missing' ? 0 : 1);
      expect(h.broker.tokenForms.map((form) => form.get('grant_type'))).toEqual([
        'authorization_code',
      ]);
    } finally {
      await h.close();
    }
  },
);
