import { execFileSync } from 'node:child_process';
import { lstatSync, readdirSync, readFileSync, readlinkSync, realpathSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { DESKTOP_PRODUCTS } from '@inkeep/openknowledge-core';
import {
  type BackgroundHostPaths,
  backgroundHostPaths,
  HOST_STOP_WAIT_MS,
  inspectGatewayOwner,
  isProcessAlive,
  LAUNCH_REQUEST_MAX_AGE_MS,
  QUIT_REQUEST,
  REGISTERED_KILL_WAIT_MS,
  REGISTERED_TERM_GRACE_MS,
  readGatewayDiscovery,
  readLaunchRequest,
  registeredStartMs,
} from '@inkeep/openknowledge-core/server';
import {
  assessLockHolder,
  readProcessStart,
  toProcessLockMetadata,
  verdictHoldsLock,
} from '@inkeep/openknowledge-server';

const gatewayLock = { assess: assessLockHolder, holds: verdictHoldsLock };

function pathExists(path: string): boolean {
  try {
    lstatSync(path);
    return true;
  } catch (error) {
    if (error instanceof Error && 'code' in error && error.code === 'ENOENT') return false;
    throw error;
  }
}

function readIfPresent(path: string): string | null {
  try {
    return readFileSync(path, 'utf8');
  } catch (error) {
    if (error instanceof Error && 'code' in error && error.code === 'ENOENT') return null;
    throw error;
  }
}

function liveGatewayLockHolder(lockPath: string): string | null {
  const text = readIfPresent(lockPath);
  if (text === null) return null;
  let record: { pid?: unknown };
  try {
    record = JSON.parse(text);
    if (!record) return null;
  } catch {
    return `${lockPath} is still being written`;
  }
  const pid = record.pid;
  return typeof pid === 'number' &&
    Number.isInteger(pid) &&
    pid > 1 &&
    verdictHoldsLock(assessLockHolder(toProcessLockMetadata({ ...record, pid })).verdict)
    ? `pid ${pid} holds ${lockPath}`
    : null;
}

function pendingLaunchSignal(paths: BackgroundHostPaths): string | null {
  const request = readLaunchRequest(paths);
  if (request !== null) return `a launch request made at ${request.requestedAt} is unconsumed`;
  return liveGatewayLockHolder(paths.discoveryPath);
}

export function hostLaunchPending(paths: BackgroundHostPaths): boolean {
  return pendingLaunchSignal(paths) !== null;
}

function untakenLaunchRequest(home: string, paths: BackgroundHostPaths): Error | null {
  const request = readIfPresent(paths.launchRequestPath);
  if (request === null) return null;
  return new Error(
    `No background host took the launch request in ${home}: ${paths.launchRequestPath} still holds ${request.trim()}, and a host takes a request only within ${LAUNCH_REQUEST_MAX_AGE_MS} ms of its requestedAt. Each time this has failed so far, a background app an earlier case left running kept this case's own from starting, so look first at the case before this one`,
  );
}

const FIXED_PORT_HELD = /fixed port \d+ is held by another process/;

export function backgroundHostPortFallbacks(home: string): string[] {
  const text = readIfPresent(backgroundHostPaths(DESKTOP_PRODUCTS.cloud, home).logPath);
  return text === null ? [] : text.split('\n').filter((line) => FIXED_PORT_HELD.test(line));
}

const reportedFallbacks = new Map<string, number>();

function reportPortFallbacks(home: string): void {
  let lines: string[];
  try {
    lines = backgroundHostPortFallbacks(home);
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    console.warn(`[smoke-test] the background host log in ${home} could not be read: ${reason}`);
    return;
  }
  for (const line of lines.slice(reportedFallbacks.get(home) ?? 0)) {
    console.warn(
      `[smoke-test] the background host in ${home} could not take its fixed port: ${line}`,
    );
  }
  reportedFallbacks.set(home, lines.length);
}

export interface HostReply {
  readonly answer: unknown;
  readonly afterMs: number;
}

export class BackgroundHostNotClosedError extends Error {
  readonly sameOutcome: string;

  constructor(pid: number, home: string, kind: string, reply: HostReply | null) {
    const answered =
      reply === null
        ? ''
        : `; it replied to ${kind} with ${JSON.stringify(reply.answer)} ${reply.afterMs} ms after the request`;
    super(`Background host ${pid} did not close for ${home}${answered}`);
    this.sameOutcome = JSON.stringify([pid, home, reply === null ? null : reply.answer]);
  }
}

export type HostStop = 'stop' | 'quit';

export type StartedInCase = (pid: number) => boolean;

export interface RecordedProcess {
  readonly pid: number;
  readonly command: string;
  readonly startedAt: number | null;
}

export type StartReader = (pid: number) => number | null;

const BACKGROUND_APP_COMMAND =
  / --background(?: --opened-by-app)?$|\/Contents\/Library\/LoginItems\/[^/]+\.app\/Contents\/MacOS\//;
const ETIME_RESOLUTION_MS = 1_000;

function processField(pid: number, field: 'ppid' | 'args' | 'etime'): string | null {
  try {
    const value = execFileSync('ps', ['-o', `${field}=`, '-p', String(pid)], { encoding: 'utf8' });
    return value.trim() === '' ? null : value.trim();
  } catch (error) {
    if (error instanceof Error && 'status' in error && error.status === 1) return null;
    throw error;
  }
}

const readOsStart: StartReader = (pid) => registeredStartMs(readProcessStart(pid));

export function recordProcess(
  pid: number,
  readStart: StartReader = readOsStart,
): RecordedProcess | null {
  const startedAt = readStart(pid);
  const command = processField(pid, 'args');
  return command === null ? null : { pid, command, startedAt };
}

function elapsedMs(etime: string | null): number | null {
  const match = etime === null ? null : /^(?:(\d+)-)?(?:(\d+):)?(\d+):(\d+)$/.exec(etime);
  if (!match) return null;
  const [, days = '0', hours = '0', minutes = '0', seconds = '0'] = match;
  return (
    (((Number(days) * 24 + Number(hours)) * 60 + Number(minutes)) * 60 + Number(seconds)) * 1000
  );
}

export function startedSince(sinceMs: number): StartedInCase {
  return (pid) => {
    const elapsed = elapsedMs(processField(pid, 'etime'));
    return elapsed !== null && Date.now() - elapsed >= sinceMs - ETIME_RESOLUTION_MS;
  };
}

function appRootOf(command: string): string | null {
  const bundle = command.indexOf('.app/Contents/');
  if (bundle !== -1) return command.slice(0, bundle + '.app/'.length);
  const executable = command.split(' ')[0];
  return executable ? `${dirname(executable)}/` : null;
}

export function backgroundAppServing(
  hostPid: number,
  startedInCase: StartedInCase,
): RecordedProcess | null {
  if (process.platform === 'win32') return null;
  const hostCommand = processField(hostPid, 'args');
  const parent = Number(processField(hostPid, 'ppid'));
  if (hostCommand === null || !Number.isInteger(parent) || parent <= 1) return null;
  const app = recordProcess(parent);
  const root = appRootOf(hostCommand);
  if (app === null || root === null || !BACKGROUND_APP_COMMAND.test(app.command)) return null;
  return app.command.startsWith(root) && startedInCase(parent) ? app : null;
}

async function exitedBy(pid: number, deadline: number): Promise<boolean> {
  while (isProcessAlive(pid)) {
    const remainingMs = deadline - Date.now();
    if (remainingMs <= 0) return false;
    await delay(Math.min(100, remainingMs));
  }
  return true;
}

export type PidEnding = 'not-running' | 'start-unreadable' | 'ended' | 'survived';

function delivered(pid: number, signal: NodeJS.Signals): boolean {
  try {
    process.kill(pid, signal);
    return true;
  } catch (error) {
    if (error instanceof Error && 'code' in error && error.code === 'ESRCH') return false;
    throw error;
  }
}

export async function endProcessByPid(
  target: RecordedProcess,
  line: string,
  readStart: StartReader = readOsStart,
): Promise<PidEnding> {
  let signalled = false;
  for (const [signal, waitMs] of [
    ['SIGTERM', REGISTERED_TERM_GRACE_MS],
    ['SIGKILL', REGISTERED_KILL_WAIT_MS],
  ] as const) {
    const start = target.startedAt === null ? null : readStart(target.pid);
    if (start === null && isProcessAlive(target.pid)) {
      console.warn(
        `[smoke-test] pid ${target.pid} (${target.command}) is still running, but its OS start time could not be read, so the fixture cannot confirm it is the process it recorded and sends it no ${signal}`,
      );
      return 'start-unreadable';
    }
    if (start === null || start !== target.startedAt || !delivered(target.pid, signal))
      return signalled ? 'ended' : 'not-running';
    if (!signalled) console.warn(line);
    signalled = true;
    if (await exitedBy(target.pid, Date.now() + waitMs)) return 'ended';
  }
  console.warn(
    `[smoke-test] pid ${target.pid} (${target.command}) was still running ${REGISTERED_KILL_WAIT_MS} ms after SIGKILL`,
  );
  return 'survived';
}

export async function endBackgroundAppIfOutlived(
  home: string,
  app: RecordedProcess,
  deadline: number,
): Promise<boolean> {
  if (await exitedBy(app.pid, deadline)) return false;
  const ending = await endProcessByPid(
    app,
    `[smoke-test] background app outlived the quit: pid ${app.pid} served ${home} and the product's quit did not end it, so the fixture ends it by pid (${app.command})`,
  );
  return ending !== 'not-running';
}

function linkTargetIfPresent(path: string): string | null {
  try {
    return readlinkSync(path);
  } catch (error) {
    if (
      error instanceof Error &&
      'code' in error &&
      (error.code === 'ENOENT' || error.code === 'ENOTDIR' || error.code === 'EINVAL')
    )
      return null;
    throw error;
  }
}

export function backgroundAppProfile(home: string, pid: number): string | null {
  const configRoot = join(home, '.config');
  if (!pathExists(configRoot)) return null;
  return (
    readdirSync(configRoot)
      .map((name) => join(configRoot, name, 'background'))
      .find((dir) => linkTargetIfPresent(join(dir, 'SingletonLock'))?.endsWith(`-${pid}`)) ?? null
  );
}

function reportBackgroundAppProfile(home: string, app: RecordedProcess): void {
  const profile = backgroundAppProfile(home, app.pid);
  console.log(
    profile === null
      ? `[smoke-test] background app pid ${app.pid} of ${home} holds no single-instance lock found inside that home`
      : `[smoke-test] background app pid ${app.pid} of ${home} keeps its profile in ${profile}`,
  );
}

function reasonOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function backgroundAppToEnd(
  home: string,
  hostPid: number,
  startedInCase: StartedInCase,
): RecordedProcess | null {
  let app: RecordedProcess | null;
  try {
    app = backgroundAppServing(hostPid, startedInCase);
  } catch (error) {
    console.warn(
      `[smoke-test] the background app serving host pid ${hostPid} of ${home} could not be looked up, so the fixture will not end it by pid: ${reasonOf(error)}`,
    );
    return null;
  }
  if (app !== null && process.platform === 'linux') {
    try {
      reportBackgroundAppProfile(home, app);
    } catch (error) {
      console.warn(
        `[smoke-test] the profile of background app pid ${app.pid} of ${home} could not be looked up: ${reasonOf(error)}`,
      );
    }
  }
  return app;
}

function stopRequest(ask: HostStop): readonly [string, Record<string, unknown>] {
  return ask === 'quit' ? [QUIT_REQUEST, { by: 'tray' }] : ['stop', {}];
}

export async function stopBackgroundHostForHome(
  home: string,
  stopWaitMs = HOST_STOP_WAIT_MS,
  ask: HostStop = 'stop',
  startedInCase?: StartedInCase,
): Promise<void> {
  if (!pathExists(home)) return;
  const paths = backgroundHostPaths(DESKTOP_PRODUCTS.cloud, home);
  const canonicalHome = realpathSync(home);
  if (canonicalHome === realpathSync(homedir()) || realpathSync(paths.home) !== canonicalHome) {
    throw new Error(`Refusing background host cleanup outside the isolated test home: ${home}`);
  }
  const inspect = () =>
    inspectGatewayOwner(paths, { client: 'cli', version: 'desktop-smoke', lock: gatewayLock });
  const launchDeadline = Date.now() + stopWaitMs;
  let found = await inspect();
  for (;;) {
    let controlClosing =
      found.kind === 'unverified' &&
      found.category === 'control-failure' &&
      found.cause === 'Control socket closed.';
    if (
      found.kind === 'unverified' &&
      !controlClosing &&
      (found.category === 'unsafe-control-socket' ||
        found.category === 'control-failure' ||
        found.category === 'control-unanswered')
    ) {
      const discovery = readGatewayDiscovery(paths);
      controlClosing =
        discovery === null
          ? !pathExists(paths.discoveryPath)
          : discovery.pid === found.pid && discovery.draining === true;
    }
    if (found.kind === 'stopping' || (found.kind === 'unverified' && controlClosing)) {
      if (!(await exitedBy(found.pid, launchDeadline))) {
        const detail = found.kind === 'unverified' ? `: ${found.cause}` : '';
        throw new Error(
          `Background host ${found.pid} in ${home} did not finish stopping within ${stopWaitMs} ms${detail}`,
          { cause: found.kind === 'unverified' ? found : undefined },
        );
      }
    } else {
      const pending = found.kind === 'none' ? pendingLaunchSignal(paths) : null;
      if (pending === null) break;
      const remainingMs = launchDeadline - Date.now();
      if (remainingMs <= 0) {
        throw new Error(
          `A background host launch in ${home} neither came up nor went away within ${stopWaitMs} ms: ${pending}`,
        );
      }
      await delay(Math.min(100, remainingMs));
    }
    found = await inspect();
  }
  const owner = found;
  if (owner.kind === 'none') {
    reportPortFallbacks(home);
    const untaken = untakenLaunchRequest(home, paths);
    if (untaken !== null) throw untaken;
    return;
  }
  if (owner.kind !== 'owner') {
    throw new Error(`Cannot stop background host for ${home}: ${JSON.stringify(owner)}`);
  }
  await stopOwner(home, paths, owner, stopWaitMs, ask, startedInCase);
  reportPortFallbacks(home);
}

export async function quitHostIfStartedBy(
  home: string,
  startedPids: ReadonlySet<number>,
): Promise<boolean> {
  const paths = backgroundHostPaths(DESKTOP_PRODUCTS.cloud, home);
  const found = await inspectGatewayOwner(paths, {
    client: 'cli',
    version: 'desktop-smoke',
    lock: gatewayLock,
  });
  if (found.kind === 'none') return false;
  if (found.kind !== 'owner') {
    if (startedPids.has(found.pid)) {
      console.warn(
        `[smoke-test] background host pid ${found.pid}, which this case started, could not be quit in ${home}: ${JSON.stringify(found)}`,
      );
    }
    return false;
  }
  if (!startedPids.has(found.discovery.pid)) {
    found.control.close();
    return false;
  }
  await stopOwner(home, paths, found, HOST_STOP_WAIT_MS, 'quit', (pid) => startedPids.has(pid));
  return true;
}

type HostOwner = Extract<Awaited<ReturnType<typeof inspectGatewayOwner>>, { kind: 'owner' }>;

async function stopOwner(
  home: string,
  paths: BackgroundHostPaths,
  owner: HostOwner,
  stopWaitMs: number,
  ask: HostStop,
  startedInCase?: StartedInCase,
): Promise<void> {
  const backgroundApp =
    ask === 'quit' && startedInCase !== undefined
      ? backgroundAppToEnd(home, owner.discovery.pid, startedInCase)
      : null;
  let hostClosed = false;
  const closed = new Promise<void>((resolve) =>
    owner.control.onClose(() => {
      hostClosed = true;
      resolve();
    }),
  );
  const requestedAt = Date.now();
  const deadline = requestedAt + stopWaitMs;
  const [kind, params] = stopRequest(ask);
  let reply: HostReply | null = null;
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([
      Promise.all([
        owner.control.request(kind, params, { timeoutMs: stopWaitMs }).then(
          (answer: unknown) => {
            reply = { answer, afterMs: Date.now() - requestedAt };
          },
          (error: unknown) => {
            if (!hostClosed) throw error;
          },
        ),
        closed,
      ]),
      new Promise<never>((_, reject) => {
        timer = setTimeout(
          () => reject(new BackgroundHostNotClosedError(owner.discovery.pid, home, kind, reply)),
          stopWaitMs,
        );
      }),
    ]);
    let discoveryOpenError: Error | undefined;
    for (;;) {
      let holder: string | null;
      try {
        holder = liveGatewayLockHolder(paths.discoveryPath);
      } catch (error) {
        if (
          process.platform !== 'win32' ||
          !(error instanceof Error) ||
          !('code' in error) ||
          error.code !== 'EPERM' ||
          !('syscall' in error) ||
          error.syscall !== 'open' ||
          !('path' in error) ||
          error.path !== paths.discoveryPath
        ) {
          throw error;
        }
        discoveryOpenError ??= error;
        holder = 'discovery record is still unreadable';
      }
      if (holder === null) break;
      const remainingMs = deadline - Date.now();
      if (remainingMs <= 0) {
        throw new Error(
          `Background host ${owner.discovery.pid} stopped, but ${paths.discoveryPath} did not release: ${holder}`,
          { cause: discoveryOpenError },
        );
      }
      await delay(Math.min(50, remainingMs));
    }
  } finally {
    clearTimeout(timer);
    owner.control.close();
  }
  if (backgroundApp !== null) await endBackgroundAppIfOutlived(home, backgroundApp, deadline);
}

export async function stopBackgroundHosts(
  homes: readonly string[],
  ask: HostStop = 'stop',
  startedInCase?: StartedInCase,
): Promise<Error[]> {
  const results = await Promise.allSettled(
    homes.map((home) => stopBackgroundHostForHome(home, HOST_STOP_WAIT_MS, ask, startedInCase)),
  );
  return results.flatMap((result) =>
    result.status === 'rejected'
      ? [result.reason instanceof Error ? result.reason : new Error(String(result.reason))]
      : [],
  );
}

export async function stopBackgroundHostsBeforeRemoving(dirs: readonly string[]): Promise<void> {
  const failures = await stopBackgroundHosts(dirs);
  if (failures.length > 0) {
    throw new AggregateError(
      failures,
      `[smoke] a background host still runs in a test dir: ${failures.map((error) => error.message).join('; ')}`,
    );
  }
}
