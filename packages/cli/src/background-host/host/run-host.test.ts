import { spawn } from 'node:child_process';
import { once } from 'node:events';
import {
  appendFileSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, dirname, join } from 'node:path';
import { createInterface } from 'node:readline';
import { CloudAuthError } from '@inkeep/openknowledge-core/cloud-auth';
import { DESKTOP_PRODUCTS } from '@inkeep/openknowledge-core/constants/product';
import { compile } from '@inkeep/openknowledge-core/desktop-build';
import {
  backgroundHostPaths,
  connectControlSocket,
  ensurePrivateRunDir,
  HOLD_REQUEST,
  takeStartFailure,
} from '@inkeep/openknowledge-core/server';
import { readProcessLockDetailed } from '@inkeep/openknowledge-server';
import { expect, onTestFinished, test, vi } from 'vitest';
import { admitOssCli, ossHostOrigin } from '../../brain/cli-install-kind.ts';
import { inProcessHost } from '../../brain-checks/brain-checks.test-helper.ts';
import { createHostHome } from '../testing/host-process.test-helper.ts';
import { startedForCall } from './holds.ts';
import { openHostLog } from './host-log.ts';
import {
  bootFailureRecord,
  createHostSignIn,
  hostFatalHandler,
  launchedBy,
  runBackgroundHost,
} from './run-host.ts';

function pendingEnsure() {
  let settle: { resolve(value: boolean): void; reject(error: unknown): void } | undefined;
  let calls = 0;
  return {
    ensure: () => {
      calls += 1;
      return new Promise<boolean>((resolve, reject) => {
        settle = { resolve, reject };
      });
    },
    settle: () => settle,
    calls: () => calls,
  };
}

test('sign-in reports true once the browser opens, without waiting for the user to finish', async () => {
  const ensure = pendingEnsure();
  const logged: string[] = [];
  const signIn = createHostSignIn({ ensure: ensure.ensure, log: (line) => logged.push(line) });
  const opened = signIn.open();
  signIn.launching()(null);
  expect(await opened).toBe(true);
  expect(await signIn.open()).toBe(true);
  expect(ensure.calls()).toBe(1);
  expect(logged).toEqual([]);
  ensure.settle()?.resolve(true);
});

test('a browser that cannot open reports false and is logged', async () => {
  const ensure = pendingEnsure();
  const logged: string[] = [];
  const signIn = createHostSignIn({ ensure: ensure.ensure, log: (line) => logged.push(line) });
  const opened = signIn.open();
  signIn.launching()(new Error('no browser'));
  expect(await opened).toBe(false);
  expect(logged).toEqual(['cloud sign-in browser did not open (no browser)']);
  ensure.settle()?.resolve(false);
});

test('a browser opener that outlives its sign-in does not answer the next one', async () => {
  const ensure = pendingEnsure();
  const logged: string[] = [];
  const signIn = createHostSignIn({ ensure: ensure.ensure, log: (line) => logged.push(line) });
  const first = signIn.open();
  const firstOpened = signIn.launching();
  ensure.settle()?.resolve(true);
  expect(await first).toBe(true);
  await new Promise((resolve) => setImmediate(resolve));
  const second = signIn.open();
  const secondOpened = signIn.launching();
  firstOpened(new Error('xdg-open exited with code 4'));
  secondOpened(null);
  expect(await second).toBe(true);
  expect(logged).toEqual([]);
  ensure.settle()?.resolve(true);
});

test('a sign-in that fails before any browser opens reports false, logs its code, and can be retried', async () => {
  const ensure = pendingEnsure();
  const logged: string[] = [];
  const signIn = createHostSignIn({ ensure: ensure.ensure, log: (line) => logged.push(line) });
  const opened = signIn.open();
  ensure.settle()?.reject(new CloudAuthError('cloud-unreachable', 'offline'));
  expect(await opened).toBe(false);
  expect(logged).toEqual(['cloud sign-in failed (cloud-unreachable)']);
  await new Promise((resolve) => setImmediate(resolve));
  void signIn.open();
  expect(ensure.calls()).toBe(2);
});

function hostLogDir() {
  const dir = mkdtempSync(join(tmpdir(), 'ok-host-log-'));
  return {
    path: join(dir, 'background-host.log'),
    remove: () => rmSync(dir, { recursive: true, force: true }),
  };
}

test('the host log writes one JSON line per message through pino', () => {
  const log = hostLogDir();
  try {
    const { close, logger } = openHostLog(log.path);
    logger.info('host starting kind=app');
    close();
    const line = JSON.parse(readFileSync(log.path, 'utf8').trim());
    expect(line).toMatchObject({
      level: 30,
      name: 'background-host',
      msg: 'host starting kind=app',
    });
    expect(new Date(line.time).toISOString()).toBe(line.time);
  } finally {
    log.remove();
  }
});

test('a host log over its cap moves to one backup on start and the new log starts empty', () => {
  const log = hostLogDir();
  try {
    writeFileSync(log.path, 'x'.repeat(101));
    writeFileSync(`${log.path}.1`, 'older backup');
    const { close, logger } = openHostLog(log.path, 100);
    logger.info('after rotation');
    close();
    expect(readFileSync(`${log.path}.1`, 'utf8')).toBe('x'.repeat(101));
    expect(readFileSync(log.path, 'utf8')).not.toContain('x');
    expect(readFileSync(log.path, 'utf8')).toContain('after rotation');
  } finally {
    log.remove();
  }
});

test('a host log under its cap keeps appending', () => {
  const log = hostLogDir();
  try {
    writeFileSync(log.path, 'earlier\n');
    const { close, logger } = openHostLog(log.path, 100);
    logger.info('later');
    close();
    expect(readFileSync(log.path, 'utf8')).toMatch(/^earlier\n.*later/s);
  } finally {
    log.remove();
  }
});

test('a running host log over its cap is copied to one backup and emptied in place, so shared writers keep appending', async () => {
  const log = hostLogDir();
  try {
    const { fd, close, logger } = openHostLog(log.path, 100, 20);
    try {
      appendFileSync(log.path, 'x'.repeat(101));
      await vi.waitFor(
        () => {
          expect(readFileSync(`${log.path}.1`, 'utf8')).toContain('x'.repeat(101));
          expect(readFileSync(log.path, 'utf8')).toBe('');
        },
        { timeout: 5_000, interval: 5 },
      );
      logger.info('after rotation');
      writeFileSync(fd, 'child stderr\n');
      const after = readFileSync(log.path, 'utf8');
      expect(after.startsWith('{')).toBe(true);
      expect(after).toContain('after rotation');
      expect(after).toMatch(/child stderr\n$/);
    } finally {
      close();
    }
  } finally {
    log.remove();
  }
});

test('a host that cannot acquire the process lock preserves the current log and archive', async ({
  signal,
}) => {
  const home = createHostHome();
  const cleanup: (() => Promise<void>)[] = [];
  onTestFinished(async () => {
    await Promise.all(cleanup.map((close) => close()));
    home.remove();
  });
  ensurePrivateRunDir(home.paths);
  const owner = spawn(
    process.execPath,
    [
      '--conditions=development',
      '--input-type=module',
      '--eval',
      `
        import { writeFileSync } from 'node:fs';
        import { createRequire } from 'node:module';
        const { FileLock } = createRequire(${JSON.stringify(import.meta.url)})('@inkeep/openknowledge-native-config');
        const [ownerLockPath] = process.argv.slice(1);
        writeFileSync(ownerLockPath, '', { flag: 'a' });
        const lock = new FileLock(ownerLockPath);
        process.stdout.write('locked\\n');
        process.stdin.on('end', () => lock.release());
        process.stdin.resume();
      `,
      home.paths.ownerLockPath,
    ],
    {
      cwd: home.home,
      env: {
        HOME: home.home,
        USERPROFILE: home.home,
        OPENKNOWLEDGE_CHANNEL: 'cloud',
        NODE_ENV: 'test',
        LOG_LEVEL: 'silent',
        PATH: [dirname(process.execPath), '/usr/bin', '/bin'].join(delimiter),
      },
      stdio: ['pipe', 'pipe', 'pipe'],
      signal,
      killSignal: 'SIGKILL',
    },
  );
  let stderr = '';
  let error: Error | undefined;
  owner.stderr.setEncoding('utf8').on('data', (chunk: string) => {
    stderr += chunk;
  });
  owner.on('error', (cause) => {
    error = cause;
  });
  const closed = new Promise<{
    code: number | null;
    signal: NodeJS.Signals | null;
    error: Error | undefined;
    stderr: string;
  }>((resolve) => {
    owner.once('close', (code, signal) => resolve({ code, signal, error, stderr }));
  });
  cleanup.push(async () => {
    owner.stdin.destroy();
    await closed;
  });
  const lines = createInterface({ input: owner.stdout });
  const ready = await Promise.race([
    once(lines, 'line').then(([line]) => line),
    closed.then((result) => {
      throw new Error(`Lock owner closed before readiness: ${JSON.stringify(result)}`);
    }),
  ]);
  expect(ready).toBe('locked');
  mkdirSync(dirname(home.paths.logPath), { recursive: true });
  const previous = Buffer.alloc(10 * 1024 * 1024 + 1, 'x');
  const archive = 'retained earlier host log\n';
  writeFileSync(home.paths.logPath, previous);
  writeFileSync(`${home.paths.logPath}.1`, archive);

  await expect(
    runBackgroundHost({ kind: 'cli', trigger: 'pipe', home: home.home, channel: 'cloud', env: {} }),
  ).resolves.toBe('already-running');

  const retainedArchive = readFileSync(`${home.paths.logPath}.1`);
  expect(
    retainedArchive.equals(Buffer.from(archive)),
    `archive bytes=${retainedArchive.length}`,
  ).toBe(true);
  expect(readFileSync(home.paths.logPath).subarray(0, previous.length).equals(previous)).toBe(true);
  expect(readProcessLockDetailed({ lockName: 'gateway', lockDir: home.paths.runDir })).toEqual({
    status: 'absent',
  });
  const phases = readFileSync(home.paths.logPath)
    .subarray(previous.length)
    .toString()
    .trim()
    .split('\n')
    .map((line) => JSON.parse(line));
  expect(phases).toContainEqual(
    expect.objectContaining({
      source: 'host',
      phase: 'host-process-lock-already-running',
    }),
  );
  owner.stdin.end();
  expect(await closed).toMatchObject({ code: 0, signal: null, error: undefined });
});

test('the host that acquires the process lock retains the bounded log before it starts', async () => {
  const home = createHostHome();
  onTestFinished(home.remove);
  mkdirSync(dirname(home.paths.logPath), { recursive: true });
  const previous = Buffer.alloc(10 * 1024 * 1024 + 1, 'x');
  writeFileSync(home.paths.logPath, previous);
  writeFileSync(`${home.paths.logPath}.1`, 'older host log\n');

  const host = await runBackgroundHost({
    kind: 'cli',
    trigger: 'pipe',
    home: home.home,
    channel: 'cloud',
    ...inProcessHost(home.home),
    port: 0,
  });
  if (typeof host === 'string') throw new Error(`The host did not start: ${host}`);
  await host.stop('stop');

  expect(
    readFileSync(`${home.paths.logPath}.1`).subarray(0, previous.length).equals(previous),
  ).toBe(true);
  expect(readFileSync(home.paths.logPath, 'utf8')).toContain('host starting kind=cli trigger=pipe');
  expect(readProcessLockDetailed({ lockName: 'gateway', lockDir: home.paths.runDir })).toEqual({
    status: 'absent',
  });
});

test('an unavailable host log releases the acquired process lock', async () => {
  const home = createHostHome();
  onTestFinished(home.remove);
  ensurePrivateRunDir(home.paths);
  mkdirSync(home.paths.logPath, { recursive: true });

  await expect(
    runBackgroundHost({ kind: 'cli', trigger: 'pipe', home: home.home, channel: 'cloud', env: {} }),
  ).rejects.toBeInstanceOf(Error);

  expect(readProcessLockDetailed({ lockName: 'gateway', lockDir: home.paths.runDir })).toEqual({
    status: 'absent',
  });
});

test('a fatal host error is written to the host log with its stack and code before the host exits non-zero', () => {
  const log = hostLogDir();
  try {
    const { close, logger } = openHostLog(log.path);
    const exits: number[] = [];
    const error = Object.assign(new Error('socket exploded'), { code: 'EPIPE' });
    hostFatalHandler(logger, 'uncaught exception', (code) => exits.push(code))(error);
    close();
    expect(exits).toEqual([1]);
    const line = JSON.parse(readFileSync(log.path, 'utf8').trim());
    expect(line).toMatchObject({
      level: 60,
      msg: 'host uncaught exception',
      err: { message: 'socket exploded', code: 'EPIPE' },
    });
    expect(line.err.stack).toContain('socket exploded');
  } finally {
    log.remove();
  }
});

test('a fatal error while the host boots records why for the start that launched it, and one after it serves records nothing', () => {
  const home = createHostHome();
  onTestFinished(home.remove);
  const log = hostLogDir();
  onTestFinished(log.remove);
  const { close, logger } = openHostLog(log.path);
  onTestFinished(close);
  const exits: number[] = [];
  const startId = 'start-under-test';
  const boot = bootFailureRecord(home.paths, startId, () => undefined);
  hostFatalHandler(
    logger,
    'unhandled rejection',
    (code) => exits.push(code),
    boot.record,
  )(new Error('the brain list could not be read'));
  expect(takeStartFailure(home.paths, startId)).toBe('the brain list could not be read');
  boot.serving();
  hostFatalHandler(
    logger,
    'uncaught exception',
    (code) => exits.push(code),
    boot.record,
  )(new Error('socket exploded'));
  expect(takeStartFailure(home.paths, startId)).toBeNull();
  expect(exits).toEqual([1, 1]);
});

const NOW = Date.parse('2026-10-13T12:00:00.000Z');
const request = (trigger: 'user' | 'pipe' | 'app' | 'cli', by?: 'app' | 'menu' | 'tray') => ({
  trigger,
  requestedAt: new Date(NOW).toISOString(),
  ...(by ? { by } : {}),
});

test('a start keeps the trigger its starter passed, and a call start is answered on the wait for a call', () => {
  expect(launchedBy('cli', request('app'))).toBeUndefined();
  expect(launchedBy('cli', request('user', 'app'))).toBeUndefined();
  expect(startedForCall('cli')).toBe(true);
  expect(startedForCall('pipe')).toBe(true);
});

test('a launch request names who made a user start only for the start whose trigger it carries, and a user start waits to be attached', () => {
  expect(launchedBy('user', request('user', 'app'))).toBe('app');
  expect(launchedBy('user', request('user', 'menu'))).toBe('menu');
  expect(launchedBy('user', null)).toBeUndefined();
  for (const trigger of ['user', 'app', 'menu', 'login', 'update'] as const)
    expect(startedForCall(trigger), trigger).toBe(false);
});

test.each(['beta', 'legacy-beta'])(
  'the bundled %s CLI host reports the unstamped app version in hello, status and gateway.lock',
  async (rawVariant) => {
    const home = createHostHome();
    onTestFinished(home.remove);
    const resources = join(home.home, 'app', 'resources');
    const cliEntry = join(resources, 'cli', 'dist', 'cli.mjs');
    mkdirSync(dirname(cliEntry), { recursive: true });
    writeFileSync(join(resources, 'app.asar'), 'app');
    const build = compile('official', {
      command: 'build',
      purpose: 'distribution',
      sourceVersion: '0.0.0-unknown',
      rawVariant,
      embeddedOrigin: 'https://test.example',
      buildId: 'a'.repeat(64),
    });
    if (build.kind !== 'checked') throw new Error(build.message);
    writeFileSync(join(resources, 'desktop-build.json'), build.bytes);
    const channel = rawVariant === 'beta' ? 'beta' : 'stable';
    const host = await runBackgroundHost({
      ...inProcessHost(home.home),
      home: home.home,
      kind: 'cli',
      channel,
      cliEntry,
      trigger: 'cli',
      port: 0,
    });
    if (typeof host === 'string') throw new Error(host);
    onTestFinished(() => host.stop('stop'));
    const client = await connectControlSocket(host.paths.controlSocketPath, {
      client: 'app',
      version: '0.0.0-beta.0',
    });
    onTestFinished(() => client.close());
    expect(client.hello).toMatchObject({
      slot: channel,
      version: '0.0.0-beta.0',
      buildId: 'a'.repeat(64),
    });
    expect(await client.request('status')).toMatchObject({ version: '0.0.0-beta.0' });
    expect(JSON.parse(readFileSync(host.paths.discoveryPath, 'utf8')).runtimeVersion).toBe(
      '0.0.0-beta.0',
    );
  },
);

test.each(['serve', 'build'] as const)(
  'OSS %s serves the device endpoint without Cloud handlers',
  async (command) => {
    const home = createHostHome();
    onTestFinished(home.remove);
    const resources = join(home.home, 'packages');
    const main = command === 'serve' ? join(resources, 'desktop/out/main') : resources;
    const cliEntry = join(resources, 'cli/dist/cli.mjs');
    mkdirSync(dirname(cliEntry), { recursive: true });
    mkdirSync(main, { recursive: true });
    if (command === 'build') writeFileSync(join(resources, 'app.asar'), 'app');
    const build = compile('self', {
      command,
      purpose: 'local',
      sourceVersion: '0.0.0-unknown',
      buildId: 'a'.repeat(64),
    });
    if (build.kind !== 'checked') throw new Error(build.message);
    writeFileSync(join(main, 'desktop-build.json'), build.bytes);
    const options = inProcessHost(home.home);
    const host = await runBackgroundHost({
      ...options,
      home: home.home,
      kind: 'app',
      channel: 'oss',
      cliEntry,
      trigger: 'app',
      port: 0,
      env: { ...options.env, OPENKNOWLEDGE_CHANNEL: 'oss', OK_CLOUD_ORIGIN: '' },
    });
    if (typeof host === 'string') throw new Error(host);
    onTestFinished(() => host.stop('stop'));
    const client = await connectControlSocket(host.paths.controlSocketPath, {
      client: 'app',
      version: build.manifest.version,
    });
    onTestFinished(() => client.close());
    expect(client.hello).toMatchObject({
      host: 'app',
      slot: 'oss',
      service: { kind: 'device' },
      buildId: build.manifest.buildId,
    });
    const implicit: NodeJS.ProcessEnv = { OPENKNOWLEDGE_CHANNEL: 'oss' };
    await admitOssCli(cliEntry, home.home, implicit);
    expect(ossHostOrigin(implicit)).toBeNull();
    const explicit: NodeJS.ProcessEnv = {
      OPENKNOWLEDGE_CHANNEL: 'oss',
      OK_CLOUD_ORIGIN: 'https://s.test',
    };
    await admitOssCli(cliEntry, home.home, explicit);
    expect(explicit.OK_CLOUD_ORIGIN).toBe('https://s.test');
    expect(explicit.OK_DESKTOP_HOST_DEVICE).toBeUndefined();
    expect(await client.request('local-endpoint', {})).toHaveProperty('origin');
    expect(await client.request('status')).toMatchObject({ cloudOnly: [], host: 'app' });
    await expect(client.request('folder-states', {})).rejects.toMatchObject({
      code: 'unsupported',
    });
    await expect(client.request('simulated-offline', {})).rejects.toMatchObject({
      code: 'unsupported',
    });
    expect(JSON.stringify(await client.request('menu-view', { menuOpen: true }))).not.toContain(
      'https://',
    );
  },
);

test('a device restart stays local even with an embedded server while a cold launch uses it', async () => {
  const home = createHostHome();
  onTestFinished(home.remove);
  const main = join(home.home, 'packages/desktop/out/main');
  const cliEntry = join(home.home, 'packages/cli/dist/cli.mjs');
  mkdirSync(main, { recursive: true });
  const build = compile('self', {
    command: 'serve',
    purpose: 'local',
    sourceVersion: '0.0.0-unknown',
    buildId: 'a'.repeat(64),
    embeddedOrigin: 'https://embedded.test',
  });
  if (build.kind !== 'checked') throw new Error(build.message);
  writeFileSync(join(main, 'desktop-build.json'), build.bytes);
  const options = inProcessHost(home.home);
  const cold = { ...options.env, OPENKNOWLEDGE_CHANNEL: 'oss', OK_CLOUD_ORIGIN: '' };
  const retry = { ...cold, OK_DESKTOP_HOST_DEVICE: '1' };
  await admitOssCli(cliEntry, home.home, cold);
  expect(cold.OK_CLOUD_ORIGIN).toBe('https://embedded.test');
  await admitOssCli(cliEntry, home.home, retry);
  expect(retry.OK_CLOUD_ORIGIN).toBe('');
  const host = await runBackgroundHost({
    ...options,
    home: home.home,
    kind: 'app',
    channel: 'oss',
    cliEntry,
    trigger: 'app',
    port: 0,
    env: retry,
  });
  if (typeof host === 'string') throw new Error(host);
  onTestFinished(() => host.stop('stop'));
  const client = await connectControlSocket(host.paths.controlSocketPath, {
    client: 'app',
    version: build.manifest.version,
  });
  onTestFinished(() => client.close());
  expect(client.hello.service).toEqual({ kind: 'device' });
});

test('OSS admission leaves an unverifiable host to the commands that reach it', async () => {
  const home = createHostHome();
  onTestFinished(home.remove);
  const main = join(home.home, 'packages/desktop/out/main');
  const cliEntry = join(home.home, 'packages/cli/dist/cli.mjs');
  mkdirSync(main, { recursive: true });
  const build = compile('self', {
    command: 'serve',
    purpose: 'local',
    sourceVersion: '0.0.0-unknown',
    buildId: 'a'.repeat(64),
    embeddedOrigin: 'https://embedded.test',
  });
  if (build.kind !== 'checked') throw new Error(build.message);
  writeFileSync(join(main, 'desktop-build.json'), build.bytes);
  const { discoveryPath } = backgroundHostPaths(DESKTOP_PRODUCTS.oss, home.home);
  mkdirSync(dirname(discoveryPath), { recursive: true });
  writeFileSync(discoveryPath, '{', { mode: 0o600 });
  const env: NodeJS.ProcessEnv = { OPENKNOWLEDGE_CHANNEL: 'oss' };
  const admission = await admitOssCli(cliEntry, home.home, env);
  expect(env).toEqual({ OPENKNOWLEDGE_CHANNEL: 'oss' });
  expect(admission).toBe('unresolved');
});

test('an OpenKnowledge-OSS host held only by its menu bar or tray hands over to a replacing app', async () => {
  const home = createHostHome();
  onTestFinished(home.remove);
  const resources = join(home.home, 'app', 'resources');
  const cliEntry = join(resources, 'cli', 'dist', 'cli.mjs');
  mkdirSync(dirname(cliEntry), { recursive: true });
  writeFileSync(join(resources, 'app.asar'), 'app');
  const build = compile('self', {
    command: 'build',
    purpose: 'local',
    sourceVersion: '0.0.0-unknown',
    buildId: 'b'.repeat(64),
  });
  if (build.kind !== 'checked') throw new Error(build.message);
  writeFileSync(join(resources, 'desktop-build.json'), build.bytes);
  const host = await runBackgroundHost({
    ...inProcessHost(home.home),
    home: home.home,
    kind: 'cli',
    channel: 'oss',
    cliEntry,
    trigger: 'cli',
    port: 0,
  });
  if (typeof host === 'string') throw new Error(host);
  onTestFinished(() => host.stop('stop'));
  const tray = await connectControlSocket(host.paths.controlSocketPath, {
    client: 'tray',
    version: '0.0.0-unknown',
  });
  onTestFinished(() => tray.close());
  expect(tray.hello).toMatchObject({ slot: 'oss' });
  await tray.request(HOLD_REQUEST);
  expect(await tray.request('status')).toMatchObject({ holds: [{ kind: 'icon', count: 1 }] });
  const successor = await connectControlSocket(host.paths.controlSocketPath, {
    client: 'app',
    version: '0.0.0-unknown',
  });
  onTestFinished(() => successor.close());
  await expect(successor.request('drain', { replacing: true })).resolves.toBeNull();
});
