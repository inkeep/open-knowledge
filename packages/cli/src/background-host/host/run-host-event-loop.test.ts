import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  importProgressPath,
  localBrainDirectory,
} from '@inkeep/openknowledge-core/brain-discovery';
import {
  connectControlSocket,
  ensurePrivateRunDir,
  HOST_STOP_WAIT_MS,
  readGatewayDiscovery,
  readStartBrainServerReply,
  START_BRAIN_SERVER_REQUEST,
} from '@inkeep/openknowledge-core/server';
import { FileLock } from '@inkeep/openknowledge-native-config';
import { initContent, readProcessLockDetailed } from '@inkeep/openknowledge-server';
import { afterEach, beforeEach, expect, onTestFinished, test, vi } from 'vitest';
import { inProcessHost } from '../../brain-checks/brain-checks.test-helper.ts';
import { createHostHome, freePort, type HostHome } from '../testing/host-process.test-helper.ts';
import { EVENT_LOOP_GAPS_MESSAGE, EVENT_LOOP_SAMPLE_EVERY_MS } from './event-loop-record.ts';
import { runBackgroundHost } from './run-host.ts';

type Host = Exclude<Awaited<ReturnType<typeof runBackgroundHost>>, string>;

const RECORD_EVERY_MS = 1;

let hostHome: HostHome;
let host: Host | undefined;
const stopContenders: Array<() => Promise<void>> = [];

beforeEach(() => {
  hostHome = createHostHome();
});

afterEach(async () => {
  await Promise.all(stopContenders.splice(0).map((stop) => stop()));
  await host?.stop('stop');
  host = undefined;
  hostHome.remove();
});

function logLines(started: Host): Record<string, unknown>[] {
  return readFileSync(started.paths.logPath, 'utf8')
    .split('\n')
    .filter((line) => line.length > 0)
    .map((line) => JSON.parse(line) as Record<string, unknown>);
}

const isGapsRecord = (line: Record<string, unknown>) =>
  line.event === 'background-host.event-loop-gaps';

test('a running background process writes its event-loop gaps to its log at an interval, and writes none once its stop is accepted', async () => {
  const started = await runBackgroundHost({
    kind: 'cli',
    trigger: 'cli',
    home: hostHome.home,
    ...inProcessHost(hostHome.home),
    channel: 'cloud',
    port: await freePort(),
    bundlePath: null,
    eventLoopRecordMs: RECORD_EVERY_MS,
  });
  if (typeof started === 'string') throw new Error(`the host did not start (${started})`);
  host = started;

  await vi.waitFor(() => expect(logLines(started).filter(isGapsRecord).length).toBeGreaterThan(1), {
    timeout: 20_000,
    interval: EVENT_LOOP_SAMPLE_EVERY_MS,
  });
  const [record] = logLines(started).filter(isGapsRecord);
  expect(record).toEqual({
    level: 30,
    time: expect.any(String),
    pid: process.pid,
    name: 'background-host',
    event: 'background-host.event-loop-gaps',
    windowMs: expect.any(Number),
    sampleEveryMs: EVENT_LOOP_SAMPLE_EVERY_MS,
    maxGapMs: expect.any(Number),
    p50GapMs: expect.any(Number),
    p99GapMs: expect.any(Number),
    msg: EVENT_LOOP_GAPS_MESSAGE,
  });

  await started.stop('stop');
  host = undefined;

  const lines = logLines(started);
  const stopping = lines.findIndex((line) => line.msg === 'host stopping reason=stop');
  expect(stopping).toBeGreaterThan(lines.findIndex(isGapsRecord));
  expect(lines.at(-1)?.msg).toBe('host stopped');
  expect(lines.slice(stopping).filter(isGapsRecord)).toEqual([]);
}, 40_000);

const CONTENTION_TEST_MS = 60_000;

type Hold = 'before-replacing' | 'at-exit';

function startContender(signal: AbortSignal, hold?: { at: Hold; releasePath: string }) {
  const child = spawn(
    process.execPath,
    [
      fileURLToPath(new URL('../testing/contending-host.test-helper.mjs', import.meta.url)),
      hostHome.home,
      ...(hold ? [hold.at, hold.releasePath, String(Date.now() + CONTENTION_TEST_MS)] : []),
    ],
    {
      stdio: ['ignore', 'ignore', 'pipe', 'ipc'],
      env: {
        PATH: process.env.PATH,
        SystemRoot: process.env.SystemRoot,
        HOME: hostHome.home,
        USERPROFILE: hostHome.home,
        OPENKNOWLEDGE_CHANNEL: 'cloud',
        OK_LOCAL_DEV_PROFILE: hostHome.home,
        OK_CLOUD_ORIGIN: 'http://127.0.0.1:0',
        OK_CLOUD_ISSUER: 'http://127.0.0.1:0/auth',
        OK_DESKTOP_E2E_SMOKE: '1',
        OK_CLOUD_TEST_CREDENTIAL_SEED: '[]',
      },
      windowsHide: true,
    },
  );
  let stderr = '';
  child.stderr.on('data', (chunk) => {
    stderr += chunk;
  });
  const closed = once(child, 'close');
  const kill = async () => {
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
    await closed;
  };
  stopContenders.push(kill);
  const next = () =>
    Promise.race([
      once(child, 'message', { signal }).then(([message]) => message),
      closed.then(([code, cause]) => {
        throw new Error(`host closed (${code}, ${cause}): ${stderr}`);
      }),
    ]);
  return { child, closed, kill, next };
}

test(
  'concurrent starts replace an exited host with one discoverable holder',
  async ({ signal }) => {
    const releasePath = join(hostHome.home, 'continue-start');

    const previous = startContender(signal);
    expect(await previous.next()).toBe('running');
    expect(readGatewayDiscovery(hostHome.paths)?.pid).toBe(previous.child.pid);
    await previous.kill();
    const left = readFileSync(hostHome.paths.discoveryPath, 'utf8');
    expect(JSON.parse(left).pid).toBe(previous.child.pid);

    const first = startContender(signal, { at: 'before-replacing', releasePath });
    expect(await first.next()).toBe('replacing');
    expect(readFileSync(hostHome.paths.discoveryPath, 'utf8')).toBe(left);
    const second = startContender(signal);
    expect(await second.next()).toBe('already-running');
    expect(await second.closed).toEqual([0, null]);
    expect(readFileSync(hostHome.paths.discoveryPath, 'utf8')).toBe(left);
    const resumed = first.next();
    writeFileSync(releasePath, '');
    expect(await resumed).toBe('running');
    expect(readGatewayDiscovery(hostHome.paths)?.pid).toBe(first.child.pid);
    expect(() => new FileLock(hostHome.paths.ownerLockPath)).toThrow('FILE_LOCKED');

    await first.kill();
    new FileLock(hostHome.paths.ownerLockPath).release();
  },
  CONTENTION_TEST_MS,
);

test(
  'a host that has removed its record admits the next start while its process is still exiting',
  async ({ signal }) => {
    const releasePath = join(hostHome.home, 'finish-exit');

    const stopping = startContender(signal, { at: 'at-exit', releasePath });
    expect(await stopping.next()).toBe('running');
    expect(readGatewayDiscovery(hostHome.paths)?.pid).toBe(stopping.child.pid);
    stopping.child.send('stop');
    await vi.waitFor(() => expect(existsSync(`${releasePath}.exiting`)).toBe(true), {
      timeout: HOST_STOP_WAIT_MS,
    });
    expect(stopping.child.exitCode).toBeNull();
    expect(existsSync(hostHome.paths.discoveryPath)).toBe(false);

    const next = startContender(signal);
    expect(await next.next()).toBe('running');
    expect(readGatewayDiscovery(hostHome.paths)?.pid).toBe(next.child.pid);

    writeFileSync(releasePath, '');
    expect(await stopping.closed).toEqual([0, null]);
  },
  HOST_STOP_WAIT_MS + CONTENTION_TEST_MS,
);

test(
  'a host starts over a record whose writer is alive but does not hold the host lock',
  async ({ signal }) => {
    ensurePrivateRunDir(hostHome.paths);
    const writer = spawn(
      process.execPath,
      [
        '--conditions=development',
        '--input-type=module',
        '--eval',
        `
          const { acquireProcessLock } = await import(${JSON.stringify(new URL('../../../../server/src/process-lock.ts', import.meta.url).href)});
          const [lockDir, stateRoot] = process.argv.slice(1);
          acquireProcessLock({ lockName: 'gateway', lockDir, metadata: { port: 0, worktreeRoot: stateRoot } });
          process.stdout.write('written');
          process.stdin.resume();
        `,
        hostHome.paths.runDir,
        hostHome.paths.stateRoot,
      ],
      {
        cwd: hostHome.home,
        env: {
          HOME: hostHome.home,
          USERPROFILE: hostHome.home,
          OPENKNOWLEDGE_CHANNEL: 'cloud',
          NODE_ENV: 'test',
          LOG_LEVEL: 'silent',
          PATH: process.env.PATH,
          SystemRoot: process.env.SystemRoot,
        },
        stdio: ['pipe', 'pipe', 'inherit'],
        signal,
        killSignal: 'SIGKILL',
        windowsHide: true,
      },
    );
    const writerClosed = once(writer, 'close');
    stopContenders.push(async () => {
      writer.stdin.destroy();
      if (writer.exitCode === null && writer.signalCode === null) writer.kill('SIGKILL');
      await writerClosed;
    });
    expect(String((await once(writer.stdout, 'data'))[0])).toBe('written');
    expect(
      readProcessLockDetailed({ lockName: 'gateway', lockDir: hostHome.paths.runDir }),
    ).toMatchObject({ status: 'live', lock: { pid: writer.pid } });

    const started = startContender(signal);
    expect(await started.next()).toBe('running');
    expect(readGatewayDiscovery(hostHome.paths)?.pid).toBe(started.child.pid);
  },
  CONTENTION_TEST_MS,
);

const HOST_WITH_PAUSED_BRAIN = String.raw`
import assert from 'node:assert/strict';
import { ChildProcess } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { HOST_STOP_WAIT_MS } from '@inkeep/openknowledge-core/server';
import { deriveServerProcessTitle } from './src/commands/start.ts';
import { runBackgroundHost } from './src/background-host/host/run-host.ts';

const [home, cliEntry] = process.argv.slice(1);
const folder = join(home, 'notes');
let project;
let projectSignal;
let explicitExit = false;
const spawn = ChildProcess.prototype.spawn;
ChildProcess.prototype.spawn = function (options) {
  const result = spawn.call(this, options);
  if (this.pid !== undefined && options.args.includes(cliEntry) && options.args.includes('start')) {
    project = this;
    this.once('exit', (_code, signal) => { projectSignal = signal; });
  }
  return result;
};
const exit = process.exit;
process.exit = (code) => {
  explicitExit = true;
  return exit(code);
};
process.once('exit', () => {
  const projectRunningAtExit = Boolean(project && project.exitCode === null && project.signalCode === null);
  if (projectRunningAtExit) project.kill('SIGKILL');
  writeFileSync(
    join(home, 'host-exit.json'),
    JSON.stringify({ explicitExit, projectSignal, projectRunningAtExit }),
  );
});
setTimeout(() => process.exit(1), HOST_STOP_WAIT_MS * 2).unref();

const host = await runBackgroundHost({
  kind: 'app', trigger: 'user', channel: 'cloud', home, port: 0,
  exitProcess: true, bundlePath: null, cliEntry,
});
assert.notEqual(typeof host, 'string', String(host));
process.once('message', async (pid) => {
  assert.equal(project.pid, pid);
  assert.equal(project.exitCode, null);
  assert.equal(project.signalCode, null);
  const cmdline = readFileSync('/proc/' + project.pid + '/cmdline', 'utf8').split('\0')[0];
  assert.equal(cmdline, deriveServerProcessTitle(folder));
  assert.ok(project.kill('SIGSTOP'));
  const statPath = '/proc/' + project.pid + '/stat';
  const projectPaused = () => readFileSync(statPath, 'utf8').split(') ').at(-1).startsWith('T ');
  while (!projectPaused()) await new Promise((resolve) => setImmediate(resolve));
  process.disconnect();
});
process.send('ready');
`;

test.skipIf(process.platform !== 'linux')(
  'a stop finishes and leaves a paused brain server running',
  async () => {
    const fixture = createHostHome();
    const shell = join(fixture.home, 'shell');
    const folder = join(fixture.home, 'notes');
    mkdirSync(shell);
    mkdirSync(folder);
    writeFileSync(join(shell, 'index.html'), '<!doctype html><title>Host stop test</title>');
    writeFileSync(join(folder, 'notes.md'), '# Notes\n');
    initContent(folder);
    const cliEntry = fileURLToPath(new URL('../../bin.ts', import.meta.url));
    const child = spawn(
      process.execPath,
      ['--input-type=module', '--eval', HOST_WITH_PAUSED_BRAIN, fixture.home, cliEntry],
      {
        cwd: fileURLToPath(new URL('../../../', import.meta.url)),
        env: {
          PATH: process.env.PATH,
          HOME: fixture.home,
          USERPROFILE: fixture.home,
          OK_LOCAL_DEV_PROFILE: fixture.home,
          OPENKNOWLEDGE_CHANNEL: 'cloud',
          OK_CLOUD_ORIGIN: 'http://127.0.0.1:0',
          OK_CLOUD_ISSUER: 'http://127.0.0.1:0/auth',
          OK_DESKTOP_E2E_SMOKE: '1',
          OK_CLOUD_TEST_CREDENTIAL_SEED: '[]',
          INKEEP_SKIP_SHARED_ENV: '1',
          GIT_CONFIG_GLOBAL: '/dev/null',
          GIT_CONFIG_NOSYSTEM: '1',
          NODE_OPTIONS: `--conditions=@inkeep/source --import ${import.meta.resolve('tsx')}`,
        },
        stdio: ['ignore', 'ignore', 'pipe', 'ipc'],
      },
    );
    let stderr = '';
    child.stderr.on('data', (chunk) => {
      stderr += String(chunk);
    });
    child.on('error', (error) => {
      stderr += error.message;
    });
    const closed = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve) =>
      child.once('close', (code, signal) => resolve({ code, signal })),
    );
    onTestFinished(async () => {
      if (child.pid !== undefined && child.exitCode === null && child.signalCode === null)
        child.kill('SIGTERM');
      await closed;
      fixture.remove();
    });

    await Promise.race([
      once(child, 'message'),
      closed.then(() => {
        throw new Error(`Host exited before it accepted a test connection: ${stderr}`);
      }),
    ]);
    const control = await connectControlSocket(fixture.paths.controlSocketPath, {
      client: 'app',
      version: 'test',
    });
    let serverPid: number | null = null;
    try {
      const started = readStartBrainServerReply(
        await control.request(START_BRAIN_SERVER_REQUEST, {
          mode: 'start-or-reuse',
          waiterId: randomUUID(),
          target: { kind: 'folder', folder },
          serverOptions: { reactShellDistDir: shell, terminalAuthAvailable: false },
        }),
      );
      expect(started.kind).toBe('ready');
      if (started.kind !== 'ready') throw new Error(JSON.stringify(started));
      expect(started.outcome).toBe('started');
      if (started.projectId === null) throw new Error('ready did not name its brain');
      const importProgress = importProgressPath(
        localBrainDirectory(fixture.paths.stateRoot, started.projectId),
      );
      await vi.waitFor(() => expect(existsSync(importProgress)).toBe(false), {
        timeout: HOST_STOP_WAIT_MS,
      });
      serverPid = started.server.pid;
      const released = once(child, 'disconnect');
      child.send(started.server.pid);
      await released;
      expect(readdirSync(fixture.paths.runDir)).toEqual(
        expect.arrayContaining([`process-${child.pid}.json`, `process-${started.server.pid}.json`]),
      );
      await control.request('stop');
    } finally {
      control.close();
    }
    expect(await closed, stderr).toEqual({ code: 0, signal: null });
    const witness = JSON.parse(readFileSync(join(fixture.home, 'host-exit.json'), 'utf8'));
    const log = JSON.parse(
      readFileSync(fixture.paths.logPath, 'utf8').trimEnd().split('\n').at(-1) ?? '{}',
    );
    expect({
      witness,
      completion: log.msg,
      records: readdirSync(fixture.paths.runDir).filter((name) => /^process-\d+\.json$/.test(name)),
    }).toEqual({
      witness: { explicitExit: true, projectRunningAtExit: true },
      completion: 'host stopped',
      records: [`process-${serverPid}.json`],
    });
  },
  HOST_STOP_WAIT_MS * 3,
);
