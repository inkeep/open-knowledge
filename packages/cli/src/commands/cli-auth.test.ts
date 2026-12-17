import { type ChildProcess, execFile, spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { chmod, mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import {
  type CloudCredentialStore,
  CloudKeyringReadError,
  CloudKeyringUnavailableError,
  createCloudCredentialStore,
  createNativeAccountAuth,
  type KeyringEntryLike,
  type NativeAccountAuth,
  type StoredCloudCredential,
  type StoredSignIn,
} from '@inkeep/openknowledge-core/cloud-auth';
import { atomicWriteFileSync, writeFederatedMcpPointer } from '@inkeep/openknowledge-core/server';
import { afterEach, expect, it, onTestFinished, vi } from 'vitest';
import { ossInstall } from '../brain/oss-install.test-helper.ts';
import { ended } from '../brain-checks/brain-checks.test-helper.ts';
import { launchCloudLoginUrl } from './browser.ts';

vi.mock('./browser.ts', () => ({ launchCloudLoginUrl: vi.fn() }));
vi.mock('@inkeep/openknowledge-core/server', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@inkeep/openknowledge-core/server')>();
  return { ...actual, atomicWriteFileSync: vi.fn(actual.atomicWriteFileSync) };
});

import { brainCliProduct, brainCliProductName } from '../brain/running-product.ts';
import {
  cachedDiscoveryCatalog,
  refreshDiscoverySkill,
} from '../integrations/discovery-skill-index.ts';
import { createCliCloudAuth, readCliCloudPointer, withCliAuthLock } from './cli-auth.ts';
import {
  cliCloudPointerPath,
  cliCloudStateDirectory,
  retiredCliCloudKeyringServices,
} from './pointer.ts';

const homes: string[] = [];
const holders: ChildProcess[] = [];
async function home() {
  const directory = await mkdtemp(join(tmpdir(), 'ok-cli-auth-'));
  homes.push(directory);
  return directory;
}
afterEach(async () => {
  await Promise.all(holders.splice(0).map(ended));
  await Promise.all(homes.splice(0).map((path) => rm(path, { recursive: true, force: true })));
});

it('serializes owners and releases a failed operation', async () => {
  const directory = await home();
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const order: string[] = [];
  const first = withCliAuthLock(directory, async () => {
    order.push('first');
    entered.resolve();
    await release.promise;
    throw new Error('failed');
  }).catch((error: unknown) => error);
  await entered.promise;
  const second = withCliAuthLock(directory, async () => {
    order.push('second');
  });
  await new Promise((resolve) => setTimeout(resolve, 60));
  expect(order).toEqual(['first']);
  release.resolve();
  await Promise.all([first, second]);
  expect(order).toEqual(['first', 'second']);
});

it('releases refresh ownership when its process crashes', async () => {
  const directory = await home();
  const module = new URL('./cli-auth.ts', import.meta.url).href;
  const child = spawn(
    process.execPath,
    [
      '--expose-gc',
      '--import',
      'tsx',
      '--input-type=module',
      '-e',
      `
    const { withCliAuthLock } = await import(${JSON.stringify(module)});
    await withCliAuthLock(${JSON.stringify(directory)}, async () => {
      setInterval(() => { if (global.gc) global.gc(); }, 20);
      process.stdout.write('locked\\n');
      await new Promise(() => {});
    });
  `,
    ],
    { stdio: ['ignore', 'pipe', 'pipe'] },
  );
  try {
    await new Promise<void>((resolve, reject) => {
      child.stdout.on('data', (data) => {
        if (String(data).includes('locked')) resolve();
      });
      child.once('error', reject);
      child.once('exit', (code) => reject(new Error(`Lock owner exited early: ${code}`)));
    });
    await expect(createCliCloudAuth(directory).status()).rejects.toMatchObject({
      name: 'CliAuthBusyError',
    });
    await expect(withCliAuthLock(directory, async () => true, 75)).rejects.toThrow('Another CLI');
    const exited = new Promise((resolve) => child.once('exit', resolve));
    child.kill('SIGKILL');
    await exited;
    await expect(withCliAuthLock(directory, async () => true)).resolves.toBe(true);
  } finally {
    child.kill('SIGKILL');
  }
});

it('ends a wait for the lock another process holds when its signal aborts, without running the operation', async () => {
  const directory = await home();
  const module = new URL('./cli-auth.ts', import.meta.url).href;
  const child = spawn(
    process.execPath,
    [
      '--import',
      'tsx',
      '--input-type=module',
      '-e',
      `
    const { withCliAuthLock } = await import(${JSON.stringify(module)});
    await withCliAuthLock(${JSON.stringify(directory)}, async () => {
      setInterval(() => {}, 1000);
      process.stdout.write('locked\\n');
      await new Promise(() => {});
    });
  `,
    ],
    { stdio: ['ignore', 'pipe', 'pipe'] },
  );
  holders.push(child);
  try {
    await new Promise<void>((resolve, reject) => {
      child.stdout.on('data', (data) => {
        if (String(data).includes('locked')) resolve();
      });
      child.once('error', reject);
      child.once('exit', (code) => reject(new Error(`Lock owner exited early: ${code}`)));
    });
    const controller = new AbortController();
    let ran = false;
    const waiting = withCliAuthLock(
      directory,
      async () => {
        ran = true;
      },
      Number.POSITIVE_INFINITY,
      controller.signal,
    );
    setImmediate(() => controller.abort());

    await expect(waiting).rejects.toMatchObject({ name: 'AbortError' });
    expect(ran).toBe(false);
  } finally {
    await ended(child);
  }
});

it('never treats a Desktop authorization as a standalone CLI login', async () => {
  const directory = await home();
  writeFederatedMcpPointer(directory, {
    resource: 'https://cloud.example/v1/mcp',
    issuer: 'https://issuer.example/auth',
    keyringService: 'desktop',
  });
  const records = new Map<string, StoredCloudCredential>();
  const store: CloudCredentialStore = {
    backend: async () => 'keyring',
    read: async (issuer, resource) => records.get(`${issuer}|${resource}`) ?? null,
    write: async (issuer, resource, record) => {
      records.set(`${issuer}|${resource}`, record);
      return 'durable' as const;
    },
    clear: async (issuer, resource) => {
      records.delete(`${issuer}|${resource}`);
    },
    list: async () => [],
  };
  const auth = createCliCloudAuth(directory, { store });
  expect(readCliCloudPointer(directory)).toBeUndefined();
  expect(await auth.status()).toEqual({ status: 'signed-out' });
  expect(await auth.token('https://cloud.example/v1/mcp')).toBeUndefined();
});

it('fails status with the keyring error and its cause, signed in before or not, on a machine whose system keyring has no reachable secret service', async () => {
  const directory = await home();
  const noBus = new Error(
    'zbus error: Failed to connect to address `unix:path=/run/user/0/bus`: No such file or directory (os error 2)',
  );
  const noService = new Error(
    'Platform failure: DBus error: Using X11 for dbus-daemon autolaunch was disabled at compile time, set your DBUS_SESSION_BUS_ADDRESS instead',
  );
  const store = createCloudCredentialStore({
    logger: { info: () => {}, warn: () => {}, debug: () => {} },
    loadKeyring: async () => ({
      Entry: class implements KeyringEntryLike {
        getPassword(): string | null {
          throw noService;
        }
        setPassword(): void {
          throw noService;
        }
        deletePassword(): boolean {
          throw noService;
        }
      },
      findCredentialsAsync: async () => {
        throw noBus;
      },
    }),
  });
  const auth = createCliCloudAuth(directory, {
    store,
    createAuth: (deps) =>
      createNativeAccountAuth({
        ...deps,
        fetchImpl: async () => {
          throw new Error('offline');
        },
      }),
  });
  await expect(auth.status()).rejects.toMatchObject({
    name: 'CloudKeyringUnavailableError',
    cause: noBus,
  });
  expect(await auth.token('https://cloud.example/v1/mcp')).toBeUndefined();
  await mkdir(cliCloudStateDirectory(directory), { recursive: true });
  await writeFile(
    join(cliCloudStateDirectory(directory), 'account.json'),
    JSON.stringify({
      resource: 'https://cloud.example/v1/mcp',
      issuer: 'https://issuer.example/auth',
      keyringService: 'cli',
    }),
  );
  expect(readCliCloudPointer(directory)).toMatchObject({
    resource: 'https://cloud.example/v1/mcp',
  });
  await expect(auth.status()).rejects.toMatchObject({
    name: 'CloudKeyringUnavailableError',
    cause: noBus,
  });
});

const ISSUER = 'https://ok-cloud-control-plane.preview.inkeep.com/auth';

function revocationStore(initial: Record<string, StoredCloudCredential>) {
  const records = new Map(Object.entries(initial));
  const store: CloudCredentialStore = {
    backend: async () => 'keyring',
    read: async (_issuer, resource) => records.get(resource) ?? null,
    write: async (_issuer, resource, record) => {
      records.set(resource, record);
      return 'durable' as const;
    },
    clear: async (_issuer, resource) => {
      records.delete(resource);
    },
    list: async () =>
      [...records.keys()].map((brainUrl) => ({ issuer: ISSUER, projectUrl: brainUrl })),
  };
  return { records, store };
}

function pendingRevocation(refreshToken: string): StoredCloudCredential {
  return {
    clientId: 'cli-client',
    refreshToken,
    accessToken: null,
    session: null,
    pendingRevocation: { endpoint: `${ISSUER}/revoke` },
  };
}

function signedIn(refreshToken: string): StoredSignIn {
  return {
    clientId: 'cli-client',
    refreshToken,
    accessToken: null,
    session: null,
    accountId: 'usr_clisignin001',
    accountEmail: null,
  };
}

async function writeCliPointer(directory: string, resource: string) {
  await mkdir(cliCloudStateDirectory(directory), { recursive: true });
  await writeFile(
    join(cliCloudStateDirectory(directory), 'account.json'),
    JSON.stringify({ resource, issuer: ISSUER, keyringService: 'cli' }),
  );
}

function issuerServer(revokeStatus: () => number) {
  const revoked: string[] = [];
  let signInNonce: string | null = null;
  const fetchImpl: NonNullable<Parameters<typeof createNativeAccountAuth>[0]['fetchImpl']> = async (
    url,
    init,
  ) => {
    const discovered = /^(https:\/\/[^/]+)\/\.well-known\/oauth-protected-resource\/mcp$/.exec(url);
    if (discovered)
      return Response.json({
        resource: `${discovered[1]}/mcp`,
        authorization_servers: [ISSUER],
      });
    if (url === `${ISSUER}/.well-known/openid-configuration`)
      return Response.json({
        issuer: ISSUER,
        authorization_endpoint: `${ISSUER}/authorize`,
        token_endpoint: `${ISSUER}/token`,
        revocation_endpoint: `${ISSUER}/revoke`,
        code_challenge_methods_supported: ['S256'],
      });
    const form = new URLSearchParams(String(init?.body));
    if (url === `${ISSUER}/revoke`) {
      revoked.push(form.get('token') ?? '');
      return new Response(null, { status: revokeStatus() });
    }
    if (url === `${ISSUER}/token`)
      return Response.json({
        access_token: 'new-access',
        refresh_token: 'new-refresh',
        expires_in: 600,
        id_token: `header.${Buffer.from(
          JSON.stringify({
            iss: ISSUER,
            aud: form.get('client_id'),
            exp: Math.floor(Date.now() / 1000) + 3600,
            sub: 'usr_clisignin001',
            nonce: signInNonce,
          }),
        ).toString('base64url')}.signature`,
      });
    throw new Error(`Unexpected request: ${url}`);
  };
  const openExternal = async (url: string) => {
    const authorization = new URL(url);
    expect(`${authorization.origin}${authorization.pathname}`).toBe(`${ISSUER}/authorize`);
    expect(authorization.searchParams.get('client_id')).toBe('ok-cli');
    signInNonce = authorization.searchParams.get('nonce');
  };
  return { fetchImpl, openExternal, revoked };
}

function issuerCli(
  directory: string,
  store: CloudCredentialStore,
  { fetchImpl, openExternal }: ReturnType<typeof issuerServer>,
  clearRetiredSignIn: (service: string) => Promise<{ removed: number }> = async () => ({
    removed: 0,
  }),
) {
  return createCliCloudAuth(directory, {
    store,
    openExternal,
    clearRetiredSignIn,
    createAuth: (deps) =>
      createNativeAccountAuth({
        ...deps,
        startLoopback: async () => ({
          port: 51234,
          redirectUri: 'http://127.0.0.1:51234/callback',
          waitForCode: async () => 'code',
          close: () => {},
        }),
        fetchImpl,
      }),
  });
}

const SERVER_A = 'https://ok-cloud-text-pilot.openknowledge-pilot.workers.dev';
const SERVER_B = 'https://openknowledge-app.openknowledge-pilot.workers.dev';

it('refuses a server that advertises another deployment’s trusted issuer before opening the browser', async () => {
  const directory = await home();
  const { store, records } = revocationStore({});
  const server = issuerServer(() => 200);
  const openExternal = vi.fn(server.openExternal);
  const auth = issuerCli(directory, store, { ...server, openExternal });

  expect(await auth.login('https://other.example')).toBe(false);
  expect(openExternal).not.toHaveBeenCalled();
  expect(readCliCloudPointer(directory)).toBeUndefined();
  expect(records.size).toBe(0);
});

it('withholds a saved CLI sign-in from an unrelated server for both token requests', async () => {
  const directory = await home();
  const resource = 'https://other.example/v1/mcp';
  const { store } = revocationStore({
    [resource]: {
      ...signedIn('old-refresh'),
      accessToken: { token: 'old-access', expiresAt: Date.now() + 600_000 },
    },
  });
  await writeCliPointer(directory, resource);
  const auth = issuerCli(
    directory,
    store,
    issuerServer(() => 200),
  );

  expect(await auth.token(resource)).toBeUndefined();
  expect(await auth.token(`${new URL(ISSUER).origin}/v1`)).toBeUndefined();
});

it('revokes a saved sign-in at its original issuer even when the server is now refused', async () => {
  const directory = await home();
  const resource = 'https://other.example/v1/mcp';
  const { records, store } = revocationStore({ [resource]: signedIn('old-refresh') });
  await writeCliPointer(directory, resource);
  const server = issuerServer(() => 200);
  const auth = issuerCli(directory, store, server);

  expect(await auth.logout()).toBe('revoked');
  expect(server.revoked).toEqual(['old-refresh']);
  expect(records.has(resource)).toBe(false);
  expect(readCliCloudPointer(directory)).toBeUndefined();
});

it.each([200, 401, 503])(
  'logout reports revocation status %s and removes the account pointer, keeping only a pending revocation to retry',
  async (status) => {
    const directory = await home();
    const resource = `${SERVER_A}/v1/mcp`;
    const { records, store } = revocationStore({ [resource]: signedIn('old-refresh') });
    await writeCliPointer(directory, resource);
    const server = issuerServer(() => status);
    const auth = issuerCli(directory, store, server);
    refreshDiscoverySkill(
      directory,
      () => undefined,
      {
        kind: 'complete',
        account: `${ISSUER}|${resource}|user-a`,
        projects: [{ name: 'wine' }],
      },
      brainCliProductName(),
    );
    expect(await auth.logout()).toBe(
      status === 200 ? 'revoked' : status === 503 ? 'pending' : 'terminal',
    );
    expect(server.revoked).toEqual(['old-refresh']);
    expect(readCliCloudPointer(directory)).toBeUndefined();
    expect(cachedDiscoveryCatalog(directory, brainCliProduct())).toEqual({ kind: 'signed-out' });
    expect(records.has(resource)).toBe(status === 503);
    if (status === 503) expect(records.get(resource)?.pendingRevocation).toBeDefined();
    expect(await auth.status()).toEqual({ status: 'signed-out' });
  },
);

it('signs in to another server while the previous server still holds a pending revocation, and keeps that revocation', async () => {
  const directory = await home();
  const previous = `${SERVER_A}/v1/mcp`;
  const { records, store } = revocationStore({ [previous]: pendingRevocation('a-refresh') });
  await writeCliPointer(directory, previous);
  const server = issuerServer(() => 503);
  const auth = issuerCli(directory, store, server);
  await expect(auth.login(SERVER_B)).resolves.toBe(true);
  expect(readCliCloudPointer(directory)?.resource).toBe(`${SERVER_B}/v1/mcp`);
  expect(records.get(previous)?.pendingRevocation).toEqual({
    endpoint: `${ISSUER}/revoke`,
  });
  expect(records.get(`${SERVER_B}/v1/mcp`)).toMatchObject({ refreshToken: 'new-refresh' });
  expect(server.revoked).toEqual(['a-refresh']);
});

it("a later status run retries another server's pending revocation and clears it once that server answers", async () => {
  const directory = await home();
  const previous = `${SERVER_A}/v1/mcp`;
  const current = `${SERVER_B}/v1/mcp`;
  const { records, store } = revocationStore({
    [previous]: pendingRevocation('a-refresh'),
    [current]: signedIn('b-refresh'),
  });
  await writeCliPointer(directory, current);
  let revokeStatus = 503;
  const server = issuerServer(() => revokeStatus);
  const auth = issuerCli(directory, store, server);
  expect(await auth.status()).toMatchObject({ status: 'signed-in' });
  expect(server.revoked).toEqual(['a-refresh']);
  expect(records.get(previous)?.pendingRevocation).toBeDefined();
  revokeStatus = 200;
  expect(await auth.status()).toMatchObject({ status: 'signed-in' });
  expect(server.revoked).toEqual(['a-refresh', 'a-refresh']);
  expect(records.has(previous)).toBe(false);
  expect(readCliCloudPointer(directory)?.resource).toBe(current);
});

it("token and pointer lookups, which brain commands and the MCP bridge make per request, never retry another server's pending revocation", async () => {
  const directory = await home();
  const previous = `${SERVER_A}/v1/mcp`;
  const current = `${SERVER_B}/v1/mcp`;
  const { records, store } = revocationStore({
    [previous]: pendingRevocation('a-refresh'),
    [current]: signedIn('b-refresh'),
  });
  await writeCliPointer(directory, current);
  const server = issuerServer(() => 200);
  const auth = issuerCli(directory, store, server);
  expect(await auth.pointer()).toMatchObject({ resource: current });
  expect(await auth.token(current)).toMatchObject({ token: 'new-access' });
  expect(server.revoked).toEqual([]);
  expect(records.get(previous)?.pendingRevocation).toBeDefined();
});

it('renewing the saved session on a token request leaves the current account pointer in place', async () => {
  const directory = await home();
  const resource = `${SERVER_B}/v1/mcp`;
  const { store } = revocationStore({ [resource]: signedIn('old-refresh') });
  const auth = issuerCli(
    directory,
    store,
    issuerServer(() => 200),
  );
  expect(await auth.pointer()).toMatchObject({ resource });
  const path = cliCloudPointerPath(directory);
  const before = await stat(path);

  expect(await auth.token(resource)).toMatchObject({ token: 'new-access' });
  expect(await stat(path)).toMatchObject({ ino: before.ino, mtimeMs: before.mtimeMs });
});

it('a login that renews the saved session publishes the same account pointer again for running hosts', async () => {
  const directory = await home();
  const resource = `${SERVER_B}/v1/mcp`;
  const { store } = revocationStore({ [resource]: signedIn('old-refresh') });
  const auth = issuerCli(
    directory,
    store,
    issuerServer(() => 200),
  );
  const pointer = await auth.pointer();
  expect(pointer).toMatchObject({ resource });
  const path = cliCloudPointerPath(directory);
  const before = await stat(path);

  expect(await auth.login(SERVER_B)).toBe(true);
  expect((await stat(path)).ino).not.toBe(before.ino);
  expect(JSON.parse(await readFile(path, 'utf8'))).toEqual(pointer);
});

it('a browser login publishes the account pointer once, so running hosts see one sign-in', async () => {
  const directory = await home();
  const { store } = revocationStore({});
  const auth = issuerCli(
    directory,
    store,
    issuerServer(() => 200),
  );
  const pointer = cliCloudPointerPath(directory);
  vi.mocked(atomicWriteFileSync).mockClear();

  expect(await auth.login(SERVER_B)).toBe(true);
  expect(readCliCloudPointer(directory)?.resource).toBe(`${SERVER_B}/v1/mcp`);
  expect(
    vi.mocked(atomicWriteFileSync).mock.calls.filter(([path]) => path === pointer),
  ).toHaveLength(1);
});

it('a login that renews a session whose account pointer was missing publishes the pointer once, after the renewal', async () => {
  const directory = await home();
  const resource = `${SERVER_B}/v1/mcp`;
  const { store } = revocationStore({ [resource]: signedIn('old-refresh') });
  const pointer = cliCloudPointerPath(directory);
  const server = issuerServer(() => 200);
  const pointerAtRenewal: boolean[] = [];
  const auth = issuerCli(directory, store, {
    ...server,
    fetchImpl: async (url, init) => {
      if (url === `${ISSUER}/token`) pointerAtRenewal.push(existsSync(pointer));
      return server.fetchImpl(url, init);
    },
  });
  vi.mocked(atomicWriteFileSync).mockClear();

  expect(await auth.login(SERVER_B)).toBe(true);
  expect(pointerAtRenewal).toEqual([false]);
  expect(readCliCloudPointer(directory)?.resource).toBe(resource);
  expect(
    vi.mocked(atomicWriteFileSync).mock.calls.filter(([path]) => path === pointer),
  ).toHaveLength(1);
});

it('a login refused for another server still restores the missing pointer of the saved sign-in', async () => {
  const directory = await home();
  const resource = `${SERVER_A}/v1/mcp`;
  const { store } = revocationStore({ [resource]: signedIn('old-refresh') });
  const auth = issuerCli(
    directory,
    store,
    issuerServer(() => 200),
  );

  await expect(auth.login(SERVER_B)).rejects.toThrow(
    'Sign out of the current CLI account before changing servers.',
  );
  expect(readCliCloudPointer(directory)?.resource).toBe(resource);
});

it('a login whose renewal fails without ending the sign-in still restores its missing pointer', async () => {
  const directory = await home();
  const resource = `${SERVER_B}/v1/mcp`;
  const { records, store } = revocationStore({ [resource]: signedIn('old-refresh') });
  const server = issuerServer(() => 200);
  const auth = issuerCli(directory, store, {
    ...server,
    fetchImpl: async (url, init) =>
      url === `${ISSUER}/token` ? new Response(null, { status: 503 }) : server.fetchImpl(url, init),
  });

  await expect(auth.login(SERVER_B)).rejects.toThrow('status 503');
  expect(records.has(resource)).toBe(true);
  expect(readCliCloudPointer(directory)?.resource).toBe(resource);
});

it('a login whose renewal ends the recovered sign-in leaves no pointer and no cached brain names', async () => {
  const directory = await home();
  const resource = `${SERVER_B}/v1/mcp`;
  const { records, store } = revocationStore({ [resource]: signedIn('old-refresh') });
  const server = issuerServer(() => 200);
  const auth = issuerCli(directory, store, {
    ...server,
    fetchImpl: async (url, init) =>
      url === `${ISSUER}/token`
        ? Response.json({ error: 'invalid_client' }, { status: 400 })
        : server.fetchImpl(url, init),
  });
  refreshDiscoverySkill(
    directory,
    () => undefined,
    {
      kind: 'complete',
      account: `${ISSUER}|${resource}|user-a`,
      projects: [{ name: 'wine' }],
    },
    brainCliProductName(),
  );

  await expect(auth.login(SERVER_B)).rejects.toThrow('invalid_client');
  expect(records.has(resource)).toBe(false);
  expect(readCliCloudPointer(directory)).toBeUndefined();
  expect(cachedDiscoveryCatalog(directory, brainCliProduct())).toEqual({ kind: 'signed-out' });
});

it.each([
  ['missing', false],
  ['saved', true],
])(
  'a login whose refused renewal leaves the revocation pending ends the sign-in whose pointer was %s, keeping the pending revocation',
  async (_label, pointerSaved) => {
    const directory = await home();
    const resource = `${SERVER_B}/v1/mcp`;
    const { records, store } = revocationStore({ [resource]: signedIn('old-refresh') });
    if (pointerSaved) await writeCliPointer(directory, resource);
    const server = issuerServer(() => 503);
    const auth = issuerCli(directory, store, {
      ...server,
      fetchImpl: async (url, init) =>
        url === `${ISSUER}/token`
          ? Response.json({ error: 'invalid_grant' }, { status: 400 })
          : server.fetchImpl(url, init),
    });
    refreshDiscoverySkill(
      directory,
      () => undefined,
      {
        kind: 'complete',
        account: `${ISSUER}|${resource}|user-a`,
        projects: [{ name: 'wine' }],
      },
      brainCliProductName(),
    );

    await expect(auth.login(SERVER_B)).rejects.toThrow('could not yet be revoked');
    expect(server.revoked).toEqual(['old-refresh']);
    expect(records.get(resource)?.pendingRevocation).toBeDefined();
    expect(readCliCloudPointer(directory)).toBeUndefined();
    expect(existsSync(cliCloudPointerPath(directory))).toBe(false);
    expect(cachedDiscoveryCatalog(directory, brainCliProduct())).toEqual({ kind: 'signed-out' });
  },
);

function faultAfterPendingRevocationWrite(
  store: CloudCredentialStore,
  fault: () => Promise<void>,
): CloudCredentialStore {
  let armed = true;
  return {
    ...store,
    async write(issuer, resource, record, options) {
      const result = await store.write(issuer, resource, record, options);
      if (armed && record.pendingRevocation !== undefined) {
        armed = false;
        await fault();
      }
      return result;
    },
  };
}

const accountFileFaults = {
  read: {
    apply: (directory: string) => chmod(cliCloudPointerPath(directory), 0o000),
    restore: (directory: string) => chmod(cliCloudPointerPath(directory), 0o600),
  },
  deleted: {
    apply: (directory: string) => chmod(cliCloudStateDirectory(directory), 0o500),
    restore: (directory: string) => chmod(cliCloudStateDirectory(directory), 0o700),
  },
};

it.skipIf(process.platform === 'win32' || process.getuid?.() === 0).each([
  ['read', accountFileFaults.read],
  ['deleted', accountFileFaults.deleted],
])(
  'a login whose refused renewal saves a pending revocation still asks the issuer to revoke it when the account file cannot be %s, and the next command ends that sign-in',
  async (_label, fault) => {
    const directory = await home();
    const resource = `${SERVER_B}/v1/mcp`;
    const { records, store } = revocationStore({ [resource]: signedIn('old-refresh') });
    await writeCliPointer(directory, resource);
    onTestFinished(() => fault.restore(directory).catch(() => undefined));
    const server = issuerServer(() => 503);
    const auth = issuerCli(
      directory,
      faultAfterPendingRevocationWrite(store, () => fault.apply(directory)),
      {
        ...server,
        fetchImpl: async (url, init) =>
          url === `${ISSUER}/token`
            ? Response.json({ error: 'invalid_grant' }, { status: 400 })
            : server.fetchImpl(url, init),
      },
    );
    refreshDiscoverySkill(
      directory,
      () => undefined,
      {
        kind: 'complete',
        account: `${ISSUER}|${resource}|user-a`,
        projects: [{ name: 'wine' }],
      },
      brainCliProductName(),
    );

    await expect(auth.login(SERVER_B)).rejects.toThrow('could not yet be revoked');
    expect(server.revoked).toEqual(['old-refresh']);
    expect(records.get(resource)?.pendingRevocation).toBeDefined();
    expect(existsSync(cliCloudPointerPath(directory))).toBe(true);

    await fault.restore(directory);
    expect(await auth.pointer()).toBeUndefined();
    expect(existsSync(cliCloudPointerPath(directory))).toBe(false);
    expect(records.get(resource)?.pendingRevocation).toBeDefined();
    expect(cachedDiscoveryCatalog(directory, brainCliProduct())).toEqual({ kind: 'signed-out' });
  },
);

it.skipIf(process.platform === 'win32' || process.getuid?.() === 0)(
  'logout revokes the sign-in when the account file cannot be read after the pending revocation is saved',
  async () => {
    const directory = await home();
    const resource = `${SERVER_B}/v1/mcp`;
    const { records, store } = revocationStore({ [resource]: signedIn('old-refresh') });
    await writeCliPointer(directory, resource);
    onTestFinished(() => accountFileFaults.read.restore(directory).catch(() => undefined));
    const server = issuerServer(() => 200);
    const auth = issuerCli(
      directory,
      faultAfterPendingRevocationWrite(store, () => accountFileFaults.read.apply(directory)),
      server,
    );

    expect(await auth.logout()).toBe('revoked');
    expect(server.revoked).toEqual(['old-refresh']);
    expect([...records.keys()]).toEqual([]);
    expect(existsSync(cliCloudPointerPath(directory))).toBe(false);
  },
);

it('logout also deletes the sign-in an earlier version saved under the hyphenated service of the earlier home', async () => {
  const directory = await home();
  const resource = `${SERVER_A}/v1/mcp`;
  const { store } = revocationStore({ [resource]: signedIn('old-refresh') });
  await writeCliPointer(directory, resource);
  const cleared: string[] = [];
  const auth = issuerCli(
    directory,
    store,
    issuerServer(() => 200),
    async (service) => {
      cleared.push(service);
      return { removed: 1 };
    },
  );

  await auth.logout();

  expect(cleared).toEqual(retiredCliCloudKeyringServices(directory));
  expect(cleared).toEqual([expect.stringMatching(/^open-knowledge-standalone-cli-[0-9a-f]{16}$/)]);
});

it('logout keeps exiting pending while any revocation is still pending, and reports revoked once the server answers', async () => {
  const directory = await home();
  const previous = `${SERVER_A}/v1/mcp`;
  const current = `${SERVER_B}/v1/mcp`;
  const { records, store } = revocationStore({
    [previous]: pendingRevocation('a-refresh'),
    [current]: signedIn('b-refresh'),
  });
  await writeCliPointer(directory, current);
  let revokeStatus = 503;
  const server = issuerServer(() => revokeStatus);
  const auth = issuerCli(directory, store, server);
  expect(await auth.logout()).toBe('pending');
  expect(readCliCloudPointer(directory)).toBeUndefined();
  expect(await auth.logout()).toBe('pending');
  expect(server.revoked).toEqual(['a-refresh', 'b-refresh', 'a-refresh', 'b-refresh']);
  revokeStatus = 200;
  expect(await auth.logout()).toBe('revoked');
  expect([...records.keys()]).toEqual([]);
  expect(await auth.logout()).toBe('revoked');
});

it('a pointer lookup returns the saved CLI pointer when the credential store cannot be listed', async () => {
  const directory = await home();
  const resource = `${SERVER_B}/v1/mcp`;
  const { store } = revocationStore({ [resource]: signedIn('b-refresh') });
  await writeCliPointer(directory, resource);
  const auth = issuerCli(
    directory,
    {
      ...store,
      list: async () => {
        throw new CloudKeyringUnavailableError(new Error('no secret service'));
      },
    },
    issuerServer(() => 200),
  );
  expect(await auth.pointer()).toMatchObject({ resource });
});

it('keeps a CLI pointer whose saved sign-in the credential store cannot read, as before', async () => {
  const directory = await home();
  const resource = `${SERVER_B}/v1/mcp`;
  const { store } = revocationStore({});
  await writeCliPointer(directory, resource);
  const auth = issuerCli(
    directory,
    {
      ...store,
      read: async () => {
        throw new CloudKeyringReadError(new Error('keychain access denied'), true);
      },
    },
    issuerServer(() => 200),
  );
  expect(await auth.pointer()).toMatchObject({ resource });
});

it('a store clear that removes the CLI sign-in, such as a refused stored refresh, clears cached brain names', async () => {
  const directory = await home();
  const issuer = 'https://issuer.example/auth';
  const resource = 'https://cloud.example/v1/mcp';
  const record: StoredCloudCredential = {
    clientId: 'cli-client',
    refreshToken: 'refresh',
    accessToken: null,
    session: null,
    accountEmail: null,
  };
  let stored: StoredCloudCredential | null = record;
  const store: CloudCredentialStore = {
    backend: async () => 'keyring',
    read: async () => stored,
    write: async (_issuer, _resource, next) => {
      stored = next;
      return 'durable' as const;
    },
    clear: async () => {
      stored = null;
    },
    list: async () => (stored ? [{ issuer, projectUrl: resource }] : []),
  };
  let authStore: CloudCredentialStore | undefined;
  const auth = createCliCloudAuth(directory, {
    store,
    createAuth: (deps) => {
      authStore = deps.store;
      return createNativeAccountAuth(deps);
    },
  });
  expect(await auth.pointer()).toMatchObject({ resource, issuer });
  refreshDiscoverySkill(
    directory,
    () => undefined,
    {
      kind: 'complete',
      account: `${issuer}|${resource}|user-a`,
      projects: [{ name: 'wine' }],
    },
    brainCliProductName(),
  );
  expect(cachedDiscoveryCatalog(directory, brainCliProduct()).kind).toBe('complete');
  await authStore?.clear(issuer, resource);
  expect(readCliCloudPointer(directory)).toBeUndefined();
  expect(cachedDiscoveryCatalog(directory, brainCliProduct())).toEqual({ kind: 'signed-out' });
});

it('a CLI login clears cached brain names, so an account switch on the same Cloud cannot inherit them', async () => {
  const directory = await home();
  const store: CloudCredentialStore = {
    backend: async () => 'keyring',
    read: async () => null,
    write: async () => 'durable',
    clear: async () => undefined,
    list: async () => [],
  };
  const auth = createCliCloudAuth(directory, {
    store,
    createAuth: () =>
      ({
        ensure: async () => true,
        resumePendingRevocations: async () => undefined,
        close: () => undefined,
      }) as unknown as NativeAccountAuth,
  });
  refreshDiscoverySkill(
    directory,
    () => undefined,
    {
      kind: 'complete',
      account: 'https://issuer.example/auth|https://cloud.example/v1/mcp|user-a',
      projects: [{ name: 'wine' }],
    },
    brainCliProductName(),
  );
  await expect(auth.login('https://cloud.example')).resolves.toBe(true);
  expect(cachedDiscoveryCatalog(directory, brainCliProduct())).toEqual({ kind: 'signed-out' });
});

async function browserLoginFixture(launch: (done: (error: Error | null) => void) => () => void) {
  const directory = await home();
  const origin = 'https://control.inkeep.com';
  const issuer = `${origin}/auth`;
  const resource = `${origin}/v1/mcp`;
  const code = Promise.withResolvers<string>();
  const waiting = Promise.withResolvers<void>();
  const close = vi.fn();
  const stderr = vi.spyOn(process.stderr, 'write').mockReturnValue(true);
  onTestFinished(() => stderr.mockRestore());
  let authorizeUrl = '';
  vi.mocked(launchCloudLoginUrl).mockImplementation((url, done) => {
    expect(new URL(url).searchParams.get('client_id')).toBe('ok-cli');
    authorizeUrl = url;
    return launch(done);
  });
  let record: StoredCloudCredential | null = null;
  const store: CloudCredentialStore = {
    backend: async () => 'keyring',
    read: async () => record,
    write: async (_issuer, _resource, value) => {
      record = value;
      return 'durable' as const;
    },
    clear: async () => {
      record = null;
    },
    list: async () => [],
  };
  const json = (value: unknown) => Response.json(value);
  const auth = createCliCloudAuth(directory, {
    store,
    createAuth: (deps) =>
      createNativeAccountAuth({
        ...deps,
        startLoopback: async () => ({
          port: 51234,
          redirectUri: 'http://127.0.0.1:51234/callback',
          waitForCode: () => {
            waiting.resolve();
            return code.promise;
          },
          close,
        }),
        fetchImpl: async (url, init) => {
          if (url === `${new URL(resource).origin}/.well-known/oauth-protected-resource/mcp`)
            return json({
              resource: `${new URL(resource).origin}/mcp`,
              authorization_servers: [issuer],
            });
          if (url === `${issuer}/.well-known/openid-configuration`)
            return json({
              issuer,
              authorization_endpoint: `${issuer}/authorize`,
              token_endpoint: `${issuer}/token`,
              code_challenge_methods_supported: ['S256'],
            });
          if (url === `${issuer}/token`) {
            expect(new URLSearchParams(String(init?.body)).get('client_id')).toBe('ok-cli');
            return json({
              access_token: 'cli-access',
              refresh_token: 'cli-refresh',
              expires_in: 600,
              id_token: `header.${Buffer.from(
                JSON.stringify({
                  iss: issuer,
                  aud: 'ok-cli',
                  exp: Math.floor(Date.now() / 1000) + 3600,
                  sub: 'usr_clisignin001',
                  nonce: new URL(authorizeUrl).searchParams.get('nonce'),
                }),
              ).toString('base64url')}.signature`,
            });
          }
          throw new Error(`Unexpected request: ${url}`);
        },
      }),
  });
  const saysOpenManually = () =>
    stderr.mock.calls.some(([message]) => String(message).includes('manually'));
  return {
    auth,
    close,
    code,
    directory,
    origin,
    record: () => record,
    resource,
    saysOpenManually,
    waiting: waiting.promise,
  };
}

it('keeps manual CLI login available when no browser opener exists', async () => {
  const f = await browserLoginFixture((done) => {
    done(new Error('xdg-open missing'));
    return () => {};
  });
  const login = f.auth.login(f.origin);
  await Promise.race([
    f.waiting,
    login.then(() => {
      throw new Error('Login finished before accepting a callback');
    }),
  ]);
  expect(f.close).not.toHaveBeenCalled();
  expect(f.saysOpenManually()).toBe(true);
  f.code.resolve('manual-code');
  await login;
  expect(f.record()).toMatchObject({ clientId: 'ok-cli', refreshToken: 'cli-refresh' });
  expect(readCliCloudPointer(f.directory)?.resource).toBe(f.resource);
  expect(f.close).toHaveBeenCalled();
});

it('lets go of a browser opener that is still running once CLI login finishes, and stays quiet about its later exit', async () => {
  let openerExited: (error: Error | null) => void = () => {};
  const release = vi.fn();
  const f = await browserLoginFixture((done) => {
    openerExited = done;
    return release;
  });
  const login = f.auth.login(f.origin);
  await f.waiting;
  f.code.resolve('browser-code');
  await expect(login).resolves.toBe(true);
  expect(f.record()).toMatchObject({ clientId: 'ok-cli', refreshToken: 'cli-refresh' });
  expect(release).toHaveBeenCalledOnce();
  openerExited(new Error('xdg-open exited with code 4'));
  expect(f.saysOpenManually()).toBe(false);
});

it('reports status immediately while another auth operation owns the lock', async () => {
  const directory = await home();
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const owner = withCliAuthLock(directory, async () => {
    entered.resolve();
    await release.promise;
  });
  await entered.promise;
  try {
    const result = createCliCloudAuth(directory).status();
    await expect(
      Promise.race([
        result,
        new Promise((_, reject) => setTimeout(() => reject(new Error('status waited')), 100)),
      ]),
    ).rejects.toMatchObject({ name: 'CliAuthBusyError' });
  } finally {
    release.resolve();
    await owner;
  }
});

it.each([true, false])(
  'keeps deferred-logout state, without adopting it as the CLI sign-in, until revocation succeeds (available: %s)',
  async (available) => {
    const directory = await home();
    const issuer = 'https://control.inkeep.com/auth';
    const resource = 'https://cloud.example/v1/mcp';
    let record: StoredCloudCredential | null = {
      clientId: 'cli-client',
      refreshToken: 'old-refresh',
      accessToken: null,
      session: null,
      accountEmail: null,
      pendingRevocation: { endpoint: `${issuer}/revoke` },
    };
    const store: CloudCredentialStore = {
      backend: async () => 'keyring',
      read: async () => record,
      write: async (_issuer, _resource, next) => {
        record = next;
        return 'durable' as const;
      },
      clear: async () => {
        record = null;
      },
      list: async () => (record ? [{ issuer, projectUrl: resource }] : []),
    };
    const revoked: string[] = [];
    const auth = createCliCloudAuth(directory, {
      store,
      createAuth: (deps) =>
        createNativeAccountAuth({
          ...deps,
          fetchImpl: async (url, init) => {
            if (url === `${new URL(resource).origin}/.well-known/oauth-protected-resource/mcp`)
              return Response.json({
                resource: `${new URL(resource).origin}/mcp`,
                authorization_servers: [issuer],
              });
            if (url === `${issuer}/.well-known/openid-configuration`)
              return Response.json({
                issuer,
                authorization_endpoint: `${issuer}/authorize`,
                token_endpoint: `${issuer}/token`,
                revocation_endpoint: `${issuer}/revoke`,
                code_challenge_methods_supported: ['S256'],
              });
            if (String(url).includes('release')) return new Response(null, { status: 404 });
            expect(url).toBe(`${issuer}/revoke`);
            revoked.push(new URLSearchParams(String(init?.body)).get('token') ?? '');
            return new Response(null, { status: available ? 200 : 503 });
          },
        }),
    });
    expect(await auth.pointer()).toBeUndefined();
    expect(readCliCloudPointer(directory)).toBeUndefined();
    expect(revoked).toEqual([]);
    expect(await auth.status()).toEqual({ status: 'signed-out' });
    expect(revoked).toEqual(['old-refresh']);
    if (available) expect(record).toBeNull();
    else expect(record?.pendingRevocation).toBeDefined();
    expect(readCliCloudPointer(directory)).toBeUndefined();
  },
);

it.each([false, true])(
  'retries legacy cleanup on the next one-shot CLI login (restart: %s)',
  async (restart) => {
    const directory = await home();
    const origin = 'https://control.inkeep.com';
    const issuer = `${origin}/auth`;
    const legacyResource = `${origin}/projects/00000000-0000-0000-0000-000000000001`;
    const records = new Map<string, StoredCloudCredential>([
      [
        legacyResource,
        {
          clientId: 'legacy-cli',
          refreshToken: 'legacy-refresh',
          accessToken: null,
          session: null,
          pendingRevocation: { endpoint: `${issuer}/revoke` },
        },
      ],
    ]);
    const store: CloudCredentialStore = {
      backend: async () => 'keyring',
      read: async (_issuer, resource) => records.get(resource) ?? null,
      write: async (_issuer, resource, record) => {
        records.set(resource, record);
        return 'durable' as const;
      },
      clear: async (_issuer, resource) => {
        records.delete(resource);
      },
      list: async () => [...records.keys()].map((brainUrl) => ({ issuer, projectUrl: brainUrl })),
    };
    let revokeStatus = 500;
    const revoked: string[] = [];
    const grants: string[] = [];
    let signInNonce: string | null = null;
    const fetchImpl: NonNullable<
      Parameters<typeof createNativeAccountAuth>[0]['fetchImpl']
    > = async (url, init) => {
      if (url === `${origin}/.well-known/oauth-protected-resource/mcp`)
        return Response.json({
          resource: `${origin}/mcp`,
          authorization_servers: [issuer],
        });
      if (url === `${issuer}/.well-known/openid-configuration`)
        return Response.json({
          issuer,
          authorization_endpoint: `${issuer}/authorize`,
          token_endpoint: `${issuer}/token`,
          revocation_endpoint: `${issuer}/revoke`,
          code_challenge_methods_supported: ['S256'],
        });
      const form = new URLSearchParams(String(init?.body));
      if (url === `${issuer}/revoke`) {
        revoked.push(form.get('token') ?? '');
        return new Response(null, { status: revokeStatus });
      }
      if (url === `${issuer}/token`) {
        grants.push(form.get('grant_type') ?? '');
        return Response.json({
          access_token: 'new-access',
          refresh_token: 'new-refresh',
          expires_in: 600,
          id_token: `header.${Buffer.from(
            JSON.stringify({
              iss: issuer,
              aud: form.get('client_id'),
              exp: Math.floor(Date.now() / 1000) + 3600,
              sub: 'usr_clisignin001',
              nonce: signInNonce,
            }),
          ).toString('base64url')}.signature`,
        });
      }
      throw new Error(`Unexpected request: ${url}`);
    };
    const openExternal = vi.fn(async (url: string) => {
      const authorization = new URL(url);
      expect(`${authorization.origin}${authorization.pathname}`).toBe(`${issuer}/authorize`);
      expect(authorization.searchParams.get('client_id')).toBe('ok-cli');
      signInNonce = authorization.searchParams.get('nonce');
    });
    const makeCli = () =>
      createCliCloudAuth(directory, {
        store,
        openExternal,
        createAuth: (deps) =>
          createNativeAccountAuth({
            ...deps,
            startLoopback: async () => ({
              port: 51234,
              redirectUri: 'http://127.0.0.1:51234/callback',
              waitForCode: async () => 'code',
              close: () => {},
            }),
            fetchImpl,
          }),
      });
    const cli = makeCli();
    await expect(cli.login(origin)).rejects.toThrow('Retry signing in shortly');
    expect(revoked).toEqual(['legacy-refresh']);
    expect(openExternal).not.toHaveBeenCalled();
    expect(records.get(legacyResource)?.pendingRevocation).toEqual({
      endpoint: `${issuer}/revoke`,
    });
    revokeStatus = 200;
    if (restart) {
      const vault = join(directory, 'credentials.json');
      await writeFile(vault, JSON.stringify([...records]));
      const server = createServer(async (request, response) => {
        const chunks: Buffer[] = [];
        for await (const chunk of request) chunks.push(Buffer.from(chunk));
        const { url, body, browser } = JSON.parse(Buffer.concat(chunks).toString());
        const result = browser
          ? await openExternal(url).then(() => new Response(null, { status: 204 }))
          : await fetchImpl(url, { body });
        response.writeHead(result.status, Object.fromEntries(result.headers));
        response.end(await result.text());
      });
      await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
      const address = server.address();
      if (!address || typeof address === 'string') throw new Error('Missing fixture address');
      const module = new URL('./cli-auth.ts', import.meta.url).href;
      try {
        await promisify(execFile)(
          process.execPath,
          [
            '--import',
            'tsx',
            '--input-type=module',
            '-e',
            `
          import { readFileSync, writeFileSync } from 'node:fs';
          import { createNativeAccountAuth } from '@inkeep/openknowledge-core/cloud-auth';
          const { createCliCloudAuth } = await import(${JSON.stringify(module)});
          const vault = ${JSON.stringify(vault)};
          const issuer = ${JSON.stringify(issuer)};
          const read = () => new Map(JSON.parse(readFileSync(vault, 'utf8')));
          const save = records => writeFileSync(vault, JSON.stringify([...records]));
          const store = {
            backend: async () => 'keyring',
            read: async (_, resource) => read().get(resource) ?? null,
            write: async (_, resource, record) => { const records = read(); records.set(resource, record); save(records); return 'durable'; },
            clear: async (_, resource) => { const records = read(); records.delete(resource); save(records); },
            list: async () => [...read().keys()].map(projectUrl => ({ issuer, projectUrl })),
          };
          const browser = Promise.withResolvers();
          const cli = createCliCloudAuth(${JSON.stringify(directory)}, {
            store, openExternal: async (url) => { await fetch('http://127.0.0.1:${address.port}', { method: 'POST', body: JSON.stringify({ url, browser: true }) }); browser.resolve(); },
            createAuth: deps => createNativeAccountAuth({
              ...deps,
              startLoopback: async () => ({ port: 51234, redirectUri: 'http://127.0.0.1:51234/callback', waitForCode: () => browser.promise.then(() => 'code'), close: () => {} }),
              fetchImpl: (url, init) => fetch('http://127.0.0.1:${address.port}', { method: 'POST', body: JSON.stringify({ url, body: String(init?.body ?? '') }) }),
            }),
          });
          if (!await cli.login(${JSON.stringify(origin)})) throw new Error('Sign-in failed');
        `,
          ],
          { timeout: 15_000 },
        );
        records.clear();
        for (const [resource, record] of JSON.parse(await readFile(vault, 'utf8')))
          records.set(resource, record);
      } finally {
        await new Promise<void>((resolve, reject) =>
          server.close((error) => (error ? reject(error) : resolve())),
        );
      }
    } else {
      await expect(cli.login(origin)).resolves.toBe(true);
    }
    expect(revoked).toEqual(['legacy-refresh', 'legacy-refresh']);
    expect(grants).toEqual(['authorization_code']);
    expect(records.has(legacyResource)).toBe(false);
    expect(records.get(`${origin}/v1/mcp`)?.clientId).toBe('ok-cli');
    expect(readCliCloudPointer(directory)?.resource).toBe(`${origin}/v1/mcp`);
  },
);

it('OSS leaves another terminal server dormant during recovery and logout', async () => {
  const directory = ossInstall('https://s.example');
  const resource = 'https://b.example/mcp';
  const { store, records } = revocationStore({ [resource]: signedIn('fixture') });
  const reads = vi.spyOn(store, 'read');
  await mkdir(cliCloudStateDirectory(directory), { recursive: true });
  const bytes = JSON.stringify({ resource, issuer: ISSUER, keyringService: 'other' });
  await writeFile(cliCloudPointerPath(directory), bytes);
  const auth = createCliCloudAuth(directory, { store });
  expect(await auth.pointer()).toBeUndefined();
  expect(await auth.logout()).toBe('revoked');
  expect(reads).not.toHaveBeenCalled();
  expect(records.has(resource)).toBe(true);
  expect(await readFile(cliCloudPointerPath(directory), 'utf8')).toBe(bytes);
});
