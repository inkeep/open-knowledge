import { type ChildProcess, spawn, spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { closeSync, existsSync, mkdirSync, openSync, realpathSync } from 'node:fs';
import { Socket } from 'node:net';
import { homedir, userInfo } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { DESKTOP_PRODUCTS, resolveDesktopProductName } from '@inkeep/openknowledge-core';
import {
  helperBundleInApp,
  helperBundleStartArgs,
  SYSTEM_APP_LAUNCHER,
} from '@inkeep/openknowledge-core/helper-bundle';
import {
  backgroundHostPaths,
  type HostTrigger,
  sandboxedTestStateRoot,
  takeStartFailure,
} from '@inkeep/openknowledge-core/server';
import { hostKindFor, ossHostOrigin, packagedAppRoot } from '../../brain/cli-install-kind.ts';
import { asSentence } from '../../utils/as-sentence.ts';
import { backgroundWorkingDirectory } from '../../utils/background-working-directory.ts';
import {
  LAUNCHCTL_NO_SUCH_DOMAIN,
  LAUNCHCTL_TIMEOUT_MS,
  readShipItJob,
  shipItTarget,
} from '../ship-it.ts';
import { createStartupLog } from './host-log.ts';

export { hostKindFor, packagedAppRoot } from '../../brain/cli-install-kind.ts';

export function serverBundleFor(
  cliEntry: string,
  env: NodeJS.ProcessEnv,
  platform: NodeJS.Platform = process.platform,
): string | null {
  if (platform !== 'darwin') return null;
  const root = packagedAppRoot(cliEntry);
  if (root === null) return null;
  return helperBundleInApp(
    dirname(root),
    DESKTOP_PRODUCTS[resolveDesktopProductName(env)].productName,
  );
}

function menuBarAppFor(
  cliEntry: string,
  env: NodeJS.ProcessEnv,
  platform: NodeJS.Platform = process.platform,
): string | null {
  if (platform !== 'darwin') return null;
  const root = packagedAppRoot(cliEntry);
  if (root === null) return null;
  const app = join(
    dirname(root),
    'Library',
    'LoginItems',
    `${DESKTOP_PRODUCTS[resolveDesktopProductName(env)].productName} Menu.app`,
  );
  return existsSync(app) ? app : null;
}

export const TEST_ICON_PROGRAM_ENV = 'OK_TEST_ICON_PROGRAM';

export function launchIconProgram(options: {
  readonly cliEntry: string;
  readonly logger: {
    readonly info: (fields: Record<string, unknown>, message: string) => void;
    readonly warn: (fields: Record<string, unknown>, message: string) => void;
  };
  readonly env?: NodeJS.ProcessEnv;
  readonly platform?: NodeJS.Platform;
}): void {
  const env = options.env ?? process.env;
  const platform = options.platform ?? process.platform;
  const standIn = env[TEST_ICON_PROGRAM_ENV];
  const menuBar = menuBarAppFor(options.cliEntry, env, platform);
  const { ELECTRON_RUN_AS_NODE: _asNode, ...appEnv } = env;
  const opener =
    standIn && sandboxedTestStateRoot(env) !== undefined
      ? { file: process.execPath, args: [standIn], env }
      : menuBar !== null
        ? { file: SYSTEM_APP_LAUNCHER, args: ['-g', menuBar], env }
        : platform !== 'darwin' &&
            process.versions.electron !== undefined &&
            hostKindFor(options.cliEntry) === 'app'
          ? { file: process.execPath, args: ['--background'], env: appEnv }
          : null;
  if (opener === null) {
    options.logger.info(
      { event: 'background-host.icon.no-program', platform },
      'this install has no icon program to open',
    );
    return;
  }
  const child = spawn(opener.file, opener.args, {
    detached: true,
    stdio: 'ignore',
    windowsHide: true,
    env: opener.env,
  });
  child.on('error', (err) =>
    options.logger.warn(
      { event: 'background-host.icon.open-failed', err },
      'the icon program could not be opened',
    ),
  );
  child.on('exit', (code, signal) => {
    if (opener.file === SYSTEM_APP_LAUNCHER && code !== 0) {
      options.logger.warn(
        { event: 'background-host.icon.open-refused', exitCode: code, signal },
        'the system app launcher did not open the icon program',
      );
      return;
    }
    options.logger.info(
      { event: 'background-host.icon.opener-exited', exitCode: code, signal },
      'the launch that opened the icon program has ended',
    );
  });
  child.unref();
}

export function openHostStderr(logPath: () => string): number | 'ignore' {
  try {
    const path = logPath();
    mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
    return openSync(path, 'a', 0o600);
  } catch {
    return 'ignore';
  }
}

interface StartedHost {
  failure(): string | undefined;
  logWriteError(): string | undefined;
  readonly refused?: undefined;
}

export type LaunchedHost =
  | StartedHost
  | { readonly refused: string; readonly updateInstalling?: true };

const DESKTOP_SESSION_READ_TIMEOUT_MS = 5_000;

export type DesktopSession = (uid: number) => boolean;

function desktopSessionReader(log: (message: string) => void): DesktopSession {
  return (uid) => {
    const read = spawnSync('/bin/launchctl', ['print', `gui/${uid}`], {
      stdio: 'ignore',
      timeout: DESKTOP_SESSION_READ_TIMEOUT_MS,
      windowsHide: true,
    });
    if (read.status === LAUNCHCTL_NO_SUCH_DOMAIN) return false;
    if (read.status !== 0) {
      const cause =
        read.error?.message ??
        (read.signal === null ? `exit status ${read.status}` : `signal ${read.signal}`);
      log(
        `whether this account is logged in at the desktop could not be read (${cause}), so the background host start goes ahead`,
      );
    }
    return true;
  };
}

export type UpdateInstalling = (uid: number) => boolean;

function updateInstallingReader(
  env: NodeJS.ProcessEnv,
  log: (message: string) => void,
): UpdateInstalling {
  return (uid) => {
    const read = spawnSync(
      '/bin/launchctl',
      ['print', shipItTarget(DESKTOP_PRODUCTS[resolveDesktopProductName(env)], uid)],
      { encoding: 'utf8', timeout: LAUNCHCTL_TIMEOUT_MS, windowsHide: true },
    );
    const job = readShipItJob({
      code: read.status ?? 1,
      stdout: read.stdout ?? '',
      stderr: read.error?.message ?? read.stderr ?? '',
    });
    if (job.kind === 'unreadable')
      log(
        `whether an update is being installed could not be read (${job.stderr.trim() || `exit status ${job.code}`}), so the start goes ahead`,
      );
    if (job.kind === 'unrecognized')
      log(
        `the update installer reported a state this build does not recognize (${job.state ?? 'none'}), so the start goes ahead`,
      );
    return job.kind === 'installing';
  };
}

function hostPathsFor(env: NodeJS.ProcessEnv, home?: string) {
  return backgroundHostPaths(
    DESKTOP_PRODUCTS[resolveDesktopProductName(env)],
    home ?? ((process.platform === 'win32' ? env.USERPROFILE : env.HOME) || homedir()),
  );
}

function accountHomeDir(): string | undefined {
  try {
    return userInfo().homedir;
  } catch {
    return undefined;
  }
}

function canonical(path: string): string {
  try {
    return realpathSync(path);
  } catch {
    try {
      return join(realpathSync(dirname(path)), basename(path));
    } catch {
      return path;
    }
  }
}

function foreignHomeRefusal(
  env: NodeJS.ProcessEnv,
  accountHome: string | undefined,
  log: (message: string) => void,
): string | undefined {
  if (env.OK_LOCAL_DEV_PROFILE !== undefined) return undefined;
  if (accountHome === undefined) {
    log(
      "this account's home folder could not be read, so the background host start was not checked against it",
    );
    return undefined;
  }
  const caller = hostPathsFor(env);
  const account = hostPathsFor(env, accountHome);
  if (canonical(caller.stateRoot) === canonical(account.stateRoot)) return undefined;
  const app = DESKTOP_PRODUCTS[resolveDesktopProductName(env)].productName;
  return `${app} was not started here, because this process runs with a different home folder (${caller.home}) than your account's (${account.home}), and starting it here would run a second copy against the wrong folder. It starts when run with your account's home folder; an AI tool takes its home folder from its MCP server settings when it connects.`;
}

function noDesktopSessionRefusal(env: NodeJS.ProcessEnv): string {
  const product = DESKTOP_PRODUCTS[resolveDesktopProductName(env)].productName;
  return `${product} couldn't start because your account isn't logged in at this Mac's desktop. It can start once your account is logged in there.`;
}

function updateInstallingRefusal(env: NodeJS.ProcessEnv): string {
  const product = DESKTOP_PRODUCTS[resolveDesktopProductName(env)].productName;
  return `${product} is installing an update on this computer, so it did not start and nothing ran. It can start once the update has finished.`;
}

interface LaunchOptions {
  readonly cliEntry: string;
  readonly trigger: HostTrigger;
  readonly env?: NodeJS.ProcessEnv;
  readonly platform?: NodeJS.Platform;
  readonly uid?: number;
  readonly desktopSession?: DesktopSession;
  readonly updateInstalling?: UpdateInstalling;
  readonly launcher?: string;
  readonly log?: (message: string) => void;
  readonly accountHome?: string;
}

function defaultLog(message: string): void {
  process.stderr.write(`[openknowledge] ${message}\n`);
}

export function launchBackgroundHost(options: LaunchOptions): LaunchedHost {
  const startedAt = performance.now();
  const env = options.env ?? process.env;
  const log = options.log ?? defaultLog;
  const refusal = foreignHomeRefusal(env, options.accountHome ?? accountHomeDir(), log);
  if (refusal !== undefined) return { refused: refusal };
  const platform = options.platform ?? process.platform;
  const bundle = serverBundleFor(options.cliEntry, env, platform);
  const uid = options.uid ?? process.getuid?.();
  if (
    bundle !== null &&
    uid !== undefined &&
    !(options.desktopSession ?? desktopSessionReader(log))(uid)
  )
    return { refused: noDesktopSessionRefusal(env) };
  if (
    platform === 'darwin' &&
    uid !== undefined &&
    (options.updateInstalling ?? updateInstallingReader(env, log))(uid)
  )
    return { refused: updateInstallingRefusal(env), updateInstalling: true };
  const startup = createStartupLog({
    path: hostPathsFor(env).logPath,
    source: 'cli-launch',
    startedAt,
  });
  startup.checkpoint('launcher-enter');
  return bundle === null
    ? launchDirectly(options, startup)
    : launchThroughSystemLauncher(options, bundle, startup);
}

type StartupLog = ReturnType<typeof createStartupLog>;

function launchThroughSystemLauncher(
  options: LaunchOptions,
  bundle: string,
  startup: StartupLog,
): StartedHost {
  const env = options.env ?? process.env;
  const paths = hostPathsFor(env);
  const logged = openHostStderr(() => paths.logPath);
  if (typeof logged === 'number') closeSync(logged);
  const startId = randomUUID();
  const args = helperBundleStartArgs({
    bundle,
    channel: resolveDesktopProductName(env),
    cliEntry: options.cliEntry,
    cloudOrigin:
      resolveDesktopProductName(env) === 'oss' ? ossHostOrigin(env) : env.OK_CLOUD_ORIGIN,
    trigger: options.trigger,
    ...(typeof logged === 'number' ? { logPath: paths.logPath } : {}),
    startId,
  });
  const spawnAt = startup.checkpoint('host-open-start');
  const child = spawn(options.launcher ?? SYSTEM_APP_LAUNCHER, args, {
    detached: true,
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true,
  });
  const launcher = watchStart(child, env, startup, {
    spawned: () => startup.checkpoint('host-open-spawned', { since: spawnAt, childPid: child.pid }),
    failed: () => startup.checkpoint('host-open-failed', { since: spawnAt }),
    closed: () => startup.checkpoint('host-open-finish', { since: spawnAt }),
  });
  const product = DESKTOP_PRODUCTS[resolveDesktopProductName(env)].productName;
  let processFailure: string | undefined;
  return {
    failure: () => {
      const launcherFailure = launcher.failure();
      if (launcherFailure !== undefined) return launcherFailure;
      if (processFailure === undefined) {
        const recorded = takeStartFailure(paths, startId);
        if (recorded !== null)
          processFailure = `${product} couldn't start: ${asSentence(recorded.replaceAll(/\s+/g, ' ').trim())}`;
      }
      return processFailure;
    },
    logWriteError: launcher.logWriteError,
  };
}

function launchDirectly(options: LaunchOptions, startup: StartupLog): StartedHost {
  const env = options.env ?? process.env;
  const stderr = openHostStderr(() => hostPathsFor(env).logPath);
  const spawnAt = startup.checkpoint('host-spawn-start');
  const child = spawn(
    process.execPath,
    [
      options.cliEntry,
      'host',
      '--host-kind',
      hostKindFor(options.cliEntry, env),
      '--trigger',
      options.trigger,
    ],
    {
      detached: true,
      cwd: backgroundWorkingDirectory(),
      stdio: ['ignore', 'ignore', stderr],
      windowsHide: true,
      env,
    },
  );
  if (typeof stderr === 'number') closeSync(stderr);
  return watchStart(child, env, startup, {
    spawned: () => startup.checkpoint('host-spawn-finish', { since: spawnAt, childPid: child.pid }),
    failed: () => startup.checkpoint('host-spawn-failed', { since: spawnAt }),
    closed: () => undefined,
  });
}

function watchStart(
  child: ChildProcess,
  env: NodeJS.ProcessEnv,
  startup: StartupLog,
  phases: {
    readonly spawned: () => void;
    readonly failed: () => void;
    readonly closed: () => void;
  },
): StartedHost {
  const product = DESKTOP_PRODUCTS[resolveDesktopProductName(env)].productName;
  const heard = [child.stdout, child.stderr].map((output) => {
    const stream = { said: '' };
    output?.setEncoding('utf8');
    output?.on('data', (chunk: string) => {
      stream.said += chunk;
    });
    if (output instanceof Socket) output.unref();
    return stream;
  });
  let spawned = false;
  child.on('spawn', () => {
    spawned = true;
    phases.spawned();
  });
  let failure: string | undefined;
  child.on('error', (error) => {
    phases.failed();
    failure = `${product} couldn't start: ${error.message}.`;
  });
  child.on('close', (code, signal) => {
    if (!spawned) return;
    phases.closed();
    if (code === 0) return;
    const status = signal ?? `exit ${code}`;
    const launcherSaid = heard
      .map(({ said }) => said)
      .join(' ')
      .replaceAll(/\s+/g, ' ')
      .trim();
    failure =
      launcherSaid === ''
        ? `${product} couldn't start (${status}).`
        : `${product} couldn't start (${status}): ${asSentence(launcherSaid)}`;
  });
  child.unref();
  return { failure: () => failure, logWriteError: () => startup.writeFailure() };
}
