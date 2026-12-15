import type { ChildProcess } from 'node:child_process';
import { randomInt, randomUUID } from 'node:crypto';
import {
  closeSync,
  cpSync,
  existsSync,
  fstatSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readFileSync,
  readSync,
  watch,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as wait } from 'node:timers/promises';
import { HocuspocusProvider } from '@hocuspocus/provider';
import { SYSTEM_DOC_NAME } from '@inkeep/openknowledge-core';
import * as Y from 'yjs';
import {
  TEST_SERVER_CANDIDATE_PORTS,
  TEST_SERVER_HOST_FAMILY,
  TEST_SERVER_IDENTITY_PATH,
  TEST_SERVER_STARTUP_ENV,
  type TestServerStartupReceipt,
  type TestServerStartupRequest,
} from '../../../src/build/test-server-startup-contract.ts';
import { APP_PACKAGE_ROOT } from './seed-key.ts';
import { removeAllDuringTeardown, removeAllStrictDuringTeardown } from './teardown-fs.ts';

export { APP_PACKAGE_ROOT };

export const VITE_E2E_SEED_DIR =
  process.env.OK_TEST_VITE_SEED_DIR ?? join(APP_PACKAGE_ROOT, 'node_modules', '.vite-e2e-seed');

export const VITE_E2E_SEED_POINTER = `${VITE_E2E_SEED_DIR}.current`;

export function resolveViteSeedDir(): string | undefined {
  let pointer: string;
  try {
    pointer = readFileSync(VITE_E2E_SEED_POINTER, 'utf-8');
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === 'ENOENT') {
      return existsSync(VITE_E2E_SEED_DIR) ? VITE_E2E_SEED_DIR : undefined;
    }
    throw new Error(
      `the vite seed pointer ${VITE_E2E_SEED_POINTER} could not be read (${code ?? String(err)})`,
      { cause: err },
    );
  }
  return pointer.trim();
}

export function viteSeedIsReady(seedDir = resolveViteSeedDir()): boolean {
  return seedDir !== undefined && existsSync(join(seedDir, 'deps', '_metadata.json'));
}

export function rollbackPreparedViteCacheDir(
  dir: string,
  remove: (target: string) => void = removeAllStrictDuringTeardown,
): string | undefined {
  try {
    remove(dir);
  } catch (err) {
    return `rolling back ${dir} after the vite seed copy failed did not complete: ${err instanceof Error ? err.message : String(err)}`;
  }
  if (existsSync(dir)) {
    return `rolling back ${dir} after the vite seed copy failed left the directory on disk`;
  }
  return undefined;
}

export function prepareViteCacheDir(prefix: string): string {
  const seedDir = resolveViteSeedDir();
  mkdirSync(join(APP_PACKAGE_ROOT, 'node_modules'), { recursive: true });
  const dir = mkdtempSync(join(APP_PACKAGE_ROOT, 'node_modules', `.vite-${prefix}-`));
  if (seedDir !== undefined && viteSeedIsReady(seedDir)) {
    try {
      cpSync(seedDir, dir, { recursive: true, force: true });
    } catch (err) {
      const rollbackFailure = rollbackPreparedViteCacheDir(dir);
      if (rollbackFailure !== undefined) console.warn(`[e2e teardown] ${rollbackFailure}`);
      throw err;
    }
  }
  return dir;
}

export interface ServerLog {
  path: string;
  fd: number;
}

export function openServerLog(label: string): ServerLog {
  const path = join(
    tmpdir(),
    `ok-e2e-${label}-${process.pid}-${Math.random().toString(36).slice(2, 8)}.log`,
  );
  return { path, fd: openSync(path, 'w') };
}

export function closeServerLog(log: ServerLog): void {
  try {
    closeSync(log.fd);
  } catch {}
}

export function tailServerLog(log: ServerLog, lines = 40): string {
  try {
    const content = readFileSync(log.path, 'utf-8');
    return content.split('\n').slice(-lines).join('\n');
  } catch {
    return '(server log unreadable)';
  }
}

export function readServerLogSlice(path: string, start: number, maxBytes: number) {
  try {
    const fd = openSync(path, 'r');
    try {
      const end = fstatSync(fd).size;
      if (end < start) return { state: 'unavailable' as const, reason: 'Server log shrank' };
      const readFrom = Math.max(start, end - maxBytes);
      const length = end - readFrom;
      const bytes = Buffer.alloc(length);
      const bytesRead = readSync(fd, bytes, 0, length, readFrom);
      return {
        state: 'read' as const,
        start,
        readFrom,
        end,
        bytesRead,
        truncated: readFrom > start || bytesRead < length,
        text: bytes.subarray(0, bytesRead).toString('utf8'),
      };
    } finally {
      closeSync(fd);
    }
  } catch (error) {
    return {
      state: 'unavailable' as const,
      reason: error instanceof Error ? error.message : String(error),
    };
  }
}

export function requireBoundMs(bound: number, callSite: string): number {
  if (typeof bound === 'number' && Number.isFinite(bound) && bound > 0) return bound;
  throw new TypeError(
    `${callSite} needs its caller to name the millisecond bound it spends and received ${String(bound)}; an omitted bound reaches the timer as undefined, which Node clamps to 1ms and reports as a near-instant failure rather than as the missing argument it is`,
  );
}

export async function checkCollabSync(
  port: number,
  timeoutMs: number,
  loopbackHost: '127.0.0.1' | '::1' = '127.0.0.1',
): Promise<void> {
  requireBoundMs(timeoutMs, 'checkCollabSync');
  const doc = new Y.Doc();
  const provider = new HocuspocusProvider({
    url: `ws://${loopbackHost === '::1' ? '[::1]' : '127.0.0.1'}:${port}/collab`,
    name: SYSTEM_DOC_NAME,
    document: doc,
    token: JSON.stringify({ clientConnectionType: 'browser' }),
  });
  try {
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => {
        reject(new Error(`/collab sync round-trip did not complete within ${timeoutMs}ms`));
      }, timeoutMs);
      provider.on('synced', () => {
        clearTimeout(timer);
        resolve();
      });
      provider.connect();
    });
  } finally {
    try {
      provider.destroy();
    } catch {}
    try {
      doc.destroy();
    } catch {}
  }
}

export { getFreePort } from '../../free-port.test-helper.ts';

type TestServerHost = TestServerStartupRequest['host'];

export interface ViteStartupRequest {
  readonly candidatePort: number;
  readonly environment: Record<string, string>;
  readonly receiptDir: string;
  readonly receiptPath: string;
  readonly nonce: string;
  readonly host: TestServerHost;
  dispose(): void;
}

export interface PendingViteStartup {
  readonly request: ViteStartupRequest;
  readonly proc: ChildProcess;
  readonly startedAt: number;
}

export interface BoundViteEndpoint {
  readonly port: number;
  readonly baseURL: string;
}

export function createViteStartupRequest(
  host: TestServerHost,
  candidatePort = randomInt(TEST_SERVER_CANDIDATE_PORTS.start, TEST_SERVER_CANDIDATE_PORTS.end),
): ViteStartupRequest {
  if (
    !Number.isInteger(candidatePort) ||
    candidatePort < TEST_SERVER_CANDIDATE_PORTS.start ||
    candidatePort >= TEST_SERVER_CANDIDATE_PORTS.end
  ) {
    throw new RangeError('automatic Vite startup candidate is outside its supported range');
  }
  const receiptDir = mkdtempSync(join(tmpdir(), 'ok-vite-start-'));
  const receiptPath = join(receiptDir, 'receipt.json');
  const nonce = randomUUID();
  const startupRequest: TestServerStartupRequest = { nonce, host, candidatePort, receiptPath };
  return {
    candidatePort,
    environment: {
      VITE_PORT: String(candidatePort),
      [TEST_SERVER_STARTUP_ENV]: JSON.stringify(startupRequest),
    },
    receiptDir,
    receiptPath,
    nonce,
    host,
    dispose: () => removeAllDuringTeardown(receiptDir),
  };
}

export function beginViteStartup(
  request: ViteStartupRequest,
  proc: ChildProcess,
): PendingViteStartup {
  return { request, proc, startedAt: Date.now() };
}

function parseStartupReceipt(pending: PendingViteStartup): TestServerStartupReceipt {
  let value: unknown;
  try {
    value = JSON.parse(readFileSync(pending.request.receiptPath, 'utf-8'));
  } catch (err) {
    throw new Error(`automatic Vite startup receipt is unreadable: ${String(err)}`);
  }
  if (typeof value !== 'object' || value === null) {
    throw new Error('automatic Vite startup receipt has an invalid shape');
  }
  const receipt = value as Record<string, unknown>;
  const { request } = pending;
  if (
    receipt.nonce !== request.nonce ||
    receipt.address !== request.host ||
    receipt.family !== TEST_SERVER_HOST_FAMILY[request.host] ||
    typeof receipt.port !== 'number' ||
    !Number.isInteger(receipt.port) ||
    receipt.port < request.candidatePort ||
    receipt.port > 65535
  ) {
    throw new Error('automatic Vite startup receipt does not match its request');
  }
  return {
    nonce: request.nonce,
    address: request.host,
    family: TEST_SERVER_HOST_FAMILY[request.host],
    port: receipt.port,
  };
}

const RECEIPT_POLL_INTERVAL_MS = 100;

function waitForStartupReceipt(
  pending: PendingViteStartup,
  deadlineAt: number,
): Promise<TestServerStartupReceipt> {
  return new Promise((resolve, reject) => {
    let watcher: ReturnType<typeof watch> | undefined;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let poll: ReturnType<typeof setInterval> | undefined;
    let settled = false;
    const cleanup = () => {
      watcher?.off('error', onWatchError);
      watcher?.close();
      if (timer !== undefined) clearTimeout(timer);
      if (poll !== undefined) clearInterval(poll);
      pending.proc.off('error', onError);
      pending.proc.off('exit', onExit);
    };
    const finish = (result: TestServerStartupReceipt | Error) => {
      if (settled) return;
      settled = true;
      cleanup();
      if (result instanceof Error) reject(result);
      else resolve(result);
    };
    const onError = (err: Error) => {
      finish(new Error(`automatic Vite startup command failed: ${err.message}`));
    };
    const onWatchError = (err: Error) => {
      finish(
        new Error(
          `automatic Vite startup receipt watcher on ${pending.request.receiptDir} failed: ${err.message}`,
        ),
      );
    };
    const onExit = () => {
      finish(
        new Error(
          `automatic Vite startup command exited ${describeExit(pending.proc)} without a receipt`,
        ),
      );
    };
    const readReceipt = () => {
      if (!existsSync(pending.request.receiptPath)) return;
      try {
        finish(parseStartupReceipt(pending));
      } catch (err) {
        finish(err instanceof Error ? err : new Error(String(err)));
      }
    };
    try {
      watcher = watch(pending.request.receiptDir, readReceipt);
      watcher.on('error', onWatchError);
      pending.proc.once('error', onError);
      pending.proc.once('exit', onExit);
      const remainingMs = deadlineAt - Date.now();
      if (remainingMs <= 0) {
        finish(
          new Error('automatic Vite startup exhausted its readiness budget before publication'),
        );
        return;
      }
      timer = setTimeout(
        () =>
          finish(
            new Error(
              'automatic Vite startup did not publish an endpoint within its readiness budget',
            ),
          ),
        remainingMs,
      );
      poll = setInterval(readReceipt, RECEIPT_POLL_INTERVAL_MS);
      readReceipt();
      if (pending.proc.exitCode !== null || pending.proc.signalCode !== null) onExit();
    } catch (err) {
      finish(err instanceof Error ? err : new Error(String(err)));
    }
  });
}

export async function waitForBoundViteEndpoint(
  pending: PendingViteStartup,
  timeoutMs: number,
): Promise<BoundViteEndpoint> {
  requireBoundMs(timeoutMs, 'waitForBoundViteEndpoint');
  const deadlineAt = pending.startedAt + timeoutMs;
  const receipt = await waitForStartupReceipt(pending, deadlineAt);
  const baseURL = endpointBaseURL(receipt);
  await assertViteStartupIdentity(pending, receipt, deadlineAt);
  return { port: receipt.port, baseURL };
}

export function endpointBaseURL(
  receipt: Pick<TestServerStartupReceipt, 'address' | 'family' | 'port'>,
): string {
  return `http://${receipt.family === 'IPv6' ? `[${receipt.address}]` : receipt.address}:${receipt.port}`;
}

async function assertViteStartupIdentity(
  pending: PendingViteStartup,
  receipt: TestServerStartupReceipt,
  deadlineAt: number,
): Promise<void> {
  const baseURL = endpointBaseURL(receipt);
  const remainingMs = deadlineAt - Date.now();
  if (remainingMs <= 0) {
    throw new Error(
      'automatic Vite startup exhausted its readiness budget before identity verification',
    );
  }
  const response = await fetch(`${baseURL}${TEST_SERVER_IDENTITY_PATH}`, {
    signal: AbortSignal.timeout(remainingMs),
  });
  if (response.status !== 200) {
    throw new Error(`automatic Vite startup identity returned status ${response.status}`);
  }
  let identity: unknown;
  try {
    identity = await response.json();
  } catch (err) {
    throw new Error(`automatic Vite startup identity is not JSON: ${String(err)}`);
  }
  if (
    typeof identity !== 'object' ||
    identity === null ||
    (identity as Record<string, unknown>).nonce !== receipt.nonce ||
    (identity as Record<string, unknown>).address !== receipt.address ||
    (identity as Record<string, unknown>).family !== receipt.family ||
    (identity as Record<string, unknown>).port !== receipt.port
  ) {
    throw new Error('automatic Vite startup identity does not match its receipt');
  }
  if (pending.proc.exitCode !== null || pending.proc.signalCode !== null) {
    throw new Error(
      `automatic Vite startup command exited ${describeExit(pending.proc)} after identity verification`,
    );
  }
  if (Date.now() >= deadlineAt) {
    throw new Error(
      'automatic Vite startup exhausted its readiness budget during identity verification',
    );
  }
}

export function describeExit(proc: ChildProcess): string {
  return proc.signalCode === null ? `with code ${proc.exitCode}` : `on ${proc.signalCode}`;
}

export async function waitForHttpReady(
  baseURL: string,
  timeoutMs: number,
  proc?: ChildProcess,
  startedAt = Date.now(),
): Promise<void> {
  requireBoundMs(timeoutMs, 'waitForHttpReady');
  const start = startedAt;
  let lastErr: unknown;
  while (Date.now() - start < timeoutMs) {
    const remainingMs = timeoutMs - (Date.now() - start);
    try {
      const res = await fetch(`${baseURL}/`, {
        signal: AbortSignal.timeout(Math.min(1000, remainingMs)),
      });
      if (res.status === 200 || res.status === 404) {
        if (proc !== undefined && (proc.exitCode !== null || proc.signalCode !== null)) {
          throw new Error(
            `dev server command for ${baseURL} exited ${describeExit(proc)} before readiness could be accepted`,
          );
        }
        return;
      }
      lastErr = new Error(`unexpected status ${res.status}`);
    } catch (err) {
      lastErr = err;
    }
    if (proc !== undefined && (proc.exitCode !== null || proc.signalCode !== null)) {
      throw new Error(
        `dev server command for ${baseURL} exited ${describeExit(proc)} after ${Date.now() - start}ms without becoming ready. Last error: ${String(lastErr)}`,
      );
    }
    await wait(Math.min(250, Math.max(0, timeoutMs - (Date.now() - start))));
  }
  throw new Error(
    `dev server at ${baseURL} did not become ready within ${timeoutMs}ms. Last error: ${String(lastErr)}`,
  );
}

function tolerateDuringTeardown(err: unknown, attempt: string): false {
  const code = (err as NodeJS.ErrnoException).code;
  if (code === 'ESRCH') return false;
  if (code === 'EPERM') {
    console.warn(`[e2e teardown] ${attempt} reported EPERM; treating the group as already gone`);
    return false;
  }
  throw err;
}

export function killGroup(proc: ChildProcess, signal: NodeJS.Signals): boolean {
  if (proc.pid === undefined || !Number.isInteger(proc.pid) || proc.pid <= 1) return false;
  if (proc.exitCode !== null || proc.signalCode !== null) return false;
  try {
    process.kill(-proc.pid, signal);
    return true;
  } catch (err) {
    return tolerateDuringTeardown(err, `kill(-${proc.pid}, ${signal})`);
  }
}

function groupStillHasMembers(pid: number): boolean {
  try {
    process.kill(-pid, 0);
    return true;
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === 'ESRCH') return false;
    if (code === 'EPERM') return true;
    throw err;
  }
}

export function signalTree(proc: ChildProcess, signal: NodeJS.Signals): boolean {
  if (proc.pid === undefined) return false;
  if (killGroup(proc, signal)) return true;

  let emitted: Error | undefined;
  const capture = (err: Error) => {
    emitted = err;
  };
  proc.on('error', capture);
  let signalled: boolean;
  try {
    signalled = proc.kill(signal);
  } finally {
    proc.off('error', capture);
  }
  if (emitted !== undefined) return tolerateDuringTeardown(emitted, `child.kill(${signal})`);
  return signalled;
}

const GROUP_DRAIN_POLL_INTERVAL_MS = 25;

export declare const WORKER_SERVER_HANDLE: unique symbol;

export async function killGracefully(
  proc: ChildProcess & { readonly [WORKER_SERVER_HANDLE]?: never },
  timeoutMs = 5000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  if (proc.exitCode === null && proc.signalCode === null) {
    const exited = new Promise<void>((resolve) => proc.once('exit', () => resolve()));
    if (!signalTree(proc, 'SIGTERM')) return;
    let graceTimer: ReturnType<typeof setTimeout> | undefined;
    await Promise.race([
      exited,
      new Promise<void>((resolve) => {
        graceTimer = setTimeout(resolve, timeoutMs);
      }),
    ]);
    clearTimeout(graceTimer);
    if (proc.exitCode === null && proc.signalCode === null) {
      signalTree(proc, 'SIGKILL');
      await exited;
      return;
    }
  }
  const pid = proc.pid;
  if (pid === undefined) return;
  while (groupStillHasMembers(pid)) {
    if (Date.now() >= deadline) {
      console.warn(
        `[e2e teardown] leader ${pid} has exited but its process group still has members after ${timeoutMs}ms; not signalling a group whose leader this teardown no longer holds`,
      );
      return;
    }
    await wait(GROUP_DRAIN_POLL_INTERVAL_MS);
  }
}
