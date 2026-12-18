import { posix, win32 } from 'node:path';
import { describe, expect, test } from 'vitest';
import { escapesRoot, isWithinDir, toPosix } from './path-utils.ts';
import { withStubbedPlatform } from './platform-stub.test-helper.ts';

describe('toPosix', () => {
  test('rewrites Windows backslashes to forward slashes', () => {
    expect(toPosix('C:\\Users\\demo\\Documents\\kb\\asdf')).toBe('C:/Users/demo/Documents/kb/asdf');
    expect(toPosix('research\\notes.md')).toBe('research/notes.md');
  });

  test('is a no-op on already-POSIX paths', () => {
    expect(toPosix('research/notes.md')).toBe('research/notes.md');
    expect(toPosix('/Users/demo/kb')).toBe('/Users/demo/kb');
    expect(toPosix('')).toBe('');
  });

  test('normalizes mixed separators', () => {
    expect(toPosix('C:\\Users\\demo\\kb/asdf')).toBe('C:/Users/demo/kb/asdf');
  });
});

describe('isWithinDir', () => {
  test('a child under a Windows parent is contained on win32', async () => {
    await withStubbedPlatform('win32', async () => {
      const { isWithinDir: withinOnWindows } = await import('./path-utils.ts');
      const contentDir = 'C:\\Users\\demo\\Documents\\kb';
      expect(withinOnWindows('C:\\Users\\demo\\Documents\\kb\\asdf', contentDir)).toBe(true);
      expect(withinOnWindows('C:\\Users\\demo\\Documents\\kb/asdf', contentDir)).toBe(true);
      expect(withinOnWindows('C:\\Users\\demo\\Documents\\kb\\research\\a.md', contentDir)).toBe(
        true,
      );
    });
  });

  test('on POSIX a backslash in a sibling name cannot manufacture the parent prefix', async () => {
    await withStubbedPlatform('linux', async () => {
      const { isWithinDir: withinOnPosix } = await import('./path-utils.ts');
      expect(withinOnPosix('/Users/demo/kb\\evil.png', '/Users/demo/kb')).toBe(false);
      expect(withinOnPosix('/Users/demo/kb\\research/a.md', '/Users/demo/kb')).toBe(false);
      expect(withinOnPosix('/Users/demo/kb/legit\\name.png', '/Users/demo/kb')).toBe(true);
    });
  });

  test('the directory itself is within itself', () => {
    expect(isWithinDir('C:\\Users\\demo\\kb', 'C:\\Users\\demo\\kb')).toBe(true);
    expect(isWithinDir('/Users/demo/kb', '/Users/demo/kb')).toBe(true);
  });

  test('a sibling or escaping path is rejected on both platforms', () => {
    expect(
      isWithinDir('C:\\Users\\demo\\Documents\\kb-other\\x', 'C:\\Users\\demo\\Documents\\kb'),
    ).toBe(false);
    expect(isWithinDir('C:\\Users\\demo\\Other\\x', 'C:\\Users\\demo\\Documents\\kb')).toBe(false);
    expect(isWithinDir('/Users/demo/other/x', '/Users/demo/kb')).toBe(false);
    expect(isWithinDir('/Users/demo/kbase/x', '/Users/demo/kb')).toBe(false);
  });

  test('POSIX containment is unchanged', () => {
    expect(isWithinDir('/Users/demo/kb/research/a.md', '/Users/demo/kb')).toBe(true);
  });
});

describe('escapesRoot', () => {
  test('a path on another Windows drive escapes, because win32 relative returns it absolute', () => {
    const rel = win32.relative(
      'C:\\Users\\demo\\AppData\\Local\\Temp\\ok-ephemeral-abc',
      'E:\\Users\\demo\\Downloads',
    );
    expect(rel).toBe('E:\\Users\\demo\\Downloads');
    expect(escapesRoot(rel, win32)).toBe(true);
    expect(escapesRoot(toPosix(rel), win32)).toBe(true);
  });

  test('a child on the same Windows drive is contained', () => {
    const rel = win32.relative('C:\\Users\\demo\\kb', 'C:\\Users\\demo\\kb\\hwi_828');
    expect(escapesRoot(rel, win32)).toBe(false);
    expect(escapesRoot('', win32)).toBe(false);
  });

  test('a parent-relative path escapes on either platform', () => {
    expect(escapesRoot(win32.relative('C:\\Temp\\ok', 'C:\\Users\\demo\\Downloads'), win32)).toBe(
      true,
    );
    expect(escapesRoot(posix.relative('/tmp/ok', '/Users/demo/Downloads'), posix)).toBe(true);
    expect(escapesRoot('..', posix)).toBe(true);
  });

  test('a name that merely starts with two dots is contained', () => {
    expect(escapesRoot('..notes/a.md', posix)).toBe(false);
    expect(escapesRoot('..notes\\a.md', win32)).toBe(false);
  });

  test('a network share relative to a local drive escapes', () => {
    const rel = win32.relative('C:\\Users\\demo\\Temp\\ok', '\\\\server\\share\\Vault');
    expect(rel).toBe('\\\\server\\share\\Vault');
    expect(escapesRoot(toPosix(rel), win32)).toBe(true);
  });

  test('a drive-letter name is only absolute under win32 semantics', () => {
    expect(escapesRoot('E:/Users/demo', win32)).toBe(true);
    expect(escapesRoot('E:/Users/demo', posix)).toBe(false);
  });
});
