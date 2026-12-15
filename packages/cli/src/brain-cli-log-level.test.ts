// @vitest-environment node

import type { SpawnOptions } from 'node:child_process';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { delimiter, dirname, join } from 'node:path';
import { SKILLS_LOCK_REL } from '@inkeep/openknowledge-core/skills-catalog';
import { loggerFactory, PinoLogger } from '@inkeep/openknowledge-server';
import { afterAll, afterEach, expect, onTestFinished, test, vi } from 'vitest';
import { createTempDirFactory } from '../../../test-support/temp-dir.test-helper.ts';
import { testHomeEnvironment } from '../../../test-support/test-home-environment.test-helper.ts';
import { createDaemonLogger } from '../../daemon/src/logger.ts';
import { createHostHome } from './background-host/testing/host-process.test-helper.ts';
import { createLocalFolderBrain } from './background-host/testing/local-folder-brain.test-helper.ts';
import { runBrainCliProcess } from './brain/subprocess.test-helper.ts';
import { runBrainCli } from './brain-cli.ts';

const launches = vi.hoisted(() => [] as NodeJS.ProcessEnv[]);
vi.mock('./background-host/host/launch.ts', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./background-host/host/launch.ts')>()),
  launchBackgroundHost: (options: { readonly env?: NodeJS.ProcessEnv }) => {
    launches.push({ ...options.env });
    return { refused: 'A test stand-in launched nothing.' };
  },
}));

const folderHostStarts = vi.hoisted(() => [] as NodeJS.ProcessEnv[]);
vi.mock('node:child_process', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:child_process')>();
  const spawn = (command: string, args: readonly string[], options: SpawnOptions) => {
    if (!args.includes('start')) return actual.spawn(command, args, options);
    folderHostStarts.push({ ...options.env });
    throw new Error('A test stand-in started no folder host.');
  };
  return { ...actual, spawn };
});

const makeTempDir = createTempDirFactory(afterAll);
afterEach(() => {
  vi.unstubAllEnvs();
  loggerFactory.reset();
});

async function actionLevels(argv: string[], env?: NodeJS.ProcessEnv) {
  const home = makeTempDir('ok-action-level-');
  const observed: { consoleTrace: boolean; daemonDebug: boolean }[] = [];
  const code = await runBrainCli(argv, {
    cwd: home,
    home,
    env,
    io: {
      out: () => {
        const consoleLog = new PinoLogger('project-action', {
          consoleFormat: 'json',
          consoleDestination: 2,
        }).getPinoInstance();
        const messages: string[] = [];
        const daemon = createDaemonLogger('project-action', {
          destination: { write: (line) => messages.push(JSON.parse(line).msg) },
        });
        daemon.debug({}, 'debug');
        daemon.error({}, 'error');
        expect(messages).toContain('error');
        observed.push({
          consoleTrace: consoleLog.isLevelEnabled('trace'),
          daemonDebug: messages.includes('debug'),
        });
      },
      err: (text) => {
        throw new Error(text);
      },
    },
  });
  expect(code).toBe(0);
  return observed;
}

test('the final explicit root level enables trace and debug in the brain action', async () => {
  vi.stubEnv('LOG_LEVEL', 'error');
  vi.stubEnv('OK_CONSOLE_LEVEL', 'warn');
  expect(
    await actionLevels(['--log-level=error', '--log-level', 'trace', 'exec', '--schema']),
  ).toEqual([{ consoleTrace: true, daemonDebug: true }]);
});

test('an explicit equals level suppresses inherited verbosity in the brain action', async () => {
  vi.stubEnv('LOG_LEVEL', 'debug');
  vi.stubEnv('OK_CONSOLE_LEVEL', 'trace');
  expect(await actionLevels(['--log-level=error', 'brains', '--schema'])).toEqual([
    { consoleTrace: false, daemonDebug: false },
  ]);
});

test('a brain action without a log option keeps distinct inherited levels', async () => {
  vi.stubEnv('LOG_LEVEL', 'debug');
  vi.stubEnv('OK_CONSOLE_LEVEL', 'error');
  expect(await actionLevels(['exec', '--schema'])).toEqual([
    { consoleTrace: false, daemonDebug: true },
  ]);
});

test('a brain invocation with its own environment leaves host logging alone', async () => {
  vi.stubEnv('LOG_LEVEL', 'error');
  vi.stubEnv('OK_CONSOLE_LEVEL', 'error');
  const hostLogger = loggerFactory.getLogger('embedding-host');
  expect(await actionLevels(['--log-level=trace', 'exec', '--schema'], {})).toEqual([
    { consoleTrace: false, daemonDebug: false },
  ]);
  expect(hostLogger.getPinoInstance().isLevelEnabled('trace')).toBe(false);
});

test('an unsupported explicit level is a usage error that leaves logging alone', async () => {
  vi.stubEnv('LOG_LEVEL', 'debug');
  vi.stubEnv('OK_CONSOLE_LEVEL', 'error');
  const home = makeTempDir('ok-bad-level-');
  const errors: string[] = [];
  const code = await runBrainCli(['--log-level=warning', 'exec', '--schema'], {
    cwd: home,
    home,
    io: { out: () => {}, err: (text) => errors.push(text) },
  });
  expect(code).toBe(64);
  expect(errors.join('')).toContain('--log-level');
  expect(errors.join('')).toContain('warning');
  expect(errors.join('')).toContain('silent, error, warn, info, debug, trace');
  expect(errors.join('')).not.toContain('Check the running brain');
  expect(process.env.LOG_LEVEL).toBe('debug');
  expect(process.env.OK_CONSOLE_LEVEL).toBe('error');
});

test('an unsupported explicit level is a usage error for a brain invocation with its own environment', async () => {
  const home = makeTempDir('ok-bad-level-env-');
  const errors: string[] = [];
  const outputs: string[] = [];
  const code = await runBrainCli(['--log-level=warning', 'exec', '--schema'], {
    cwd: home,
    home,
    env: {},
    io: { out: (text) => outputs.push(text), err: (text) => errors.push(text) },
  });
  expect(code).toBe(64);
  expect(outputs).toEqual([]);
  expect(errors.join('')).toContain(
    'Unsupported --log-level value: warning. Use one of: silent, error, warn, info, debug, trace.',
  );
});

async function hostLaunchEnvs(env?: NodeJS.ProcessEnv) {
  launches.length = 0;
  const home = makeTempDir('ok-host-level-');
  const brain = 'https://app.openknowledge.com/brains/55555555-5555-4555-8555-555555555555';
  await runBrainCli(['--log-level=silent', 'folder-sync', 'status', '--brain', brain, '--json'], {
    cwd: home,
    home,
    env,
    gateway: true,
    io: { out: () => {}, err: () => {} },
  });
  expect(launches).not.toHaveLength(0);
  return launches;
}

test.skipIf(process.platform === 'win32').each([
  { name: 'distinct inherited levels', consoleLevel: 'warn' },
  { name: 'an unset console level', consoleLevel: undefined },
])(
  'the Unix sign-in opener keeps $name under a foreground log option',
  async ({ consoleLevel }) => {
    const home = makeTempDir('ok-opener-level-');
    const bin = join(home, 'bin');
    mkdirSync(bin);
    const opener = process.platform === 'darwin' ? 'open' : 'xdg-open';
    writeFileSync(
      join(bin, opener),
      `#!/bin/sh\nprintf "%s\\n%s\\n%s\\n" "\${LOG_LEVEL-unset}" "\${OK_CONSOLE_LEVEL-unset}" "\${OK_RELEASE_VERSION-unset}" > "$HOME/levels"\n`,
      { mode: 0o755 },
    );
    const result = await runBrainCliProcess(
      home,
      ['--log-level=trace', '--brain', 'demo/notes', 'exec', 'ls'],
      testHomeEnvironment({
        home,
        environment: {
          PATH: [bin, dirname(process.execPath)].join(delimiter),
          OPENKNOWLEDGE_CHANNEL: 'stable',
          OK_NO_BACKGROUND_HOST: '0',
          OK_LOCAL_DEV_PROFILE: undefined,
          OPENKNOWLEDGE_RECLAIM_DISABLE: '1',
          LOG_LEVEL: 'debug',
          OK_CONSOLE_LEVEL: consoleLevel,
          OK_RELEASE_VERSION: '1.2.3',
          NODE_OPTIONS: '--conditions=@inkeep/source',
        },
      }),
    );
    expect(result.code).toBe(69);
    expect(result.err + result.out).toContain('cloud-sign-in-required');
    expect(readFileSync(join(home, 'levels'), 'utf8').split('\n')).toEqual([
      'debug',
      consoleLevel ?? 'unset',
      'unset',
      '',
    ]);
  },
);

test('a background host a brain command starts keeps the caller logging environment', async () => {
  vi.stubEnv('LOG_LEVEL', 'debug');
  vi.stubEnv('OK_CONSOLE_LEVEL', undefined);
  for (const env of await hostLaunchEnvs()) {
    expect(env.LOG_LEVEL).toBe('debug');
    expect(env).not.toHaveProperty('OK_CONSOLE_LEVEL');
  }
});

test('a background host started with a caller environment keeps its logging values', async () => {
  const caller: NodeJS.ProcessEnv = { LOG_LEVEL: 'debug' };
  const invocation = hostLaunchEnvs(caller);
  caller.LOG_LEVEL = 'trace';
  caller.OK_CONSOLE_LEVEL = 'warn';
  for (const env of await invocation) {
    expect(env.LOG_LEVEL).toBe('debug');
    expect(env).not.toHaveProperty('OK_CONSOLE_LEVEL');
  }
  expect(caller).toEqual({ LOG_LEVEL: 'trace', OK_CONSOLE_LEVEL: 'warn' });
});

test('a brain command on a local brain starts its background host with the caller logging environment', async () => {
  const hostHome = createHostHome();
  onTestFinished(() => hostHome.remove());
  vi.stubEnv('HOME', hostHome.home);
  vi.stubEnv('OPENKNOWLEDGE_CHANNEL', 'cloud');
  vi.stubEnv('LOG_LEVEL', 'debug');
  vi.stubEnv('OK_CONSOLE_LEVEL', undefined);
  await createLocalFolderBrain('notes', { stateRoot: hostHome.paths.stateRoot });
  launches.length = 0;
  const outputs: string[] = [];
  await runBrainCli(['--log-level=silent', 'exec', '--brain', 'projects/notes', 'ls'], {
    cwd: hostHome.home,
    home: hostHome.home,
    gateway: true,
    io: { out: (text) => outputs.push(text), err: (text) => outputs.push(text) },
  });
  expect(outputs.join('')).toContain('A test stand-in launched nothing.');
  expect(process.env.LOG_LEVEL).toBe('silent');
  expect(launches).not.toHaveLength(0);
  for (const env of launches) {
    expect(env.LOG_LEVEL).toBe('debug');
    expect(env).not.toHaveProperty('OK_CONSOLE_LEVEL');
  }
});

test('a brain command on a local brain starts its folder host with the caller logging environment', async () => {
  const hostHome = createHostHome();
  onTestFinished(() => hostHome.remove());
  vi.stubEnv('HOME', hostHome.home);
  vi.stubEnv('USERPROFILE', hostHome.home);
  vi.stubEnv('OPENKNOWLEDGE_CHANNEL', 'cloud');
  vi.stubEnv('LOG_LEVEL', 'debug');
  vi.stubEnv('OK_CONSOLE_LEVEL', undefined);
  await createLocalFolderBrain('notes', { stateRoot: hostHome.paths.stateRoot });
  folderHostStarts.length = 0;
  const outputs: string[] = [];
  await runBrainCli(['--log-level=silent', 'exec', '--brain', 'projects/notes', 'ls'], {
    cwd: hostHome.home,
    home: hostHome.home,
    gateway: false,
    io: { out: (text) => outputs.push(text), err: (text) => outputs.push(text) },
  });
  expect(outputs.join('')).toContain('A test stand-in started no folder host.');
  expect(process.env.LOG_LEVEL).toBe('silent');
  expect(folderHostStarts).not.toHaveLength(0);
  for (const env of folderHostStarts) {
    expect(env.LOG_LEVEL).toBe('debug');
    expect(env).not.toHaveProperty('OK_CONSOLE_LEVEL');
    expect(env.OK_LOCK_KIND).toBe('mcp-spawned');
    expect(env.ELECTRON_RUN_AS_NODE).toBe('1');
  }
});

test('explicit warnings reach stderr while a brain command returns JSON on stdout', async () => {
  const home = makeTempDir('ok-skill-log-');
  const source = join(home, 'source');
  const existing = join(home, '.agents', 'skills', 'writer');
  const skill = '---\nname: writer\ndescription: Example skill\n---\n# Writer\n';
  mkdirSync(source);
  mkdirSync(existing, { recursive: true });
  writeFileSync(join(source, 'SKILL.md'), skill);
  writeFileSync(join(existing, 'SKILL.md'), skill);
  mkdirSync(join(home, SKILLS_LOCK_REL[0]));
  writeFileSync(join(home, ...SKILLS_LOCK_REL), '{');
  const result = await runBrainCliProcess(
    home,
    ['--log-level=warn', 'skills', 'import', source, '--scope', 'global', '--json'],
    testHomeEnvironment({
      home,
      environment: {
        LOG_LEVEL: 'silent',
        OK_CONSOLE_LEVEL: 'silent',
        OPENKNOWLEDGE_RECLAIM_DISABLE: '1',
        NODE_OPTIONS: '--conditions=@inkeep/source',
      },
    }),
  );
  expect(result.code, result.err).toBe(1);
  expect(JSON.parse(result.out)).toMatchObject({ error: { code: 'import-failed' } });
  expect(result.err).toContain('skills-lock.json is unreadable');
});
