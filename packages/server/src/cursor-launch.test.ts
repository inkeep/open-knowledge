import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { delimiter, dirname, isAbsolute, join } from 'node:path';
import { afterEach, describe, expect, test, vi } from 'vitest';
import { resolveWindowsCommand } from './acp/launch.ts';
import { findCursorCommand, isPathWithinDir } from './cursor-launch.ts';
import { getLogger } from './logger.ts';

const CONTENT_DIR = '/Users/who/dragons';
const VALID_PATH = '/Users/who/dragons';
const NESTED_PATH = '/Users/who/dragons/specs/foo';

describe('isPathWithinDir', () => {
  test('rejects empty inputs', () => {
    expect(isPathWithinDir('', CONTENT_DIR, 'darwin')).toBe(false);
    expect(isPathWithinDir(VALID_PATH, '', 'darwin')).toBe(false);
  });

  test('rejects relative paths', () => {
    expect(isPathWithinDir('dragons/foo', CONTENT_DIR, 'darwin')).toBe(false);
  });

  test('accepts exact match and descendants on POSIX', () => {
    expect(isPathWithinDir(VALID_PATH, CONTENT_DIR, 'darwin')).toBe(true);
    expect(isPathWithinDir(NESTED_PATH, CONTENT_DIR, 'darwin')).toBe(true);
  });

  test('rejects parent traversal', () => {
    expect(isPathWithinDir('/Users/who/dragons/../../etc', CONTENT_DIR, 'darwin')).toBe(false);
  });

  test('rejects null bytes', () => {
    expect(isPathWithinDir('/Users/who/dragons/\0', CONTENT_DIR, 'darwin')).toBe(false);
  });

  test('rejects cross-drive paths on Windows', () => {
    expect(isPathWithinDir('D:\\foo', 'C:\\Users\\who\\dragons', 'win32')).toBe(false);
  });

  test('accepts same-drive descendants on Windows', () => {
    expect(
      isPathWithinDir('C:\\Users\\who\\dragons\\specs', 'C:\\Users\\who\\dragons', 'win32'),
    ).toBe(true);
  });
});

describe('findCursorCommand', () => {
  const made: string[] = [];
  const directory = () => {
    const dir = mkdtempSync(join(tmpdir(), 'ok-cursor-command-'));
    made.push(dir);
    return dir;
  };
  afterEach(() => {
    for (const dir of made.splice(0)) rmSync(dir, { recursive: true, force: true });
  });

  test('on Windows, finds the Cursor command line in a PATH directory', async () => {
    const elsewhere = directory();
    const bin = directory();
    writeFileSync(join(bin, 'cursor.CMD'), '@echo off\r\n');
    await expect(
      findCursorCommand(1_000, 'win32', { PATH: [elsewhere, bin].join(delimiter) }),
    ).resolves.toBe(join(bin, 'cursor.CMD'));
  });

  test('on Windows, reports no Cursor command line when no PATH directory has one', async () => {
    await expect(findCursorCommand(1_000, 'win32', { PATH: directory() })).resolves.toBeNull();
  });

  test('on Windows, looks where and in the order the agent launcher does', async () => {
    const first = directory();
    const second = directory();
    writeFileSync(join(first, 'cursor.CMD'), '@echo off\r\n');
    writeFileSync(join(first, 'cursor.BAT'), '@echo off\r\n');
    writeFileSync(join(second, 'cursor.EXE'), '');
    const PATH = [first, second].join(delimiter);
    const found = await findCursorCommand(1_000, 'win32', { PATH });
    expect(found).toBe(join(first, 'cursor.BAT'));
    expect(found).toBe(resolveWindowsCommand('cursor', PATH));
  });

  test('on Windows, a PATH directory that does not answer leaves the lookup waiting only until its time limit, then not found', async ({
    onTestFinished,
  }) => {
    vi.useFakeTimers();
    onTestFinished(() => {
      vi.useRealTimers();
    });
    const silent = directory();
    const bin = directory();
    writeFileSync(join(bin, 'cursor.CMD'), '@echo off\r\n');
    const checkFile = (candidate: string) =>
      dirname(candidate) === silent
        ? new Promise<boolean>(() => {})
        : stat(candidate).then(
            (found) => found.isFile(),
            () => false,
          );
    let settled: { found: string | null } | undefined;
    void findCursorCommand(500, 'win32', { PATH: [silent, bin].join(delimiter) }, checkFile).then(
      (found) => {
        settled = { found };
      },
    );
    await vi.advanceTimersByTimeAsync(499);
    expect(settled).toBeUndefined();
    await vi.advanceTimersByTimeAsync(1);
    expect(settled).toEqual({ found: null });
  });

  test('on Windows, a later lookup waits on a PATH directory that has still not answered instead of asking it again', async ({
    onTestFinished,
  }) => {
    vi.useFakeTimers();
    onTestFinished(() => {
      vi.useRealTimers();
    });
    const silent = directory();
    const asked: string[] = [];
    const checkFile = (candidate: string) => {
      asked.push(candidate);
      return new Promise<boolean>(() => {});
    };
    for (let attempt = 0; attempt < 2; attempt++) {
      const lookup = findCursorCommand(500, 'win32', { PATH: silent }, checkFile);
      await vi.advanceTimersByTimeAsync(500);
      await expect(lookup).resolves.toBeNull();
    }
    expect(asked).toEqual([join(silent, 'cursor.COM')]);
  });

  test('on Windows, a lookup that reached its time limit checks no further candidate when a held check later answers', async ({
    onTestFinished,
  }) => {
    vi.useFakeTimers();
    onTestFinished(() => {
      vi.useRealTimers();
    });
    const silent = directory();
    const asked: string[] = [];
    let answer: (found: boolean) => void = () => {};
    const checkFile = (candidate: string) => {
      asked.push(candidate);
      const held = Promise.withResolvers<boolean>();
      answer = held.resolve;
      return held.promise;
    };
    const lookup = findCursorCommand(500, 'win32', { PATH: silent }, checkFile);
    await vi.advanceTimersByTimeAsync(500);
    await expect(lookup).resolves.toBeNull();
    answer(false);
    await vi.advanceTimersByTimeAsync(0);
    expect(asked).toEqual([join(silent, 'cursor.COM')]);
  });

  test('on Windows, a lookup that gives up at its time limit says so in the log', async ({
    onTestFinished,
  }) => {
    vi.useFakeTimers();
    const warn = vi.spyOn(getLogger('cursor-launch'), 'warn');
    onTestFinished(() => {
      warn.mockRestore();
      vi.useRealTimers();
    });
    const silent = directory();
    const lookup = findCursorCommand(500, 'win32', { PATH: silent }, () => new Promise(() => {}));
    await vi.advanceTimersByTimeAsync(499);
    expect(warn).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    await expect(lookup).resolves.toBeNull();
    expect(warn).toHaveBeenCalledWith(
      { timeoutMs: 500 },
      'Cursor command lookup gave up at its time limit',
    );
  });

  test('on Windows, skips a relative PATH entry and reports only an absolute path', async () => {
    const bin = directory();
    const asked: string[] = [];
    const checkFile = async (candidate: string) => {
      asked.push(candidate);
      return candidate.endsWith('cursor.CMD');
    };
    await expect(
      findCursorCommand(1_000, 'win32', { PATH: ['tools', bin].join(delimiter) }, checkFile),
    ).resolves.toBe(join(bin, 'cursor.CMD'));
    expect(asked.length).toBeGreaterThan(0);
    expect(asked.filter((candidate) => !isAbsolute(candidate))).toEqual([]);
  });

  test('on Windows, finds the Cursor command line installed after an earlier lookup missed it', async () => {
    const bin = directory();
    await expect(findCursorCommand(1_000, 'win32', { PATH: bin })).resolves.toBeNull();
    writeFileSync(join(bin, 'cursor.CMD'), '@echo off\r\n');
    await expect(findCursorCommand(1_000, 'win32', { PATH: bin })).resolves.toBe(
      join(bin, 'cursor.CMD'),
    );
  });
});
