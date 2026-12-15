import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { resolve } from 'node:path';
import { LOCAL_DIR, OPENKNOWLEDGE_DIR } from '@inkeep/openknowledge-core';
import { afterEach, beforeEach, describe, expect, test } from 'vitest';
import { acquireServerLock, markServerLockDraining, updateServerLockPort } from './server-lock.ts';
import { resolveUiInfo } from './ui-info.ts';

let tmpDir: string;
let lockDir: string;

beforeEach(async () => {
  tmpDir = await mkdtemp(resolve(tmpdir(), 'ok-ui-info-'));
  lockDir = resolve(tmpDir, OPENKNOWLEDGE_DIR, LOCAL_DIR);
});

afterEach(async () => {
  await rm(tmpDir, { recursive: true, force: true });
});

describe('resolveUiInfo — server.lock source', () => {
  test('a server.lock advertising the ui surface yields its dialable origin', () => {
    acquireServerLock(lockDir, {
      port: 0,
      worktreeRoot: tmpDir,
      capabilities: ['http', 'ws', 'ui'],
    });
    updateServerLockPort(lockDir, 6060, 'http://127.0.0.1:6060');
    expect(resolveUiInfo({ lockDir })).toEqual({ baseUrl: 'http://127.0.0.1:6060' });
  });

  test('a server.lock with no capabilities field is treated as ui-capable (optimistic)', () => {
    acquireServerLock(lockDir, { port: 0, worktreeRoot: tmpDir });
    updateServerLockPort(lockDir, 6061, 'http://127.0.0.1:6061');
    expect(resolveUiInfo({ lockDir })).toEqual({ baseUrl: 'http://127.0.0.1:6061' });
  });

  test('a server.lock that explicitly omits the ui surface yields a null base', () => {
    acquireServerLock(lockDir, { port: 0, worktreeRoot: tmpDir, capabilities: ['http', 'ws'] });
    updateServerLockPort(lockDir, 6060, 'http://127.0.0.1:6060');
    expect(resolveUiInfo({ lockDir })).toEqual({ baseUrl: null });
  });

  test('a ui-capable server.lock with no dialable origin (pre-bind, port 0) yields a null base', () => {
    acquireServerLock(lockDir, {
      port: 0,
      worktreeRoot: tmpDir,
      capabilities: ['http', 'ws', 'ui'],
    });
    expect(resolveUiInfo({ lockDir })).toEqual({ baseUrl: null });
  });

  test('a draining ui-capable server.lock is never returned', () => {
    acquireServerLock(lockDir, {
      port: 0,
      worktreeRoot: tmpDir,
      capabilities: ['http', 'ws', 'ui'],
    });
    updateServerLockPort(lockDir, 6060, 'http://127.0.0.1:6060');
    markServerLockDraining(lockDir);
    expect(resolveUiInfo({ lockDir })).toEqual({ baseUrl: null });
  });

  test('no lock at all yields a null base', () => {
    expect(resolveUiInfo({ lockDir })).toEqual({ baseUrl: null });
  });
});
