import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, join, relative } from 'node:path';
import { describe, expect, test, vi } from 'vitest';
import {
  compareSemver,
  detectGit,
  fallbackPaths,
  MIN_GIT_VERSION,
  parseGitVersion,
  resolveOnPath,
} from './git-preflight.ts';

describe('parseGitVersion', () => {
  test('parses canonical Linux/macOS output', () => {
    expect(parseGitVersion('git version 2.39.3\n')).toBe('2.39.3');
  });

  test('parses Apple Git vendor suffix', () => {
    expect(parseGitVersion('git version 2.39.3 (Apple Git-145)\n')).toBe('2.39.3');
  });

  test('parses Git for Windows vendor suffix', () => {
    expect(parseGitVersion('git version 2.45.0.windows.1\n')).toBe('2.45.0');
  });

  test('parses MinGit nested suffix', () => {
    expect(parseGitVersion('git version 2.45.0.1.windows.1\n')).toBe('2.45.0');
  });

  test('returns null for empty stdout', () => {
    expect(parseGitVersion('')).toBeNull();
  });

  test('returns null for malformed output', () => {
    expect(parseGitVersion('not a git version string')).toBeNull();
    expect(parseGitVersion('git version foo.bar.baz')).toBeNull();
    expect(parseGitVersion('git version 2.39')).toBeNull();
  });
});

describe('compareSemver', () => {
  test('returns negative when a < b', () => {
    expect(compareSemver('2.20.0', '2.31.0')).toBeLessThan(0);
    expect(compareSemver('2.31.0', '2.31.1')).toBeLessThan(0);
    expect(compareSemver('1.99.99', '2.0.0')).toBeLessThan(0);
  });

  test('returns positive when a > b', () => {
    expect(compareSemver('2.31.0', '2.20.0')).toBeGreaterThan(0);
    expect(compareSemver('2.31.1', '2.31.0')).toBeGreaterThan(0);
    expect(compareSemver('3.0.0', '2.99.99')).toBeGreaterThan(0);
  });

  test('returns zero when equal', () => {
    expect(compareSemver('2.31.0', '2.31.0')).toBe(0);
    expect(compareSemver('0.0.0', '0.0.0')).toBe(0);
  });

  test('treats missing components as zero', () => {
    expect(compareSemver('2.31', '2.31.0')).toBe(0);
    expect(compareSemver('2', '2.0.0')).toBe(0);
  });

  test('handles non-numeric components by defaulting to 0 (same as missing)', () => {
    expect(compareSemver('2.31.abc', '2.31.0')).toBe(0);
    expect(compareSemver('2.31.0', '2.31.abc')).toBe(0);
  });
});

describe('fallbackPaths', () => {
  test('macOS includes Apple Silicon brew path first', () => {
    const paths = fallbackPaths('darwin');
    expect(paths[0]).toBe('/opt/homebrew/bin/git');
    expect(paths).toContain('/usr/local/bin/git');
    expect(paths).toContain('/Library/Developer/CommandLineTools/usr/bin/git');
    expect(paths).toContain('/usr/bin/git');
  });

  test('Windows includes Program Files first', () => {
    const paths = fallbackPaths('win32');
    expect(paths[0]).toBe('C:\\Program Files\\Git\\cmd\\git.exe');
    expect(paths).toContain('C:\\Program Files (x86)\\Git\\cmd\\git.exe');
    expect(paths.some((p) => p.includes('scoop'))).toBe(true);
  });

  test('Linux includes /usr/bin first and snap', () => {
    const paths = fallbackPaths('linux');
    expect(paths[0]).toBe('/usr/bin/git');
    expect(paths).toContain('/usr/local/bin/git');
    expect(paths).toContain('/snap/bin/git');
  });

  test('unknown platforms fall through to Linux paths', () => {
    const paths = fallbackPaths('freebsd' as NodeJS.Platform);
    expect(paths).toContain('/usr/bin/git');
  });
});

describe('resolveOnPath', () => {
  test('resolves a tool that is on PATH (cmd on Windows, sh elsewhere)', () => {
    const target = process.platform === 'win32' ? 'cmd' : 'sh';
    expect(resolveOnPath(target)).toMatch(/./);
  });

  test('returns null for a name that does not exist', () => {
    expect(resolveOnPath('definitely-not-a-real-command-xyzzy-12345')).toBeNull();
  });

  test('rejects names that contain shell metacharacters', () => {
    expect(resolveOnPath('git; rm -rf /tmp/xyzzy')).toBeNull();
    expect(resolveOnPath('git && touch /tmp/xyzzy')).toBeNull();
    expect(resolveOnPath('git | cat /etc/passwd')).toBeNull();
    expect(resolveOnPath('git`whoami`')).toBeNull();
    expect(resolveOnPath('git$(whoami)')).toBeNull();
    expect(resolveOnPath('')).toBeNull();
    expect(resolveOnPath('git ')).toBeNull();
    expect(resolveOnPath(' git')).toBeNull();
  });

  test('searches only absolute PATH folders, never the working directory or a relative entry', () => {
    const brain = mkdtempSync(join(tmpdir(), 'resolve-project-'));
    const bin = mkdtempSync(join(tmpdir(), 'resolve-bin-'));
    const name = 'ok-resolve-probe-tool';
    const file = process.platform === 'win32' ? `${name}.cmd` : name;
    for (const dir of [brain, bin]) {
      writeFileSync(join(dir, file), '#!/bin/sh\nexit 0\n', { mode: 0o755 });
    }
    const previous = process.cwd();
    process.chdir(brain);
    try {
      expect(resolveOnPath(name, ['.', '', relative(brain, bin)].join(delimiter))).toBeNull();
      expect(resolveOnPath(name, bin)).toBe(join(bin, file));
    } finally {
      process.chdir(previous);
      rmSync(brain, { recursive: true, force: true });
      rmSync(bin, { recursive: true, force: true });
    }
  });

  test.runIf(process.platform === 'win32')(
    'falls back to the standard extensions when PATHEXT is empty or lists none',
    () => {
      const bin = mkdtempSync(join(tmpdir(), 'resolve-pathext-'));
      const previous = process.env.PATHEXT;
      try {
        for (const [index, pathext] of ['', ';;', 'COM EXE'].entries()) {
          const name = `ok-resolve-pathext-${index}`;
          writeFileSync(join(bin, `${name}.cmd`), '@exit /b 0\r\n');
          process.env.PATHEXT = pathext;
          expect(resolveOnPath(name, bin), JSON.stringify(pathext)).toBe(join(bin, `${name}.cmd`));
        }
      } finally {
        if (previous === undefined) delete process.env.PATHEXT;
        else process.env.PATHEXT = previous;
        rmSync(bin, { recursive: true, force: true });
      }
    },
  );

  test.skipIf(process.platform === 'win32')('skips a file that is not executable', () => {
    const bin = mkdtempSync(join(tmpdir(), 'resolve-noexec-'));
    try {
      writeFileSync(join(bin, 'ok-resolve-noexec'), 'x', { mode: 0o644 });
      expect(resolveOnPath('ok-resolve-noexec', bin)).toBeNull();
    } finally {
      rmSync(bin, { recursive: true, force: true });
    }
  });

  test('resolves executable names with dots, hyphens, and underscores', ({ onTestFinished }) => {
    const bin = mkdtempSync(join(tmpdir(), 'resolve-punctuation-'));
    onTestFinished(() => rmSync(bin, { recursive: true, force: true }));
    const windows = process.platform === 'win32';
    if (windows) {
      vi.stubEnv('PATHEXT', '.CMD');
      onTestFinished(() => vi.unstubAllEnvs());
    }
    for (const name of ['cmd.v2', 'sub-command', 'sub_command']) {
      const path = join(bin, windows ? `${name}.cmd` : name);
      writeFileSync(path, windows ? '@exit /b 0\r\n' : '#!/bin/sh\nexit 0\n', { mode: 0o755 });
      expect(resolveOnPath(name, bin), name).toBe(path);
    }
  });
});

describe('detectGit (integration)', () => {
  test('finds the runner git with its version, path and source (the common case)', () => {
    const detected = detectGit();
    expect(detected).toMatchObject({
      ok: true,
      version: expect.stringMatching(/^\d+\.\d+\.\d+$/),
      resolvedPath: expect.stringMatching(/./),
      source: expect.stringMatching(/^(PATH|fallback)$/),
    });
  });

  test('Stage 2 fallback fires when PATH has no git and a fallback candidate exists', (ctx) => {
    ctx.skip(
      process.platform === 'win32',
      'the PATH override and the fallback candidates are POSIX',
    );
    const originalPath = process.env.PATH;
    process.env.PATH = '/nonexistent-stage2-fallback-test-xyz';
    try {
      const detected = detectGit();
      expect(detected).toMatchObject({ ok: true, source: 'fallback' });
      if (!detected.ok) return;
      expect(fallbackPaths(process.platform)).toContain(detected.resolvedPath);
    } finally {
      if (originalPath === undefined) {
        delete process.env.PATH;
      } else {
        process.env.PATH = originalPath;
      }
    }
  });
});

describe('MIN_GIT_VERSION', () => {
  test('is a valid semver triple', () => {
    expect(MIN_GIT_VERSION).toMatch(/^\d+\.\d+\.\d+$/);
  });

  test('is at least 2.20 (the hard floor for `git init --initial-branch`)', () => {
    expect(compareSemver(MIN_GIT_VERSION, '2.20.0')).toBeGreaterThanOrEqual(0);
  });
});
