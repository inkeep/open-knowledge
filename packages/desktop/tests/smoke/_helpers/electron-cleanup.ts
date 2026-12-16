import type { ChildProcess } from 'node:child_process';
import { spawn } from 'node:child_process';
import { type Dirent, existsSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { brainStateFoldersDir } from '@inkeep/openknowledge-core/brain-discovery';
import {
  assessLockHolder,
  type RetireOutcome,
  retireLocalServer,
  toProcessLockMetadata,
  verdictHoldsLock,
} from '@inkeep/openknowledge-server';
import type { ElectronApplication } from '@playwright/test';

export interface TaskkillOutcome {
  status: number | null;
  signal: NodeJS.Signals | null;
  stdout: string;
  stderr: string;
  error?: Error;
  timedOut: boolean;
}

export interface CloseAppBoundedOpts {
  gracefulMs?: number;
  postKillReapMs?: number;
  kill?: (pid: number, signal: NodeJS.Signals | string) => void;
  taskkill?: (pid: number) => Promise<TaskkillOutcome>;
  platform?: NodeJS.Platform;
}

const POST_KILL_REAP_MS = 2_000;
const TASKKILL_TIMEOUT_MS = 5_000;
const KILL_ATTEMPTS = 2;

export function taskkillTree(pid: number): Promise<TaskkillOutcome> {
  return new Promise<TaskkillOutcome>((resolve) => {
    let child: ChildProcess;
    try {
      child = spawn('taskkill', ['/pid', String(pid), '/T', '/F'], { windowsHide: true });
    } catch (error) {
      resolve({
        status: null,
        signal: null,
        stdout: '',
        stderr: '',
        error: error instanceof Error ? error : new Error(String(error)),
        timedOut: false,
      });
      return;
    }
    let stdout = '';
    let stderr = '';
    child.stdout?.on('data', (chunk: Buffer) => {
      stdout += chunk.toString('utf8');
    });
    child.stderr?.on('data', (chunk: Buffer) => {
      stderr += chunk.toString('utf8');
    });
    let settled = false;
    const settle = (outcome: Omit<TaskkillOutcome, 'stdout' | 'stderr'>) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve({ ...outcome, stdout, stderr });
    };
    const timer = setTimeout(() => {
      child.kill('SIGKILL');
      settle({ status: null, signal: null, timedOut: true });
    }, TASKKILL_TIMEOUT_MS);
    timer.unref();
    child.once('error', (error: Error) =>
      settle({ status: null, signal: null, error, timedOut: false }),
    );
    child.once('close', (status: number | null, signal: NodeJS.Signals | null) =>
      settle({ status, signal, timedOut: false }),
    );
  });
}

const closedAt = new WeakMap<ChildProcess, number>();
const watched = new WeakSet<ChildProcess>();
const incomplete = new WeakMap<ChildProcess, AppCleanupIncompleteError>();

function watchForClose(proc: ChildProcess): void {
  if (watched.has(proc)) return;
  watched.add(proc);
  proc.once('close', () => {
    closedAt.set(proc, Date.now());
  });
  if (closedBeforeFirstSight(proc)) closedAt.set(proc, Date.now());
}

export function captureAppProcess(app: ElectronApplication): ChildProcess {
  const proc = app.process();
  watchForClose(proc);
  return proc;
}

const LOCK_SEARCH_DEPTH = 3;
export const DETACHED_SERVER_RELEASE_BOUND_MS = 15_000;
const APP_CLOSE_AFTER_SERVER_RELEASE_BOUND_MS = DETACHED_SERVER_RELEASE_BOUND_MS;
const DETACHED_SERVER_POLL_INTERVAL_MS = 100;

export interface ServerLockRecord {
  lockPath: string;
  pid: number | undefined;
}

type LockRead =
  | { kind: 'absent' }
  | { kind: 'unreadable' }
  | { kind: 'foreign' }
  | { kind: 'gone' }
  | { kind: 'names'; pid: number };

function readLock(lockPath: string): LockRead {
  let text: string;
  try {
    text = readFileSync(lockPath, 'utf8');
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    return code === 'ENOENT' || code === 'ENOTDIR' ? { kind: 'absent' } : { kind: 'unreadable' };
  }
  let lock: unknown;
  try {
    lock = JSON.parse(text);
  } catch {
    return { kind: 'unreadable' };
  }
  const pid =
    typeof lock === 'object' && lock !== null ? (lock as { pid?: unknown }).pid : undefined;
  if (typeof pid !== 'number' || !Number.isInteger(pid) || pid <= 1) return { kind: 'foreign' };
  const identity = toProcessLockMetadata({ ...(lock as { pid: number }), pid });
  return verdictHoldsLock(assessLockHolder(identity).verdict)
    ? { kind: 'names', pid }
    : { kind: 'gone' };
}

function subdirectories(dir: string): Dirent[] {
  try {
    return readdirSync(dir, { withFileTypes: true, encoding: 'utf8' }).filter((entry) =>
      entry.isDirectory(),
    );
  } catch {
    return [];
  }
}

function collectServerLock(dir: string, out: Map<string, ServerLockRecord>): void {
  const lockPath = join(dir, '.openknowledge', 'local', 'server.lock');
  const lock = readLock(lockPath);
  if (lock.kind === 'names') out.set(lockPath, { lockPath, pid: lock.pid });
  if (lock.kind === 'unreadable') out.set(lockPath, { lockPath, pid: undefined });
}

function collectServerLocks(dir: string, depth: number, out: Map<string, ServerLockRecord>): void {
  for (const entry of subdirectories(dir)) {
    if (entry.name === '.openknowledge') {
      collectServerLock(dir, out);
      const states = brainStateFoldersDir(dir);
      for (const state of subdirectories(states)) collectServerLock(join(states, state.name), out);
    } else if (depth > 0) collectServerLocks(join(dir, entry.name), depth - 1, out);
  }
}

function probeFindsProcess(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'EPERM';
  }
}

function stillPending(record: ServerLockRecord): ServerLockRecord[] {
  const lock = readLock(record.lockPath);
  if (lock.kind === 'gone' || (lock.kind === 'absent' && record.pid === undefined)) return [];
  if (lock.kind === 'names' && record.pid !== undefined && lock.pid !== record.pid) return [];
  const pid = record.pid === undefined && lock.kind === 'names' ? lock.pid : record.pid;
  if (pid === undefined) return [record];
  return probeFindsProcess(pid) ? [{ lockPath: record.lockPath, pid }] : [];
}

function readLockAddress(lockPath: string): { port: number; url?: string; pid?: number } | null {
  let lock: unknown;
  try {
    lock = JSON.parse(readFileSync(lockPath, 'utf8'));
  } catch {
    return null;
  }
  if (typeof lock !== 'object' || lock === null) return null;
  const { port, url, pid } = lock as { port?: unknown; url?: unknown; pid?: unknown };
  if (typeof port !== 'number') return null;
  if (
    typeof pid === 'number' &&
    !verdictHoldsLock(assessLockHolder(toProcessLockMetadata({ ...lock, pid })).verdict)
  )
    return null;
  return {
    port,
    ...(typeof url === 'string' ? { url } : {}),
    ...(typeof pid === 'number' ? { pid } : {}),
  };
}

function askServerToRetire(lockPath: string, deadlineAt: number): Promise<RetireOutcome> {
  return retireLocalServer(
    dirname(lockPath),
    {
      readLock: () => readLockAddress(lockPath),
      readFile: (path) => (existsSync(path) ? readFileSync(path, 'utf8') : null),
      removeFile: (path) => rmSync(path, { force: true }),
      fetch: (url, init) =>
        fetch(url, { ...init, signal: AbortSignal.timeout(Math.max(1, deadlineAt - Date.now())) }),
      sleep: (ms) => new Promise<void>((resolve) => setTimeout(resolve, ms)),
      now: Date.now,
    },
    { timeoutMs: 0 },
  );
}

type RetireRecord = { readonly outcome: RetireOutcome } | { readonly failure: string };

async function recordRetire(lockPath: string, deadlineAt: number): Promise<RetireRecord> {
  try {
    return { outcome: await askServerToRetire(lockPath, deadlineAt) };
  } catch (error) {
    return { failure: error instanceof Error ? error.message : String(error) };
  }
}

function describeRetire(record: RetireRecord | undefined): string {
  if (record === undefined) return 'no stop request was sent';
  if ('failure' in record) return `its stop request failed: ${record.failure}`;
  const { outcome } = record;
  if (outcome.kind === 'refused') return `its stop request was refused: ${outcome.message}`;
  if (outcome.kind === 'timeout') return 'it accepted a stop request';
  return `its stop request found it ${outcome.kind}`;
}

export async function reapDetachedServers(
  dirs: readonly string[],
  opts: { boundMs?: number } = {},
): Promise<ServerLockRecord[]> {
  const boundMs = opts.boundMs ?? DETACHED_SERVER_RELEASE_BOUND_MS;
  const locks = new Map<string, ServerLockRecord>();
  for (const dir of dirs) collectServerLocks(dir, LOCK_SEARCH_DEPTH, locks);
  const deadline = Date.now() + boundMs;
  let pending = [...locks.values()].flatMap(stillPending);
  const retireRecords = new Map<string, RetireRecord>();
  const retiring = Promise.all(
    pending.map(async ({ lockPath }) => {
      retireRecords.set(lockPath, await recordRetire(lockPath, deadline));
    }),
  );
  while (pending.length > 0 && Date.now() < deadline) {
    await new Promise<void>((resolve) => setTimeout(resolve, DETACHED_SERVER_POLL_INTERVAL_MS));
    pending = pending.flatMap(stillPending);
  }
  await retiring;
  for (const { lockPath, pid } of pending) {
    const retire = describeRetire(retireRecords.get(lockPath));
    if (pid === undefined) {
      console.warn(
        `[smoke-test] ${lockPath} still exists with no readable pid after ${boundMs}ms (${retire}); nothing was signalled`,
      );
      continue;
    }
    console.warn(
      `[smoke-test] server pid ${pid} still holds ${lockPath} after ${boundMs}ms (${retire}); not signalling a process this teardown did not spawn`,
    );
  }
  return pending;
}

function openStdioCount(proc: ChildProcess): number {
  const slots = Array.isArray(proc.stdio) ? proc.stdio : [];
  let open = 0;
  for (const slot of slots) {
    if (slot === null || slot === undefined) continue;
    if (slot.destroyed) continue;
    open += 1;
  }
  return open;
}

function hasExited(proc: ChildProcess): boolean {
  return proc.exitCode !== null || proc.signalCode !== null;
}

function closedBeforeFirstSight(proc: ChildProcess): boolean {
  return hasExited(proc) && openStdioCount(proc) === 0;
}

function hasClosed(proc: ChildProcess): boolean {
  return closedAt.has(proc);
}

function usablePid(proc: ChildProcess): number | undefined {
  const pid = proc.pid;
  if (typeof pid !== 'number' || !Number.isInteger(pid) || pid <= 0) return undefined;
  return pid;
}

function waitForClose(proc: ChildProcess, timeoutMs: number): Promise<void> {
  return new Promise<void>((resolve) => {
    if (hasClosed(proc)) {
      resolve();
      return;
    }
    let done = false;
    const finish = () => {
      if (done) return;
      done = true;
      proc.off('close', onClose);
      clearTimeout(timer);
      resolve();
    };
    const onClose = () => finish();
    const timer = setTimeout(finish, timeoutMs);
    timer.unref();
    proc.on('close', onClose);
  });
}

export type KillAttempt = { elapsedMs: number } & (
  | { lever: 'taskkill'; outcome: TaskkillOutcome }
  | { lever: 'group-kill'; thrown: unknown }
  | { lever: 'no-pid' }
  | { lever: 'leader-exited' }
);

async function escalate(proc: ChildProcess, opts: CloseAppBoundedOpts): Promise<KillAttempt> {
  const startedAt = Date.now();
  const pid = usablePid(proc);
  if (pid === undefined) return { lever: 'no-pid', elapsedMs: Date.now() - startedAt };
  if (hasExited(proc)) return { lever: 'leader-exited', elapsedMs: Date.now() - startedAt };
  if ((opts.platform ?? process.platform) === 'win32') {
    const outcome = await (opts.taskkill ?? taskkillTree)(pid);
    return { lever: 'taskkill', outcome, elapsedMs: Date.now() - startedAt };
  }
  const killFn = opts.kill ?? process.kill.bind(process);
  try {
    killFn(-pid, 'SIGKILL');
    return { lever: 'group-kill', thrown: undefined, elapsedMs: Date.now() - startedAt };
  } catch (thrown) {
    return { lever: 'group-kill', thrown, elapsedMs: Date.now() - startedAt };
  }
}

function quote(text: string): string {
  const trimmed = text.trim();
  return trimmed.length === 0 ? 'none' : JSON.stringify(trimmed);
}

function describeAttempt(attempt: KillAttempt, slot: number): string {
  const label = `attempt ${slot + 1} after ${attempt.elapsedMs}ms`;
  if (attempt.lever === 'no-pid') return `${label}: no usable pid, no kill lever available`;
  if (attempt.lever === 'leader-exited') {
    return `${label}: nothing signalled because the launched process had already exited`;
  }
  if (attempt.lever === 'group-kill') {
    const thrown = attempt.thrown;
    if (thrown === undefined) return `${label}: kill(-pid, SIGKILL) sent`;
    const detail = thrown instanceof Error ? thrown.message : String(thrown);
    return `${label}: kill(-pid, SIGKILL) threw ${detail}`;
  }
  const { status, signal, error, stdout, stderr, timedOut } = attempt.outcome;
  return `${label}: taskkill /T /F status=${String(status)} signal=${signal ?? 'none'} timedOut=${timedOut} error=${
    error === undefined ? 'none' : error.message
  } stdout=${quote(stdout)} stderr=${quote(stderr)}`;
}

export class AppCleanupIncompleteError extends Error {
  readonly pid: number | undefined;
  readonly exitCode: number | null;
  readonly signalCode: NodeJS.Signals | null;
  readonly openStdioStreams: number;
  readonly gracefulWaitMs: number;
  readonly attempts: readonly KillAttempt[];

  constructor(proc: ChildProcess, attempts: readonly KillAttempt[], gracefulWaitMs: number) {
    const openStdioStreams = openStdioCount(proc);
    const header = [
      `closeAppBounded could not establish close for pid ${proc.pid ?? 'unknown'}`,
      `exitCode=${String(proc.exitCode)}`,
      `signalCode=${proc.signalCode ?? 'none'}`,
      `openStdioStreams=${openStdioStreams}`,
      `gracefulWaitMs=${gracefulWaitMs}`,
    ].join(' ');
    super([header, ...attempts.map(describeAttempt)].join('\n  '));
    this.name = 'AppCleanupIncompleteError';
    this.pid = proc.pid;
    this.exitCode = proc.exitCode;
    this.signalCode = proc.signalCode;
    this.openStdioStreams = openStdioStreams;
    this.gracefulWaitMs = gracefulWaitMs;
    this.attempts = attempts;
  }
}

export async function closeAppBounded(
  proc: ChildProcess | null,
  opts: CloseAppBoundedOpts = {},
): Promise<void> {
  if (proc === null) return;

  watchForClose(proc);
  if (hasClosed(proc)) return;
  const prior = incomplete.get(proc);
  if (prior !== undefined) throw prior;

  const gracefulMs = opts.gracefulMs ?? 5_000;
  const reapMs = opts.postKillReapMs ?? POST_KILL_REAP_MS;

  const gracefulStartedAt = Date.now();
  await waitForClose(proc, gracefulMs);
  const gracefulWaitMs = Date.now() - gracefulStartedAt;
  if (hasClosed(proc)) return;

  const escalationDeadline = Date.now() + KILL_ATTEMPTS * (TASKKILL_TIMEOUT_MS + reapMs);
  const attempts: KillAttempt[] = [];
  for (let round = 0; round < KILL_ATTEMPTS; round += 1) {
    const attempt = await escalate(proc, opts);
    attempts.push(attempt);
    if (hasClosed(proc)) return;
    if (attempt.lever === 'no-pid') break;
    const remainingMs = escalationDeadline - Date.now();
    if (remainingMs <= 0) break;
    await waitForClose(proc, Math.min(reapMs, remainingMs));
    if (hasClosed(proc)) return;
  }

  const failure = new AppCleanupIncompleteError(proc, attempts, gracefulWaitMs);
  incomplete.set(proc, failure);
  throw failure;
}

export async function closeAppsThenAwaitServerRelease(
  procs: readonly ChildProcess[],
  cleanupDirs: readonly string[],
  opts: CloseAppBoundedOpts & {
    gracefulMs: number;
    serverReleaseWindowMs?: number;
    releaseDetachedHosts?: () => Promise<void>;
  },
): Promise<{
  unclosed: Error[];
  survivors: ServerLockRecord[];
  closedAfterServerRelease: { pid: number; waitedMs: number }[];
}> {
  const { serverReleaseWindowMs, releaseDetachedHosts, ...closeOpts } = opts;
  const failedFirstClose: { proc: ChildProcess; failure: Error }[] = [];
  for (const proc of procs) {
    try {
      await closeAppBounded(proc, closeOpts);
    } catch (error) {
      failedFirstClose.push({
        proc,
        failure: error instanceof Error ? error : new Error(String(error)),
      });
    }
  }
  const survivors = await reapDetachedServers(
    cleanupDirs,
    serverReleaseWindowMs === undefined ? {} : { boundMs: serverReleaseWindowMs },
  );
  if (failedFirstClose.length > 0) await releaseDetachedHosts?.();
  const releasedAt = Date.now();
  const closeDeadline =
    releasedAt +
    (survivors.length > 0
      ? (opts.postKillReapMs ?? POST_KILL_REAP_MS)
      : APP_CLOSE_AFTER_SERVER_RELEASE_BOUND_MS);
  const unclosed: Error[] = [];
  const closedAfterServerRelease: { pid: number; waitedMs: number }[] = [];
  for (const { proc, failure } of failedFirstClose) {
    await waitForClose(proc, Math.max(0, closeDeadline - Date.now()));
    const closedAtMs = closedAt.get(proc);
    if (closedAtMs !== undefined) {
      if (proc.pid !== undefined) {
        closedAfterServerRelease.push({
          pid: proc.pid,
          waitedMs: Math.max(0, closedAtMs - releasedAt),
        });
      }
    } else {
      unclosed.push(failure);
    }
  }
  return { unclosed, survivors, closedAfterServerRelease };
}

export function cleanupIncompleteReport(
  unclosed: readonly Error[],
  survivors: readonly ServerLockRecord[],
): string | undefined {
  if (unclosed.length === 0 && survivors.length === 0) return undefined;
  return [
    ...unclosed.map((error) => error.message),
    ...survivors.map(({ lockPath, pid }) =>
      pid === undefined
        ? `${lockPath} still existed with no readable pid when the release window ended; nothing was signalled`
        : `server pid ${pid} still held ${lockPath} when the release window ended; it was not signalled`,
    ),
  ].join('\n\n');
}
