import { EventEmitter } from 'node:events';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, posix, sep } from 'node:path';
import { DESKTOP_PRODUCTS } from '@inkeep/openknowledge-core';
import { compile } from '@inkeep/openknowledge-core/desktop-build';
import {
  backgroundHostPaths,
  ICON_QUIT_ARGUMENT,
  readLaunchRequest,
} from '@inkeep/openknowledge-core/server';
import { enrichedSpawnEnv } from '@inkeep/openknowledge-server';
import { afterEach, expect, onTestFinished, test } from 'vitest';
import { serveDetachedLaunch } from '../../../utility/detached-launch.ts';
import {
  appHostLaunchFor,
  appHostSpawnArgs,
  backgroundUiReopener,
  type CloudBackgroundHost,
  directHostSpawnArgs,
  ensureBackgroundUiRunning,
  hasIconProgram,
  hostEnvWithCloudOrigin,
  OPENED_BY_APP_ARGUMENT,
  reopenBackgroundUiOnAppFocus,
  startCloudBackgroundHost,
} from './app-host.ts';
import type { DetachedLaunchRequest } from './detached-launch.ts';

let root: string | undefined;

afterEach(() => {
  if (root) rmSync(root, { recursive: true, force: true });
  root = undefined;
});

function launch(withMenuBar: boolean, isPackaged = true, platform: NodeJS.Platform = 'darwin') {
  root = mkdtempSync(join(tmpdir(), 'ok-app-host-'));
  const contents = join(root, 'OpenKnowledge Cloud.app', 'Contents');
  if (withMenuBar)
    mkdirSync(join(contents, 'Library', 'LoginItems', 'OpenKnowledge Cloud Menu.app'), {
      recursive: true,
    });
  return {
    platform,
    isPackaged,
    channel: 'cloud' as const,
    execPath: join(contents, 'MacOS', 'OpenKnowledge Cloud'),
    cliMjsPath: '/x/cli.mjs',
    env: { PATH: '/usr/bin' },
  };
}

const LOG_PATH = '/home/someone/.openknowledge-cloud/logs/background-host.log';

test('the packaged macOS app asks the app launcher for a new instance of its server bundle, not its menu bar app, naming what made the start', () => {
  const made = launch(true);
  const input = { ...made, execPath: made.execPath.split(sep).join('/') };
  const app = posix.dirname(posix.dirname(posix.dirname(input.execPath)));
  for (const trigger of ['app', 'user'] as const)
    expect(appHostSpawnArgs(input, trigger, LOG_PATH)).toStrictEqual({
      file: '/usr/bin/open',
      args: [
        '-g',
        '-n',
        '-a',
        posix.join(app, 'Contents', 'Frameworks', 'OpenKnowledge Cloud Server.app'),
        '--env',
        'ELECTRON_RUN_AS_NODE=1',
        '--env',
        'OPENKNOWLEDGE_CHANNEL=cloud',
        '--stderr',
        LOG_PATH,
        '--args',
        '/x/cli.mjs',
        'host',
        '--host-kind',
        'app',
        '--trigger',
        trigger,
      ],
      env: {
        ...enrichedSpawnEnv('darwin', input.env),
        ELECTRON_RUN_AS_NODE: '1',
        OPENKNOWLEDGE_CHANNEL: 'cloud',
      },
    });
});

test('in development the app starts the host itself', () => {
  for (const input of [launch(true, false), launch(true, false, 'win32')]) {
    const args = appHostSpawnArgs(input, 'app', LOG_PATH);
    expect(args.args).toEqual(['/x/cli.mjs', 'host', '--host-kind', 'app', '--trigger', 'app']);
    expect(args.env.ELECTRON_RUN_AS_NODE).toBe('1');
    expect(args.env.OPENKNOWLEDGE_CHANNEL).toBe('cloud');
  }
});

test('the tray starts the host directly with its own trigger', () => {
  const input = launch(false, true, 'linux');
  const args = directHostSpawnArgs(input, 'login');
  expect(args.file).toBe(input.execPath);
  expect(args.args).toEqual(['/x/cli.mjs', 'host', '--host-kind', 'app', '--trigger', 'login']);
  expect(args.env.ELECTRON_RUN_AS_NODE).toBe('1');
});

test('a packaged Cloud app starts only its background process from its bundled command line, through the app launcher on macOS and directly on Windows and Linux', () => {
  root = mkdtempSync(join(tmpdir(), 'ok-app-host-'));
  const app = join(root, 'OpenKnowledge Cloud.app');
  const execPath = join(app, 'Contents', 'MacOS', 'OpenKnowledge Cloud');
  const env = { PATH: '/usr/bin', HOME: '/home/someone' };
  const cliMjsPath = join(
    app,
    'Contents',
    'Resources',
    'app.asar.unpacked',
    'node_modules',
    '@inkeep',
    'openknowledge',
    'dist',
    'cli.mjs',
  );
  const packaged = appHostLaunchFor({
    isPackaged: true,
    resourcesPath: join(app, 'Contents', 'Resources'),
    mainDir: join(root, 'unused'),
    execPath,
    env,
    variant: 'cloud',
  });
  expect(packaged).toStrictEqual({
    platform: process.platform,
    isPackaged: true,
    channel: 'cloud',
    execPath,
    cliMjsPath,
    env,
  });
  const hostArgs = [cliMjsPath, 'host', '--host-kind', 'app', '--trigger', 'user'];
  const mac = {
    ...packaged,
    platform: 'darwin' as const,
    execPath: packaged.execPath.split(sep).join('/'),
  };
  expect(appHostSpawnArgs(mac, 'user', LOG_PATH)).toStrictEqual({
    file: '/usr/bin/open',
    args: [
      '-g',
      '-n',
      '-a',
      posix.join(
        app.split(sep).join('/'),
        'Contents',
        'Frameworks',
        'OpenKnowledge Cloud Server.app',
      ),
      '--env',
      'ELECTRON_RUN_AS_NODE=1',
      '--env',
      'OPENKNOWLEDGE_CHANNEL=cloud',
      '--stderr',
      LOG_PATH,
      '--args',
      ...hostArgs,
    ],
    env: {
      ...enrichedSpawnEnv('darwin', env),
      ELECTRON_RUN_AS_NODE: '1',
      OPENKNOWLEDGE_CHANNEL: 'cloud',
    },
  });
  for (const platform of ['win32', 'linux'] as const)
    expect(appHostSpawnArgs({ ...packaged, platform }, 'user', LOG_PATH)).toStrictEqual({
      file: execPath,
      args: hostArgs,
      env: {
        ...enrichedSpawnEnv(platform, env),
        ELECTRON_RUN_AS_NODE: '1',
        OPENKNOWLEDGE_CHANNEL: 'cloud',
      },
    });
});

class InProcessLauncher extends EventEmitter {
  postMessage(request: DetachedLaunchRequest): void {
    serveDetachedLaunch({
      once: (_event, handler) => handler({ data: request }),
      postMessage: (reply) => this.emit('message', reply),
    });
  }

  kill(): boolean {
    this.emit('exit', 0);
    return true;
  }
}

test('a run from source launches its own background process, under the dev channel and home, with the checkout SQLite engine', async () => {
  root = mkdtempSync(join(tmpdir(), 'ok-app-src-'));
  const cli = join(root, 'cli', 'dist', 'cli.mjs');
  mkdirSync(dirname(cli), { recursive: true });
  writeFileSync(
    cli,
    "process.stderr.write(JSON.stringify({ argv: process.argv.slice(2), channel: process.env.OPENKNOWLEDGE_CHANNEL, nativeRoot: process.env.OK_SQLITE_NATIVE_ROOT }) + '\\n');\n",
  );
  const host = startCloudBackgroundHost({
    home: root,
    version: 'test',
    launch: appHostLaunchFor({
      isPackaged: false,
      resourcesPath: join(root, 'resources'),
      mainDir: join(root, 'desktop', 'out', 'main'),
      execPath: process.execPath,
      env: { HOME: root, PATH: process.env.PATH, OPENKNOWLEDGE_CHANNEL: 'dev' },
      variant: 'cloud',
    }),
    forkDetachedLauncher: () => new InProcessLauncher(),
    showItemInFolder: () => undefined,
    iconSetting: { read: () => false, subscribe: () => () => undefined },
    answers: {
      promptFolder: async () => null,
      confirmSeedFolder: async () => false,
      updateFromCli: async () => null,
    },
    appBindings: () => [],
    mirrorBindings: () => undefined,
    currentPrincipal: () => null,
    logger: { info: () => undefined, warn: () => undefined, error: () => undefined },
    startWaitMs: 0,
    reconnectMs: 60_000,
  });
  try {
    const dev = backgroundHostPaths(DESKTOP_PRODUCTS.dev, root);
    const logged = () => (existsSync(dev.logPath) ? readFileSync(dev.logPath, 'utf8') : '');
    await expect.poll(logged, { timeout: 20_000 }).toMatch(/\n$/);
    expect(JSON.parse(logged())).toEqual({
      argv: ['host', '--host-kind', 'app', '--trigger', 'app'],
      channel: 'dev',
      nativeRoot: join(root, 'sqlite-storage', 'native'),
    });
    expect(existsSync(dev.launchRequestPath)).toBe(true);
    expect(existsSync(join(root, DESKTOP_PRODUCTS.cloud.userHomeDirName))).toBe(false);
    await expect.poll(() => host.status()).toBe('connecting');
  } finally {
    host.close();
  }
});

test('a Start from the user in development starts the host with the user trigger', () => {
  expect(appHostSpawnArgs(launch(false, false), 'user', LOG_PATH).args.slice(-2)).toEqual([
    '--trigger',
    'user',
  ]);
});

test("on Windows and Linux the app starts the background host through the launcher, without the app's crash handler", async () => {
  const homes = mkdtempSync(join(tmpdir(), 'ok-app-host-'));
  const hosts: CloudBackgroundHost[] = [];
  onTestFinished(() => {
    for (const host of hosts) host.close();
    rmSync(homes, { recursive: true, force: true });
  });
  for (const platform of ['win32', 'linux'] as const) {
    const home = join(homes, platform);
    mkdirSync(home);
    const execPath = join(home, 'OpenKnowledge Cloud');
    const requests: DetachedLaunchRequest[] = [];
    const host = startCloudBackgroundHost({
      home,
      version: 'test',
      launch: {
        platform,
        isPackaged: false,
        channel: 'cloud',
        execPath,
        cliMjsPath: '/x/cli.mjs',
        env: { PATH: '/usr/bin', FOO: 'bar', CHROME_CRASHPAD_PIPE_NAME: 'app-crash-handler' },
      },
      forkDetachedLauncher: () => ({
        once: () => undefined,
        postMessage: (request) => requests.push(request),
        kill: () => true,
      }),
      showItemInFolder: () => undefined,
      iconSetting: { read: () => false, subscribe: () => () => undefined },
      answers: {
        promptFolder: async () => null,
        confirmSeedFolder: async () => false,
        updateFromCli: async () => null,
      },
      appBindings: () => [],
      mirrorBindings: () => undefined,
      currentPrincipal: () => null,
      logger: { info: () => undefined, warn: () => undefined, error: () => undefined },
      startWaitMs: 0,
    });
    hosts.push(host);
    await host.attach();
    expect(requests).toEqual([
      expect.objectContaining({
        file: execPath,
        logPath: backgroundHostPaths(DESKTOP_PRODUCTS.cloud, home).logPath,
      }),
    ]);
    expect(requests[0]?.env.FOO).toBe('bar');
    expect(requests[0]?.env).not.toHaveProperty('CHROME_CRASHPAD_PIPE_NAME');
  }
});

test('an app that is quitting asks for no background host, even from a connection under way, and asks again once the quit is cancelled', async () => {
  const home = mkdtempSync(join(tmpdir(), 'ok-app-host-'));
  onTestFinished(() => rmSync(home, { recursive: true, force: true }));
  const paths = backgroundHostPaths(DESKTOP_PRODUCTS.cloud, home);
  const requests: DetachedLaunchRequest[] = [];
  const host = startCloudBackgroundHost({
    home,
    version: 'test',
    launch: {
      platform: 'linux',
      isPackaged: false,
      channel: 'cloud',
      execPath: join(home, 'OpenKnowledge Cloud'),
      cliMjsPath: '/x/cli.mjs',
      env: { PATH: '/usr/bin' },
    },
    forkDetachedLauncher: () => ({
      once: () => undefined,
      postMessage: (request) => requests.push(request),
      kill: () => true,
    }),
    showItemInFolder: () => undefined,
    iconSetting: { read: () => false, subscribe: () => () => undefined },
    answers: {
      promptFolder: async () => null,
      confirmSeedFolder: async () => false,
      updateFromCli: async () => null,
    },
    appBindings: () => [],
    mirrorBindings: () => undefined,
    currentPrincipal: () => null,
    logger: { info: () => undefined, warn: () => undefined, error: () => undefined },
    startWaitMs: 0,
    reconnectMs: 60_000,
  });
  onTestFinished(() => host.close());
  host.beginQuit();

  expect(await host.attach()).toBe('could-not-start');
  expect(await host.connectForOpen()).toMatchObject({
    kind: 'unavailable',
    status: 'could-not-start',
  });
  expect(requests).toEqual([]);
  expect(existsSync(paths.launchRequestPath)).toBe(false);

  host.resumeAfterUpdate();
  await host.attach();
  expect(requests).toHaveLength(1);
  expect(readLaunchRequest(paths)).toMatchObject({ trigger: 'app' });
});

function recordingRunner(running: boolean, opens = true) {
  const calls: [string, readonly string[]][] = [];
  const spawned: { file: string; args: readonly string[] }[] = [];
  const run = async (file: string, args: readonly string[]) => {
    calls.push([file, args]);
    return file === '/usr/bin/pgrep' ? running : opens;
  };
  return {
    calls,
    spawned,
    deps: (showIcon = true) => ({
      run,
      spawnTray: (spec: { file: string; args: readonly string[] }) =>
        spawned.push({ file: spec.file, args: spec.args }),
      showIcon: () => showIcon,
    }),
  };
}

test('opening the app reopens the menu bar app when it is not running, and leaves a running one alone', async () => {
  const input = launch(true);
  const stopped = recordingRunner(false);
  expect(await ensureBackgroundUiRunning(input, stopped.deps())).toBe('launched');
  const menuBar = join(
    dirname(dirname(input.execPath)),
    'Library',
    'LoginItems',
    'OpenKnowledge Cloud Menu.app',
  );
  expect(stopped.calls.at(-1)).toEqual(['/usr/bin/open', ['-g', menuBar]]);
  const running = recordingRunner(true);
  expect(await ensureBackgroundUiRunning(input, running.deps())).toBe('running');
  expect(running.calls.map(([file]) => file)).toEqual(['/usr/bin/pgrep']);
  expect([...stopped.spawned, ...running.spawned]).toEqual([]);
});

test('with the icon setting off, opening the macOS app opens no menu bar app', async () => {
  const off = recordingRunner(false);
  expect(await ensureBackgroundUiRunning(launch(true), off.deps(false))).toBe('off');
  expect(off.calls).toEqual([]);
});

test('opening a packaged Windows or Linux app starts the tray while the icon setting is on, which a running tray takes as a second launch', async () => {
  for (const platform of ['win32', 'linux'] as const) {
    const input = launch(false, true, platform);
    const on = recordingRunner(false);
    expect(await ensureBackgroundUiRunning(input, on.deps(true))).toBe('launched');
    expect(on.spawned).toEqual([
      { file: input.execPath, args: ['--background', OPENED_BY_APP_ARGUMENT] },
    ]);
    expect(on.calls).toEqual([]);
    const off = recordingRunner(false);
    expect(await ensureBackgroundUiRunning(input, off.deps(false))).toBe('off');
    expect(off.spawned).toEqual([]);
  }
});

function focusedApp(input: ReturnType<typeof launch>, runner: ReturnType<typeof recordingRunner>) {
  const warned: Record<string, unknown>[] = [];
  let showIcon = false;
  const ensureUi = backgroundUiReopener(
    input,
    { run: runner.deps().run, spawnTray: runner.deps().spawnTray, showIcon: () => showIcon },
    (fields) => warned.push(fields),
  );
  const app = new EventEmitter();
  const settled: Promise<void>[] = [];
  reopenBackgroundUiOnAppFocus(app, () => {
    const done = ensureUi();
    settled.push(done);
    return done;
  });
  return {
    warned,
    showIcon: (on: boolean) => {
      showIcon = on;
    },
    focus: async (event: 'activate' | 'second-instance', argv: readonly string[] = []) => {
      if (event === 'second-instance') app.emit(event, {}, argv);
      else app.emit(event);
      await Promise.all(settled);
    },
  };
}

test('opening or refocusing the Windows or Linux app brings the tray back only while the icon setting is on', async () => {
  for (const platform of ['win32', 'linux'] as const) {
    const input = launch(false, true, platform);
    const runner = recordingRunner(false);
    const app = focusedApp(input, runner);
    app.showIcon(false);
    await app.focus('activate');
    await app.focus('second-instance');
    expect(runner.spawned).toEqual([]);
    app.showIcon(true);
    await app.focus('activate');
    expect(runner.spawned).toEqual([
      { file: input.execPath, args: ['--background', OPENED_BY_APP_ARGUMENT] },
    ]);
    await app.focus('second-instance');
    expect(runner.spawned).toHaveLength(2);
    await app.focus('second-instance', [ICON_QUIT_ARGUMENT]);
    expect(runner.spawned).toHaveLength(2);
    expect(app.warned).toEqual([]);
    if (root) rmSync(root, { recursive: true, force: true });
  }
});

test('opening or refocusing the macOS app reopens a menu bar that is not running while the icon setting is on, and leaves a running one alone', async () => {
  const input = launch(true);
  const menuBar = join(
    dirname(dirname(input.execPath)),
    'Library',
    'LoginItems',
    'OpenKnowledge Cloud Menu.app',
  );
  const quit = recordingRunner(false);
  const app = focusedApp(input, quit);
  await app.focus('activate');
  expect(quit.calls).toEqual([]);
  app.showIcon(true);
  await app.focus('activate');
  expect(quit.calls.at(-1)).toEqual(['/usr/bin/open', ['-g', menuBar]]);
  await app.focus('second-instance');
  expect(quit.calls.filter(([file]) => file === '/usr/bin/open')).toHaveLength(2);
  const running = recordingRunner(true);
  const runningApp = focusedApp(input, running);
  runningApp.showIcon(true);
  await runningApp.focus('activate');
  expect(running.calls.map(([file]) => file)).toEqual(['/usr/bin/pgrep']);
  const broken = recordingRunner(false, false);
  const failing = focusedApp(input, broken);
  failing.showIcon(true);
  await failing.focus('activate');
  expect(failing.warned).toEqual([{ err: expect.any(Error) }]);
});

test('a packaged Mac build has an icon program only when it carries its menu bar app, and Windows and Linux builds always have one', () => {
  const input = launch(false);
  expect(hasIconProgram(input)).toBe(false);
  for (const platform of ['win32', 'linux'] as const)
    expect(hasIconProgram({ ...input, platform })).toBe(true);
  mkdirSync(
    join(dirname(dirname(input.execPath)), 'Library', 'LoginItems', 'OpenKnowledge Cloud Menu.app'),
    { recursive: true },
  );
  expect(hasIconProgram(input)).toBe(true);
});

test('without a nested menu bar app on macOS or in development nothing is launched', async () => {
  for (const input of [launch(false), launch(true, false), launch(true, false, 'linux')]) {
    const runner = recordingRunner(false);
    expect(await ensureBackgroundUiRunning(input, runner.deps())).toBe('unavailable');
    expect(runner.calls).toEqual([]);
    expect(runner.spawned).toEqual([]);
  }
});

test('a menu bar app that cannot be opened is reported', async () => {
  await expect(
    ensureBackgroundUiRunning(launch(true), recordingRunner(false, false).deps()),
  ).rejects.toThrow(/could not be opened/);
});

test('the host Desktop starts inherits the Cloud server Desktop trusts', () => {
  expect(hostEnvWithCloudOrigin({ HOME: '/home/a' }, 'https://cloud.example').OK_CLOUD_ORIGIN).toBe(
    'https://cloud.example',
  );
  expect(
    hostEnvWithCloudOrigin(
      { HOME: '/home/a', OK_CLOUD_ORIGIN: 'https://dev.example/x' },
      'https://dev.example',
    ).OK_CLOUD_ORIGIN,
  ).toBe('https://dev.example');
  expect(hostEnvWithCloudOrigin({ HOME: '/home/a' }, undefined)).toEqual({ HOME: '/home/a' });
});

test("a packaged app starts its own channel's host when OPENKNOWLEDGE_CHANNEL names another channel", () => {
  const launch = appHostLaunchFor({
    isPackaged: true,
    resourcesPath: '/opt/OpenKnowledge Cloud/resources',
    mainDir: '/opt/OpenKnowledge Cloud/unused',
    execPath: '/opt/OpenKnowledge Cloud/openknowledge-cloud',
    env: { OPENKNOWLEDGE_CHANNEL: 'beta' },
    variant: 'cloud',
  });
  expect(
    directHostSpawnArgs({ ...launch, platform: 'linux' }, 'app').env.OPENKNOWLEDGE_CHANNEL,
  ).toBe('cloud');
});

test('OSS keeps a default for launching separate from an explicit override when attaching', () => {
  root = mkdtempSync(join(tmpdir(), 'oss-launch-'));
  const build = compile('self', {
    sourceVersion: '0.0.0-unknown',
    purpose: 'local',
    command: 'build',
    embeddedOrigin: 'https://internal.example',
    buildId: 'f'.repeat(64),
  });
  if (build.kind !== 'checked') throw new Error(build.message);
  writeFileSync(join(root, 'desktop-build.json'), build.bytes);
  const base = {
    isPackaged: true,
    variant: 'oss',
    resourcesPath: root,
    mainDir: root,
    execPath: join(root, 'OpenKnowledge-OSS'),
    env: hostEnvWithCloudOrigin({}, 'https://internal.example'),
  } as const;
  expect(appHostLaunchFor(base).expectation).toEqual({
    slot: 'oss',
    buildId: 'f'.repeat(64),
    explicitOrigin: undefined,
  });
  const pinnedDevice = appHostLaunchFor({
    ...base,
    env: { ...base.env, OK_DESKTOP_HOST_DEVICE: '1' },
    explicitOrigin: '',
  });
  expect(pinnedDevice.expectation?.explicitOrigin).toBeNull();
  expect(directHostSpawnArgs(pinnedDevice, 'menu').env.OK_CLOUD_ORIGIN).toBe('');
  expect(() =>
    appHostLaunchFor({
      ...base,
      env: { OK_DESKTOP_HOST_DEVICE: '1' },
      explicitOrigin: 'https://other.test',
    }),
  ).toThrow();
  const overridden = appHostLaunchFor({
    ...base,
    explicitOrigin: 'https://internal.example/some/path',
  });
  expect(overridden.expectation?.explicitOrigin).toBe('https://internal.example');
  expect(() => appHostLaunchFor({ ...base, explicitOrigin: 'not-an-origin' })).toThrow(
    'OK_CLOUD_ORIGIN',
  );
});

test.each([null, 'https://selected.test'])(
  'the packaged app passes the adopted service %s to the OSS menu',
  async (explicitOrigin) => {
    const input = launch(false);
    const menu = join(
      dirname(dirname(input.execPath)),
      'Library',
      'LoginItems',
      'OpenKnowledge-OSS Menu.app',
    );
    mkdirSync(menu, { recursive: true });
    const runner = recordingRunner(false);
    await ensureBackgroundUiRunning(
      {
        ...input,
        channel: 'oss',
        expectation: { slot: 'oss', buildId: 'a'.repeat(64), explicitOrigin },
        env: { OK_CLOUD_ORIGIN: 'https://embedded.test' },
      },
      runner.deps(),
    );
    const selection =
      explicitOrigin === null
        ? ['--env', 'OK_DESKTOP_HOST_DEVICE=1', '--env', 'OK_CLOUD_ORIGIN=']
        : ['--env', 'OK_CLOUD_ORIGIN=https://selected.test'];
    expect(runner.calls.at(-1)).toEqual(['/usr/bin/open', ['-g', ...selection, menu]]);
  },
);

test('the macOS OSS helper restarts the adopted service over the embedded default', () => {
  const base = {
    ...launch(false),
    channel: 'oss' as const,
    env: { OK_CLOUD_ORIGIN: 'https://embedded.test' },
  };
  const spawn = (explicitOrigin: string | null) =>
    appHostSpawnArgs(
      {
        ...base,
        expectation: { slot: 'oss', buildId: 'a'.repeat(64), explicitOrigin },
      },
      'app',
      LOG_PATH,
    );
  const device = spawn(null);
  expect.soft(device.args).toContain('OK_DESKTOP_HOST_DEVICE=1');
  expect.soft(device.args).not.toContain('OK_CLOUD_ORIGIN=https://embedded.test');
  expect(spawn('https://selected.test').args).toContain('OK_CLOUD_ORIGIN=https://selected.test');
});

test('OSS serve reads the checkout manifest and forwards explicit origins through the macOS launcher', () => {
  root = mkdtempSync(join(tmpdir(), 'oss-serve-'));
  const mainDir = join(root, 'desktop', 'out', 'main');
  mkdirSync(mainDir, { recursive: true });
  const build = compile('self', {
    command: 'serve',
    purpose: 'local',
    sourceVersion: '0.0.0-unknown',
    buildId: 'd'.repeat(64),
  });
  if (build.kind !== 'checked') throw new Error(build.message);
  writeFileSync(join(mainDir, 'desktop-build.json'), build.bytes);
  const input = {
    variant: 'oss',
    mainDir,
    execPath: join(root, 'Electron'),
    resourcesPath: root,
    isPackaged: false,
    env: { OK_CLOUD_ORIGIN: 'https://s.example' },
    explicitOrigin: 'https://s.example',
  } as const;
  const launch = appHostLaunchFor(input);
  expect(launch.expectation).toEqual({
    slot: 'oss',
    buildId: build.manifest.buildId,
    explicitOrigin: 'https://s.example',
  });
  expect(launch.cliMjsPath).toBe(join(root, 'cli/dist/cli.mjs'));
  const mac = appHostSpawnArgs(
    { ...launch, platform: 'darwin', isPackaged: true },
    'app',
    join(root, 'log'),
  );
  expect(mac.args).toContain('OK_CLOUD_ORIGIN=https://s.example');
  expect(() => appHostLaunchFor({ ...input, isPackaged: true, resourcesPath: mainDir })).toThrow(
    /different installation/,
  );
});
