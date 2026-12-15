import type { SpawnOptions } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { backgroundWorkingDirectory } from '../utils/background-working-directory.ts';
import { type CloudAppDeps, cloudOpenCommand, cloudOpenUrl, openCloudApp } from './open-in-app.ts';

beforeEach(() => {
  vi.stubEnv('OPENKNOWLEDGE_CHANNEL', 'cloud');
});

afterEach(() => {
  vi.unstubAllEnvs();
});

const CLOUD = 'https://app.openknowledge.com/projects/1cbe628a-1f8f-40f8-b20b-c8ab656f3066';

async function run(
  argv: string[],
  resolved: Awaited<ReturnType<NonNullable<Parameters<typeof cloudOpenCommand>[0]['resolve']>>>,
  launches = true,
  appOpens = true,
) {
  const out: string[] = [];
  const err: string[] = [];
  const opened: string[] = [];
  const launchEnvs: NodeJS.ProcessEnv[] = [];
  let appOpened = 0;
  const command = cloudOpenCommand({
    cwd: '/work',
    home: '/home',
    env: {},
    launchEnv: { LOG_LEVEL: 'debug' },
    out: (text) => out.push(text),
    err: (text) => err.push(text),
    launch: (url, env) => {
      opened.push(url);
      launchEnvs.push(env);
      return launches;
    },
    openApp: async () => {
      appOpened++;
      return appOpens;
    },
    resolve: async () => resolved,
  }).exitOverride();
  let exitCode = 0;
  try {
    await command.parseAsync(argv, { from: 'user' });
  } catch (error) {
    exitCode = (error as { exitCode: number }).exitCode;
  }
  return {
    out: out.join(''),
    err: err.join(''),
    opened,
    exitCode,
    appOpened,
    launchEnvs,
  };
}

const nothingResolves = {
  ok: false as const,
  error: { code: 'brain-required', message: 'Choose a brain with --brain.' },
};

const cloudBrain = {
  ok: true as const,
  brain: { id: 'cloud:inkeep/mcp-design', scope: 'inkeep', name: 'mcp-design' },
  target: CLOUD,
};

test('the link names the brain and the page under the brain field the Cloud app reads', () => {
  expect(cloudOpenUrl(CLOUD, { kind: 'doc', path: 'reference/intro.md' })).toBe(
    `openknowledge-cloud://open?brain=${encodeURIComponent(CLOUD)}&path=reference%2Fintro.md`,
  );
  expect(cloudOpenUrl('acme/notes')).toBe('openknowledge-cloud://open?brain=acme%2Fnotes');
});

describe('open-knowledge open', () => {
  test('the URL handler starts with the caller launch environment', async () => {
    const result = await run(['reference/intro.md', '--brain', 'inkeep/mcp-design'], cloudBrain);
    expect(result.opened).toHaveLength(1);
    expect(result.launchEnvs).toEqual([{ LOG_LEVEL: 'debug' }]);
  });

  test('a trailing slash or --folder opens a folder; no path opens the brain', async () => {
    const brainLink = `openknowledge-cloud://open?brain=${encodeURIComponent(CLOUD)}`;
    expect((await run(['reference/'], cloudBrain)).opened).toEqual([
      `${brainLink}&folder=reference`,
    ]);
    expect((await run(['reference', '--folder'], cloudBrain)).opened).toEqual([
      `${brainLink}&folder=reference`,
    ]);
    expect((await run([], cloudBrain)).opened).toEqual([brainLink]);
  });

  test('refuses unsafe paths and unresolvable brains without launching anything', async () => {
    for (const path of ['/etc/passwd', '../x.md', 'a\\b.md']) {
      const result = await run([path], cloudBrain);
      expect(result.exitCode).toBe(64);
      expect(result.opened).toEqual([]);
    }
    const missing = await run(['x.md'], {
      ok: false,
      error: { code: 'brain-required', message: 'Choose a brain with --brain.' },
    });
    expect(missing.exitCode).toBe(64);
    expect(missing.err).toContain('Choose a brain');
    expect(missing.opened).toEqual([]);
    const unavailable = await run(['x.md'], {
      ok: false,
      error: { code: 'brains-unavailable', message: 'Brains are unavailable.' },
    });
    expect(unavailable.exitCode).toBe(69);
    expect(unavailable.opened).toEqual([]);
  });

  test.each([
    ['api-overloaded', true, 75],
    ['api-overloaded', false, 69],
    ['rate-limited', true, 75],
    ['internal', false, 69],
  ])(
    'a brain list that failed with %s and retryable %s exits %i',
    async (code, retryable, expected) => {
      const failed = await run(['x.md'], {
        ok: false,
        error: {
          code,
          message: 'The Cloud brain list could not be read.',
          retryable,
        },
      });
      expect(failed.exitCode).toBe(expected);
      expect(failed.opened).toEqual([]);
    },
  );

  test.each([
    [403, 'forbidden', false, 65],
    [400, 'invalid-request', false, 64],
    [500, 'internal', true, 1],
  ])(
    'a brain list the API refused with HTTP %i (%s, retryable %s) exits %i',
    async (status, code, retryable, expected) => {
      const failed = await run(['x.md'], {
        ok: false,
        error: {
          code,
          message: 'The Cloud brain list could not be read. Refused.',
          retryable,
          status,
        },
      });
      expect(failed.exitCode).toBe(expected);
      expect(failed.opened).toEqual([]);
    },
  );

  test('with no brain that resolves and no path, opens the app itself', async () => {
    const text = await run([], nothingResolves);
    expect(text).toMatchObject({ exitCode: 0, appOpened: 1, opened: [], err: '' });
    expect(text.out).toBe('Opened OpenKnowledge Cloud.\n');
    const json = await run(['--json'], nothingResolves);
    expect(json).toMatchObject({ exitCode: 0, appOpened: 1, opened: [] });
    expect(JSON.parse(json.out)).toEqual({ opened: true });
  });

  test('with no brain that resolves, a path is refused and the app stays closed', async () => {
    const result = await run(['x.md'], nothingResolves);
    expect(result).toMatchObject({ exitCode: 64, appOpened: 0, opened: [] });
    expect(result.err).toContain('Choose a brain');
  });

  test('reports when the app has nothing to open and cannot be opened itself', async () => {
    const result = await run([], nothingResolves, true, false);
    expect(result).toMatchObject({ exitCode: 69, appOpened: 1, opened: [] });
    expect(result.err).toContain('could not be opened');
  });

  test('reports when the app cannot be launched', async () => {
    const result = await run(['x.md'], cloudBrain, false);
    expect(result.exitCode).toBe(69);
    expect(result.err).toContain('could not be opened');
  });
});

const CLOUD_APP_ID = 'com.inkeep.open-knowledge.cloud';
const MAC_CLOUD_HELPER =
  '/Applications/OpenKnowledge Cloud.app/Contents/Frameworks/OpenKnowledge Cloud Server.app/Contents/MacOS/OpenKnowledge Cloud Helper';
const LINUX_CLOUD_EXE = '/opt/OpenKnowledge Cloud/openknowledge-cloud';
const WINDOWS_LOCAL_APP_DATA = 'C:\\Users\\u\\AppData\\Local';
const WINDOWS_CLOUD_EXE = `${WINDOWS_LOCAL_APP_DATA}\\Programs\\openknowledge-cloud-desktop\\OpenKnowledge Cloud.exe`;

type Launch = (child: EventEmitter) => void;
const starts: Launch = (child) => child.emit('spawn');
const startsAndExits =
  (code: number): Launch =>
  (child) => {
    child.emit('spawn');
    child.emit('exit', code, null);
  };
const missingLauncher: Launch = (child) =>
  child.emit('error', Object.assign(new Error('spawn ENOENT'), { code: 'ENOENT' }));

async function openBare(
  app: Omit<CloudAppDeps, 'spawn' | 'statSync'> & { installed: readonly string[] },
  launch: Launch,
) {
  const spawned: { command: string; args: readonly string[] }[] = [];
  let workingDirectory: SpawnOptions['cwd'];
  const spawnStub = (command: string, args: readonly string[], options: SpawnOptions) => {
    workingDirectory = options.cwd;
    spawned.push({ command, args });
    const child = Object.assign(new EventEmitter(), { unref: () => undefined });
    process.nextTick(() => launch(child));
    return child;
  };
  const installed = new Set(app.installed);
  const deps: CloudAppDeps = {
    platform: app.platform,
    env: app.env,
    execPath: app.execPath,
    statSync: (path) => (installed.has(path) ? { isFile: () => true } : null),
    spawn: spawnStub as unknown as CloudAppDeps['spawn'],
  };
  const out: string[] = [];
  const command = cloudOpenCommand({
    cwd: '/work',
    home: '/home',
    env: app.env,
    out: (text) => out.push(text),
    err: () => undefined,
    openApp: () => openCloudApp(deps),
    resolve: async () => nothingResolves,
  }).exitOverride();
  let exitCode = 0;
  try {
    await command.parseAsync(['--json'], { from: 'user' });
  } catch (error) {
    exitCode = (error as { exitCode: number }).exitCode;
  }
  return { exitCode, result: JSON.parse(out.join('')) as unknown, spawned, workingDirectory };
}

const openFailed = {
  error: {
    code: 'open-failed',
    message: 'OpenKnowledge Cloud could not be opened. Check that the app is installed.',
  },
};

describe('open-knowledge-cloud open with no brain finds the Cloud app', () => {
  test.each([
    {
      name: 'macOS, a node CLI with no channel',
      app: {
        platform: 'darwin' as const,
        env: {},
        execPath: '/usr/local/bin/node',
        installed: ['/Applications/OpenKnowledge Cloud.app/Contents/MacOS/OpenKnowledge Cloud'],
      },
      launch: startsAndExits(0),
      expected: { command: '/usr/bin/open', args: ['-b', CLOUD_APP_ID] },
    },
    {
      name: 'macOS, the CLI bundled in the Cloud app running as its server helper',
      app: {
        platform: 'darwin' as const,
        env: { ELECTRON_RUN_AS_NODE: '1' },
        execPath: MAC_CLOUD_HELPER,
        installed: [],
      },
      launch: startsAndExits(0),
      expected: { command: '/usr/bin/open', args: ['-b', CLOUD_APP_ID] },
    },
    {
      name: 'Linux, a node CLI with no channel',
      app: {
        platform: 'linux' as const,
        env: {},
        execPath: '/usr/bin/node',
        installed: [LINUX_CLOUD_EXE],
      },
      launch: starts,
      expected: { command: LINUX_CLOUD_EXE, args: [] },
    },
    {
      name: 'Linux, a node CLI that inherited the Stable channel',
      app: {
        platform: 'linux' as const,
        env: { OPENKNOWLEDGE_CHANNEL: 'stable' },
        execPath: '/usr/bin/node',
        installed: [LINUX_CLOUD_EXE],
      },
      launch: starts,
      expected: { command: LINUX_CLOUD_EXE, args: [] },
    },
    {
      name: 'Windows, a node CLI with no channel',
      app: {
        platform: 'win32' as const,
        env: { LOCALAPPDATA: WINDOWS_LOCAL_APP_DATA },
        execPath: 'C:\\Program Files\\nodejs\\node.exe',
        installed: [WINDOWS_CLOUD_EXE],
      },
      launch: starts,
      expected: { command: WINDOWS_CLOUD_EXE, args: [] },
    },
  ])('$name', async ({ app, launch, expected }) => {
    const opened = await openBare(app, launch);
    expect(opened.spawned).toEqual([expected]);
    expect(opened.workingDirectory).toBe(backgroundWorkingDirectory());
    expect(opened).toMatchObject({ exitCode: 0, result: { opened: true } });
  });

  test('with only the Stable app installed, nothing is launched and the open fails', async () => {
    const opened = await openBare(
      {
        platform: 'linux',
        env: {},
        execPath: '/usr/bin/node',
        installed: ['/opt/OpenKnowledge/openknowledge'],
      },
      starts,
    );
    expect(opened).toEqual({ exitCode: 69, result: openFailed, spawned: [] });
  });
});

describe('open-knowledge-cloud open with no brain reports a launch that did not happen', () => {
  test.each([
    {
      name: 'Linux, the app executable cannot be started',
      app: {
        platform: 'linux' as const,
        env: { ELECTRON_RUN_AS_NODE: '1' },
        execPath: LINUX_CLOUD_EXE,
        installed: [],
      },
      launch: missingLauncher,
    },
    {
      name: 'Windows, the app executable cannot be started',
      app: {
        platform: 'win32' as const,
        env: { ELECTRON_RUN_AS_NODE: '1' },
        execPath: WINDOWS_CLOUD_EXE,
        installed: [],
      },
      launch: missingLauncher,
    },
    {
      name: 'macOS, the launcher exits with a failure',
      app: {
        platform: 'darwin' as const,
        env: { ELECTRON_RUN_AS_NODE: '1' },
        execPath: MAC_CLOUD_HELPER,
        installed: [],
      },
      launch: startsAndExits(1),
    },
  ])('$name', async ({ app, launch }) => {
    const opened = await openBare(app, launch);
    expect(opened.spawned).toHaveLength(1);
    expect(opened).toMatchObject({ exitCode: 69, result: openFailed });
  });
});

describe('open-knowledge-cloud open with no brain on macOS counts only a launcher that exited 0', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  const macApp = {
    platform: 'darwin' as const,
    env: {},
    execPath: '/usr/local/bin/node',
    installed: [],
  };

  test('a launcher still running at its deadline is reported unopened, whatever it exits with later', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    let launcher: EventEmitter | undefined;
    const pending = openBare(macApp, (child) => {
      launcher = child;
      child.emit('spawn');
    });
    await vi.advanceTimersByTimeAsync(2_000);
    launcher?.emit('exit', 1, null);
    const opened = await pending;
    expect(opened.spawned).toEqual([{ command: '/usr/bin/open', args: ['-b', CLOUD_APP_ID] }]);
    expect(opened).toMatchObject({ exitCode: 69, result: openFailed });
  });

  test('a launcher that exits 0 before its deadline is reported opened', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    let launcher: EventEmitter | undefined;
    const pending = openBare(macApp, (child) => {
      launcher = child;
      child.emit('spawn');
    });
    await vi.advanceTimersByTimeAsync(1_000);
    launcher?.emit('exit', 0, null);
    expect(await pending).toMatchObject({ exitCode: 0, result: { opened: true } });
  });
});

describe('open-knowledge-cloud open with no brain under OK_FORCE_BROWSER=1', () => {
  test.each([
    {
      platform: 'darwin' as const,
      execPath: '/usr/local/bin/node',
      installed: ['/Applications/OpenKnowledge Cloud.app/Contents/MacOS/OpenKnowledge Cloud'],
      env: {},
    },
    {
      platform: 'linux' as const,
      execPath: '/usr/bin/node',
      installed: [LINUX_CLOUD_EXE],
      env: {},
    },
    {
      platform: 'win32' as const,
      execPath: 'C:\\Program Files\\nodejs\\node.exe',
      installed: [WINDOWS_CLOUD_EXE],
      env: { LOCALAPPDATA: WINDOWS_LOCAL_APP_DATA },
    },
  ])('on $platform launches nothing and names the variable', async (app) => {
    const opened = await openBare(
      { ...app, env: { ...app.env, OK_FORCE_BROWSER: '1' } },
      startsAndExits(0),
    );
    expect(opened).toEqual({
      exitCode: 69,
      spawned: [],
      result: {
        error: {
          code: 'open-failed',
          message:
            'OK_FORCE_BROWSER=1 is set, so OpenKnowledge Cloud was not opened. Unset it to open the app.',
        },
      },
    });
  });
});
