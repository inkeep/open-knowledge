import { type SpawnOptions, spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import {
  closeSync,
  fstatSync,
  openSync,
  readFileSync,
  readSync,
  rmSync,
  unlinkSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as wait } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { Worker } from 'node:worker_threads';
import { z } from 'zod';
import { withHiddenWindowsConsole } from '../../../server/src/child-process-windows-hide.ts';
import { getFreePort } from '../free-port.test-helper.ts';
import {
  assertServesV1BrainFamilies,
  type CreateTestServerOptions,
  HARNESS_BOOT_TIMEOUT_MS,
  prepareStoreBackedSandbox,
  type StoreBackedHostOptions,
  waitForPortFree,
} from './test-harness.ts';

export interface RestartableServer {
  port: number;
  contentDir: string;
  pid: number;
  serverInstanceId: string;
  exited: Promise<{ code: number | null; signal: NodeJS.Signals | null }>;
  killNetwork(): void;
  disconnectOwner(): void;
  shutdown(): Promise<void>;
  killAndRestartOnSamePort(opts: RestartOnSamePortOptions): Promise<RestartableServer>;
  shutdownAndRestartOnSamePort(opts: RestartOnSamePortOptions): Promise<RestartableServer>;
  killAndRestartOnAnotherPort(opts: RestartOnSamePortOptions): Promise<RestartableServer>;
}

export interface RestartOnSamePortOptions {
  downtimeMs: number;
}

export interface CreateRestartableServerOptions extends CreateTestServerOptions {
  port?: number;
}

export const RESTART_SHUTDOWN_TIMEOUT_MS = 15_000;
const UNTIMED_STEPS_MS = 30_000;

export interface RestartWorkerMessage extends StoreBackedHostOptions {
  shutdownTraceFd?: 4;
  waitForFirstOpen: boolean;
}

const shutdownTraceFields = {
  pid: z.number().int().positive(),
  atNs: z.string().regex(/^\d+$/),
};
const lifecycleTraceEvent = <const Event extends string>(event: Event) =>
  z.object({ ...shutdownTraceFields, event: z.literal(event), code: z.number().int().optional() });
const closeStepFields = {
  ...shutdownTraceFields,
  event: z.literal('close-step'),
  step: z.string(),
};
const shutdownTraceEvent = z.discriminatedUnion('event', [
  lifecycleTraceEvent('stop-started'),
  lifecycleTraceEvent('close-started'),
  lifecycleTraceEvent('close-finished'),
  lifecycleTraceEvent('before-exit'),
  lifecycleTraceEvent('exited'),
  z.discriminatedUnion('phase', [
    z.object({ ...closeStepFields, phase: z.literal('start') }),
    z.object({ ...closeStepFields, phase: z.literal('end') }),
    z.object({ ...closeStepFields, phase: z.literal('failure'), error: z.string() }),
  ]),
]);

function openShutdownTrace() {
  let fd: number | undefined;
  let linkedPath: string | undefined;
  const errors: string[] = [];
  try {
    const path = join(tmpdir(), `ok-restart-trace-${randomUUID()}`);
    fd = openSync(path, 'wx+', 0o600);
    linkedPath = path;
    unlinkSync(path);
    linkedPath = undefined;
  } catch (error) {
    errors.push(`trace acquisition: ${String(error)}`);
  }
  const readableFd = linkedPath === undefined ? fd : undefined;
  return {
    fd: readableFd,
    errors,
    read(pid: number): Array<z.infer<typeof shutdownTraceEvent>> {
      const events: Array<z.infer<typeof shutdownTraceEvent>> = [];
      if (readableFd === undefined) return events;
      try {
        const buffer = Buffer.alloc(fstatSync(readableFd).size);
        const bytesRead = readSync(readableFd, buffer, 0, buffer.length, 0);
        if (bytesRead !== buffer.length) errors.push('trace read was incomplete');
        for (const line of buffer.toString('utf8', 0, bytesRead).split('\n')) {
          if (line.length === 0) continue;
          try {
            const event = shutdownTraceEvent.parse(JSON.parse(line));
            if (event.pid === pid) events.push(event);
            else errors.push(`trace pid ${event.pid} did not match owned pid ${pid}`);
          } catch (error) {
            errors.push(`trace record unavailable: ${String(error)}`);
          }
        }
        if (events.length === 0) errors.push('worker lifecycle records were not observed');
      } catch (error) {
        errors.push(`trace read unavailable: ${String(error)}`);
      }
      return events;
    },
    close(): void {
      if (fd !== undefined) {
        try {
          closeSync(fd);
        } catch (error) {
          errors.push(`trace close: ${String(error)}`);
        }
        fd = undefined;
      }
      if (linkedPath !== undefined) {
        try {
          rmSync(linkedPath);
        } catch (error) {
          errors.push(`trace unlink: ${String(error)}`);
        }
        linkedPath = undefined;
      }
    },
  };
}

function observeShutdownLoop(deadlineNs: bigint) {
  const resolutionMs = 1_000;
  const capacity = Math.ceil(RESTART_SHUTDOWN_TIMEOUT_MS / resolutionMs) + 1;
  const memory = new BigInt64Array(new SharedArrayBuffer((3 + 2 * capacity) * 8));
  Atomics.store(memory, 1, process.hrtime.bigint());
  let error: string | null = null;
  try {
    const observer = new Worker(
      `const { workerData } = require('node:worker_threads');
       const memory = new BigInt64Array(workerData.memory);
       for (let index = 0; index < workerData.capacity; index++) {
         if (Atomics.load(memory, 0) !== 0n) break;
         const progress = Atomics.load(memory, 1);
         const now = process.hrtime.bigint();
         Atomics.store(memory, 3 + 2 * index, now);
         Atomics.store(memory, 4 + 2 * index, progress);
         Atomics.store(memory, 2, BigInt(index + 1));
         const remaining = workerData.deadlineNs - now;
         if (remaining <= 0n) break;
         Atomics.wait(memory, 0, 0n, Math.min(workerData.resolutionMs, Number(remaining) / 1e6));
       }`,
      {
        eval: true,
        execArgv: [],
        env: {},
        workerData: { memory: memory.buffer, deadlineNs, capacity, resolutionMs },
      },
    );
    observer.once('error', (cause) => {
      error = String(cause);
    });
    observer.once('exit', (code) => {
      if (code !== 0) error = `observer exited ${code}`;
    });
    observer.unref();
  } catch (cause) {
    error = String(cause);
  }
  const heartbeat = setInterval(() => {
    Atomics.store(memory, 1, process.hrtime.bigint());
  }, resolutionMs).unref();
  return {
    stop(): void {
      clearInterval(heartbeat);
      Atomics.store(memory, 0, 1n);
      Atomics.notify(memory, 0);
    },
    snapshot() {
      const count = Number(Atomics.load(memory, 2));
      let peak: { observedAtNs: string; lastProgressNs: string; gapMs: number } | null = null;
      for (let index = 0; index < count; index++) {
        const observed = Atomics.load(memory, 3 + 2 * index);
        const progress = Atomics.load(memory, 4 + 2 * index);
        const gapMs = Number(observed - progress) / 1e6;
        if (peak === null || gapMs > peak.gapMs) {
          peak = { observedAtNs: observed.toString(), lastProgressNs: progress.toString(), gapMs };
        }
      }
      return {
        source: 'worker-thread',
        resolutionMs,
        samples: count,
        maxObservedGapMs: peak?.gapMs ?? null,
        peak,
        error: error ?? (count === 0 ? 'observer did not publish a sample' : null),
      };
    },
  };
}

const linuxProcessStat = z.object({
  pid: z.number().int().positive(),
  parentPid: z.number().int().positive(),
  state: z.string().regex(/^[RSDZTtWXxKPI]$/),
  threadCount: z.number().int().positive(),
  startTicks: z.string().regex(/^\d+$/),
});

type ProcessStatRead =
  | { status: 'observed'; value: z.infer<typeof linuxProcessStat> }
  | { status: 'unavailable'; reason: string };

function readLinuxProcess(pid: number): ProcessStatRead {
  try {
    const raw = readFileSync(`/proc/${pid}/stat`, 'utf8');
    const fields = raw
      .slice(raw.lastIndexOf(')') + 2)
      .trim()
      .split(/\s+/);
    return {
      status: 'observed',
      value: linuxProcessStat.parse({
        pid: Number(raw.slice(0, raw.indexOf('(')).trim()),
        parentPid: Number(fields[1]),
        state: fields[0],
        threadCount: Number(fields[17]),
        startTicks: fields[19],
      }),
    };
  } catch (error) {
    return { status: 'unavailable', reason: String(error) };
  }
}

function observeOwnedProcess(pid: number, initial: ProcessStatRead) {
  const sampledAtNs = process.hrtime.bigint().toString();
  if (process.platform !== 'linux') {
    return { source: 'unsupported-platform', sampledAtNs, ended: null, reason: process.platform };
  }
  const current = readLinuxProcess(pid);
  if (initial.status !== 'observed' || current.status !== 'observed') {
    return { source: 'linux-proc-stat', sampledAtNs, ended: null, initial, current };
  }
  const state = current.value;
  if (
    initial.value.pid !== pid ||
    state.pid !== pid ||
    initial.value.parentPid !== process.pid ||
    state.parentPid !== process.pid ||
    initial.value.startTicks !== state.startTicks
  ) {
    return {
      source: 'linux-proc-stat',
      sampledAtNs,
      ended: null,
      reason: 'owned process identity did not match',
      initial,
      current,
    };
  }
  const leaderEnded = state.state === 'Z' || state.state === 'X' || state.state === 'x';
  return {
    source: 'linux-proc-stat',
    sampledAtNs,
    ...state,
    ended: leaderEnded ? (state.threadCount === 1 ? true : null) : false,
  };
}

export function testTimeoutForPhases(...phaseLimitsMs: readonly number[]): number {
  return phaseLimitsMs.reduce((total, limitMs) => total + limitMs, UNTIMED_STEPS_MS);
}

const receiptSchema = z.discriminatedUnion('status', [
  z.object({
    status: z.literal('ready'),
    port: z.number().int().positive(),
    pid: z.number().int().positive(),
    serverInstanceId: z.string().min(1),
    lockDir: z.string().min(1).optional(),
    url: z.string().min(1).optional(),
  }),
  z.object({ status: z.literal('error'), message: z.string() }),
]);

type ReadyReceipt = Extract<z.infer<typeof receiptSchema>, { status: 'ready' }>;

const RESTART_WORKER = './restartable-host-worker.test-helper.ts';

interface RestartWorkerLaunch {
  message: RestartWorkerMessage;
  contentDir: string;
  port: number;
  verify(receipt: ReadyReceipt, deadlineAt: number, signal: AbortSignal): Promise<void>;
  abandon(): void;
  release(kept: boolean): void | Promise<void>;
  discard(): void | Promise<void>;
}

export async function createRestartableServer(
  options: CreateRestartableServerOptions = {},
): Promise<RestartableServer> {
  return startRestartWorker(options, await storeBackedLaunch(options));
}

async function storeBackedLaunch(
  options: CreateRestartableServerOptions,
): Promise<RestartWorkerLaunch> {
  const bootStartedAt = performance.now();
  const port = options.port ?? (await getFreePort());
  const sandbox = prepareStoreBackedSandbox(
    options,
    port,
    'createRestartableServer',
    bootStartedAt,
  );
  try {
    if (options.port !== undefined) await waitForPortFree(port, 2500);
  } catch (error) {
    sandbox.abandon();
    throw error;
  }
  return {
    message: { ...sandbox.hostOptions, waitForFirstOpen: options.contentDir === undefined },
    contentDir: sandbox.contentDir,
    port,
    verify: async (receipt, deadlineAt, signal) => {
      if (receipt.lockDir === undefined || receipt.url === undefined)
        throw new Error('The store-backed restart worker did not report its lock dir and url');
      assertServesV1BrainFamilies(receipt.lockDir, receipt.url);
      await sandbox.seedDefaultDocument(receipt.port, { deadlineAt, signal });
    },
    abandon: () => sandbox.abandon(),
    release: (kept) => (kept || options.keepContentDir ? sandbox.keep() : sandbox.remove()),
    discard: () => sandbox.remove(),
  };
}

async function startRestartWorker(
  options: CreateRestartableServerOptions,
  launch: RestartWorkerLaunch,
): Promise<RestartableServer> {
  const { contentDir, port } = launch;
  const trace = openShutdownTrace();
  let child: ReturnType<typeof spawn>;
  try {
    child = spawn(
      process.execPath,
      ['--import', 'tsx', fileURLToPath(new URL(RESTART_WORKER, import.meta.url))],
      withHiddenWindowsConsole({
        cwd: fileURLToPath(new URL('../..', import.meta.url)),
        stdio: ['ignore', 'pipe', 'pipe', 'ipc', trace.fd ?? 'ignore'],
        env: process.env,
      } satisfies SpawnOptions),
    );
  } catch (error) {
    trace.close();
    throw error;
  }
  const initialProcess: ProcessStatRead =
    process.platform === 'linux' && child.pid !== undefined
      ? readLinuxProcess(child.pid)
      : { status: 'unavailable', reason: 'Linux owned process identity unavailable' };
  let diagnostics = '';
  const capture = (chunk: Buffer): void => {
    diagnostics = (diagnostics + chunk.toString()).slice(-16_384);
  };
  child.stdout?.on('data', capture);
  child.stderr?.on('data', capture);
  const ready = Promise.withResolvers<z.infer<typeof receiptSchema>>();
  let readyReported = false;
  let shutdownError = '';
  child.on('message', (message) => {
    const parsed = receiptSchema.safeParse(message);
    if (readyReported) {
      if (parsed.success && parsed.data.status === 'error')
        shutdownError = `: ${parsed.data.message}`;
      return;
    }
    readyReported = true;
    if (parsed.success) ready.resolve(parsed.data);
    else ready.reject(parsed.error);
  });
  child.on('error', ready.reject);
  const exited = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve) => {
    child.once('exit', (code, signal) => {
      child.stdout?.destroy();
      child.stderr?.destroy();
      resolve({ code, signal });
    });
  });
  type TerminationRequest = {
    purpose: 'startup-failure' | 'shutdown-deadline' | 'final-cleanup' | 'deliberate-crash';
    signal: 'SIGKILL';
    atNs: string;
    sent: boolean;
  };
  const terminationRequests: TerminationRequest[] = [];
  const kill = (purpose: TerminationRequest['purpose']): void => {
    if (child.exitCode === null && child.signalCode === null) {
      const request: TerminationRequest = {
        purpose,
        signal: 'SIGKILL',
        atNs: process.hrtime.bigint().toString(),
        sent: false,
      };
      terminationRequests.push(request);
      request.sent = child.kill(request.signal);
    }
  };
  const startup = new AbortController();
  let startupTimer: ReturnType<typeof setTimeout> | undefined;
  let receipt: ReadyReceipt;
  try {
    child.send({ ...launch.message, shutdownTraceFd: trace.fd === undefined ? undefined : 4 });
    const startupDeadline = performance.now() + HARNESS_BOOT_TIMEOUT_MS;
    receipt = await Promise.race([
      ready.promise.then(async (result) => {
        if (result.status === 'error') throw new Error(`${result.message}\n${diagnostics}`);
        if (result.pid !== child.pid || result.port !== port)
          throw new Error('Restart server receipt does not match its owned child and port');
        clearTimeout(startupTimer);
        await launch.verify(result, startupDeadline, startup.signal);
        return result;
      }),
      exited.then(({ code, signal }) => {
        throw new Error(`Restart server exited before ready (${code}, ${signal})\n${diagnostics}`);
      }),
      new Promise<never>((_, reject) => {
        startupTimer = setTimeout(
          () =>
            reject(
              new Error(
                `Restart server startup timed out after ${HARNESS_BOOT_TIMEOUT_MS} ms\n${diagnostics}`,
              ),
            ),
          Math.ceil(startupDeadline - performance.now()),
        );
      }),
    ]);
  } catch (error) {
    startup.abort(error);
    kill('startup-failure');
    await exited;
    try {
      launch.abandon();
    } finally {
      trace.close();
    }
    throw error;
  } finally {
    if (startupTimer !== undefined) clearTimeout(startupTimer);
  }
  let restarted = false;
  let shutdownPromise: Promise<void> | undefined;
  const shutdown = (): Promise<void> => {
    shutdownPromise ??= (async () => {
      const deadlineNs = process.hrtime.bigint() + BigInt(RESTART_SHUTDOWN_TIMEOUT_MS) * 1_000_000n;
      let timer: ReturnType<typeof setTimeout> | undefined;
      let loop: ReturnType<typeof observeShutdownLoop> | undefined;
      let loopError: string | null = null;
      let events: ReturnType<typeof trace.read> | undefined;
      let failure: Error | undefined;
      let timeout:
        | {
            error: Error;
            callbackNs: bigint;
            childAtCallback: ReturnType<typeof observeOwnedProcess>;
            nodeExitCode: number | null;
            nodeSignalCode: NodeJS.Signals | null;
          }
        | undefined;
      const timeoutError = (): Error =>
        new Error(
          `Restart server shutdown timed out after ${RESTART_SHUTDOWN_TIMEOUT_MS} ms (pid=${receipt.pid}, worker=${RESTART_WORKER})${shutdownError}\n${diagnostics}`,
        );
      try {
        if (child.exitCode === null && child.signalCode === null) child.send('shutdown');
        timer = setTimeout(() => {
          timeout = {
            error: timeoutError(),
            callbackNs: process.hrtime.bigint(),
            childAtCallback: observeOwnedProcess(receipt.pid, initialProcess),
            nodeExitCode: child.exitCode,
            nodeSignalCode: child.signalCode,
          };
          kill('shutdown-deadline');
        }, RESTART_SHUTDOWN_TIMEOUT_MS);
        if (child.exitCode === null && child.signalCode === null) {
          try {
            loop = observeShutdownLoop(deadlineNs);
          } catch (error) {
            loopError = String(error);
          }
        }
        const result = await exited;
        if (result.code === 0) {
          events = trace.read(receipt.pid);
          const exitIntent = events.find((event) => event.event === 'before-exit');
          const exitedAt = events.find((event) => event.event === 'exited');
          if (exitIntent?.code !== 0 || exitedAt?.code !== 0 || trace.errors.length > 0) {
            failure = new Error(
              `Restart server shutdown lifecycle proof unavailable (pid=${receipt.pid}, worker=${RESTART_WORKER})${shutdownError}\n${diagnostics}`,
            );
          } else if (BigInt(exitedAt.atNs) > deadlineNs) {
            failure = timeoutError();
          }
        } else if (
          timeout !== undefined &&
          timeout.childAtCallback.ended !== true &&
          terminationRequests.some(
            ({ purpose, signal, sent }) =>
              purpose === 'shutdown-deadline' && sent && signal === result.signal,
          )
        ) {
          failure = timeout.error;
        } else if (
          result.signal !== 'SIGKILL' ||
          !terminationRequests.some(({ purpose, sent }) => purpose === 'deliberate-crash' && sent)
        ) {
          failure = new Error(
            `Restart server shutdown failed (${result.code}, ${result.signal})${shutdownError}\n${diagnostics}`,
          );
        }
        if (failure !== undefined) throw failure;
      } finally {
        try {
          if (timer !== undefined) clearTimeout(timer);
          kill('final-cleanup');
          await exited;
          await launch.release(restarted);
        } finally {
          loop?.stop();
          events ??= failure === undefined ? [] : trace.read(receipt.pid);
          trace.close();
          if (failure !== undefined) {
            const facts = {
              clock: 'process.hrtime.bigint',
              deadlineNs: deadlineNs.toString(),
              callbackNs: timeout?.callbackNs.toString() ?? null,
              callbackLatenessMs:
                timeout === undefined ? null : Number(timeout.callbackNs - deadlineNs) / 1e6,
              worker: {
                pid: receipt.pid,
                stopStartedNs: events.find((event) => event.event === 'stop-started')?.atNs ?? null,
                closeStartedNs:
                  events.find((event) => event.event === 'close-started')?.atNs ?? null,
                closeFinishedNs:
                  events.find((event) => event.event === 'close-finished')?.atNs ?? null,
                exitIntentNs: events.find((event) => event.event === 'before-exit')?.atNs ?? null,
                exitIntentCode: events.find((event) => event.event === 'before-exit')?.code ?? null,
                exitedNs: events.find((event) => event.event === 'exited')?.atNs ?? null,
              },
              parentLoop: loop?.snapshot() ?? {
                source: 'unavailable',
                reason: loopError ?? 'observer was not started',
              },
              childAtCallback: timeout?.childAtCallback ?? null,
              nodeExitCodeAtCallback: timeout?.nodeExitCode ?? null,
              nodeSignalCodeAtCallback: timeout?.nodeSignalCode ?? null,
              closeSteps: events.filter((event) => event.event === 'close-step'),
              traceErrors: trace.errors,
              terminationRequests,
            };
            const suffix = `\nRestart shutdown attribution: ${JSON.stringify(facts)}`;
            const stack = failure.stack;
            failure.message += suffix;
            if (stack !== undefined) failure.stack = stack + suffix;
          }
        }
      }
    })();
    return shutdownPromise;
  };
  const restart = async (
    mode: 'crash' | 'graceful',
    { downtimeMs }: RestartOnSamePortOptions,
    nextPort: 'same' | 'another' = 'same',
  ): Promise<RestartableServer> => {
    restarted = true;
    try {
      if (mode === 'crash') {
        kill('deliberate-crash');
        await exited;
      }
      await shutdown();
      await wait(downtimeMs);
      return await createRestartableServer({
        ...options,
        contentDir,
        port: nextPort === 'same' ? port : await getFreePort(),
      });
    } catch (error) {
      try {
        await shutdown();
      } finally {
        if (!options.keepContentDir) await launch.discard();
      }
      throw error;
    }
  };
  return {
    port,
    contentDir,
    pid: receipt.pid,
    serverInstanceId: receipt.serverInstanceId,
    exited,
    killNetwork: () => kill('deliberate-crash'),
    disconnectOwner: () => child.disconnect(),
    shutdown,
    killAndRestartOnSamePort(restartOptions) {
      return restart('crash', restartOptions);
    },
    shutdownAndRestartOnSamePort(restartOptions) {
      return restart('graceful', restartOptions);
    },
    killAndRestartOnAnotherPort(restartOptions) {
      return restart('crash', restartOptions, 'another');
    },
  };
}
