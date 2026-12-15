import { spawnSync } from 'node:child_process';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { describe, expect, test, vi } from 'vitest';
import { MINIMAL_PARENT_PATH } from '../../tests/support/ok-bin-scratch-home.test-helper.ts';

vi.mock('./desktop-logger.ts', () => ({
  getLogger: () => ({ info: () => {} }),
}));

vi.mock('../shared/desktop-variant.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../shared/desktop-variant.ts')>();
  return { ...actual, DESKTOP_VARIANT: actual.DESKTOP_VARIANTS.cloud };
});

import type { CliReachability } from '../shared/ipc-channels.ts';
import { commandWrapperPathInBundle } from './bundle-paths.ts';
import {
  type CliReachabilityDeps,
  probeCliReachability,
  resolveCliReachability,
  shareCliReachability,
} from './cli-reachability.ts';
import {
  computePathInstallStatus,
  ensureCliOnPath,
  isTerminalCommandOn,
  PATH_INSTALL_COMMAND_NAME,
  pathInstallMarkerPath,
  removePathShimFromRcFiles,
} from './path-install.ts';

const ZSH = ['/bin/zsh', '/usr/bin/zsh'].find((candidate) => existsSync(candidate));
const SILENT = { event: () => {} };

function scratchCloudInstall(): { home: string; executablePath: string } {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'ok-cli-reachability-')));
  const home = join(root, 'home');
  mkdirSync(home);
  const executablePath = join(
    root,
    'OpenKnowledge Cloud.app',
    'Contents',
    'MacOS',
    'OpenKnowledge Cloud',
  );
  const wrapper = commandWrapperPathInBundle(executablePath, 'cloud', 'darwin');
  mkdirSync(dirname(wrapper), { recursive: true });
  writeFileSync(wrapper, '#!/bin/sh\nexit 0\n');
  chmodSync(wrapper, 0o755);
  return { home, executablePath };
}

async function consentTerminalCommand(home: string, executablePath: string, shell: string) {
  const result = await ensureCliOnPath({
    executablePath,
    isPackaged: true,
    platform: 'darwin',
    home,
    bundleVersion: '0.90.0-cloud.0',
    env: { HOME: home, SHELL: shell },
    spawn: async () => ({ code: 0, stdout: MINIMAL_PARENT_PATH, stderr: '' }),
    consentDecision: { status: 'granted', at: '2026-10-16T00:00:00.000Z' },
    logger: SILENT,
  });
  expect(result.status).toBe('installed');
}

function probe(
  home: string,
  executablePath: string,
  shell: string,
  platform: NodeJS.Platform = process.platform,
) {
  return probeCliReachability({
    platform,
    home,
    env: { HOME: home, PATH: MINIMAL_PARENT_PATH, SHELL: shell },
    shell,
    executablePath,
  });
}

test('macOS has zsh for the login-shell probes', () => {
  expect(process.platform !== 'darwin' || ZSH !== undefined).toBe(true);
});

describe.skipIf(ZSH === undefined || process.platform === 'win32')(
  'CLI reachability through a real zsh',
  () => {
    const zsh = ZSH as string;

    test('the command resolves from login and interactive shells once the block is in ~/.zprofile and ~/.zshrc', async () => {
      const { home, executablePath } = scratchCloudInstall();
      await consentTerminalCommand(home, executablePath, zsh);

      expect(await probe(home, executablePath, zsh)).toBe('reachable');
    }, 15_000);

    test('a block only in ~/.zshrc is not reachable because zsh -lc misses it', async () => {
      const { home, executablePath } = scratchCloudInstall();
      await consentTerminalCommand(home, executablePath, zsh);
      rmSync(join(home, '.zprofile'));

      expect(isTerminalCommandOn({ home, env: { SHELL: zsh }, platform: process.platform })).toBe(
        true,
      );
      expect(await probe(home, executablePath, zsh)).toBe('not-reachable');
    }, 15_000);

    test('a ~/.zshrc-only install from before ~/.zprofile was a target is offered a fix, and the fix makes it reachable', async () => {
      const { home, executablePath } = scratchCloudInstall();
      await consentTerminalCommand(home, executablePath, zsh);
      const zprofile = join(home, '.zprofile');
      rmSync(zprofile);
      const markerPath = pathInstallMarkerPath(home);
      const marker = JSON.parse(readFileSync(markerPath, 'utf8')) as { rcFiles: string[] };
      writeFileSync(
        markerPath,
        JSON.stringify({ ...marker, rcFiles: marker.rcFiles.filter((file) => file !== zprofile) }),
      );
      const status = () =>
        computePathInstallStatus({ home, env: { SHELL: zsh }, platform: 'darwin', executablePath });

      expect(status()).toMatchObject({ state: 'installed', needsFix: true });
      expect(await probe(home, executablePath, zsh)).toBe('not-reachable');

      await consentTerminalCommand(home, executablePath, zsh);

      expect(status().needsFix).toBeUndefined();
      expect(await probe(home, executablePath, zsh)).toBe('reachable');
    }, 15_000);

    test('a block only in ~/.zprofile is not reachable because zsh -ic misses it', async () => {
      const { home, executablePath } = scratchCloudInstall();
      await consentTerminalCommand(home, executablePath, zsh);
      rmSync(join(home, '.zshrc'));

      expect(isTerminalCommandOn({ home, env: { SHELL: zsh }, platform: process.platform })).toBe(
        true,
      );
      expect(await probe(home, executablePath, zsh)).toBe('not-reachable');
    }, 15_000);

    test('an app PATH that already holds the command bin dir does not make it reachable', async () => {
      const { home, executablePath } = scratchCloudInstall();
      await consentTerminalCommand(home, executablePath, zsh);
      rmSync(join(home, '.zprofile'));

      const reachability = await probeCliReachability({
        platform: process.platform,
        home,
        env: {
          HOME: home,
          PATH: `${join(home, '.openknowledge-cloud', 'bin')}:${MINIMAL_PARENT_PATH}`,
          SHELL: zsh,
        },
        shell: zsh,
        executablePath,
      });

      expect(reachability).toBe('not-reachable');
    }, 15_000);

    test('turning the terminal command off makes it not reachable', async () => {
      const { home, executablePath } = scratchCloudInstall();
      await consentTerminalCommand(home, executablePath, zsh);
      removePathShimFromRcFiles({
        home,
        env: { SHELL: zsh },
        platform: process.platform,
        logger: SILENT,
      });

      expect(await probe(home, executablePath, zsh)).toBe('not-reachable');
    }, 15_000);
  },
);

describe.skipIf(process.platform === 'win32')('CLI reachability through a real bash', () => {
  test.each(['darwin', 'linux'] as const)(
    'a consented %s install serves the profile and interactive bash without hiding an existing profile',
    async (platform) => {
      const { home, executablePath } = scratchCloudInstall();
      const wrapper = commandWrapperPathInBundle(executablePath, 'cloud', platform);
      mkdirSync(dirname(wrapper), { recursive: true });
      writeFileSync(wrapper, '#!/bin/sh\nexit 0\n');
      chmodSync(wrapper, 0o755);
      writeFileSync(
        join(home, '.profile'),
        'export OK_PROFILE_LOADED=yes\n[ -f "$HOME/.bashrc" ] && . "$HOME/.bashrc"\n',
      );
      writeFileSync(join(home, '.bashrc'), 'case $- in *i*) ;; *) return;; esac\n');
      const result = await ensureCliOnPath({
        executablePath,
        isPackaged: true,
        platform,
        home,
        bundleVersion: '0.90.0-cloud.0',
        env: { HOME: home, SHELL: '/bin/bash' },
        spawn: async () => ({ code: 0, stdout: MINIMAL_PARENT_PATH, stderr: '' }),
        consentDecision: { status: 'granted', at: '2026-10-16T00:00:00.000Z' },
        logger: SILENT,
      });
      expect(result.status).toBe('installed');
      expect(existsSync(join(home, '.bash_profile'))).toBe(false);
      expect(isTerminalCommandOn({ home, env: { SHELL: '/bin/bash' }, platform })).toBe(true);
      const env = { HOME: home, SHELL: '/bin/bash', PATH: MINIMAL_PARENT_PATH };
      const profile = spawnSync(
        '/bin/bash',
        [
          '--noprofile',
          '--norc',
          '-c',
          `. "$HOME/.profile"; command -v ${PATH_INSTALL_COMMAND_NAME}`,
        ],
        { env, encoding: 'utf8' },
      );
      const interactive = spawnSync(
        '/bin/bash',
        ['-i', '-c', `command -v ${PATH_INSTALL_COMMAND_NAME}`],
        { env, encoding: 'utf8' },
      );
      expect(profile.status, profile.stderr).toBe(0);
      expect(interactive.status, interactive.stderr).toBe(0);
      if (process.platform === 'darwin')
        expect(await probe(home, executablePath, '/bin/bash', platform)).toBe('reachable');
    },
    15_000,
  );
});

function deps(overrides: Partial<CliReachabilityDeps>): CliReachabilityDeps {
  return {
    platform: 'darwin',
    appImage: false,
    command: 'open-knowledge-cloud',
    terminalCommandOn: () => true,
    probeShell: async () => 0,
    probeWindowsPath: async () => 0,
    ...overrides,
  };
}

describe('CLI reachability per platform', () => {
  test('macOS and Linux packages are reachable when the terminal command is on and both shells resolve it', async () => {
    expect(await resolveCliReachability(deps({ platform: 'darwin' }))).toBe('reachable');
    expect(await resolveCliReachability(deps({ platform: 'linux' }))).toBe('reachable');
  });

  test('the terminal command turned off is not reachable even when a shell would resolve it', async () => {
    expect(await resolveCliReachability(deps({ terminalCommandOn: () => false }))).toBe(
      'not-reachable',
    );
  });

  test('a shell that cannot find the command is not reachable', async () => {
    const failing = (failingFlag: string) =>
      deps({ probeShell: async (args) => (args[0] === failingFlag ? 1 : 0) });

    expect(await resolveCliReachability(failing('-l'))).toBe('not-reachable');
    expect(await resolveCliReachability(failing('-i'))).toBe('not-reachable');
  });

  test('a shell probe that never answers leaves reachability undecided', async () => {
    const silent = (silentFlag: string) =>
      deps({ probeShell: async (args) => (args[0] === silentFlag ? null : 0) });

    expect(await resolveCliReachability(silent('-l'))).toBe('indeterminate');
    expect(await resolveCliReachability(silent('-i'))).toBe('indeterminate');
  });

  test('a shell that cannot find the command decides even when the other never answered', async () => {
    const mixed = deps({ probeShell: async (args) => (args[0] === '-l' ? 1 : null) });

    expect(await resolveCliReachability(mixed)).toBe('not-reachable');
  });

  test('a Linux AppImage is never reachable', async () => {
    expect(await resolveCliReachability(deps({ platform: 'linux', appImage: true }))).toBe(
      'not-reachable',
    );
  });

  test('Windows decides from where on the installer-managed PATH, not the terminal toggle', async () => {
    const windows = (code: number | null) =>
      deps({
        platform: 'win32',
        terminalCommandOn: () => false,
        probeWindowsPath: async () => code,
      });

    expect(await resolveCliReachability(windows(0))).toBe('reachable');
    expect(await resolveCliReachability(windows(1))).toBe('not-reachable');
    expect(await resolveCliReachability(windows(null))).toBe('indeterminate');
  });
});

describe('one reachability answer shared between readers', () => {
  function counted(answers: CliReachability[]) {
    let probes = 0;
    let clock = 0;
    const shared = shareCliReachability(
      async () => answers[Math.min(probes++, answers.length - 1)] as CliReachability,
      1_000,
      () => clock,
    );
    return {
      shared,
      probes: () => probes,
      advance: (ms: number) => {
        clock += ms;
      },
    };
  }

  test('concurrent readers share one probe', async () => {
    const { shared, probes } = counted(['reachable']);

    expect(await Promise.all([shared.read(), shared.read()])).toEqual(['reachable', 'reachable']);
    expect(probes()).toBe(1);
  });

  test('a settled answer is reused inside the window and probed again after it', async () => {
    const { shared, probes, advance } = counted(['reachable', 'not-reachable']);

    await shared.read();
    advance(999);
    expect(await shared.read()).toBe('reachable');
    advance(1);
    expect(await shared.read()).toBe('not-reachable');
    expect(probes()).toBe(2);
  });

  test('an undecided answer is never reused', async () => {
    const { shared, probes } = counted(['indeterminate', 'reachable']);

    expect(await shared.read()).toBe('indeterminate');
    expect(await shared.read()).toBe('reachable');
    expect(probes()).toBe(2);
  });

  test('turning the terminal command on or off drops the saved answer', async () => {
    const { shared, probes } = counted(['not-reachable', 'reachable']);

    await shared.read();
    shared.invalidate();
    expect(await shared.read()).toBe('reachable');
    expect(probes()).toBe(2);
  });
});
