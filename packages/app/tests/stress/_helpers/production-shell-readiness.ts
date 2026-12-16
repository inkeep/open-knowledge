import type { ChildProcess } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { setTimeout as wait } from 'node:timers/promises';
import { brainLockDir } from '@inkeep/openknowledge-core/brain-discovery';
import { TEST_SERVER_HOST_FAMILY } from '../../../src/build/test-server-startup-contract.ts';
import {
  type BoundViteEndpoint,
  describeExit,
  endpointBaseURL,
  requireBoundMs,
  type ViteStartupRequest,
} from './server-process.ts';
import type { WorkerServerLifetimeEvent } from './worker-server-lifetime.ts';

const LOCK_POLL_INTERVAL_MS = 100;

export interface ProductionShellStartup {
  readonly host: ViteStartupRequest['host'];
  readonly port: number;
  readonly contentDir: string;
  readonly proc: ChildProcess;
  readonly commandPid: () => number | undefined;
  readonly lifetimeHistory: () => readonly WorkerServerLifetimeEvent[];
  readonly startedAt: number;
}

type LockVerdict =
  | { readonly kind: 'bound'; readonly port: number }
  | { readonly kind: 'pending'; readonly reason: string }
  | { readonly kind: 'foreign'; readonly reason: string }
  | { readonly kind: 'stopping'; readonly reason: string; readonly lock: Record<string, unknown> };

export function productionShellLockPath(contentDir: string): string {
  return join(brainLockDir(contentDir, 'folder', dirname(contentDir)), 'server.lock');
}

function readLock(path: string): Record<string, unknown> | string {
  let text: string;
  try {
    text = readFileSync(path, 'utf8');
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return `no server lock at ${path}`;
    throw err;
  }
  try {
    const value: unknown = JSON.parse(text);
    if (typeof value === 'object' && value !== null && !Array.isArray(value)) {
      return value as Record<string, unknown>;
    }
  } catch {}
  return `the server lock at ${path} is not a JSON object yet`;
}

function lockVerdict(startup: ProductionShellStartup): LockVerdict {
  const path = productionShellLockPath(startup.contentDir);
  const lock = readLock(path);
  if (typeof lock === 'string') return { kind: 'pending', reason: lock };
  const pid = startup.commandPid();
  if (pid === undefined) {
    return { kind: 'pending', reason: 'the worker has not learned its command pid yet' };
  }
  if (lock.pid !== pid) {
    return {
      kind: 'foreign',
      reason: `the server lock at ${path} names pid ${String(lock.pid)}, not the pid ${pid} this worker spawned`,
    };
  }
  if (lock.draining === true) {
    return { kind: 'stopping', reason: `the server lock at ${path} is draining`, lock };
  }
  if (startup.port !== 0 && lock.port !== startup.port) {
    return {
      kind: 'pending',
      reason: `the server lock at ${path} names port ${String(lock.port)}, not the requested ${startup.port}`,
    };
  }
  if (typeof lock.port !== 'number' || !Number.isInteger(lock.port) || lock.port <= 0) {
    return {
      kind: 'pending',
      reason: `the server lock at ${path} has not published a bound TCP port: ${String(lock.port)}`,
    };
  }
  return { kind: 'bound', port: lock.port };
}

function commandExited(proc: ChildProcess): boolean {
  return proc.exitCode !== null || proc.signalCode !== null;
}

function endpointOf(startup: ProductionShellStartup, port: number): BoundViteEndpoint {
  return {
    port,
    baseURL: endpointBaseURL({
      address: startup.host,
      family: TEST_SERVER_HOST_FAMILY[startup.host],
      port,
    }),
  };
}

export async function waitForProductionShellEndpoint(
  startup: ProductionShellStartup,
  timeoutMs: number,
): Promise<BoundViteEndpoint> {
  requireBoundMs(timeoutMs, 'waitForProductionShellEndpoint');
  const deadlineAt = startup.startedAt + timeoutMs;
  const requestedEndpoint =
    startup.port === 0
      ? `${startup.host} with automatic port assignment`
      : `${startup.host}:${startup.port}`;
  const requestedPort = startup.port === 0 ? 'a bound port' : `port ${startup.port}`;
  while (true) {
    const verdict = lockVerdict(startup);
    if (verdict.kind === 'bound') return endpointOf(startup, verdict.port);
    if (verdict.kind === 'foreign') {
      throw new Error(
        `production-shell server for ${requestedEndpoint} is not the one this worker spawned: ${verdict.reason}`,
      );
    }
    if (verdict.kind === 'stopping') {
      const diagnostic = {
        phase: 'draining',
        host: startup.host,
        requestedPort: startup.port,
        lock: { pid: verdict.lock.pid, port: verdict.lock.port, draining: verdict.lock.draining },
        command: {
          pid: startup.commandPid(),
          exitCode: startup.proc.exitCode,
          signalCode: startup.proc.signalCode,
        },
        lifetime: startup.lifetimeHistory(),
      };
      throw new Error(
        `production-shell server command is shutting down before it served ${requestedEndpoint}: ${verdict.reason}; diagnostic=${JSON.stringify(diagnostic)}`,
      );
    }
    if (commandExited(startup.proc)) {
      throw new Error(
        `production-shell server command exited ${describeExit(startup.proc)} before its server lock in ${startup.contentDir} named ${requestedPort}: ${verdict.reason}`,
      );
    }
    if (Date.now() >= deadlineAt) {
      throw new Error(
        `production-shell server did not bind ${requestedEndpoint} within ${timeoutMs}ms: ${verdict.reason}`,
      );
    }
    await wait(Math.min(LOCK_POLL_INTERVAL_MS, Math.max(0, deadlineAt - Date.now())));
  }
}

export function assertProductionShellIdentity(startup: ProductionShellStartup): void {
  if (commandExited(startup.proc)) {
    throw new Error(
      `production-shell server command exited ${describeExit(startup.proc)} after its readiness checks`,
    );
  }
  const verdict = lockVerdict(startup);
  if (verdict.kind !== 'bound') {
    throw new Error(
      `production-shell server for ${startup.host}:${startup.port} no longer holds the endpoint this worker spawned it on: ${verdict.reason}`,
    );
  }
}

export async function waitForProductionShellReady(
  startup: ProductionShellStartup,
  timeoutMs: number,
  probe: (endpoint: BoundViteEndpoint) => Promise<void>,
): Promise<BoundViteEndpoint> {
  const endpoint = await waitForProductionShellEndpoint(startup, timeoutMs);
  await probe(endpoint);
  assertProductionShellIdentity({ ...startup, port: endpoint.port });
  return endpoint;
}
