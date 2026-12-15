import { spawn } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { createServer, type Socket } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { format } from 'node:util';
import { afterEach, describe, expect, type TestContext, test, vi } from 'vitest';
import {
  type ChildSilenceBoundOptions,
  runChildWithSilenceBound,
  watchForSilence,
} from './child-silence-bound.test-helper';

const BOUND_MS = 1_000;
const NO_LIMIT_REACHED = 64 * 1024 * 1024;
const NEVER_REACHED_MS = 600_000;
const GONE_WITHIN_MS = 10_000;
const HELPER = new URL('./child-silence-bound.test-helper.ts', import.meta.url).href;

describe('watchForSilence', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  test('output on either stream re-arms the bound, so a child that keeps printing is never stopped however long it runs', () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const stdout = new EventEmitter();
    const stderr = new EventEmitter();
    let silences = 0;
    const release = watchForSilence([stdout, stderr], BOUND_MS, () => {
      silences += 1;
    });
    for (const stream of [stdout, stderr, stdout, stderr, stderr, stdout, stderr, stdout]) {
      stream.emit('data', 'progress\n');
      vi.advanceTimersByTime(BOUND_MS - 1);
    }
    expect(silences).toBe(0);
    vi.advanceTimersByTime(1);
    expect(silences).toBe(1);
    release();
  });

  test('a stream that stays silent for the bound is reported once, and only once', () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const stdout = new EventEmitter();
    let silences = 0;
    const release = watchForSilence([stdout], BOUND_MS, () => {
      silences += 1;
    });
    vi.advanceTimersByTime(BOUND_MS - 1);
    expect(silences).toBe(0);
    vi.advanceTimersByTime(1);
    expect(silences).toBe(1);
    vi.advanceTimersByTime(BOUND_MS * 10);
    expect(silences).toBe(1);
    release();
  });

  test('a released watch neither fires nor re-arms', () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const stdout = new EventEmitter();
    let silences = 0;
    const release = watchForSilence([stdout], BOUND_MS, () => {
      silences += 1;
    });
    release();
    stdout.emit('data', 'late output\n');
    vi.advanceTimersByTime(BOUND_MS * 10);
    expect(silences).toBe(0);
    expect(stdout.listenerCount('data')).toBe(0);
  });
});

function runNode(
  signal: AbortSignal,
  script: string,
  options: Partial<Omit<ChildSilenceBoundOptions, 'cwd' | 'env' | 'signal'>> = {},
) {
  return runChildWithSilenceBound(process.execPath, ['-e', script], {
    cwd: process.cwd(),
    env: process.env,
    signal,
    silenceBoundMs: NEVER_REACHED_MS,
    outputLimitBytes: NO_LIMIT_REACHED,
    ...options,
  });
}

const CONSOLE_METHODS = ['log', 'info', 'warn', 'error', 'debug'] as const;

function captureTestLog(): () => string {
  const written: string[] = [];
  for (const method of CONSOLE_METHODS) {
    vi.spyOn(console, method).mockImplementation((...data: unknown[]) => {
      written.push(`${format(...data)}\n`);
    });
  }
  for (const stream of [process.stdout, process.stderr]) {
    vi.spyOn(stream, 'write').mockImplementation((chunk: string | Uint8Array) => {
      written.push(typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString('utf8'));
      return true;
    });
  }
  return () => written.join('');
}

describe('runChildWithSilenceBound', () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  test('a child that ends on its own resolves with its exit status, its signal and both streams', async ({
    signal,
  }) => {
    const run = await runNode(
      signal,
      "process.stdout.write('to stdout\\n'); process.stderr.write('to stderr\\n'); process.exitCode = 3;",
    );
    expect(run.status).toBe(3);
    expect(run.signal).toBeNull();
    expect(run.stdout).toBe('to stdout\n');
    expect(run.stderr).toBe('to stderr\n');
    expect(run.output).toBe('to stdout\n\nto stderr\n');
  });

  test('a child that prints nothing for the bound is stopped, and the run rejects with that reason instead of an exit status', async ({
    signal,
  }) => {
    captureTestLog();
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const run = runNode(signal, 'setInterval(() => {}, 1 << 30);', { silenceBoundMs: BOUND_MS });
    vi.advanceTimersByTime(BOUND_MS);
    await expect(run).rejects.toThrow(`because it printed nothing for ${BOUND_MS} ms`);
  });

  test('a stop kills the child with SIGKILL, the one signal a child can neither handle nor ignore', async ({
    signal,
  }) => {
    captureTestLog();
    let ended: { status: number | null; signal: NodeJS.Signals | null } | undefined;
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const run = runNode(signal, 'setInterval(() => {}, 1 << 30);', {
      silenceBoundMs: BOUND_MS,
      onClose: (status, exitSignal) => {
        ended = { status, signal: exitSignal };
      },
    });
    vi.advanceTimersByTime(BOUND_MS);
    await expect(run).rejects.toThrow(`because it printed nothing for ${BOUND_MS} ms`);
    expect(ended).toEqual({ status: null, signal: 'SIGKILL' });
  });

  test('a child that prints past the output limit is stopped, and the run rejects with the output it printed', async ({
    signal,
  }) => {
    captureTestLog();
    const limit = 1024;
    const error = await runNode(
      signal,
      "process.stdout.write('x'.repeat(4096)); setInterval(() => {}, 1 << 30);",
      { outputLimitBytes: limit },
    ).then(
      () => undefined,
      (reason: unknown) => reason,
    );
    expect(error).toBeInstanceOf(Error);
    const message = (error as Error).message;
    expect(message).toContain(`because it printed more than ${limit} bytes`);
    expect(message).toMatch(/x{1025,}/);
  });

  test('a silence stop reaches the test log when it happens, naming the command and the reason, before the run settles or anything awaits it', async ({
    signal,
  }) => {
    const script = 'setInterval(() => {}, 1 << 30);';
    const testLog = captureTestLog();
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const run = runNode(signal, script, { silenceBoundMs: BOUND_MS });
    vi.advanceTimersByTime(BOUND_MS);
    const loggedAtTheStop = testLog();
    await expect(run).rejects.toThrow(`because it printed nothing for ${BOUND_MS} ms`);
    expect(loggedAtTheStop).toContain(`printed nothing for ${BOUND_MS} ms`);
    expect(loggedAtTheStop).toContain(script);
  });

  test('an output-limit stop reaches the test log by the time the run settles, with the command, the reason and the output the child printed so far', async ({
    signal,
  }) => {
    const script =
      "process.stdout.write('printed before the stop'.toUpperCase()); setInterval(() => {}, 1 << 30);";
    const limit = 16;
    const testLog = captureTestLog();
    let loggedBySettling = '';
    const run = runNode(signal, script, { outputLimitBytes: limit }).finally(() => {
      loggedBySettling = testLog();
    });
    await expect(run).rejects.toThrow(`because it printed more than ${limit} bytes`);
    expect(loggedBySettling).toContain(`printed more than ${limit} bytes`);
    expect(loggedBySettling).toContain(script);
    expect(loggedBySettling).toContain('PRINTED BEFORE THE STOP');
  });

  test("aborting the caller's signal stops the child and rejects with the abort reason", async () => {
    const caller = new AbortController();
    const reason = new Error('the test ended');
    const run = runNode(caller.signal, 'setInterval(() => {}, 1 << 30);');
    caller.abort(reason);
    await expect(run).rejects.toBe(reason);
  });
});

type Role = 'child' | 'grandchild';

async function holdTether(onTestFinished: TestContext['onTestFinished']) {
  const dir = mkdtempSync(join(tmpdir(), 'silence-bound-'));
  const path = join(dir, 'tether');
  const connections = new Set<Socket>();
  const reports = new Map<Role, PromiseWithResolvers<number>>();
  const reportOf = (role: Role) => {
    const known = reports.get(role);
    if (known !== undefined) return known;
    const report = Promise.withResolvers<number>();
    reports.set(role, report);
    return report;
  };
  const server = createServer((connection) => {
    connections.add(connection);
    let received = '';
    connection.setEncoding('utf8').on('data', (chunk: string) => {
      received += chunk;
      const line = /^(child|grandchild) (\d+)\n/.exec(received);
      if (line !== null) reportOf(line[1] as Role).resolve(Number(line[2]));
    });
  });
  await new Promise<void>((listening) => server.listen(path, listening));
  onTestFinished(async () => {
    for (const connection of connections) connection.destroy();
    await new Promise((closed) => server.close(closed));
    rmSync(dir, { recursive: true, force: true });
  });
  return { path, reported: (role: Role) => reportOf(role).promise };
}

function tetheredTo(path: string, role: Role, onReported = ''): string {
  return [
    `const tether = require('node:net').connect(${JSON.stringify(path)}, () => tether.write('${role} ' + process.pid + '\\n', () => { ${onReported} }));`,
    "tether.on('close', () => process.exit());",
    "tether.on('error', () => process.exit());",
  ].join('\n');
}

function startingAGrandchild(path: string, onGrandchildReported = ''): string {
  const grandchild = tetheredTo(path, 'grandchild', "process.stdout.write('reported\\n');");
  return [
    tetheredTo(path, 'child'),
    `const grandchild = require('node:child_process').spawn(process.execPath, ['-e', ${JSON.stringify(grandchild)}], { stdio: ['ignore', 'pipe', 'ignore'] });`,
    `grandchild.stdout.once('data', () => { ${onGrandchildReported} });`,
  ].join('\n');
}

function isRunning(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ESRCH') return false;
    throw error;
  }
}

async function expectEnded(pid: number, role: Role): Promise<void> {
  await expect
    .poll(() => isRunning(pid), {
      timeout: GONE_WITHIN_MS,
      interval: 25,
      message: `the ${role} this test started, pid ${pid}, still runs after ${GONE_WITHIN_MS} ms`,
    })
    .toBe(false);
}

describe('runChildWithSilenceBound ends what the child started when it stops the child', () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  test('a silence stop ends the processes the child started, not the child alone', async ({
    signal,
    onTestFinished,
  }) => {
    captureTestLog();
    const tether = await holdTether(onTestFinished);
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const run = runNode(signal, startingAGrandchild(tether.path), { silenceBoundMs: BOUND_MS });
    const grandchild = await tether.reported('grandchild');
    expect(isRunning(grandchild), 'the grandchild runs before the stop').toBe(true);
    vi.advanceTimersByTime(BOUND_MS);
    await expect(run).rejects.toThrow(`because it printed nothing for ${BOUND_MS} ms`);
    vi.useRealTimers();
    await expectEnded(grandchild, 'grandchild');
  });

  test('an output-limit stop ends the processes the child started, not the child alone', async ({
    signal,
    onTestFinished,
  }) => {
    captureTestLog();
    const tether = await holdTether(onTestFinished);
    const limit = 1024;
    const run = runNode(
      signal,
      startingAGrandchild(tether.path, `process.stdout.write('x'.repeat(${limit * 4}));`),
      { outputLimitBytes: limit },
    );
    await expect(run).rejects.toThrow(`because it printed more than ${limit} bytes`);
    await expectEnded(await tether.reported('grandchild'), 'grandchild');
  });

  test.for([false, true])(
    "an abort by the run's owner ends the processes the child started, not the child alone (reportAbortOutput: %s)",
    async (reportAbortOutput, { signal, onTestFinished }) => {
      captureTestLog();
      const tether = await holdTether(onTestFinished);
      const owner = new AbortController();
      const run = runNode(
        AbortSignal.any([signal, owner.signal]),
        startingAGrandchild(tether.path),
        {
          reportAbortOutput,
        },
      );
      const grandchild = await tether.reported('grandchild');
      expect(isRunning(grandchild), 'the grandchild runs before the abort').toBe(true);
      owner.abort(new Error('the owner gave up on the run'));
      await expect(run).rejects.toThrow('the owner gave up on the run');
      await expectEnded(grandchild, 'grandchild');
    },
  );

  test('the death of the process that runs the helper ends the child and the processes it started', async ({
    onTestFinished,
  }) => {
    const tether = await holdTether(onTestFinished);
    const ownerScript = [
      `import { runChildWithSilenceBound } from ${JSON.stringify(HELPER)};`,
      `runChildWithSilenceBound(process.execPath, ['-e', ${JSON.stringify(startingAGrandchild(tether.path))}], { cwd: process.cwd(), env: process.env, signal: new AbortController().signal, silenceBoundMs: null, outputLimitBytes: ${NO_LIMIT_REACHED} });`,
    ].join('\n');
    const owner = spawn(process.execPath, ['--input-type=module', '-e', ownerScript], {
      cwd: process.cwd(),
      env: process.env,
      detached: true,
      stdio: ['ignore', 'ignore', 'inherit'],
    });
    onTestFinished(() => {
      if (owner.exitCode === null && owner.signalCode === null) owner.kill('SIGKILL');
    });
    const [child, grandchild] = await Promise.all([
      tether.reported('child'),
      tether.reported('grandchild'),
    ]);
    expect([isRunning(child), isRunning(grandchild)], 'both run before the owner dies').toEqual([
      true,
      true,
    ]);
    owner.kill('SIGKILL');
    await expectEnded(child, 'child');
    await expectEnded(grandchild, 'grandchild');
  });
});
