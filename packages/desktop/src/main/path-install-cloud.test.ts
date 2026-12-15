import { pathShimBinDir, pathShimBlockLabel } from '@inkeep/openknowledge-core';
import { describe, expect, test, vi } from 'vitest';
import { commandWrapperPathInBundle } from './bundle-paths.ts';
import * as nodeFs from './path-install.test-helper.ts';
import {
  chmodSync,
  dirname,
  existsSync,
  join,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  tmpdir,
  writeFileSync,
} from './path-install.test-helper.ts';

vi.mock('../shared/desktop-variant.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../shared/desktop-variant.ts')>();
  return { ...actual, DESKTOP_VARIANT: actual.DESKTOP_VARIANTS.cloud };
});

import {
  computePathInstallDescriptor,
  computePathInstallStatus,
  ensureCliOnPath,
  isTerminalCommandOn,
  pathInstallMarkerPath,
  removePathShimFromRcFiles,
} from './path-install.test-helper.ts';

const BEGIN = `# >>> ${pathShimBlockLabel('cloud')} >>>`;

function home(): string {
  const userHome = mkdtempSync(join(tmpdir(), 'ok-cloud-path-install-'));
  const wrapper = commandWrapperPathInBundle(cloudExecutablePath(userHome), 'cloud', 'darwin');
  mkdirSync(dirname(wrapper), { recursive: true });
  writeFileSync(wrapper, '#!/bin/sh\nexit 0\n');
  return userHome;
}

function cloudExecutablePath(userHome: string): string {
  return join(userHome, 'OpenKnowledge Cloud.app', 'Contents', 'MacOS', 'OpenKnowledge Cloud');
}

function launch(
  userHome: string,
  shell: string,
  consentDecision?: { status: 'granted' | 'declined'; at: string },
) {
  return ensureCliOnPath({
    executablePath: cloudExecutablePath(userHome),
    isPackaged: true,
    platform: 'darwin',
    home: userHome,
    bundleVersion: '0.90.0-cloud.0',
    env: { HOME: userHome, SHELL: shell },
    spawn: async () => ({ code: 0, stdout: '/usr/bin:/bin', stderr: '' }),
    ...(consentDecision ? { consentDecision } : {}),
    logger: { event: () => {} },
  });
}

function consent(userHome: string, shell: string) {
  return launch(userHome, shell, { status: 'granted', at: '2026-10-16T00:00:00.000Z' });
}

function treeSnapshot(dir: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const entry of readdirSync(dir, { recursive: true, withFileTypes: true })) {
    const path = join(entry.parentPath, entry.name);
    const stat = nodeFs.lstatSync(path);
    out[path] = `${stat.mode}:${stat.mtimeMs}:${stat.isFile() ? readFileSync(path, 'utf8') : ''}`;
  }
  return out;
}

const ZSH_ENV = { SHELL: '/bin/zsh' };

function blockCount(path: string): number {
  if (!existsSync(path)) return 0;
  return readFileSync(path, 'utf8').split(BEGIN).length - 1;
}

describe('Cloud terminal command PATH block', () => {
  test('consent for a zsh user writes the managed block to ~/.zprofile as well as ~/.zshrc', async () => {
    const userHome = home();

    const result = await consent(userHome, '/bin/zsh');

    expect(result.status).toBe('installed');
    expect(blockCount(join(userHome, '.zshrc'))).toBe(1);
    expect(blockCount(join(userHome, '.zprofile'))).toBe(1);
  });

  test('consenting again keeps exactly one block per file', async () => {
    const userHome = home();
    writeFileSync(join(userHome, '.zprofile'), 'export EDITOR=vim\n');

    await consent(userHome, '/bin/zsh');
    await consent(userHome, '/bin/zsh');

    expect(blockCount(join(userHome, '.zshrc'))).toBe(1);
    expect(blockCount(join(userHome, '.zprofile'))).toBe(1);
    expect(readFileSync(join(userHome, '.zprofile'), 'utf8')).toContain('export EDITOR=vim\n');
  });

  test('turning the terminal command off removes the block from ~/.zprofile and ~/.zshrc', async () => {
    const userHome = home();
    await consent(userHome, '/bin/zsh');

    const removed = removePathShimFromRcFiles({
      home: userHome,
      platform: 'darwin',
      env: { SHELL: '/bin/zsh' },
      logger: { event: () => {} },
    });

    expect(removed).toMatchObject({ status: 'removed' });
    expect(blockCount(join(userHome, '.zshrc'))).toBe(0);
    expect(blockCount(join(userHome, '.zprofile'))).toBe(0);
  });

  test('a bash user keeps the current files and gets no ~/.zprofile', async () => {
    const userHome = home();

    await consent(userHome, '/bin/bash');

    expect(blockCount(join(userHome, '.bash_profile'))).toBe(1);
    expect(existsSync(join(userHome, '.zprofile'))).toBe(false);
  });

  test('on Windows, where the installer owns PATH, first run treats the terminal command as set up and offers no toggle', () => {
    const userHome = home();
    writeFileSync(join(userHome, '.bash_profile'), '');
    const descriptor = (platform: string) =>
      computePathInstallDescriptor({
        home: userHome,
        env: { SHELL: '/usr/bin/bash' },
        platform,
        logger: { event: () => {} },
      });

    expect(descriptor('darwin')).toMatchObject({ shellDetected: true, alreadyInstalled: false });
    expect(descriptor('win32')).toMatchObject({ shellDetected: false, alreadyInstalled: true });
  });

  test('a command link without a managed rc block reads as off, and reading it writes nothing', async () => {
    const userHome = home();
    await consent(userHome, '/bin/zsh');
    removePathShimFromRcFiles({
      home: userHome,
      platform: 'darwin',
      env: ZSH_ENV,
      logger: { event: () => {} },
    });
    const markerPath = pathInstallMarkerPath(userHome);
    const { consent: _withdrawn, ...undecided } = JSON.parse(readFileSync(markerPath, 'utf8'));
    writeFileSync(markerPath, JSON.stringify(undecided));
    expect(existsSync(join(userHome, '.openknowledge-cloud', 'bin', 'openknowledge-cloud'))).toBe(
      true,
    );
    const before = treeSnapshot(userHome);

    expect(isTerminalCommandOn({ home: userHome, env: ZSH_ENV, platform: 'darwin' })).toBe(false);
    expect(treeSnapshot(userHome)).toEqual(before);
  });

  test('a managed rc block from before consent was recorded reads as on', async () => {
    const userHome = home();
    await consent(userHome, '/bin/zsh');
    const markerPath = pathInstallMarkerPath(userHome);
    const { consent: _recorded, ...olderMarker } = JSON.parse(readFileSync(markerPath, 'utf8'));
    writeFileSync(markerPath, JSON.stringify(olderMarker));

    expect(isTerminalCommandOn({ home: userHome, env: ZSH_ENV, platform: 'darwin' })).toBe(true);
  });

  test('turning it off reads as off even when a block could not be stripped', async () => {
    const userHome = home();
    await consent(userHome, '/bin/zsh');
    const zshrc = join(userHome, '.zshrc');
    removePathShimFromRcFiles({
      home: userHome,
      platform: 'darwin',
      env: ZSH_ENV,
      logger: { event: () => {} },
      fs: {
        ...nodeFs,
        writeFileSync: (path: string, content: string) => {
          if (path === zshrc) throw Object.assign(new Error('EACCES'), { code: 'EACCES' });
          nodeFs.writeFileSync(path, content);
        },
      },
    });

    expect(blockCount(zshrc)).toBe(1);
    expect(
      computePathInstallStatus({ home: userHome, env: ZSH_ENV, platform: 'darwin' }).state,
    ).toBe('installed');
    expect(isTerminalCommandOn({ home: userHome, env: ZSH_ENV, platform: 'darwin' })).toBe(false);
  });
});

describe('a broken consented Cloud terminal command', () => {
  const status = (userHome: string) =>
    computePathInstallStatus({
      home: userHome,
      env: ZSH_ENV,
      platform: 'darwin',
      executablePath: cloudExecutablePath(userHome),
    });

  function asConsentedBeforeZprofile(userHome: string): string {
    const zprofile = join(userHome, '.zprofile');
    rmSync(zprofile);
    const markerPath = pathInstallMarkerPath(userHome);
    const marker = JSON.parse(readFileSync(markerPath, 'utf8')) as { rcFiles: string[] };
    writeFileSync(
      markerPath,
      JSON.stringify({ ...marker, rcFiles: marker.rcFiles.filter((file) => file !== zprofile) }),
    );
    return zprofile;
  }

  test('an install consented before ~/.zprofile was a target reads as needing a fix, and consenting again adds it', async () => {
    const userHome = home();
    await consent(userHome, '/bin/zsh');
    const zprofile = asConsentedBeforeZprofile(userHome);
    const before = treeSnapshot(userHome);

    expect(status(userHome)).toMatchObject({ state: 'installed', needsFix: true });
    expect(
      computePathInstallDescriptor({ home: userHome, env: ZSH_ENV, platform: 'darwin' })
        .alreadyInstalled,
    ).toBe(false);
    expect(treeSnapshot(userHome)).toEqual(before);

    await consent(userHome, '/bin/zsh');

    expect(status(userHome).needsFix).toBeUndefined();
    expect(blockCount(zprofile)).toBe(1);
  });

  test('a block the user deleted from a file it was written to is an opt-out, not a fix', async () => {
    const userHome = home();
    await consent(userHome, '/bin/zsh');
    writeFileSync(join(userHome, '.zprofile'), '');

    expect(status(userHome)).toMatchObject({ state: 'installed' });
    expect(status(userHome).needsFix).toBeUndefined();
  });

  test('a missing or stale command link reads as needing a fix, reading writes nothing, and consenting again fixes it', async () => {
    const userHome = home();
    await consent(userHome, '/bin/zsh');
    const link = join(pathShimBinDir('cloud', userHome), 'openknowledge-cloud');
    expect(existsSync(link)).toBe(true);
    expect(status(userHome)).toMatchObject({ state: 'installed' });
    expect(status(userHome).needsFix).toBeUndefined();

    rmSync(link);
    const before = treeSnapshot(userHome);
    expect(status(userHome)).toMatchObject({ state: 'installed', needsFix: true });
    expect(treeSnapshot(userHome)).toEqual(before);

    await consent(userHome, '/bin/zsh');
    expect(status(userHome).needsFix).toBeUndefined();

    rmSync(link);
    symlinkSync('/Applications/Elsewhere.app/Contents/MacOS/openknowledge-cloud', link);
    expect(status(userHome)).toMatchObject({ state: 'installed', needsFix: true });
  });

  test('a terminal command that was never consented or was turned off is never offered a fix', async () => {
    const userHome = home();
    expect(status(userHome)).toMatchObject({ state: 'not-installed' });
    expect(status(userHome).needsFix).toBeUndefined();

    await consent(userHome, '/bin/zsh');
    removePathShimFromRcFiles({ home: userHome, env: ZSH_ENV, logger: { event: () => {} } });
    expect(status(userHome)).toMatchObject({ state: 'not-installed' });
    expect(status(userHome).needsFix).toBeUndefined();
  });

  test('turning it off when a block could not be stripped offers no fix for the link it removed', async () => {
    const userHome = home();
    await consent(userHome, '/bin/zsh');
    const zshrc = join(userHome, '.zshrc');
    const link = join(pathShimBinDir('cloud', userHome), 'openknowledge-cloud');
    rmSync(link);
    expect(status(userHome)).toMatchObject({ state: 'installed', needsFix: true });

    removePathShimFromRcFiles({
      home: userHome,
      platform: 'darwin',
      env: ZSH_ENV,
      logger: { event: () => {} },
      fs: {
        ...nodeFs,
        writeFileSync: (path: string, content: string) => {
          if (path === zshrc) throw Object.assign(new Error('EACCES'), { code: 'EACCES' });
          nodeFs.writeFileSync(path, content);
        },
      },
    });

    expect(blockCount(zshrc)).toBe(1);
    expect(existsSync(link)).toBe(false);
    expect(status(userHome)).toMatchObject({ state: 'installed' });
    expect(status(userHome).needsFix).toBeUndefined();
  });
});

describe('adding the Cloud terminal command again after its blocks were removed by hand', () => {
  const status = (userHome: string) =>
    computePathInstallStatus({ home: userHome, env: ZSH_ENV, platform: 'darwin' });

  function recordOptOuts(userHome: string, files: string[]): void {
    const markerPath = pathInstallMarkerPath(userHome);
    const marker = JSON.parse(readFileSync(markerPath, 'utf8')) as { rcFiles: string[] };
    writeFileSync(markerPath, JSON.stringify({ ...marker, rcFiles: [], rcOptOuts: files }));
  }

  test.each([{ optOutsRecordedByAnEarlierAdd: false }, { optOutsRecordedByAnEarlierAdd: true }])(
    'Add stays offered and restores every block (opt-outs already recorded: $optOutsRecordedByAnEarlierAdd)',
    async ({ optOutsRecordedByAnEarlierAdd }) => {
      const userHome = home();
      const zshrc = join(userHome, '.zshrc');
      const zprofile = join(userHome, '.zprofile');
      await consent(userHome, '/bin/zsh');
      writeFileSync(zshrc, 'export FOO=1\n');
      writeFileSync(zprofile, 'export BAR=1\n');
      if (optOutsRecordedByAnEarlierAdd) recordOptOuts(userHome, [zshrc, zprofile]);

      expect(status(userHome)).toMatchObject({
        state: 'not-installed',
        shellDetected: true,
        rcFilesToTouch: ['~/.zshrc', '~/.zprofile'],
      });

      const added = await consent(userHome, '/bin/zsh');

      expect(added.status).toBe('installed');
      expect(blockCount(zshrc)).toBe(1);
      expect(blockCount(zprofile)).toBe(1);
      expect(readFileSync(zshrc, 'utf8')).toContain('export FOO=1\n');
      expect(readFileSync(zprofile, 'utf8')).toContain('export BAR=1\n');
      expect(status(userHome)).toMatchObject({ state: 'installed', shellDetected: true });
    },
  );
});

describe.skipIf(process.getuid?.() === 0)('a partial Cloud terminal command install', () => {
  test('its recovery text names no Add action, since the row it leaves offers Update', async () => {
    const userHome = home();
    const zshrc = join(userHome, '.zshrc');
    writeFileSync(zshrc, 'export FOO=1\n');
    chmodSync(zshrc, 0o444);
    try {
      const result = await consent(userHome, '/bin/zsh');

      expect(result.status).toBe('installed-partial');
      expect(
        computePathInstallStatus({ home: userHome, env: ZSH_ENV, platform: 'darwin' }).state,
      ).toBe('pending');
      if (result.status === 'installed-partial') expect(result.error).not.toMatch(/\bAdd\b/);
    } finally {
      chmodSync(zshrc, 0o644);
    }
  });
});
