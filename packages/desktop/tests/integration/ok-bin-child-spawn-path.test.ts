import { randomUUID } from 'node:crypto';
import { rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { TERMINAL_CLI_IDS, TERMINAL_CLIS } from '@inkeep/openknowledge-core';
import { afterAll, beforeAll, describe, expect, test, vi } from 'vitest';

const desktopLog = vi.hoisted(() => ({
  info: vi.fn(),
  warn: vi.fn(),
  error: vi.fn(),
  debug: vi.fn(),
}));
vi.mock('../../src/main/desktop-logger.ts', () => ({ getLogger: () => desktopLog }));

import {
  cliProbeArgs,
  type ProbeSpawn,
  type ProbeTimers,
  probePlatformCliOnPath,
  resolvePlatformCliInstalledMap,
  runLoginShellProbe,
} from '../../src/main/claude-readiness.ts';
import { killProbeGroup, realProbeSpawn, realProbeTimers } from '../../src/main/probe-spawn.ts';
import { buildShellEnv } from '../../src/utility/pty-host.ts';
import { spawnDetachedInteractiveChild } from '../support/detached-interactive-spawn.test-helper.ts';
import {
  createScratchHomeWithOkBin,
  firstShellOnDisk,
  MINIMAL_PARENT_PATH,
  RC_FILES,
  RC_WITHOUT_MANAGED_BLOCK,
} from '../support/ok-bin-scratch-home.test-helper.ts';

const TERMINAL_CLI_BINS = TERMINAL_CLI_IDS.map((cli) => TERMINAL_CLIS[cli].bin);
const FIXTURE_ONLY_BIN = `ok-probe-fixture-${randomUUID()}`;
const BIN_ON_THE_BARE_PARENT_PATH = 'ls';

const WHY_THIS_PAIRS_WITH_PTY_HOST =
  'Pairs with "prepends ~/.openknowledge/bin to the child PATH so `open-knowledge` resolves regardless of rc consent" in ' +
  'packages/desktop/tests/utility/pty-host.test.ts. That test pins the producer (buildShellEnv). ' +
  'This file pins the consumers. The asserted directory is read back out of buildShellEnv rather ' +
  'than written as a literal, so the two halves cannot drift apart silently.';

const probeTimers: ProbeTimers = {
  setTimer: (cb, ms) => setTimeout(cb, ms),
  clearTimer: (token) => clearTimeout(token as ReturnType<typeof setTimeout>),
};

function bareEnvProbeSpawn(): ProbeSpawn {
  return (file, args) => {
    const child = spawnDetachedInteractiveChild(file, args);
    return {
      onExit: (cb) => {
        child.on('exit', (code) => cb(code));
      },
      onError: (cb) => {
        child.on('error', (err) => cb(err));
      },
      kill: () => {
        killProbeGroup(child);
      },
    };
  };
}

function recordingProbeSpawn(inner: ProbeSpawn, probedArgv: string[][]): ProbeSpawn {
  return (file, args) => {
    probedArgv.push([file, ...args]);
    return inner(file, args);
  };
}

describe.skipIf(process.platform === 'win32')(
  'the CLI-presence probes run with ~/.openknowledge/bin on their PATH',
  () => {
    let scratchHome: string;
    let shell: string;
    let previousHome: string | undefined;
    let previousPath: string | undefined;
    let previousZdotdir: string | undefined;

    beforeAll(() => {
      scratchHome = createScratchHomeWithOkBin({
        prefix: 'ok-bin-child-path-',
        bins: [...TERMINAL_CLI_BINS, FIXTURE_ONLY_BIN],
      });
      for (const rcFile of RC_FILES) {
        writeFileSync(
          join(scratchHome, rcFile),
          `${RC_WITHOUT_MANAGED_BLOCK}export PATH='${MINIMAL_PARENT_PATH}'\n`,
        );
      }
      previousHome = process.env.HOME;
      previousPath = process.env.PATH;
      previousZdotdir = process.env.ZDOTDIR;
      process.env.HOME = scratchHome;
      process.env.PATH = MINIMAL_PARENT_PATH;
      delete process.env.ZDOTDIR;
      shell = firstShellOnDisk();
    });

    afterAll(() => {
      if (previousHome === undefined) delete process.env.HOME;
      else process.env.HOME = previousHome;
      if (previousPath === undefined) delete process.env.PATH;
      else process.env.PATH = previousPath;
      if (previousZdotdir !== undefined) process.env.ZDOTDIR = previousZdotdir;
      rmSync(scratchHome, { recursive: true, force: true });
    });

    function appGrantedShellEnv(): NodeJS.ProcessEnv {
      return buildShellEnv(process.env, { platform: process.platform }).env;
    }

    function okBinGrantedToOwnShells(): string {
      return (appGrantedShellEnv().PATH ?? '').split(':')[0] ?? '';
    }

    function probeThroughBareEnv(bin: string): Promise<number | null> {
      return runLoginShellProbe(
        bareEnvProbeSpawn(),
        shell,
        probeTimers,
        undefined,
        cliProbeArgs(bin, process.platform),
      );
    }

    async function expectBareEnvAdapterWorks(): Promise<void> {
      expect(
        await probeThroughBareEnv(BIN_ON_THE_BARE_PARENT_PATH),
        'the bare-env probe adapter cannot resolve a binary that is on the parent PATH, so every negative result it produces is vacuous',
      ).toBe(0);
    }

    test('the PATH OK Desktop grants its own shells leads with ~/.openknowledge/bin', () => {
      expect(okBinGrantedToOwnShells(), WHY_THIS_PAIRS_WITH_PTY_HOST).toBe(
        join(scratchHome, '.openknowledge', 'bin'),
      );
    });

    test('a probe child inheriting the bare app environment misses a ~/.openknowledge/bin CLI the production seam resolves', async () => {
      expect(
        await runLoginShellProbe(
          realProbeSpawn,
          shell,
          realProbeTimers,
          undefined,
          cliProbeArgs(FIXTURE_ONLY_BIN, process.platform),
        ),
        'the fixture bin is not a working sentinel, so the negative half below is vacuous',
      ).toBe(0);
      await expectBareEnvAdapterWorks();
      expect(await probeThroughBareEnv(FIXTURE_ONLY_BIN)).not.toBe(0);
    });

    test('every CLI-presence detection site reports a ~/.openknowledge/bin CLI present, through one probe-spawn seam', async () => {
      const probedArgv: string[][] = [];
      const probeSpawn = recordingProbeSpawn(realProbeSpawn, probedArgv);
      const platform = process.platform;
      const probePosix = (args: readonly string[]) =>
        runLoginShellProbe(probeSpawn, shell, realProbeTimers, undefined, args);
      const probeWindows = () => Promise.resolve(null);

      const claudeReadiness = await probePlatformCliOnPath({
        platform,
        bin: TERMINAL_CLIS.claude.bin,
        probePosix,
        probeWindows,
      });
      const codexOnPath = await probePlatformCliOnPath({
        platform,
        bin: TERMINAL_CLIS.codex.bin,
        probePosix,
        probeWindows,
      });
      const installedMap = await resolvePlatformCliInstalledMap({
        platform,
        probePosix,
        probeWindows,
      });

      expect(claudeReadiness).toBe(0);
      expect(codexOnPath).toBe(0);
      expect(installedMap).toEqual(Object.fromEntries(TERMINAL_CLI_IDS.map((cli) => [cli, true])));
      expect(probedArgv.every(([file]) => file === shell)).toBe(true);
      expect(new Set(probedArgv.map((argv) => argv.at(-1)))).toEqual(
        new Set(TERMINAL_CLI_BINS.map((bin) => cliProbeArgs(bin, platform).at(-1))),
      );
    });
  },
);
