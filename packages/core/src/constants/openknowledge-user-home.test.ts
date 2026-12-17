import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, relative } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  cloudStateDirectoryMode,
  currentHomePath,
  openKnowledgeUploadsDir,
  openKnowledgeUserHomeDir,
  uploadsRoot,
} from './openknowledge-user-home.ts';
import { DESKTOP_PRODUCTS, OK_CHANNEL_ENV } from './product.ts';
import { posixOpenKnowledgeManagedBinDir } from './user-home.ts';

const HOME = '/Users/someone';

afterEach(() => {
  vi.unstubAllEnvs();
});

describe('directory creation modes', () => {
  it.each(Object.values(DESKTOP_PRODUCTS))('keeps new $productName state owner-only', (product) => {
    const home = mkdtempSync(join(tmpdir(), 'ok-directory-mode-'));
    try {
      expect(
        cloudStateDirectoryMode(join(home, product.userHomeDirName, 'folders', 'id'), { home }),
      ).toBe(0o700);
      expect(cloudStateDirectoryMode(join(home, 'notes', '.openknowledge'), { home })).toBe(0o777);
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  it.each([
    { name: 'into the Cloud tree', cloudDestination: true, expected: 0o700 },
    { name: 'out of the Cloud tree', cloudDestination: false, expected: 0o777 },
  ])('follows a directory alias $name', ({ cloudDestination, expected }) => {
    const originalMask = process.umask(0o002);
    try {
      const home = mkdtempSync(join(tmpdir(), 'ok-directory-mode-'));
      try {
        const cloudRoot = join(home, '.openknowledge-cloud');
        const brain = join(home, 'project');
        mkdirSync(cloudRoot, { mode: 0o700 });
        mkdirSync(brain);
        const alias = cloudDestination ? join(home, 'cloud-alias') : join(cloudRoot, 'output-link');
        symlinkSync(cloudDestination ? cloudRoot : brain, alias, 'junction');

        expect(cloudStateDirectoryMode(join(alias, 'run'), { home })).toBe(expected);
      } finally {
        rmSync(home, { recursive: true, force: true });
      }
    } finally {
      process.umask(originalMask);
    }
  });
});

describe('per-channel user home', () => {
  it('uses a private OSS state directory separate from the vendor home', () => {
    vi.stubEnv(OK_CHANNEL_ENV, 'oss');
    const root = openKnowledgeUserHomeDir(HOME);
    expect(root).toBe(join(HOME, '.openknowledge-oss'));
    expect(cloudStateDirectoryMode(join(root, 'run'), { home: HOME })).toBe(0o700);
    expect(currentHomePath(join(HOME, '.open-knowledge-oss'), HOME)).toBe(
      join(HOME, '.open-knowledge-oss'),
    );
  });
  it('keeps Stable on ~/.openknowledge', () => {
    vi.stubEnv(OK_CHANNEL_ENV, 'stable');
    expect(openKnowledgeUserHomeDir(HOME)).toBe(join(HOME, '.openknowledge'));
    expect(posixOpenKnowledgeManagedBinDir(HOME)).toBe('/Users/someone/.openknowledge/bin');
  });

  it('gives Beta a sibling ~/.openknowledge-beta root for its home, PATH shims, and user config', () => {
    vi.stubEnv(OK_CHANNEL_ENV, 'beta');
    expect(openKnowledgeUserHomeDir(HOME)).toBe(join(HOME, '.openknowledge-beta'));
    expect(posixOpenKnowledgeManagedBinDir(HOME)).toBe('/Users/someone/.openknowledge-beta/bin');
  });

  it('never nests one channel root inside the other', () => {
    vi.stubEnv(OK_CHANNEL_ENV, 'stable');
    const stable = openKnowledgeUserHomeDir(HOME);
    vi.stubEnv(OK_CHANNEL_ENV, 'beta');
    const beta = openKnowledgeUserHomeDir(HOME);
    expect(relative(stable, beta).startsWith('..')).toBe(true);
    expect(relative(beta, stable).startsWith('..')).toBe(true);
  });

  it('resolves the channel from a Beta executable without an override', () => {
    vi.stubEnv(OK_CHANNEL_ENV, undefined);
    const execPath = process.execPath;
    Object.defineProperty(process, 'execPath', {
      value: '/Applications/OpenKnowledge Beta.app/Contents/MacOS/OpenKnowledge Beta',
      configurable: true,
    });
    try {
      expect(openKnowledgeUserHomeDir(HOME)).toBe(join(HOME, '.openknowledge-beta'));
    } finally {
      Object.defineProperty(process, 'execPath', { value: execPath, configurable: true });
    }
  });
});

describe('uploads folder', () => {
  it('names one folder for a home reached through a link, from the home or from its channel folder', () => {
    const root = realpathSync.native(mkdtempSync(join(tmpdir(), 'ok-uploads-home-')));
    try {
      const home = join(root, 'home');
      const linked = join(root, 'linked-home');
      mkdirSync(home);
      symlinkSync(home, linked, process.platform === 'win32' ? 'junction' : 'dir');

      const fromHome = uploadsRoot(DESKTOP_PRODUCTS.cloud, linked);

      expect(fromHome).toBe(join(home, '.openknowledge-cloud', 'uploads'));
      expect(openKnowledgeUploadsDir(join(linked, '.openknowledge-cloud'))).toBe(fromHome);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe('currentHomePath', () => {
  it('maps a path an earlier version stored under its hyphenated home onto the renamed home', () => {
    expect(currentHomePath('/Users/a/.open-knowledge-cloud/daemon/ab12', '/Users/a')).toBe(
      '/Users/a/.openknowledge-cloud/daemon/ab12',
    );
    expect(currentHomePath('/Users/a/.open-knowledge', '/Users/a')).toBe('/Users/a/.openknowledge');
  });

  it('leaves every other path as it is', () => {
    expect(currentHomePath('/Users/a/.openknowledge-cloud/daemon/ab12', '/Users/a')).toBe(
      '/Users/a/.openknowledge-cloud/daemon/ab12',
    );
    expect(currentHomePath('/Users/b/.open-knowledge-cloud/daemon', '/Users/a')).toBe(
      '/Users/b/.open-knowledge-cloud/daemon',
    );
    expect(currentHomePath('/Users/a/.open-knowledge-cloudy/x', '/Users/a')).toBe(
      '/Users/a/.open-knowledge-cloudy/x',
    );
  });
});
