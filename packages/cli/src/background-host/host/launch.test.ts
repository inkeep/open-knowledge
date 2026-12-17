import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { isAbsolute, join, relative, sep } from 'node:path';
import { DESKTOP_PRODUCTS } from '@inkeep/openknowledge-core';
import {
  backgroundHostPaths,
  type HostTrigger,
  readAndClearLaunchRequest,
} from '@inkeep/openknowledge-core/server';
import { afterEach, expect, onTestFinished, test, vi } from 'vitest';
import { z } from 'zod';
import { hostKindFor, serverBundleFor } from './launch.ts';

let root: string | undefined;

afterEach(() => {
  vi.unstubAllEnvs();
  if (root) rmSync(root, { recursive: true, force: true });
  root = undefined;
});

function installedApp(withMenuBar: boolean) {
  root ??= mkdtempSync(join(tmpdir(), 'ok-launch-'));
  const home = root;
  const contents = join(home, 'OpenKnowledge Cloud.app', 'Contents');
  const resources = join(contents, 'Resources');
  const dist = join(
    resources,
    'app.asar.unpacked',
    'node_modules',
    '@inkeep',
    'openknowledge',
    'dist',
  );
  mkdirSync(dist, { recursive: true });
  writeFileSync(join(resources, 'app.asar'), '');
  const menuBar = join(contents, 'Library', 'LoginItems', 'OpenKnowledge Cloud Menu.app');
  if (withMenuBar) mkdirSync(menuBar, { recursive: true });
  return { cliEntry: join(dist, 'cli.mjs'), menuBar, home };
}

test('a CLI inside an installed Cloud app on macOS finds the server program bundled beside the app, and nothing elsewhere', () => {
  const env = { OPENKNOWLEDGE_CHANNEL: 'cloud' };
  const { cliEntry, home } = installedApp(false);
  expect(serverBundleFor(cliEntry, env, 'darwin')).toBe(
    join(
      home,
      'OpenKnowledge Cloud.app',
      'Contents',
      'Frameworks',
      'OpenKnowledge Cloud Server.app',
    ),
  );
  expect(serverBundleFor(cliEntry, env, 'linux')).toBeNull();
  expect(hostKindFor(cliEntry)).toBe('app');
  const outside = '/usr/local/lib/node_modules/@inkeep/openknowledge/dist/cli.mjs';
  expect(serverBundleFor(outside, env, 'darwin')).toBeNull();
  expect(hostKindFor(outside)).toBe('cli');
});

async function launchInsideInstalledApp(options: {
  readonly trigger: HostTrigger;
  readonly env: (home: string) => NodeJS.ProcessEnv;
}) {
  const { cliEntry, home } = installedApp(false);
  const spawned: { file: string; args: readonly string[]; env: NodeJS.ProcessEnv }[] = [];
  vi.doMock('node:child_process', () => ({
    spawn: (file: string, args: readonly string[], spawnOptions: { env: NodeJS.ProcessEnv }) => {
      spawned.push({ file, args, env: spawnOptions.env });
      return { on: () => undefined, unref: () => undefined };
    },
  }));
  const platform = Object.getOwnPropertyDescriptor(process, 'platform');
  const electron = Object.getOwnPropertyDescriptor(process.versions, 'electron');
  Object.defineProperty(process, 'platform', { value: 'linux' });
  Object.defineProperty(process.versions, 'electron', { value: '44.5.1', configurable: true });
  try {
    vi.resetModules();
    const { launchBackgroundHost } = await import('./launch.ts');
    launchBackgroundHost({
      cliEntry,
      trigger: options.trigger,
      env: options.env(home),
      accountHome: home,
    });
  } finally {
    if (platform) Object.defineProperty(process, 'platform', platform);
    if (electron) Object.defineProperty(process.versions, 'electron', electron);
    else delete (process.versions as Record<string, string | undefined>).electron;
    vi.doUnmock('node:child_process');
  }
  return { spawned, home, cliEntry };
}

test('a CLI inside an installed app on Windows or Linux starts the process itself, with no tray and no launch request', async () => {
  vi.stubEnv('OPENKNOWLEDGE_CHANNEL', 'cloud');
  const { spawned, home, cliEntry } = await launchInsideInstalledApp({
    trigger: 'pipe',
    env: (dir) => ({ ELECTRON_RUN_AS_NODE: '1', PATH: '/bin', HOME: dir }),
  });
  expect(spawned).toEqual([
    {
      file: process.execPath,
      args: [cliEntry, 'host', '--host-kind', 'app', '--trigger', 'pipe'],
      env: { ELECTRON_RUN_AS_NODE: '1', PATH: '/bin', HOME: home },
    },
  ]);
  expect(readAndClearLaunchRequest(backgroundHostPaths(DESKTOP_PRODUCTS.cloud, home))).toBeNull();
});

test('a host started directly writes its stderr to the host log, so a crash on boot leaves a record', async () => {
  root = mkdtempSync(join(tmpdir(), 'ok-launch-'));
  const cliEntry = join(root, 'cli.mjs');
  writeFileSync(
    cliEntry,
    "process.stderr.write('working-directory=' + process.cwd() + '\\n'); process.stderr.write('boot failed: missing module\\n'); process.exit(3);\n",
  );
  vi.resetModules();
  const { launchBackgroundHost } = await import('./launch.ts');
  let launched: ReturnType<typeof launchBackgroundHost>;
  const callerCwd = process.cwd();
  vi.stubEnv('TMPDIR', root);
  vi.stubEnv('TEMP', root);
  vi.stubEnv('TMP', root);
  mkdirSync(join(root, '.openknowledge'), { recursive: true });
  process.chdir(root);
  try {
    launched = launchBackgroundHost({
      cliEntry,
      trigger: 'pipe',
      env: { ...process.env, HOME: root, USERPROFILE: root, OPENKNOWLEDGE_CHANNEL: 'cloud' },
      accountHome: root,
      updateInstalling: () => false,
    });
  } finally {
    process.chdir(callerCwd);
  }
  if (launched.refused !== undefined) throw new Error(launched.refused);
  await vi.waitFor(() => expect(launched.failure()).toContain('exit 3'), { timeout: 10_000 });
  const paths = backgroundHostPaths(DESKTOP_PRODUCTS.cloud, root);
  const log = readFileSync(paths.logPath, 'utf8');
  expect(log).toContain('boot failed: missing module');
  const cwd = /^working-directory=(.+)$/m.exec(log)?.[1]?.trimEnd();
  if (cwd === undefined) throw new Error('The launched host did not report its working directory');
  const fromBrain = relative(realpathSync(root), realpathSync(cwd));
  expect(isAbsolute(fromBrain) || fromBrain === '..' || fromBrain.startsWith(`..${sep}`)).toBe(
    true,
  );
  expect(existsSync(paths.launchRequestPath)).toBe(false);
});

const checkpoint = z.object({
  source: z.literal('cli-launch'),
  phase: z.string(),
  time: z.iso.datetime(),
  elapsedMs: z.number().nonnegative(),
  phaseMs: z.number().nonnegative(),
});

function launchCheckpoints(logPath: string) {
  return readFileSync(logPath, 'utf8')
    .split('\n')
    .filter((line) => line.startsWith('{'))
    .map((line) => checkpoint.safeParse(JSON.parse(line)))
    .flatMap((parsed) => (parsed.success ? [parsed.data] : []));
}

test('a directly started host records timed checkpoints before it can answer', async () => {
  root = mkdtempSync(join(tmpdir(), 'ok-launch-'));
  const home = root;
  const cliEntry = join(home, 'cli.mjs');
  writeFileSync(cliEntry, "process.stderr.write('startup probe reached\\n'); process.exit(3);\n");
  let clock = 0;
  const clockSpy = vi.spyOn(performance, 'now').mockImplementation(() => clock);
  onTestFinished(() => {
    clockSpy.mockRestore();
  });
  vi.resetModules();
  const { launchBackgroundHost } = await import('./launch.ts');
  const launched = launchBackgroundHost({
    cliEntry,
    trigger: 'pipe',
    env: { ...process.env, HOME: home, USERPROFILE: home, OPENKNOWLEDGE_CHANNEL: 'cloud' },
    accountHome: home,
    updateInstalling: () => false,
  });
  clock = 25;
  if (launched.refused !== undefined) throw new Error(launched.refused);
  await vi.waitFor(() => expect(launched.failure()).toContain('exit 3'));
  const logPath = backgroundHostPaths(DESKTOP_PRODUCTS.cloud, home).logPath;
  expect(readFileSync(logPath, 'utf8')).toContain('startup probe reached');
  const stamps = launchCheckpoints(logPath);
  expect(stamps.map((stamp) => stamp.phase)).toEqual(
    expect.arrayContaining(['launcher-enter', 'host-spawn-start', 'host-spawn-finish']),
  );
  expect(stamps.find((stamp) => stamp.phase === 'host-spawn-finish')).toMatchObject({
    elapsedMs: 25,
    phaseMs: 25,
  });
});

function standInLauncher(dir: string, exitCode: number) {
  const recorded = join(dir, 'launcher-args.json');
  const launcher = join(dir, 'open');
  writeFileSync(
    launcher,
    `#!/usr/bin/env node\nrequire('node:fs').appendFileSync(${JSON.stringify(recorded)}, JSON.stringify(process.argv.slice(2)) + '\\n');\nprocess.exit(${exitCode});\n`,
    { mode: 0o755 },
  );
  const requests = () =>
    readFileSync(recorded, 'utf8')
      .split('\n')
      .filter(Boolean)
      .map((line) => JSON.parse(line) as string[]);
  return {
    launcher,
    requests,
    args: () => {
      const [only, ...more] = requests();
      expect(more).toEqual([]);
      return only ?? [];
    },
  };
}

test.skipIf(process.platform === 'win32')(
  "on a Mac with the app installed, a call asks the system's app launcher to start the server program's own bundle as a new instance, saying what made the start",
  async () => {
    const { cliEntry, home } = installedApp(true);
    const stand = standInLauncher(home, 0);
    const sessions: number[] = [];
    vi.resetModules();
    const { launchBackgroundHost } = await import('./launch.ts');
    const launched = launchBackgroundHost({
      cliEntry,
      trigger: 'pipe',
      env: { OPENKNOWLEDGE_CHANNEL: 'cloud', HOME: home },
      accountHome: home,
      platform: 'darwin',
      uid: 501,
      desktopSession: (uid) => {
        sessions.push(uid);
        return true;
      },
      updateInstalling: () => false,
      launcher: stand.launcher,
    });
    if (launched.refused !== undefined) throw new Error(launched.refused);
    const paths = backgroundHostPaths(DESKTOP_PRODUCTS.cloud, home);
    await vi.waitFor(() =>
      expect(launchCheckpoints(paths.logPath).map((stamp) => stamp.phase)).toContain(
        'host-open-finish',
      ),
    );
    expect(stand.args()).toEqual([
      '-g',
      '-n',
      '-a',
      join(
        home,
        'OpenKnowledge Cloud.app',
        'Contents',
        'Frameworks',
        'OpenKnowledge Cloud Server.app',
      ),
      '--env',
      'ELECTRON_RUN_AS_NODE=1',
      '--env',
      'OPENKNOWLEDGE_CHANNEL=cloud',
      '--stderr',
      paths.logPath,
      '--args',
      cliEntry,
      'host',
      '--host-kind',
      'app',
      '--trigger',
      'pipe',
      '--start-id',
      expect.stringMatching(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/),
    ]);
    expect(sessions).toEqual([501]);
    expect(launched.failure()).toBeUndefined();
    expect(launchCheckpoints(paths.logPath).map((stamp) => stamp.phase)).toEqual(
      expect.arrayContaining(['launcher-enter', 'host-open-start', 'host-open-spawned']),
    );
    expect(existsSync(paths.launchRequestPath)).toBe(false);
  },
);

test.skipIf(process.platform === 'win32')(
  'on a Mac, an OpenKnowledge-OSS call admitted to a device server asks the launcher to start a device server',
  async () => {
    const { cliEntry, home } = installedApp(false);
    const stand = standInLauncher(home, 0);
    vi.resetModules();
    const { launchBackgroundHost } = await import('./launch.ts');
    const launched = launchBackgroundHost({
      cliEntry,
      trigger: 'cli',
      env: {
        OPENKNOWLEDGE_CHANNEL: 'oss',
        OK_DESKTOP_HOST_DEVICE: '1',
        OK_CLOUD_ORIGIN: '',
        HOME: home,
      },
      accountHome: home,
      platform: 'darwin',
      uid: 501,
      desktopSession: () => true,
      updateInstalling: () => false,
      launcher: stand.launcher,
    });
    if (launched.refused !== undefined) throw new Error(launched.refused);
    const paths = backgroundHostPaths(DESKTOP_PRODUCTS.oss, home);
    await vi.waitFor(
      () =>
        expect(launchCheckpoints(paths.logPath).map((stamp) => stamp.phase)).toContain(
          'host-open-finish',
        ),
      { timeout: 10_000 },
    );
    expect(stand.args()).toEqual(
      expect.arrayContaining(['OK_DESKTOP_HOST_DEVICE=1', 'OK_CLOUD_ORIGIN=']),
    );
  },
);

test.skipIf(process.platform === 'win32' || process.getuid?.() === 0)(
  "on a Mac, a start whose log can't be opened still asks the launcher, without pointing the process's error output at that log",
  async () => {
    const { cliEntry, home } = installedApp(false);
    const stand = standInLauncher(home, 0);
    const paths = backgroundHostPaths(DESKTOP_PRODUCTS.cloud, home);
    mkdirSync(paths.stateRoot, { recursive: true, mode: 0o500 });
    vi.resetModules();
    const { launchBackgroundHost } = await import('./launch.ts');
    const launched = launchBackgroundHost({
      cliEntry,
      trigger: 'cli',
      env: { OPENKNOWLEDGE_CHANNEL: 'cloud', HOME: home },
      accountHome: home,
      platform: 'darwin',
      uid: 501,
      desktopSession: () => true,
      updateInstalling: () => false,
      launcher: stand.launcher,
    });
    if (launched.refused !== undefined) throw new Error(launched.refused);
    await vi.waitFor(() => expect(stand.requests()).toHaveLength(1));
    expect(stand.args()).not.toContain('--stderr');
    expect(stand.args().slice(-4)).toEqual(['--trigger', 'cli', '--start-id', expect.any(String)]);
    expect(launched.logWriteError()).toMatch(/EACCES/);
  },
);

test.skipIf(process.platform === 'win32')(
  'on a Mac with the app installed and nobody logged in at the desktop, a call is refused at once with that reason and starts nothing',
  async () => {
    const { cliEntry, home } = installedApp(false);
    const stand = standInLauncher(home, 0);
    vi.resetModules();
    const { launchBackgroundHost } = await import('./launch.ts');
    const launched = launchBackgroundHost({
      cliEntry,
      trigger: 'pipe',
      env: { OPENKNOWLEDGE_CHANNEL: 'cloud', HOME: home },
      accountHome: home,
      platform: 'darwin',
      uid: 501,
      desktopSession: () => false,
      launcher: stand.launcher,
    });
    expect(launched).toEqual({
      refused:
        "OpenKnowledge Cloud couldn't start because your account isn't logged in at this Mac's desktop. It can start once your account is logged in there.",
    });
    expect(existsSync(join(home, 'launcher-args.json'))).toBe(false);
    expect(existsSync(backgroundHostPaths(DESKTOP_PRODUCTS.cloud, home).logPath)).toBe(false);
  },
);

test.skipIf(process.platform === 'win32')(
  'on a Mac with the app installed, a call while its update installs is refused at once with that fact and starts nothing',
  async () => {
    const { cliEntry, home } = installedApp(true);
    const stand = standInLauncher(home, 0);
    const asked: number[] = [];
    vi.resetModules();
    const { launchBackgroundHost } = await import('./launch.ts');
    const launched = launchBackgroundHost({
      cliEntry,
      trigger: 'pipe',
      env: { OPENKNOWLEDGE_CHANNEL: 'cloud', HOME: home },
      accountHome: home,
      platform: 'darwin',
      uid: 501,
      desktopSession: () => true,
      updateInstalling: (uid) => {
        asked.push(uid);
        return true;
      },
      launcher: stand.launcher,
    });
    expect(launched).toEqual({
      refused:
        'OpenKnowledge Cloud is installing an update on this computer, so it did not start and nothing ran. It can start once the update has finished.',
      updateInstalling: true,
    });
    expect(asked).toEqual([501]);
    expect(existsSync(join(home, 'launcher-args.json'))).toBe(false);
    expect(existsSync(backgroundHostPaths(DESKTOP_PRODUCTS.cloud, home).logPath)).toBe(false);
  },
);

test('on a Mac where the command line came from npm, a call while the matching app installs an update is refused at once with that fact and starts nothing', async () => {
  root = mkdtempSync(join(tmpdir(), 'ok-launch-'));
  const home = root;
  const dist = join(home, 'npm-global', 'lib', 'node_modules', '@inkeep', 'openknowledge', 'dist');
  mkdirSync(dist, { recursive: true });
  const cliEntry = join(dist, 'cli.mjs');
  const started = join(home, 'started');
  writeFileSync(
    cliEntry,
    `import { writeFileSync } from 'node:fs';\nwriteFileSync(${JSON.stringify(started)}, '');\nprocess.exit(3);\n`,
  );
  vi.resetModules();
  const { launchBackgroundHost } = await import('./launch.ts');
  const sessions: number[] = [];
  const asked: number[] = [];
  const launched = launchBackgroundHost({
    cliEntry,
    trigger: 'cli',
    env: { HOME: home, USERPROFILE: home },
    accountHome: home,
    platform: 'darwin',
    uid: 501,
    desktopSession: (uid) => {
      sessions.push(uid);
      return true;
    },
    updateInstalling: (uid) => {
      asked.push(uid);
      return true;
    },
  });
  if (launched.refused === undefined)
    await vi.waitFor(() => expect(launched.failure()).toContain('exit 3'), { timeout: 10_000 });
  expect(existsSync(started)).toBe(false);
  expect(launched).toEqual({
    refused:
      'OpenKnowledge is installing an update on this computer, so it did not start and nothing ran. It can start once the update has finished.',
    updateInstalling: true,
  });
  expect(asked).toEqual([501]);
  expect(sessions).toEqual([]);
  expect(existsSync(backgroundHostPaths(DESKTOP_PRODUCTS.stable, home).logPath)).toBe(false);
});

test('on a Mac without the app, a start goes directly and never reads the desktop session', async () => {
  root = mkdtempSync(join(tmpdir(), 'ok-launch-'));
  const home = root;
  const cliEntry = join(home, 'cli.mjs');
  writeFileSync(cliEntry, 'process.exit(3);\n');
  vi.resetModules();
  const { launchBackgroundHost } = await import('./launch.ts');
  const read: number[] = [];
  const launched = launchBackgroundHost({
    cliEntry,
    trigger: 'cli',
    env: { ...process.env, HOME: home, USERPROFILE: home, OPENKNOWLEDGE_CHANNEL: 'cloud' },
    accountHome: home,
    platform: 'darwin',
    uid: 501,
    desktopSession: (uid) => {
      read.push(uid);
      return false;
    },
    updateInstalling: () => false,
  });
  if (launched.refused !== undefined) throw new Error(launched.refused);
  await vi.waitFor(() => expect(launched.failure()).toContain('exit 3'));
  expect(read).toEqual([]);
});

test('a caller whose HOME is not the account home never starts the machine-wide host', async () => {
  const { cliEntry, home } = installedApp(false);
  const stand = standInLauncher(home, 0);
  const callerHome = join(home, 'agent-home');
  mkdirSync(callerHome, { recursive: true });
  vi.resetModules();
  const { launchBackgroundHost } = await import('./launch.ts');
  const logged: string[] = [];
  const launched = launchBackgroundHost({
    cliEntry,
    trigger: 'pipe',
    env: { OPENKNOWLEDGE_CHANNEL: 'cloud', HOME: callerHome },
    accountHome: join(home, 'account-home'),
    platform: 'darwin',
    uid: 501,
    desktopSession: () => true,
    launcher: stand.launcher,
    log: (message) => logged.push(message),
  });
  expect(launched.refused).toContain("It starts when run with your account's home folder");
  expect(launched.refused).toContain(
    `a different home folder (${callerHome}) than your account's (${join(home, 'account-home')})`,
  );
  expect('failure' in launched).toBe(false);
  expect(logged).toEqual([]);
  expect(existsSync(join(home, 'launcher-args.json'))).toBe(false);
});

async function launchedFor(options: {
  readonly callerHome: string;
  readonly accountHome: string;
  readonly env?: NodeJS.ProcessEnv;
}) {
  const { cliEntry, home } = installedApp(false);
  const stand = standInLauncher(home, 0);
  vi.resetModules();
  const { launchBackgroundHost } = await import('./launch.ts');
  const launched = launchBackgroundHost({
    cliEntry,
    trigger: 'pipe',
    env: { OPENKNOWLEDGE_CHANNEL: 'cloud', HOME: options.callerHome, ...options.env },
    accountHome: options.accountHome,
    platform: 'darwin',
    uid: 501,
    desktopSession: () => true,
    updateInstalling: () => false,
    launcher: stand.launcher,
  });
  return { launched, stand, home };
}

test.runIf(process.platform !== 'win32')(
  'a caller HOME that links to the account state root starts the host for that root',
  async () => {
    root ??= mkdtempSync(join(tmpdir(), 'ok-launch-'));
    const accountHome = join(root, 'account-home');
    const callerHome = join(root, 'agent-home');
    mkdirSync(join(accountHome, '.openknowledge-cloud'), { recursive: true, mode: 0o700 });
    mkdirSync(callerHome, { recursive: true });
    symlinkSync(
      join(accountHome, '.openknowledge-cloud'),
      join(callerHome, '.openknowledge-cloud'),
    );
    const { launched, stand } = await launchedFor({ callerHome, accountHome });
    expect(launched.refused).toBeUndefined();
    await vi.waitFor(() => expect(stand.requests()).toHaveLength(1));
    expect(stand.args().slice(-4)).toEqual(['--trigger', 'pipe', '--start-id', expect.any(String)]);
  },
);

test.runIf(process.platform !== 'win32')(
  'an isolated dev profile starts its own host even though HOME is not the account home',
  async () => {
    root ??= mkdtempSync(join(tmpdir(), 'ok-launch-'));
    const callerHome = join(root, 'dev-home');
    mkdirSync(callerHome, { recursive: true });
    const { launched, home } = await launchedFor({
      callerHome,
      accountHome: join(root, 'account-home'),
      env: { OK_LOCAL_DEV_PROFILE: callerHome },
    });
    expect(launched.refused).toBeUndefined();
    await vi.waitFor(() => expect(existsSync(join(home, 'launcher-args.json'))).toBe(true));
  },
);

test.runIf(process.platform !== 'win32')(
  'a caller HOME spelled through a linked folder matches the account home before its state folder exists',
  async () => {
    root ??= mkdtempSync(join(tmpdir(), 'ok-launch-'));
    const accountHome = join(root, 'account-home');
    const alias = join(root, 'alias');
    mkdirSync(accountHome, { recursive: true });
    symlinkSync(root, alias);
    const { launched, home } = await launchedFor({
      callerHome: join(alias, 'account-home'),
      accountHome,
    });
    expect(launched.refused).toBeUndefined();
    await vi.waitFor(() => expect(existsSync(join(home, 'launcher-args.json'))).toBe(true));
  },
);
