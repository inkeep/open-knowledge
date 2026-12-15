import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, test, vi } from 'vitest';
import {
  folderStatKind,
  isBundleDirectory,
  type OpenBoundFolderDeps,
  openBoundFolder,
} from './open-folder.ts';

function deps(overrides: Partial<OpenBoundFolderDeps> = {}): OpenBoundFolderDeps & {
  openPath: ReturnType<typeof vi.fn>;
} {
  const openPath = vi.fn(async (_folder: string) => '');
  const base: OpenBoundFolderDeps = {
    statKind: () => 'directory',
    realpath: (folder: string) => folder,
    openPath,
  };
  return { ...base, ...overrides } as OpenBoundFolderDeps & {
    openPath: ReturnType<typeof vi.fn>;
  };
}

describe('openBoundFolder', () => {
  test('an unbound brain never reaches the OS', async () => {
    const d = deps();
    await expect(openBoundFolder(null, d)).resolves.toEqual({ ok: false, reason: 'not-bound' });
    await expect(openBoundFolder('', d)).resolves.toEqual({ ok: false, reason: 'not-bound' });
    expect(d.openPath).not.toHaveBeenCalled();
  });

  test('a folder that is gone is reported, not opened', async () => {
    const d = deps({ statKind: () => 'missing' });
    await expect(openBoundFolder('/gone', d)).resolves.toEqual({
      ok: false,
      reason: 'folder-missing',
    });
    expect(d.openPath).not.toHaveBeenCalled();
  });

  test('a symlink at the bound path is refused rather than followed', async () => {
    const d = deps({ statKind: () => 'symlink' });
    await expect(openBoundFolder('/Users/me/Notes', d)).resolves.toEqual({
      ok: false,
      reason: 'error',
    });
    expect(d.openPath).not.toHaveBeenCalled();
  });

  test('a file where a directory was bound is refused', async () => {
    const d = deps({ statKind: () => 'other' });
    await expect(openBoundFolder('/Users/me/Notes', d)).resolves.toMatchObject({ ok: false });
    expect(d.openPath).not.toHaveBeenCalled();
  });

  test('a macOS bundle directory is refused', async () => {
    const d = deps();
    await expect(openBoundFolder('/Applications/Some.app', d)).resolves.toEqual({
      ok: false,
      reason: 'error',
    });
    expect(d.openPath).not.toHaveBeenCalled();
  });

  test('a path that no longer canonicalizes to itself is refused', async () => {
    const d = deps({ realpath: () => '/somewhere/else' });
    await expect(openBoundFolder('/Users/me/Notes', d)).resolves.toEqual({
      ok: false,
      reason: 'error',
    });
    expect(d.openPath).not.toHaveBeenCalled();
  });

  test('a path whose realpath throws is reported as missing', async () => {
    const d = deps({
      realpath: () => {
        throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
      },
    });
    await expect(openBoundFolder('/Users/me/Notes', d)).resolves.toEqual({
      ok: false,
      reason: 'folder-missing',
    });
    expect(d.openPath).not.toHaveBeenCalled();
  });

  test('an admitted canonical directory is handed to the OS verbatim', async () => {
    const d = deps();
    await expect(openBoundFolder('/Users/me/Notes', d)).resolves.toEqual({ ok: true });
    expect(d.openPath).toHaveBeenCalledWith('/Users/me/Notes');
  });

  test('an OS refusal string becomes an error result', async () => {
    const d = deps({ openPath: vi.fn(async () => 'No application knows how to open this') });
    await expect(openBoundFolder('/Users/me/Notes', d)).resolves.toEqual({
      ok: false,
      reason: 'error',
    });
  });
});

describe('isBundleDirectory', () => {
  test('matches .app regardless of case and nothing else', () => {
    expect(isBundleDirectory('/Applications/Mail.app')).toBe(true);
    expect(isBundleDirectory('/Applications/Mail.APP')).toBe(true);
    expect(isBundleDirectory('/Users/me/apple')).toBe(false);
  });
});

describe('folderStatKind', () => {
  test('separates a directory, a file, a symlink and a missing path', () => {
    const root = mkdtempSync(join(tmpdir(), 'ok-open-folder-'));
    try {
      const dir = join(root, 'notes');
      mkdirSync(dir);
      const file = join(root, 'note.md');
      writeFileSync(file, '# hi\n');
      const link = join(root, 'link');
      symlinkSync(dir, link);

      expect(folderStatKind(dir)).toBe('directory');
      expect(folderStatKind(file)).toBe('other');
      expect(folderStatKind(link)).toBe('symlink');
      expect(folderStatKind(join(root, 'missing'))).toBe('missing');
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
