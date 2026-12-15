import { mkdirSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { DESKTOP_PRODUCTS, LOCAL_DIR } from '@inkeep/openknowledge-core';
import {
  backgroundHostPaths,
  ensurePrivateRunDir,
  readGatewayDiscovery,
} from '@inkeep/openknowledge-core/server';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { legacyServerLock } from '../../../test-support/owned-process.test-helper.ts';
import { createTempDirFactory } from '../../../test-support/temp-dir.test-helper.ts';
import { getMachineId } from './machine-id.ts';
import type { ProcessStart } from './process-identity.ts';
import {
  type LockName,
  lockFilePath,
  readProcessLock,
  readProcessLockDetailed,
} from './process-lock.ts';

const startReads = vi.hoisted(() => ({
  pids: [] as number[],
  nowMs: 0,
  holderStart: null as ProcessStart | null,
}));

vi.mock('@inkeep/openknowledge-core/server', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@inkeep/openknowledge-core/server')>();
  return {
    ...actual,
    readSystemProcessStart: (pid: number) => {
      startReads.pids.push(pid);
      return startReads.holderStart;
    },
  };
});
const LOCK_NAME: LockName = 'server';
const LOCK_READ_MAX_AGE_MS = 1_000;
const tempDir = createTempDirFactory(afterEach);

let lockDir: string;

beforeEach(() => {
  startReads.pids = [];
  startReads.nowMs += 60_000;
  vi.spyOn(performance, 'now').mockImplementation(() => startReads.nowMs);
  const startedAt = new Date();
  startReads.holderStart = { startedAtMs: startedAt.getTime(), clock: 'creation' };
  lockDir = resolve(tempDir('ok-process-lock-read-cache-'), '.ok', LOCAL_DIR);
  mkdirSync(lockDir, { recursive: true });
  writeFileSync(
    lockFilePath(lockDir, LOCK_NAME),
    JSON.stringify(
      legacyServerLock({
        pid: process.pid,
        startedAt: startedAt.toISOString(),
        machineId: getMachineId(),
        worktreeRoot: lockDir,
      }),
    ),
    'utf-8',
  );
});

afterEach(() => vi.restoreAllMocks());

describe('reading a live server lock repeatedly', () => {
  test('readProcessLock reads the holder start once inside the maximum age', () => {
    expect(readProcessLock({ lockName: LOCK_NAME, lockDir })?.pid).toBe(process.pid);
    startReads.nowMs += LOCK_READ_MAX_AGE_MS - 1;
    expect(readProcessLock({ lockName: LOCK_NAME, lockDir })?.pid).toBe(process.pid);
    expect(startReads.pids).toEqual([process.pid]);
  });

  test('readProcessLockDetailed reads the holder start once inside the maximum age', () => {
    expect(readProcessLockDetailed({ lockName: LOCK_NAME, lockDir }).status).toBe('live');
    startReads.nowMs += LOCK_READ_MAX_AGE_MS - 1;
    expect(readProcessLockDetailed({ lockName: LOCK_NAME, lockDir }).status).toBe('live');
    expect(startReads.pids).toEqual([process.pid]);
  });

  test('gateway discovery and process-lock discovery reuse the same holder start', () => {
    const paths = backgroundHostPaths(DESKTOP_PRODUCTS.cloud, tempDir('ok-gateway-start-'));
    ensurePrivateRunDir(paths);
    writeFileSync(
      paths.discoveryPath,
      JSON.stringify({
        ...legacyServerLock({
          pid: process.pid,
          startedAt: new Date().toISOString(),
          machineId: getMachineId(),
          worktreeRoot: paths.home,
          port: 24819,
        }),
        discoveryVersion: 1,
        host: 'cli',
        tokenPath: paths.tokenPath,
        controlSocket: paths.controlSocketPath,
      }),
      { mode: 0o600 },
    );
    expect(readGatewayDiscovery(paths)?.pid).toBe(process.pid);
    expect(readProcessLock({ lockName: 'gateway', lockDir: paths.runDir })?.pid).toBe(process.pid);
    expect(startReads.pids).toEqual([]);
    startReads.nowMs += 60_000;
    expect(readProcessLock({ lockName: 'gateway', lockDir: paths.runDir })?.pid).toBe(process.pid);
    expect(startReads.pids).toEqual([process.pid]);
  });

  test('reads the holder start again once the reading reaches the maximum age', () => {
    readProcessLock({ lockName: LOCK_NAME, lockDir });
    startReads.nowMs += LOCK_READ_MAX_AGE_MS;
    readProcessLockDetailed({ lockName: LOCK_NAME, lockDir });
    expect(startReads.pids).toEqual([process.pid, process.pid]);
  });
});
