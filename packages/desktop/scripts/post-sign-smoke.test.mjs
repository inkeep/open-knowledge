import * as childProcess from 'node:child_process';
import { once } from 'node:events';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { hostname, tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { format } from 'node:util';
import { helperBundleStartArgs } from '@inkeep/openknowledge-core/helper-bundle';
import {
  backgroundHostPaths,
  ensurePrivateRunDir,
  GATEWAY_DISCOVERY_VERSION,
  isProcessAlive,
  processStartToken,
  readSystemProcessStart,
  serveControlSocket,
  thisComputersSettingsFile,
} from '@inkeep/openknowledge-core/server';
import { afterEach, expect, test, vi } from 'vitest';
import {
  __test_loginItemReadback,
  applicationIdentifier,
  associatedDomains,
  bundlePaths,
  loginItemState,
  menuBarIconProblems,
  productRegistrations,
  registrationReadback,
  responsiblePath,
  shippedLaunchEntries,
  signedAppIdProblem,
} from './post-sign-smoke.mjs';

const ownerLockAttempts = vi.hoisted(() => ({ seen: () => undefined, RealFileLock: undefined }));

vi.mock('@inkeep/openknowledge-native-config', async (importOriginal) => {
  const native = await importOriginal();
  ownerLockAttempts.RealFileLock = native.FileLock;
  return {
    ...native,
    FileLock: new Proxy(native.FileLock, {
      construct: (target, args) => {
        ownerLockAttempts.seen(args[0]);
        return Reflect.construct(target, args);
      },
    }),
  };
});

vi.mock('node:child_process', async (importOriginal) => ({
  ...(await importOriginal()),
  execFileSync: vi.fn(),
  spawnSync: vi.fn(),
}));

const realChildProcess = await vi.importActual('node:child_process');

const homes = [];
const releases = [];

afterEach(async () => {
  ownerLockAttempts.seen = () => undefined;
  vi.restoreAllMocks();
  vi.useRealTimers();
  for (const release of releases.splice(0).reverse()) await release();
  for (const home of homes.splice(0)) rmSync(home, { recursive: true, force: true });
});

const DUMP = `
 #1:
                 UUID: 1
                 Name: OpenKnowledge Cloud
                 Type: app
          Disposition: [enabled, allowed, visible, notified] (0x9)
           Identifier: 2.com.inkeep.open-knowledge.cloud.menubar

 #2:
                 UUID: 2
                 Name: Other
          Disposition: [disabled, allowed, visible, notified] (0x8)
           Identifier: 2.com.example.other
`;

test('the login-item readback finds the menu-bar app and reads its disposition', () => {
  expect(loginItemState(DUMP, 'com.inkeep.open-knowledge.cloud.menubar')).toBe('enabled');
  expect(loginItemState(DUMP, 'com.example.other')).toBe('disabled');
  expect(loginItemState(DUMP, 'com.inkeep.open-knowledge.cloud')).toBe('missing');
});

const LAUNCHER_ID = 'com.inkeep.open-knowledge.cloud.launcher';

function launcherDump(registered) {
  return registered
    ? `
 #1:
                 UUID: 1
                 Name: OpenKnowledge Cloud
                 Type: app (0x2)
          Disposition: [enabled, allowed, notified] (0xb)
           Identifier: 2.${LAUNCHER_ID}
    Bundle Identifier: ${LAUNCHER_ID}
`
    : '';
}

function bundlePlist(paths, args) {
  const key = args[1].replace('Print :', '');
  const plist = args[2].startsWith(paths.launcher)
    ? { CFBundleIdentifier: LAUNCHER_ID }
    : args[2].startsWith(paths.menuBar)
      ? {
          CFBundleIdentifier: 'com.inkeep.open-knowledge.cloud.menubar',
          OKUserHomeDirName: '.openknowledge-cloud',
          OKChannel: 'cloud',
        }
      : { CFBundleIdentifier: 'com.inkeep.open-knowledge.cloud' };
  return Buffer.from(plist[key]);
}

function startAtLoginCommand(paths, file, args, _system) {
  if (file !== paths.helperBinary || args[1] !== 'start-at-login') return null;
  expect(args).toEqual([paths.brainCli, 'start-at-login', args[2], '--format', 'json']);
  return args[2];
}

test('the login item readback sets each value through the bundled command and finds the launcher in the census only while one is chosen that starts something', async () => {
  const home = mkdtempSync(join(tmpdir(), 'ok-post-sign-'));
  homes.push(home);
  const paths = bundlePaths('/A/OpenKnowledge Cloud.app', 'OpenKnowledge Cloud');
  const hostPaths = backgroundHostPaths({ userHomeDirName: '.openknowledge-cloud' }, home);
  const chosen = [];
  let registered = false;
  let iconOnWhenAsked;
  vi.spyOn(console, 'log').mockImplementation(() => undefined);
  vi.spyOn(childProcess, 'execFileSync').mockImplementation((_file, args) =>
    bundlePlist(paths, args),
  );
  vi.spyOn(childProcess, 'spawnSync').mockImplementation((file, args, options) => {
    const value = startAtLoginCommand(paths, file, args);
    if (value !== null) {
      chosen.push(value);
      iconOnWhenAsked ??= readFileSync(thisComputersSettingsFile(hostPaths).path, 'utf8');
      expect(options.env).toMatchObject({ HOME: home, OPENKNOWLEDGE_CHANNEL: 'cloud' });
      registered = value !== 'off';
      return {
        status: 0,
        stdout: JSON.stringify({
          chosen: value,
          system: registered ? 'registered' : 'not_registered',
        }),
        stderr: '',
      };
    }
    if (file === 'sudo' && args.join(' ') === 'sfltool dumpbtm')
      return { status: 0, stdout: launcherDump(registered), stderr: '' };
    throw new Error(`unexpected command: ${file} ${args.join(' ')}`);
  });
  await expect(__test_loginItemReadback(paths, home)).resolves.toBeUndefined();
  expect(chosen).toEqual(['background', 'app', 'off', 'background']);
  expect(iconOnWhenAsked).toBe('background:\n  showIcon: true\n');
});

test('the login item readback fails when the launcher stays registered after Start at login is turned off', async () => {
  const home = mkdtempSync(join(tmpdir(), 'ok-post-sign-'));
  homes.push(home);
  const paths = bundlePaths('/A/OpenKnowledge Cloud.app', 'OpenKnowledge Cloud');
  vi.useFakeTimers({ toFake: ['Date', 'setTimeout'] });
  vi.spyOn(console, 'log').mockImplementation(() => undefined);
  vi.spyOn(childProcess, 'execFileSync').mockImplementation((_file, args) =>
    bundlePlist(paths, args),
  );
  vi.spyOn(childProcess, 'spawnSync').mockImplementation((file, args) => {
    const value = startAtLoginCommand(paths, file, args);
    if (value !== null)
      return {
        status: 0,
        stdout: JSON.stringify({
          chosen: value,
          system: value === 'off' ? 'not_registered' : 'registered',
        }),
        stderr: '',
      };
    if (file === 'sudo') return { status: 0, stdout: launcherDump(true), stderr: '' };
    throw new Error(`unexpected command: ${file} ${args.join(' ')}`);
  });
  const result = __test_loginItemReadback(paths, home).then(
    () => null,
    (error) => error,
  );
  await vi.runAllTimersAsync();
  expect(await result).toMatchObject({
    message: `after start-at-login off, the login item for ${LAUNCHER_ID} is enabled`,
  });
});

test('a refused Start at login change keeps the command’s answer in the failure', async () => {
  const home = mkdtempSync(join(tmpdir(), 'ok-post-sign-'));
  homes.push(home);
  const paths = bundlePaths('/A/OpenKnowledge Cloud.app', 'OpenKnowledge Cloud');
  vi.spyOn(childProcess, 'execFileSync').mockImplementation((_file, args) =>
    bundlePlist(paths, args),
  );
  const refusal = JSON.stringify({ error: { code: 'system_refused', message: 'macOS said no' } });
  vi.spyOn(childProcess, 'spawnSync').mockReturnValue({ status: 65, stdout: refusal, stderr: '' });
  await expect(__test_loginItemReadback(paths, home)).rejects.toMatchObject({
    message: `start-at-login background exited 65: ${refusal}`,
  });
});

test('the nested programs are the menu-bar app, the launcher, the login-item tool and the server helper inside the main app', () => {
  const paths = bundlePaths('/A/OpenKnowledge Cloud.app', 'OpenKnowledge Cloud');
  expect(paths.menuBar).toBe(
    resolve('/A/OpenKnowledge Cloud.app/Contents/Library/LoginItems/OpenKnowledge Cloud Menu.app'),
  );
  expect(paths.launcher).toBe(
    resolve(
      '/A/OpenKnowledge Cloud.app/Contents/Library/LoginItems/OpenKnowledge Cloud Launcher.app',
    ),
  );
  expect(paths.loginItemTool).toBe(resolve('/A/OpenKnowledge Cloud.app/Contents/MacOS/login-item'));
  expect(paths.helperBinary).toBe(
    resolve(
      '/A/OpenKnowledge Cloud.app/Contents/Frameworks/OpenKnowledge Cloud Server.app/Contents/MacOS/OpenKnowledge Cloud Helper',
    ),
  );
});

test('a relative app path still yields a keyring path require() loads as a file', () => {
  const paths = bundlePaths(
    'dist-desktop/mac-arm64/OpenKnowledge Cloud.app',
    'OpenKnowledge Cloud',
  );
  expect(paths.keyring).toBe(
    join(
      process.cwd(),
      'dist-desktop/mac-arm64/OpenKnowledge Cloud.app/Contents/Resources/app.asar/node_modules/@napi-rs/keyring',
    ),
  );
});

test('the launch-entry check finds a launch entry in the app or its menu-bar app, and nothing when none ships', () => {
  const root = mkdtempSync(join(tmpdir(), 'ok-post-sign-launch-entry-'));
  homes.push(root);
  const paths = bundlePaths(join(root, 'OpenKnowledge Cloud.app'), 'OpenKnowledge Cloud');
  mkdirSync(join(paths.menuBar, 'Contents', 'MacOS'), { recursive: true });
  expect(shippedLaunchEntries(paths)).toEqual([]);
  const entry = join(
    paths.menuBar,
    'Contents',
    'Library',
    'LaunchAgents',
    'com.inkeep.open-knowledge.cloud.background.plist',
  );
  mkdirSync(join(entry, '..'), { recursive: true });
  writeFileSync(entry, '<plist/>');
  expect(shippedLaunchEntries(paths)).toEqual([entry]);
  const appEntry = join(paths.app, 'Contents', 'Library', 'LaunchAgents', 'other.plist');
  mkdirSync(join(appEntry, '..'), { recursive: true });
  writeFileSync(appEntry, '<plist/>');
  expect(shippedLaunchEntries(paths)).toEqual([appEntry, entry]);
});

const REGISTERED = `
 #1:
                 UUID: 1
                 Name: OpenKnowledge Cloud Menu
                 Type: app (0x2)
          Disposition: [enabled, allowed, notified] (0xb)
           Identifier: 2.com.inkeep.open-knowledge.cloud.menubar
    Bundle Identifier: com.inkeep.open-knowledge.cloud.menubar

 #2:
                 UUID: 2
                 Name: Other
                 Type: app (0x2)
          Disposition: [enabled, allowed, notified] (0xb)
           Identifier: 2.com.inkeep.open-knowledge.cloudy

 #3:
                 UUID: 3
                 Name: OpenKnowledge
                 Type: app (0x2)
          Disposition: [enabled, allowed, notified] (0xb)
           Identifier: 2.com.inkeep.open-knowledge
`;

const WITH_A_LAUNCH_ENTRY = `${REGISTERED}
 #4:
                 UUID: 4
                 Name: OpenKnowledge Cloud
                 Type: agent (0x8)
          Disposition: [enabled, allowed, notified] (0xb)
           Identifier: 8.com.inkeep.open-knowledge.cloud.background
    Parent Identifier: 2.com.inkeep.open-knowledge.cloud.menubar
`;

test("the registration census lists only the product's own entries, so an added one shows", () => {
  const appId = 'com.inkeep.open-knowledge.cloud';
  expect(productRegistrations(REGISTERED, appId)).toEqual([
    'app (0x2) 2.com.inkeep.open-knowledge.cloud.menubar',
  ]);
  expect(productRegistrations(WITH_A_LAUNCH_ENTRY, appId)).toEqual([
    'agent (0x8) 8.com.inkeep.open-knowledge.cloud.background',
    'app (0x2) 2.com.inkeep.open-knowledge.cloud.menubar',
  ]);
});

test('the responsibility read takes the responsible path launchctl procinfo prints', () => {
  const helper =
    '/Applications/OpenKnowledge Cloud.app/Contents/Frameworks/OpenKnowledge Cloud Server.app/Contents/MacOS/OpenKnowledge Cloud Helper';
  expect(
    responsiblePath(
      `program path = ${helper}\nresponsible pid = 2458\nresponsible unique pid = 2458\nresponsible path = ${helper}\n`,
    ),
  ).toBe(helper);
  expect(responsiblePath('program path = /bin/sh\n')).toBeNull();
});

test("the icon check passes only a menu-bar app that ships the app's own icon under the app's names", () => {
  const root = mkdtempSync(join(tmpdir(), 'ok-post-sign-icon-'));
  homes.push(root);
  const paths = bundlePaths(join(root, 'OpenKnowledge Cloud.app'), 'OpenKnowledge Cloud');
  const appKeys = { CFBundleIconFile: 'icon.icns', CFBundleIconName: 'Icon' };
  const menuBarKeys = { ...appKeys };
  vi.spyOn(childProcess, 'execFileSync').mockImplementation((file, args) => {
    expect(file).toBe('/usr/libexec/PlistBuddy');
    const key = args[1].replace('Print :', '');
    const keys = args[2].startsWith(paths.menuBar) ? menuBarKeys : appKeys;
    return Buffer.from(keys[key]);
  });
  const resources = join(paths.menuBar, 'Contents', 'Resources');
  expect(menuBarIconProblems(paths)).toEqual([
    `${join(resources, 'icon.icns')} is missing or empty`,
    `${join(resources, 'Assets.car')} is missing or empty`,
  ]);
  mkdirSync(resources, { recursive: true });
  writeFileSync(join(resources, 'icon.icns'), 'icns');
  writeFileSync(join(resources, 'Assets.car'), 'car');
  expect(menuBarIconProblems(paths)).toEqual([]);
  menuBarKeys.CFBundleIconName = 'MenuBar';
  expect(menuBarIconProblems(paths)).toEqual([
    "CFBundleIconName is MenuBar, expected the app's Icon",
  ]);
});

const APP_ID = 'com.inkeep.open-knowledge.cloud';
const _MENU_ID = `${APP_ID}.menubar`;
const BOOTING_HOST_PORT = 24819;
const CALL_START_PORT = 24820;
const IDLE_UNTIL_PARENT_EXITS = "process.stdin.on('end', () => process.exit()).resume();";

function ownProcess(args, options) {
  const child = childProcess.spawn(process.execPath, args, {
    env: {},
    stdio: ['pipe', 'ignore', 'ignore'],
    ...options,
  });
  const exited = once(child, 'exit');
  releases.push(async () => {
    if (child.exitCode === null && child.signalCode === null) child.kill();
    await exited;
  });
  return child;
}

async function startOwnedHolder() {
  const holder = ownProcess(['-e', IDLE_UNTIL_PARENT_EXITS]);
  await once(holder, 'spawn');
  return holder;
}

function spawnHostCommand(paths) {
  const start = helperBundleStartArgs({
    bundle: paths.serverHelper,
    channel: 'cloud',
    cliEntry: paths.cliEntry,
    trigger: 'login',
  });
  mkdirSync(dirname(paths.cliEntry), { recursive: true });
  writeFileSync(paths.cliEntry, `${IDLE_UNTIL_PARENT_EXITS}\n`);
  return ownProcess(start.slice(start.indexOf('--args') + 1), { argv0: paths.helperBinary });
}

function writeGatewayLock(hostPaths, pid, port) {
  rmSync(hostPaths.discoveryPath, { force: true });
  const processStart = processStartToken(readSystemProcessStart(pid));
  writeFileSync(
    hostPaths.discoveryPath,
    JSON.stringify({
      pid,
      hostname: hostname(),
      port,
      ...(port === 0 ? {} : { url: `http://127.0.0.1:${port}` }),
      startedAt: new Date().toISOString(),
      worktreeRoot: hostPaths.stateRoot,
      processStart,
      protocolVersion: 1,
      runtimeVersion: 'post-sign-smoke-test',
      host: 'app',
      tokenPath: hostPaths.tokenPath,
      controlSocket: hostPaths.controlSocketPath,
      discoveryVersion: GATEWAY_DISCOVERY_VERSION,
    }),
    { mode: 0o600 },
  );
  return processStart;
}

async function callStartRig({ atQuit, atScan = () => undefined, atProbe = () => undefined }) {
  const home = mkdtempSync(join(tmpdir(), 'ok-post-sign-call-'));
  homes.push(home);
  const hostPaths = backgroundHostPaths({ userHomeDirName: '.openknowledge-cloud' }, home);
  ensurePrivateRunDir(hostPaths);
  const paths = bundlePaths(join(home, 'OpenKnowledge Cloud.app'), 'OpenKnowledge Cloud');
  const holder = await startOwnedHolder();
  const events = [];
  let serving;
  let quit = false;
  let scans = 0;
  let probes = 0;
  let registered = false;
  const rig = {
    home,
    hostPaths,
    paths,
    holder,
    events,
    holderStart: undefined,
    starting: {
      process: holder,
      wins: () => isProcessAlive(holder.pid),
      end: () => holder.kill(),
    },
    serve: (pid, port, trigger) => {
      serving = { pid, port, trigger };
      return writeGatewayLock(hostPaths, pid, port);
    },
  };
  const control = await serveControlSocket(hostPaths, {
    hello: () => ({ pid: serving.pid, port: serving.port, version: 'test', host: 'app' }),
    handlers: {
      stop: () => {
        events.push(`stop ${serving.pid}`);
        rig.starting.end();
        return {};
      },
      status: () => ({ trigger: serving.trigger }),
    },
  });
  releases.push(() => control.close());
  ownerLockAttempts.seen = (path) => {
    if (path !== hostPaths.ownerLockPath) return;
    probes += 1;
    atProbe(rig, probes);
  };
  vi.spyOn(childProcess, 'execFileSync').mockImplementation((file, args, options) => {
    if (file !== '/usr/libexec/PlistBuddy')
      return realChildProcess.execFileSync(file, args, options);
    return bundlePlist(paths, args);
  });
  vi.spyOn(childProcess, 'spawnSync').mockImplementation((file, args, options) => {
    const ok = (stdout = '') => ({ status: 0, stdout, stderr: '' });
    const value = startAtLoginCommand(paths, file, args);
    if (value !== null) {
      registered = value !== 'off';
      return ok(
        JSON.stringify({ chosen: value, system: registered ? 'registered' : 'not_registered' }),
      );
    }
    if (file === '/usr/bin/osascript') {
      if (!quit) {
        quit = true;
        atQuit(rig);
      }
      return ok();
    }
    if (file === '/bin/ps') {
      scans += 1;
      atScan(rig, scans);
      return realChildProcess.spawnSync(file, args, options);
    }
    if (file === 'sudo' && args[0] === 'sfltool')
      return ok(`${REGISTERED}${launcherDump(registered)}`);
    if (file === 'sudo' && args[0] === 'launchctl')
      return ok(`responsible path = ${paths.helperBinary}\n`);
    if (file === '/usr/bin/open') {
      if (rig.starting.wins()) {
        events.push('own start lost the lock');
        rig.serve(rig.starting.process.pid, BOOTING_HOST_PORT, 'login');
        return ok();
      }
      if (!ownStartTakesOwnerLock(hostPaths))
        throw new Error(`own start found ${hostPaths.ownerLockPath} held`);
      rig.serve(process.pid, CALL_START_PORT, args[args.indexOf('--trigger') + 1]);
      events.push(`own start serves trigger ${serving.trigger}`);
      return ok();
    }
    throw new Error(`unexpected command: ${file} ${args.join(' ')}`);
  });
  return rig;
}

function ownStartTakesOwnerLock(hostPaths) {
  writeFileSync(hostPaths.ownerLockPath, '', { flag: 'a', mode: 0o600 });
  try {
    const lock = new ownerLockAttempts.RealFileLock(hostPaths.ownerLockPath);
    releases.push(() => lock.release());
    return true;
  } catch (error) {
    if (error instanceof Error && error.message === 'FILE_LOCKED') return false;
    throw error;
  }
}

function holderAtPortZero(rig) {
  rig.holderStart = writeGatewayLock(rig.hostPaths, rig.holder.pid, 0);
  rig.events.push('holder at port 0');
}

test("the call-start step waits for a booting lock holder that becomes its owner, stops it, and then its own start reports the call's trigger", async () => {
  const rig = await callStartRig({
    atQuit: (rig) => {
      holderAtPortZero(rig);
      setImmediate(() => {
        rig.serve(rig.holder.pid, BOOTING_HOST_PORT, 'login');
        rig.events.push('holder answers as owner');
      });
    },
  });
  const holderExit = once(rig.holder, 'exit');
  const logged = [];
  vi.spyOn(console, 'log').mockImplementation((...args) => logged.push(format(...args)));
  vi.spyOn(console, 'info').mockImplementation(() => undefined);
  await registrationReadback(rig.paths, rig.home);
  expect(rig.events).toEqual([
    'holder at port 0',
    'holder answers as owner',
    `stop ${rig.holder.pid}`,
    'own start serves trigger pipe',
  ]);
  await holderExit;
  expect(rig.holder.signalCode).toBe('SIGTERM');
  expect(logged).toContain(
    `call start: the server program started for a call (pid ${process.pid}) is held responsible itself and registered nothing`,
  );
});

test('the call-start step ends with a precondition failure, not a verdict, when a booting lock holder never answers as its owner by the deadline', async () => {
  const rig = await callStartRig({ atQuit: holderAtPortZero });
  vi.spyOn(console, 'log').mockImplementation(() => undefined);
  vi.spyOn(console, 'info').mockImplementation(() => undefined);
  vi.useFakeTimers({ toFake: ['Date', 'setTimeout'] });
  const result = registrationReadback(rig.paths, rig.home).then(
    () => null,
    (error) => error,
  );
  await vi.runAllTimersAsync();
  const error = await result;
  expect(rig.events).toEqual(['holder at port 0']);
  expect(rig.holderStart).toBeDefined();
  expect(error?.message).toBe(
    `call-start precondition: process ${rig.holder.pid} (start ${JSON.stringify(rig.holderStart)}) still holds the gateway lock and did not answer as its owner within 30000 ms of the step's start`,
  );
  expect(error.message).not.toMatch(/^call start: |not a flake|readback verdict/);
  expect(rig.holder.exitCode).toBeNull();
  expect(rig.holder.signalCode).toBeNull();
});

function hostStartsHoldingNoLock(rig) {
  spawnHostCommand(
    bundlePaths(join(rig.home, 'Elsewhere', 'OpenKnowledge Cloud.app'), 'OpenKnowledge Cloud'),
  );
  const host = spawnHostCommand(rig.paths);
  let running = true;
  rig.starting = {
    process: host,
    wins: () => running,
    end: () => {
      running = false;
      host.kill();
    },
  };
  rig.events.push('host started, holding no lock');
}

function ownerLockHeldWithNoGatewayLock(rig) {
  writeFileSync(rig.hostPaths.ownerLockPath, '', { flag: 'a', mode: 0o600 });
  const lock = new ownerLockAttempts.RealFileLock(rig.hostPaths.ownerLockPath);
  releases.push(() => lock.release());
  let held = true;
  rig.starting = {
    process: rig.holder,
    wins: () => held,
    end: () => {
      held = false;
      lock.release();
      rig.holder.kill();
    },
  };
  rig.events.push('owner lock held, no gateway lock');
}

const onSecondLook = (transition) => (rig, look) => {
  if (look === 2) transition(rig);
};

function startingHostTakesGatewayLock(rig) {
  rig.serve(rig.starting.process.pid, BOOTING_HOST_PORT, 'login');
  rig.events.push('starting host holds the gateway lock');
}

function startingHostExits(rig) {
  rig.starting.end();
  rig.events.push('starting host exited');
}

const windowsCannotRunTheMacOnlyReleaseCheckProcessScan = process.platform === 'win32';

const STARTING_HOSTS = [
  [
    'a host it spawned that has taken no lock yet',
    hostStartsHoldingNoLock,
    'host started, holding no lock',
    'atScan',
  ],
  [
    'a host that holds the owner lock but has written no gateway lock yet',
    ownerLockHeldWithNoGatewayLock,
    'owner lock held, no gateway lock',
    'atProbe',
  ],
];

function quietReadback(rig) {
  const logged = [];
  vi.spyOn(console, 'log').mockImplementation((...args) => logged.push(format(...args)));
  vi.spyOn(console, 'info').mockImplementation(() => undefined);
  return { logged, result: registrationReadback(rig.paths, rig.home) };
}

test.skipIf(windowsCannotRunTheMacOnlyReleaseCheckProcessScan).each(STARTING_HOSTS)(
  "the call-start step waits for %s until it holds the gateway lock, stops it as the owner, and then its own start reports the call's trigger",
  async (_starting, atQuit, started, look) => {
    const rig = await callStartRig({ atQuit, [look]: onSecondLook(startingHostTakesGatewayLock) });
    const { logged, result } = quietReadback(rig);
    await result;
    expect(rig.events).toEqual([
      started,
      'starting host holds the gateway lock',
      `stop ${rig.starting.process.pid}`,
      'own start serves trigger pipe',
    ]);
    expect(logged).toContain(
      `call start: the server program started for a call (pid ${process.pid}) is held responsible itself and registered nothing`,
    );
  },
);

test.skipIf(windowsCannotRunTheMacOnlyReleaseCheckProcessScan).each(STARTING_HOSTS)(
  "the call-start step waits for %s until it exits, signals nothing, and then its own start reports the call's trigger",
  async (_starting, atQuit, started, look) => {
    const rig = await callStartRig({ atQuit, [look]: onSecondLook(startingHostExits) });
    const { logged, result } = quietReadback(rig);
    await result;
    expect(rig.events).toEqual([started, 'starting host exited', 'own start serves trigger pipe']);
    expect(logged).toContain(
      `call start: the server program started for a call (pid ${process.pid}) is held responsible itself and registered nothing`,
    );
  },
);

test.skipIf(windowsCannotRunTheMacOnlyReleaseCheckProcessScan).each([
  [
    ...STARTING_HOSTS[0],
    (rig) =>
      `background process ${rig.starting.process.pid} (start ${JSON.stringify(processStartToken(readSystemProcessStart(rig.starting.process.pid)))}) is still starting and wrote no gateway lock`,
  ],
  [
    ...STARTING_HOSTS[1],
    (rig) => `a process holds ${rig.hostPaths.ownerLockPath} but wrote no gateway lock`,
  ],
])(
  'the call-start step ends with a precondition failure, not a verdict, when %s neither holds the gateway lock nor exits by the deadline',
  async (_starting, atQuit, started, _look, waitedOn) => {
    const rig = await callStartRig({ atQuit });
    vi.spyOn(console, 'log').mockImplementation(() => undefined);
    vi.spyOn(console, 'info').mockImplementation(() => undefined);
    vi.useFakeTimers({ toFake: ['Date', 'setTimeout'] });
    const result = registrationReadback(rig.paths, rig.home).then(
      () => null,
      (error) => error,
    );
    await vi.runAllTimersAsync();
    const error = await result;
    expect(rig.events).toEqual([started]);
    expect(error?.message).toBe(
      `call-start precondition: ${waitedOn(rig)} within 30000 ms of the step's start`,
    );
    expect(error.message).not.toMatch(/^call start: |not a flake|readback verdict/);
    expect(rig.starting.wins()).toBe(true);
    expect(rig.starting.process.exitCode).toBeNull();
    expect(rig.starting.process.signalCode).toBeNull();
  },
);

test('the app-links check reads the hosts inside the associated-domains array only', () => {
  const signed = `<?xml version="1.0" encoding="UTF-8"?>
<plist version="1.0"><dict>
<key>com.apple.developer.team-identifier</key><string>applinks:app.openknowledge.com</string>
<key>com.apple.developer.associated-domains</key>
<array><string>applinks:openknowledge.ai</string></array>
</dict></plist>`;
  expect(associatedDomains(signed)).toEqual(['applinks:openknowledge.ai']);
  expect(associatedDomains('<plist><dict></dict></plist>')).toEqual([]);
});

test('the app-links check reads the application identifier the app is signed with', () => {
  const signed = `<plist version="1.0"><dict>
<key>com.apple.application-identifier</key><string>TEAM123456.com.inkeep.open-knowledge.cloud</string>
</dict></plist>`;
  expect(applicationIdentifier(signed)).toBe('TEAM123456.com.inkeep.open-knowledge.cloud');
  expect(applicationIdentifier('<plist><dict></dict></plist>')).toBeUndefined();
});

test('the app-links check accepts only the application identifier the Cloud advertises for the product it checks', () => {
  const cloud = 'com.inkeep.open-knowledge.cloud';
  const product = 'OpenKnowledge Cloud';
  expect(signedAppIdProblem(`6NZGSG335T.${cloud}`, cloud, product)).toBeNull();
  expect(signedAppIdProblem(`TEAM123456.${cloud}`, cloud, product)).toBe(
    `the app is signed with application identifier TEAM123456.${cloud}, not 6NZGSG335T.${cloud}`,
  );
  expect(signedAppIdProblem(undefined, cloud, product)).toContain(
    'signed with application identifier undefined',
  );
  expect(
    signedAppIdProblem(
      '6NZGSG335T.com.inkeep.open-knowledge',
      'com.inkeep.open-knowledge',
      product,
    ),
  ).toBe(
    `the app has bundle identifier com.inkeep.open-knowledge, not ${cloud} of OpenKnowledge Cloud`,
  );
});
