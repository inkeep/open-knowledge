import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  isLockProcessRunning,
  readProcessState,
  resolveLockDir,
} from '@inkeep/openknowledge-server';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { outsideTempDir } from '../../../../test-support/temp-dir.test-helper.ts';
import { makeServerLockCheck } from './diagnose-health-checks/server-lock.ts';
import { inspectLock } from './lock-state.ts';
import { runStop } from './stop.ts';
import { stopServerForRemoval } from './stop-for-removal.ts';

let brain: string;
let lockDir: string;
let lockPath: string;
const raw = JSON.stringify({ pid: 4242 });
beforeEach(() => {
  brain = mkdtempSync(join(tmpdir(), 'ok-unverified-owner-owned-'));
  lockDir = resolveLockDir(brain);
  mkdirSync(lockDir, { recursive: true });
  lockPath = join(lockDir, 'server.lock');
  writeFileSync(lockPath, raw);
});
afterEach(() => {
  vi.restoreAllMocks();
  rmSync(brain, { recursive: true, force: true });
});

function installBlindPsProbe(): string {
  const binDir = join(brain, 'bin');
  mkdirSync(binDir, { recursive: true });
  const shim = join(binDir, 'ps');
  writeFileSync(shim, '#!/bin/sh\nexit 1\n');
  chmodSync(shim, 0o755);
  return binDir;
}
const inspect = () => inspectLock(lockDir, 'server', { isAlive: () => true });

test('models a live PID-only lock without asserting absent metadata', () => {
  expect(inspect()).toEqual({ status: 'unverified-owner', lockPath, pid: 4242 });
});

test('diagnose points to the live local PID and protects its lock', async () => {
  const result = await makeServerLockCheck({ inspect }).run({ cwd: brain });
  expect(result.status).toBe('warn');
  expect(result.summary).toContain('unverified owner');
  expect(result.remediation).toContain('process 4242');
  expect(result.remediation).toContain('Do not remove the lock file');
  expect(outsideTempDir(JSON.stringify(result))).not.toContain('undefined');
});

test('stop never signals an unverified owner even with force', async () => {
  const kill = vi.fn();
  const outcome = await runStop({
    lockDir,
    inspect,
    kill,
    force: true,
    isAlive: () => true,
    log: vi.fn(),
    error: vi.fn(),
  });
  expect(kill).not.toHaveBeenCalled();
  expect(outcome.stopped).toEqual([]);
});

test('global-only cleanup retains an unattributed live PID lock and reports its evidence', async () => {
  const outcome = await stopServerForRemoval(lockDir, {
    preserveBrainState: true,
    isAlive: () => true,
    scanProcesses: async () => ({ candidates: [], unavailable: [] }),
  });
  expect(outcome).toMatchObject({
    stopped: 0,
    failed: [],
    skipped: expect.stringContaining('unverified owner'),
  });
  expect(outcome.skipped).toContain('process 4242');
  expect(outcome.skipped).toContain('could not attribute');
  expect(readFileSync(lockPath, 'utf8')).toBe(raw);
});

test('global-only cleanup still refuses an associated live server candidate', async () => {
  await expect(
    stopServerForRemoval(lockDir, {
      preserveBrainState: true,
      isAlive: () => true,
      scanProcesses: async () => ({
        candidates: [{ lockDir: realpathSync(lockDir), pid: 4242, source: 'process-cwd' }],
        unavailable: [],
      }),
    }),
  ).rejects.toThrow('unverified');
  expect(readFileSync(lockPath, 'utf8')).toBe(raw);
});

test.skipIf(process.platform === 'win32')(
  'reads a live foreign-owned PID as unverified, not dead, when the state probe cannot see it',
  () => {
    writeFileSync(lockPath, JSON.stringify({ pid: process.pid }));
    vi.spyOn(process, 'kill').mockImplementation(() => {
      throw Object.assign(new Error('kill EPERM'), { code: 'EPERM' });
    });
    const binDir = installBlindPsProbe();
    const originalPath = process.env.PATH;
    process.env.PATH = binDir;
    try {
      expect(readProcessState(process.pid)).toEqual({ status: 'gone' });
      expect(inspectLock(lockDir, 'server', { isAlive: isLockProcessRunning })).toEqual({
        status: 'unverified-owner',
        lockPath,
        pid: process.pid,
      });
    } finally {
      process.env.PATH = originalPath;
    }
  },
);
