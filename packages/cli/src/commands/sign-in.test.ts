import { EventEmitter } from 'node:events';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  CloudAuthError,
  type CloudCredentialStore,
  CloudKeyringUnavailableError,
  createCloudCredentialStore,
  createNativeAccountAuth,
  type KeyringEntryLike,
  type StoredCloudCredential,
} from '@inkeep/openknowledge-core/cloud-auth';
import { OK_CHANNEL_ENV } from '@inkeep/openknowledge-core/constants/product';
import {
  type AppAccountAnswer,
  readFederatedMcpPointer,
  serveCloudTokens,
  writeFederatedMcpPointer,
} from '@inkeep/openknowledge-core/server';
import { Command } from 'commander';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { GatewayClientStart } from '../background-host/host/gateway-client.ts';
import { appStatusRemedy } from '../brain/cloud.ts';
import type { OutputFormat } from '../output-format.ts';
import type { CliSignInStatus } from './cli-auth.ts';
import {
  cliCloudKeyringService,
  cliCloudPointerPath,
  cliCloudStateDirectory,
  readCliCloudPointer as readSavedTerminalSignIn,
} from './pointer.ts';
import { cloudSignInCommands, type SignInReport } from './sign-in.ts';

const { login, logout, status, readCliCloudPointer } = vi.hoisted(() => ({
  logout: vi.fn(),
  login: vi.fn<(server: string, signal: AbortSignal) => Promise<boolean>>(),
  status: vi.fn<() => Promise<CliSignInStatus>>(),
  readCliCloudPointer: vi.fn<() => { resource: string } | undefined>(),
}));

const refusedConnect = vi.hoisted(() => ({ code: undefined as string | undefined }));
vi.mock('node:net', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:net')>();
  return {
    ...actual,
    connect: (...args: Parameters<typeof actual.connect>) => {
      const code = refusedConnect.code;
      if (code === undefined) return actual.connect(...args);
      const socket = Object.assign(new EventEmitter(), {
        write: () => true,
        destroy: () => undefined,
        setEncoding: () => undefined,
      });
      queueMicrotask(() =>
        socket.emit('error', Object.assign(new Error(`connect ${code}`), { code })),
      );
      return socket;
    },
  };
});

vi.mock('./cli-auth.ts', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./cli-auth.ts')>()),
  createCliCloudAuth: () => ({ login, logout, status }),
  readCliCloudPointer,
}));

const out: string[] = [];
const err: string[] = [];
const reports: { readonly format: OutputFormat; readonly signIn: SignInReport }[] = [];
const homes: string[] = [];
const closers: (() => Promise<unknown>)[] = [];
let home: string;

beforeEach(async () => {
  home = await mkdtemp(join(tmpdir(), 'ok-cloud-sign-in-'));
  homes.push(home);
  refusedConnect.code = undefined;
  login.mockReset().mockResolvedValue(true);
  status.mockReset().mockResolvedValue({ status: 'signed-out' });
  readCliCloudPointer.mockReset();
  vi.stubEnv('OK_CLOUD_ORIGIN', undefined);
  vi.stubEnv('OK_CLOUD_SIGN_IN_FILE', undefined);
  out.length = 0;
  err.length = 0;
  reports.length = 0;
});

afterEach(async () => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  for (const close of closers.splice(0)) await close();
  for (const created of homes.splice(0)) await rm(created, { recursive: true, force: true });
});

const APP_RESOURCE = 'https://cloud.example/v1/mcp';
const APP_ISSUER = 'https://cloud.example/auth';
const APP_EMAIL = 'app-person@example.com';
const TERMINAL_EMAIL = 'terminal-person@example.com';

function appSignedInEarlier() {
  const pointer = {
    resource: APP_RESOURCE,
    issuer: APP_ISSUER,
    keyringService: 'openknowledge-cloud-host',
  };
  writeFederatedMcpPointer(home, pointer);
  return pointer;
}

async function serveAccount(answer: AppAccountAnswer = { kind: 'account', email: APP_EMAIL }) {
  const asked: string[] = [];
  const server = await serveCloudTokens(home, async () => null, {
    account: async (resource) => {
      asked.push(resource);
      return answer;
    },
  });
  closers.push(() => new Promise((closed) => server.close(closed)));
  return asked;
}

async function appRunning(answer?: AppAccountAnswer) {
  appSignedInEarlier();
  return serveAccount(answer);
}

function startServing(answer?: AppAccountAnswer) {
  const starts: number[] = [];
  const start = async (): Promise<GatewayClientStart> => {
    starts.push(starts.length + 1);
    await serveAccount(answer);
    return {
      kind: 'live',
      gateway: { url: 'http://127.0.0.1:1', token: 't', version: undefined, host: 'app' },
      launchRequested: true,
    };
  };
  return { start, starts };
}

const SIGN_IN_AVAILABLE =
  'The app, or `openknowledge login` in a terminal, signs this computer in.\n';
const STARTED = "Started OpenKnowledge in the background to read the app's sign-in.\n";
const UNREAD = "The app on this computer has a saved sign-in, which couldn't be read.\n";

function testCommand(
  writeOut: (text: string) => void = () => {},
  start?: () => Promise<GatewayClientStart>,
) {
  const command = new Command('test-ok');
  for (const signIn of cloudSignInCommands(
    {
      out: (text) => out.push(text),
      err: (text) => err.push(text),
    },
    home,
    async (format, signIn) => {
      reports.push({ format, signIn });
      return 0;
    },
    start,
  ))
    command.addCommand(signIn);
  for (const item of [command, ...command.commands]) {
    item.exitOverride().configureOutput({ writeOut, writeErr: () => {} });
  }
  return command;
}

async function runWith(start: (() => Promise<GatewayClientStart>) | undefined, ...args: string[]) {
  try {
    await testCommand(() => {}, start).parseAsync(args, { from: 'user' });
    return 0;
  } catch (error) {
    return (error as { exitCode: number }).exitCode;
  }
}

const runCommand = (...args: string[]) => runWith(undefined, ...args);

const runLogin = (...args: string[]) => runCommand('login', ...args);

describe('cloud login server selection', () => {
  it('uses --server ahead of the environment and saved server', async () => {
    vi.stubEnv('OK_CLOUD_ORIGIN', 'https://environment.example');
    readCliCloudPointer.mockReturnValue({ resource: 'https://saved.example/mcp' });

    await runLogin('--server', 'http://localhost:8787');

    expect(login).toHaveBeenCalledExactlyOnceWith('http://localhost:8787', expect.any(AbortSignal));
  });

  it('uses the trimmed runtime environment ahead of the saved server', async () => {
    vi.stubEnv('OK_CLOUD_ORIGIN', '  https://environment.example  ');
    readCliCloudPointer.mockReturnValue({ resource: 'https://saved.example/mcp' });

    await runLogin();

    expect(login).toHaveBeenCalledExactlyOnceWith(
      'https://environment.example',
      expect.any(AbortSignal),
    );
  });

  it.each([undefined, '', '   '])(
    'uses the saved server when the environment is %j',
    async (origin) => {
      vi.stubEnv('OK_CLOUD_ORIGIN', origin);
      readCliCloudPointer.mockReturnValue({ resource: 'http://localhost:8787/mcp' });

      await runLogin();

      expect(login).toHaveBeenCalledExactlyOnceWith(
        'http://localhost:8787',
        expect.any(AbortSignal),
      );
    },
  );

  it.each([undefined, '', '   '])(
    'defaults to OpenKnowledge Cloud when the environment is %j and no server is saved',
    async (origin) => {
      vi.stubEnv('OK_CLOUD_ORIGIN', origin);

      await runLogin();

      expect(login).toHaveBeenCalledExactlyOnceWith(
        'https://app.openknowledge.com',
        expect.any(AbortSignal),
      );
    },
  );

  it('shows --server and its fallback order in login help without starting authentication', async () => {
    const out: string[] = [];
    const command = testCommand((text) => out.push(text));

    await expect(command.parseAsync(['login', '--help'], { from: 'user' })).rejects.toMatchObject({
      code: 'commander.helpDisplayed',
    });

    expect(out.join('')).toContain('--server <url>');
    expect(out.join('').replace(/\s+/g, ' ')).toContain('OK_CLOUD_ORIGIN, saved server, or');
    expect(out.join('')).not.toContain('--origin');
    expect(login).not.toHaveBeenCalled();
  });

  it('rejects the unreleased --origin flag', async () => {
    expect(await runLogin('--origin', 'https://custom.example')).toBe(1);
    expect(login).not.toHaveBeenCalled();
  });

  it('removes the cancellation listener after a failed login', async () => {
    const listeners = process.listeners('SIGINT');
    login.mockRejectedValue(new Error('server unavailable'));

    expect(await runLogin()).toBe(69);
    expect(err).toEqual(['error: server unavailable\n']);

    expect(process.listeners('SIGINT')).toEqual(listeners);
  });
});

it('renders cancellation without reporting successful login', async () => {
  login.mockRejectedValue(new CloudAuthError('sign-in-cancelled', 'This sign-in was superseded.'));
  expect(await runLogin()).toBe(130);
  expect(err).toEqual(['error: Sign-in cancelled.\n']);
  expect(out).not.toContain('CLI signed in.\n');
});

it.each([
  'signed-out',
  'renewal-failed',
  'timeout',
  'unavailable',
  'invalid-response',
  'bad-request',
  'blocked',
  'permission-denied',
] as const)('the status remedy for app answer %s does not say that nothing ran', (kind) => {
  expect(appStatusRemedy(kind)).not.toContain('nothing ran');
});

describe('login while the app is signed in', () => {
  it('is refused with the account the app is signed in as, and signs nothing in', async () => {
    const asked = await appRunning();

    expect(await runLogin()).toBe(65);

    expect(asked).toEqual([APP_RESOURCE]);
    expect(err).toEqual([
      `error: The app on this computer is signed in as ${APP_EMAIL}. Terminal commands use that account.\n`,
    ]);
    expect(out).toEqual([]);
    expect(login).not.toHaveBeenCalled();
  });

  it('with the app signed in and nothing running, starts the process so the refusal names the account', async () => {
    appSignedInEarlier();
    const { start, starts } = startServing();

    expect(await runWith(start, 'login')).toBe(65);

    expect(starts).toEqual([1]);
    expect(err).toEqual([
      `error: The app on this computer is signed in as ${APP_EMAIL}. Terminal commands use that account.\n`,
    ]);
    expect(login).not.toHaveBeenCalled();
  });

  it('is refused, with the reason, when the app has a saved sign-in and the process cannot start', async () => {
    appSignedInEarlier();
    const start = async (): Promise<GatewayClientStart> => ({
      kind: 'failed',
      code: 'not-started',
      cause: "OpenKnowledge Cloud didn't start within 6 seconds.",
    });

    expect(await runWith(start, 'login')).toBe(69);

    expect(err).toEqual([
      "error: The app on this computer has a saved sign-in, so this terminal was not signed in. OpenKnowledge Cloud didn't start within 6 seconds.\n",
    ]);
    expect(login).not.toHaveBeenCalled();
  });

  it('goes ahead when the app answers that its saved sign-in is signed out', async () => {
    await appRunning({ kind: 'signed-out' });

    expect(await runLogin()).toBe(0);

    expect(login).toHaveBeenCalledOnce();
    expect(out).toEqual(['CLI signed in.\n']);
  });

  it('keeps the app remedy when a live app gateway still cannot answer for the saved account', async () => {
    appSignedInEarlier();
    const start = async (): Promise<GatewayClientStart> => ({
      kind: 'live',
      gateway: { url: 'http://127.0.0.1:1', token: 'unused', version: undefined, host: 'app' },
      launchRequested: false,
    });

    expect(await runWith(start, 'login')).toBe(69);
    expect(err).toEqual([
      "error: The app on this computer has a saved sign-in, so this terminal was not signed in. OpenKnowledge is not running, so the app's sign-in on this computer could not be used, and nothing ran.\n",
    ]);
    expect(login).not.toHaveBeenCalled();
  });
});

it('status names nobody when neither the app nor the terminal is signed in, and says what signs this computer in', async () => {
  expect(await runCommand('status')).toBe(0);
  expect(out).toEqual(['Not signed in.\n']);
  expect(err).toEqual([SIGN_IN_AVAILABLE]);
});

it('status --json prints no text line, hands the sign-in to the compatibility report and keeps the advice on stderr', async () => {
  expect(await runCommand('status', '--json')).toBe(0);
  expect(err).toEqual([SIGN_IN_AVAILABLE]);
  status.mockResolvedValue({ status: 'signed-in', email: TERMINAL_EMAIL });
  expect(await runCommand('status', '--json')).toBe(0);
  expect(out).toEqual([]);
  expect(reports).toEqual([
    { format: 'json', signIn: { status: 'signed-out' } },
    { format: 'json', signIn: { status: 'signed-in', where: 'terminal', email: TERMINAL_EMAIL } },
  ]);
});

it('status --json reports an unreadable terminal credential store as unreadable, not signed out', async () => {
  status.mockRejectedValue(new CloudKeyringUnavailableError(new Error('no secret service')));
  expect(await runCommand('status', '--json')).toBe(0);
  expect(out).toEqual([]);
  expect(reports).toEqual([
    { format: 'json', signIn: { status: 'unreadable', where: 'terminal' } },
  ]);
});

it('status names the terminal account when only the terminal is signed in', async () => {
  status.mockResolvedValue({ status: 'signed-in', email: TERMINAL_EMAIL });
  expect(await runCommand('status')).toBe(0);
  expect(out).toEqual([`Signed in as ${TERMINAL_EMAIL} in this terminal.\n`]);
  expect(err).toEqual([]);
});

it('status names the app account when the app is signed in, even with the terminal signed in, and starts nothing', async () => {
  const asked = await appRunning();
  status.mockResolvedValue({ status: 'signed-in', email: TERMINAL_EMAIL });
  const { start, starts } = startServing();
  expect(await runWith(start, 'status')).toBe(0);
  expect(asked).toEqual([APP_RESOURCE]);
  expect(starts).toEqual([]);
  expect(out).toEqual([`Signed in as ${APP_EMAIL} in the app.\n`]);
  expect(err).toEqual([]);
});

it('status with the app sign-in saved and nothing running starts the process to answer, and says that it did', async () => {
  appSignedInEarlier();
  const { start, starts } = startServing();
  expect(await runWith(start, 'status')).toBe(0);
  expect(starts).toEqual([1]);
  expect(err).toEqual([STARTED]);
  expect(out).toEqual([`Signed in as ${APP_EMAIL} in the app.\n`]);
});

it('status with no app sign-in saved starts nothing', async () => {
  status.mockResolvedValue({ status: 'signed-in', email: TERMINAL_EMAIL });
  const { start, starts } = startServing();
  expect(await runWith(start, 'status')).toBe(0);
  expect(starts).toEqual([]);
  expect(out).toEqual([`Signed in as ${TERMINAL_EMAIL} in this terminal.\n`]);
});

it('status says the app sign-in could not be read, and why, when the process cannot start', async () => {
  appSignedInEarlier();
  status.mockResolvedValue({ status: 'signed-in', email: TERMINAL_EMAIL });
  const start = async (): Promise<GatewayClientStart> => ({
    kind: 'failed',
    code: 'not-started',
    cause: "OpenKnowledge Cloud didn't start within 6 seconds.",
  });
  expect(await runWith(start, 'status')).toBe(0);
  expect(err).toEqual(["OpenKnowledge Cloud didn't start within 6 seconds.\n"]);
  expect(out).toEqual([UNREAD]);
});

describe.each([
  { channel: 'stable', app: 'OpenKnowledge' },
  { channel: 'cloud', app: 'OpenKnowledge Cloud' },
])('saved $channel app sign-in with only a CLI gateway running', ({ channel, app }) => {
  const start = async (): Promise<GatewayClientStart> => ({
    kind: 'live',
    gateway: { url: 'http://127.0.0.1:1', token: 't', version: undefined, host: 'cli' },
    launchRequested: false,
  });
  const openApp = new RegExp(
    `\\b(?:open|reopen|start|launch) (?:the )?${app}(?: (?:desktop )?app)?(?=[.,\\n]| to | before | and | then |$)`,
    'i',
  );

  beforeEach(() => {
    vi.stubEnv(OK_CHANNEL_ENV, channel);
  });

  it('login keeps the saved account and explains how to reach it', async () => {
    const saved = appSignedInEarlier();

    expect(await runWith(start, 'login')).not.toBe(0);
    expect(login).not.toHaveBeenCalled();
    expect(readFederatedMcpPointer(home)).toEqual(saved);
    expect(readSavedTerminalSignIn(home)).toBeUndefined();
    expect(err.join('')).toContain('saved sign-in');
    expect(err.join('')).toMatch(openApp);
  });

  it('status explains how to reach the saved account without reporting an app start', async () => {
    const saved = appSignedInEarlier();

    expect(await runWith(start, 'status')).toBe(0);
    expect(readFederatedMcpPointer(home)).toEqual(saved);
    expect(readSavedTerminalSignIn(home)).toBeUndefined();
    expect(out.join('')).toContain('saved sign-in');
    expect
      .soft(err.join(''))
      .not.toMatch(/\b(?:started|launched)\b[^\n]*\bto read the app's sign-in/i);
    expect(err.join('')).toMatch(openApp);
  });
});

it('status names nobody when the app answers that its saved sign-in is signed out, even with the terminal signed in', async () => {
  await appRunning({ kind: 'signed-out' });
  status.mockResolvedValue({ status: 'signed-in', email: TERMINAL_EMAIL });
  expect(await runCommand('status')).toBe(0);
  expect(out).toEqual(['Not signed in.\n']);
  expect(err).toEqual([SIGN_IN_AVAILABLE]);
});

it.each(['timeout', 'unavailable', 'bad-request'] as const)(
  'status says an app sign-in the process answers %s for could not be read, with the remedy commands give',
  async (kind) => {
    await appRunning({ kind });
    expect(await runCommand('status')).toBe(0);
    expect(out).toEqual([UNREAD]);
    expect(err).toEqual([`${appStatusRemedy(kind)}\n`]);
  },
);

it.each(['EPERM', 'EACCES'])(
  'status says an app sign-in a sandbox keeps it from reading with %s could not be read, with the sandbox remedy',
  async (code) => {
    const asked = await appRunning();
    refusedConnect.code = code;
    status.mockResolvedValue({ status: 'signed-in', email: TERMINAL_EMAIL });
    expect(await runCommand('status')).toBe(0);
    expect(asked).toEqual([]);
    expect(out).toEqual([UNREAD]);
    expect(err).toEqual([`${appStatusRemedy('blocked')}\n`]);
  },
);

it('status names nobody and explains the credential store failure with its cause when the terminal store cannot be reached', async () => {
  status.mockRejectedValue(
    new CloudKeyringUnavailableError(
      new Error(
        'zbus error: Failed to connect to address `unix:path=/run/user/0/bus`: No such file or directory (os error 2)',
      ),
    ),
  );
  expect(await runCommand('status')).toBe(0);
  expect(err).toEqual([
    expect.stringMatching(
      /^Could not reach or load a system credential store, so this CLI cannot sign in on its own\..* Cause: zbus error: Failed to connect to address .*\n$/,
    ),
  ]);
  expect(out).toEqual(['Not signed in.\n']);
});

it('status names the app account when the app is signed in though the terminal credential store is unavailable', async () => {
  await appRunning();
  status.mockRejectedValue(new CloudKeyringUnavailableError(new Error('no secret service')));
  expect(await runCommand('status')).toBe(0);
  expect(out).toEqual([`Signed in as ${APP_EMAIL} in the app.\n`]);
  expect(err).toEqual([]);
});

it('status retries a pending revocation of an ended terminal sign-in while the app is signed in', async () => {
  await appRunning();
  const ended = { resource: APP_RESOURCE, issuer: APP_ISSUER };
  let record: StoredCloudCredential | null = {
    clientId: 'cli-client',
    refreshToken: 'ended-refresh',
    accessToken: null,
    session: null,
    pendingRevocation: { endpoint: `${APP_ISSUER}/revoke` },
  };
  const store: CloudCredentialStore = {
    backend: async () => 'keyring',
    read: async (issuer, resource) =>
      issuer === ended.issuer && resource === ended.resource ? record : null,
    write: async (_issuer, _resource, next) => {
      record = next;
      return 'durable' as const;
    },
    clear: async () => {
      record = null;
    },
    list: async () => (record ? [{ issuer: ended.issuer, projectUrl: ended.resource }] : []),
  };
  const revoked: string[] = [];
  const actual = await vi.importActual<typeof import('./cli-auth.ts')>('./cli-auth.ts');
  const cliAuth = actual.createCliCloudAuth(home, {
    store,
    createAuth: (deps) =>
      createNativeAccountAuth({
        ...deps,
        fetchImpl: async (url, init) => {
          if (url !== `${APP_ISSUER}/revoke`) throw new Error(`Unexpected request: ${url}`);
          revoked.push(new URLSearchParams(String(init?.body)).get('token') ?? '');
          return new Response(null, { status: 200 });
        },
      }),
  });
  status.mockImplementation(() => cliAuth.status());
  expect(await runCommand('status')).toBe(0);
  expect(out).toEqual([`Signed in as ${APP_EMAIL} in the app.\n`]);
  expect(revoked).toEqual(['ended-refresh']);
  expect(record).toBeNull();
});

it.each(['revoked', 'pending', 'terminal'] as const)(
  'reports the %s logout outcome without promising a nonexistent retry',
  async (outcome) => {
    logout.mockResolvedValue(outcome);
    const code = await runCommand('logout');
    expect(out).toEqual([
      {
        revoked: 'CLI signed out.\n',
        pending:
          'CLI access removed locally. Server revocation is pending; the next logout or status retries it, and logout exits 0 once none is pending.\n',
        terminal: 'CLI signed out locally. Server revocation could not be confirmed.\n',
      }[outcome],
    ]);
    expect(code).toBe(outcome === 'pending' ? 75 : 0);
  },
);

const LOGOUT_UNFINISHED =
  'CLI sign-out is not finished, because the system credential store could not be read. Start or unlock the credential store. An agent should ask the user to do this instead of running it. Then run `openknowledge logout` again.';

const serverSignInsLogout = async (refusedRefreshTokens: ReadonlySet<string>) => {
  const issuer = 'https://cp.preview.inkeep.com/auth';
  const keyring = new Map<string, string>();
  const unreadable = new Set<string>();
  let unlistable: Error | undefined;
  const revoked: string[] = [];
  const keyringModule = {
    Entry: class implements KeyringEntryLike {
      readonly key: string;
      constructor(service: string, account: string) {
        this.key = `${service}\u0000${account}`;
      }
      getPassword(): string | null {
        if ([...unreadable].some((resource) => this.key.includes(resource)))
          throw new Error(
            'zbus error: org.freedesktop.DBus.Error.NoReply: Did not receive a reply',
          );
        return keyring.get(this.key) ?? null;
      }
      setPassword(password: string): void {
        keyring.set(this.key, password);
      }
      deletePassword(): boolean {
        return keyring.delete(this.key);
      }
    },
    findCredentialsAsync: async (service: string) => {
      if (unlistable) throw unlistable;
      return [...keyring.keys()]
        .filter((key) => key.startsWith(`${service}\u0000`))
        .map((key) => ({ account: key.slice(service.length + 1) }));
    },
  };
  const actual = await vi.importActual<typeof import('./cli-auth.ts')>('./cli-auth.ts');
  const store = () =>
    createCloudCredentialStore({
      logger: { info: () => {}, warn: () => {}, debug: () => {} },
      serviceName: cliCloudKeyringService(home),
      loadKeyring: async () => keyringModule,
      env: {},
    });
  const cliAuth = () =>
    actual.createCliCloudAuth(home, {
      store: store(),
      createAuth: (deps) =>
        createNativeAccountAuth({
          ...deps,
          env: {},
          fetchImpl: async (url, init) => {
            const requested = new URL(String(url));
            if (requested.pathname === '/.well-known/oauth-protected-resource/mcp')
              return Response.json({
                resource: `${requested.origin}/mcp`,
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
            if (url !== `${issuer}/revoke`) throw new Error(`Unexpected request: ${url}`);
            const token = new URLSearchParams(String(init?.body)).get('token') ?? '';
            revoked.push(token);
            return new Response(null, { status: refusedRefreshTokens.has(token) ? 503 : 200 });
          },
        }),
    });
  logout.mockImplementation(() => cliAuth().logout());
  status.mockImplementation(() => cliAuth().status());
  const signIn = async (resource: string, refreshToken: string) => {
    await store().write(issuer, resource, {
      clientId: 'cli-client',
      refreshToken,
      accessToken: null,
      session: null,
      accountId: 'usr_clisignin001',
      accountEmail: null,
    });
    await mkdir(cliCloudStateDirectory(home), { recursive: true });
    await writeFile(
      cliCloudPointerPath(home),
      JSON.stringify({ resource, issuer, keyringService: cliCloudKeyringService(home) }),
    );
  };
  const pendingRevocation = async (resource: string) =>
    (await store().read(issuer, resource))?.pendingRevocation;
  const failListing = (error: Error | undefined) => {
    unlistable = error;
  };
  return { signIn, pendingRevocation, unreadable, failListing, revoked };
};

it.each([
  [
    'with no session bus',
    'zbus error: Failed to connect to address `unix:path=/run/user/1000/bus`: No such file or directory (os error 2)',
  ],
  [
    'with a locked keyring collection',
    'zbus error: org.freedesktop.Secret.Error.IsLocked: Cannot get secret of a locked object',
  ],
])(
  'a logout retried in a session %s, after an earlier logout left a revocation pending, reports the credential store failure instead of a finished sign-out and keeps the pending revocation',
  async (_session, listFailure) => {
    const resource = 'https://cloud.example/v1/mcp';
    const { signIn, pendingRevocation, failListing, revoked } = await serverSignInsLogout(
      new Set(['old-refresh']),
    );
    await signIn(resource, 'old-refresh');

    expect(await runCommand('logout')).toBe(75);
    expect(revoked).toEqual(['old-refresh']);
    expect(readSavedTerminalSignIn(home)).toBeUndefined();
    expect(await pendingRevocation(resource)).toBeDefined();
    out.length = 0;
    err.length = 0;

    failListing(new Error(listFailure));
    const retried = await runCommand('logout');
    failListing(undefined);
    expect({ code: retried, out }).toEqual({ code: 69, out: [] });
    expect(err).toEqual([`error: ${LOGOUT_UNFINISHED} Cause: ${listFailure}\n`]);
    expect(revoked).toEqual(['old-refresh']);
    expect(readSavedTerminalSignIn(home)).toBeUndefined();
    expect(await pendingRevocation(resource)).toBeDefined();
    out.length = 0;
    err.length = 0;

    expect(await runCommand('logout')).toBe(75);
    expect(revoked).toEqual(['old-refresh', 'old-refresh']);
  },
);

it('status keeps its own credential store message in the session where a retried logout reports an unfinished sign-out', async () => {
  const resource = 'https://cloud.example/v1/mcp';
  const listFailure =
    'zbus error: Failed to connect to address `unix:path=/run/user/1000/bus`: No such file or directory (os error 2)';
  const { signIn, failListing } = await serverSignInsLogout(new Set(['old-refresh']));
  await signIn(resource, 'old-refresh');
  expect(await runCommand('logout')).toBe(75);
  out.length = 0;
  err.length = 0;

  failListing(new Error(listFailure));
  const code = await runCommand('status');
  failListing(undefined);

  expect({ code, out, err }).toEqual({
    code: 0,
    out: ['Not signed in.\n'],
    err: [
      `Could not reach or load a system credential store, so this CLI cannot sign in on its own. While the OpenKnowledge app is open and signed in, commands use its sign-in. To sign the CLI in without the app, start or install a credential store, such as a Secret Service on Linux. An agent should ask the user to do this instead of running it. Cause: ${listFailure}\n`,
    ],
  });
});

it("a logout that signs out the current server exits pending while another server's revocation is confirmed pending, even when a third saved sign-in cannot be read", async () => {
  const serverA = 'https://cloud-a.example/v1/mcp';
  const serverB = 'https://cloud-b.example/v1/mcp';
  const serverC = 'https://cloud-c.example/v1/mcp';
  const { signIn, pendingRevocation, unreadable, revoked } = await serverSignInsLogout(
    new Set(['a-refresh']),
  );
  await signIn(serverC, 'c-refresh');
  await signIn(serverA, 'a-refresh');
  expect(await runCommand('logout')).toBe(75);
  await signIn(serverB, 'b-refresh');
  out.length = 0;
  err.length = 0;
  revoked.length = 0;

  unreadable.add(serverC);
  const code = await runCommand('logout');
  unreadable.delete(serverC);

  expect({ code, out, err }).toEqual({
    code: 75,
    out: [
      'CLI access removed locally. Server revocation is pending; the next logout or status retries it, and logout exits 0 once none is pending.\n',
    ],
    err: [],
  });
  expect(revoked).toEqual(['a-refresh', 'b-refresh']);
  expect(await pendingRevocation(serverA)).toBeDefined();
  expect(await pendingRevocation(serverB)).toBeUndefined();
});

it("a logout that signs out the current server reports an unfinished sign-out when another server's pending revocation cannot be read", async () => {
  const serverA = 'https://cloud-a.example/v1/mcp';
  const serverB = 'https://cloud-b.example/v1/mcp';
  const { signIn, pendingRevocation, unreadable, revoked } = await serverSignInsLogout(
    new Set(['a-refresh']),
  );
  await signIn(serverA, 'a-refresh');
  expect(await runCommand('logout')).toBe(75);
  await signIn(serverB, 'b-refresh');
  out.length = 0;
  err.length = 0;
  revoked.length = 0;

  unreadable.add(serverA);
  const code = await runCommand('logout');
  unreadable.delete(serverA);

  expect({ code, out }).toEqual({ code: 69, out: [] });
  expect(err).toEqual([
    `error: ${LOGOUT_UNFINISHED} Cause: zbus error: org.freedesktop.DBus.Error.NoReply: Did not receive a reply\n`,
  ]);
  expect(revoked).toEqual(['b-refresh']);
  expect(await pendingRevocation(serverA)).toBeDefined();
  expect(await pendingRevocation(serverB)).toBeUndefined();
});
