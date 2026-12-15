import { mkdirSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { resolve } from 'node:path';
import { describe, expect, test } from 'vitest';
import {
  acquireServerLock,
  readServerLock,
  releaseServerLock,
  updateServerLockPort,
} from './server-lock.ts';

describe('server.lock — the Desktop attach advertisement', () => {
  test('port sentinel: acquire writes 0, updateServerLockPort stamps the bound port, release unlinks', async () => {
    const tmp = await mkdtemp(resolve(tmpdir(), 'ok-attach-sentinel-'));
    try {
      const lockDir = resolve(tmp, '.openknowledge', 'local');
      mkdirSync(lockDir, { recursive: true });

      acquireServerLock(lockDir, { port: 0, worktreeRoot: tmp });
      expect(readServerLock(lockDir)?.port).toBe(0);

      updateServerLockPort(lockDir, 24_680);
      expect(readServerLock(lockDir)?.port).toBe(24_680);

      releaseServerLock(lockDir);
      expect(readServerLock(lockDir)).toBeNull();
    } finally {
      await rm(tmp, { recursive: true, force: true });
    }
  });
});
