import type { ChildProcess } from 'node:child_process';
import { once } from 'node:events';
import { closeSync, openSync, readFileSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { Worker } from 'node:worker_threads';
import { expect, onTestFinished, test, vi } from 'vitest';
import { z } from 'zod';
import {
  createRestartableServer,
  RESTART_SHUTDOWN_TIMEOUT_MS,
  testTimeoutForPhases,
} from '../integration/restartable-server.test-helper.ts';
import { HARNESS_BOOT_TIMEOUT_MS } from '../integration/test-harness.ts';
import { withTempDir } from '../temp-dir.test-helper.ts';

type NativeTerminal = {
  code: number | null;
  signal: NodeJS.Signals | null;
  observedAtNs: bigint;
};

type VerdictWorker = {
  child: ChildProcess;
  terminal: Promise<NativeTerminal>;
  closed: Promise<void>;
  events: string[];
};

const verdictWorkers = vi.hoisted(
  (): {
    enabled: boolean;
    cancelled: boolean;
    failedTraceFd: number | undefined;
    workers: VerdictWorker[];
  } => ({
    enabled: false,
    cancelled: false,
    failedTraceFd: undefined,
    workers: [],
  }),
);

vi.mock('node:child_process', async (importOriginal) => {
  const original = await importOriginal<typeof import('node:child_process')>();
  return {
    ...original,
    spawn: (...args: Parameters<typeof original.spawn>) => {
      const argv = Array.isArray(args[1]) ? args[1] : [];
      if (
        !verdictWorkers.enabled ||
        !argv.some((arg) => arg.endsWith('restartable-host-worker.test-helper.ts'))
      ) {
        return original.spawn(...args);
      }
      const options = args[2];
      const child =
        verdictWorkers.failedTraceFd !== undefined &&
        options !== undefined &&
        Array.isArray(options.stdio)
          ? original.spawn(args[0], argv, {
              ...options,
              stdio: options.stdio.map((fd, index) =>
                index === 4 ? verdictWorkers.failedTraceFd : fd,
              ),
            })
          : original.spawn(...args);
      const terminal = Promise.withResolvers<NativeTerminal>();
      const closed = Promise.withResolvers<void>();
      const worker: VerdictWorker = {
        child,
        terminal: terminal.promise,
        closed: closed.promise,
        events: [],
      };
      child.once('exit', (code, signal) => {
        worker.events.push('exit');
        terminal.resolve({ code, signal, observedAtNs: process.hrtime.bigint() });
      });
      child.once('close', () => closed.resolve());
      verdictWorkers.workers.push(worker);
      if (verdictWorkers.cancelled && child.pid !== undefined) child.kill('SIGKILL');
      return child;
    },
  };
});

for (const { name, closeFinishes } of [
  {
    name: 'PRD-10788: a shutdown timeout retains independent lifecycle attribution',
    closeFinishes: false,
  },
  {
    name: 'PRD-10788: a timeout retains close completion and exit intent',
    closeFinishes: true,
  },
]) {
  test(
    name,
    async () => {
      await withTempDir('ok-restart-attribution-', async (dir) => {
        const moduleRequire = createRequire(import.meta.url);
        const hostModule = pathToFileURL(
          moduleRequire.resolve('@inkeep/openknowledge-node-sqlite-host/local-folder'),
        ).href;
        const modulePath = join(dir, 'held-close.mjs');
        const reached = join(dir, 'close-reached');
        writeFileSync(
          modulePath,
          [
            `import { writeFileSync } from 'node:fs';`,
            `import { startLocalFolderHost as realHost } from ${JSON.stringify(hostModule)};`,
            `function hold(close) {`,
            `  writeFileSync(${JSON.stringify(reached)}, String(process.pid) + ':close');`,
            `  if (!${JSON.stringify(closeFinishes)}) return new Promise(() => {});`,
            `  return close().then(() => {`,
            `    process.once('exit', () => {`,
            `      writeFileSync(${JSON.stringify(reached)}, String(process.pid) + ':exit');`,
            `      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0);`,
            `    });`,
            `  });`,
            `}`,
            `export async function startLocalFolderHost(options) {`,
            `  const host = await realHost(options);`,
            `  return { ...host, close: () => hold(() => host.close()) };`,
            `}`,
          ].join('\n'),
        );
        vi.stubEnv('OK_TEST_RESTART_HOST_MODULE', pathToFileURL(modulePath).href);
        onTestFinished(() => {
          vi.unstubAllEnvs();
        });
        const server = await createRestartableServer();
        onTestFinished(async () => {
          server.killNetwork();
          await server.exited;
        });
        const shutdown = server.shutdown();
        const failure: unknown = await shutdown.catch((error: unknown) => error);
        expect(failure).toBeInstanceOf(Error);
        if (!(failure instanceof Error)) throw new Error('Shutdown did not reject with its Error');
        expect(failure.message).toContain('Restart server shutdown timed out after 15000 ms');
        expect(await server.exited).toEqual({ code: null, signal: 'SIGKILL' });
        expect(readFileSync(reached, 'utf8')).toBe(
          `${server.pid}:${closeFinishes ? 'exit' : 'close'}`,
        );
        const prefix = 'Restart shutdown attribution: ';
        const row = failure.message.split('\n').find((line) => line.startsWith(prefix));
        expect(row, 'shutdown timeout omitted independent lifecycle attribution').toBeDefined();
        if (row === undefined) throw new Error('Missing shutdown attribution');
        const attribution = z
          .object({
            clock: z.literal('process.hrtime.bigint'),
            deadlineNs: z.string().regex(/^\d+$/),
            callbackNs: z.string().regex(/^\d+$/),
            worker: z.object({
              pid: z.number().int().positive(),
              closeStartedNs: z.string().regex(/^\d+$/),
              closeFinishedNs: z.string().regex(/^\d+$/).nullable(),
              exitIntentNs: z.string().regex(/^\d+$/).nullable(),
            }),
            parentLoop: z.object({
              source: z.literal('worker-thread'),
              samples: z.number().int().positive(),
              maxObservedGapMs: z.number().nonnegative(),
            }),
            childAtCallback: z.object({
              source: z.string(),
              ended: z.boolean().nullable(),
            }),
          })
          .parse(JSON.parse(row.slice(prefix.length)));
        expect(attribution.worker.pid).toBe(server.pid);
        if (closeFinishes) {
          const closed = z.string().regex(/^\d+$/).parse(attribution.worker.closeFinishedNs);
          const exiting = z.string().regex(/^\d+$/).parse(attribution.worker.exitIntentNs);
          expect(BigInt(closed)).toBeGreaterThanOrEqual(BigInt(attribution.worker.closeStartedNs));
          expect(BigInt(exiting)).toBeGreaterThanOrEqual(BigInt(closed));
          expect(BigInt(exiting)).toBeLessThan(BigInt(attribution.deadlineNs));
        } else {
          expect(attribution.worker.closeFinishedNs).toBeNull();
          expect(attribution.worker.exitIntentNs).toBeNull();
        }
        expect(BigInt(attribution.callbackNs)).toBeGreaterThanOrEqual(
          BigInt(attribution.worker.closeStartedNs),
        );
        expect(attribution.childAtCallback).toMatchObject(
          process.platform === 'linux'
            ? { source: 'linux-proc-stat', ended: false }
            : { source: 'unsupported-platform', ended: null },
        );
        expect(JSON.parse(row.slice(prefix.length))).toMatchObject({
          terminationRequests: [
            {
              purpose: 'shutdown-deadline',
              signal: 'SIGKILL',
              atNs: expect.stringMatching(/^\d+$/),
              sent: true,
            },
          ],
        });
      });
    },
    testTimeoutForPhases(HARNESS_BOOT_TIMEOUT_MS, RESTART_SHUTDOWN_TIMEOUT_MS),
  );
}

type ScheduleObserver = {
  observer: Worker;
  closed: Promise<void>;
  ended: boolean;
};

type VerdictFixture = {
  server: Awaited<ReturnType<typeof createRestartableServer>>;
  worker: VerdictWorker;
  dir: string;
  observers: ScheduleObserver[];
};

async function withVerdictWorker(
  mode:
    | 'responsive'
    | 'late'
    | 'late-exit'
    | 'unavailable'
    | 'nonzero'
    | 'held-step'
    | 'throwing-observer'
    | 'held-step-failure',
  run: (fixture: VerdictFixture) => Promise<void>,
): Promise<void> {
  await withTempDir('ok-restart-verdict-', async (dir) => {
    const generation = verdictWorkers.workers.length;
    let server: VerdictFixture['server'] | undefined;
    let starting: Promise<VerdictFixture['server']> | undefined;
    let failedFd: number | undefined;
    let cleanup: Promise<void> | undefined;
    const observers: ScheduleObserver[] = [];
    const finish = (): Promise<void> => {
      cleanup ??= (async () => {
        verdictWorkers.cancelled = true;
        for (const owner of observers) {
          if (!owner.ended) await owner.observer.terminate();
          await owner.closed;
        }
        const stopCaptured = async (): Promise<void> => {
          for (const worker of verdictWorkers.workers.slice(generation)) {
            const { child } = worker;
            if (child.pid !== undefined && child.exitCode === null && child.signalCode === null) {
              if (
                !child.spawnargs.some((arg) =>
                  arg.endsWith('restartable-host-worker.test-helper.ts'),
                )
              ) {
                throw new Error('Captured restart worker command changed before cleanup');
              }
              child.kill('SIGKILL');
            }
            await worker.terminal;
            await worker.closed;
          }
        };
        try {
          await stopCaptured();
          await starting?.catch(() => undefined);
          await stopCaptured();
          await server?.shutdown().catch(() => undefined);
        } finally {
          if (failedFd !== undefined) closeSync(failedFd);
          verdictWorkers.failedTraceFd = undefined;
          verdictWorkers.enabled = false;
          vi.restoreAllMocks();
          vi.unstubAllEnvs();
        }
      })();
      return cleanup;
    };
    onTestFinished(finish);
    verdictWorkers.enabled = true;
    verdictWorkers.cancelled = false;
    vi.stubEnv('OK_TEST_RESTART_HOST_MODULE', undefined);
    try {
      if (mode === 'late' || mode === 'late-exit' || mode === 'unavailable' || mode === 'nonzero') {
        const moduleRequire = createRequire(import.meta.url);
        const hostModule = pathToFileURL(
          moduleRequire.resolve('@inkeep/openknowledge-node-sqlite-host/local-folder'),
        ).href;
        const modulePath = join(dir, 'verdict-host.mjs');
        const release = join(dir, 'release');
        const entered = join(dir, 'actual-close');
        const fault = join(dir, 'trace-unwritable');
        const body = [
          `import { existsSync, watch, writeFileSync } from 'node:fs';`,
          `import { startLocalFolderHost as realHost } from ${JSON.stringify(hostModule)};`,
          `export async function startLocalFolderHost(options) {`,
          `  const host = await realHost(options);`,
          `  return { ...host, close: async () => {`,
          ...(mode === 'late'
            ? [
                `    await new Promise((resolve) => {`,
                `      let done = false;`,
                `      const finish = () => {`,
                `        if (done) return;`,
                `        done = true;`,
                `        watcher.close();`,
                `        clearTimeout(guard);`,
                `        process.off('disconnect', finish);`,
                `        resolve();`,
                `      };`,
                `      const check = () => { if (existsSync(${JSON.stringify(release)}) || !process.connected) finish(); };`,
                `      const watcher = watch(${JSON.stringify(dir)}, check);`,
                `      const guard = setTimeout(finish, ${RESTART_SHUTDOWN_TIMEOUT_MS * 4});`,
                `      process.once('disconnect', finish);`,
                `      check();`,
                `    });`,
              ]
            : mode === 'unavailable'
              ? [
                  `    let failed = false;`,
                  `    try { writeFileSync(4, 'trace-write-probe'); } catch { failed = true; }`,
                  `    if (!failed) throw new Error('Trace descriptor accepted a write');`,
                  `    writeFileSync(${JSON.stringify(fault)}, String(process.pid));`,
                ]
              : []),
          `    writeFileSync(${JSON.stringify(entered)}, process.hrtime.bigint().toString());`,
          `    await host.close();`,
          ...(mode === 'nonzero' ? [`    throw new Error('restart close fixture failed');`] : []),
          ...(mode === 'late-exit'
            ? [
                `    const holdUntilNs = process.hrtime.bigint() + ${RESTART_SHUTDOWN_TIMEOUT_MS}n * 1000000n;`,
                `    const hold = () => { if (process.hrtime.bigint() <= holdUntilNs) setTimeout(hold, 50); };`,
                `    hold();`,
              ]
            : []),
          `  } };`,
          `}`,
        ];
        writeFileSync(modulePath, body.join('\n'));
        vi.stubEnv('OK_TEST_RESTART_HOST_MODULE', pathToFileURL(modulePath).href);
        if (mode === 'unavailable') {
          const destination = join(dir, 'read-only-trace');
          writeFileSync(destination, '');
          failedFd = openSync(destination, 'r');
          verdictWorkers.failedTraceFd = failedFd;
        }
      }
      if (mode === 'held-step' || mode === 'throwing-observer' || mode === 'held-step-failure') {
        const moduleRequire = createRequire(import.meta.url);
        const hostModule = pathToFileURL(
          moduleRequire.resolve('@inkeep/openknowledge-node-sqlite-host/local-folder'),
        ).href;
        const modulePath = join(dir, 'close-step-host.mjs');
        const entered = join(dir, 'inner-close-entered');
        const observed = join(dir, 'close-observer-events');
        writeFileSync(entered, '');
        writeFileSync(observed, '');
        writeFileSync(
          modulePath,
          [
            `import { readFileSync, writeFileSync } from 'node:fs';`,
            `import { startLocalFolderHost as realHost } from ${JSON.stringify(hostModule)};`,
            `export async function startLocalFolderHost(options) {`,
            `  const host = await realHost({ ...options,`,
            ...(mode === 'held-step'
              ? []
              : [
                  `    onCloseStep(event) {`,
                  `      options.onCloseStep?.(event);`,
                  `      writeFileSync(${JSON.stringify(observed)}, JSON.stringify({ ...event, pid: process.pid, error: event.phase === 'failure' ? String(event.error) : undefined }) + '\\n', { flag: 'a' });`,
                  `      throw new Error('close observer fixture failed');`,
                  `    },`,
                ]),
            `  });`,
            ...(mode === 'throwing-observer'
              ? []
              : [
                  `  const closeFiles = host.localBrain.files.close.bind(host.localBrain.files);`,
                  `  host.localBrain.files.close = async () => {`,
                  `    if (readFileSync(${JSON.stringify(entered)}, 'utf8') === '') writeFileSync(${JSON.stringify(entered)}, JSON.stringify({ pid: process.pid, atNs: process.hrtime.bigint().toString() }));`,
                  ...(mode === 'held-step'
                    ? [
                        `    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ${RESTART_SHUTDOWN_TIMEOUT_MS * 2});`,
                      ]
                    : [
                        `    await new Promise((resolve) => {`,
                        `      const finish = () => { clearTimeout(guard); process.off('disconnect', finish); resolve(); };`,
                        `      const guard = setTimeout(finish, ${RESTART_SHUTDOWN_TIMEOUT_MS * 2});`,
                        `      process.once('disconnect', finish);`,
                        `      if (!process.connected) finish();`,
                        `    });`,
                      ]),
                  `    return closeFiles();`,
                  `  };`,
                ]),
            `  return host;`,
            `}`,
          ].join('\n'),
        );
        vi.stubEnv('OK_TEST_RESTART_HOST_MODULE', pathToFileURL(modulePath).href);
      }
      starting = createRestartableServer();
      server = await starting;
      const worker = verdictWorkers.workers
        .slice(generation)
        .find((candidate) => candidate.child.pid === server?.pid);
      if (worker === undefined) throw new Error('Actual restart worker was not captured');
      expect(worker.child.pid).toBe(server.pid);
      await run({ server, worker, dir, observers });
    } finally {
      await finish();
    }
  });
}

function settledShutdown(server: VerdictFixture['server']) {
  return Promise.allSettled([server.shutdown()]).then(([result]) => {
    if (result === undefined) throw new Error('Shutdown settlement was not observed');
    return result;
  });
}

test(
  'PRD-10788: responsive clean shutdown is admitted',
  async () => {
    await withVerdictWorker('responsive', async ({ server, worker }) => {
      await expect(server.shutdown()).resolves.toBeUndefined();
      expect(await worker.terminal).toMatchObject({ code: 0, signal: null });
      expect(await server.exited).toEqual({ code: 0, signal: null });
    });
  },
  testTimeoutForPhases(HARNESS_BOOT_TIMEOUT_MS, RESTART_SHUTDOWN_TIMEOUT_MS),
);

test(
  'PRD-10788: unavailable lifecycle proof rejects a clean exit without claiming lateness',
  async () => {
    await withVerdictWorker('unavailable', async ({ server, worker, dir }) => {
      const outcome = await settledShutdown(server);
      expect(readFileSync(join(dir, 'trace-unwritable'), 'utf8')).toBe(String(server.pid));
      expect(await worker.terminal).toMatchObject({ code: 0, signal: null });
      expect(outcome.status).toBe('rejected');
      if (outcome.status !== 'rejected') throw new Error('Missing proof was admitted');
      expect(outcome.reason).toBeInstanceOf(Error);
      if (!(outcome.reason instanceof Error)) throw new Error('Missing proof had no Error');
      expect(outcome.reason.message).toMatch(/exit.intent|lifecycle|trace/i);
      expect(outcome.reason.message).not.toContain('shutdown timed out');
    });
  },
  testTimeoutForPhases(HARNESS_BOOT_TIMEOUT_MS, RESTART_SHUTDOWN_TIMEOUT_MS),
);

async function observeNativeTermination(fixture: VerdictFixture, late: boolean) {
  const { server, dir, observers } = fixture;
  const raw = readFileSync(`/proc/${server.pid}/stat`, 'utf8');
  const fields = raw
    .slice(raw.lastIndexOf(')') + 2)
    .trim()
    .split(/\s+/);
  const startTicks = z.string().regex(/^\d+$/).parse(fields[19]);
  expect(Number(fields[1])).toBe(process.pid);
  const memory = new BigInt64Array(new SharedArrayBuffer(16));
  const resultPath = join(dir, 'native-termination.json');
  const source = [
    `const { readFileSync, writeFileSync } = require('node:fs');`,
    `const { parentPort, workerData } = require('node:worker_threads');`,
    `const { pid, parentPid, startTicks, resultPath, releasePath, guardMs } = workerData;`,
    `const memory = new BigInt64Array(workerData.memory);`,
    `const guardNs = process.hrtime.bigint() + BigInt(guardMs) * 1000000n;`,
    `let terminal;`,
    `let released = false;`,
    `function finish(status, evidence = {}) {`,
    `  writeFileSync(resultPath, JSON.stringify({ status, ...evidence }));`,
    `  Atomics.store(memory, 0, status === 'terminal-witnessed' ? 1n : 2n);`,
    `  Atomics.notify(memory, 0);`,
    `  parentPort.close();`,
    `}`,
    `function sample() {`,
    `  const raw = readFileSync('/proc/' + pid + '/stat', 'utf8');`,
    `  const fields = raw.slice(raw.lastIndexOf(')') + 2).trim().split(/\\s+/);`,
    `  const current = {`,
    `    pid: Number(raw.slice(0, raw.indexOf('(')).trim()),`,
    `    parentPid: Number(fields[1]), startTicks: fields[19],`,
    `    state: fields[0], threadCount: Number(fields[17]),`,
    `    atNs: process.hrtime.bigint().toString(),`,
    `  };`,
    `  if (current.pid !== pid || current.parentPid !== parentPid || current.startTicks !== startTicks) {`,
    `    throw new Error('Observed process identity changed: ' + JSON.stringify(current));`,
    `  }`,
    `  return current;`,
    `}`,
    `function poll() {`,
    `  try {`,
    `    const now = process.hrtime.bigint();`,
    `    if (now >= guardNs) return finish('diagnostic-tripwire');`,
    `    const deadlineNs = Atomics.load(memory, 1);`,
    `    if (deadlineNs !== 0n && now >= deadlineNs && releasePath !== undefined && !released) {`,
    `      writeFileSync(releasePath, '', { flag: 'wx' });`,
    `      released = true;`,
    `    }`,
    `    const current = sample();`,
    `    if (current.state === 'Z' && current.threadCount === 1 && terminal === undefined) terminal = current;`,
    `    if (terminal !== undefined && deadlineNs !== 0n && now >= deadlineNs) {`,
    `      return finish('terminal-witnessed', { terminal, released });`,
    `    }`,
    `    setImmediate(poll);`,
    `  } catch (error) { finish('observer-error', { error: String(error) }); }`,
    `}`,
    `try {`,
    `  const initial = sample();`,
    `  if (initial.state === 'Z' || initial.state === 'X') throw new Error('Worker already ended');`,
    `  parentPort.postMessage({ status: 'ready' });`,
    `  poll();`,
    `} catch (error) {`,
    `  parentPort.postMessage({ status: 'error', error: String(error) });`,
    `  finish('observer-error', { error: String(error) });`,
    `}`,
  ].join('\n');
  const observer = new Worker(source, {
    eval: true,
    execArgv: [],
    env: {},
    workerData: {
      pid: server.pid,
      parentPid: process.pid,
      startTicks,
      resultPath,
      releasePath: late ? join(dir, 'release') : undefined,
      guardMs: RESTART_SHUTDOWN_TIMEOUT_MS * 4,
      memory: memory.buffer,
    },
  });
  const completed = Promise.withResolvers<void>();
  const owner: ScheduleObserver = { observer, closed: completed.promise, ended: false };
  observers.push(owner);
  observer.once('exit', () => {
    owner.ended = true;
    completed.resolve();
  });
  const [ready] = await once(observer, 'message');
  expect(ready).toEqual({ status: 'ready' });
  return { memory, closed: completed.promise, resultPath, startTicks };
}

function beginObservedShutdown(fixture: VerdictFixture, memory: BigInt64Array) {
  const realTimeout = globalThis.setTimeout;
  let deadline: { upperDeadlineNs: bigint; deliverDeadline: () => void } | undefined;
  const timer = vi
    .spyOn(globalThis, 'setTimeout')
    .mockImplementation((callback, delay, ...args) => {
      if (delay !== RESTART_SHUTDOWN_TIMEOUT_MS) return realTimeout(callback, delay, ...args);
      const upperDeadlineNs = process.hrtime.bigint() + BigInt(delay) * 1_000_000n;
      Atomics.store(memory, 1, upperDeadlineNs);
      const fireDeadline = () => {
        fixture.worker.events.push('deadline');
        callback(...args);
      };
      const handle = realTimeout(fireDeadline, delay);
      deadline = {
        upperDeadlineNs,
        deliverDeadline: () => {
          clearTimeout(handle);
          fireDeadline();
        },
      };
      return handle;
    });
  const lowerDeadlineNs =
    process.hrtime.bigint() + BigInt(RESTART_SHUTDOWN_TIMEOUT_MS) * 1_000_000n;
  let outcome: ReturnType<typeof settledShutdown>;
  try {
    outcome = settledShutdown(fixture.server);
  } finally {
    timer.mockRestore();
  }
  if (deadline === undefined) throw new Error('Shutdown deadline was not armed');
  return { outcome, lowerDeadlineNs, ...deadline };
}

async function shutdownUnderStalledParent(fixture: VerdictFixture, late: boolean) {
  const control = await observeNativeTermination(fixture, late);
  let shutdown: ReturnType<typeof beginObservedShutdown> | undefined;
  await new Promise<void>((resolve, reject) => {
    const trigger = () => {
      try {
        shutdown = beginObservedShutdown(fixture, control.memory);
        expect(fixture.worker.child.exitCode).toBeNull();
        expect(Atomics.wait(control.memory, 0, 0n, RESTART_SHUTDOWN_TIMEOUT_MS * 4)).not.toBe(
          'timed-out',
        );
        expect(Atomics.load(control.memory, 0)).toBe(1n);
        if (!late) shutdown.deliverDeadline();
        resolve();
      } catch (error) {
        reject(error);
      }
    };
    if (late) setTimeout(trigger, 0);
    else setImmediate(trigger);
  });
  if (shutdown === undefined) throw new Error('Shutdown was not triggered');
  const outcome = await shutdown.outcome;
  await control.closed;
  const evidence = z
    .object({
      status: z.literal('terminal-witnessed'),
      released: z.boolean(),
      terminal: z.object({
        pid: z.number().int().positive(),
        parentPid: z.number().int().positive(),
        startTicks: z.string(),
        state: z.literal('Z'),
        threadCount: z.literal(1),
        atNs: z.string().regex(/^\d+$/),
      }),
    })
    .parse(JSON.parse(readFileSync(control.resultPath, 'utf8')));
  expect(evidence.terminal.pid).toBe(fixture.server.pid);
  expect(evidence.terminal.parentPid).toBe(process.pid);
  expect(evidence.terminal.startTicks).toBe(control.startTicks);
  expect(evidence.released).toBe(late);
  expect(await fixture.worker.terminal).toMatchObject({ code: 0, signal: null });
  expect(await fixture.server.exited).toEqual({ code: 0, signal: null });
  console.info(
    'Restart shutdown schedule witness',
    JSON.stringify({
      evidence,
      events: fixture.worker.events,
      lowerDeadlineNs: shutdown.lowerDeadlineNs.toString(),
      upperDeadlineNs: shutdown.upperDeadlineNs.toString(),
    }),
  );
  return { ...shutdown, outcome, evidence };
}

test.runIf(process.platform === 'linux')(
  'PRD-10788: timely clean exit survives a stalled parent and an overdue timer',
  async () => {
    await withVerdictWorker('responsive', async (fixture) => {
      const result = await shutdownUnderStalledParent(fixture, false);
      expect(BigInt(result.evidence.terminal.atNs)).toBeLessThan(result.lowerDeadlineNs);
      expect(fixture.worker.events).toEqual(['deadline', 'exit']);
      expect(result.outcome.status).toBe('fulfilled');
    });
  },
  testTimeoutForPhases(HARNESS_BOOT_TIMEOUT_MS, RESTART_SHUTDOWN_TIMEOUT_MS * 4),
);

test.runIf(process.platform === 'linux')(
  'PRD-10788: late clean exit cannot pass before an overdue timer callback',
  async () => {
    await withVerdictWorker('late', async (fixture) => {
      const result = await shutdownUnderStalledParent(fixture, true);
      expect(
        BigInt(readFileSync(join(fixture.dir, 'actual-close'), 'utf8')),
      ).toBeGreaterThanOrEqual(result.upperDeadlineNs);
      expect(fixture.worker.events).toEqual(['exit']);
      expect(result.outcome).toMatchObject({
        status: 'rejected',
        reason: expect.objectContaining({
          message: expect.stringContaining('Restart server shutdown timed out after 15000 ms'),
        }),
      });
    });
  },
  testTimeoutForPhases(HARNESS_BOOT_TIMEOUT_MS, RESTART_SHUTDOWN_TIMEOUT_MS * 4),
);

test(
  'PRD-10788: on-time exit intent with a late exit cannot pass before an overdue timer callback',
  async () => {
    await withVerdictWorker('late-exit', async ({ server, worker }) => {
      const realTimeout = globalThis.setTimeout;
      vi.spyOn(globalThis, 'setTimeout').mockImplementation((callback, delay, ...args) => {
        if (delay !== RESTART_SHUTDOWN_TIMEOUT_MS) return realTimeout(callback, delay, ...args);
        return realTimeout(() => {
          void server.exited.then(() => callback(...args));
        }, delay);
      });
      const outcome = await settledShutdown(server);
      expect(await worker.terminal).toMatchObject({ code: 0, signal: null });
      expect(await server.exited).toEqual({ code: 0, signal: null });
      expect(outcome.status).toBe('rejected');
      if (outcome.status !== 'rejected') throw new Error('Late exit was admitted');
      expect(outcome.reason).toBeInstanceOf(Error);
      if (!(outcome.reason instanceof Error)) throw new Error('Late exit had no Error');
      expect(outcome.reason.message).toContain('Restart server shutdown timed out after 15000 ms');
      const prefix = 'Restart shutdown attribution: ';
      const row = outcome.reason.message.split('\n').find((line) => line.startsWith(prefix));
      if (row === undefined) throw new Error('Late exit omitted attribution');
      const attribution = z
        .object({
          deadlineNs: z.string().regex(/^\d+$/),
          worker: z.object({
            exitIntentNs: z.string().regex(/^\d+$/),
            exitedNs: z.string().regex(/^\d+$/),
          }),
        })
        .parse(JSON.parse(row.slice(prefix.length)));
      expect(BigInt(attribution.worker.exitIntentNs)).toBeLessThan(BigInt(attribution.deadlineNs));
      expect(BigInt(attribution.worker.exitedNs)).toBeGreaterThan(BigInt(attribution.deadlineNs));
    });
  },
  testTimeoutForPhases(HARNESS_BOOT_TIMEOUT_MS, RESTART_SHUTDOWN_TIMEOUT_MS * 2),
);

test.runIf(process.platform === 'linux')(
  'PRD-10788 Minor2: timely nonzero exit retains native failure under a stalled parent',
  async () => {
    await withVerdictWorker('nonzero', async (fixture) => {
      const control = await observeNativeTermination(fixture, false);
      let shutdown: ReturnType<typeof beginObservedShutdown> | undefined;
      await new Promise<void>((resolve, reject) => {
        setImmediate(() => {
          try {
            shutdown = beginObservedShutdown(fixture, control.memory);
            expect(fixture.worker.child.exitCode).toBeNull();
            expect(fixture.worker.child.signalCode).toBeNull();
            expect(Atomics.wait(control.memory, 0, 0n, RESTART_SHUTDOWN_TIMEOUT_MS * 4)).not.toBe(
              'timed-out',
            );
            expect(Atomics.load(control.memory, 0)).toBe(1n);
            shutdown.deliverDeadline();
            resolve();
          } catch (error) {
            reject(error);
          }
        });
      });
      if (shutdown === undefined) throw new Error('Nonzero shutdown was not triggered');
      const outcome = await shutdown.outcome;
      await control.closed;
      const evidence = z
        .object({
          status: z.literal('terminal-witnessed'),
          released: z.literal(false),
          terminal: z.object({
            pid: z.number().int().positive(),
            parentPid: z.number().int().positive(),
            startTicks: z.string().regex(/^\d+$/),
            state: z.literal('Z'),
            threadCount: z.literal(1),
            atNs: z.string().regex(/^\d+$/),
          }),
        })
        .parse(JSON.parse(readFileSync(control.resultPath, 'utf8')));
      expect(evidence.terminal.pid).toBe(fixture.server.pid);
      expect(evidence.terminal.parentPid).toBe(process.pid);
      expect(evidence.terminal.startTicks).toBe(control.startTicks);
      expect(BigInt(evidence.terminal.atNs)).toBeLessThan(shutdown.lowerDeadlineNs);
      expect(fixture.worker.events).toEqual(['deadline', 'exit']);
      const terminal = await fixture.worker.terminal;
      expect(terminal).toMatchObject({ code: 1, signal: null });
      expect(await fixture.server.exited).toEqual({ code: 1, signal: null });
      expect(outcome.status).toBe('rejected');
      if (outcome.status !== 'rejected') throw new Error('Unexpected nonzero exit was admitted');
      expect(outcome.reason).toBeInstanceOf(Error);
      if (!(outcome.reason instanceof Error)) throw new Error('Nonzero exit had no Error');
      const prefix = 'Restart shutdown attribution: ';
      const row = outcome.reason.message.split('\n').find((line) => line.startsWith(prefix));
      expect(row).toBeDefined();
      if (row === undefined) throw new Error('Nonzero exit omitted attribution');
      const attribution = z
        .object({
          deadlineNs: z.string().regex(/^\d+$/),
          callbackNs: z.string().regex(/^\d+$/),
          worker: z.object({
            pid: z.number().int().positive(),
            exitIntentNs: z.string().regex(/^\d+$/),
            exitIntentCode: z.literal(1),
          }),
          childAtCallback: z.object({
            source: z.literal('linux-proc-stat'),
            pid: z.number().int().positive(),
            ended: z.literal(true),
          }),
          nodeExitCodeAtCallback: z.null(),
          nodeSignalCodeAtCallback: z.null(),
          terminationRequests: z.array(z.object({ purpose: z.string() })),
        })
        .parse(JSON.parse(row.slice(prefix.length)));
      expect(attribution.worker.pid).toBe(fixture.server.pid);
      expect(attribution.childAtCallback.pid).toBe(fixture.server.pid);
      expect(BigInt(attribution.deadlineNs)).toBeGreaterThanOrEqual(shutdown.lowerDeadlineNs);
      expect(BigInt(attribution.deadlineNs)).toBeLessThanOrEqual(shutdown.upperDeadlineNs);
      expect(BigInt(attribution.worker.exitIntentNs)).toBeLessThan(BigInt(attribution.deadlineNs));
      expect(BigInt(attribution.callbackNs)).toBeGreaterThanOrEqual(BigInt(attribution.deadlineNs));
      console.info(
        'Restart nonzero shutdown schedule witness',
        JSON.stringify({
          evidence,
          terminal: { ...terminal, observedAtNs: terminal.observedAtNs.toString() },
          events: fixture.worker.events,
          lowerDeadlineNs: shutdown.lowerDeadlineNs.toString(),
          upperDeadlineNs: shutdown.upperDeadlineNs.toString(),
          attribution,
          failureMessage: outcome.reason.message,
        }),
      );
      expect(outcome.reason.message).toContain('Restart server shutdown failed (1, null)');
      expect(outcome.reason.message).not.toContain('Restart server shutdown timed out');
    });
  },
  testTimeoutForPhases(HARNESS_BOOT_TIMEOUT_MS, RESTART_SHUTDOWN_TIMEOUT_MS * 4),
);

test.runIf(process.platform === 'linux')(
  'PRD-10788: externally killed worker cannot certify clean shutdown',
  async () => {
    await withVerdictWorker('responsive', async ({ server, worker }) => {
      const entry = worker.child.spawnargs.find((arg) =>
        arg.endsWith('restartable-host-worker.test-helper.ts'),
      );
      if (entry === undefined) throw new Error('Captured child is not the restart worker');
      expect(readFileSync(`/proc/${server.pid}/cmdline`, 'utf8').split('\0')).toContain(entry);
      expect(worker.child.exitCode).toBeNull();
      expect(worker.child.signalCode).toBeNull();
      expect(worker.child.kill('SIGKILL')).toBe(true);
      expect(await worker.terminal).toMatchObject({ code: null, signal: 'SIGKILL' });
      expect(await server.exited).toEqual({ code: null, signal: 'SIGKILL' });
      const outcome = await settledShutdown(server);
      expect(outcome.status).toBe('rejected');
      if (outcome.status !== 'rejected') throw new Error('External termination was admitted');
      expect(outcome.reason).toBeInstanceOf(Error);
      if (!(outcome.reason instanceof Error)) throw new Error('External termination had no Error');
      expect(outcome.reason.message).toContain('SIGKILL');
      expect(outcome.reason.message).not.toContain('shutdown timed out');
      const prefix = 'Restart shutdown attribution: ';
      const row = outcome.reason.message.split('\n').find((line) => line.startsWith(prefix));
      expect(row).toBeDefined();
      if (row === undefined) throw new Error('External termination omitted attribution');
      expect(JSON.parse(row.slice(prefix.length))).toMatchObject({ terminationRequests: [] });
    });
  },
  testTimeoutForPhases(HARNESS_BOOT_TIMEOUT_MS, RESTART_SHUTDOWN_TIMEOUT_MS),
);

const closeStepSchema = z.object({
  pid: z.number().int().positive(),
  step: z.string().min(1),
  phase: z.enum(['start', 'end', 'failure']),
  atNs: z.string().regex(/^\d+$/),
  error: z.string().optional(),
});

function closeStepsFrom(error: Error) {
  const prefix = 'Restart shutdown attribution: ';
  const row = error.message.split('\n').find((line) => line.startsWith(prefix));
  expect(row, 'close failure omitted its attribution record').toBeDefined();
  if (row === undefined) throw new Error('Missing close attribution');
  return z
    .object({ closeSteps: z.array(closeStepSchema).optional() })
    .parse(JSON.parse(row.slice(prefix.length))).closeSteps;
}

function innerCloseEntry(dir: string) {
  const raw = readFileSync(join(dir, 'inner-close-entered'), 'utf8');
  expect(raw, 'the actual inner close method was not reached').not.toBe('');
  return z
    .object({ pid: z.number().int().positive(), atNs: z.string().regex(/^\d+$/) })
    .parse(JSON.parse(raw));
}

test.runIf(process.platform === 'linux')(
  'PRD-10788: held inner close step retains its synchronous start event',
  async () => {
    await withVerdictWorker('held-step', async ({ server, worker, dir }) => {
      const outcome = await settledShutdown(server);
      expect(outcome.status).toBe('rejected');
      if (outcome.status !== 'rejected') throw new Error('Held inner close unexpectedly passed');
      expect(outcome.reason).toBeInstanceOf(Error);
      if (!(outcome.reason instanceof Error)) throw new Error('Missing inner close Error');
      expect(outcome.reason.message).toContain('shutdown timed out');
      expect(await worker.terminal).toMatchObject({ code: null, signal: 'SIGKILL' });
      const entered = innerCloseEntry(dir);
      expect(entered.pid).toBe(server.pid);
      const steps = closeStepsFrom(outcome.reason);
      expect(steps).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ pid: server.pid, step: 'local.files.close', phase: 'start' }),
        ]),
      );
      const started = steps?.find(
        (event) => event.step === 'local.files.close' && event.phase === 'start',
      );
      if (started === undefined) throw new Error('Missing held step start');
      expect(BigInt(started.atNs)).toBeLessThanOrEqual(BigInt(entered.atNs));
      expect(
        steps?.some((event) => event.step === 'local.files.close' && event.phase !== 'start'),
      ).toBe(false);
    });
  },
  testTimeoutForPhases(HARNESS_BOOT_TIMEOUT_MS, RESTART_SHUTDOWN_TIMEOUT_MS),
);

test.runIf(process.platform === 'linux')(
  'PRD-10788: throwing close observer preserves clean shutdown',
  async () => {
    await withVerdictWorker('throwing-observer', async ({ server, worker, dir }) => {
      expect(await settledShutdown(server)).toMatchObject({ status: 'fulfilled' });
      expect(await worker.terminal).toMatchObject({ code: 0, signal: null });
      const events = z.array(closeStepSchema).parse(
        readFileSync(join(dir, 'close-observer-events'), 'utf8')
          .split('\n')
          .filter(Boolean)
          .map((line) => JSON.parse(line)),
      );
      expect(events.length, 'the throwing observer was never invoked').toBeGreaterThan(0);
      expect(events.every((event) => event.pid === server.pid)).toBe(true);
      expect(events.some((event) => event.phase === 'start')).toBe(true);
      expect(events.some((event) => event.phase === 'end')).toBe(true);
      expect(events.some((event) => event.phase === 'failure')).toBe(false);
      for (let index = 1; index < events.length; index++) {
        const before = events[index - 1];
        const current = events[index];
        if (before === undefined || current === undefined)
          throw new Error('Missing observer event');
        expect(BigInt(current.atNs)).toBeGreaterThanOrEqual(BigInt(before.atNs));
      }
    });
  },
  testTimeoutForPhases(HARNESS_BOOT_TIMEOUT_MS, RESTART_SHUTDOWN_TIMEOUT_MS),
);

test.runIf(process.platform === 'linux')(
  'PRD-10788: throwing close observer preserves a failed logical close',
  async () => {
    await withVerdictWorker('held-step-failure', async ({ server, worker, dir }) => {
      expect(worker.child.send('shutdown')).toBe(true);
      expect(await worker.terminal).toMatchObject({ code: 1, signal: null });
      const entered = innerCloseEntry(dir);
      expect(entered.pid).toBe(server.pid);
      const outcome = await settledShutdown(server);
      expect(outcome.status).toBe('rejected');
      if (outcome.status !== 'rejected')
        throw new Error('Failed logical close unexpectedly passed');
      expect(outcome.reason).toBeInstanceOf(Error);
      if (!(outcome.reason instanceof Error)) throw new Error('Missing logical close Error');
      const steps = closeStepsFrom(outcome.reason);
      expect(steps).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            pid: server.pid,
            step: 'brain.local-teardown',
            phase: 'start',
          }),
        ]),
      );
      expect(steps).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            pid: server.pid,
            step: 'shell.brain.close',
            phase: 'failure',
          }),
        ]),
      );
      const failure = steps?.find(
        (event) => event.step === 'shell.brain.close' && event.phase === 'failure',
      );
      if (failure === undefined) throw new Error('Missing logical close failure event');
      expect(failure.error).toContain('cleanup is still pending');
      expect(failure.error).not.toContain('close observer fixture failed');
      expect(BigInt(failure.atNs)).toBeGreaterThanOrEqual(BigInt(entered.atNs));
      const observed = readFileSync(join(dir, 'close-observer-events'), 'utf8');
      expect(observed, 'the throwing observer was never invoked').not.toBe('');
    });
  },
  testTimeoutForPhases(HARNESS_BOOT_TIMEOUT_MS, RESTART_SHUTDOWN_TIMEOUT_MS * 3),
);
