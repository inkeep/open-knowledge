import { pathShimBlockLabel, pathShimFishConfFileName } from '@inkeep/openknowledge-core';
import { afterAll, describe, expect, test, vi } from 'vitest';
import { okManagedBinDirs } from '../shared/ok-child-env.ts';
import { macAppBundle } from './mac-app-bundle.test-helper.ts';
import * as nodeFs from './path-install.test-helper.ts';
import {
  createTempDirFactory,
  existsSync,
  join,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readlinkSync,
  symlinkSync,
  tmpdir,
  writeFileSync,
} from './path-install.test-helper.ts';

vi.mock('../shared/desktop-variant.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../shared/desktop-variant.ts')>();
  return { ...actual, DESKTOP_VARIANT: actual.DESKTOP_VARIANTS.beta };
});

import {
  ensureCliOnPath,
  pathInstallMarkerPath,
  removePathShimFromRcFiles,
} from './path-install.test-helper.ts';

const BETA_APP = macAppBundle(
  createTempDirFactory(afterAll)('ok-beta-path-install-app-'),
  'OpenKnowledge Beta',
  ['ok.sh', 'openknowledge-beta.sh'],
);
const BETA_EXE = BETA_APP.executablePath;
const BETA_WRAPPER = BETA_APP.launcher('openknowledge-beta.sh');

function home(): string {
  return mkdtempSync(join(tmpdir(), 'ok-beta-path-install-'));
}

describe('Beta CLI path install', () => {
  test('isolates marker, shims, environment, and rc block from Stable', async () => {
    const userHome = home();
    const zshrc = join(userHome, '.zshrc');
    const stableBlock = '# >>> open-knowledge cli >>>\nstable\n# <<< open-knowledge cli <<<\n';
    writeFileSync(zshrc, stableBlock);

    const result = await ensureCliOnPath({
      executablePath: BETA_EXE,
      isPackaged: true,
      platform: 'darwin',
      home: userHome,
      bundleVersion: '0.77.7-beta.0',
      env: { HOME: userHome, SHELL: '/bin/zsh' },
      spawn: async () => ({ code: 0, stdout: '/usr/bin:/bin', stderr: '' }),
      consentDecision: { status: 'granted', at: '2026-09-23T00:00:00.000Z' },
    });

    expect(result.status).toBe('installed');
    if (result.status === 'installed') {
      expect(result.summary).toBe(
        'Added openknowledge-beta to your PATH — managed block in ~/.zshrc, ~/.zprofile.',
      );
    }
    const betaRoot = join(userHome, '.openknowledge-beta');
    expect(pathInstallMarkerPath(userHome)).toBe(join(betaRoot, 'path-install.json'));
    expect(readlinkSync(join(betaRoot, 'bin', 'openknowledge-beta'))).toBe(BETA_WRAPPER);
    expect(existsSync(join(betaRoot, 'bin', 'ok-beta'))).toBe(false);
    expect(readFileSync(join(betaRoot, 'env.sh'), 'utf8')).toContain(
      '$' + '{HOME}/.openknowledge-beta/bin',
    );
    const installedRc = readFileSync(zshrc, 'utf8');
    expect(installedRc).toContain(stableBlock);
    expect(installedRc).toContain('# >>> openknowledge beta cli >>>');

    expect(
      removePathShimFromRcFiles({
        home: userHome,
        platform: 'darwin',
        env: { SHELL: '/bin/zsh' },
      }),
    ).toMatchObject({ status: 'removed' });
    const removedRc = readFileSync(zshrc, 'utf8');
    expect(removedRc).toContain(stableBlock);
    expect(removedRc).not.toContain('openknowledge beta cli');
    expect(existsSync(join(userHome, '.openknowledge', 'path-install.json'))).toBe(false);
    expect(existsSync(join(userHome, '.openknowledge'))).toBe(false);
  });

  test('rewrites a Beta block that points at another layout', async () => {
    const userHome = home();
    const zshrc = join(userHome, '.zshrc');
    const launch = (consentDecision?: { status: 'granted'; at: string }) =>
      ensureCliOnPath({
        executablePath: BETA_EXE,
        isPackaged: true,
        platform: 'darwin',
        home: userHome,
        bundleVersion: '0.77.7-beta.0',
        env: { HOME: userHome, SHELL: '/bin/zsh' },
        spawn: async () => ({ code: 0, stdout: '/usr/bin:/bin', stderr: '' }),
        ...(consentDecision ? { consentDecision } : {}),
      });
    await launch({ status: 'granted', at: '2026-09-23T00:00:00.000Z' });
    writeFileSync(
      zshrc,
      readFileSync(zshrc, 'utf8').replaceAll('.openknowledge-beta/', '.ok-beta/'),
    );

    const granted = { status: 'granted', at: '2026-09-23T00:00:00.000Z' } as const;
    expect((await launch()).status).toBe('skipped');
    expect(readFileSync(zshrc, 'utf8')).toContain('.ok-beta/');

    const result = await launch(granted);

    if (result.status !== 'installed') throw new Error(`unexpected ${result.status}`);
    const rc = readFileSync(zshrc, 'utf8');
    expect(rc).toContain(
      '[ -f "$HOME/.openknowledge-beta/env.sh" ] && . "$HOME/.openknowledge-beta/env.sh"',
    );
    expect(rc).not.toContain('.ok-beta/');
    expect((await launch(granted)).status).toBe('installed-silent');
  });
});

function launch(
  userHome: string,
  extra: Partial<Parameters<typeof ensureCliOnPath>[0]> = {},
): ReturnType<typeof ensureCliOnPath> {
  return ensureCliOnPath({
    executablePath: BETA_EXE,
    isPackaged: true,
    platform: 'darwin',
    home: userHome,
    bundleVersion: '0.77.8-beta.0',
    env: { HOME: userHome, SHELL: '/bin/zsh' },
    spawn: async () => ({ code: 0, stdout: '/usr/bin:/bin', stderr: '' }),
    ...extra,
  });
}

describe('Beta fish shim', () => {
  test('installs and removes the Beta fish file named by the shared layout', async () => {
    const userHome = home();
    const confD = join(userHome, '.config', 'fish', 'conf.d');
    const fishFile = join(confD, 'openknowledge-beta.fish');
    expect(pathShimFishConfFileName('beta')).toBe('openknowledge-beta.fish');

    const result = await launch(userHome, {
      env: { HOME: userHome, SHELL: '/usr/bin/fish' },
      consentDecision: { status: 'granted', at: '2026-09-23T00:00:00.000Z' },
    });

    expect(result.status).toBe('installed');
    expect(nodeFs.readdirSync(confD)).toEqual(['openknowledge-beta.fish']);
    const fish = readFileSync(fishFile, 'utf8');
    expect(fish).toContain(`# >>> ${pathShimBlockLabel('beta')} >>>`);
    expect(fish).toContain('# >>> openknowledge beta cli >>>');
    expect(fish).toContain('$HOME/.openknowledge-beta/bin');

    expect(
      removePathShimFromRcFiles({
        home: userHome,
        platform: 'darwin',
        env: { SHELL: '/usr/bin/fish' },
      }),
    ).toMatchObject({ status: 'removed', strippedFiles: [fishFile] });
    expect(existsSync(fishFile)).toBe(false);
  });
});

describe('Beta installer and runtime agree on the bin dir', () => {
  test('the marker, env.sh and rc block all name the dir the runtime puts on PATH', async () => {
    vi.stubEnv('OPENKNOWLEDGE_CHANNEL', 'beta');
    try {
      const userHome = home();
      writeFileSync(join(userHome, '.zshrc'), '');
      const result = await launch(userHome, {
        env: { HOME: userHome, SHELL: '/usr/bin/fish' },
        consentDecision: { status: 'granted', at: '2026-09-23T00:00:00.000Z' },
      });
      if (result.status !== 'installed') throw new Error(`unexpected ${result.status}`);
      const runtimeBin = okManagedBinDirs({ platform: 'darwin', home: userHome })[0];
      expect(runtimeBin).toBe(join(userHome, '.openknowledge-beta', 'bin'));
      expect(result.marker.binDir).toBe(runtimeBin);
      const relative = runtimeBin?.slice(userHome.length);
      expect(readFileSync(result.marker.envShimPath, 'utf8')).toContain(`"$\{HOME}${relative}"`);
      expect(
        readFileSync(
          join(userHome, '.config', 'fish', 'conf.d', 'openknowledge-beta.fish'),
          'utf8',
        ),
      ).toContain(`"$HOME${relative}"`);
    } finally {
      vi.unstubAllEnvs();
    }
  });
});

describe('Beta PATH install summary', () => {
  test('reports removed leftover symlinks without naming the Stable command', async () => {
    const userHome = home();
    const bin = join(userHome, 'bin');
    mkdirSync(bin);
    symlinkSync(BETA_WRAPPER, join(bin, 'ok-beta'));
    const markerPath = pathInstallMarkerPath(userHome);
    mkdirSync(join(userHome, '.openknowledge-beta'), { recursive: true });
    writeFileSync(
      markerPath,
      JSON.stringify({
        version: 1,
        installedAt: '2026-09-23T00:00:00.000Z',
        bundleVersion: '0.77.7-beta.0',
        bundleWrapperPath: BETA_WRAPPER,
        binDir: join(userHome, '.openknowledge-beta', 'bin'),
        envShimPath: join(userHome, '.openknowledge-beta', 'env.sh'),
        rcFiles: [],
        pathDiscovery: null,
        extraSymlinks: [
          {
            path: join(bin, 'ok-beta'),
            target: BETA_WRAPPER,
            createdAt: '2026-09-23T00:00:00.000Z',
            kind: 'created',
          },
        ],
      }),
    );

    const result = await launch(userHome, {
      env: { HOME: userHome, SHELL: '/bin/sh' },
      consentDecision: { status: 'granted', at: '2026-09-23T00:00:00.000Z' },
    });

    if (result.status !== 'installed') throw new Error(`unexpected ${result.status}`);
    expect(result.summary).toBe('Removed 1 leftover symlink(s) created by an older version.');
  });
});
