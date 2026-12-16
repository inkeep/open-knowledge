import { type ChildProcess, spawn } from 'node:child_process';
import { constants } from 'node:os';
import { join } from 'node:path';
import { z } from 'zod';
import { prebuiltServerCommand, type WorkerServing } from './prebuilt/prebuilt-serving.ts';
import {
  APP_PACKAGE_ROOT,
  requireBoundMs,
  type ServerLog,
  type ViteStartupRequest,
  type WORKER_SERVER_HANDLE,
} from './server-process.ts';
import { runTeardownPhases } from './teardown-fs.ts';
import type { WorkerSandbox } from './worker-sandbox.ts';
import { isWorkerServerStopAllowance, type WorkerServerLaunch } from './worker-server-command.ts';

export type WorkerServerProcess = ChildProcess & { readonly [WORKER_SERVER_HANDLE]: true };

type OwnerControl = 'stop' | 'crash' | 'disown-sandbox' | 'release';

export interface WorkerServerLifetimeEvent {
  readonly at: number;
  readonly event: string;
  readonly detail?: Readonly<Record<string, string | number | boolean | null>>;
}

interface Lifetime {
  readonly history: () => readonly WorkerServerLifetimeEvent[];
  readonly sendToOwner: (type: OwnerControl) => void;
  readonly stopped: Promise<void>;
  readonly released: Promise<void>;
  readonly releasePipeError: () => Error | undefined;
  readonly exited: Promise<void>;
  readonly ownerExited: () => boolean;
  readonly commandPid: () => number | undefined;
  readonly stopCapMs: number;
}

const WORKER_SERVER_LIFETIME_HISTORY_LIMIT = 12;

const STOP_CAP_SHARE_FOR_GRACE = 1 / 2;
const STOP_CAP_SHARE_FOR_OWNER = 3 / 4;

export interface WorkerServerStopAllowance {
  readonly reapMs: number;
  readonly stopMs: number;
}

export function workerServerStopAllowance(stopCapMs: number): WorkerServerStopAllowance {
  const capMs = requireBoundMs(stopCapMs, 'workerServerStopAllowance');
  const allowance = {
    reapMs: Math.floor(capMs * STOP_CAP_SHARE_FOR_GRACE),
    stopMs: Math.floor(capMs * STOP_CAP_SHARE_FOR_OWNER),
  };
  if (!isWorkerServerStopAllowance(allowance)) {
    throw new RangeError(
      `a ${capMs}ms worker server stop cap leaves no whole-millisecond share for the SIGTERM grace and the SIGKILL escalation that must both fit inside it`,
    );
  }
  return allowance;
}

const lifetimes = new WeakMap<ChildProcess, Lifetime>();

function lifetimeOf(proc: WorkerServerProcess): Lifetime {
  const lifetime = lifetimes.get(proc);
  if (lifetime === undefined) throw new Error('not a handle acquireWorkerServer returned');
  return lifetime;
}

const commandStatusSchema = z.object({
  code: z.number().int().nullable(),
  signal: z
    .custom<NodeJS.Signals>(
      (value) => typeof value === 'string' && Object.hasOwn(constants.signals, value),
    )
    .nullable(),
});

const commandErrorSchema = z.object({
  name: z.string(),
  message: z.string(),
  stack: z.string().optional(),
  errno: z.number().optional(),
  code: z.string().optional(),
  syscall: z.string().optional(),
  path: z.string().optional(),
  spawnargs: z.array(z.string()).optional(),
});

const lifetimeMessageSchema = z.discriminatedUnion('type', [
  z.object({ type: z.literal('started'), pid: z.number().int().positive().nullable() }),
  z.object({ type: z.literal('command-exit'), ...commandStatusSchema.shape }),
  z.object({ type: z.literal('command-close'), ...commandStatusSchema.shape }),
  z.object({
    type: z.literal('command-error'),
    status: commandStatusSchema,
    error: commandErrorSchema,
  }),
  z.object({ type: z.literal('launch-error'), message: z.string() }),
  z.object({ type: z.literal('stopped'), error: z.string().nullable() }),
  z.object({ type: z.literal('released'), error: z.string().nullable() }),
]);

export function acquireWorkerServer(
  request: ViteStartupRequest,
  workerServerEnv: Readonly<Record<string, string>>,
  sandbox: WorkerSandbox,
  viteCacheDir: string,
  serverLog: ServerLog,
  serving: WorkerServing,
  stopCapMs: number,
): WorkerServerProcess {
  const allowance = workerServerStopAllowance(stopCapMs);
  const command =
    serving.kind === 'prebuilt'
      ? prebuiltServerCommand(request.host, serving, join(APP_PACKAGE_ROOT, '..', '..'))
      : null;
  const launch: WorkerServerLaunch = {
    request,
    workerServerEnv,
    sandbox,
    viteCacheDir,
    serverLog: { path: serverLog.path, fd: 1 },
    serving,
    command,
    reapMs: allowance.reapMs,
    stopMs: allowance.stopMs,
  };
  const proc = spawn(
    process.execPath,
    [join(import.meta.dirname, 'worker-server-lifetime.cjs'), JSON.stringify(launch)],
    {
      cwd: APP_PACKAGE_ROOT,
      detached: true,
      env: process.env,
      stdio: ['ignore', serverLog.fd, 'inherit', 'ipc'],
    },
  );
  let commandStatus: z.infer<typeof commandStatusSchema> | undefined;
  let commandPid: number | undefined;
  let nativeExitCode = proc.exitCode;
  let nativeSignalCode = proc.signalCode;
  Object.defineProperties(proc, {
    exitCode: {
      get: () => (commandStatus === undefined ? null : commandStatus.code),
      set: (code: number | null) => {
        nativeExitCode = code;
      },
    },
    signalCode: {
      get: () => (commandStatus === undefined ? null : commandStatus.signal),
      set: (signal: NodeJS.Signals | null) => {
        nativeSignalCode = signal;
      },
    },
  });
  let commandExitEmitted = false;
  let commandCloseEmitted = false;
  let launchFailed = false;
  let releaseCompleted = false;
  let releasePipeError: Error | undefined;
  let transportFailure: Error | undefined;
  const history: WorkerServerLifetimeEvent[] = [];
  const record = (event: string, detail?: WorkerServerLifetimeEvent['detail']): void => {
    history.push({ at: Date.now(), event, ...(detail === undefined ? {} : { detail }) });
    if (history.length > WORKER_SERVER_LIFETIME_HISTORY_LIMIT) history.shift();
  };
  const nativeEmit = proc.emit.bind(proc);
  const {
    promise: stopped,
    resolve: resolveStopped,
    reject: rejectStopped,
  } = Promise.withResolvers<void>();
  const {
    promise: released,
    resolve: resolveReleased,
    reject: rejectReleased,
  } = Promise.withResolvers<void>();
  const {
    promise: exited,
    resolve: resolveExited,
    reject: rejectExited,
  } = Promise.withResolvers<void>();
  void stopped.catch(() => undefined);
  void released.catch(() => undefined);
  void exited.catch(() => undefined);
  proc.emit = (event: string | symbol, ...args: unknown[]): boolean => {
    if (event === 'exit') return false;
    if (event === 'close') {
      record('lifetime-process-close', { code: nativeExitCode, signal: nativeSignalCode });
      rejectStopped(new Error('worker server lifetime closed before stop completed'));
      rejectReleased(
        new Error('worker server lifetime closed before release completed', {
          cause: releasePipeError,
        }),
      );
      if (
        nativeExitCode === 0 &&
        nativeSignalCode === null &&
        releaseCompleted &&
        (commandCloseEmitted || launchFailed) &&
        transportFailure === undefined
      ) {
        resolveExited();
      } else {
        const error =
          transportFailure ??
          new Error(
            `worker server lifetime closed without completed release (code=${nativeExitCode}, signal=${nativeSignalCode})`,
          );
        rejectExited(error);
        if (!commandCloseEmitted && !launchFailed) nativeEmit('error', error);
      }
      return false;
    }
    if (event === 'error') {
      const [error] = args;
      transportFailure =
        error instanceof Error ? error : new Error('worker server lifetime failed');
      rejectStopped(transportFailure);
      rejectReleased(transportFailure);
    }
    return nativeEmit(event, ...args);
  };
  proc.on('error', () => undefined);
  proc.on('disconnect', () => record('lifetime-ipc-disconnect'));
  proc.on('message', (input: unknown) => {
    const result = lifetimeMessageSchema.safeParse(input);
    if (!result.success) {
      transportFailure = new Error('worker server lifetime sent an invalid message');
      rejectStopped(transportFailure);
      rejectReleased(transportFailure);
      nativeEmit('error', transportFailure);
      return;
    }
    const message = result.data;
    let detail: WorkerServerLifetimeEvent['detail'];
    switch (message.type) {
      case 'started':
        detail = { pid: message.pid };
        break;
      case 'command-exit':
      case 'command-close':
        detail = { code: message.code, signal: message.signal };
        break;
      case 'command-error':
        detail = { name: message.error.name };
        break;
      case 'launch-error':
        detail = { message: message.message };
        break;
      case 'stopped':
      case 'released':
        detail = { failed: message.error !== null };
        break;
      default:
        message satisfies never;
    }
    record(`message:${message.type}`, detail);
    switch (message.type) {
      case 'started':
        commandPid = message.pid ?? undefined;
        return;
      case 'command-exit':
        commandStatus = { code: message.code, signal: message.signal };
        if (!commandExitEmitted) {
          commandExitEmitted = true;
          nativeEmit('exit', message.code, message.signal);
        }
        return;
      case 'command-close':
        commandStatus = { code: message.code, signal: message.signal };
        if (!commandCloseEmitted) {
          commandCloseEmitted = true;
          nativeEmit('close', message.code, message.signal);
        }
        return;
      case 'command-error':
        commandStatus = message.status;
        nativeEmit('error', Object.assign(new Error(message.error.message), message.error));
        return;
      case 'launch-error':
        launchFailed = true;
        nativeEmit('error', new Error(message.message));
        return;
      case 'stopped':
        if (message.error === null) resolveStopped();
        else rejectStopped(new Error(message.error));
        return;
      case 'released':
        if (message.error === null) {
          releaseCompleted = true;
          resolveReleased();
        } else rejectReleased(new Error(message.error));
        return;
      default:
        message satisfies never;
    }
  });
  const sendToOwner = (type: OwnerControl) => {
    if (!proc.connected) {
      record(`owner-control-unavailable:${type}`);
      return;
    }
    record(`owner-control:${type}`);
    proc.send({ type }, (error) => {
      if (error === null) return;
      if (type !== 'release') {
        rejectStopped(error);
      } else if ('code' in error && error.code === 'EPIPE') {
        releasePipeError ??= error;
      } else {
        rejectReleased(error);
      }
    });
  };
  lifetimes.set(proc, {
    sendToOwner,
    history: () => history.slice(),
    stopped,
    released,
    releasePipeError: () => releasePipeError,
    exited,
    ownerExited: () => nativeExitCode !== null || nativeSignalCode !== null,
    commandPid: () => commandPid,
    stopCapMs,
  });
  return proc as WorkerServerProcess;
}

export function workerServerCommandPid(proc: WorkerServerProcess): number | undefined {
  return lifetimeOf(proc).commandPid();
}

export function workerServerLifetimeHistory(
  proc: WorkerServerProcess,
): readonly WorkerServerLifetimeEvent[] {
  return lifetimeOf(proc).history();
}

export function stopWorkerServer(proc: WorkerServerProcess, timeoutMs: number): Promise<void> {
  return endWorkerServer(proc, timeoutMs, 'stop');
}

export function crashWorkerServer(proc: WorkerServerProcess, timeoutMs: number): Promise<void> {
  return endWorkerServer(proc, timeoutMs, 'crash');
}

export function disownWorkerSandbox(proc: WorkerServerProcess): void {
  lifetimeOf(proc).sendToOwner('disown-sandbox');
}

async function endWorkerServer(
  proc: WorkerServerProcess,
  timeoutMs: number,
  control: 'stop' | 'crash',
): Promise<void> {
  const lifetime = lifetimeOf(proc);
  if (!(timeoutMs >= lifetime.stopCapMs)) {
    throw new RangeError(
      `a worker server stop bounded by ${timeoutMs}ms cannot observe an owner whose stop allowance was derived from a ${lifetime.stopCapMs}ms cap`,
    );
  }
  if (lifetime.ownerExited()) return lifetime.exited;
  lifetime.sendToOwner(control);
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([
      lifetime.stopped,
      new Promise<never>((_, reject) => {
        timer = setTimeout(
          () => reject(new Error(`worker server lifetime stop exceeded ${timeoutMs}ms`)),
          timeoutMs,
        );
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

export async function completeWorkerServerRelease(
  proc: WorkerServerProcess,
  cleanup: () => void | Promise<void> = () => undefined,
): Promise<void> {
  await runTeardownPhases(cleanup, async () => {
    const lifetime = lifetimeOf(proc);
    lifetime.sendToOwner('release');
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([
        runTeardownPhases(
          () => lifetime.released,
          () => lifetime.exited,
        ),
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => {
            if (proc.connected) proc.disconnect();
            reject(
              new Error(`worker server lifetime release exceeded ${lifetime.stopCapMs}ms`, {
                cause: lifetime.releasePipeError(),
              }),
            );
          }, lifetime.stopCapMs);
        }),
      ]);
    } finally {
      clearTimeout(timer);
    }
  });
}
