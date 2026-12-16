import { existsSync, mkdtempSync, readdirSync, rmSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve, sep } from 'node:path';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import {
  assertSafeBrainRoot,
  FilesystemRootBrainError,
  HomeBrainRootError,
  isFilesystemRoot,
  isHomeDir,
  isVolumeRoot,
} from './home-brain-root.ts';
import { initContent } from './init-brain.ts';

let home: string;

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'ok-home-guard-'));
});

afterEach(() => {
  vi.unstubAllEnvs();
  rmSync(home, { recursive: true, force: true });
});

describe('isHomeDir', () => {
  test('true for home, false for a folder inside it', () => {
    expect(isHomeDir(home, home)).toBe(true);
    expect(isHomeDir(join(home, 'notes'), home)).toBe(false);
  });

  test('a symlinked spelling of home still compares equal', () => {
    const link = join(tmpdir(), `ok-home-guard-link-${process.pid}`);
    try {
      symlinkSync(home, link);
      expect(isHomeDir(link, home)).toBe(true);
    } finally {
      rmSync(link, { force: true });
    }
  });

  test('a relative spelling resolves before comparing', () => {
    expect(isHomeDir(join(home, 'notes', '..'), home)).toBe(true);
  });
});

describe('assertSafeBrainRoot', () => {
  test('throws for home, carrying the resolved path', () => {
    try {
      assertSafeBrainRoot(home, home);
      throw new Error('expected a throw');
    } catch (err) {
      expect(err).toBeInstanceOf(HomeBrainRootError);
      expect((err as HomeBrainRootError).projectRoot).toBe(resolve(home));
    }
  });

  test('throws for the filesystem root, carrying the resolved path', () => {
    try {
      assertSafeBrainRoot('/', home);
      throw new Error('expected a throw');
    } catch (err) {
      expect(err).toBeInstanceOf(FilesystemRootBrainError);
      expect((err as FilesystemRootBrainError).projectRoot).toBe(resolve('/'));
      expect((err as FilesystemRootBrainError).message).toContain('top of a drive');
    }
  });

  test('is silent for any other directory', () => {
    expect(() => assertSafeBrainRoot(join(home, 'notes'), home)).not.toThrow();
    expect(() => assertSafeBrainRoot(home, join(home, 'other-home'))).not.toThrow();
  });
});

describe('isFilesystemRoot', () => {
  test('true for the host root and for a relative spelling of it', () => {
    expect(isFilesystemRoot('/')).toBe(true);
    expect(isFilesystemRoot(join(home, ...home.split(sep).map(() => '..')))).toBe(true);
  });

  test('false for ordinary directories, including top-level ones', () => {
    expect(isFilesystemRoot(home)).toBe(false);
    expect(isFilesystemRoot(tmpdir())).toBe(false);
    expect(isFilesystemRoot('/opt', 'linux')).toBe(false);
  });

  test.each(['C:\\', 'C:/', 'd:\\'])('true for the Windows drive root %s', (dir) => {
    expect(isFilesystemRoot(dir, 'win32')).toBe(true);
  });

  test.skipIf(process.platform === 'win32').each(['\\\\server\\share', '\\\\server\\share\\'])(
    'true for the Windows share root %s',
    (dir) => {
      expect(isFilesystemRoot(dir, 'win32')).toBe(true);
    },
  );

  test.each(['C:\\Users', 'C:\\notes'])('false for the Windows folder %s', (dir) => {
    expect(isFilesystemRoot(dir, 'win32')).toBe(false);
  });

  test.skipIf(process.platform === 'win32')('false for a folder inside a Windows share', () => {
    expect(isFilesystemRoot('\\\\server\\share\\notes', 'win32')).toBe(false);
  });

  test('the macOS data volume counts as a root on darwin only', () => {
    expect(isFilesystemRoot('/System/Volumes/Data', 'darwin')).toBe(true);
    expect(isFilesystemRoot('/System/Volumes/Data/notes', 'darwin')).toBe(false);
    expect(isFilesystemRoot('/System/Volumes/Data', 'linux')).toBe(false);
  });
});

describe('isVolumeRoot', () => {
  const devices = (byPath: Record<string, number>) => (path: string) => {
    const device = byPath[path];
    if (device === undefined) throw new Error(`no device recorded for ${path}`);
    return device;
  };

  test('on macOS a folder on another device than its parent is the top of a volume', () => {
    const deviceOf = devices({ '/Volumes': 1, '/Volumes/Installer': 7 });
    expect(isVolumeRoot('/Volumes/Installer', { platform: 'darwin', deviceOf })).toBe(true);
  });

  test('on macOS a volume mounted inside the home folder is the top of a volume', () => {
    const deviceOf = devices({ '/Users/someone': 1, '/Users/someone/Encrypted': 9 });
    expect(isVolumeRoot('/Users/someone/Encrypted', { platform: 'darwin', deviceOf })).toBe(true);
  });

  test('a folder on the same device as its parent is not the top of a volume', () => {
    const deviceOf = devices({ '/Volumes/USB': 7, '/Volumes/USB/notes': 7 });
    expect(isVolumeRoot('/Volumes/USB/notes', { platform: 'darwin', deviceOf })).toBe(false);
  });

  test('the filesystem root is not a volume root; it has its own refusal', () => {
    const deviceOf = devices({ '/': 1 });
    expect(isVolumeRoot('/', { platform: 'linux', deviceOf })).toBe(false);
  });

  test.each(['/media/someone/USB', '/run/media/someone/USB', '/mnt/c'])(
    'on Linux the removable-media mount %s is the top of a volume',
    (dir) => {
      const parent = dir.slice(0, dir.lastIndexOf('/'));
      const deviceOf = devices({ [parent]: 1, [dir]: 2 });
      expect(isVolumeRoot(dir, { platform: 'linux', deviceOf })).toBe(true);
    },
  );

  test.each(['/workspaces/project', '/app', '/home/someone/projects/notes'])(
    'on Linux a mount at %s outside the removable-media folders, such as a container bind mount, stays allowed',
    (dir) => {
      const parent = dir.slice(0, dir.lastIndexOf('/')) || '/';
      const deviceOf = devices({ [parent]: 1, [dir]: 2 });
      expect(isVolumeRoot(dir, { platform: 'linux', deviceOf })).toBe(false);
    },
  );

  test('on Windows a volume mounted into a folder is the top of a volume', () => {
    const deviceOf = devices({ 'D:\\': 1, 'D:\\Archive': 5 });
    expect(isVolumeRoot('D:\\Archive', { platform: 'win32', deviceOf })).toBe(true);
  });

  test('reads real devices when none are injected', () => {
    expect(isVolumeRoot(home)).toBe(false);
  });
});

describe('scaffold writers refuse $HOME', () => {
  test('initContent does not scaffold into the user-global ~/.openknowledge', () => {
    vi.stubEnv('HOME', home);
    const before = readdirSync(home);
    expect(() => initContent(home)).toThrow(HomeBrainRootError);
    expect(existsSync(join(home, '.openknowledge', 'config.yml'))).toBe(false);
    expect(readdirSync(home)).toEqual(before);
  });

  test('a brain inside home still initializes outside its content folder', () => {
    vi.stubEnv('HOME', home);
    const project = join(home, 'notes');
    const result = initContent(project);
    expect(result.created).toContain('.openknowledge/');
    expect(existsSync(join(project, '.openknowledge'))).toBe(false);
  });
});

describe('the remediation names the running channel CLI', () => {
  test('Stable keeps its exact lines and names openknowledge brains create_local', () => {
    vi.stubEnv('OPENKNOWLEDGE_CHANNEL', 'stable');
    expect(new HomeBrainRootError('/Users/x').message).toBe(
      `Refusing to set up an OpenKnowledge brain in your home directory (/Users/x).\n` +
        `  A brain here would write brain config into your home directory and\n` +
        `  skills into your editors' user-global directories (~/.cursor, ~/.codex, ~/.claude).\n` +
        `  Make a folder for this brain, then run 'openknowledge brains create_local --op.source existing --op.folder .' inside it.`,
    );
    expect(new FilesystemRootBrainError('/').message).toBe(
      `Refusing to set up an OpenKnowledge brain at the top of a drive (/).\n` +
        `  A brain here would scan every file on the drive.\n` +
        `  Make a folder for this brain, then run 'openknowledge brains create_local --op.source existing --op.folder .' inside it.`,
    );
  });

  test('Beta names openknowledge-beta brains create_local', () => {
    vi.stubEnv('OPENKNOWLEDGE_CHANNEL', 'beta');
    expect(new HomeBrainRootError('/Users/x').message).toContain(
      "then run 'openknowledge-beta brains create_local --op.source existing --op.folder .' inside it.",
    );
    expect(new FilesystemRootBrainError('/').message).toContain(
      "then run 'openknowledge-beta brains create_local --op.source existing --op.folder .' inside it.",
    );
  });
});
