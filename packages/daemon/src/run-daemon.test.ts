import { existsSync, mkdtempSync, readdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { FolderLockedError } from './folder-lock.ts';
import { nameRouter } from './lane.ts';
import { type RunningDaemon, runDaemon } from './run-daemon.ts';

describe('runDaemon', () => {
  let folder: string;
  let stateDir: string;
  const running: RunningDaemon[] = [];
  const tempDirs: string[] = [];

  beforeEach(() => {
    folder = realpathSync(mkdtempSync(join(tmpdir(), 'ok-daemon-run-folder-')));
    stateDir = realpathSync(mkdtempSync(join(tmpdir(), 'ok-daemon-run-state-')));
    tempDirs.push(folder, stateDir);
  });

  afterEach(async () => {
    for (const daemon of running.splice(0)) await daemon.stop();
    for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
  });

  function start(overrides: Partial<Parameters<typeof runDaemon>[0]> = {}): Promise<RunningDaemon> {
    return runDaemon({
      folder,
      serverUrl: 'http://127.0.0.1:1',
      workspaceId: 'ws-test',
      stateDir,
      onBatch: () => undefined,
      router: nameRouter,
      onAssetTouch: () => undefined,
      ...overrides,
    }).then((daemon) => {
      running.push(daemon);
      return daemon;
    });
  }

  test('binding a folder holds a lock in the state dir and writes no sidecar into the folder', async () => {
    const daemon = await start();

    expect(daemon.folder).toBe(folder);
    expect(daemon.workspaceId).toBe('ws-test');
    expect(existsSync(daemon.lockPath)).toBe(true);
    expect(daemon.lockPath.startsWith(stateDir)).toBe(true);
    expect(readdirSync(folder)).toHaveLength(0);

    await daemon.stop();
    expect(existsSync(daemon.lockPath)).toBe(true);
    const rebound = await start();
    expect(rebound.lockPath).toBe(daemon.lockPath);
  });

  test('a second daemon on an already-bound folder is refused with a clear error', async () => {
    await start();

    let error: unknown;
    try {
      await start();
    } catch (err) {
      error = err;
    }
    expect(error).toBeInstanceOf(FolderLockedError);
    expect((error as FolderLockedError).message).toContain(folder);
  });

  test('after the first daemon stops, the folder can be bound again', async () => {
    const first = await start();
    await first.stop();
    const second = await start();
    expect(existsSync(second.lockPath)).toBe(true);
  });

  test('a state directory inside the bound folder is refused', async () => {
    let error: unknown;
    try {
      await runDaemon({
        folder,
        serverUrl: 'http://127.0.0.1:1',
        workspaceId: 'ws-test',
        stateDir: join(folder, '.ok-state'),
        onBatch: () => undefined,
        router: nameRouter,
        onAssetTouch: () => undefined,
      });
    } catch (err) {
      error = err;
    }
    expect(error).toBeInstanceOf(Error);
    expect((error as Error).message).toContain('must live outside');
  });

  test('an unwatched daemon still holds the folder lock but reports no folder activity', async () => {
    const watchedFolder = realpathSync(mkdtempSync(join(tmpdir(), 'ok-daemon-run-watched-')));
    const watchedState = realpathSync(mkdtempSync(join(tmpdir(), 'ok-daemon-run-watched-state-')));
    tempDirs.push(watchedFolder, watchedState);
    const signalled = { watched: [] as string[], unwatched: [] as string[] };
    const intake = (into: string[]) => ({
      signal: (_kind: string, relPath: string) => {
        into.push(relPath);
        return null;
      },
      settle: () => undefined,
      overflow: () => undefined,
    });
    await start({ watch: false, intake: intake(signalled.unwatched) });
    running.push(
      await runDaemon({
        folder: watchedFolder,
        serverUrl: 'http://127.0.0.1:1',
        workspaceId: 'ws-watched',
        stateDir: watchedState,
        onBatch: () => undefined,
        router: nameRouter,
        onAssetTouch: () => undefined,
        intake: intake(signalled.watched),
      }),
    );

    writeFileSync(join(folder, 'note.md'), '# Note\n');
    await vi.waitFor(
      () => {
        writeFileSync(join(watchedFolder, 'note.md'), '# Note\n');
        expect(signalled.watched).toContain('note.md');
      },
      { timeout: 10_000, interval: 100 },
    );

    expect(signalled.unwatched).toEqual([]);
    await expect(start()).rejects.toBeInstanceOf(FolderLockedError);
  });

  test('binding a folder that does not exist is refused with a clear error', async () => {
    const missing = join(tmpdir(), `ok-daemon-missing-${crypto.randomUUID()}`);
    await expect(
      runDaemon({
        folder: missing,
        serverUrl: 'http://127.0.0.1:1',
        workspaceId: 'ws',
        stateDir,
        onBatch: () => undefined,
        router: nameRouter,
        onAssetTouch: () => undefined,
      }),
    ).rejects.toThrow(/does not exist/);
  });
});
