import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import {
  deviceBrainFolder,
  extractPathExtension,
  openAssetForWindow,
  openAssetOrReveal,
  openAssetSafely,
  openFileLinkSafely,
  revealAssetSafely,
} from '../../src/main/asset-allowlist.ts';
import { OS_LAUNCHED_FILE_TYPES } from '../support/os-launched-file-types.test-helper.ts';

const POSIX: NodeJS.Platform = 'linux';

const BRAIN = '/tmp/ok-test-project';

function makeResolver(existingPaths: string[]): (path: string) => string {
  const set = new Set(existingPaths);
  return (path) => {
    if (set.has(path)) return path;
    const err = new Error('ENOENT') as NodeJS.ErrnoException;
    err.code = 'ENOENT';
    throw err;
  };
}

function makeStatKind(
  files: string[],
  others: string[] = [],
): (path: string) => 'file' | 'other' | 'missing' {
  const fileSet = new Set(files);
  const otherSet = new Set(others);
  return (path) => {
    if (fileSet.has(path)) return 'file';
    if (otherSet.has(path)) return 'other';
    return 'missing';
  };
}

describe('extractPathExtension', () => {
  test('lowercases simple extension', () => {
    expect(extractPathExtension('/tmp/x/meeting.PDF')).toBe('pdf');
  });

  test('returns empty string for extensionless', () => {
    expect(extractPathExtension('/tmp/x/README')).toBe('');
  });

  test('returns empty string for dotfiles (.gitignore → no ext)', () => {
    expect(extractPathExtension('/tmp/x/.gitignore')).toBe('');
  });

  test('handles multi-dot like tarball archive.tar.gz → gz', () => {
    expect(extractPathExtension('/tmp/x/archive.tar.gz')).toBe('gz');
  });

  test('handles Windows-style backslash path', () => {
    expect(extractPathExtension('C:\\Users\\me\\Desktop\\file.PDF')).toBe('pdf');
  });
});

describe('openAssetSafely (FR-A6 + D-A5 + D-A9)', () => {
  test('happy path: contained + exists + non-blocklist → openPath fires', async () => {
    const openPath = vi.fn(async (_: string) => '');
    const canonical = `${BRAIN}/notes/meeting.pdf`;
    const result = await openAssetSafely(
      {
        projectPath: BRAIN,
        platform: POSIX,
        openPath,
        resolveCanonical: makeResolver([canonical]),
        statKind: makeStatKind([canonical]),
      },
      'notes/meeting.pdf',
    );
    expect(result).toEqual({ ok: true });
    expect(openPath).toHaveBeenCalledWith(canonical);
  });

  test('path traversal (../../etc/passwd) → path-escape', async () => {
    const openPath = vi.fn(async (_: string) => '');
    const result = await openAssetSafely(
      {
        projectPath: BRAIN,
        platform: POSIX,
        openPath,
        resolveCanonical: (p) => p,
        statKind: () => 'file',
      },
      '../../etc/passwd',
    );
    expect(result).toEqual({ ok: false, reason: 'path-escape' });
    expect(openPath).not.toHaveBeenCalled();
  });

  test('absolute path from renderer → path-escape', async () => {
    const openPath = vi.fn(async (_: string) => '');
    const result = await openAssetSafely(
      {
        projectPath: BRAIN,
        platform: POSIX,
        openPath,
        resolveCanonical: (p) => p,
        statKind: () => 'file',
      },
      '/etc/passwd',
    );
    expect(result).toEqual({ ok: false, reason: 'path-escape' });
    expect(openPath).not.toHaveBeenCalled();
  });

  test('symlink escape (realpath canonicalizes outside brain) → path-escape', async () => {
    const openPath = vi.fn(async (_: string) => '');
    const result = await openAssetSafely(
      {
        projectPath: BRAIN,
        platform: POSIX,
        openPath,
        resolveCanonical: () => '/etc/passwd',
        statKind: () => 'file',
      },
      'notes/link.pdf',
    );
    expect(result).toEqual({ ok: false, reason: 'path-escape' });
    expect(openPath).not.toHaveBeenCalled();
  });

  test('missing file → not-found (ENOENT from realpath)', async () => {
    const openPath = vi.fn(async (_: string) => '');
    const result = await openAssetSafely(
      {
        projectPath: BRAIN,
        platform: POSIX,
        openPath,
        resolveCanonical: makeResolver([]),
        statKind: () => 'missing',
      },
      'notes/missing.pdf',
    );
    expect(result).toEqual({ ok: false, reason: 'not-found' });
    expect(openPath).not.toHaveBeenCalled();
  });

  test('non-ENOENT realpath failure → resolve-error', async () => {
    const openPath = vi.fn(async (_: string) => '');
    const result = await openAssetSafely(
      {
        projectPath: BRAIN,
        platform: POSIX,
        openPath,
        resolveCanonical: () => {
          const err = new Error('EACCES') as NodeJS.ErrnoException;
          err.code = 'EACCES';
          throw err;
        },
        statKind: () => 'file',
      },
      'notes/restricted.pdf',
    );
    expect(result).toEqual({ ok: false, reason: 'resolve-error' });
    expect(openPath).not.toHaveBeenCalled();
  });

  test('executable extension (.sh) → extension-blocked even if path is contained + exists', async () => {
    const openPath = vi.fn(async (_: string) => '');
    const canonical = `${BRAIN}/notes/setup.sh`;
    const result = await openAssetSafely(
      {
        projectPath: BRAIN,
        platform: POSIX,
        openPath,
        resolveCanonical: makeResolver([canonical]),
        statKind: makeStatKind([canonical]),
      },
      'notes/setup.sh',
    );
    expect(result).toEqual({ ok: false, reason: 'extension-blocked' });
    expect(openPath).not.toHaveBeenCalled();
  });

  test('uppercase executable extension (.EXE) is still blocked (case-insensitive)', async () => {
    const openPath = vi.fn(async (_: string) => '');
    const canonical = `${BRAIN}/notes/installer.EXE`;
    const result = await openAssetSafely(
      {
        projectPath: BRAIN,
        platform: POSIX,
        openPath,
        resolveCanonical: makeResolver([canonical]),
        statKind: makeStatKind([canonical]),
      },
      'notes/installer.EXE',
    );
    expect(result).toEqual({ ok: false, reason: 'extension-blocked' });
    expect(openPath).not.toHaveBeenCalled();
  });

  test('scripted-doc extensions (.html, .svg, .xml) are blocked per stored-XSS defense', async () => {
    const openPath = vi.fn(async (_: string) => '');
    for (const name of ['page.html', 'picture.svg', 'doc.xml', 'email.mhtml']) {
      const canonical = `${BRAIN}/notes/${name}`;
      const result = await openAssetSafely(
        {
          projectPath: BRAIN,
          platform: POSIX,
          openPath,
          resolveCanonical: makeResolver([canonical]),
          statKind: makeStatKind([canonical]),
        },
        `notes/${name}`,
      );
      expect(result).toEqual({ ok: false, reason: 'extension-blocked' });
    }
    expect(openPath).not.toHaveBeenCalled();
  });

  test('directory → not-a-file (shell.openPath would launch it)', async () => {
    const openPath = vi.fn(async (_: string) => '');
    const canonical = `${BRAIN}/notes/attachments`;
    const result = await openAssetSafely(
      {
        projectPath: BRAIN,
        platform: POSIX,
        openPath,
        resolveCanonical: makeResolver([canonical]),
        statKind: makeStatKind([], [canonical]),
      },
      'notes/attachments',
    );
    expect(result).toEqual({ ok: false, reason: 'not-a-file' });
    expect(openPath).not.toHaveBeenCalled();
  });

  test('application bundle directory (.app) → not-a-file', async () => {
    const openPath = vi.fn(async (_: string) => '');
    const canonical = `${BRAIN}/notes/Calculator.app`;
    const result = await openAssetSafely(
      {
        projectPath: BRAIN,
        platform: 'darwin',
        openPath,
        resolveCanonical: makeResolver([canonical]),
        statKind: makeStatKind([], [canonical]),
      },
      'notes/Calculator.app',
    );
    expect(result).toEqual({ ok: false, reason: 'not-a-file' });
    expect(openPath).not.toHaveBeenCalled();
  });

  test('symlink disguise (photo.png → extensionless run-me) → extension-blocked', async () => {
    const openPath = vi.fn(async (_: string) => '');
    const target = `${BRAIN}/notes/run-me`;
    const result = await openAssetSafely(
      {
        projectPath: BRAIN,
        platform: POSIX,
        openPath,
        resolveCanonical: () => target,
        statKind: makeStatKind([target]),
      },
      'notes/photo.png',
    );
    expect(result).toEqual({ ok: false, reason: 'extension-blocked' });
    expect(openPath).not.toHaveBeenCalled();
  });

  test('symlink whose target carries a different, unblocked extension → extension-blocked', async () => {
    const openPath = vi.fn(async (_: string) => '');
    const target = `${BRAIN}/notes/report.pdf`;
    const result = await openAssetSafely(
      {
        projectPath: BRAIN,
        platform: POSIX,
        openPath,
        resolveCanonical: () => target,
        statKind: makeStatKind([target]),
      },
      'notes/photo.png',
    );
    expect(result).toEqual({ ok: false, reason: 'extension-blocked' });
    expect(openPath).not.toHaveBeenCalled();
  });

  test('symlink to a same-extension target opens the canonical target, case-insensitively', async () => {
    const openPath = vi.fn(async (_: string) => '');
    const target = `${BRAIN}/archive/meeting.pdf`;
    const result = await openAssetSafely(
      {
        projectPath: BRAIN,
        platform: POSIX,
        openPath,
        resolveCanonical: () => target,
        statKind: makeStatKind([target]),
      },
      'notes/Latest.PDF',
    );
    expect(result).toEqual({ ok: true });
    expect(openPath).toHaveBeenCalledWith(target);
  });

  test('extensionless regular file (tools/run-me) → extension-blocked', async () => {
    const openPath = vi.fn(async (_: string) => '');
    const canonical = `${BRAIN}/tools/run-me`;
    const result = await openAssetSafely(
      {
        projectPath: BRAIN,
        platform: POSIX,
        openPath,
        resolveCanonical: makeResolver([canonical]),
        statKind: makeStatKind([canonical]),
      },
      'tools/run-me',
    );
    expect(result).toEqual({ ok: false, reason: 'extension-blocked' });
    expect(openPath).not.toHaveBeenCalled();
  });

  test('code-running types that launch on open are blocked', async () => {
    const openPath = vi.fn(async (_: string) => '');
    for (const name of [
      'build.tool',
      'run.vbe',
      'panel.cpl',
      'console.msc',
      'help.chm',
      'deploy.application',
      'shortcut.appref-ms',
      'settings.settingcontent-ms',
      'script.py',
      'gui.pyw',
      'module.pyc',
      'app.pyz',
      'gui-app.pyzw',
      'keys.reg',
      'driver.inf',
      'explorer.scf',
      'scriptlet.sct',
      'component.wsc',
      'patch.msp',
      'transform.mst',
      'link.shb',
      'scrap.shs',
    ]) {
      const canonical = `${BRAIN}/notes/${name}`;
      const result = await openAssetSafely(
        {
          projectPath: BRAIN,
          platform: POSIX,
          openPath,
          resolveCanonical: makeResolver([canonical]),
          statKind: makeStatKind([canonical]),
        },
        `notes/${name}`,
      );
      expect(result).toEqual({ ok: false, reason: 'extension-blocked' });
    }
    expect(openPath).not.toHaveBeenCalled();
  });

  test.each(OS_LAUNCHED_FILE_TYPES)(
    'a .%s file inside the brain is refused instead of handed to the OS',
    async (type) => {
      const openPath = vi.fn(async (_: string) => '');
      const canonical = `${BRAIN}/attachments/payload.${type}`;
      const result = await openAssetSafely(
        {
          projectPath: BRAIN,
          platform: POSIX,
          openPath,
          resolveCanonical: makeResolver([canonical]),
          statKind: makeStatKind([canonical]),
        },
        `attachments/payload.${type}`,
      );
      expect(result).toEqual({ ok: false, reason: 'extension-blocked' });
      expect(openPath).not.toHaveBeenCalled();
    },
  );

  test('openPath returning non-empty error string → resolve-error', async () => {
    const openPath = vi.fn(async (_: string) => 'No handler for .foo');
    const canonical = `${BRAIN}/notes/file.foo`;
    const result = await openAssetSafely(
      {
        projectPath: BRAIN,
        platform: POSIX,
        openPath,
        resolveCanonical: makeResolver([canonical]),
        statKind: makeStatKind([canonical]),
      },
      'notes/file.foo',
    );
    expect(result).toEqual({ ok: false, reason: 'resolve-error' });
    expect(openPath).toHaveBeenCalledWith(canonical);
  });
});

describe('openAssetSafely with folder containment lifted for single-file windows', () => {
  const NOTE_FOLDER = `${BRAIN}/notes`;
  const LIFTED = { folderContainment: 'lifted-for-single-file' } as const;

  test('a regular file above the note folder opens at its canonical path', async () => {
    const openPath = vi.fn(async (_: string) => '');
    const canonical = `${BRAIN}/cover.png`;
    const result = await openAssetSafely(
      {
        projectPath: NOTE_FOLDER,
        platform: POSIX,
        openPath,
        resolveCanonical: makeResolver([canonical]),
        statKind: makeStatKind([canonical]),
      },
      '../cover.png',
      LIFTED,
    );
    expect(result).toEqual({ ok: true });
    expect(openPath).toHaveBeenCalledTimes(1);
    expect(openPath).toHaveBeenCalledWith(canonical);
  });

  test('without the option the same file above the note folder is refused as path-escape', async () => {
    const openPath = vi.fn(async (_: string) => '');
    const canonical = `${BRAIN}/cover.png`;
    const result = await openAssetSafely(
      {
        projectPath: NOTE_FOLDER,
        platform: POSIX,
        openPath,
        resolveCanonical: makeResolver([canonical]),
        statKind: makeStatKind([canonical]),
      },
      '../cover.png',
    );
    expect(result).toEqual({ ok: false, reason: 'path-escape' });
    expect(openPath).not.toHaveBeenCalled();
  });

  test('a file two folders up and across opens under Windows path rules', async () => {
    const openPath = vi.fn(async (_: string) => '');
    const canonical = 'C:\\Users\\me\\archive\\budget.pdf';
    const result = await openAssetSafely(
      {
        projectPath: 'C:\\Users\\me\\notes\\trip',
        platform: 'win32',
        openPath,
        resolveCanonical: makeResolver([canonical]),
        statKind: makeStatKind([canonical]),
      },
      '..\\..\\archive\\budget.pdf',
      LIFTED,
    );
    expect(result).toEqual({ ok: true });
    expect(openPath).toHaveBeenCalledTimes(1);
    expect(openPath).toHaveBeenCalledWith(canonical);
  });

  test.each([
    { name: 'POSIX absolute path', platform: POSIX, input: `${BRAIN}/cover.png` },
    { name: 'Windows drive path', platform: 'win32', input: 'C:\\Users\\me\\cover.png' },
    { name: 'Windows forward-slash drive path', platform: 'win32', input: 'C:/Users/me/cover.png' },
    { name: 'Windows UNC path', platform: 'win32', input: '\\\\server\\share\\cover.png' },
  ] satisfies ReadonlyArray<{ name: string; platform: NodeJS.Platform; input: string }>)(
    'an absolute input is still refused: $name',
    async ({ platform, input }) => {
      const openPath = vi.fn(async (_: string) => '');
      const result = await openAssetSafely(
        {
          projectPath: platform === 'win32' ? 'C:\\Users\\me\\notes' : NOTE_FOLDER,
          platform,
          openPath,
          resolveCanonical: (path) => path,
          statKind: () => 'file',
        },
        input,
        LIFTED,
      );
      expect(result).toEqual({ ok: false, reason: 'path-escape' });
      expect(openPath).not.toHaveBeenCalled();
    },
  );

  test('a missing file above the note folder is not-found', async () => {
    const openPath = vi.fn(async (_: string) => '');
    const result = await openAssetSafely(
      {
        projectPath: NOTE_FOLDER,
        platform: POSIX,
        openPath,
        resolveCanonical: makeResolver([]),
        statKind: () => 'missing',
      },
      '../missing.pdf',
      LIFTED,
    );
    expect(result).toEqual({ ok: false, reason: 'not-found' });
    expect(openPath).not.toHaveBeenCalled();
  });

  test.each(['../attachments', '../Calculator.app'])(
    'a folder or app bundle above the note folder is not-a-file: %s',
    async (input) => {
      const openPath = vi.fn(async (_: string) => '');
      const canonical = `${BRAIN}/${input.slice('../'.length)}`;
      const result = await openAssetSafely(
        {
          projectPath: NOTE_FOLDER,
          platform: 'darwin',
          openPath,
          resolveCanonical: makeResolver([canonical]),
          statKind: makeStatKind([], [canonical]),
        },
        input,
        LIFTED,
      );
      expect(result).toEqual({ ok: false, reason: 'not-a-file' });
      expect(openPath).not.toHaveBeenCalled();
    },
  );

  test.each([
    '../run-me',
    '../setup.command',
    '../setup.sh',
    '../Setup.SH',
    '../page.html',
    '../bookmark.webloc',
  ])('a file with no extension or a blocklisted one is extension-blocked: %s', async (input) => {
    const openPath = vi.fn(async (_: string) => '');
    const canonical = `${BRAIN}/${input.slice('../'.length)}`;
    const result = await openAssetSafely(
      {
        projectPath: NOTE_FOLDER,
        platform: POSIX,
        openPath,
        resolveCanonical: makeResolver([canonical]),
        statKind: makeStatKind([canonical]),
      },
      input,
      LIFTED,
    );
    expect(result).toEqual({ ok: false, reason: 'extension-blocked' });
    expect(openPath).not.toHaveBeenCalled();
  });

  test('a notes.txt symlink whose real target is run.command is extension-blocked', async () => {
    const openPath = vi.fn(async (_: string) => '');
    const target = `${BRAIN}/run.command`;
    const result = await openAssetSafely(
      {
        projectPath: NOTE_FOLDER,
        platform: POSIX,
        openPath,
        resolveCanonical: () => target,
        statKind: makeStatKind([target]),
      },
      '../notes.txt',
      LIFTED,
    );
    expect(result).toEqual({ ok: false, reason: 'extension-blocked' });
    expect(openPath).not.toHaveBeenCalled();
  });

  test('an OS error string from the open call is resolve-error', async () => {
    const openPath = vi.fn(async (_: string) => 'No application knows how to open this');
    const canonical = `${BRAIN}/data.foo`;
    const result = await openAssetSafely(
      {
        projectPath: NOTE_FOLDER,
        platform: POSIX,
        openPath,
        resolveCanonical: makeResolver([canonical]),
        statKind: makeStatKind([canonical]),
      },
      '../data.foo',
      LIFTED,
    );
    expect(result).toEqual({ ok: false, reason: 'resolve-error' });
    expect(openPath).toHaveBeenCalledWith(canonical);
  });
});

describe('openAssetOrReveal (asset context menu)', () => {
  function deps(statKind: (path: string) => 'file' | 'other' | 'missing', osError = '') {
    return {
      projectPath: BRAIN,
      platform: 'darwin' as NodeJS.Platform,
      openPath: vi.fn(async (_: string) => osError),
      showItemInFolder: vi.fn((_: string) => {}),
      resolveCanonical: (p: string) => p,
      statKind,
    };
  }

  test('opens a regular document without revealing it', async () => {
    const d = deps(() => 'file');
    expect(await openAssetOrReveal(d, 'notes/meeting.pdf')).toEqual({ ok: true });
    expect(d.openPath).toHaveBeenCalledWith(`${BRAIN}/notes/meeting.pdf`);
    expect(d.showItemInFolder).not.toHaveBeenCalled();
  });

  test('reveals an app bundle instead of opening it', async () => {
    const d = deps(() => 'other');
    expect(await openAssetOrReveal(d, 'tools/Calculator.app')).toEqual({
      ok: false,
      reason: 'not-a-file',
      reveal: 'dispatched',
    });
    expect(d.openPath).not.toHaveBeenCalled();
    expect(d.showItemInFolder).toHaveBeenCalledWith(`${BRAIN}/tools/Calculator.app`);
  });

  test('reveals a blocked executable instead of opening it', async () => {
    const d = deps(() => 'file');
    expect(await openAssetOrReveal(d, 'tools/setup.sh')).toEqual({
      ok: false,
      reason: 'extension-blocked',
      reveal: 'dispatched',
    });
    expect(d.openPath).not.toHaveBeenCalled();
    expect(d.showItemInFolder).toHaveBeenCalledWith(`${BRAIN}/tools/setup.sh`);
  });

  test('does not reveal when the OS handler itself fails', async () => {
    const d = deps(() => 'file', 'No application knows how to open this');
    expect(await openAssetOrReveal(d, 'notes/file.foo')).toEqual({
      ok: false,
      reason: 'resolve-error',
    });
    expect(d.showItemInFolder).not.toHaveBeenCalled();
  });

  test('does not reveal a path outside the brain', async () => {
    const d = deps(() => 'file');
    expect(await openAssetOrReveal(d, '../../etc/passwd')).toEqual({
      ok: false,
      reason: 'path-escape',
    });
    expect(d.showItemInFolder).not.toHaveBeenCalled();
  });
});

describe('revealAssetSafely (FR-A6; extension blocklist does NOT apply)', () => {
  test('happy path: contained + exists → showItemInFolder fires on canonical', async () => {
    const showItemInFolder = vi.fn((_: string) => {});
    const canonical = `${BRAIN}/notes/meeting.pdf`;
    const result = await revealAssetSafely(
      {
        projectPath: BRAIN,
        platform: POSIX,
        showItemInFolder,
        resolveCanonical: makeResolver([canonical]),
        statKind: makeStatKind([canonical]),
      },
      'notes/meeting.pdf',
    );
    expect(result).toEqual({ ok: true });
    expect(showItemInFolder).toHaveBeenCalledWith(canonical);
  });

  test('reveal on an executable is ALLOWED (shell.showItemInFolder opens parent only)', async () => {
    const showItemInFolder = vi.fn((_: string) => {});
    const canonical = `${BRAIN}/notes/setup.sh`;
    const result = await revealAssetSafely(
      {
        projectPath: BRAIN,
        platform: POSIX,
        showItemInFolder,
        resolveCanonical: makeResolver([canonical]),
        statKind: makeStatKind([canonical]),
      },
      'notes/setup.sh',
    );
    expect(result).toEqual({ ok: true });
    expect(showItemInFolder).toHaveBeenCalledWith(canonical);
  });

  test('reveal on a directory is ALLOWED (only Open in default app refuses non-files)', async () => {
    const showItemInFolder = vi.fn((_: string) => {});
    const canonical = `${BRAIN}/notes/Calculator.app`;
    const result = await revealAssetSafely(
      {
        projectPath: BRAIN,
        platform: 'darwin',
        showItemInFolder,
        resolveCanonical: makeResolver([canonical]),
        statKind: makeStatKind([], [canonical]),
      },
      'notes/Calculator.app',
    );
    expect(result).toEqual({ ok: true });
    expect(showItemInFolder).toHaveBeenCalledWith(canonical);
  });

  test('path escape still refused', async () => {
    const showItemInFolder = vi.fn((_: string) => {});
    const result = await revealAssetSafely(
      {
        projectPath: BRAIN,
        platform: POSIX,
        showItemInFolder,
        resolveCanonical: (p) => p,
        statKind: () => 'file',
      },
      '../../etc/passwd',
    );
    expect(result).toEqual({ ok: false, reason: 'path-escape' });
    expect(showItemInFolder).not.toHaveBeenCalled();
  });

  test('missing file → not-found', async () => {
    const showItemInFolder = vi.fn((_: string) => {});
    const result = await revealAssetSafely(
      {
        projectPath: BRAIN,
        platform: POSIX,
        showItemInFolder,
        resolveCanonical: makeResolver([]),
        statKind: () => 'missing',
      },
      'notes/missing.pdf',
    );
    expect(result).toEqual({ ok: false, reason: 'not-found' });
    expect(showItemInFolder).not.toHaveBeenCalled();
  });
});

describe('openAssetSafely against the real filesystem', () => {
  let brain: string;

  beforeEach(() => {
    brain = realpathSync(mkdtempSync(join(tmpdir(), 'ok-asset-open-')));
    mkdirSync(join(brain, 'Calculator.app', 'Contents'), { recursive: true });
    writeFileSync(join(brain, 'meeting.pdf'), '%PDF-1.4');
    writeFileSync(join(brain, 'run-me'), '#!/bin/sh\n', { mode: 0o755 });
  });

  afterEach(() => {
    rmSync(brain, { recursive: true, force: true });
  });

  function open(relPath: string) {
    const openPath = vi.fn(async (_: string) => '');
    const result = openAssetSafely(
      { projectPath: brain, platform: process.platform, openPath },
      relPath,
    );
    return { result, openPath };
  }

  test('a regular document opens', async () => {
    const { result, openPath } = open('meeting.pdf');
    expect(await result).toEqual({ ok: true });
    expect(openPath).toHaveBeenCalledWith(join(brain, 'meeting.pdf'));
  });

  test('an extensionless executable named as itself is refused', async () => {
    const { result, openPath } = open('run-me');
    expect(await result).toEqual({ ok: false, reason: 'extension-blocked' });
    expect(openPath).not.toHaveBeenCalled();
  });

  test('an application bundle directory is refused', async () => {
    const { result, openPath } = open('Calculator.app');
    expect(await result).toEqual({ ok: false, reason: 'not-a-file' });
    expect(openPath).not.toHaveBeenCalled();
  });

  test('a .png symlink to an extensionless executable is refused', async () => {
    symlinkSync('run-me', join(brain, 'photo.png'));
    const { result, openPath } = open('photo.png');
    expect(await result).toEqual({ ok: false, reason: 'extension-blocked' });
    expect(openPath).not.toHaveBeenCalled();
  });

  test('a .png symlink to a real .pdf is refused', async () => {
    symlinkSync('meeting.pdf', join(brain, 'cover.png'));
    const { result, openPath } = open('cover.png');
    expect(await result).toEqual({ ok: false, reason: 'extension-blocked' });
    expect(openPath).not.toHaveBeenCalled();
  });

  test('a .pdf symlink to a directory is refused', async () => {
    symlinkSync('Calculator.app', join(brain, 'brochure.pdf'));
    const { result, openPath } = open('brochure.pdf');
    expect(await result).toEqual({ ok: false, reason: 'not-a-file' });
    expect(openPath).not.toHaveBeenCalled();
  });
});

describe('openAssetSafely with folder containment lifted, against the real filesystem', () => {
  let root: string;
  let noteFolder: string;

  beforeEach(() => {
    root = realpathSync(mkdtempSync(join(tmpdir(), 'ok-asset-open-lifted-')));
    noteFolder = join(root, 'notes');
    mkdirSync(noteFolder);
    mkdirSync(join(root, 'Calculator.app', 'Contents'), { recursive: true });
    writeFileSync(join(root, 'cover.png'), 'png');
    writeFileSync(join(root, 'run-me'), '#!/bin/sh\n', { mode: 0o755 });
    writeFileSync(join(root, 'run.command'), '#!/bin/sh\n', { mode: 0o755 });
  });

  afterEach(() => {
    rmSync(root, { recursive: true, force: true });
  });

  function open(relPath: string, options?: { folderContainment: 'lifted-for-single-file' }) {
    const openPath = vi.fn(async (_: string) => '');
    const result = openAssetSafely(
      { projectPath: noteFolder, platform: process.platform, openPath },
      relPath,
      options,
    );
    return { result, openPath };
  }

  const LIFTED = { folderContainment: 'lifted-for-single-file' } as const;

  test('a regular file above the note folder opens', async () => {
    const { result, openPath } = open('../cover.png', LIFTED);
    expect(await result).toEqual({ ok: true });
    expect(openPath).toHaveBeenCalledTimes(1);
    expect(openPath).toHaveBeenCalledWith(join(root, 'cover.png'));
  });

  test('without the option the same file is refused as path-escape', async () => {
    const { result, openPath } = open('../cover.png');
    expect(await result).toEqual({ ok: false, reason: 'path-escape' });
    expect(openPath).not.toHaveBeenCalled();
  });

  test('an extensionless executable above the note folder is refused', async () => {
    const { result, openPath } = open('../run-me', LIFTED);
    expect(await result).toEqual({ ok: false, reason: 'extension-blocked' });
    expect(openPath).not.toHaveBeenCalled();
  });

  test('an application bundle above the note folder is refused', async () => {
    const { result, openPath } = open('../Calculator.app', LIFTED);
    expect(await result).toEqual({ ok: false, reason: 'not-a-file' });
    expect(openPath).not.toHaveBeenCalled();
  });

  test.skipIf(process.platform === 'win32')(
    'a notes.txt symlink to run.command above the note folder is refused',
    async () => {
      symlinkSync('run.command', join(root, 'notes.txt'));
      const { result, openPath } = open('../notes.txt', LIFTED);
      expect(await result).toEqual({ ok: false, reason: 'extension-blocked' });
      expect(openPath).not.toHaveBeenCalled();
    },
  );
});

const LOCAL_BRAIN_WINDOW = {
  caller: { kind: 'main', window: 'device-brain' },
  localFolderOf: () => deviceBrainFolder('/Users/ana/brain'),
} as const;

describe('openFileLinkSafely against the real filesystem', () => {
  let root: string;

  beforeEach(() => {
    root = realpathSync(mkdtempSync(join(tmpdir(), 'ok-file-link-')));
    mkdirSync(join(root, 'Work', 'Calculator.app', 'Contents'), { recursive: true });
    writeFileSync(join(root, 'Work', 'Q3 report.pdf'), '%PDF-1.4');
    writeFileSync(join(root, 'Work', 'run.command'), '#!/bin/sh\n', { mode: 0o755 });
    writeFileSync(join(root, 'Work', 'install.sh'), '#!/bin/sh\n', { mode: 0o755 });
  });

  afterEach(() => {
    rmSync(root, { recursive: true, force: true });
  });

  async function click(url: string) {
    const opened: string[] = [];
    const revealed: string[] = [];
    const refusals: string[] = [];
    const outcome = await openFileLinkSafely(
      {
        openMarkdownFile: async () => ({ kind: 'opened' as const }),
        ...LOCAL_BRAIN_WINDOW,
        platform: process.platform,
        openPath: async (canonical) => {
          opened.push(canonical);
          return '';
        },
        showItemInFolder: (canonical) => revealed.push(canonical),
        log: (reason) => refusals.push(reason),
      },
      url,
    );
    return { outcome, opened, revealed, refusals };
  }

  const urlOf = (...segments: string[]) => pathToFileURL(join(root, ...segments)).href;

  test('a file outside every brain opens with its default app', async () => {
    const result = await click(urlOf('Work', 'Q3 report.pdf'));
    expect(result).toEqual({
      outcome: 'opened',
      opened: [join(root, 'Work', 'Q3 report.pdf')],
      revealed: [],
      refusals: [],
    });
  });

  test.each(['run.command', 'install.sh'])(
    '%s is never opened; Finder shows it instead',
    async (name) => {
      const result = await click(urlOf('Work', name));
      expect(result).toEqual({
        outcome: 'opened',
        opened: [],
        revealed: [join(root, 'Work', name)],
        refusals: [],
      });
    },
  );

  test('an application bundle is never launched; Finder shows it instead', async () => {
    const result = await click(urlOf('Work', 'Calculator.app'));
    expect(result).toEqual({
      outcome: 'opened',
      opened: [],
      revealed: [join(root, 'Work', 'Calculator.app')],
      refusals: [],
    });
  });

  test('a folder that is gone before Finder can show it answers not-found and logs why', async () => {
    const refusals: unknown[] = [];
    let resolutions = 0;
    const outcome = await openFileLinkSafely(
      {
        openMarkdownFile: async () => ({ kind: 'opened' as const }),
        ...LOCAL_BRAIN_WINDOW,
        platform: process.platform,
        openPath: async () => '',
        showItemInFolder: () => {},
        resolveCanonical: (path) => {
          resolutions += 1;
          if (resolutions > 1) throw Object.assign(new Error('gone'), { code: 'ENOENT' });
          return realpathSync(path);
        },
        log: (reason, details) => refusals.push([reason, details]),
      },
      urlOf('Work'),
    );
    expect({ outcome, refusals }).toEqual({
      outcome: 'not-found',
      refusals: [['not-a-file', { reveal: 'not-found' }]],
    });
  });

  test('a folder is shown in Finder rather than opened', async () => {
    const result = await click(urlOf('Work'));
    expect(result.opened).toEqual([]);
    expect(result.revealed).toEqual([join(root, 'Work')]);
    expect(result.outcome).toBe('opened');
  });

  test.skipIf(process.platform === 'win32')(
    'a .pdf symlink to an executable is never opened',
    async () => {
      symlinkSync('run.command', join(root, 'Work', 'brochure.pdf'));
      const result = await click(urlOf('Work', 'brochure.pdf'));
      expect(result.opened).toEqual([]);
      expect(result.revealed).toEqual([join(root, 'Work', 'run.command')]);
    },
  );

  test.each([
    { name: 'a sender the window registry rejects', caller: undefined },
    { name: 'a Cloud brain window', caller: { kind: 'main', window: 'cloud-brain' } },
    {
      name: 'a note window with no brain on this computer',
      caller: { kind: 'note', window: 'cloud-note' },
    },
  ] as const)(
    'a link clicked in $name is refused before the file system is touched',
    async ({ caller }) => {
      const touched: string[] = [];
      const refusals: string[] = [];
      const outcome = await openFileLinkSafely(
        {
          openMarkdownFile: async () => ({ kind: 'opened' as const }),
          caller,
          localFolderOf: (window) =>
            window === 'device-brain' ? deviceBrainFolder(root) : undefined,
          platform: process.platform,
          openPath: async (canonical) => {
            touched.push(canonical);
            return '';
          },
          showItemInFolder: (canonical) => touched.push(canonical),
          resolveCanonical: (path) => {
            touched.push(path);
            return path;
          },
          log: (reason) => refusals.push(reason),
        },
        urlOf('Work', 'Q3 report.pdf'),
      );
      expect({ outcome, touched, refusals }).toEqual({
        outcome: 'blocked',
        touched: [],
        refusals: ['not-a-local-window'],
      });
    },
  );

  test.each([
    {
      name: 'a brain window showing a brain on this computer',
      caller: { kind: 'main', window: 'device-brain' },
    },
    { name: 'a single-file window', caller: { kind: 'lone-file', window: 'loose-note' } },
  ] as const)('a link clicked in $name opens the file', async ({ caller }) => {
    const opened: string[] = [];
    const outcome = await openFileLinkSafely(
      {
        openMarkdownFile: async () => ({ kind: 'opened' as const }),
        caller,
        localFolderOf: (window) =>
          window === 'device-brain' ? deviceBrainFolder(root) : undefined,
        platform: process.platform,
        openPath: async (canonical) => {
          opened.push(canonical);
          return '';
        },
        showItemInFolder: () => {},
        log: () => {},
      },
      urlOf('Work', 'Q3 report.pdf'),
    );
    expect({ outcome, opened }).toEqual({
      outcome: 'opened',
      opened: [join(root, 'Work', 'Q3 report.pdf')],
    });
  });

  test.each([
    { name: 'a Cloud brain window', caller: { kind: 'main', window: 'cloud-brain' } },
    { name: 'the Home window', caller: { kind: 'main', window: 'home' } },
  ] as const)(
    'a Markdown page linked from $name opens in OpenKnowledge and nothing reaches the OS',
    async ({ caller }) => {
      writeFileSync(join(root, 'Work', 'migration-report.md'), '# Report\n');
      const pages: string[] = [];
      const touched: string[] = [];
      const outcome = await openFileLinkSafely(
        {
          caller,
          localFolderOf: () => undefined,
          platform: process.platform,
          openPath: async (canonical) => {
            touched.push(canonical);
            return '';
          },
          showItemInFolder: (canonical) => touched.push(canonical),
          openMarkdownFile: async (canonical) => {
            pages.push(canonical);
            return { kind: 'opened' };
          },
          log: () => {},
        },
        urlOf('Work', 'migration-report.md'),
      );
      expect({ outcome, pages, touched }).toEqual({
        outcome: 'opened',
        pages: [join(root, 'Work', 'migration-report.md')],
        touched: [],
      });
    },
  );

  test('a missing Markdown page linked from a Cloud brain window answers not-found', async () => {
    const refusals: string[] = [];
    const touched: string[] = [];
    const outcome = await openFileLinkSafely(
      {
        caller: { kind: 'main', window: 'cloud-brain' },
        localFolderOf: () => undefined,
        platform: process.platform,
        openPath: async (canonical) => {
          touched.push(canonical);
          return '';
        },
        showItemInFolder: (canonical) => touched.push(canonical),
        openMarkdownFile: async (canonical) => {
          touched.push(canonical);
          return { kind: 'opened' };
        },
        log: (reason) => refusals.push(reason),
      },
      urlOf('Work', 'gone.md'),
    );
    expect({ outcome, touched, refusals }).toEqual({
      outcome: 'not-found',
      touched: [],
      refusals: ['not-found'],
    });
  });

  test('a Markdown-named folder linked from a Cloud brain window is refused, not shown', async () => {
    mkdirSync(join(root, 'Work', 'Archive.md'));
    const refusals: string[] = [];
    const touched: string[] = [];
    const outcome = await openFileLinkSafely(
      {
        caller: { kind: 'main', window: 'cloud-brain' },
        localFolderOf: () => undefined,
        platform: process.platform,
        openPath: async (canonical) => {
          touched.push(canonical);
          return '';
        },
        showItemInFolder: (canonical) => touched.push(canonical),
        openMarkdownFile: async (canonical) => {
          touched.push(canonical);
          return { kind: 'opened' };
        },
        log: (reason) => refusals.push(reason),
      },
      urlOf('Work', 'Archive.md'),
    );
    expect({ outcome, touched, refusals }).toEqual({
      outcome: 'blocked',
      touched: [],
      refusals: ['not-a-local-window'],
    });
  });

  test('a Markdown page opens in OpenKnowledge, not in its default app', async () => {
    writeFileSync(join(root, 'Work', 'Plan.md'), '# Plan\n');
    const pages: string[] = [];
    const opened: string[] = [];
    const outcome = await openFileLinkSafely(
      {
        ...LOCAL_BRAIN_WINDOW,
        platform: process.platform,
        openPath: async (canonical) => {
          opened.push(canonical);
          return '';
        },
        showItemInFolder: () => {},
        openMarkdownFile: async (canonical) => {
          pages.push(canonical);
          return { kind: 'opened' };
        },
        log: () => {},
      },
      urlOf('Work', 'Plan.md'),
    );
    expect({ outcome, pages, opened }).toEqual({
      outcome: 'opened',
      pages: [join(root, 'Work', 'Plan.md')],
      opened: [],
    });
  });

  test('a Markdown page OpenKnowledge cannot open answers failed and hands nothing to the OS', async () => {
    writeFileSync(join(root, 'Work', 'Plan.md'), '# Plan\n');
    const opened: string[] = [];
    const refusals: string[] = [];
    const outcome = await openFileLinkSafely(
      {
        ...LOCAL_BRAIN_WINDOW,
        platform: process.platform,
        openPath: async (canonical) => {
          opened.push(canonical);
          return '';
        },
        showItemInFolder: () => {},
        openMarkdownFile: async () => ({ kind: 'not-opened', reason: 'refused' }),
        log: (reason) => refusals.push(reason),
      },
      urlOf('Work', 'Plan.md'),
    );
    expect({ outcome, opened, refusals }).toEqual({
      outcome: 'failed',
      opened: [],
      refusals: ['markdown-refused'],
    });
  });

  test.skipIf(process.platform === 'win32').each([
    { name: 'a brain window showing a brain on this computer', ...LOCAL_BRAIN_WINDOW },
    {
      name: 'a Cloud brain window',
      caller: { kind: 'main', window: 'cloud-brain' },
      localFolderOf: () => undefined,
    },
  ] as const)(
    'a .md symlink to an executable linked from $name is refused: not opened as a page, by the OS or in Finder',
    async ({ caller, localFolderOf }) => {
      symlinkSync('run.command', join(root, 'Work', 'Plan.md'));
      const touched: string[] = [];
      const refusals: string[] = [];
      const outcome = await openFileLinkSafely(
        {
          caller,
          localFolderOf,
          platform: process.platform,
          openPath: async (canonical) => {
            touched.push(canonical);
            return '';
          },
          showItemInFolder: (canonical) => touched.push(canonical),
          openMarkdownFile: async (canonical) => {
            touched.push(canonical);
            return { kind: 'opened' };
          },
          log: (reason) => refusals.push(reason),
        },
        urlOf('Work', 'Plan.md'),
      );
      expect({ outcome, touched, refusals }).toEqual({
        outcome: 'blocked',
        touched: [],
        refusals: ['extension-blocked'],
      });
    },
  );

  test('a missing file answers not-found and opens nothing', async () => {
    const result = await click(urlOf('Work', 'gone.pdf'));
    expect(result).toEqual({
      outcome: 'not-found',
      opened: [],
      revealed: [],
      refusals: ['not-found'],
    });
  });

  test.each([
    'file://fileserver/share/report.pdf',
    'https://example.com/report.pdf',
    'task-manager:///task/abc123',
    'not a url',
  ])('%s is refused before the file system is touched', async (url) => {
    const result = await click(url);
    expect(result).toEqual({
      outcome: 'blocked',
      opened: [],
      revealed: [],
      refusals: ['not-a-local-file-url'],
    });
  });
});

describe('openFileLinkSafely reads the path from the address', () => {
  async function pathOpenedFor(url: string, platform: NodeJS.Platform) {
    const touched: string[] = [];
    const outcome = await openFileLinkSafely(
      {
        openMarkdownFile: async () => ({ kind: 'opened' as const }),
        ...LOCAL_BRAIN_WINDOW,
        platform,
        openPath: async () => '',
        showItemInFolder: () => {},
        resolveCanonical: (path) => {
          touched.push(path);
          return path;
        },
        statKind: () => 'file',
        log: () => {},
      },
      url,
    );
    return { outcome, touched };
  }

  test.each([
    {
      url: 'file:///Users/ana/Q3%20report.pdf',
      platform: 'darwin',
      path: '/Users/ana/Q3 report.pdf',
    },
    { url: 'file://localhost/Users/ana/a.pdf', platform: 'darwin', path: '/Users/ana/a.pdf' },
    { url: 'file:///C:/Users/ana/a.pdf', platform: 'win32', path: 'C:\\Users\\ana\\a.pdf' },
    {
      url: 'file:///C:/Users/ana/Q3%20report.pdf',
      platform: 'win32',
      path: 'C:\\Users\\ana\\Q3 report.pdf',
    },
  ] as const)('$url on $platform opens $path', async ({ url, platform, path }) => {
    expect(await pathOpenedFor(url, platform)).toEqual({ outcome: 'opened', touched: [path] });
  });

  test.each([
    { url: 'file://fileserver/share/a.pdf', platform: 'win32' },
    { url: 'file://fileserver/share/a.pdf', platform: 'darwin' },
    { url: 'file:///Users/ana/a.pdf', platform: 'win32' },
    { url: 'file:///C:/a%5C..%5Cb.pdf', platform: 'win32' },
    { url: 'file:///a%2Fb.pdf', platform: 'darwin' },
  ] as const)('$url on $platform names no local file', async ({ url, platform }) => {
    expect(await pathOpenedFor(url, platform)).toEqual({ outcome: 'blocked', touched: [] });
  });
});

describe('openFileLinkSafely on Windows', () => {
  test.each([
    'file:///C:/Windows/System32/calc.exe::$DATA',
    'file:///C:/Users/ana/notes.txt:evil.exe',
    'file:///C:/Windows/System32/calc.exe%20',
    'file:///C:/Windows/System32/calc.exe.',
    'file:///C:/Users/ana/Tools./report.pdf',
  ])(
    '%s names a file Windows reads under another name and is refused before the file system is touched',
    async (url) => {
      const touched: string[] = [];
      const outcome = await openFileLinkSafely(
        {
          openMarkdownFile: async () => ({ kind: 'opened' as const }),
          ...LOCAL_BRAIN_WINDOW,
          platform: 'win32',
          openPath: async (canonical) => {
            touched.push(canonical);
            return '';
          },
          showItemInFolder: (canonical) => touched.push(canonical),
          resolveCanonical: (path) => {
            touched.push(path);
            return path;
          },
          statKind: () => 'file',
          log: () => {},
        },
        url,
      );
      expect({ outcome, touched }).toEqual({ outcome: 'blocked', touched: [] });
    },
  );

  test('a network share link is refused before the file system is touched', async () => {
    const touched: string[] = [];
    const outcome = await openFileLinkSafely(
      {
        openMarkdownFile: async () => ({ kind: 'opened' as const }),
        ...LOCAL_BRAIN_WINDOW,
        platform: 'win32',
        openPath: async (canonical) => {
          touched.push(canonical);
          return '';
        },
        showItemInFolder: (canonical) => touched.push(canonical),
        resolveCanonical: (path) => {
          touched.push(path);
          return path;
        },
        statKind: () => 'file',
        log: () => {},
      },
      'file://fileserver/share/report.pdf',
    );
    expect(outcome).toBe('blocked');
    expect(touched).toEqual([]);
  });

  test('a drive-letter file opens at its Windows path', async () => {
    const opened: string[] = [];
    const outcome = await openFileLinkSafely(
      {
        openMarkdownFile: async () => ({ kind: 'opened' as const }),
        ...LOCAL_BRAIN_WINDOW,
        platform: 'win32',
        openPath: async (canonical) => {
          opened.push(canonical);
          return '';
        },
        showItemInFolder: () => {},
        resolveCanonical: (path) => path,
        statKind: () => 'file',
        log: () => {},
      },
      'file:///C:/Users/ana/report.pdf',
    );
    expect(outcome).toBe('opened');
    expect(opened).toEqual(['C:\\Users\\ana\\report.pdf']);
  });
});

describe('openAssetSafely on Windows', () => {
  test.each([
    'tools/calc.exe::$DATA',
    'notes.txt:evil.exe',
    'tools/calc.exe ',
    'Tools./report.pdf',
  ])(
    '%s names a file Windows reads under another name and is refused before the file system is touched',
    async (relPath) => {
      const touched: string[] = [];
      const result = await openAssetSafely(
        {
          projectPath: 'C:\\brain',
          platform: 'win32',
          openPath: async (canonical) => {
            touched.push(canonical);
            return '';
          },
          resolveCanonical: (path) => {
            touched.push(path);
            return path;
          },
          statKind: () => 'file',
        },
        relPath,
      );
      expect({ result, touched }).toEqual({
        result: { ok: false, reason: 'path-escape' },
        touched: [],
      });
    },
  );
});

describe('openAssetSafely keeps refusing absolute paths', () => {
  test('an absolute path is still path-escape in a brain folder', async () => {
    const openPath = vi.fn(async (_: string) => '');
    const result = await openAssetSafely(
      {
        projectPath: BRAIN,
        platform: POSIX,
        openPath,
        resolveCanonical: (path) => path,
        statKind: () => 'file',
      },
      '/etc/hosts.txt',
    );
    expect(result).toEqual({ ok: false, reason: 'path-escape' });
    expect(openPath).not.toHaveBeenCalled();
  });
});

describe('openAssetForWindow (the open-asset channel)', () => {
  const ORIGIN = 'http://127.0.0.1:5200';
  function deps(over: { shownOrigin?: string | null; projectPath?: string | undefined } = {}) {
    return {
      projectPath: 'projectPath' in over ? over.projectPath : BRAIN,
      shownOrigin: 'shownOrigin' in over ? (over.shownOrigin ?? null) : ORIGIN,
      platform: 'darwin' as NodeJS.Platform,
      openPath: vi.fn(async (_: string) => ''),
      showItemInFolder: vi.fn((_: string) => {}),
      resolveCanonical: (p: string) => p,
      statKind: () => 'file' as const,
      logRefusal: vi.fn((_reason: string, _details?: { readonly reveal: string }) => {}),
    };
  }
  const fallback = { revealIfRefused: true, server: ORIGIN } as const;

  test('a request for the brain that the window shows opens the file, or shows a blocked file in its folder with no error in the log', async () => {
    const d = deps();
    expect(await openAssetForWindow(d, 'notes/meeting.pdf', fallback)).toEqual({ ok: true });
    expect(await openAssetForWindow(d, 'tools/setup.sh', fallback)).toEqual({
      ok: false,
      reason: 'extension-blocked',
      reveal: 'dispatched',
    });
    expect(d.showItemInFolder).toHaveBeenCalledWith(`${BRAIN}/tools/setup.sh`);
    expect(d.logRefusal).not.toHaveBeenCalled();
  });

  test.each([
    ['another brain', 'http://127.0.0.1:5999'],
    ['no brain', null],
  ])(
    'a request for a brain while the window shows %s is refused as not-the-shown-brain, and nothing opens or shows',
    async (_shown, shownOrigin) => {
      const d = deps({ shownOrigin });
      expect(await openAssetForWindow(d, 'notes/meeting.pdf', fallback)).toEqual({
        ok: false,
        reason: 'not-the-shown-brain',
      });
      expect(d.openPath).not.toHaveBeenCalled();
      expect(d.showItemInFolder).not.toHaveBeenCalled();
      expect(d.logRefusal.mock.calls).toEqual([['not-the-shown-brain']]);
    },
  );

  test('a request for the folder fallback that names no brain is refused', async () => {
    const d = deps();
    expect(await openAssetForWindow(d, 'tools/setup.sh', { revealIfRefused: true })).toEqual({
      ok: false,
      reason: 'not-the-shown-brain',
    });
    expect(d.showItemInFolder).not.toHaveBeenCalled();
  });

  test('a plain open with no options still opens, and logs a refusal by its bare reason', async () => {
    const d = deps();
    expect(await openAssetForWindow(d, 'notes/meeting.pdf', undefined)).toEqual({ ok: true });
    expect(await openAssetForWindow(d, 'tools/setup.sh', undefined)).toEqual({
      ok: false,
      reason: 'extension-blocked',
    });
    expect(d.showItemInFolder).not.toHaveBeenCalled();
    expect(d.logRefusal.mock.calls).toEqual([['extension-blocked', undefined]]);
  });

  test('a request for a brain that the window left, so that it has no folder and shows no brain, is refused as not-the-shown-brain', async () => {
    const d = deps({ projectPath: undefined, shownOrigin: null });
    expect(await openAssetForWindow(d, 'notes/meeting.pdf', fallback)).toEqual({
      ok: false,
      reason: 'not-the-shown-brain',
    });
    expect(d.logRefusal.mock.calls).toEqual([['not-the-shown-brain']]);
  });

  test('a plain open from a window with no brain folder is refused as path-escape', async () => {
    const d = deps({ projectPath: undefined });
    expect(await openAssetForWindow(d, 'notes/meeting.pdf', undefined)).toEqual({
      ok: false,
      reason: 'path-escape',
    });
    expect(d.logRefusal.mock.calls).toEqual([['path-escape']]);
  });
});
