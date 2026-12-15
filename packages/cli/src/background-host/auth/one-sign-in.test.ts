import { readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { connect } from 'node:net';
import { join } from 'node:path';
import { type AccountSignIn, createRemoteAccountAuth } from '@inkeep/openknowledge-core/cloud-auth';
import { Command } from 'commander';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { inProcessHost } from '../../brain-checks/brain-checks.test-helper.ts';
import { type CloudStandIn, startCloudStandIn } from '../endpoint/cloud-stand-in.test-helper.ts';
import { createGatewayClient, type GatewayClientStart } from '../host/gateway-client.ts';
import { createHostHome, freePort, type HostHome } from '../testing/host-process.test-helper.ts';

const keychain = vi.hoisted(() => ({
  vault: new Map<string, string>(),
  unreadable: false,
  unwritable: false,
}));

const browser = vi.hoisted(() => ({
  visit: undefined as ((authorizeUrl: string) => Promise<void>) | undefined,
}));

vi.mock('@napi-rs/keyring', () => ({
  Entry: class {
    readonly key: string;
    constructor(service: string, account: string) {
      this.key = `${service}\0${account}`;
    }
    getPassword() {
      if (keychain.unreadable) throw new Error('the keyring is locked');
      return keychain.vault.get(this.key) ?? null;
    }
    setPassword(value: string) {
      if (keychain.unwritable) throw new Error('the keyring refused the write');
      keychain.vault.set(this.key, value);
    }
    deletePassword() {
      return keychain.vault.delete(this.key);
    }
  },
  findCredentialsAsync: async (service: string) =>
    [...keychain.vault.keys()]
      .filter((key) => key.startsWith(`${service}\0`))
      .map((key) => ({ account: key.slice(service.length + 1) })),
}));

vi.mock('../../native/native-config-static.ts', () => ({
  listKeyringAccounts: (service: string) =>
    [...keychain.vault.keys()]
      .filter((key) => key.startsWith(`${service}\0`))
      .map((key) => key.slice(service.length + 1)),
}));

vi.mock('../../commands/browser.ts', () => ({
  launchCloudLoginUrl: (url: string, done: (error: Error | null) => void) => {
    done(null);
    void browser.visit?.(url);
    return () => undefined;
  },
}));

const { runBackgroundHost } = await import('../host/run-host.ts');
const { createCliCloudAuth, readCliCloudPointer, withCliAuthLock } = await import(
  '../../commands/cli-auth.ts'
);
const { cloudSignInCommands } = await import('../../commands/sign-in.ts');
const { createAppCloudBrains } = await import('../../brain/cloud.ts');
const { cloudTokenSocketPath, connectControlSocket, readFederatedMcpPointer, relayMethod } =
  await import('@inkeep/openknowledge-core/server');

type Host = Exclude<Awaited<ReturnType<typeof runBackgroundHost>>, string>;
type Client = Awaited<ReturnType<typeof connectControlSocket>>;

const APP_ACCOUNT = { accountId: 'usr_appaccount', email: 'app-person@example.com' };
const TERMINAL_ACCOUNT = { accountId: 'usr_terminalacct', email: 'terminal-person@example.com' };

let hostHome: HostHome;
let cloud: CloudStandIn;
let host: Host | undefined;
let clients: Client[];

beforeEach(async () => {
  hostHome = createHostHome();
  vi.stubEnv('OPENKNOWLEDGE_CHANNEL', hostHome.env.OPENKNOWLEDGE_CHANNEL);
  clients = [];
  keychain.vault.clear();
  keychain.unreadable = false;
  keychain.unwritable = false;
  cloud = await startCloudStandIn(APP_ACCOUNT);
  browser.visit = async (authorizeUrl) => {
    await fetch(cloud.authorize(authorizeUrl));
  };
  vi.stubEnv('OK_DESKTOP_E2E_SMOKE', '');
  vi.stubEnv('OK_CLOUD_ORIGIN', cloud.origin);
  vi.stubEnv('OK_CLOUD_ISSUER', `${cloud.origin}/auth`);
});

afterEach(async () => {
  await stopHost();
  await cloud.down();
  browser.visit = undefined;
  vi.unstubAllEnvs();
  hostHome.remove();
});

async function stopHost(): Promise<void> {
  for (const client of clients.splice(0)) client.close();
  await host?.stop('stop');
  host = undefined;
}

async function startHost() {
  const started = await runBackgroundHost({
    kind: 'app',
    trigger: 'app',
    home: hostHome.home,
    ...inProcessHost(hostHome.home),
    channel: 'cloud',
    port: await freePort(),
    bundlePath: null,
  });
  if (typeof started === 'string') throw new Error(`the host did not start (${started})`);
  host = started;
  const control = await connectControlSocket(started.paths.controlSocketPath, {
    client: 'app',
    version: 'test',
  });
  clients.push(control);
  return createRemoteAccountAuth(
    relayMethod((kind, params) => control.request(kind, params), 'front-door'),
  );
}

const startHostForCommand = async (): Promise<GatewayClientStart> => {
  await startHost();
  return {
    kind: 'live',
    gateway: { url: 'http://127.0.0.1:1', token: 'unused', version: undefined, host: 'app' },
    launchRequested: true,
  };
};

async function terminalSignInEnded(refreshToken: string, revocations = 1): Promise<void> {
  await cloud.revocationsArrive(refreshToken, revocations);
  await withCliAuthLock(hostHome.home, async () => undefined);
}

async function terminalSignsIn(account: typeof TERMINAL_ACCOUNT): Promise<string> {
  cloud.signInAs(account);
  expect(await createCliCloudAuth(hostHome.home).login(cloud.origin)).toBe(true);
  const refreshToken = cloud.refreshTokens.at(-1);
  if (refreshToken === undefined) throw new Error('the terminal sign-in got no refresh token');
  return refreshToken;
}

async function appSignsIn(
  frontDoor: Awaited<ReturnType<typeof startHost>>,
): Promise<AccountSignIn> {
  cloud.signInAs(APP_ACCOUNT);
  return frontDoor.signIn(cloud.origin, { interactive: true });
}

async function command(args: string[], start?: () => Promise<GatewayClientStart>) {
  const out: string[] = [];
  const err: string[] = [];
  const program = new Command('test-ok');
  for (const signIn of cloudSignInCommands(
    { out: (text) => out.push(text), err: (text) => err.push(text) },
    hostHome.home,
    async () => 0,
    start,
  ))
    program.addCommand(signIn);
  for (const item of [program, ...program.commands])
    item.exitOverride().configureOutput({ writeOut: () => {}, writeErr: () => {} });
  let code = 0;
  try {
    await program.parseAsync(args, { from: 'user' });
  } catch (error) {
    code = (error as { exitCode: number }).exitCode;
  }
  return { code, out, err };
}

test('the browser is left on a page that leads back to whichever asked, the app or the terminal', async () => {
  const pages: string[] = [];
  browser.visit = async (authorizeUrl) => {
    pages.push(await (await fetch(cloud.authorize(authorizeUrl))).text());
  };

  await terminalSignsIn(TERMINAL_ACCOUNT);
  await vi.waitFor(() => expect(pages).toHaveLength(1));
  expect(pages[0]).toContain('Return to your terminal');
  expect(pages[0]).not.toContain('Open app');

  await appSignsIn(await startHost());
  await vi.waitFor(() => expect(pages).toHaveLength(2));
  expect(pages[1]).toContain('Continue in OpenKnowledge Cloud');
  expect(pages[1]).toContain('href="openknowledge-cloud://reveal"');
});

test("when the app signs in where the terminal is signed in as another account, the app's sign-in replaces it, revoked as logout does, and the answer says the account differed", async () => {
  const terminalRefresh = await terminalSignsIn(TERMINAL_ACCOUNT);
  expect(readCliCloudPointer(hostHome.home)).toBeDefined();
  const frontDoor = await startHost();

  expect(await appSignsIn(frontDoor)).toEqual({
    signedIn: true,
    replacedOtherTerminalAccount: true,
  });

  await terminalSignInEnded(terminalRefresh);
  expect(readCliCloudPointer(hostHome.home)).toBeUndefined();
  await expect(createCliCloudAuth(hostHome.home).status()).resolves.toEqual({
    status: 'signed-out',
  });
  const signedIn = await createAppCloudBrains({ home: hostHome.home }).credential();
  expect(signedIn.source).toBe('app');
  expect(cloud.accountOf(signedIn.token)).toBe(APP_ACCOUNT.accountId);
}, 60_000);

test('when the app signs in as the account the terminal is signed in as, the terminal sign-in still ends and the answer says nothing differed', async () => {
  const terminalRefresh = await terminalSignsIn({
    accountId: APP_ACCOUNT.accountId,
    email: APP_ACCOUNT.email,
  });
  const frontDoor = await startHost();

  expect(await appSignsIn(frontDoor)).toEqual({
    signedIn: true,
    replacedOtherTerminalAccount: false,
  });

  await terminalSignInEnded(terminalRefresh);
  expect(readCliCloudPointer(hostHome.home)).toBeUndefined();
}, 60_000);

test('when another terminal sign-in operation holds the lock as the app signs in, the terminal sign-in still ends once that operation releases it', async () => {
  const terminalRefresh = await terminalSignsIn(TERMINAL_ACCOUNT);
  const frontDoor = await startHost();
  const { promise: operationHolds, resolve: holds } = Promise.withResolvers<void>();
  const { promise: operationDone, resolve: release } = Promise.withResolvers<void>();
  const otherOperation = withCliAuthLock(hostHome.home, async () => {
    holds();
    await operationDone;
  });
  await operationHolds;

  try {
    expect(await appSignsIn(frontDoor)).toEqual({
      signedIn: true,
      replacedOtherTerminalAccount: false,
    });
    expect(cloud.revoked).not.toContain(terminalRefresh);
    expect(readCliCloudPointer(hostHome.home)).toBeDefined();
  } finally {
    release();
    await otherOperation;
  }
  await terminalSignInEnded(terminalRefresh);
  expect(readCliCloudPointer(hostHome.home)).toBeUndefined();
}, 60_000);

test('when the app signs out before a terminal login that overlapped its sign-in finishes, that terminal sign-in is kept', async () => {
  const frontDoor = await startHost();
  const appVisit = browser.visit;
  const { promise: terminalAtBrowser, resolve: reachesBrowser } = Promise.withResolvers<string>();
  browser.visit = async (authorizeUrl) => {
    browser.visit = appVisit;
    reachesBrowser(authorizeUrl);
  };
  const login = createCliCloudAuth(hostHome.home).login(cloud.origin);
  const terminalAuthorizeUrl = await terminalAtBrowser;
  let terminalAuthorized = false;
  const authorizeTerminal = async () => {
    terminalAuthorized = true;
    cloud.signInAs(TERMINAL_ACCOUNT);
    await fetch(cloud.authorize(terminalAuthorizeUrl));
  };

  try {
    expect(await appSignsIn(frontDoor)).toEqual({
      signedIn: true,
      replacedOtherTerminalAccount: false,
    });
    await frontDoor.signOut(cloud.origin);

    await authorizeTerminal();
    expect(await login).toBe(true);
    const terminalRefresh = cloud.refreshTokens.at(-1);
    await withCliAuthLock(hostHome.home, async () => undefined);

    expect(cloud.revoked).not.toContain(terminalRefresh);
    expect(readCliCloudPointer(hostHome.home)).toBeDefined();
  } finally {
    if (!terminalAuthorized) await authorizeTerminal();
    await login.catch(() => undefined);
  }
}, 60_000);

test('a host stop while the terminal cleanup waits for the lock completes with the lock still held, and the next host start ends that terminal sign-in', async ({
  signal,
}) => {
  const terminalRefresh = await terminalSignsIn(TERMINAL_ACCOUNT);
  const frontDoor = await startHost();
  const { promise: operationHolds, resolve: holds } = Promise.withResolvers<void>();
  const { promise: operationDone, resolve: release } = Promise.withResolvers<void>();
  signal.addEventListener('abort', () => release(), { once: true });
  let lockReleased = false;
  const otherOperation = withCliAuthLock(hostHome.home, async () => {
    holds();
    await operationDone;
    lockReleased = true;
  });
  await operationHolds;

  try {
    await appSignsIn(frontDoor);
    const logPath = host?.paths.logPath ?? '';

    await stopHost();

    expect(lockReleased).toBe(false);
    expect(cloud.revoked).not.toContain(terminalRefresh);
    const log = readFileSync(logPath, 'utf8');
    expect(log).toContain('cloud.terminal-sign-in.deferred');
    expect(log).not.toContain('cloud.terminal-sign-in.end-failed');
  } finally {
    release();
    await otherOperation;
  }

  await startHost();
  await terminalSignInEnded(terminalRefresh);
  expect(readCliCloudPointer(hostHome.home)).toBeUndefined();
}, 60_000);

test('a host stop that is still draining when the terminal releases the lock does not start the queued terminal cleanup, and the next host start ends that terminal sign-in', async ({
  signal,
}) => {
  const terminalRefresh = await terminalSignsIn(TERMINAL_ACCOUNT);
  const frontDoor = await startHost();
  const tokenSocketPath = cloudTokenSocketPath(hostHome.home);
  const { promise: operationHolds, resolve: holds } = Promise.withResolvers<void>();
  const { promise: operationDone, resolve: release } = Promise.withResolvers<void>();
  signal.addEventListener('abort', () => release(), { once: true });
  const otherOperation = withCliAuthLock(hostHome.home, async () => {
    holds();
    await operationDone;
  });
  await operationHolds;
  const held = connect(tokenSocketPath);
  signal.addEventListener('abort', () => held.destroy(), { once: true });
  await new Promise<void>((resolve, reject) => {
    held.once('connect', resolve);
    held.once('error', reject);
  });

  let stopping: Promise<void> | undefined;
  try {
    await appSignsIn(frontDoor);

    stopping = stopHost();
    await vi.waitFor(
      () =>
        new Promise<void>((resolve, reject) => {
          const probe = connect(tokenSocketPath);
          probe.once('connect', () => {
            probe.destroy();
            reject(new Error('the token socket still accepts connections'));
          });
          probe.once('error', () => resolve());
        }),
      { timeout: 30_000, interval: 25 },
    );
    release();
    await otherOperation;
    await withCliAuthLock(hostHome.home, async () => undefined);
  } finally {
    release();
    held.destroy();
    await stopping;
  }

  expect(cloud.revoked).not.toContain(terminalRefresh);

  await startHost();
  await terminalSignInEnded(terminalRefresh);
  expect(readCliCloudPointer(hostHome.home)).toBeUndefined();
}, 60_000);

test('when the terminal keeps a sign-in pointer with no saved credential behind it, the app sign-in still clears it and the answer says nothing differed', async () => {
  await terminalSignsIn(TERMINAL_ACCOUNT);
  keychain.vault.clear();
  expect(readCliCloudPointer(hostHome.home)).toBeDefined();
  const frontDoor = await startHost();

  expect(await appSignsIn(frontDoor)).toEqual({
    signedIn: true,
    replacedOtherTerminalAccount: false,
  });

  await expect.poll(() => readCliCloudPointer(hostHome.home)).toBeUndefined();
}, 60_000);

test('a revocation the server does not confirm is left pending, and the next status retries it while naming the app account', async () => {
  const terminalRefresh = await terminalSignsIn(TERMINAL_ACCOUNT);
  const frontDoor = await startHost();
  cloud.failRevocations();
  await appSignsIn(frontDoor);
  await terminalSignInEnded(terminalRefresh);
  expect(readCliCloudPointer(hostHome.home)).toBeUndefined();

  const status = await command(['status']);

  expect(status.code).toBe(0);
  expect(status.out).toEqual([`Signed in as ${APP_ACCOUNT.email} in the app.\n`]);
  expect(cloud.revoked).toEqual([terminalRefresh, terminalRefresh]);
}, 60_000);

test('while another terminal sign-in operation holds the lock, status still names the app account', async () => {
  const frontDoor = await startHost();
  await appSignsIn(frontDoor);
  const { promise: operationHolds, resolve: holds } = Promise.withResolvers<void>();
  const { promise: operationDone, resolve: release } = Promise.withResolvers<void>();
  const otherOperation = withCliAuthLock(hostHome.home, async () => {
    holds();
    await operationDone;
  });
  await operationHolds;

  try {
    const status = await command(['status']);

    expect(status.code).toBe(0);
    expect(status.out).toEqual([`Signed in as ${APP_ACCOUNT.email} in the app.\n`]);
  } finally {
    release();
    await otherOperation;
  }
}, 60_000);

test('while the app is signed in, login in the terminal is refused naming its account, and with nothing running status and login start the process to answer', async () => {
  const frontDoor = await startHost();
  await appSignsIn(frontDoor);

  const refused = await command(['login']);
  expect(refused.code).toBe(65);
  expect(refused.err).toEqual([
    `error: The app on this computer is signed in as ${APP_ACCOUNT.email}. Terminal commands use that account.\n`,
  ]);
  expect(readCliCloudPointer(hostHome.home)).toBeUndefined();

  await stopHost();
  const status = await command(['status'], startHostForCommand);
  expect(status.err).toEqual([
    "Started OpenKnowledge Cloud in the background to read the app's sign-in.\n",
  ]);
  expect(status.out).toEqual([`Signed in as ${APP_ACCOUNT.email} in the app.\n`]);

  await stopHost();
  const refusedAfterStart = await command(['login'], startHostForCommand);
  expect(refusedAfterStart.code).toBe(65);
  expect(refusedAfterStart.err).toEqual(refused.err);
  expect(readCliCloudPointer(hostHome.home)).toBeUndefined();
}, 60_000);

test('status names the saved app account without announcing a start when it reuses a live gateway', async () => {
  expect((await appSignsIn(await startHost())).signedIn).toBe(true);
  await stopHost();

  const status = await command(['status'], async () => {
    await startHost();
    return createGatewayClient({
      paths: hostHome.paths,
      productName: 'OpenKnowledge Cloud',
      version: 'test',
      client: 'cli',
      launch: () => {
        throw new Error('Tried to launch with an app gateway already running');
      },
    }).start();
  });

  expect(status.code).toBe(0);
  expect(status.out).toEqual([`Signed in as ${APP_ACCOUNT.email} in the app.\n`]);
  expect(status.err).not.toContain(
    "Started OpenKnowledge Cloud in the background to read the app's sign-in.\n",
  );
}, 60_000);

test('a host that starts with the app and the terminal both signed in ends the terminal sign-in without a new app sign-in', async () => {
  await appSignsIn(await startHost());
  await stopHost();
  const terminalRefresh = await terminalSignsIn(TERMINAL_ACCOUNT);
  expect(readCliCloudPointer(hostHome.home)).toBeDefined();

  await startHost();

  await terminalSignInEnded(terminalRefresh);
  expect(readCliCloudPointer(hostHome.home)).toBeUndefined();
}, 60_000);

test("when a store the process can read holds no sign-in behind the app's saved sign-in, the process removes it, status says nobody is signed in, and a terminal login is what Cloud calls then use", async () => {
  await appSignsIn(await startHost());
  const dataDir = host?.paths.dataDir;
  if (dataDir === undefined) throw new Error('the host has no data folder');
  await stopHost();
  expect(readFederatedMcpPointer(hostHome.home)).toBeDefined();
  keychain.vault.clear();
  rmSync(join(dataDir, 'credential-persistence'), { recursive: true, force: true });

  const frontDoor = await startHost();

  await expect(frontDoor.accountStatus(cloud.origin)).resolves.toBe('signed-out');
  expect(readFederatedMcpPointer(hostHome.home)).toBeUndefined();
  const status = await command(['status']);
  expect(status.out).toEqual(['Not signed in.\n']);

  cloud.signInAs(TERMINAL_ACCOUNT);
  const login = await command(['login']);
  expect(login.code).toBe(0);
  const signedIn = await createAppCloudBrains({ home: hostHome.home }).credential();
  expect(cloud.accountOf(signedIn.token)).toBe(TERMINAL_ACCOUNT.accountId);
}, 60_000);

test("while the credential store cannot be read, the process keeps the app's saved sign-in", async () => {
  await appSignsIn(await startHost());
  await stopHost();
  const saved = readFederatedMcpPointer(hostHome.home);
  expect(saved).toBeDefined();
  keychain.unreadable = true;

  await startHost();

  await expect(createAppCloudBrains({ home: hostHome.home }).credential()).rejects.toThrow();
  expect(readFederatedMcpPointer(hostHome.home)).toEqual(saved);
}, 60_000);

test("when the app signed in while the keyring refused the write and the keyring cannot be read when the process starts again, the process removes the app's saved sign-in and status says nobody is signed in", async () => {
  keychain.unwritable = true;
  expect(await appSignsIn(await startHost())).toMatchObject({ signedIn: true });
  const dataDir = host?.paths.dataDir;
  if (dataDir === undefined) throw new Error('the host has no data folder');
  await stopHost();
  expect(readFederatedMcpPointer(hostHome.home)).toBeDefined();
  expect(keychain.vault.size).toBe(0);
  const journal = join(dataDir, 'credential-persistence');
  const entries = readdirSync(journal).map((name) => readFileSync(join(journal, name), 'utf8'));
  expect(entries).not.toHaveLength(0);
  for (const entry of entries) expect(entry).toMatch(/^[a-f0-9]{64}$/);
  keychain.unreadable = true;

  const frontDoor = await startHost();

  await expect(frontDoor.accountStatus(cloud.origin)).resolves.toBe('signed-out');
  expect(readFederatedMcpPointer(hostHome.home)).toBeUndefined();
  const status = await command(['status']);
  expect(status.out).toEqual(['Not signed in.\n']);
}, 60_000);

test.each([
  {
    journal: 'records the sign-in as saved over a keyring that holds none',
    leave: (_journal: string) => {},
  },
  {
    journal: 'is corrupt',
    leave: (journal: string) => {
      for (const name of readdirSync(journal)) writeFileSync(join(journal, name), 'not a record');
    },
  },
])(
  "when the credential journal $journal, the process removes the app's saved sign-in, status says nobody is signed in, and a terminal login is what Cloud calls then use",
  async ({ leave }) => {
    await appSignsIn(await startHost());
    const dataDir = host?.paths.dataDir;
    if (dataDir === undefined) throw new Error('the host has no data folder');
    await stopHost();
    expect(readFederatedMcpPointer(hostHome.home)).toBeDefined();
    keychain.vault.clear();
    leave(join(dataDir, 'credential-persistence'));

    const frontDoor = await startHost();

    await expect(frontDoor.accountStatus(cloud.origin)).resolves.toBe('signed-out');
    expect(readFederatedMcpPointer(hostHome.home)).toBeUndefined();
    const status = await command(['status']);
    expect(status.out).toEqual(['Not signed in.\n']);

    cloud.signInAs(TERMINAL_ACCOUNT);
    const login = await command(['login']);
    expect(login.code).toBe(0);
    const signedIn = await createAppCloudBrains({ home: hostHome.home }).credential();
    expect(cloud.accountOf(signedIn.token)).toBe(TERMINAL_ACCOUNT.accountId);
  },
  60_000,
);

function corruptJournal(dataDir: string): void {
  const journal = join(dataDir, 'credential-persistence');
  for (const name of readdirSync(journal)) writeFileSync(join(journal, name), 'not a record');
}

test("when the credential journal is corrupt and the keyring still holds the app's sign-in, the process removes the saved sign-in and revokes its refresh token", async () => {
  await appSignsIn(await startHost());
  const dataDir = host?.paths.dataDir;
  if (dataDir === undefined) throw new Error('the host has no data folder');
  const appRefresh = cloud.refreshTokens.at(-1);
  if (appRefresh === undefined) throw new Error('the app sign-in got no refresh token');
  await stopHost();
  corruptJournal(dataDir);

  const frontDoor = await startHost();

  await expect(frontDoor.accountStatus(cloud.origin)).resolves.toBe('signed-out');
  expect(readFederatedMcpPointer(hostHome.home)).toBeUndefined();
  expect(cloud.revoked).toContain(appRefresh);
}, 60_000);

test.each([
  { keyring: 'still holds the sign-in', leave: () => {} },
  { keyring: 'holds none', leave: () => keychain.vault.clear() },
])(
  'when the credential journal is corrupt and the keyring $keyring, a status that starts the process says nobody is signed in',
  async ({ leave }) => {
    await appSignsIn(await startHost());
    const dataDir = host?.paths.dataDir;
    if (dataDir === undefined) throw new Error('the host has no data folder');
    await stopHost();
    corruptJournal(dataDir);
    leave();

    const status = await command(['status'], startHostForCommand);

    expect(status.out).toEqual(['Not signed in.\n']);
  },
  60_000,
);

test.each([
  { keyring: 'still holds the sign-in', leave: () => {} },
  { keyring: 'holds none', leave: () => keychain.vault.clear() },
])(
  'when the credential journal is corrupt and the keyring $keyring, a login that starts the process signs the terminal in',
  async ({ leave }) => {
    await appSignsIn(await startHost());
    const dataDir = host?.paths.dataDir;
    if (dataDir === undefined) throw new Error('the host has no data folder');
    await stopHost();
    corruptJournal(dataDir);
    leave();
    cloud.signInAs(TERMINAL_ACCOUNT);

    const login = await command(['login'], startHostForCommand);

    expect(login.code).toBe(0);
  },
  60_000,
);
