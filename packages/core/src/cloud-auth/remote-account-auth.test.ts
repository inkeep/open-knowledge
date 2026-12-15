import { chmodSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, onTestFinished, test } from 'vitest';
import type { ControlConnection, ControlHandler } from '../background-host/control/control.ts';
import { relayMethod, serveMethodRelay } from '../background-host/control/relay.ts';
import {
  backgroundHostPaths,
  connectControlSocket,
  ensurePrivateRunDir,
  serveControlSocket,
} from '../background-host/index.ts';
import { DESKTOP_PRODUCTS } from '../constants/product.ts';
import { CloudAuthError } from './errors.ts';
import type { AccountAuthOptions, NativeAccountAuth } from './native-account-auth.ts';
import {
  type AccountSignInStep,
  createRemoteAccountAuth,
  RELAYED_ACCOUNT_AUTH_METHODS,
  type RelayedAccountAuthHost,
  serveRelayedAccountAuth,
} from './remote-account-auth.ts';

const ORIGIN = 'https://worker.example.com';
const appConnection = (id: number) => ({ id }) as ControlConnection;

function hostWaitingOnBrowser() {
  const seen: AccountAuthOptions[] = [];
  const auth = {
    ensure: (_origin: string, options: AccountAuthOptions) => {
      seen.push(options);
      return new Promise<boolean>((_resolve, reject) => {
        options.signal?.addEventListener('abort', () => reject(new Error('aborted on host')));
      });
    },
  } as unknown as NativeAccountAuth;
  return { auth, seen };
}

function signInThrough(auth: NativeAccountAuth): AccountSignInStep {
  return async (origin, options) => ({
    signedIn: await auth.ensure(origin, options),
    replacedOtherTerminalAccount: false,
  });
}

function hostHandler(relayed: RelayedAccountAuthHost): ControlHandler {
  return (params, connection) =>
    serveMethodRelay(relayed.forConnection(connection.id), RELAYED_ACCOUNT_AUTH_METHODS)(
      params,
      connection,
    );
}

function overJson(handler: ControlHandler, connection = appConnection(1)) {
  return relayMethod(
    async (_kind, params) => handler(JSON.parse(JSON.stringify(params)), connection),
    'front-door',
  );
}

describe('relayed account auth', () => {
  test('aborting a relayed sign-in aborts the host attempt it started', async () => {
    const host = hostWaitingOnBrowser();
    const remote = createRemoteAccountAuth(
      overJson(hostHandler(serveRelayedAccountAuth(host.auth, signInThrough(host.auth)))),
    );
    const controller = new AbortController();
    const signIn = remote.ensure(ORIGIN, { interactive: true, signal: controller.signal });
    await expect.poll(() => host.seen.length).toBe(1);
    controller.abort();
    await expect(signIn).rejects.toMatchObject({ code: 'sign-in-cancelled' });
    await expect.poll(() => host.seen[0]?.signal?.aborted).toBe(true);
  });

  test('a host that predates relayed cancel still lets the caller stop waiting, and the refusal is reported', async () => {
    const host = hostWaitingOnBrowser();
    const errors: string[] = [];
    const remote = createRemoteAccountAuth(
      overJson(
        serveMethodRelay(
          host.auth,
          RELAYED_ACCOUNT_AUTH_METHODS.filter((method) => method !== 'cancel'),
        ),
      ),
      (method) => errors.push(method),
    );
    const controller = new AbortController();
    const signIn = remote.ensure(ORIGIN, { interactive: true, signal: controller.signal });
    await expect.poll(() => host.seen.length).toBe(1);
    controller.abort();
    await expect(signIn).rejects.toMatchObject({ code: 'sign-in-cancelled' });
    await expect.poll(() => errors).toEqual(['cancel']);
  });

  test('a relayed sign-in ends when the connection that asked for it closes, and only that one', async () => {
    const host = hostWaitingOnBrowser();
    const relayed = serveRelayedAccountAuth(host.auth, signInThrough(host.auth));
    const lost = appConnection(1);
    const kept = appConnection(2);
    const fromLost = createRemoteAccountAuth(overJson(hostHandler(relayed), lost));
    const fromKept = createRemoteAccountAuth(overJson(hostHandler(relayed), kept));
    void fromLost
      .ensure(ORIGIN, { interactive: true, signal: new AbortController().signal })
      .catch(() => undefined);
    void fromKept
      .ensure(ORIGIN, { interactive: true, signal: new AbortController().signal })
      .catch(() => undefined);
    await expect.poll(() => host.seen.length).toBe(2);
    relayed.connectionClosed(lost.id);
    await expect.poll(() => host.seen[0]?.signal?.aborted).toBe(true);
    expect(host.seen[1]?.signal?.aborted).toBe(false);
  });

  test("over the control socket, a sign-in the host's account auth refuses reaches the app with that refusal's code and message, and any other failure stays as it was", async () => {
    const home = mkdtempSync(join(tmpdir(), 'ok-relay-'));
    chmodSync(home, 0o700);
    onTestFinished(() => rmSync(home, { recursive: true, force: true }));
    const paths = backgroundHostPaths(DESKTOP_PRODUCTS.cloud, home);
    ensurePrivateRunDir(paths);
    let refusal: Error = new Error('unset');
    const refusing = { ensure: () => Promise.reject(refusal) } as unknown as NativeAccountAuth;
    const relayed = serveRelayedAccountAuth(refusing, signInThrough(refusing));
    const server = await serveControlSocket(paths, {
      hello: () => ({ pid: process.pid, port: 24819, version: '1.2.3', host: 'app' }),
      handlers: { 'front-door': hostHandler(relayed) },
    });
    onTestFinished(() => server.close());
    const client = await connectControlSocket(paths.controlSocketPath, {
      client: 'app',
      version: '1',
    });
    onTestFinished(() => client.close());
    const remote = createRemoteAccountAuth(
      relayMethod((kind, params) => client.request(kind, params), 'front-door'),
    );
    const signIn = () => remote.ensure(ORIGIN, { interactive: true }).catch((error) => error);

    refusal = new CloudAuthError('account-deactivated', 'This account was deleted.');
    const deleted = await signIn();
    expect(deleted).toBeInstanceOf(CloudAuthError);
    expect(deleted).toMatchObject({
      code: 'account-deactivated',
      message: 'This account was deleted.',
    });

    refusal = new Error('Keychain locked.');
    const broken = await signIn();
    expect(broken).not.toBeInstanceOf(CloudAuthError);
    expect(broken).toMatchObject({ code: 'failed', message: 'Keychain locked.' });
  });

  test('a sign-in aborted before it is relayed never reaches the host', async () => {
    const host = hostWaitingOnBrowser();
    const remote = createRemoteAccountAuth(
      overJson(hostHandler(serveRelayedAccountAuth(host.auth, signInThrough(host.auth)))),
    );
    const controller = new AbortController();
    controller.abort();
    await expect(
      remote.ensure(ORIGIN, { interactive: true, signal: controller.signal }),
    ).rejects.toMatchObject({ code: 'sign-in-cancelled' });
    expect(host.seen).toEqual([]);
  });
});
