import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { hostname, tmpdir } from 'node:os';
import { resolve } from 'node:path';
import { LOCAL_DIR } from '@inkeep/openknowledge-core';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { readServerLock, ServerLockCollisionError } from '../server-lock.ts';
import { LocalLease, withLocalDiscoveryLease } from './local-lease.ts';

function aliveForeignPid(): number {
  if (process.ppid > 1 && process.ppid !== process.pid) return process.ppid;
  for (let candidate = process.pid + 1; candidate < process.pid + 5000; candidate++) {
    try {
      process.kill(candidate, 0);
      return candidate;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'EPERM') return candidate;
    }
  }
  throw new Error('aliveForeignPid: could not find a live foreign pid for the test');
}

let tmpDir: string;
let lockDir: string;

beforeEach(async () => {
  tmpDir = await mkdtemp(resolve(tmpdir(), 'ok-local-lease-'));
  lockDir = resolve(tmpDir, '.openknowledge', LOCAL_DIR);
});

test('local discovery and canonical leases both drain and release', async () => {
  const canonical = { markDraining: vi.fn(async () => {}), release: vi.fn(async () => {}) };
  const local = { markDraining: vi.fn(async () => {}), release: vi.fn(async () => {}) };
  const lease = withLocalDiscoveryLease(
    { acquire: async () => canonical },
    { acquire: async () => local },
  );
  const handle = await lease.acquire();
  await handle.markDraining();
  await handle.release();
  expect(canonical.markDraining).toHaveBeenCalledOnce();
  expect(local.markDraining).toHaveBeenCalledOnce();
  expect(canonical.release).toHaveBeenCalledOnce();
  expect(local.release).toHaveBeenCalledOnce();
});

test('a canonical acquisition failure releases the discovery claim', async () => {
  const local = { markDraining: vi.fn(async () => {}), release: vi.fn(async () => {}) };
  const lease = withLocalDiscoveryLease(
    {
      acquire: async () => {
        throw new Error('fenced');
      },
    },
    { acquire: async () => local },
  );
  await expect(lease.acquire()).rejects.toThrow('fenced');
  expect(local.release).toHaveBeenCalledOnce();
});

test('canonical release failure still releases local discovery', async () => {
  const local = { markDraining: vi.fn(async () => {}), release: vi.fn(async () => {}) };
  const lease = withLocalDiscoveryLease(
    {
      acquire: async () => ({
        markDraining: async () => {},
        release: async () => {
          throw new Error('release failed');
        },
      }),
    },
    { acquire: async () => local },
  );
  const handle = await lease.acquire();
  await expect(handle.release()).rejects.toThrow('release failed');
  expect(local.release).toHaveBeenCalledOnce();
});

afterEach(async () => {
  await rm(tmpDir, { recursive: true, force: true });
});

describe('LocalLease', () => {
  test('acquire() writes the real server.lock with the init metadata', async () => {
    const lease = new LocalLease({
      lockDir,
      init: { port: 5173, worktreeRoot: tmpDir, kind: 'interactive', capabilities: ['http', 'ws'] },
    });

    await lease.acquire();

    const md = readServerLock(lockDir);
    expect(md).not.toBeNull();
    expect(md?.pid).toBe(process.pid);
    expect(md?.port).toBe(5173);
    expect(md?.worktreeRoot).toBe(tmpDir);
  });

  test('acquire() throws ServerLockCollisionError when a live foreign holder owns the lock', () => {
    mkdirSync(lockDir, { recursive: true });
    writeFileSync(
      resolve(lockDir, 'server.lock'),
      JSON.stringify({
        pid: aliveForeignPid(),
        hostname: hostname(),
        port: 9999,
        startedAt: new Date().toISOString(),
        worktreeRoot: tmpDir,
      }),
      'utf-8',
    );

    const lease = new LocalLease({ lockDir, init: { port: 0, worktreeRoot: tmpDir } });
    expect(() => lease.acquire()).toThrow(ServerLockCollisionError);
  });

  test('handle.markDraining() marks the real server.lock draining', async () => {
    const lease = new LocalLease({ lockDir, init: { port: 5173, worktreeRoot: tmpDir } });
    const handle = await lease.acquire();
    expect(readServerLock(lockDir)?.draining).toBeFalsy();

    await handle.markDraining();

    expect(readServerLock(lockDir)?.draining).toBe(true);
  });

  test('handle.release() drops the claim while the lock file survives to exit', async () => {
    const lease = new LocalLease({ lockDir, init: { port: 5173, worktreeRoot: tmpDir } });
    const handle = await lease.acquire();

    await handle.release();

    expect(existsSync(resolve(lockDir, 'server.lock'))).toBe(true);
    expect(readServerLock(lockDir)?.draining).toBe(true);
  });
});
