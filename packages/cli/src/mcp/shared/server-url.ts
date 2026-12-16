import { type ChildProcess, spawn as nativeSpawn } from 'node:child_process';
import { closeSync, existsSync, mkdirSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { setTimeout as wait } from 'node:timers/promises';
import {
  currentCliCommandName,
  DEFAULT_SERVER_HOST,
  sliceLastSpawnAttempt,
} from '@inkeep/openknowledge-core';
import { cloudStateDirectoryMode } from '@inkeep/openknowledge-core/constants/openknowledge-user-home';
import {
  brainSpawnErrorLogPath,
  isProcessAlive as defaultIsProcessAlive,
  openSpawnErrorLog,
} from '@inkeep/openknowledge-core/server';
import type { ServerLockMetadata } from '@inkeep/openknowledge-server';
import { prepareSpawnBrainLogsDir } from '@inkeep/openknowledge-server/brain-spawn-diagnostics';
import {
  lockBaseUrl,
  lockServesV1BrainFamilies,
  readServerLock,
} from '@inkeep/openknowledge-server/server-discovery';
import { resolveSelfSpawn } from '../../commands/self-spawn.ts';
import { START_OWNER_BUSY_EXIT_CODE } from '../../constants.ts';

const DEFAULT_SPAWN_TIMEOUT_MS = 5000;
const DEFAULT_POLL_INTERVAL_MS = 100;
function serverStartRecovery(): string {
  return `Run \`${currentCliCommandName()} start\` in the target brain, then retry this tool. Do not fall back to native file edits for OpenKnowledge content.`;
}

export function parseSpawnTimeoutEnv(raw: string | undefined): number | undefined {
  if (raw === undefined || raw === '') return undefined;
  const parsed = Number.parseInt(raw, 10);
  if (Number.isNaN(parsed) || parsed <= 0) return undefined;
  return parsed;
}

export interface ResolveMcpHttpUrlOptions {
  projectDir: string;
  authorityRegistryPath?: string;
  lockDir: string;
  portOverride?: string;
  spawn?: typeof nativeSpawn;
  readLock?: () => ServerLockMetadata | null;
  isAlive?: (pid: number) => boolean;
  sleep?: (ms: number) => Promise<void>;
  readErrorLog?: (path: string) => string;
  openErrorLog?: (path: string) => number | Promise<number>;
  closeFd?: (fd: number) => void;
  timeoutMs?: number;
  pollIntervalMs?: number;
}

export interface ResolvedMcpHttpEndpoint {
  url: string;
  v1ProjectFamilies: boolean;
}

function formatHost(host: string): string {
  if (host === '0.0.0.0' || host === '::') return 'localhost';
  return host.includes(':') && !host.startsWith('[') ? `[${host}]` : host;
}

function mcpUrlForPort(host: string, port: number): string {
  return `http://${formatHost(host)}:${port}/mcp`;
}

function mcpUrlForBase(baseUrl: string): string {
  return `${baseUrl}/mcp`;
}

export function liveBaseUrlFromLock(
  lock: ServerLockMetadata | null,
  isAlive: (pid: number) => boolean,
): string | undefined {
  if (!lock) return undefined;
  if (lock.draining === true) return undefined;
  if (!isAlive(lock.pid)) return undefined;
  return lockBaseUrl(lock, { fallbackHost: DEFAULT_SERVER_HOST }) ?? undefined;
}

export function liveEndpointFromLock(
  lock: ServerLockMetadata | null,
  isAlive: (pid: number) => boolean,
): ResolvedMcpHttpEndpoint | undefined {
  const base = liveBaseUrlFromLock(lock, isAlive);
  if (base === undefined || lock === null) return undefined;
  return { url: mcpUrlForBase(base), v1ProjectFamilies: lockServesV1BrainFamilies(lock) };
}

const SPAWN_STDERR_TAIL_UNITS = 8192;

function readErrorLogDefault(path: string): string {
  if (!existsSync(path)) return '';
  const attempt = sliceLastSpawnAttempt(readFileSync(path, 'utf-8')).trim();
  return attempt.length > SPAWN_STDERR_TAIL_UNITS
    ? `…${attempt.slice(-SPAWN_STDERR_TAIL_UNITS)}`
    : attempt;
}

function describeExit(child: ChildProcess): string {
  return child.exitCode != null ? `code ${child.exitCode}` : `signal ${child.signalCode}`;
}

function formatEarlyExitMessage(exit: string, stderr: string): string {
  const reason = `server exited (${exit}) before it started`;
  return `${stderr ? `${stderr}\n${reason}` : reason}\n${serverStartRecovery()}`;
}

function formatTimeoutMessage(timeoutMs: number, stderr: string): string {
  const stderrBlock = stderr ? ` stderr:\n${stderr}` : '';
  return `server did not start within ${timeoutMs}ms${stderrBlock}\n${serverStartRecovery()}`;
}

const pendingStarts = new Map<string, Promise<ResolvedMcpHttpEndpoint>>();

export function resolveMcpHttpUrl(
  opts: ResolveMcpHttpUrlOptions,
): Promise<ResolvedMcpHttpEndpoint> {
  if (opts.portOverride !== undefined) return resolveMcpHttpUrlOnce(opts);
  const key = resolve(opts.lockDir);
  const pending = pendingStarts.get(key);
  if (pending) return pending;
  const started = resolveMcpHttpUrlOnce(opts).finally(() => pendingStarts.delete(key));
  pendingStarts.set(key, started);
  return started;
}

async function resolveMcpHttpUrlOnce(
  opts: ResolveMcpHttpUrlOptions,
): Promise<ResolvedMcpHttpEndpoint> {
  const readLock = opts.readLock ?? (() => readServerLock(opts.lockDir));
  const isAlive = opts.isAlive ?? defaultIsProcessAlive;
  const sleep = opts.sleep ?? ((ms: number) => wait(ms));
  const spawnFn = opts.spawn ?? nativeSpawn;
  const readErrorLog = opts.readErrorLog ?? readErrorLogDefault;
  const openErrorLog =
    opts.openErrorLog ??
    (async (path: string) => {
      await prepareSpawnBrainLogsDir(opts.projectDir, {
        authorityRegistryPath: opts.authorityRegistryPath,
      });
      return openSpawnErrorLog(path, process.pid);
    });
  const closeFd = opts.closeFd ?? closeSync;
  const timeoutMs = opts.timeoutMs ?? DEFAULT_SPAWN_TIMEOUT_MS;
  const pollIntervalMs = opts.pollIntervalMs ?? DEFAULT_POLL_INTERVAL_MS;

  if (opts.portOverride !== undefined) {
    const parsed = Number.parseInt(opts.portOverride, 10);
    if (Number.isNaN(parsed) || parsed <= 0) {
      throw new Error(
        `invalid --port value '${opts.portOverride}' — HTTP MCP shim requires a positive port`,
      );
    }
    return { url: mcpUrlForPort(DEFAULT_SERVER_HOST, parsed), v1ProjectFamilies: false };
  }

  const initialLock = readLock();
  const existing = liveEndpointFromLock(initialLock, isAlive);
  if (existing !== undefined) return existing;

  if (initialLock !== null && initialLock.draining === true && isAlive(initialLock.pid)) {
    const drainWaitStartedAt = Date.now();
    const drainDeadline = drainWaitStartedAt + timeoutMs;
    let drainTimedOut = true;
    while (Date.now() < drainDeadline) {
      const lock = readLock();
      if (lock === null || lock.draining !== true || !isAlive(lock.pid)) {
        drainTimedOut = false;
        break;
      }
      await sleep(pollIntervalMs);
    }
    console.error(
      `[mcp-shim] waited ${Date.now() - drainWaitStartedAt}ms for a draining predecessor server` +
        `${drainTimedOut ? ' (timed out — proceeding anyway)' : ''}`,
    );
    const afterDrain = liveEndpointFromLock(readLock(), isAlive);
    if (afterDrain !== undefined) return afterDrain;
  }

  if (!existsSync(opts.lockDir))
    mkdirSync(opts.lockDir, { recursive: true, mode: cloudStateDirectoryMode(opts.lockDir) });
  const stderrPath = brainSpawnErrorLogPath(opts.projectDir);
  let stderrFd: number;
  try {
    stderrFd = await openErrorLog(stderrPath);
  } catch (err) {
    throw new Error(
      `spawn failed: could not prepare server-start diagnostics: ${err instanceof Error ? err.message : String(err)}\n${serverStartRecovery()}`,
      { cause: err },
    );
  }
  let child: ChildProcess | undefined;
  let asyncSpawnError: string | undefined;
  const self = resolveSelfSpawn();

  try {
    try {
      child = spawnFn(self.command, [...self.prefixArgs, 'start'], {
        detached: true,
        stdio: ['ignore', 'ignore', stderrFd],
        windowsHide: true,
        cwd: opts.projectDir,
        env: {
          ...process.env,
          OK_LOCK_KIND: 'mcp-spawned',
          ELECTRON_RUN_AS_NODE: '1',
        },
      });
      child.on('error', (err) => {
        asyncSpawnError = err instanceof Error ? err.message : String(err);
      });
      child.unref();
    } catch (err) {
      asyncSpawnError = err instanceof Error ? err.message : String(err);
    }
  } finally {
    try {
      closeFd(stderrFd);
    } catch {}
  }

  const throwIfSpawnFailed = () => {
    if (!asyncSpawnError) return;
    const stderr = readErrorLog(stderrPath);
    const stderrBlock = stderr ? ` stderr:\n${stderr}` : '';
    throw new Error(`spawn failed: ${asyncSpawnError}${stderrBlock}\n${serverStartRecovery()}`);
  };

  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    throwIfSpawnFailed();
    await sleep(pollIntervalMs);
    const endpoint = liveEndpointFromLock(readLock(), isAlive);
    if (endpoint !== undefined) return endpoint;
    throwIfSpawnFailed();
    if (
      child &&
      (child.exitCode != null || child.signalCode != null) &&
      child.exitCode !== 0 &&
      child.exitCode !== START_OWNER_BUSY_EXIT_CODE
    ) {
      throw new Error(formatEarlyExitMessage(describeExit(child), readErrorLog(stderrPath)));
    }
  }

  throwIfSpawnFailed();

  if (child && (child.exitCode != null || child.signalCode != null)) {
    throw new Error(formatEarlyExitMessage(describeExit(child), readErrorLog(stderrPath)));
  }

  throw new Error(formatTimeoutMessage(timeoutMs, readErrorLog(stderrPath)));
}
