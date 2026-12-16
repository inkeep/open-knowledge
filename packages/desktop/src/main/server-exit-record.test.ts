import {
  existsSync,
  lstatSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { SERVER_EXIT_LOG } from '@inkeep/openknowledge-core';
import { afterEach, describe, expect, test } from 'vitest';
import { restrictFilePermissions } from '../../../../test-support/file-permissions.test-helper.ts';
import { createServerExitRecorder, type ServerExitRecord } from './server-exit-record.ts';

const tmpDirs: string[] = [];

afterEach(() => {
  for (const dir of tmpDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

function makeLockDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'ok-exit-'));
  tmpDirs.push(dir);
  return dir;
}

function makeClock(startMs = 1_000_000) {
  let ms = startMs;
  return {
    now: () => new Date(ms),
    tick: (delta: number) => {
      ms += delta;
    },
  };
}

function makeLogger() {
  const warnings: Array<{ payload: Record<string, unknown>; msg: string }> = [];
  return {
    warnings,
    logger: {
      warn: (payload: Record<string, unknown>, msg: string) => warnings.push({ payload, msg }),
    },
  };
}

function readRecord(lockDir: string): ServerExitRecord {
  return JSON.parse(readFileSync(join(lockDir, SERVER_EXIT_LOG), 'utf8')) as ServerExitRecord;
}

describe('createServerExitRecorder', () => {
  test('recordExit writes code, pid, and ISO timestamp with a null reason when none seen', () => {
    const lockDir = makeLockDir();
    const clock = makeClock();
    const recorder = createServerExitRecorder({ now: clock.now, logger: makeLogger().logger });

    recorder.recordExit({ lockDir, pid: 51502, code: 0, observer: 'utility-process' });

    const record = readRecord(lockDir);
    expect(record.pid).toBe(51502);
    expect(record.code).toBe(0);
    expect(record.reason).toBeNull();
    expect(new Date(record.at).toISOString()).toBe(record.at);
  });

  test('a null code (signal kill) is preserved', () => {
    const lockDir = makeLockDir();
    const clock = makeClock();
    const recorder = createServerExitRecorder({ now: clock.now, logger: makeLogger().logger });

    recorder.recordExit({ lockDir, pid: 999, code: null, observer: 'utility-process' });

    expect(readRecord(lockDir).code).toBeNull();
  });

  test('a signal reaches the record verbatim', () => {
    const lockDir = makeLockDir();
    const clock = makeClock();
    const recorder = createServerExitRecorder({ now: clock.now, logger: makeLogger().logger });

    recorder.recordExit({
      lockDir,
      pid: 4242,
      code: null,
      signal: 'SIGKILL',
      observer: 'detached-spawn',
    });

    const record = readRecord(lockDir);
    expect(record.signal).toBe('SIGKILL');
    expect(record.code).toBeNull();
  });

  test('an exit reported without a signal records signal null', () => {
    const lockDir = makeLockDir();
    const clock = makeClock();
    const recorder = createServerExitRecorder({ now: clock.now, logger: makeLogger().logger });

    recorder.recordExit({ lockDir, pid: 7, code: 0, observer: 'utility-process' });

    const record = readRecord(lockDir);
    expect(record.signal).toBeNull();
    expect(record.pid).toBe(7);
    expect(record.code).toBe(0);
  });

  test('the record names which host observed the death', () => {
    const lockDir = makeLockDir();
    const clock = makeClock();
    const recorder = createServerExitRecorder({ now: clock.now, logger: makeLogger().logger });

    recorder.recordExit({ lockDir, pid: 7, code: 0, observer: 'utility-process' });
    expect(readRecord(lockDir).observer).toBe('utility-process');

    recorder.recordExit({
      lockDir,
      pid: 8,
      code: null,
      signal: 'SIGKILL',
      observer: 'detached-spawn',
    });
    expect(readRecord(lockDir).observer).toBe('detached-spawn');
  });

  test('a later noteGoneReason patch preserves the signal', () => {
    const lockDir = makeLockDir();
    const clock = makeClock();
    const recorder = createServerExitRecorder({ now: clock.now, logger: makeLogger().logger });

    recorder.recordExit({
      lockDir,
      pid: 1,
      code: null,
      signal: 'SIGKILL',
      observer: 'utility-process',
    });
    clock.tick(100);
    recorder.noteGoneReason('killed');

    const record = readRecord(lockDir);
    expect(record.reason).toBe('killed');
    expect(record.signal).toBe('SIGKILL');
  });

  test('a detached-path record declines a reason that arrived before it', () => {
    const lockDir = makeLockDir();
    const clock = makeClock();
    const recorder = createServerExitRecorder({ now: clock.now, logger: makeLogger().logger });

    recorder.noteGoneReason('killed');
    clock.tick(50);
    recorder.recordExit({
      lockDir,
      pid: 1,
      code: null,
      signal: 'SIGTERM',
      observer: 'detached-spawn',
    });

    expect(readRecord(lockDir).reason).toBeNull();
    expect(readRecord(lockDir).signal).toBe('SIGTERM');
  });

  test('a reason arriving after a detached-path record does not patch it', () => {
    const lockDir = makeLockDir();
    const clock = makeClock();
    const recorder = createServerExitRecorder({ now: clock.now, logger: makeLogger().logger });

    recorder.recordExit({
      lockDir,
      pid: 1,
      code: 0,
      signal: null,
      observer: 'detached-spawn',
    });
    clock.tick(50);
    recorder.noteGoneReason('clean-exit');

    expect(readRecord(lockDir).reason).toBeNull();
  });

  test('noteGoneReason before recordExit attaches the reason', () => {
    const lockDir = makeLockDir();
    const clock = makeClock();
    const recorder = createServerExitRecorder({ now: clock.now, logger: makeLogger().logger });

    recorder.noteGoneReason('oom');
    clock.tick(50);
    recorder.recordExit({ lockDir, pid: 1, code: null, observer: 'utility-process' });

    expect(readRecord(lockDir).reason).toBe('oom');
  });

  test('recordExit before noteGoneReason patches the file within the window', () => {
    const lockDir = makeLockDir();
    const clock = makeClock();
    const recorder = createServerExitRecorder({ now: clock.now, logger: makeLogger().logger });

    recorder.recordExit({ lockDir, pid: 1, code: 1, observer: 'utility-process' });
    expect(readRecord(lockDir).reason).toBeNull();

    clock.tick(100);
    recorder.noteGoneReason('killed');

    const record = readRecord(lockDir);
    expect(record.reason).toBe('killed');
    expect(record.code).toBe(1);
    expect(record.pid).toBe(1);
  });

  test('a reason older than the correlation window is not attached to a later exit', () => {
    const lockDir = makeLockDir();
    const clock = makeClock();
    const recorder = createServerExitRecorder({ now: clock.now, logger: makeLogger().logger });

    recorder.noteGoneReason('killed');
    clock.tick(3_001);
    recorder.recordExit({ lockDir, pid: 1, code: null, observer: 'utility-process' });

    expect(readRecord(lockDir).reason).toBeNull();
  });

  test('a reason arriving after the window does not patch an earlier exit', () => {
    const lockDir = makeLockDir();
    const clock = makeClock();
    const recorder = createServerExitRecorder({ now: clock.now, logger: makeLogger().logger });

    recorder.recordExit({ lockDir, pid: 1, code: 0, observer: 'utility-process' });
    clock.tick(3_001);
    recorder.noteGoneReason('clean-exit');

    expect(readRecord(lockDir).reason).toBeNull();
  });

  test('each exit overwrites the previous record (latest death wins)', () => {
    const lockDir = makeLockDir();
    const clock = makeClock();
    const recorder = createServerExitRecorder({ now: clock.now, logger: makeLogger().logger });

    recorder.recordExit({ lockDir, pid: 1, code: 0, observer: 'utility-process' });
    clock.tick(60_000);
    recorder.recordExit({ lockDir, pid: 2, code: 1, observer: 'utility-process' });

    const record = readRecord(lockDir);
    expect(record.pid).toBe(2);
    expect(record.code).toBe(1);
  });

  test.skipIf(process.platform === 'win32')(
    'a link at the record path is replaced and the linked file is left unchanged',
    () => {
      const lockDir = makeLockDir();
      const outside = join(makeLockDir(), 'notes.txt');
      writeFileSync(outside, 'outside\n');
      symlinkSync(outside, join(lockDir, SERVER_EXIT_LOG));
      const clock = makeClock();
      const { warnings, logger } = makeLogger();
      const recorder = createServerExitRecorder({ now: clock.now, logger });

      recorder.recordExit({ lockDir, pid: 7, code: 1, observer: 'utility-process' });
      clock.tick(100);
      recorder.noteGoneReason('oom');

      expect(readFileSync(outside, 'utf8')).toBe('outside\n');
      expect(lstatSync(join(lockDir, SERVER_EXIT_LOG)).isFile()).toBe(true);
      expect(readRecord(lockDir)).toMatchObject({ pid: 7, code: 1, reason: 'oom' });
      expect(warnings).toEqual([]);
    },
  );

  test('an unwritable lockDir warns instead of throwing', () => {
    const lockDir = makeLockDir();
    const clock = makeClock();
    const { warnings, logger } = makeLogger();
    const recorder = createServerExitRecorder({ now: clock.now, logger });
    const restore = restrictFilePermissions(lockDir, 0o555, ['WriteData']);

    try {
      expect(() =>
        recorder.recordExit({
          lockDir,
          pid: 1,
          code: 1,
          observer: 'utility-process',
        }),
      ).not.toThrow();
      expect(warnings).toHaveLength(1);
      expect(warnings[0]?.payload.event).toBe('server-exit-record.write-failed');
      expect(existsSync(lockDir)).toBe(true);
      expect(existsSync(join(lockDir, SERVER_EXIT_LOG))).toBe(false);
    } finally {
      restore();
    }
  });

  test('an exit after the server removed its own session folder records nothing there and does not recreate it', () => {
    const tmp = makeLockDir();
    const sessionDir = join(tmp, 'ok-ephemeral-removed');
    const { warnings, logger } = makeLogger();
    const recorder = createServerExitRecorder({ now: makeClock().now, logger });

    recorder.recordExit({
      lockDir: join(sessionDir, '.openknowledge', 'local'),
      pid: 42,
      code: 0,
      observer: 'detached-spawn',
    });

    expect(existsSync(sessionDir)).toBe(false);
    expect(warnings).toEqual([]);
  });

  test('a throwing warn sink still cannot escape the write path', () => {
    const lockDir = makeLockDir();
    const clock = makeClock();
    const { warnings, logger } = makeLogger();
    const recorder = createServerExitRecorder({
      now: clock.now,
      logger: {
        warn: (payload, msg) => {
          logger.warn(payload, msg);
          throw new Error("EACCES: permission denied, mkdir '/x/.openknowledge/logs'");
        },
      },
    });
    const restore = restrictFilePermissions(lockDir, 0o555, ['WriteData']);

    try {
      expect(() =>
        recorder.recordExit({
          lockDir,
          pid: 1,
          code: 1,
          observer: 'utility-process',
        }),
      ).not.toThrow();
      expect(warnings).toHaveLength(1);
      expect(warnings[0]?.payload.event).toBe('server-exit-record.write-failed');
      expect(existsSync(lockDir)).toBe(true);
      expect(existsSync(join(lockDir, SERVER_EXIT_LOG))).toBe(false);
    } finally {
      restore();
    }
  });
});
