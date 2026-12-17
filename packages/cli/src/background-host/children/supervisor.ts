import { type ChildProcess, spawn as nodeSpawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { closeSync, existsSync, mkdirSync, readFileSync, realpathSync, rmSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { inspect } from 'node:util';
import {
  type CloudConversionNotice,
  cloudMoveMessage,
  DEFAULT_SERVER_HOST,
  DESKTOP_PRODUCTS,
  type DesktopProductName,
  desktopChannelLabel,
  findStartErrorMarker,
  LOCAL_IMPORT_PROGRESS_STALE_MS,
  OK_CHANNEL_ENV,
  parseLocalImportProgress,
  resolveDesktopProductName,
  sliceLastSpawnAttempt,
} from '@inkeep/openknowledge-core';
import {
  importProgressPath,
  localBrainDirectory,
} from '@inkeep/openknowledge-core/brain-discovery';
import { desktopOwner } from '@inkeep/openknowledge-core/constants/product';
import { type KeepaliveHandle, startKeepalive } from '@inkeep/openknowledge-core/keepalive';
import { isSafePathSegment } from '@inkeep/openknowledge-core/resource-ids';
import {
  type BrainServerHolder,
  type BrainServerReady,
  type BrainServerStartFailure,
  backgroundHostPaths,
  brainSpawnErrorLogPath,
  DRAINED_STOP_GRACE_MS,
  type HolderStopFailure,
  type HostProcess,
  hostChildArg,
  type LocalStartFailure,
  localStateRootFor,
  type MenuServingState,
  openSpawnErrorLog,
  RETIRE_ANSWER_WAIT_MS,
  SERVER_STOP_GRACE_MS,
  SPAWN_STARTUP_DEADLINE_MS,
  SPAWN_WAIT_EXTENSION_FACTOR,
  STOP_RETIRE_WAIT_MS,
  type StartBrainServerProgress,
} from '@inkeep/openknowledge-core/server';
import { resolveGitDir } from '@inkeep/openknowledge-core/shadow-repo-layout';
import type { BrainLockHold } from '@inkeep/openknowledge-daemon';
import type { ImportedLocalBrain } from '@inkeep/openknowledge-local-brain';
import {
  ATTACH_PROBE_ROUTE,
  assessLockHolder,
  enrichedSpawnEnv,
  isProcessAlive,
  lockBaseUrl,
  prepareSpawnBrainLogsDir,
  type RetireOutcome,
  readProcessLockDetailed,
  readServerLock,
  retireLocalServer,
  retireSecretPath,
  type ServerLockMetadata,
  withHiddenWindowsConsole,
} from '@inkeep/openknowledge-server/cli-support';
import { localFolderSyncRefusal } from '../../brain/local-folder-sync.ts';
import { endProcessAdvice } from '../../commands/end-process-advice.ts';
import { folderServerLaunch } from '../../commands/server-process.ts';
import { BRAIN_KEEPALIVE_TTL_MS } from '../../constants.ts';
import {
  BRAIN_CONVERTED_ERROR_NAME,
  BRAIN_STILL_IMPORTING_ERROR_NAME,
  CHILD_START_ERROR_NAME,
} from '../../mcp/brain/brain-error-names.ts';
import { LocalBrainStartRefusedError } from '../../mcp/brain/start-refused-error.ts';
import { LocalBrainStartTimedOutError } from '../../mcp/brain/start-timed-out-error.ts';
import type { BrainServerRegistry } from '../registry/host-registry.ts';
import {
  CHILD_STOPPED,
  type ChildEvent,
  type ChildHolder,
  type ChildLifecycle,
  childExitKind,
  childOwner,
  childReason,
  childUrl,
  crashPauseLeft,
  holderPid,
  type SpawnedServer,
  spawnedServer,
  stepChild,
} from './child-serving-state.ts';
import {
  type FolderSystem,
  type ProtectedFolder,
  protectedFolderOf,
  withFolderPermissionNotice,
} from './protected-folder.ts';

const GIT_OPERATION_MARKERS = [
  'MERGE_HEAD',
  'CHERRY_PICK_HEAD',
  'REVERT_HEAD',
  'rebase-merge',
  'rebase-apply',
  'index.lock',
];

export function gitOperationInProgress(brainRoot: string): boolean {
  const gitDir = resolveGitDir(brainRoot);
  return (
    gitDir !== null && GIT_OPERATION_MARKERS.some((marker) => existsSync(join(gitDir, marker)))
  );
}

type ServingState = Exclude<MenuServingState, 'idle'>;

export type RetireWait = { readonly timeoutMs?: number } | { readonly deadlineAt: number };

export function retireBrainServer(
  lockDir: string,
  wait: RetireWait,
  fetchImpl: typeof fetch = fetch,
  now: () => number = Date.now,
): Promise<RetireOutcome> {
  const answerWaitMs = Math.min(
    RETIRE_ANSWER_WAIT_MS,
    'deadlineAt' in wait
      ? Math.max(0, wait.deadlineAt - now())
      : (wait.timeoutMs ?? RETIRE_ANSWER_WAIT_MS),
  );
  return retireLocalServer(
    lockDir,
    {
      readLock: readServerLock,
      readFile: (path) => {
        try {
          return readFileSync(path, 'utf8');
        } catch {
          return null;
        }
      },
      removeFile: (path) => rmSync(path, { force: true }),
      fetch: (url, init) =>
        fetchImpl(url, {
          ...init,
          signal: AbortSignal.timeout(answerWaitMs),
        }),
      sleep: (ms) => sleep(ms),
      now,
    },
    wait,
  );
}

export function canonicalLockDir(lockDir: string): string {
  const missing: string[] = [];
  let existing = resolve(lockDir);
  for (;;) {
    try {
      return join(realpathSync.native(existing), ...missing);
    } catch {
      const parent = dirname(existing);
      if (parent === existing) return resolve(lockDir);
      missing.unshift(basename(existing));
      existing = parent;
    }
  }
}

export const START_CANCELED: unique symbol = Symbol('start-canceled');
const POLL_MS = 100;
const FIRST_IMPORT_QUIET_READS = Math.ceil(LOCAL_IMPORT_PROGRESS_STALE_MS / POLL_MS);
const ATTACH_PROBE_TIMEOUT_MS = 500;
const FOREIGN_PROBE_ATTEMPTS = 3;
const FOREIGN_PROBE_RETRY_MS = 500;
const STDERR_TAIL_CHARS = 8_192;

function positiveMs(
  env: Readonly<Record<string, string | undefined>>,
  name: string,
  warn: (message: string) => void,
): number | undefined {
  const raw = env[name];
  if (raw === undefined || raw.trim() === '') return undefined;
  const value = Number(raw);
  if (Number.isSafeInteger(value) && value > 0) return value;
  warn(`ignoring malformed ${name}; expected a positive integer count of milliseconds`);
  return undefined;
}

export function startWaitOverrides(
  env: Readonly<Record<string, string | undefined>>,
  warn: (message: string) => void,
): {
  readonly startupDeadlineMs?: number;
  readonly readyTimeoutMs?: number;
} {
  const startupDeadlineMs = positiveMs(env, 'OK_SPAWN_STARTUP_TIMEOUT_MS', warn);
  const readyTimeoutMs = positiveMs(env, 'OK_SPAWN_BIND_TIMEOUT_MS', warn);
  return {
    ...(startupDeadlineMs === undefined ? {} : { startupDeadlineMs }),
    ...(readyTimeoutMs === undefined ? {} : { readyTimeoutMs }),
  };
}

interface BrainChildStatus {
  readonly lockDir: string;
  readonly projectId?: string;
  readonly alias: string;
  readonly kind: 'folder';
  readonly serving: ServingState;
  readonly owner: 'spawned' | 'adopted' | null;
  readonly url?: string;
  readonly reason?: string;
  readonly startFailure?: LocalStartFailure;
}

export class OtherChannelHolderError extends Error {
  readonly channel: string;
  constructor(alias: string, channel: string) {
    super(
      `\`${alias}\` is open in another OpenKnowledge channel (${channel}). Quit that app or stop its server, then retry.`,
    );
    this.name = 'OtherChannelHolderError';
    this.channel = channel;
  }
}

export class ChildCrashLoopError extends Error {
  constructor(alias: string, retryInMs: number, folder: ProtectedFolder | null) {
    const minutes = Math.max(1, Math.ceil(retryInMs / 60_000));
    super(
      withFolderPermissionNotice(
        `\`${alias}\` stopped unexpectedly several times in a row, so OpenKnowledge paused it. It can start again in about ${minutes} minute${minutes === 1 ? '' : 's'}.`,
        folder,
      ),
    );
    this.name = 'ChildCrashLoopError';
  }
}

class ChildStartError extends Error {
  constructor(alias: string, detail: string) {
    super(`\`${alias}\` could not be started: ${detail}`);
    this.name = CHILD_START_ERROR_NAME;
  }
}

class BrainConvertedError extends Error {
  constructor(alias: string, conversion: CloudConversionNotice) {
    super(cloudMoveMessage(`\`${alias}\``, conversion));
    this.name = BRAIN_CONVERTED_ERROR_NAME;
  }
}

class BrainStillImportingError extends Error {
  constructor(alias: string) {
    super(`${alias} is still importing`);
    this.name = BRAIN_STILL_IMPORTING_ERROR_NAME;
  }
}

type Spawn = (
  file: string,
  args: readonly string[],
  options: Parameters<typeof nodeSpawn>[2],
) => ChildProcess;

export type HolderStopResult =
  | { readonly kind: 'stopped' }
  | { readonly kind: 'refused'; readonly failure: HolderStopFailure; readonly message: string };

export interface SupervisorOptions {
  readonly cliEntry: string;
  readonly sqliteNativeRoot?: string;
  readonly channel: DesktopProductName;
  readonly runtimeVersion: string;
  readonly protocolVersion: number;
  readonly execPath?: string;
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly startupDeadlineMs?: number;
  readonly readyTimeoutMs?: number;
  readonly spawn?: Spawn;
  readonly now?: () => number;
  readonly fetch?: typeof fetch;
  readonly log?: (message: string) => void;
  readonly warn?: (message: string) => void;
  readonly registry?: BrainServerRegistry;
  readonly onServingChange?: () => void;
  readonly onFirstImportChange?: () => void;
  readonly waitBetweenImportReads?: (ms: number) => Promise<void>;
  readonly onKeepaliveReleased?: (brainId: string) => void;
  readonly stopHolder: (lockDir: string) => Promise<HolderStopResult>;
  readonly home?: string;
  readonly protectedFolderSystem?: FolderSystem;
  readonly authorityRegistryPath?: string;
}

export interface ServerStartOptions {
  readonly initialName?: string;
  readonly reactShellDistDir?: string;
  readonly terminalAuthAvailable?: boolean;
  readonly devPageOrigin?: string;
  readonly traceparent?: string;
  readonly reimportMissingDatabase?: boolean;
}

export interface BrainServerTargetSpec {
  readonly kind: 'folder';
  readonly brainRoot: string;
  readonly lockDir: string;
  readonly alias: string;
  readonly brainId?: string;
}

export interface BrainStartRequest {
  readonly target: BrainServerTargetSpec;
  readonly options?: ServerStartOptions;
  readonly restart?: boolean;
  readonly stopHolder?: BrainServerHolder;
}

export type BrainStartResult =
  | Pick<BrainServerReady, 'kind' | 'outcome' | 'lockDir' | 'projectId' | 'server'>
  | { readonly kind: 'failed'; readonly failure: BrainServerStartFailure };

export type ImportProgressListener = (progress: StartBrainServerProgress) => void;

type AttemptResult =
  | Extract<BrainStartResult, { kind: 'ready' }>
  | {
      readonly kind: 'failed';
      readonly failure: BrainServerStartFailure;
      readonly agentError: Error;
    };

export type ChildStopOutcome =
  | (RetireOutcome & { readonly signalled?: boolean; readonly wait?: never })
  | {
      readonly kind: 'refused';
      readonly reason: 'not-asked';
      readonly message: string;
      readonly wait: 'git';
      readonly signalled?: never;
    };

export interface BrainHoldOff {
  includeFolder(lockDir: string): void;
  release(): void;
}

export type BrainHold =
  | { readonly kind: 'held'; readonly release: () => void }
  | {
      readonly kind: 'not-stopped';
      readonly cause: 'git-operation' | null;
      readonly message: string;
    };

export type AgentFolderOpen =
  | (Pick<BrainServerReady, 'kind' | 'outcome'> & { readonly projectId: string | null })
  | { readonly kind: 'importing' }
  | { readonly kind: 'failed'; readonly failure: BrainServerStartFailure };

type AgentOpen = AttemptResult | { readonly kind: 'importing'; readonly alias: string };

export interface BrainSupervisor {
  startFolder(brain: ImportedLocalBrain): Promise<string>;
  openFolderForAgent(
    target: Extract<BrainServerTargetSpec, { readonly kind: 'folder' }>,
    options?: Pick<ServerStartOptions, 'initialName'>,
  ): Promise<AgentFolderOpen>;
  startBrain(
    request: BrainStartRequest,
    signal?: AbortSignal,
    onImportProgress?: ImportProgressListener,
  ): Promise<BrainStartResult>;
  touch(brainId: string): void;
  status(): readonly BrainChildStatus[];
  restart(key: string): void;
  stop(key: string): Promise<ChildStopOutcome>;
  holdOff(brainId: string): BrainHoldOff | undefined;
  heldOff(brainId: string): boolean;
  stopAndHold(
    brainId: string,
    target: BrainServerTargetSpec | undefined,
    take: () => BrainLockHold,
  ): Promise<BrainHold>;
  stopAll(): Promise<void>;
  close(): void;
  processes(): readonly HostProcess[];
}

interface Attempt {
  attemptFile?: string;
  canceled: boolean;
  waiters: number;
  readonly pastAgentBound: PromiseWithResolvers<number>;
  importing: StartBrainServerProgress | undefined;
  readonly importWatchers: Set<ImportProgressListener>;
  readonly stops: NotStopped[];
}

function sameProgress(
  before: StartBrainServerProgress | undefined,
  after: StartBrainServerProgress,
): boolean {
  return (
    before !== undefined &&
    before.phase === after.phase &&
    before.done === after.done &&
    before.total === after.total
  );
}

interface PendingStart {
  readonly attempt: Attempt;
  readonly result: Promise<AttemptResult>;
}

interface ChildRecord {
  readonly lockDir: string;
  readonly kind: 'folder';
  readonly cwd: string;
  readonly brainRoot: string;
  brainId?: string;
  alias: string;
  lifecycle: ChildLifecycle;
  startFailure?: LocalStartFailure;
  stopping: boolean;
  keepalive?: KeepaliveHandle;
  keepaliveTimer?: ReturnType<typeof setTimeout>;
  starting?: PendingStart;
  stopInFlight?: Promise<StopRun>;
  unsettledAdoption?: number;
}

type LiveLock = { readonly lock: ServerLockMetadata; readonly url: string };

type ProbeOutcome = 'answered' | 'timeout' | 'error' | 'closed';

function probeAttach(url: string, timeoutMs: number): Promise<ProbeOutcome> {
  return new Promise((done) => {
    let settled = false;
    const socket = new WebSocket(`${url.replace(/^http/, 'ws')}${ATTACH_PROBE_ROUTE}`);
    const settle = (outcome: ProbeOutcome) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      socket.close();
      done(outcome);
    };
    const timer = setTimeout(() => settle('timeout'), timeoutMs);
    socket.addEventListener('open', () => settle('answered'));
    socket.addEventListener('error', () => settle('error'));
    socket.addEventListener('close', () => settle('closed'));
  });
}

function stopRequestEnded(outcome: RetireOutcome): string {
  return `the stop request ended ${outcome.kind}${outcome.kind === 'refused' ? ` (${outcome.reason})` : ''}`;
}

type NotStopped = Extract<BrainHold, { kind: 'not-stopped' }>;

interface NotedStop {
  readonly brainId: string | undefined;
  readonly lockDir: string;
  readonly notStopped: NotStopped;
}

interface DeleteReservation {
  lockDir: string | undefined;
  readonly stops: NotedStop[];
}

interface StopRun {
  readonly outcome: ChildStopOutcome;
  readonly stops: readonly NotStopped[];
}

function notStoppedBy(stopped: ChildStopOutcome): NotStopped | undefined {
  switch (stopped.kind) {
    case 'not-running':
      return stopped.targetPid === undefined
        ? undefined
        : {
            kind: 'not-stopped',
            cause: null,
            message: 'The local brain went away without answering the stop request.',
          };
    case 'retired':
      return stopped.clean
        ? undefined
        : {
            kind: 'not-stopped',
            cause: null,
            message: `The local brain could not save everything before stopping (${stopped.phaseErrors.join(', ') || 'unknown'}).`,
          };
    case 'timeout':
      return { kind: 'not-stopped', cause: null, message: 'The local brain did not stop in time.' };
    case 'refused':
      return {
        kind: 'not-stopped',
        cause: stopped.wait === 'git' ? 'git-operation' : null,
        message: stopped.message,
      };
    default:
      return stopped satisfies never;
  }
}

function describeHolderIdentity(lock: ServerLockMetadata): string {
  const assessed = assessLockHolder(lock, { useRecentProcessStart: true });
  return assessed.verdict === 'unverified' ? `unverified (${assessed.cause})` : assessed.verdict;
}

function lockOwnUrl(lock: ServerLockMetadata): string | null {
  return lockBaseUrl({ port: 0, url: lock.url });
}

function serverFacts(live: LiveLock): BrainServerReady['server'] {
  const origin = new URL(live.url).origin;
  return {
    pid: live.lock.pid,
    port: live.lock.port,
    url: lockOwnUrl(live.lock),
    apiOrigin: origin,
    collabUrl: `${origin.replace(/^http/, 'ws')}/collab`,
    startedAt: live.lock.startedAt,
    kind: live.lock.kind ?? null,
    channel: live.lock.channel ?? null,
    capabilities: live.lock.capabilities ?? null,
    runtimeVersion: live.lock.runtimeVersion ?? null,
    protocolVersion: live.lock.protocolVersion ?? null,
  };
}

function errorCode(error: unknown): string | null {
  return typeof error === 'object' &&
    error !== null &&
    'code' in error &&
    typeof error.code === 'string'
    ? error.code
    : null;
}

function readImportRecord(progressPath: string): string | null | undefined {
  try {
    return readFileSync(progressPath, 'utf8');
  } catch (error) {
    const code = errorCode(error);
    return code === 'ENOENT' || code === 'ENOTDIR' ? null : undefined;
  }
}

function readChildImport(
  progressPath: string,
  brainId: string,
  pid: number | undefined,
): { readonly raw: string; readonly progress: StartBrainServerProgress } | null {
  const raw = readImportRecord(progressPath);
  if (typeof raw !== 'string') return null;
  const record = parseLocalImportProgress(raw);
  return record !== null && record.pid === pid
    ? {
        raw,
        progress: {
          projectId: brainId,
          phase: record.phase,
          done: record.done,
          total: record.total,
        },
      }
    : null;
}

function readAttemptOutput(path: string): string | null {
  try {
    const attempt = sliceLastSpawnAttempt(readFileSync(path, 'utf8')).trim();
    if (attempt.length === 0) return null;
    return attempt.length > STDERR_TAIL_CHARS ? `…${attempt.slice(-STDERR_TAIL_CHARS)}` : attempt;
  } catch {
    return null;
  }
}

export function createBrainSupervisor(options: SupervisorOptions): BrainSupervisor {
  const spawn: Spawn =
    options.spawn ??
    ((file, args, opts) => nodeSpawn(file, [...args], withHiddenWindowsConsole(opts ?? {})));
  const now = options.now ?? Date.now;
  const log = options.log ?? (() => undefined);
  const warn = options.warn ?? log;
  const requestedStartupMs = options.startupDeadlineMs ?? SPAWN_STARTUP_DEADLINE_MS;
  const readyTimeoutMs = options.readyTimeoutMs ?? requestedStartupMs * SPAWN_WAIT_EXTENSION_FACTOR;
  const readyReads = Math.ceil(readyTimeoutMs / POLL_MS);
  const startupReads = Math.min(Math.ceil(requestedStartupMs / POLL_MS), readyReads);
  const records = new Map<string, ChildRecord>();
  const byBrainId = new Map<string, string>();
  const deletingBrains = new Map<string, DeleteReservation>();
  const isHeldOff = (entry: ChildRecord, brainId: string | undefined) =>
    (brainId !== undefined && deletingBrains.has(brainId)) ||
    (entry.brainId !== undefined && deletingBrains.has(entry.brainId)) ||
    [...deletingBrains.values()].some((held) => held.lockDir === entry.lockDir);
  const noteStops = (entry: ChildRecord, stops: readonly NotStopped[]) => {
    for (const held of deletingBrains.values())
      for (const notStopped of stops)
        held.stops.push({ brainId: entry.brainId, lockDir: entry.lockDir, notStopped });
  };
  const paths = backgroundHostPaths(DESKTOP_PRODUCTS[options.channel], options.home);
  const owner = desktopOwner(options.channel);
  const folderSystem = options.protectedFolderSystem ?? {
    platform: process.platform,
    userHome: homedir(),
  };
  const protectedFolder = (entry: ChildRecord) => protectedFolderOf(entry.cwd, folderSystem);
  const reported = new Map<string, string>();
  const reportServing = (entry: ChildRecord) => {
    const shown = JSON.stringify([
      entry.lifecycle.serving.kind,
      entry.startFailure?.kind,
      entry.startFailure?.message,
    ]);
    if (reported.get(entry.lockDir) === shown) return;
    reported.set(entry.lockDir, shown);
    options.onServingChange?.();
  };
  const move = (entry: ChildRecord, event: ChildEvent) => {
    entry.lifecycle = stepChild(entry.lifecycle, event);
  };
  let closed = false;
  const waitBetweenImportReads = options.waitBetweenImportReads ?? ((ms: number) => sleep(ms));
  const watchFirstImportEnd = async (child: ChildProcess, progressPath: string, shown: string) => {
    let last = shown;
    let readsShowingNothingNew = 0;
    while (!closed && child.exitCode === null && child.signalCode === null) {
      const raw = readImportRecord(progressPath);
      if (typeof raw === 'string' && raw !== last) {
        last = raw;
        readsShowingNothingNew = 0;
      } else readsShowingNothingNew += 1;
      if (raw === null || readsShowingNothingNew >= FIRST_IMPORT_QUIET_READS) {
        options.onFirstImportChange?.();
        return;
      }
      await waitBetweenImportReads(POLL_MS);
    }
  };

  const find = (key: string) => records.get(key) ?? records.get(byBrainId.get(key) ?? '');

  const rememberBrain = (entry: ChildRecord, brainId: string | undefined) => {
    if (entry.brainId !== undefined && byBrainId.get(entry.brainId) === entry.lockDir)
      byBrainId.delete(entry.brainId);
    if (brainId === undefined) delete entry.brainId;
    else {
      entry.brainId = brainId;
      byBrainId.set(brainId, entry.lockDir);
    }
  };

  const record = (target: BrainServerTargetSpec): ChildRecord => {
    const lockDir = canonicalLockDir(target.lockDir);
    const existing = records.get(lockDir);
    const entry: ChildRecord = existing ?? {
      lockDir,
      kind: 'folder',
      cwd: target.brainRoot,
      brainRoot: target.brainRoot,
      alias: target.alias,
      lifecycle: CHILD_STOPPED,
      stopping: false,
    };
    if (!existing) records.set(lockDir, entry);
    if (entry.lifecycle.serving.kind !== 'running' && !entry.starting)
      rememberBrain(entry, target.brainId);
    return entry;
  };

  const liveLock = (lockDir: string): LiveLock | undefined => {
    const lock = readServerLock(lockDir);
    if (!lock || lock.draining === true || !isProcessAlive(lock.pid)) return undefined;
    const url = lockBaseUrl(lock, { fallbackHost: DEFAULT_SERVER_HOST });
    return url === null ? undefined : { lock, url };
  };

  const retire = async (entry: ChildRecord, timeoutMs: number, stops: NotStopped[] | undefined) => {
    const outcome = await retireBrainServer(
      entry.lockDir,
      { timeoutMs },
      options.fetch ?? fetch,
      now,
    );
    const notStopped = notStoppedBy(outcome);
    if (notStopped !== undefined) stops?.push(notStopped);
    return outcome;
  };

  const clearKeepalive = (entry: ChildRecord) => {
    if (entry.keepaliveTimer) clearTimeout(entry.keepaliveTimer);
    entry.keepaliveTimer = undefined;
    entry.keepalive?.close();
    entry.keepalive = undefined;
  };

  const releaseKeepalive = (entry: ChildRecord) => {
    clearKeepalive(entry);
    if (entry.brainId !== undefined) options.onKeepaliveReleased?.(entry.brainId);
  };

  const adopted = (live: LiveLock): ChildHolder => ({
    kind: 'adopted',
    pid: live.lock.pid,
    startedAt: live.lock.startedAt,
  });

  const markRunning = (
    entry: ChildRecord,
    live: LiveLock,
    holder: ChildHolder,
    outcome: 'started' | 'reused' | 'replaced',
  ): AttemptResult => {
    if (entry.stopping) return stoppingNow(entry);
    const before = entry.lifecycle.serving;
    const newlyAdopted =
      holder.kind === 'adopted' &&
      (before.kind !== 'running' ||
        before.holder.kind !== 'adopted' ||
        before.holder.pid !== holder.pid);
    if (childUrl(before) !== live.url || newlyAdopted) clearKeepalive(entry);
    if (holder.kind === 'adopted' && (newlyAdopted || entry.unsettledAdoption === holder.pid))
      entry.unsettledAdoption =
        options.registry?.adopt(holder.pid) === 'unsettled' ? holder.pid : undefined;
    move(entry, { kind: 'ready', holder, url: live.url });
    return ready(entry, live, outcome);
  };

  const markStopped = (entry: ChildRecord) => move(entry, { kind: 'released' });

  const adoptedHolderExited = (lockDir: string, pid: number): boolean => {
    const read = readProcessLockDetailed({ lockName: 'server', lockDir });
    switch (read.status) {
      case 'absent':
      case 'stale':
        return true;
      case 'live':
        return read.lock.pid !== pid;
      case 'incompatible':
        return !isProcessAlive(pid);
    }
  };

  const adoptedHolderGone = (entry: ChildRecord): boolean => {
    const serving = entry.lifecycle.serving;
    return (
      serving.kind === 'running' &&
      serving.holder.kind === 'adopted' &&
      adoptedHolderExited(entry.lockDir, serving.holder.pid)
    );
  };

  const settled = (entry: ChildRecord) => !entry.stopping && entry.starting === undefined;

  const recordAdoptedHolderGone = (entry: ChildRecord) => {
    const serving = entry.lifecycle.serving;
    if (serving.kind !== 'running' || serving.holder.kind !== 'adopted') return;
    log(
      `${entry.alias}'s server (pid ${serving.holder.pid}), which this background process did not start, is no longer running`,
    );
    releaseKeepalive(entry);
    move(entry, { kind: 'holder-gone' });
    reportServing(entry);
  };

  const recordExit = (
    entry: ChildRecord,
    code: number | null,
    signal: NodeJS.Signals | null = null,
    beforeReady = false,
  ) => {
    const heldPid = spawnedServer(entry.lifecycle.serving)?.child.pid;
    const live = beforeReady ? undefined : liveLock(entry.lockDir);
    const superseded =
      live !== undefined &&
      heldPid !== undefined &&
      (live.lock.pid !== heldPid || live.url !== childUrl(entry.lifecycle.serving));
    const exit = childExitKind({ stopping: entry.stopping, superseded, beforeReady, code, signal });
    if (beforeReady || exit === 'stopping' || exit === 'superseded') clearKeepalive(entry);
    else releaseKeepalive(entry);
    markStopped(entry);
    const how = signal ?? (code === null ? 'launch failed' : `code ${code}`);
    switch (exit) {
      case 'stopping':
        return;
      case 'superseded':
        log(`${entry.alias} exited (${how}) after another live holder took its lock`);
        return;
      case 'clean':
        log(`${entry.alias} exited`);
        return;
      case 'folder-gone':
        log(`${entry.alias} stopped because its folder is gone`);
        return;
      case 'failed':
        move(entry, { kind: 'failed', how, at: now() });
        log(`${entry.alias} exited unexpectedly (${how}); ${entry.lifecycle.serving.kind}`);
        return;
      default: {
        const unhandled: never = exit;
        throw new Error(`unhandled child exit kind: ${String(unhandled)}`);
      }
    }
  };

  const ready = (
    entry: ChildRecord,
    live: LiveLock,
    outcome: 'started' | 'reused' | 'replaced',
  ): AttemptResult => {
    rememberBrain(entry, live.lock.brainId);
    return {
      kind: 'ready',
      outcome,
      lockDir: entry.lockDir,
      projectId: live.lock.brainId ?? null,
      server: serverFacts(live),
    };
  };

  const failed = (failure: BrainServerStartFailure, agentError: Error): AttemptResult => ({
    kind: 'failed',
    failure,
    agentError,
  });

  const left = (entry: ChildRecord): AttemptResult =>
    failed(
      { kind: 'canceled', message: `Opening ${entry.alias} was canceled.` },
      new ChildStartError(entry.alias, 'its start was canceled'),
    );

  const interruption = (entry: ChildRecord, attempt: Attempt): AttemptResult | undefined =>
    attempt.canceled ? left(entry) : entry.stopping ? stoppingNow(entry) : undefined;

  const otherChannel = (
    entry: ChildRecord,
    lock: ServerLockMetadata,
  ): AttemptResult | undefined => {
    if (lock.channel === owner) return undefined;
    if (!lock.channel) {
      const message = `The server holding ${entry.alias} has no recorded channel. Close it before opening this brain.`;
      return failed(
        { kind: 'project-open-refused', message },
        new ChildStartError(entry.alias, message),
      );
    }
    return failed(
      {
        kind: 'other-channel-holder',
        message: `${desktopChannelLabel(lock.channel)} is serving this brain (pid ${lock.pid}). Only one OpenKnowledge app can edit a brain at a time.`,
        holderPid: lock.pid,
        holderChannel: lock.channel,
        holderKind: lock.kind ?? null,
        selfChannel: owner,
      },
      new OtherChannelHolderError(entry.alias, lock.channel),
    );
  };

  const olderServerStopping = (entry: ChildRecord, holderPid: number): AttemptResult => {
    move(entry, { kind: 'holder-stopping', reason: 'an older server is still shutting down' });
    return failed(
      {
        kind: 'older-server-stopping',
        message: `An older server for ${entry.alias} is still shutting down. Try again shortly.`,
        holderPid,
      },
      new ChildStartError(entry.alias, 'an older server is still shutting down; try again shortly'),
    );
  };

  const stoppingNow = (entry: ChildRecord): AttemptResult =>
    failed(
      {
        kind: 'older-server-stopping',
        message: `${entry.alias}'s server is stopping. Try again shortly.`,
        holderPid: holderPid(entry.lifecycle.serving) ?? null,
      },
      new ChildStartError(entry.alias, 'it is stopping; try again shortly'),
    );

  const detachOwnChild = (entry: ChildRecord, pid: number) => {
    const held = spawnedServer(entry.lifecycle.serving)?.child;
    if (held?.pid !== pid) return undefined;
    markStopped(entry);
    return held;
  };

  const holderStopRefused = (
    lock: ServerLockMetadata,
    failure: HolderStopFailure,
    message: string,
  ): AttemptResult => ({
    kind: 'failed',
    failure: {
      kind: 'holder-stop-refused',
      message,
      holder: {
        pid: lock.pid,
        kind: lock.kind ?? null,
        channel: lock.channel ?? null,
        otherChannel: lock.channel !== undefined && lock.channel !== owner,
      },
      failure,
    },
    agentError: new Error(message),
  });

  const holderGone = (lockDir: string, pid: number): boolean => {
    const lock = readServerLock(lockDir);
    return !lock || lock.pid !== pid || !isProcessAlive(pid);
  };

  const waitForHolderExit = async (lockDir: string, pid: number): Promise<boolean> => {
    const deadline = now() + SERVER_STOP_GRACE_MS;
    for (;;) {
      if (holderGone(lockDir, pid)) return true;
      if (now() >= deadline) return false;
      await sleep(POLL_MS);
    }
  };

  const retireForReplacement = async (
    entry: ChildRecord,
    lock: ServerLockMetadata,
    stops: NotStopped[],
  ): Promise<'gone' | 'refused' | AttemptResult> => {
    log(`retiring older server for ${entry.alias} (pid ${lock.pid})`);
    clearKeepalive(entry);
    const outcome = await retire(entry, STOP_RETIRE_WAIT_MS, stops);
    if (outcome.kind === 'retired' || outcome.kind === 'not-running') return 'gone';
    if (outcome.kind === 'refused') {
      log(`could not retire older server for ${entry.alias}: refused; attaching`);
      return 'refused';
    }
    if (holderGone(entry.lockDir, lock.pid)) return 'gone';
    log(`older server for ${entry.alias} (pid ${lock.pid}) is still shutting down`);
    return olderServerStopping(entry, lock.pid);
  };

  const reuse = (entry: ChildRecord, live: LiveLock): AttemptResult => {
    const server = spawnedServer(entry.lifecycle.serving);
    const owned =
      server !== undefined &&
      server.child.pid === live.lock.pid &&
      server.child.exitCode === null &&
      server.child.signalCode === null;
    return markRunning(entry, live, owned ? { kind: 'spawned', server } : adopted(live), 'reused');
  };

  const sendSignal = (
    entry: ChildRecord,
    child: ChildProcess,
    signal: 'SIGTERM' | 'SIGKILL',
    because: string,
    servingStops: NotStopped[] | undefined,
  ) => {
    const delivered = child.kill(signal);
    log(
      `${delivered ? 'sent' : 'could not send'} ${signal} to ${entry.alias}'s server (pid ${child.pid}) because ${because}`,
    );
    servingStops?.push({
      kind: 'not-stopped',
      cause: null,
      message: `The local brain's server was sent a signal (${signal}) because ${because}.`,
    });
  };

  const endChild = async (
    entry: ChildRecord,
    child: ChildProcess,
    because: string,
    servingStops?: NotStopped[],
  ) => {
    if (child.exitCode !== null || child.signalCode !== null) return;
    const exited = new Promise<void>((done) => child.once('exit', () => done()));
    sendSignal(entry, child, 'SIGTERM', because, servingStops);
    const graceful = await Promise.race([
      exited.then(() => true),
      sleep(SERVER_STOP_GRACE_MS, false),
    ]);
    if (!graceful) {
      sendSignal(
        entry,
        child,
        'SIGKILL',
        `it had not exited ${SERVER_STOP_GRACE_MS} ms after SIGTERM`,
        servingStops,
      );
      await exited;
    }
  };

  const stopTheHolder = async (
    entry: ChildRecord,
    expected: BrainServerHolder,
    stops: NotStopped[],
  ): Promise<AttemptResult | undefined> => {
    const lock = readServerLock(entry.lockDir);
    if (!lock || !isProcessAlive(lock.pid)) return undefined;
    if (lock.pid !== expected.pid || (lock.channel ?? null) !== expected.channel)
      return failed(
        {
          kind: 'holder-changed',
          message: `The server holding ${entry.alias} changed after you chose to stop it, so it was not stopped.`,
        },
        new ChildStartError(entry.alias, 'the server holding it changed'),
      );
    clearKeepalive(entry);
    detachOwnChild(entry, lock.pid);
    stops.push({
      kind: 'not-stopped',
      cause: null,
      message: `The local brain's server (pid ${lock.pid}) was stopped by force because a start of the brain was asked to stop the server holding it.`,
    });
    const stopped = await options.stopHolder(entry.lockDir);
    if (stopped.kind === 'refused')
      return holderStopRefused(lock, stopped.failure, stopped.message);
    if (await waitForHolderExit(entry.lockDir, lock.pid)) return undefined;
    return holderStopRefused(
      lock,
      'still-stopping',
      `The server holding ${entry.alias} (pid ${lock.pid}) accepted the stop and is still shutting down.`,
    );
  };

  const restartServing = async (
    entry: ChildRecord,
    stops: NotStopped[],
  ): Promise<AttemptResult | undefined> => {
    const live = liveLock(entry.lockDir);
    if (!live) return undefined;
    const refusal = otherChannel(entry, live.lock);
    if (refusal) return refusal;
    clearKeepalive(entry);
    const held = detachOwnChild(entry, live.lock.pid);
    const outcome = await retire(entry, STOP_RETIRE_WAIT_MS, stops);
    if (held && held.exitCode === null && held.signalCode === null) {
      await endChild(entry, held, `it was restarting and ${stopRequestEnded(outcome)}`, stops);
      return undefined;
    }
    if (outcome.kind === 'retired' || outcome.kind === 'not-running') return undefined;
    if (outcome.kind === 'refused')
      return holderStopRefused(live.lock, outcome.reason, outcome.message);
    if (holderGone(entry.lockDir, live.lock.pid)) return undefined;
    return olderServerStopping(entry, live.lock.pid);
  };

  const noteImport = (attempt: Attempt, progress: StartBrainServerProgress | undefined) => {
    const before = attempt.importing;
    attempt.importing = progress;
    if (progress === undefined || sameProgress(before, progress)) return;
    for (const watcher of attempt.importWatchers) watcher(progress);
  };

  const spawnAndWait = async (
    entry: ChildRecord,
    request: BrainStartRequest,
    attempt: Attempt,
    outcome: 'started' | 'replaced',
  ): Promise<AttemptResult> => {
    clearKeepalive(entry);
    const spawnLog = brainSpawnErrorLogPath(entry.cwd, options.home);
    let stderr: number;
    try {
      await prepareSpawnBrainLogsDir(entry.cwd, {
        ...(options.home === undefined ? {} : { home: options.home }),
        ...(options.authorityRegistryPath === undefined
          ? {}
          : { authorityRegistryPath: options.authorityRegistryPath }),
      });
      const afterPrepare = interruption(entry, attempt);
      if (afterPrepare) return afterPrepare;
      stderr = openSpawnErrorLog(spawnLog, process.pid);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      log(`${entry.alias} diagnostics log could not be prepared: ${message}`);
      return failed(
        {
          kind: 'spawn-error',
          message: `${entry.alias}'s server could not be started: its diagnostics log could not be prepared (${message}).`,
          code: errorCode(error),
        },
        new ChildStartError(entry.alias, `it could not be launched (${message})`),
      );
    }
    const execPath = options.execPath ?? process.execPath;
    const startOptions = request.options ?? {};
    const env = {
      ...enrichedSpawnEnv(process.platform, options.env ?? process.env),
      [OK_CHANNEL_ENV]: options.channel,
      OK_LOCK_KIND: 'interactive',
      ...(options.sqliteNativeRoot === undefined
        ? {}
        : { OK_SQLITE_NATIVE_ROOT: options.sqliteNativeRoot }),
      ...(startOptions.traceparent === undefined
        ? {}
        : { OK_STARTUP_TRACEPARENT: startOptions.traceparent }),
    };
    let child: ChildProcess;
    try {
      if (request.target.brainId === undefined) {
        mkdirSync(paths.runDir, { recursive: true, mode: 0o700 });
        attempt.attemptFile = join(paths.runDir, `import-attempt-${randomUUID()}`);
      }
      const launch = folderServerLaunch(entry.cwd);
      child = spawn(
        execPath,
        [
          '--max-old-space-size=16384',
          options.cliEntry,
          'start',
          hostChildArg(process.pid),
          ...(attempt.attemptFile === undefined
            ? []
            : [`--import-attempt-file=${attempt.attemptFile}`]),
          ...(startOptions.initialName === undefined
            ? []
            : [`--initial-name=${JSON.stringify(startOptions.initialName)}`]),
          ...(startOptions.reactShellDistDir === undefined
            ? []
            : ['--react-shell-dist-dir', startOptions.reactShellDistDir]),
          ...(startOptions.terminalAuthAvailable === true ? ['--terminal-auth'] : []),
          ...(startOptions.devPageOrigin === undefined
            ? []
            : ['--dev-page-origin', startOptions.devPageOrigin]),
          ...(startOptions.reimportMissingDatabase === true ? ['--reimport'] : []),
          launch.argument,
        ],
        {
          cwd: launch.cwd,
          env,
          detached: true,
          stdio: ['ignore', 'ignore', stderr],
          windowsHide: true,
        },
      );
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      log(`${entry.alias} server process error: ${message}`);
      recordExit(entry, null, null, true);
      return failed(
        {
          kind: 'spawn-error',
          message: `${entry.alias}'s server could not be launched (${message}).`,
          code: errorCode(error),
        },
        new ChildStartError(entry.alias, `it could not be launched (${message})`),
      );
    } finally {
      closeSync(stderr);
    }
    const spawnedAt = now();
    const server: SpawnedServer = { child, startedAt: new Date(spawnedAt).toISOString() };
    move(entry, { kind: 'spawned', server });
    reportServing(entry);
    let exited: { code: number | null; signal: NodeJS.Signals | null } | undefined;
    let launchError: Error | undefined;
    const pid = child.pid;
    if (pid !== undefined) {
      options.registry?.add(pid, 'project-server', {
        alias: entry.alias,
        root: entry.brainRoot ?? null,
        lockDir: entry.lockDir,
      });
      child.once('exit', () => options.registry?.remove(pid));
    }
    child.once('exit', (code, signal) => {
      exited = { code, signal };
      const serving = entry.lifecycle.serving;
      if (serving.kind === 'running' && spawnedServer(serving) === server)
        recordExit(entry, code, signal);
      reportServing(entry);
    });
    child.on('error', (error) => {
      log(`${entry.alias} server process error: ${error.message}`);
      if (child.pid === undefined) launchError = error;
    });
    child.unref();
    const product = DESKTOP_PRODUCTS[resolveDesktopProductName(env, execPath)];
    const stateRoot = localStateRootFor(
      entry.cwd,
      env,
      log,
      backgroundHostPaths(product, options.home).stateRoot,
    );
    const pathFor = (brainId: string) =>
      importProgressPath(localBrainDirectory(stateRoot, brainId));
    const importSource = (brainId: string) => ({ projectId: brainId, path: pathFor(brainId) });
    let source =
      request.target.brainId === undefined ? undefined : importSource(request.target.brainId);
    let sighted = false;
    let lastShown: string | undefined;
    let readsShowingNothingNew = 0;
    let deadline = startupReads;
    let extended = false;
    for (let reads = 0; ; reads += 1) {
      if (source === undefined && attempt.attemptFile !== undefined) {
        const published = readImportRecord(attempt.attemptFile);
        if (typeof published === 'string' && isSafePathSegment(published))
          source = importSource(published);
      }
      const lock = readServerLock(entry.lockDir);
      const live = liveLock(entry.lockDir);
      if (live && live.lock.pid === child.pid) {
        log(`${entry.alias} ready ${now() - spawnedAt} ms after spawn (pid ${child.pid})`);
        const result = markRunning(entry, live, { kind: 'spawned', server }, outcome);
        const livePath =
          result.kind === 'ready' &&
          result.projectId !== null &&
          isSafePathSegment(result.projectId)
            ? pathFor(result.projectId)
            : undefined;
        const shown = livePath === undefined ? null : readImportRecord(livePath);
        if (
          livePath !== undefined &&
          (shown === undefined ||
            (shown !== null && parseLocalImportProgress(shown)?.pid === child.pid))
        )
          void watchFirstImportEnd(child, livePath, shown ?? '');
        return result;
      }
      if (launchError) {
        markStopped(entry);
        recordExit(entry, null, null, true);
        return failed(
          {
            kind: 'spawn-error',
            message: `${entry.alias}'s server could not be launched (${launchError.message}).`,
            code: errorCode(launchError),
          },
          new ChildStartError(entry.alias, `it could not be launched (${launchError.message})`),
        );
      }
      if (attempt.canceled) {
        markStopped(entry);
        await endChild(entry, child, 'its start was cancelled');
        return left(entry);
      }
      if (exited && entry.stopping) {
        recordExit(entry, exited.code, exited.signal, true);
        return stoppingNow(entry);
      }
      if (exited) {
        const holder =
          lock !== null && lock.pid !== child.pid && isProcessAlive(lock.pid) ? lock : null;
        if (holder !== null && holder.draining !== true) {
          if (live && live.lock.pid === holder.pid) {
            markStopped(entry);
            return adoptForeign(entry, live);
          }
        } else {
          markStopped(entry);
          return exitedBeforeReady(entry, pid ?? null, exited, spawnLog, now() - spawnedAt);
        }
      }
      const shown =
        source === undefined ? null : readChildImport(source.path, source.projectId, child.pid);
      if (shown !== null && shown.raw !== lastShown) {
        lastShown = shown.raw;
        readsShowingNothingNew = 0;
      } else readsShowingNothingNew += 1;
      const progress =
        shown !== null && readsShowingNothingNew < FIRST_IMPORT_QUIET_READS
          ? shown.progress
          : undefined;
      noteImport(attempt, progress);
      if (progress !== undefined && !sighted) {
        sighted = true;
        options.onFirstImportChange?.();
      }
      if (progress !== undefined) deadline = Math.max(deadline, reads + startupReads);
      if (reads >= deadline) {
        const childStarting = exited === undefined;
        const holderStarting = lock !== null && lock.draining !== true && isProcessAlive(lock.pid);
        if (!extended && readyReads > startupReads && (childStarting || holderStarting)) {
          extended = true;
          deadline = Math.max(deadline, readyReads);
          log(
            `${entry.alias} still starting after ${reads * POLL_MS} ms counted in reads (${now() - spawnedAt} ms since spawn); waiting up to ${readyTimeoutMs} ms`,
          );
        } else {
          const waitedMs = now() - spawnedAt;
          await endChild(entry, child, `it did not become ready within ${waitedMs} ms`);
          markStopped(entry);
          log(
            `${entry.alias} did not become ready within ${reads * POLL_MS} ms counted in reads (${waitedMs} ms since spawn)`,
          );
          const folder = protectedFolder(entry);
          return failed(
            {
              kind: 'start-timeout',
              message: withFolderPermissionNotice(
                `${entry.alias}'s server did not become ready within ${Math.round(waitedMs / 1000)} seconds.`,
                folder,
              ),
              pid: pid ?? null,
              exited: !childStarting,
              exitCode: exited?.code ?? null,
              exitSignal: exited?.signal ?? null,
              stderrTail: readAttemptOutput(spawnLog),
              waitedMs,
            },
            new LocalBrainStartTimedOutError(
              entry.alias,
              withFolderPermissionNotice('it did not become ready in time', folder),
            ),
          );
        }
      }
      if (reads >= readyReads && reads < deadline) attempt.pastAgentBound.resolve(spawnedAt);
      await waitBetweenImportReads(POLL_MS);
    }
  };

  const adoptForeign = async (entry: ChildRecord, live: LiveLock): Promise<AttemptResult> => {
    const refusal = otherChannel(entry, live.lock);
    if (refusal) {
      markStopped(entry);
      return refusal;
    }
    const identity = describeHolderIdentity(live.lock);
    const outcomes: ProbeOutcome[] = [];
    for (let attempt = 1; attempt <= FOREIGN_PROBE_ATTEMPTS; attempt++) {
      const outcome = await probeAttach(live.url, ATTACH_PROBE_TIMEOUT_MS);
      if (outcome === 'answered') {
        const result = markRunning(entry, live, adopted(live), 'reused');
        if (result.kind === 'ready')
          log(`adopted ${entry.alias} (pid ${live.lock.pid}) after its own start found it running`);
        return result;
      }
      outcomes.push(outcome);
      if (attempt < FOREIGN_PROBE_ATTEMPTS) await sleep(FOREIGN_PROBE_RETRY_MS);
    }
    markStopped(entry);
    log(
      `${entry.alias}'s server lock is held by pid ${live.lock.pid}, which did not answer at ${live.url} (probes: ${outcomes.join(', ')}; holder identity before probing: ${identity}; lock started ${live.lock.startedAt}; runtime ${live.lock.runtimeVersion ?? 'unrecorded'})`,
    );
    return failed(
      {
        kind: 'stale-lock-holder',
        message: `Another process (pid ${live.lock.pid}) holds this brain's server lock but did not answer on port ${live.lock.port}.`,
        holderPid: live.lock.pid,
        holderPort: live.lock.port,
        holderChannel: live.lock.channel ?? null,
      },
      new ChildStartError(
        entry.alias,
        `its server lock is held by pid ${live.lock.pid}, which did not answer on port ${live.lock.port}; if it is stuck, end it and retry. ${endProcessAdvice(live.lock.pid)}`,
      ),
    );
  };

  const exitedBeforeReady = (
    entry: ChildRecord,
    pid: number | null,
    exited: { readonly code: number | null; readonly signal: NodeJS.Signals | null },
    spawnLog: string,
    waitedMs: number,
  ): AttemptResult => {
    const output = readAttemptOutput(spawnLog);
    const marker = output === null ? null : findStartErrorMarker(output);
    if (marker?.kind === 'project-converted') {
      markStopped(entry);
      return failed(
        {
          kind: 'project-converted',
          message: cloudMoveMessage(entry.alias, marker.conversion),
          conversion: marker.conversion,
        },
        new BrainConvertedError(entry.alias, marker.conversion),
      );
    }
    log(`${entry.alias} could not start (code ${exited.code}); its output is in ${spawnLog}`);
    if (marker !== null) {
      markStopped(entry);
      const refusal: BrainServerStartFailure =
        marker.kind === 'project-database-missing'
          ? {
              kind: 'project-database-missing',
              message: `The brain database is missing: ${marker.databasePath}`,
              databasePath: marker.databasePath,
            }
          : { kind: marker.kind, message: marker.message };
      log(
        `${entry.alias} refused to start (${refusal.kind}), not counted toward the crash limit: ${refusal.message}`,
      );
      return failed(refusal, new LocalBrainStartRefusedError(entry.alias, refusal.message));
    }
    recordExit(entry, exited.code, exited.signal, true);
    const folder = protectedFolder(entry);
    return failed(
      {
        kind: 'start-timeout',
        message: withFolderPermissionNotice(
          `${entry.alias}'s server exited before it was ready (code ${exited.code}${exited.signal === null ? '' : `, signal ${exited.signal}`}).`,
          folder,
        ),
        pid,
        exited: true,
        exitCode: exited.code,
        exitSignal: exited.signal,
        stderrTail: output,
        waitedMs,
      },
      new ChildStartError(
        entry.alias,
        withFolderPermissionNotice(`it exited with code ${exited.code}`, folder),
      ),
    );
  };

  const settleLiveHolder = async (
    entry: ChildRecord,
    stops: NotStopped[],
  ): Promise<'none' | 'replaced' | AttemptResult> => {
    const lock = readServerLock(entry.lockDir);
    if (!lock || !isProcessAlive(lock.pid)) return 'none';
    const refusal = otherChannel(entry, lock);
    if (refusal) return refusal;
    if (lock.draining === true) {
      if (await waitForHolderExit(entry.lockDir, lock.pid)) return 'none';
      return olderServerStopping(entry, lock.pid);
    }
    const live = liveLock(entry.lockDir);
    if (!live) return 'none';
    const ownChild = spawnedServer(entry.lifecycle.serving)?.child;
    const ownLiveChild =
      ownChild?.pid === live.lock.pid && ownChild.exitCode === null && ownChild.signalCode === null;
    if (!ownLiveChild && (await probeAttach(live.url, ATTACH_PROBE_TIMEOUT_MS)) !== 'answered')
      return 'none';
    const current =
      live.lock.runtimeVersion === options.runtimeVersion &&
      (live.lock.protocolVersion === undefined ||
        live.lock.protocolVersion === options.protocolVersion);
    if (current || !existsSync(retireSecretPath(entry.lockDir))) {
      const owned = ownChild?.pid === live.lock.pid;
      const reused = reuse(entry, live);
      if (reused.kind === 'ready')
        log(
          `${owned ? 'continued' : 'adopted'} ${entry.alias} (pid ${live.lock.pid}${current ? '' : ', older build'})`,
        );
      return reused;
    }
    const retired = await retireForReplacement(entry, live.lock, stops);
    if (retired === 'gone') return 'replaced';
    if (retired === 'refused') {
      const still = liveLock(entry.lockDir);
      return still ? reuse(entry, still) : 'replaced';
    }
    return retired;
  };

  const runAttempt = async (
    entry: ChildRecord,
    request: BrainStartRequest,
    attempt: Attempt,
  ): Promise<AttemptResult> => {
    const beforeStart = interruption(entry, attempt);
    if (beforeStart) return beforeStart;
    if (entry.lifecycle.serving.kind === 'crashed') {
      const retryInMs = crashPauseLeft(entry.lifecycle.crashes, now());
      if (retryInMs > 0) {
        const folder = protectedFolder(entry);
        return failed(
          {
            kind: 'crash-loop',
            message: withFolderPermissionNotice(
              `${entry.alias}'s server stopped unexpectedly several times in a row, so OpenKnowledge paused it.`,
              folder,
            ),
            retryInMs,
          },
          new ChildCrashLoopError(entry.alias, retryInMs, folder),
        );
      }
      move(entry, { kind: 'pause-ended' });
    }
    if (request.stopHolder !== undefined) {
      const stopped = await stopTheHolder(entry, request.stopHolder, attempt.stops);
      if (stopped) return stopped;
    } else if (request.restart === true) {
      const restarted = await restartServing(entry, attempt.stops);
      if (restarted) return restarted;
    }
    const afterHolderAction = interruption(entry, attempt);
    if (afterHolderAction) return afterHolderAction;
    const current = entry.lifecycle.serving;
    if (current.kind === 'running' && current.holder.kind === 'spawned') {
      const live = liveLock(entry.lockDir);
      if (live?.url === current.url && live.lock.pid === current.holder.server.child.pid)
        return ready(entry, live, 'reused');
    }
    const holder = await settleLiveHolder(entry, attempt.stops);
    if (typeof holder !== 'string') return holder;
    const afterSettle = interruption(entry, attempt);
    if (afterSettle) return afterSettle;
    return spawnAndWait(entry, request, attempt, holder === 'replaced' ? 'replaced' : 'started');
  };

  const run = (entry: ChildRecord, request: BrainStartRequest): PendingStart => {
    const current = entry.starting;
    const exclusive = request.restart === true || request.stopHolder !== undefined;
    if (current && !exclusive && !current.attempt.canceled) return current;
    const attempt: Attempt = {
      canceled: false,
      waiters: 0,
      pastAgentBound: Promise.withResolvers<number>(),
      importing: undefined,
      importWatchers: new Set(),
      stops: [],
    };
    if (entry.startFailure !== undefined) {
      entry.startFailure = undefined;
      reportServing(entry);
    }
    const result: Promise<AttemptResult> = (async () => {
      if (current) await current.result.catch(() => undefined);
      try {
        return await runAttempt(entry, request, attempt);
      } finally {
        noteStops(entry, attempt.stops);
      }
    })()
      .then(
        (settled) => {
          if (
            settled.kind === 'failed' &&
            entry.starting?.result === result &&
            entry.lifecycle.serving.kind === 'stopped'
          ) {
            const { kind, message } = settled.failure;
            entry.startFailure = { kind, message };
            log(`${entry.alias} could not open (${kind}): ${message}`);
          }
          return settled;
        },
        (error: unknown) => {
          log(`${entry.alias} start attempt failed: ${inspect(error)}`);
          if (entry.starting?.result === result && entry.lifecycle.serving.kind === 'stopped')
            entry.startFailure = {
              kind: 'spawn-error',
              message: error instanceof Error ? error.message : String(error),
            };
          throw error;
        },
      )
      .finally(() => {
        if (entry.starting?.result === result) entry.starting = undefined;
        if (attempt.attemptFile !== undefined) {
          try {
            rmSync(attempt.attemptFile, { force: true });
          } catch (error) {
            log(`${entry.alias} could not remove ${attempt.attemptFile}: ${inspect(error)}`);
          }
        }
        reportServing(entry);
      });
    const pending = { attempt, result };
    entry.starting = pending;
    return pending;
  };

  const watchImport = (
    attempt: Attempt,
    onImportProgress: ImportProgressListener | undefined,
  ): (() => void) => {
    if (onImportProgress === undefined) return () => undefined;
    attempt.importWatchers.add(onImportProgress);
    if (attempt.importing !== undefined) onImportProgress(attempt.importing);
    return () => attempt.importWatchers.delete(onImportProgress);
  };

  const wait = (
    entry: ChildRecord,
    request: BrainStartRequest,
    signal?: AbortSignal,
    onImportProgress?: ImportProgressListener,
  ): Promise<AttemptResult> => {
    if (entry.stopping || isHeldOff(entry, request.target.brainId))
      return Promise.resolve(stoppingNow(entry));
    if (signal?.aborted) return Promise.resolve(left(entry));
    const message = localFolderSyncRefusal(entry.cwd, options.channel, paths, warn);
    if (message !== undefined) {
      return Promise.resolve(
        failed(
          { kind: 'project-open-refused', message },
          new ChildStartError(entry.alias, message),
        ),
      );
    }
    const expectedId = request.target.brainId;
    const { attempt, result: shared } = run(entry, request);
    const result = shared.then((settled) => {
      if (
        settled.kind === 'ready' &&
        expectedId !== undefined &&
        settled.projectId !== null &&
        settled.projectId !== expectedId
      ) {
        const message = `The folder ${entry.cwd} changed while it was opening. Try opening it again.`;
        log(
          `${entry.alias} refused a waiter for ${entry.cwd} expecting ${expectedId}: its server holds ${settled.projectId}`,
        );
        return failed(
          { kind: 'project-open-refused', message },
          new ChildStartError(
            entry.alias,
            'its folder changed while it was opening; try opening it again',
          ),
        );
      }
      return settled;
    });
    attempt.waiters += 1;
    const unwatch = watchImport(attempt, onImportProgress);
    if (signal === undefined) return result;
    return new Promise<AttemptResult>((resolve, reject) => {
      const leave = () => {
        unwatch();
        attempt.waiters -= 1;
        if (attempt.waiters === 0 && signal.reason === START_CANCELED) attempt.canceled = true;
        resolve(left(entry));
      };
      signal.addEventListener('abort', leave, { once: true });
      result.then(
        (value) => {
          signal.removeEventListener('abort', leave);
          resolve(value);
        },
        (error: unknown) => {
          signal.removeEventListener('abort', leave);
          reject(error);
        },
      );
    });
  };

  const openForAgent = async (
    target: BrainServerTargetSpec,
    startOptions?: ServerStartOptions,
  ): Promise<AgentOpen> => {
    const entry = record(target);
    const waited = wait(
      entry,
      startOptions === undefined ? { target } : { target, options: startOptions },
    );
    const bound = entry.starting?.attempt.pastAgentBound.promise;
    const result = await (bound === undefined
      ? waited
      : Promise.race([
          waited,
          bound.then((spawnedAt) => ({ kind: 'importing' as const, spawnedAt })),
        ]));
    if (result.kind !== 'importing') return result;
    log(
      `${entry.alias} still importing ${now() - result.spawnedAt} ms after spawn; told an agent's call to retry while the start goes on`,
    );
    return { kind: 'importing', alias: entry.alias };
  };

  const startForAgent = async (target: BrainServerTargetSpec): Promise<string> => {
    const result = await openForAgent(target);
    if (result.kind === 'importing') throw new BrainStillImportingError(result.alias);
    if (result.kind === 'failed') throw result.agentError;
    return result.server.apiOrigin;
  };

  const stopEntry = async (entry: ChildRecord): Promise<StopRun> => {
    if (entry.stopInFlight) return entry.stopInFlight;
    if (entry.brainRoot && gitOperationInProgress(entry.brainRoot)) {
      const refused: ChildStopOutcome = {
        kind: 'refused',
        reason: 'not-asked',
        message: 'A git operation is in progress in its folder.',
        wait: 'git',
      };
      const gitStop = notStoppedBy(refused);
      const stops = gitStop === undefined ? [] : [gitStop];
      noteStops(entry, stops);
      return { outcome: refused, stops };
    }
    const pendingStart = entry.starting?.result;
    const held = spawnedServer(entry.lifecycle.serving)?.child;
    const unownedPendingStart =
      pendingStart !== undefined &&
      (held === undefined || held.killed) &&
      childOwner(entry.lifecycle.serving) === null;
    const stops: NotStopped[] = [];
    const servingStops = entry.lifecycle.serving.kind === 'starting' ? undefined : stops;
    entry.stopping = true;
    const stopping = (async (): Promise<StopRun> => {
      try {
        releaseKeepalive(entry);
        if (unownedPendingStart) return { outcome: { kind: 'not-running' }, stops };
        const outcome = await retire(entry, STOP_RETIRE_WAIT_MS, servingStops);
        const childAlive = held?.exitCode === null && held.signalCode === null;
        let result: RetireOutcome & { readonly signalled?: boolean } = outcome;
        if (!childAlive && (outcome.kind === 'retired' || outcome.kind === 'not-running')) {
          markStopped(entry);
          reportServing(entry);
        } else if (held && held.exitCode === null && held.signalCode === null) {
          const exited = new Promise<boolean>((done) => held.once('exit', () => done(true)));
          const grace = outcome.kind === 'timeout' ? DRAINED_STOP_GRACE_MS : SERVER_STOP_GRACE_MS;
          const targeted =
            (outcome.kind === 'retired' || outcome.kind === 'not-running') &&
            outcome.targetPid !== undefined &&
            outcome.targetPid === held.pid;
          const ended = stopRequestEnded(outcome);
          let signalled = !targeted;
          if (signalled) sendSignal(entry, held, 'SIGTERM', ended, servingStops);
          const graceful = await Promise.race([exited, sleep(grace, false)]);
          if (!graceful && held.exitCode === null && held.signalCode === null) {
            sendSignal(
              entry,
              held,
              'SIGKILL',
              `${ended} and it had not exited ${grace} ms ${signalled ? 'after SIGTERM' : 'later'}`,
              servingStops,
            );
            signalled = true;
            await exited;
          }
          if (signalled) result = { ...outcome, signalled: true };
        }
        return { outcome: result, stops };
      } finally {
        await pendingStart?.catch(() => undefined);
        const settled = entry.lifecycle.serving.kind;
        if (settled === 'starting' || (unownedPendingStart && settled === 'stopped')) {
          markStopped(entry);
          reportServing(entry);
        }
        noteStops(entry, stops);
      }
    })();
    entry.stopInFlight = stopping;
    try {
      return await stopping;
    } finally {
      entry.stopping = false;
      if (entry.stopInFlight === stopping) entry.stopInFlight = undefined;
    }
  };

  return {
    startFolder(brain) {
      if (!brain.projectRoot || !brain.lockDir)
        return Promise.reject(new ChildStartError(brain.alias, 'its brain folder is unknown'));
      return startForAgent({
        kind: 'folder',
        brainRoot: brain.projectRoot,
        lockDir: brain.lockDir,
        alias: brain.alias,
        brainId: brain.projectId,
      });
    },
    async openFolderForAgent(target, startOptions) {
      const result = await openForAgent(target, startOptions);
      switch (result.kind) {
        case 'ready':
          return { kind: 'ready', outcome: result.outcome, projectId: result.projectId };
        case 'importing':
          return { kind: 'importing' };
        case 'failed':
          return { kind: 'failed', failure: result.failure };
      }
    },
    async startBrain(request, signal, onImportProgress) {
      const result = await wait(record(request.target), request, signal, onImportProgress);
      return result.kind === 'ready' ? result : { kind: 'failed', failure: result.failure };
    },
    touch(brainId) {
      const entry = find(brainId);
      const serving = entry?.lifecycle.serving;
      if (entry === undefined || entry.stopping || serving?.kind !== 'running') return;
      const live = liveLock(entry.lockDir);
      const heldPid = holderPid(serving);
      if (
        !live ||
        live.url !== serving.url ||
        (heldPid !== undefined && live.lock.pid !== heldPid)
      ) {
        if (settled(entry) && adoptedHolderGone(entry)) recordAdoptedHolderGone(entry);
        clearKeepalive(entry);
        return;
      }
      if (!entry.keepalive) {
        const base = serving.url;
        entry.keepalive = startKeepalive({
          connectionId: `background-host-${brainId.slice(0, 8)}`,
          pid: process.pid,
          resolveWsUrl: async () => base.replace(/^http/, 'ws'),
        });
      }
      if (entry.keepaliveTimer) clearTimeout(entry.keepaliveTimer);
      entry.keepaliveTimer = setTimeout(() => clearKeepalive(entry), BRAIN_KEEPALIVE_TTL_MS);
      entry.keepaliveTimer.unref?.();
    },
    processes: () =>
      [...records.values()].flatMap((entry) => {
        const gone = adoptedHolderGone(entry);
        if (gone && settled(entry)) recordAdoptedHolderGone(entry);
        const serving = entry.lifecycle.serving;
        const server = spawnedServer(serving);
        const served =
          server?.child.pid !== undefined && server.child.exitCode === null
            ? { pid: server.child.pid, startedAt: server.startedAt }
            : serving.kind === 'running' && serving.holder.kind === 'adopted' && !gone
              ? { pid: serving.holder.pid, startedAt: serving.holder.startedAt }
              : undefined;
        return served ? [{ ...served, kind: 'project-server' as const, project: entry.alias }] : [];
      }),
    status: () =>
      [...records.values()].map((entry) => {
        if (settled(entry) && adoptedHolderGone(entry)) recordAdoptedHolderGone(entry);
        const serving = entry.lifecycle.serving;
        const url = childUrl(serving);
        const reason = childReason(serving);
        return {
          lockDir: entry.lockDir,
          ...(entry.brainId === undefined ? {} : { projectId: entry.brainId }),
          alias: entry.alias,
          kind: entry.kind,
          serving: serving.kind,
          owner: childOwner(serving),
          ...(url ? { url } : {}),
          ...(reason ? { reason } : {}),
          ...(entry.startFailure ? { startFailure: entry.startFailure } : {}),
        };
      }),
    restart(key) {
      const entry = find(key);
      if (entry?.lifecycle.serving.kind !== 'crashed') return;
      move(entry, { kind: 'pause-ended' });
      reportServing(entry);
    },
    async stop(key) {
      const entry = find(key);
      if (!entry) return { kind: 'not-running' };
      return (await stopEntry(entry)).outcome;
    },
    holdOff(brainId) {
      if (deletingBrains.has(brainId)) return undefined;
      const reservation: DeleteReservation = { lockDir: undefined, stops: [] };
      deletingBrains.set(brainId, reservation);
      return {
        includeFolder: (lockDir) => {
          reservation.lockDir = canonicalLockDir(lockDir);
        },
        release: () => {
          deletingBrains.delete(brainId);
        },
      };
    },
    heldOff: (brainId) => deletingBrains.has(brainId),
    async stopAndHold(brainId, target, take) {
      const entry =
        find(brainId) ??
        (target !== undefined && liveLock(canonicalLockDir(target.lockDir)) !== undefined
          ? record(target)
          : undefined);
      if (
        entry !== undefined &&
        (entry.stopInFlight !== undefined ||
          entry.starting !== undefined ||
          spawnedServer(entry.lifecycle.serving) !== undefined ||
          liveLock(entry.lockDir)?.lock.brainId === brainId)
      ) {
        const [notStopped] = (await stopEntry(entry)).stops;
        if (notStopped !== undefined) return notStopped;
      }
      const reservation = deletingBrains.get(brainId);
      const lockDirs = new Set([reservation?.lockDir, entry?.lockDir]);
      const notedStop = () =>
        reservation?.stops.find((stop) => stop.brainId === brainId || lockDirs.has(stop.lockDir))
          ?.notStopped;
      const earlier = notedStop();
      if (earlier !== undefined) return earlier;
      const deadline = now() + SERVER_STOP_GRACE_MS;
      for (;;) {
        const hold = take();
        if ('release' in hold) {
          const ended = notedStop();
          if (ended === undefined) return { kind: 'held', release: hold.release };
          hold.release();
          return ended;
        }
        if (now() >= deadline)
          return {
            kind: 'not-stopped',
            cause: null,
            message: `the brain was still held${hold.heldBy === null ? '' : ` by pid ${hold.heldBy}`} after waiting ${SERVER_STOP_GRACE_MS} ms`,
          };
        await sleep(POLL_MS);
      }
    },
    async stopAll() {
      const entries = [...records.values()].filter(
        (entry) =>
          entry.lifecycle.serving.kind === 'running' ||
          entry.lifecycle.serving.kind === 'starting' ||
          entry.starting !== undefined,
      );
      const outcomes = await Promise.allSettled(entries.map((entry) => this.stop(entry.lockDir)));
      outcomes.forEach((outcome, index) => {
        const alias = entries[index]?.alias;
        if (outcome.status === 'rejected')
          log(
            `could not stop ${alias}: ${outcome.reason instanceof Error ? outcome.reason.message : String(outcome.reason)}`,
          );
        else if (outcome.value.kind === 'refused')
          log(`did not stop ${alias}: ${outcome.value.message}`);
        else if (outcome.value.kind === 'timeout') log(`${alias} did not retire in time`);
      });
    },
    close() {
      closed = true;
      for (const entry of records.values()) releaseKeepalive(entry);
    },
  };
}
