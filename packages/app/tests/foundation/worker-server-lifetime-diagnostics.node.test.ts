import { type ChildProcess, spawn } from 'node:child_process';
import {
  closeSync,
  existsSync,
  mkdirSync,
  openSync,
  readFileSync,
  rmSync,
  writeSync,
} from 'node:fs';
import { join } from 'node:path';
import { setTimeout as wait } from 'node:timers/promises';
import { beforeEach, describe, expect, onTestFinished, test } from 'vitest';
import { testHomeEnvironment } from '../../../../test-support/test-home-environment.test-helper.ts';
import { initFolderInChild } from '../../../cli/src/commands/init-folder.test-helper.ts';
import { holdServerLogTail, SERVER_LOG_TAIL_LINES } from '../stress/_helpers/fixtures.ts';
import { waitForProductionShellEndpoint } from '../stress/_helpers/production-shell-readiness.ts';
import {
  PRODUCTION_SHELL_ENV,
  productionShellLaunch,
} from '../stress/_helpers/production-shell-server.ts';
import { APP_PACKAGE_ROOT } from '../stress/_helpers/seed-key.ts';
import {
  closeServerLog,
  createViteStartupRequest,
  openServerLog,
} from '../stress/_helpers/server-process.ts';
import { runTeardownPhases } from '../stress/_helpers/teardown-fs.ts';
import { createWorkerSandbox } from '../stress/_helpers/worker-sandbox.ts';
import {
  type WorkerServerLaunch,
  workerServerHome,
} from '../stress/_helpers/worker-server-command.ts';
import { workerServerStopAllowance } from '../stress/_helpers/worker-server-lifetime.ts';

const TEST_TIMEOUT_MS = 30_000;
const STOP_ALLOWANCE = workerServerStopAllowance(10_000);
const POLL_MS = 25;
const CLI_SOURCE_ENTRY = join(APP_PACKAGE_ROOT, '..', 'cli', 'src', 'cli.ts');
const LIFETIME = join(
  APP_PACKAGE_ROOT,
  'tests',
  'stress',
  '_helpers',
  'worker-server-lifetime.cjs',
);
const OWNER_LOSS_RECORD =
  /\[worker-server-lifetime\] owner-loss trigger=(\S+) ownerPid=(\d+) ownerAlive=(true|false|null) serverPid=(\d+|null) elapsedMs=(\d+) readiness=(\S+)\n/;

type Exit = { code: number | null; signal: NodeJS.Signals | null };

interface ProductionShellLifetime {
  readonly child: ChildProcess;
  readonly serverPid: number | undefined;
  readonly baseURL: string;
  readonly messages: readonly unknown[];
  readonly serverLog: () => string;
  readonly serverLogPath: string;
  readonly setupFailureReport: () => string;
  readonly exit: () => Exit | undefined;
  readonly until: <T>(what: string, attempt: () => T | undefined) => Promise<T>;
}

function openLogReader(path: string): { read: () => string; close: () => void } {
  const fd = openSync(path, 'r');
  const chunks: Buffer[] = [];
  return {
    read: () => {
      chunks.push(readFileSync(fd));
      return Buffer.concat(chunks).toString('utf8');
    },
    close: () => closeSync(fd),
  };
}

function initializeProductionShellBrain() {
  const startedAt = Date.now();
  const deadlineAt = startedAt + TEST_TIMEOUT_MS - STOP_ALLOWANCE.stopMs;
  const sandbox = createWorkerSandbox('ok-lifetime-diagnostics-');
  onTestFinished(() => rmSync(sandbox.root, { recursive: true, force: true }));
  const remainingMs = deadlineAt - Date.now();
  if (remainingMs <= 0) {
    throw new Error('phase=ok-init: initialization did not start before its setup deadline');
  }
  const initialized = initFolderInChild(sandbox.contentDir, {
    timeout: remainingMs,
    env: testHomeEnvironment({
      home: workerServerHome(sandbox.contentDir),
      environment: process.env,
    }),
  });
  const initElapsedMs = Date.now() - startedAt;
  if (initialized.error !== undefined || initialized.signal !== null || initialized.status !== 0) {
    throw new Error(
      `phase=ok-init: brain setup from source failed after ${initElapsedMs}ms (allowance=${remainingMs}ms, status=${initialized.status}, signal=${initialized.signal}, error=${initialized.error?.message ?? 'none'})\n${initialized.stderr}`,
    );
  }
  return { sandbox, initElapsedMs };
}

async function acquireProductionShellLifetime({
  sandbox,
  initElapsedMs,
}: ReturnType<typeof initializeProductionShellBrain>): Promise<ProductionShellLifetime> {
  const startedAt = Date.now();
  const deadlineAt = startedAt + TEST_TIMEOUT_MS - STOP_ALLOWANCE.stopMs;
  const teardown: Array<() => void | Promise<void>> = [];
  onTestFinished(() => runTeardownPhases(...teardown.reverse()));
  const request = createViteStartupRequest('127.0.0.1');
  teardown.push(() => request.dispose());
  const serverLog = openServerLog('lifetime-diagnostics');
  teardown.push(() => closeServerLog(serverLog));
  const log = openLogReader(serverLog.path);
  teardown.push(log.close);
  const reportTail = holdServerLogTail(serverLog);
  teardown.push(reportTail.close);
  const { contentDir } = sandbox;
  const viteCacheDir = join(sandbox.root, 'vite-cache');
  mkdirSync(viteCacheDir);
  const messages: unknown[] = [];
  let commandPid: number | undefined;
  let stderr = '';
  let exit: Exit | undefined;
  const context = () =>
    `okInitElapsedMs=${initElapsedMs}, diagnosticElapsedMs=${Date.now() - startedAt}\n--- worker server lifetime stderr ---\n${stderr}\n--- server log ---\n${log.read()}`;
  const until = async <T>(what: string, attempt: () => T | undefined): Promise<T> => {
    const waitStartedAt = Date.now();
    const allowanceMs = Math.max(0, deadlineAt - waitStartedAt);
    while (true) {
      const value = attempt();
      if (value !== undefined) return value;
      const remainingMs = deadlineAt - Date.now();
      if (remainingMs <= 0) {
        throw new Error(
          `${what} after ${Date.now() - waitStartedAt}ms (allowance=${allowanceMs}ms, stopReserve=${STOP_ALLOWANCE.stopMs}ms)\n${context()}`,
        );
      }
      await wait(Math.min(POLL_MS, remainingMs));
    }
  };

  const requestedPort = 0;
  const shell = productionShellLaunch(requestedPort);
  const launch: WorkerServerLaunch = {
    request: { ...request, candidatePort: requestedPort },
    workerServerEnv: { [PRODUCTION_SHELL_ENV]: '1' },
    sandbox,
    viteCacheDir,
    serverLog: { path: serverLog.path, fd: 1 },
    serving: {
      kind: 'production-shell',
      launch: { ...shell, args: [CLI_SOURCE_ENTRY, ...shell.args.slice(1)] },
    },
    command: null,
    reapMs: STOP_ALLOWANCE.reapMs,
    stopMs: STOP_ALLOWANCE.stopMs,
  };
  const child = spawn(process.execPath, [LIFETIME, JSON.stringify(launch)], {
    cwd: APP_PACKAGE_ROOT,
    stdio: ['ignore', serverLog.fd, 'pipe', 'ipc'],
  });
  const exited = new Promise<Exit>((resolve) =>
    child.once('exit', (code, signal) => resolve({ code, signal })),
  );
  const stderrStream = child.stderr;
  if (stderrStream === null) throw new Error('the worker server lifetime has no stderr pipe');
  const stderrClosed = new Promise<void>((resolve) => stderrStream.once('close', resolve));
  const closed = Promise.all([exited, stderrClosed]).then(([status]) => {
    exit = status;
  });
  teardown.push(async () => {
    if (child.connected) child.disconnect();
    await closed;
    if (stderr.length > 0) process.stderr.write(stderr);
  });
  stderrStream.on('data', (chunk: Buffer) => {
    stderr += chunk.toString('utf8');
  });
  child.on('message', (message: unknown) => {
    messages.push(message);
    if (
      typeof message === 'object' &&
      message !== null &&
      'type' in message &&
      message.type === 'started' &&
      'pid' in message &&
      typeof message.pid === 'number'
    ) {
      commandPid = message.pid;
    }
  });

  const endpoint = await waitForProductionShellEndpoint(
    {
      host: request.host,
      port: requestedPort,
      contentDir,
      proc: child,
      commandPid: () => commandPid,
      lifetimeHistory: () => [],
      startedAt,
    },
    deadlineAt - startedAt,
  ).catch((cause: unknown) => {
    throw new Error(`phase=server-lock-bind: ${String(cause)}\n${context()}`, { cause });
  });
  return {
    child,
    serverPid: commandPid,
    baseURL: endpoint.baseURL,
    messages,
    serverLog: log.read,
    serverLogPath: serverLog.path,
    setupFailureReport: reportTail.report,
    exit: () => exit,
    until,
  };
}

describe('production-shell lifetime', () => {
  let brain: ReturnType<typeof initializeProductionShellBrain>;

  beforeEach(() => {
    brain = initializeProductionShellBrain();
  }, TEST_TIMEOUT_MS);

  test(
    'records the owner-loss trigger before stopping a production-shell server',
    async () => {
      const lifetime = await acquireProductionShellLifetime(brain);
      expect(lifetime.serverPid).toEqual(expect.any(Number));
      lifetime.child.disconnect();
      const record = await lifetime.until(
        'the lifetime did not record the loss of its owner',
        () => OWNER_LOSS_RECORD.exec(lifetime.serverLog()) ?? undefined,
      );
      expect(record.slice(1)).toEqual([
        'ipc-disconnect',
        String(process.pid),
        'true',
        String(lifetime.serverPid),
        expect.any(String),
        'lock-bound',
      ]);
    },
    TEST_TIMEOUT_MS,
  );

  test(
    'leaves no owner-loss record when its owner requests the release of a production-shell server',
    async () => {
      const lifetime = await acquireProductionShellLifetime(brain);
      const url = lifetime.baseURL;
      await lifetime.until('the production-shell server did not print its URL', () =>
        lifetime.serverLog().includes(url) ? true : undefined,
      );
      await new Promise<void>((resolve, reject) =>
        lifetime.child.send({ type: 'release' }, (error) =>
          error === null ? resolve() : reject(error),
        ),
      );
      const exit = await lifetime.until(
        'the lifetime did not close after its release',
        lifetime.exit,
      );
      expect(lifetime.messages).toContainEqual({ type: 'released', error: null });
      expect(exit).toEqual({ code: 0, signal: null });
      const log = lifetime.serverLog();
      expect(log).toContain(url);
      expect(log).not.toContain('[worker-server-lifetime] owner-loss ');
    },
    TEST_TIMEOUT_MS,
  );

  test(
    'keeps the owner-loss record in the setup failure report after the lifetime removes the server log',
    async () => {
      const lifetime = await acquireProductionShellLifetime(brain);
      lifetime.child.disconnect();
      await lifetime.until('the lifetime did not close after losing its owner', lifetime.exit);
      expect(existsSync(lifetime.serverLogPath)).toBe(false);
      expect(OWNER_LOSS_RECORD.exec(lifetime.setupFailureReport())?.[1]).toBe('ipc-disconnect');
    },
    TEST_TIMEOUT_MS,
  );
});

test('keeps the owner-loss record in the setup failure report when later server output fills the tail', () => {
  const serverLog = openServerLog('lifetime-diagnostics-tail');
  const reportTail = holdServerLogTail(serverLog);
  onTestFinished(() =>
    runTeardownPhases(
      reportTail.close,
      () => closeServerLog(serverLog),
      () => rmSync(serverLog.path, { force: true }),
    ),
  );
  const record =
    '[worker-server-lifetime] owner-loss trigger=signal-SIGTERM ownerPid=2 ownerAlive=true serverPid=3 elapsedMs=4 readiness=lock-draining\n';
  writeSync(serverLog.fd, `${record}${'server shutdown output\n'.repeat(SERVER_LOG_TAIL_LINES)}`);
  const report = reportTail.report();
  expect(report).toContain('server shutdown output');
  expect(report).toContain(record);
});
