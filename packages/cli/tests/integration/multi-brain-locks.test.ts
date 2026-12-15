import { type ChildProcess, spawn as nativeSpawn } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { LOCAL_DIR } from '@inkeep/openknowledge-core';
import {
  acquireProcessLock,
  isProcessAlive,
  type ProcessLockHandle,
  readProcessLock,
} from '@inkeep/openknowledge-server';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

interface BrainHandles {
  lockDir: string;
  server: ProcessLockHandle;
}

function makeBrain(root: string, slug: string): BrainHandles {
  const lockDir = join(root, slug, '.openknowledge', LOCAL_DIR);
  mkdirSync(lockDir, { recursive: true });
  const metadata = { port: 0, worktreeRoot: join(root, slug), startedAt: new Date().toISOString() };
  const server = acquireProcessLock({ lockName: 'server', lockDir, metadata });
  const suffix = slug.slice(-1);
  const num = Number.parseInt(suffix, 10);
  server.updatePort(52000 + num);
  return { lockDir, server };
}

describe('multi-brain lock isolation (A1)', () => {
  let testRoot: string;

  beforeEach(() => {
    testRoot = resolve(
      tmpdir(),
      `multi-project-locks-${Date.now()}-${Math.random().toString(36).slice(2)}`,
    );
    mkdirSync(testRoot, { recursive: true });
  });

  afterEach(() => {
    rmSync(testRoot, { recursive: true, force: true });
  });

  it('three concurrent brains produce three distinct live locks with unique ports', () => {
    const p1 = makeBrain(testRoot, 'project-1');
    const p2 = makeBrain(testRoot, 'project-2');
    const p3 = makeBrain(testRoot, 'project-3');

    try {
      for (const p of [p1, p2, p3]) {
        expect(existsSync(join(p.lockDir, 'server.lock'))).toBe(true);
      }

      const s1 = readProcessLock({ lockDir: p1.lockDir, lockName: 'server' });
      const s2 = readProcessLock({ lockDir: p2.lockDir, lockName: 'server' });
      const s3 = readProcessLock({ lockDir: p3.lockDir, lockName: 'server' });

      for (const lock of [s1, s2, s3]) {
        expect(lock).not.toBeNull();
        expect(lock?.pid).toBe(process.pid);
      }

      const ports = [s1, s2, s3].map((l) => l?.port ?? 0);
      const uniquePorts = new Set(ports);
      expect(uniquePorts.size).toBe(3);
    } finally {
      for (const p of [p1, p2, p3]) {
        p.server.release();
      }
    }
  });

  it('one brain releasing does not affect the others', () => {
    const p1 = makeBrain(testRoot, 'project-1');
    const p2 = makeBrain(testRoot, 'project-2');

    try {
      p1.server.release();

      expect(existsSync(join(p1.lockDir, 'server.lock'))).toBe(false);

      expect(existsSync(join(p2.lockDir, 'server.lock'))).toBe(true);

      const s2 = readProcessLock({ lockDir: p2.lockDir, lockName: 'server' });
      expect(s2?.pid).toBe(process.pid);
      expect(s2?.port).toBeGreaterThan(0);
    } finally {
      p2.server.release();
    }
  });

  it('concurrent updatePort calls never cross-contaminate between brains', () => {
    const brains = Array.from({ length: 5 }, (_, i) => makeBrain(testRoot, `project-${i}`));

    try {
      for (let round = 0; round < 3; round++) {
        for (let i = 0; i < brains.length; i++) {
          brains[i].server.updatePort(60000 + i * 10 + round);
        }
      }

      for (let i = 0; i < brains.length; i++) {
        const s = readProcessLock({ lockDir: brains[i].lockDir, lockName: 'server' });
        expect(s?.port).toBe(60000 + i * 10 + 2);
      }
    } finally {
      for (const p of brains) {
        p.server.release();
      }
    }
  });
});

const LOCK_WORKER_PATH = resolve(__dirname, '_helpers', 'lock-worker.ts');
const WORKER_READY_TIMEOUT_MS = 20_000;
const WORKER_EXIT_TIMEOUT_MS = 3_000;

interface WorkerHandle {
  proc: ChildProcess;
  closed: Promise<void>;
}

interface ReadyWorker {
  pid: number;
  lockDir: string;
  serverPort: number;
}

function isLockWorkerRunning(proc: ChildProcess): boolean {
  return (
    proc.pid !== undefined && proc.pid > 1 && proc.exitCode === null && proc.signalCode === null
  );
}

function launchLockWorker(
  ownedWorkers: WorkerHandle[],
  lockDir: string,
  serverPort: number,
): WorkerHandle {
  const proc = nativeSpawn(
    process.execPath,
    ['--import', 'tsx', LOCK_WORKER_PATH, lockDir, String(serverPort)],
    { stdio: 'pipe' },
  );
  const closed = new Promise<void>((resolveClose) => {
    proc.once('close', () => resolveClose());
  });
  const worker = { proc, closed };
  ownedWorkers.push(worker);
  return worker;
}

async function spawnLockWorker(
  ownedWorkers: WorkerHandle[],
  lockDir: string,
  serverPort: number,
): Promise<ReadyWorker> {
  const { proc } = launchLockWorker(ownedWorkers, lockDir, serverPort);
  const ready = Promise.withResolvers<string>();
  let stdout = '';
  let stderr = '';
  proc.on('error', ready.reject);
  proc.once('close', () => ready.reject(new Error('lock-worker exited before READY')));
  proc.stderr?.setEncoding('utf8').on('data', (chunk: string) => {
    stderr += chunk;
  });
  proc.stdout?.setEncoding('utf8').on('data', (chunk: string) => {
    stdout += chunk;
    const newline = stdout.indexOf('\n');
    if (newline !== -1) ready.resolve(stdout.slice(0, newline).trim());
  });
  const timeout = setTimeout(() => {
    ready.reject(new Error(`lock-worker did not emit READY within ${WORKER_READY_TIMEOUT_MS}ms`));
  }, WORKER_READY_TIMEOUT_MS);

  try {
    const line = await ready.promise;
    const pid = proc.pid;
    if (pid === undefined || pid <= 1 || !line.startsWith('READY ')) {
      throw new Error('Invalid lock-worker output');
    }
    expect(JSON.parse(line.slice('READY '.length))).toEqual({ pid, serverPort });
    return { pid, lockDir, serverPort };
  } catch (cause) {
    const lockExists = existsSync(join(lockDir, 'server.lock'));
    const running = isLockWorkerRunning(proc);
    if (running && !proc.killed) proc.kill('SIGKILL');
    const output =
      proc.stdout?.readableEnded && proc.stderr?.readableEnded ? 'complete' : 'partial';
    throw new Error(
      `${String(cause)} (lockDir=${lockDir}, pid=${proc.pid}, running=${running}, lockExists=${lockExists}, code=${proc.exitCode}, signal=${proc.signalCode}, output=${output}, stdout=${stdout || '(empty)'}, stderr=${stderr || '(empty)'})`,
      { cause },
    );
  } finally {
    clearTimeout(timeout);
  }
}

async function stopLockWorker({ proc, closed }: WorkerHandle): Promise<void> {
  const closeOutput = () => {
    proc.stdout?.destroy();
    proc.stderr?.destroy();
  };
  if (!isLockWorkerRunning(proc)) {
    closeOutput();
    return closed;
  }

  proc.once('exit', closeOutput);
  if (proc.killed) return closed;
  proc.kill('SIGTERM');
  const killTimeout = setTimeout(() => {
    if (isLockWorkerRunning(proc)) proc.kill('SIGKILL');
  }, WORKER_EXIT_TIMEOUT_MS);
  try {
    await closed;
  } finally {
    clearTimeout(killTimeout);
  }
}

describe('multi-brain lock isolation — cross-process (A1)', () => {
  let testRoot: string;
  let ownedWorkers: WorkerHandle[];

  beforeEach(() => {
    testRoot = resolve(
      tmpdir(),
      `multi-project-locks-xp-${Date.now()}-${Math.random().toString(36).slice(2)}`,
    );
    mkdirSync(testRoot, { recursive: true });
    ownedWorkers = [];
  });

  afterEach(async () => {
    await Promise.all(ownedWorkers.map(stopLockWorker));
    rmSync(testRoot, { recursive: true, force: true });
  });

  it('three concurrent worker processes each hold their own server lock (no cross-contamination)', async () => {
    const lockDirs = [1, 2, 3].map((i) => {
      const lockDir = join(testRoot, `project-${i}`, '.openknowledge', LOCAL_DIR);
      mkdirSync(lockDir, { recursive: true });
      return { i, lockDir, serverPort: 52100 + i };
    });

    const workers = await Promise.all(
      lockDirs.map(({ lockDir, serverPort }) => spawnLockWorker(ownedWorkers, lockDir, serverPort)),
    );

    for (const w of workers) {
      expect(isProcessAlive(w.pid)).toBe(true);
    }

    const workerPids = workers.map((w) => w.pid);
    expect(new Set(workerPids).size).toBe(3);

    for (const pid of workerPids) {
      expect(pid).not.toBe(process.pid);
    }

    for (const w of workers) {
      const serverLockPath = join(w.lockDir, 'server.lock');
      expect(existsSync(serverLockPath)).toBe(true);

      const serverLock = JSON.parse(readFileSync(serverLockPath, 'utf-8'));
      expect(serverLock.pid).toBe(w.pid);
      expect(serverLock.port).toBe(w.serverPort);
    }

    const allPorts = workers.map((w) => w.serverPort);
    expect(new Set(allPorts).size).toBe(3);
  });

  it('a fourth worker against an already-held lockDir collides on the live foreign pid (US-001 collision branch)', async ({
    onTestFailed,
    signal,
  }) => {
    const lockDir = join(testRoot, 'shared-project', '.openknowledge', LOCAL_DIR);
    mkdirSync(lockDir, { recursive: true });

    const holder = await spawnLockWorker(ownedWorkers, lockDir, 52200);
    signal.throwIfAborted();

    const colliderPort = 52201;
    const { proc: colliderProc, closed } = launchLockWorker(ownedWorkers, lockDir, colliderPort);
    const stderr = colliderProc.stderr;
    stderr?.pause();
    let colliderStderr = '';
    let colliderError: Error | undefined;
    let completionObserved = false;
    let dataAfterCompletion = false;
    colliderProc.on('error', (error) => {
      colliderError = error;
    });
    stderr?.setEncoding('utf8').on('data', (chunk: string) => {
      if (completionObserved) dataAfterCompletion = true;
      colliderStderr += chunk;
    });
    colliderProc.once('exit', () => {
      if (signal.aborted) stderr?.read();
      stderr?.resume();
    });
    colliderProc.once('close', () => {
      completionObserved = true;
    });
    onTestFailed(() => {
      console.error('Lock contender failed', {
        lockDir,
        port: colliderPort,
        pid: colliderProc.pid,
        code: colliderProc.exitCode,
        signal: colliderProc.signalCode,
        aborted: signal.aborted,
        error: colliderError,
        output: stderr?.readableEnded ? 'complete' : 'partial',
        stderr: colliderStderr,
      });
    });

    colliderProc.stdin?.end();
    await closed;
    signal.throwIfAborted();
    if (colliderError) throw colliderError;
    const colliderExit = colliderProc.exitCode;
    expect(colliderProc.signalCode).toBeNull();
    expect(colliderExit).not.toBeNull();
    expect(colliderExit).not.toBe(0);
    expect(dataAfterCompletion).toBe(false);
    expect(colliderStderr).toContain('acquire failed');
    expect(colliderStderr).toContain(`pid ${holder.pid}`);

    const serverLock = JSON.parse(readFileSync(join(lockDir, 'server.lock'), 'utf-8'));
    expect(serverLock.pid).toBe(holder.pid);
    expect(serverLock.port).toBe(52200);
  });
});
