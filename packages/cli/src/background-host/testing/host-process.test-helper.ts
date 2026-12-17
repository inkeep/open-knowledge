import { type ChildProcess, spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { DESKTOP_PRODUCTS } from '@inkeep/openknowledge-core';
import {
  type BackgroundHostPaths,
  backgroundHostPaths,
  type ControlClient,
  confirmGatewayOwner,
  connectControlSocket,
  type GatewayDiscovery,
  HOST_STOP_WAIT_MS,
  inspectGatewayOwner,
  LOCAL_HOST_SANDBOX_MARKER,
  QUIT_REQUEST,
  QuitReplySchema,
  REGISTERED_KILL_WAIT_MS,
  readGatewayDiscovery,
  readGatewayToken,
} from '@inkeep/openknowledge-core/server';
import {
  assessLockHolder,
  getMachineId,
  parseProcessStartToken,
  readBootStartedAtMs,
  readServerLock,
  retireLocalServer,
  verdictHoldsLock,
} from '@inkeep/openknowledge-server';
import { onTestFinished } from 'vitest';
import { TEST_STOP_HOLD_ENV } from '../host/holds.ts';
import { endRegisteredProcesses } from '../registry/end-registered.ts';

const STOP_HOLD_FILE = 'stop-hold';

const gatewayLock = { assess: assessLockHolder, holds: verdictHoldsLock };

export const CLI_ENTRY = resolve(import.meta.dirname, '../../../dist/cli.mjs');

export interface HostHome {
  readonly home: string;
  readonly paths: BackgroundHostPaths;
  readonly env: Record<string, string | undefined>;
  remove(): void;
}

export function createHostHome(): HostHome {
  const home = realpathSync.native(mkdtempSync(join(tmpdir(), 'ok-host-')));
  for (const dir of ['.openknowledge', DESKTOP_PRODUCTS.cloud.userHomeDirName]) {
    mkdirSync(join(home, dir), { recursive: true, mode: 0o700 });
    writeFileSync(join(home, dir, 'machine-id'), getMachineId());
  }
  return {
    home,
    paths: backgroundHostPaths(DESKTOP_PRODUCTS.cloud, home),
    env: {
      ...process.env,
      HOME: home,
      USERPROFILE: home,
      OPENKNOWLEDGE_CHANNEL: 'cloud',
      OK_DESKTOP_HOST_DEVICE: undefined,
      OK_LOCAL_DEV_PROFILE: home,
      [TEST_STOP_HOLD_ENV]: join(home, STOP_HOLD_FILE),
    },
    remove: () => removeHostHome(home),
  };
}

const WINDOWS_HELD_FILE_CODES = new Set(['EPERM', 'EBUSY', 'EACCES']);
const HELD_RELEASE_PAUSE_MS = 50;

function heldOnWindows(error: unknown): boolean {
  return (
    process.platform === 'win32' &&
    error instanceof Error &&
    'code' in error &&
    typeof error.code === 'string' &&
    WINDOWS_HELD_FILE_CODES.has(error.code)
  );
}

function pauseSync(ms: number): void {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

function removeOrNameHeld(path: string, isDirectory: boolean): string[] {
  if (isDirectory) {
    const held = readdirSync(path, { withFileTypes: true }).flatMap((entry) =>
      removeOrNameHeld(join(path, entry.name), entry.isDirectory()),
    );
    if (held.length > 0) return held;
  }
  try {
    rmSync(path, { recursive: true, force: true, retryDelay: 0 });
    return [];
  } catch (error) {
    if (!heldOnWindows(error)) throw error;
    return [path];
  }
}

function removeHostHome(home: string): void {
  try {
    rmSync(home, { recursive: true, force: true });
    return;
  } catch (refused) {
    if (!heldOnWindows(refused)) throw refused;
    const deadline = Date.now() + REGISTERED_KILL_WAIT_MS;
    while (Date.now() < deadline) {
      pauseSync(HELD_RELEASE_PAUSE_MS);
      try {
        rmSync(home, { recursive: true, force: true, retryDelay: 0 });
        return;
      } catch (error) {
        if (!heldOnWindows(error)) throw error;
      }
    }
    const held = removeOrNameHeld(home, true);
    if (held.length > 0)
      throw new Error(
        `the host home is still held ${REGISTERED_KILL_WAIT_MS} ms after it was first refused: ${held.join(', ')}`,
        { cause: refused },
      );
  }
}

export interface HostProcess {
  readonly child: ChildProcess;
  readonly exited: Promise<number | null>;
  confirmed(
    timeoutMs?: number,
    signal?: AbortSignal,
  ): Promise<{ discovery: GatewayDiscovery; control: ControlClient }>;
  token(): string | null;
  sigkill(): void;
}

export function startHostProcess(
  hostHome: HostHome,
  args: readonly string[] = [],
  launch: {
    readonly before?: readonly string[];
    readonly env?: NodeJS.ProcessEnv;
    readonly ipc?: boolean;
    readonly entry?: string;
  } = {},
): HostProcess {
  const child = spawn(
    process.execPath,
    [
      ...(launch.before ?? []),
      launch.entry ?? CLI_ENTRY,
      'host',
      '--host-kind',
      'cli',
      '--trigger',
      'cli',
      ...args,
    ],
    {
      env: launch.env ?? hostHome.env,
      stdio: launch.ipc ? ['ignore', 'ignore', 'pipe', 'ipc'] : ['ignore', 'ignore', 'pipe'],
      windowsHide: true,
    },
  );
  let stderr = '';
  child.stderr?.on('data', (chunk) => {
    stderr += String(chunk);
  });
  const exited = new Promise<number | null>((done) => child.once('exit', (code) => done(code)));
  return {
    child,
    exited,
    async confirmed(timeoutMs = 20_000, signal = new AbortController().signal) {
      const deadline = Date.now() + timeoutMs;
      for (;;) {
        signal.throwIfAborted();
        const confirmed = await confirmGatewayOwner(hostHome.paths, {
          client: 'cli',
          version: 'test',
          lock: gatewayLock,
        });
        if (signal.aborted) {
          confirmed?.control.close();
          signal.throwIfAborted();
        }
        if (confirmed) return confirmed;
        if (child.exitCode !== null || Date.now() > deadline)
          throw new Error(`host did not come up (exit ${child.exitCode}): ${stderr.slice(-2000)}`);
        await new Promise<void>((done) => {
          const finish = () => {
            clearTimeout(timer);
            signal.removeEventListener('abort', finish);
            done();
          };
          const timer = setTimeout(finish, 100);
          signal.addEventListener('abort', finish, { once: true });
        });
      }
    },
    token: () => readGatewayToken(hostHome.paths.tokenPath),
    sigkill: () => {
      if (child.exitCode === null) child.kill('SIGKILL');
    },
  };
}

export async function freePort(): Promise<number> {
  const server = createServer();
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  await new Promise<void>((resolve) => server.close(() => resolve()));
  if (!address || typeof address === 'string') throw new Error('no port');
  return address.port;
}

export const STOP_HOST_AND_SERVERS_HOOK_MS = HOST_STOP_WAIT_MS + 25_000;

export async function stopHostAndServers(
  paths: BackgroundHostPaths,
  lockDirs: readonly string[] = [],
): Promise<void> {
  const owner = await inspectGatewayOwner(paths, {
    client: 'cli',
    version: 'test',
    lock: gatewayLock,
  });
  if (owner.kind === 'owner') {
    await owner.control.request('stop').catch(() => undefined);
    owner.control.close();
  }
  if (owner.kind === 'owner' || owner.kind === 'stopping') {
    const deadline = Date.now() + HOST_STOP_WAIT_MS;
    const pid = owner.kind === 'owner' ? owner.discovery.pid : owner.pid;
    while (Date.now() < deadline && readGatewayDiscovery(paths)?.pid === pid)
      await new Promise((resolve) => setTimeout(resolve, 100));
  }
  for (const lockDir of lockDirs)
    await retireLocalServer(
      lockDir,
      {
        readLock: readServerLock,
        readFile: (path) => (existsSync(path) ? readFileSync(path, 'utf8') : null),
        removeFile: (path) => rmSync(path, { force: true }),
        fetch: (url, init) => fetch(url, { ...init, signal: AbortSignal.timeout(5_000) }),
        sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
        now: Date.now,
      },
      { timeoutMs: 15_000 },
    );
  const { left } = await endRegisteredProcesses(
    paths,
    {},
    undefined,
    undefined,
    (entry) => entry.kind === 'project-server',
  );
  if (left.length > 0)
    throw new Error(`Brain servers still running after teardown: ${JSON.stringify(left)}`);
}

export interface HeldStop {
  assertSecondPart(): Promise<void>;
  release(): Promise<void>;
}

export function holdStopBeforeExit(hostHome: HostHome, host: HostProcess): Promise<HeldStop> {
  return holdEndBeforeExit(hostHome, host, async (control) => {
    await control.request('stop');
  });
}

export function holdQuitBeforeExit(hostHome: HostHome, host: HostProcess): Promise<HeldStop> {
  return holdEndBeforeExit(hostHome, host, async (control) => {
    const reply = QuitReplySchema.parse(await control.request(QUIT_REQUEST, { by: 'tray' }));
    if (reply.outcome !== 'quitting')
      throw new Error(`the held Quit was answered ${reply.outcome}, not quitting`);
  });
}

function listenerGone(error: unknown): boolean {
  return (
    error instanceof Error &&
    'code' in error &&
    (error.code === 'ECONNREFUSED' || error.code === 'ENOENT')
  );
}

async function holdEndBeforeExit(
  hostHome: HostHome,
  host: HostProcess,
  end: (control: ControlClient) => Promise<void>,
): Promise<HeldStop> {
  const holdFile = hostHome.env[TEST_STOP_HOLD_ENV];
  if (holdFile === undefined) throw new Error('the host home names no stop hold file');
  writeFileSync(join(hostHome.home, LOCAL_HOST_SANDBOX_MARKER), '', { mode: 0o600 });
  writeFileSync(holdFile, '', { mode: 0o600 });
  let released: Promise<void> | undefined;
  const release = () => {
    released ??= Promise.resolve(rmSync(holdFile, { force: true }));
    return released;
  };
  onTestFinished(release);
  const { control } = await host.confirmed();
  try {
    await end(control);
  } finally {
    control.close();
  }
  const secondPart = async () => {
    const listed = readGatewayDiscovery(hostHome.paths);
    const probe = await connectControlSocket(hostHome.paths.controlSocketPath, {
      client: 'cli',
      version: 'test',
      timeoutMs: 1_000,
    }).then(
      (client) => {
        client.close();
        return 'answered' as const;
      },
      (error: unknown) => (listenerGone(error) ? ('closed' as const) : ('unanswered' as const)),
    );
    const alive = host.child.exitCode === null && host.child.signalCode === null;
    return {
      held:
        alive &&
        listed !== null &&
        listed.pid === host.child.pid &&
        listed.draining === true &&
        probe === 'closed',
      facts: { alive, listed, probe },
    };
  };
  const deadline = Date.now() + HOST_STOP_WAIT_MS;
  for (;;) {
    const now = await secondPart();
    if (now.held) break;
    if (!now.facts.alive) throw new Error('the stop ended before it was held');
    if (Date.now() > deadline)
      throw new Error(
        `the stop did not reach the point between closing its control connection and exiting: ${JSON.stringify(now.facts)}`,
      );
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  const assertSecondPart = async () => {
    const now = await secondPart();
    if (!now.held)
      throw new Error(
        `the held stop is not between closing its control connection and exiting: ${JSON.stringify(now.facts)}`,
      );
  };
  return { assertSecondPart, release };
}

export function pointRecordWrittenBeforeTheLastRestartAt(
  paths: BackgroundHostPaths,
  pid: number | undefined,
): void {
  const left = JSON.parse(readFileSync(paths.discoveryPath, 'utf8')) as Record<string, unknown>;
  const token = parseProcessStartToken(left.processStart);
  const bootAt = readBootStartedAtMs();
  if (pid === undefined || token === undefined || bootAt === null)
    throw new Error('the record names no start of its writer, or this computer reports no boot');
  writeFileSync(
    paths.discoveryPath,
    JSON.stringify({
      ...left,
      pid,
      startedAt: new Date(bootAt).toISOString(),
      processStart:
        'bootId' in token ? { ...token, bootId: randomUUID() } : { startedAtMs: bootAt },
    }),
    { mode: 0o600 },
  );
}
