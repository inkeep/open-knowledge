import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, test } from 'vitest';
import {
  foldPathForComparison,
  resolveWithinFolder,
  resolveWriteTargetWithinFolder,
  SymlinkCycleError,
  WriteEscapeError,
} from './folder-escape.ts';

describe('resolveWithinFolder', () => {
  let folder: string;
  let outside: string;

  beforeEach(() => {
    folder = realpathSync(mkdtempSync(join(tmpdir(), 'ok-daemon-escape-')));
    outside = realpathSync(mkdtempSync(join(tmpdir(), 'ok-daemon-outside-')));
  });

  afterEach(() => {
    rmSync(folder, { recursive: true, force: true });
    rmSync(outside, { recursive: true, force: true });
  });

  test('an ordinary file inside the folder resolves without escaping', () => {
    const path = join(folder, 'note.md');
    writeFileSync(path, '# hi');
    const res = resolveWithinFolder(path, folder);
    expect(res.escaped).toBe(false);
    expect(res.canonical).toBe(path);
  });

  test('a symlink whose target is outside the folder is refused as an escape', () => {
    const secret = join(outside, 'secret.md');
    writeFileSync(secret, 'SECRET');
    const link = join(folder, 'evil.md');
    symlinkSync(secret, link);
    const res = resolveWithinFolder(link, folder);
    expect(res.escaped).toBe(true);
    expect(res.canonical).toBe(secret);
  });

  test('a broken symlink falls back to the requested path and stays in-folder', () => {
    const link = join(folder, 'broken.md');
    symlinkSync(join(folder, 'nowhere.md'), link);
    const res = resolveWithinFolder(link, folder);
    expect(res.escaped).toBe(false);
    expect(res.canonical).toBe(link);
  });

  test('a symlink cycle raises a SymlinkCycleError', () => {
    const loop = join(folder, 'loop');
    symlinkSync(loop, loop);
    expect(() => resolveWithinFolder(loop, folder)).toThrow(SymlinkCycleError);
  });

  test('a native lookup below a regular file keeps the host resolution outcome', () => {
    const reg = join(folder, 'reg.md');
    writeFileSync(reg, 'x');
    const through = join(reg, 'child');
    if (process.platform === 'win32') {
      expect(resolveWithinFolder(through, folder)).toEqual({ escaped: false, canonical: through });
      return;
    }
    let thrown: unknown;
    try {
      resolveWithinFolder(through, folder);
    } catch (error) {
      thrown = error;
    }
    expect(thrown).toBeInstanceOf(Error);
    expect(thrown).not.toBeInstanceOf(SymlinkCycleError);
    expect((thrown as NodeJS.ErrnoException).code).toBe('ENOTDIR');
  });

  test('any other resolution failure is rethrown unchanged, not swallowed', () => {
    const through = join(folder, 'invalid\0.md');
    let thrown: unknown;
    try {
      resolveWithinFolder(through, folder);
    } catch (err) {
      thrown = err;
    }
    expect(thrown).toBeInstanceOf(Error);
    expect(thrown).not.toBeInstanceOf(SymlinkCycleError);
    expect((thrown as NodeJS.ErrnoException).code).toBe('ERR_INVALID_ARG_VALUE');
  });
});

describe('resolveWriteTargetWithinFolder', () => {
  let folder: string;
  let outside: string;

  beforeEach(() => {
    folder = realpathSync(mkdtempSync(join(tmpdir(), 'ok-daemon-write-escape-')));
    outside = realpathSync(mkdtempSync(join(tmpdir(), 'ok-daemon-write-outside-')));
  });

  afterEach(() => {
    rmSync(folder, { recursive: true, force: true });
    rmSync(outside, { recursive: true, force: true });
  });

  const refusalOf = (relPath: string): string | null => {
    try {
      resolveWriteTargetWithinFolder(relPath, folder);
      return null;
    } catch (err) {
      if (err instanceof WriteEscapeError) return err.refusal;
      throw err;
    }
  };

  test('a path that does not exist yet resolves to itself — the ordinary create', () => {
    expect(resolveWriteTargetWithinFolder('new.md', folder)).toBe(join(folder, 'new.md'));
  });

  test('a nested path whose directories do not exist yet resolves to itself', () => {
    expect(resolveWriteTargetWithinFolder('a/b/c/deep.md', folder)).toBe(
      join(folder, 'a/b/c/deep.md'),
    );
  });

  test('an existing regular file inside the folder resolves to itself', () => {
    writeFileSync(join(folder, 'note.md'), '# hi');
    expect(resolveWriteTargetWithinFolder('note.md', folder)).toBe(join(folder, 'note.md'));
  });

  test('an in-folder symlink is refused rather than written through', () => {
    writeFileSync(join(folder, 'real.md'), 'REAL');
    symlinkSync(join(folder, 'real.md'), join(folder, 'alias.md'));
    expect(refusalOf('alias.md')).toBe('symlink-alias');
  });

  test('a symlink whose target leaves the folder is refused', () => {
    writeFileSync(join(outside, 'secret.md'), 'SECRET');
    symlinkSync(join(outside, 'secret.md'), join(folder, 'evil.md'));
    expect(refusalOf('evil.md')).toBe('symlink-escape');
  });

  test('a write under a symlinked parent directory leaving the folder is refused', () => {
    symlinkSync(outside, join(folder, 'vault'));
    expect(refusalOf('vault/note.md')).toBe('symlink-escape');
    expect(refusalOf('vault/a/b/note.md')).toBe('symlink-escape');
  });

  test('a symlinked directory pointing back INSIDE the folder is refused too', () => {
    mkdirSync(join(folder, 'real-dir'));
    symlinkSync(join(folder, 'real-dir'), join(folder, 'alias-dir'));
    expect(refusalOf('alias-dir/note.md')).toBe('symlink-alias');
  });

  test.each([['a:b.txt'], ['notes.txt:'], ['trail.'], ['docs/CON.md'], ['q?/notes.md']])(
    'on a Windows host %j is refused as a name the host cannot hold, and elsewhere it resolves',
    (relPath) => {
      expect(() => resolveWriteTargetWithinFolder(relPath, folder, 'windows')).toThrow(
        expect.objectContaining({ name: 'WriteEscapeError', refusal: 'host-name' }),
      );
      if (process.platform !== 'win32')
        expect(resolveWriteTargetWithinFolder(relPath, folder, 'posix')).toBe(
          join(folder, relPath),
        );
    },
  );

  test('on a Windows host an ordinary name still resolves', () => {
    expect(resolveWriteTargetWithinFolder('docs/notes.md', folder, 'windows')).toBe(
      join(folder, 'docs/notes.md'),
    );
  });

  test('a relPath climbing out with .. is refused before any disk access', () => {
    expect(refusalOf('../escape.md')).toBe('path-traversal');
    expect(refusalOf('a/../../escape.md')).toBe('path-traversal');
  });

  test.each([['..'], ['../escape.md'], ['a/../../escape.md']])(
    'on a Windows host %j is refused as a climb out of the folder, not as a name it cannot hold',
    (relPath) => {
      expect(() => resolveWriteTargetWithinFolder(relPath, folder, 'windows')).toThrow(
        expect.objectContaining({ name: 'WriteEscapeError', refusal: 'path-traversal' }),
      );
    },
  );

  test("a broken symlink falls back to the link's own path", () => {
    symlinkSync(join(outside, 'nowhere.md'), join(folder, 'broken.md'));
    expect(resolveWriteTargetWithinFolder('broken.md', folder)).toBe(join(folder, 'broken.md'));
  });

  test('a symlink cycle raises rather than resolving', () => {
    const loop = join(folder, 'loop');
    symlinkSync(loop, loop);
    expect(() => resolveWriteTargetWithinFolder('loop', folder)).toThrow(SymlinkCycleError);
    expect(() => resolveWriteTargetWithinFolder('loop/note.md', folder)).toThrow(SymlinkCycleError);
  });

  test('a case-only difference from the on-disk spelling is not an alias', () => {
    writeFileSync(join(folder, 'notes.md'), '# hi');
    expect(refusalOf('Notes.md')).toBeNull();
  });

  test('a directory at the target is refused as not-a-file', () => {
    mkdirSync(join(folder, 'notes.md'));
    expect(refusalOf('notes.md')).toBe('not-a-file');
  });

  test('a directory in the way of a nested target is still a containment answer', () => {
    mkdirSync(join(folder, 'notes.md'));
    expect(resolveWriteTargetWithinFolder('notes.md/child.md', folder)).toBe(
      join(folder, 'notes.md/child.md'),
    );
  });

  test('an escaping directory reports the escape, not merely that it is a directory', () => {
    symlinkSync(outside, join(folder, 'vault'));
    expect(refusalOf('vault')).toBe('symlink-escape');
  });
});

describe('foldPathForComparison', () => {
  test('normalizes Unicode form before folding case', () => {
    const nfc = 'Caf\u00e9.md';
    const nfd = nfc.normalize('NFD');
    expect(nfd).not.toBe(nfc);
    expect(foldPathForComparison(nfd)).toBe(foldPathForComparison(nfc));
  });

  test('folds case', () => {
    expect(foldPathForComparison('Notes.md')).toBe(foldPathForComparison('notes.md'));
  });

  test('keeps genuinely different names apart', () => {
    expect(foldPathForComparison('notes.md')).not.toBe(foldPathForComparison('other.md'));
  });
});
