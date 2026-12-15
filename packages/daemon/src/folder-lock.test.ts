import { execFileSync, spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, test } from 'vitest';
import {
  FolderLock,
  FolderLockedError,
  folderLockPath,
  readFolderLockHolder,
} from './folder-lock.ts';

function deadPid(): number {
  const out = execFileSync(process.execPath, ['-e', 'process.stdout.write(String(process.pid))']);
  return Number(out.toString());
}

function planLock(lockPath: string, record: object): void {
  mkdirSync(dirname(lockPath), { recursive: true });
  writeFileSync(lockPath, JSON.stringify(record), 'utf-8');
}

describe('FolderLock', () => {
  let folder: string;
  let stateDir: string;
  const held: FolderLock[] = [];

  beforeEach(() => {
    folder = mkdtempSync(join(tmpdir(), 'ok-daemon-lock-folder-'));
    stateDir = mkdtempSync(join(tmpdir(), 'ok-daemon-lock-state-'));
  });

  afterEach(() => {
    for (const lock of held.splice(0)) lock.release();
    for (const dir of [folder, stateDir]) rmSync(dir, { recursive: true, force: true });
  });

  function acquire(): FolderLock {
    const lock = FolderLock.acquire({ folder, stateDir });
    held.push(lock);
    return lock;
  }

  test('the holder of a folder lock is read back with its pid and lock path', () => {
    const lock = acquire();
    expect(readFolderLockHolder(folder, stateDir)).toEqual({
      pid: process.pid,
      startedAt: expect.any(String),
      lockPath: lock.lockPath,
    });
  });

  test('no holder is read for a folder that was never locked or no longer exists', () => {
    expect(readFolderLockHolder(folder, stateDir)).toBeNull();
    rmSync(folder, { recursive: true, force: true });
    expect(readFolderLockHolder(folder, stateDir)).toBeNull();
  });

  test('the lock file lands in the state directory, never in the bound folder', () => {
    const lock = acquire();
    expect(lock.lockPath.startsWith(stateDir)).toBe(true);
    expect(lock.lockPath.startsWith(folder)).toBe(false);
    expect(readdirSync(folder)).toHaveLength(0);
  });

  test('a second acquire on a live lock is refused with an error naming the folder', () => {
    acquire();
    let error: unknown;
    try {
      FolderLock.acquire({ folder, stateDir });
    } catch (err) {
      error = err;
    }
    expect(error).toBeInstanceOf(FolderLockedError);
    const locked = error as FolderLockedError;
    expect(locked.message).toContain(folder);
    expect(locked.message).toContain('pid');
    expect(locked.holderPid).toBe(process.pid);
  });

  test('releasing the lock lets the same folder be acquired again', () => {
    const first = acquire();
    first.release();
    expect(() => acquire()).not.toThrow();
  });

  test('a stale lock left by a dead process is taken over rather than blocking', () => {
    const lockPath = folderLockPath(folder, stateDir);
    planLock(lockPath, { pid: deadPid(), folder, startedAt: new Date(0).toISOString() });

    acquire();

    const record = JSON.parse(readFileSync(lockPath, 'utf-8')) as { pid: number };
    expect(record.pid).toBe(process.pid);
    expect(() => FolderLock.acquire({ folder, stateDir })).toThrow(FolderLockedError);
  });

  test('a lock with a structurally impossible pid never blocks a restart', () => {
    const lockPath = folderLockPath(folder, stateDir);
    planLock(lockPath, { pid: 1, folder, startedAt: new Date(0).toISOString() });

    expect(() => acquire()).not.toThrow();
    const record = JSON.parse(readFileSync(lockPath, 'utf-8')) as { pid: number };
    expect(record.pid).toBe(process.pid);
  });

  test('a corrupt (non-JSON) lock file is treated as stale and replaced', () => {
    const lockPath = folderLockPath(folder, stateDir);
    mkdirSync(dirname(lockPath), { recursive: true });
    writeFileSync(lockPath, 'not json at all', 'utf-8');

    expect(() => acquire()).not.toThrow();
    const record = JSON.parse(readFileSync(lockPath, 'utf-8')) as { pid: number };
    expect(record.pid).toBe(process.pid);
  });

  test('two different folders take independent locks', () => {
    const otherFolder = mkdtempSync(join(tmpdir(), 'ok-daemon-lock-folder2-'));
    try {
      const a = FolderLock.acquire({ folder, stateDir });
      held.push(a);
      const b = FolderLock.acquire({ folder: otherFolder, stateDir });
      held.push(b);
      expect(a.lockPath).not.toBe(b.lockPath);
    } finally {
      rmSync(otherFolder, { recursive: true, force: true });
    }
  });

  test('a brain lock refuses a second folder for the same brain and names the holding folder', () => {
    const otherFolder = mkdtempSync(join(tmpdir(), 'ok-daemon-lock-folder2-'));
    try {
      const holder = FolderLock.acquireBrain({ folder, stateDir, projectId: 'project-a' });
      held.push(holder);
      held.push(FolderLock.acquireBrain({ folder, stateDir, projectId: 'project-b' }));
      let error: unknown;
      try {
        FolderLock.acquireBrain({ folder: otherFolder, stateDir, projectId: 'project-a' });
      } catch (err) {
        error = err;
      }
      expect(error).toBeInstanceOf(FolderLockedError);
      expect(error).toMatchObject({ holderPid: process.pid, holderFolder: holder.folder });
      holder.release();
      held.push(FolderLock.acquireBrain({ folder: otherFolder, stateDir, projectId: 'project-a' }));
    } finally {
      rmSync(otherFolder, { recursive: true, force: true });
    }
  });

  test('a move or deletion reserves the brain across its server stopping', () => {
    const config = { projectId: 'project-a', stateDir };
    const server = FolderLock.acquireBrain({ ...config, folder });
    held.push(server);
    const move = FolderLock.holdBrainLifecycle(config);
    if ('heldBy' in move) throw new Error('The server blocked a move.');
    try {
      server.release();
      expect(FolderLock.holdBrainLifecycle(config)).toEqual({ heldBy: process.pid });
    } finally {
      move.release();
    }
    const deletion = FolderLock.holdBrainLifecycle(config);
    if ('heldBy' in deletion) throw new Error('The finished move blocked deletion.');
    deletion.release();
  });

  test('a brain lock held by its id alone, with no folder, keeps the brain from opening until it is released', () => {
    const hold = FolderLock.holdBrain({ projectId: 'project-a', stateDir });
    if (!('release' in hold)) throw new Error(`the hold was refused: ${JSON.stringify(hold)}`);
    let error: unknown;
    try {
      FolderLock.acquireBrain({ folder, stateDir, projectId: 'project-a' });
    } catch (err) {
      error = err;
    }
    expect(error).toBeInstanceOf(FolderLockedError);
    expect(error).toMatchObject({ holderPid: process.pid, holderFolder: null });
    held.push(FolderLock.acquireBrain({ folder, stateDir, projectId: 'project-b' }));
    hold.release();
    hold.release();
    held.push(FolderLock.acquireBrain({ folder, stateDir, projectId: 'project-a' }));
  });

  test('a hold by id is refused while a folder holds the brain, and names the holding process', () => {
    held.push(FolderLock.acquireBrain({ folder, stateDir, projectId: 'project-a' }));
    expect(FolderLock.holdBrain({ projectId: 'project-a', stateDir })).toEqual({
      heldBy: process.pid,
    });
  });

  test('a held lock whose record cannot be read reports its holder folder as unknown', () => {
    const holder = acquire();
    writeFileSync(holder.lockPath, 'not json at all', 'utf-8');
    let error: unknown;
    try {
      FolderLock.acquire({ folder, stateDir });
    } catch (err) {
      error = err;
    }
    expect(error).toBeInstanceOf(FolderLockedError);
    expect(error).toMatchObject({ holderPid: 0, holderFolder: null });
  });

  test('release does not remove a lock another process took over', () => {
    const lock = acquire();
    const lockPath = lock.lockPath;
    writeFileSync(lockPath, JSON.stringify({ pid: 424242, folder, startedAt: '' }), 'utf-8');
    lock.release();
    const record = JSON.parse(readFileSync(lockPath, 'utf-8')) as { pid: number };
    expect(record.pid).toBe(424242);
  });

  test('process death releases ownership even when its metadata is corrupt', async () => {
    const lockPath = folderLockPath(folder, stateDir);
    planLock(lockPath, {});
    const nativeModule = createRequire(import.meta.url).resolve(
      '@inkeep/openknowledge-native-config',
    );
    const child = spawn(
      process.execPath,
      [
        '-e',
        `
      const { FileLock } = require(process.argv[1]);
      global.lease = new FileLock(process.argv[2]);
      process.stdout.write('held');
      setInterval(() => {}, 1000);
    `,
        nativeModule,
        lockPath,
      ],
      { stdio: ['ignore', 'pipe', 'pipe'] },
    );
    try {
      await once(child.stdout, 'data');
      writeFileSync(lockPath, 'partial metadata');
      expect(() => acquire()).toThrow(FolderLockedError);
      const exited = once(child, 'exit');
      child.kill('SIGKILL');
      await exited;
      expect(() => acquire()).not.toThrow();
    } finally {
      child.kill('SIGKILL');
    }
  });
});
