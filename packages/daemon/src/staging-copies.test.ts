import { randomUUID } from 'node:crypto';
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { lstat, unlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { runningAsRoot } from '../../../test-support/capabilities.test-helper.ts';
import { CustodyStore } from './custody-store.ts';
import { fileIdOf } from './file-id.ts';
import { FolderLock, FolderLockedError } from './folder-lock.ts';
import { FolderSyncIdentitySlot } from './folder-sync/identity.ts';
import type { DaemonLogger } from './logger.ts';
import { StagingCopies } from './staging-copies.ts';
import { SyncCoordinator } from './sync-coordinator.ts';

const WS = 'ws-staging';
const KILLED_RUN = 'run-that-was-killed';
const CANNOT_DENY_ACCESS = runningAsRoot || process.platform === 'win32';

interface LogLine {
  readonly level: 'debug' | 'info' | 'warn' | 'error';
  readonly obj: object;
  readonly msg: string | undefined;
}

function capturingLogger(): { logger: DaemonLogger; lines: LogLine[] } {
  const lines: LogLine[] = [];
  const at = (level: LogLine['level']) => (obj: object, msg?: string) => {
    lines.push({ level, obj, msg });
  };
  return {
    logger: { debug: at('debug'), info: at('info'), warn: at('warn'), error: at('error') },
    lines,
  };
}

function staged(target: string): string {
  return `${target}.tmp.${randomUUID()}`;
}

describe('recovering the staging copies an earlier run left in the bound folder', () => {
  let folder: string;
  let stateDir: string;
  let custody: CustodyStore;
  let log: ReturnType<typeof capturingLogger>;
  const lockedDirs: string[] = [];

  beforeEach(() => {
    folder = realpathSync(mkdtempSync(join(tmpdir(), 'ok-staging-copies-folder-')));
    stateDir = realpathSync(mkdtempSync(join(tmpdir(), 'ok-staging-copies-state-')));
    custody = CustodyStore.open(join(stateDir, 'custody.db'));
    log = capturingLogger();
  });

  afterEach(() => {
    custody.close();
    for (const dir of lockedDirs.splice(0)) chmodSync(dir, 0o755);
    rmSync(folder, { recursive: true, force: true });
    rmSync(stateDir, { recursive: true, force: true });
  });

  function nextRun(fs?: ConstructorParameters<typeof StagingCopies>[0]['fs']): StagingCopies {
    return new StagingCopies({
      custody,
      workspaceId: WS,
      boundFolder: folder,
      logger: log.logger,
      ...(fs === undefined ? {} : { fs }),
    });
  }

  function record(relPath: string, workspaceId = WS): void {
    custody.recordStagingCopy(workspaceId, { relPath, runId: KILLED_RUN, recordedMs: 1 });
  }

  function leftBehind(
    relPath: string,
    content: string,
    opts: { inode?: 'recorded' | 'unrecorded'; workspaceId?: string } = {},
  ): string {
    const abs = join(folder, relPath);
    mkdirSync(dirname(abs), { recursive: true });
    record(relPath, opts.workspaceId);
    writeFileSync(abs, content, { flag: 'wx' });
    if (opts.inode !== 'unrecorded') {
      custody.identifyStagingCopy(
        opts.workspaceId ?? WS,
        relPath,
        fileIdOf(lstatSync(abs, { bigint: true })),
      );
    }
    return abs;
  }

  function lock(dir: string, mode: number): void {
    chmodSync(dir, mode);
    lockedDirs.push(dir);
  }

  function unlock(dir: string): void {
    chmodSync(dir, 0o755);
    lockedDirs.splice(lockedDirs.indexOf(dir), 1);
  }

  function recordedPaths(workspaceId = WS): string[] {
    return custody.stagingCopies(workspaceId).map((copy) => copy.relPath);
  }

  function linesAt(level: LogLine['level']): LogLine[] {
    return log.lines.filter((line) => line.level === level);
  }

  test('a copy that still holds the inode the earlier run recorded is removed and its record dropped', async () => {
    const copy = leftBehind(staged('photo.png'), 'the first bytes of a download');

    await nextRun().recoverLeftBehind();

    expect(existsSync(copy)).toBe(false);
    expect(recordedPaths()).toEqual([]);
  });

  test('a copy without an inode keeps its bytes and durable ownership record even while empty', async () => {
    const empty = leftBehind(staged('empty.png'), '', { inode: 'unrecorded' });
    const written = leftBehind(staged('written.png'), 'bytes nobody recorded', {
      inode: 'unrecorded',
    });

    await nextRun().recoverLeftBehind();

    expect(linesAt('warn').map((line) => line.obj)).toEqual([
      { relPath: empty.slice(folder.length + 1) },
      { relPath: written.slice(folder.length + 1) },
    ]);
    expect(linesAt('warn').every((line) => line.msg?.includes('manually remove'))).toBe(true);
    expect(existsSync(empty)).toBe(true);
    expect(readFileSync(written, 'utf8')).toBe('bytes nobody recorded');
    expect(recordedPaths().sort()).toEqual(
      [empty, written].map((path) => path.slice(folder.length + 1)).sort(),
    );
    rmSync(empty);
    rmSync(written);
    await nextRun().recoverLeftBehind();
    expect(recordedPaths()).toEqual([]);
  });

  test.each(['recorded', 'unrecorded'] as const)(
    'a foreign empty replacement survives recovery with %s original identity',
    async (inode) => {
      const copy = leftBehind(staged('unknown.png'), '', { inode });
      const replacement = join(folder, 'foreign-empty');
      writeFileSync(replacement, '');
      const identity = lstatSync(replacement).ino;
      renameSync(replacement, copy);
      await nextRun().recoverLeftBehind();
      expect(existsSync(copy)).toBe(true);
      expect(lstatSync(copy).ino).toBe(identity);
      if (inode === 'unrecorded') expect(custody.stagingCopies(WS)).toMatchObject([{ ino: null }]);
      else expect(custody.stagingCopies(WS)).toEqual([]);
    },
  );

  test('a file a user saved over a recorded name keeps its bytes and the record is dropped', async () => {
    const copy = leftBehind(staged('saved-over.png'), 'the first bytes of a download');
    const recordedIno = custody.stagingCopies(WS)[0]?.ino;
    const save = join(folder, 'save-in-progress');
    writeFileSync(save, 'the user bytes');
    renameSync(save, copy);
    expect(fileIdOf(lstatSync(copy, { bigint: true }))).not.toBe(recordedIno);

    await nextRun().recoverLeftBehind();

    expect(readFileSync(copy, 'utf8')).toBe('the user bytes');
    expect(recordedPaths()).toEqual([]);
  });

  test('a recorded name that holds nothing any more, or sits under what is now a file, drops its record', async () => {
    record(staged('gone.png'));
    writeFileSync(join(folder, 'blocked'), 'a file where a folder was');
    record(`blocked/${staged('inner.png')}`);

    await nextRun().recoverLeftBehind();

    expect(readFileSync(join(folder, 'blocked'), 'utf8')).toBe('a file where a folder was');
    expect(recordedPaths()).toEqual([]);
    expect(log.lines).toEqual([]);
  });

  test('a symlink at a recorded name is left even when its own inode was recorded, and the record is dropped', async () => {
    const relPath = staged('dangling.png');
    const link = join(folder, relPath);
    record(relPath);
    symlinkSync(join(folder, 'nowhere.png'), link);
    custody.identifyStagingCopy(WS, relPath, fileIdOf(lstatSync(link, { bigint: true })));

    await nextRun().recoverLeftBehind();

    expect(lstatSync(link).isSymbolicLink()).toBe(true);
    expect(recordedPaths()).toEqual([]);
  });

  test('a symlink at a recorded name pointing inside the folder and a directory at a recorded name are left, and their records dropped', async () => {
    const target = join(folder, 'real.png');
    writeFileSync(target, 'the real bytes');
    const aliasRel = staged('alias.png');
    record(aliasRel);
    symlinkSync(target, join(folder, aliasRel));
    custody.identifyStagingCopy(WS, aliasRel, fileIdOf(lstatSync(target, { bigint: true })));
    const dirRel = staged('folder.png');
    record(dirRel);
    mkdirSync(join(folder, dirRel));
    writeFileSync(join(folder, dirRel, 'kept.txt'), 'inside');
    custody.identifyStagingCopy(
      WS,
      dirRel,
      fileIdOf(lstatSync(join(folder, dirRel), { bigint: true })),
    );

    await nextRun().recoverLeftBehind();

    expect(readFileSync(target, 'utf8')).toBe('the real bytes');
    expect(lstatSync(join(folder, aliasRel)).isSymbolicLink()).toBe(true);
    expect(readFileSync(join(folder, dirRel, 'kept.txt'), 'utf8')).toBe('inside');
    expect(recordedPaths()).toEqual([]);
    expect(linesAt('warn')).toEqual([]);
  });

  test('a recorded name under a symlink cycle drops its record', async () => {
    const loop = join(folder, 'loop');
    symlinkSync(loop, loop);
    record(`loop/${staged('inner.png')}`);

    await nextRun().recoverLeftBehind();

    expect(recordedPaths()).toEqual([]);
    expect(linesAt('warn')).toEqual([]);
  });

  test.skipIf(CANNOT_DENY_ACCESS)(
    'a copy recovery cannot reach or remove keeps its record, is warned about, does not fail recovery, and is removed by a later run',
    async () => {
      const lockedDir = join(folder, 'locked');
      const sealedDir = join(folder, 'sealed');
      const inLocked = leftBehind(`locked/${staged('inner.png')}`, 'bytes in a read-only folder');
      const inSealed = leftBehind(
        `sealed/${staged('inner.png')}`,
        'bytes in a folder nobody can enter',
      );
      lock(lockedDir, 0o555);
      lock(sealedDir, 0o000);

      await nextRun().recoverLeftBehind();

      expect(recordedPaths().sort()).toEqual(
        [inLocked, inSealed].map((abs) => abs.slice(folder.length + 1)).sort(),
      );
      expect(linesAt('warn').map((line) => line.msg)).toEqual([
        'a staging copy an earlier run left could not be recovered',
        'a staging copy an earlier run left could not be recovered',
      ]);
      unlock(lockedDir);
      unlock(sealedDir);
      expect(existsSync(inLocked) && existsSync(inSealed)).toBe(true);

      await nextRun().recoverLeftBehind();

      expect(existsSync(inLocked)).toBe(false);
      expect(existsSync(inSealed)).toBe(false);
      expect(recordedPaths()).toEqual([]);
    },
  );

  test('a failed per-copy journal drop is logged, keeps its record, and does not block later copies or restart recovery', async () => {
    const first = staged('first.png');
    const second = staged('second.png');
    const firstAbs = leftBehind(first, 'first owned bytes');
    const secondAbs = leftBehind(second, 'second owned bytes');
    const error = new Error('SQLITE_BUSY: staging record could not be dropped');
    const actualDrop = custody.dropStagingCopy.bind(custody);
    const drop = vi.spyOn(custody, 'dropStagingCopy').mockImplementation((workspace, path) => {
      if (path === first) throw error;
      return actualDrop(workspace, path);
    });
    try {
      await expect(nextRun().recoverLeftBehind()).resolves.toBeUndefined();
      expect(existsSync(firstAbs)).toBe(false);
      expect(existsSync(secondAbs)).toBe(false);
      expect(recordedPaths()).toEqual([first]);
      expect(linesAt('warn')).toContainEqual({
        level: 'warn',
        obj: { err: error, relPath: first },
        msg: 'a staging copy an earlier run left could not be recovered',
      });
    } finally {
      drop.mockRestore();
    }
    custody.close();
    custody = CustodyStore.open(join(stateDir, 'custody.db'));
    await nextRun().recoverLeftBehind();
    expect(recordedPaths()).toEqual([]);
  });

  test('a copy another process removes between the check and the removal drops its record without a warning', async () => {
    const copy = leftBehind(staged('raced.png'), 'the first bytes of a download');
    const removedByAnother = {
      lstat,
      unlink: async (absPath: string) => {
        await unlink(absPath);
        await unlink(absPath);
      },
    };

    await nextRun(removedByAnother).recoverLeftBehind();

    expect(existsSync(copy)).toBe(false);
    expect(recordedPaths()).toEqual([]);
    expect(linesAt('warn')).toEqual([]);
  });

  test('a copy this run recorded is left to it, while the next run removes it', async () => {
    const thisRun = nextRun();
    const relPath = `nested/dir/${staged('mine.png')}`;
    const copy = join(folder, relPath);
    mkdirSync(dirname(copy), { recursive: true });
    thisRun.begin(copy);
    writeFileSync(copy, 'bytes still arriving', { flag: 'wx' });
    thisRun.created(copy, fileIdOf(lstatSync(copy, { bigint: true })));

    await thisRun.recoverLeftBehind();

    expect(readFileSync(copy, 'utf8')).toBe('bytes still arriving');
    expect(custody.stagingCopies(WS)).toEqual([
      {
        relPath,
        runId: expect.any(String),
        ino: fileIdOf(lstatSync(copy, { bigint: true })),
        recordedMs: expect.any(Number),
      },
    ]);
    expect(log.lines).toEqual([]);

    await nextRun().recoverLeftBehind();

    expect(existsSync(copy)).toBe(false);
    expect(recordedPaths()).toEqual([]);
  });

  test('recording a staging name that is already recorded fails', () => {
    const thisRun = nextRun();
    const copy = join(folder, staged('twice.png'));
    thisRun.begin(copy);

    expect(() => thisRun.begin(copy)).toThrow();
    expect(recordedPaths()).toHaveLength(1);
  });

  test("another workspace's records and copies are left for that workspace's next run", async () => {
    const ours = leftBehind(staged('ours.png'), 'this workspace');
    const theirsRel = staged('theirs.png');
    const theirs = leftBehind(theirsRel, 'another workspace', { workspaceId: 'ws-other' });

    await nextRun().recoverLeftBehind();

    expect(existsSync(ours)).toBe(false);
    expect(readFileSync(theirs, 'utf8')).toBe('another workspace');
    expect(recordedPaths('ws-other')).toEqual([theirsRel]);
  });

  test('nothing is reported when no earlier run left a copy', async () => {
    await nextRun().recoverLeftBehind();

    expect(log.lines).toEqual([]);
  });

  test.skipIf(CANNOT_DENY_ACCESS)(
    'one line reports how many copies were removed, left and could not be recovered',
    async () => {
      leftBehind(staged('removed.png'), 'the first bytes of a download');
      leftBehind(staged('left.png'), 'bytes nobody recorded', { inode: 'unrecorded' });
      const lockedDir = join(folder, 'locked');
      leftBehind(`locked/${staged('failed.png')}`, 'bytes in a read-only folder');
      lock(lockedDir, 0o555);

      await nextRun().recoverLeftBehind();

      expect(linesAt('info')).toEqual([
        {
          level: 'info',
          obj: { event: 'staging.recovered', removed: 1, kept: 1, failed: 1 },
          msg: 'staging copies earlier runs left were recovered',
        },
      ]);
    },
  );

  test('a start refused because another run holds the folder leaves that run’s staging copy and its record in place', async () => {
    const relPath = staged('photo.png');
    const copy = leftBehind(relPath, 'bytes the running daemon is still writing');
    const running = FolderLock.acquire({ folder, stateDir });
    try {
      await expect(
        SyncCoordinator.start({
          folderSync: { identity: new FolderSyncIdentitySlot() },
          folder,
          serverUrl: 'http://127.0.0.1:1',
          workspaceId: WS,
          stateDir,
          logger: log.logger,
        }),
      ).rejects.toBeInstanceOf(FolderLockedError);
    } finally {
      running.release();
    }

    expect(readFileSync(copy, 'utf8')).toBe('bytes the running daemon is still writing');
    expect(recordedPaths()).toEqual([relPath]);
  });

  test('a custody read that fails fails recovery', async () => {
    const closed = CustodyStore.open(join(stateDir, 'closed.db'));
    closed.close();
    const recovery = new StagingCopies({
      custody: closed,
      workspaceId: WS,
      boundFolder: folder,
      logger: log.logger,
    });

    await expect(recovery.recoverLeftBehind()).rejects.toThrow();
  });

  test('a record that cannot be dropped is logged after its copy is removed, and a later run drops it', async () => {
    const copy = leftBehind(staged('photo.png'), 'the first bytes of a download');
    const holder = new DatabaseSync(join(stateDir, 'custody.db'));
    holder.exec('PRAGMA busy_timeout = 10000');
    holder.exec('BEGIN IMMEDIATE');
    try {
      await nextRun().recoverLeftBehind();
    } finally {
      holder.exec('ROLLBACK');
      holder.close();
    }

    expect(linesAt('warn')).toContainEqual(
      expect.objectContaining({
        obj: expect.objectContaining({
          err: expect.objectContaining({ message: expect.stringMatching(/database is locked/) }),
        }),
        msg: 'a staging copy an earlier run left could not be recovered',
      }),
    );
    expect(existsSync(copy)).toBe(false);
    expect(recordedPaths()).toHaveLength(1);

    await nextRun().recoverLeftBehind();

    expect(recordedPaths()).toEqual([]);
  }, 20_000);
});
