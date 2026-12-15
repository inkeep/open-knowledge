import { existsSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, test } from 'vitest';
import type { BrainPin } from '../../src/shared/brain-pin.ts';
import type { PtySpawnOptions } from '../../src/utility/pty-host.ts';
import {
  desktopTerminals,
  PLATFORMS,
  type Platform,
} from '../support/desktop-terminals.test-helper.ts';
import { spawnInteractiveShellSync } from '../support/detached-interactive-spawn.test-helper.ts';
import { removeTempDirBestEffort } from '../support/temp-dir-cleanup.test-helper.ts';

const BRAIN_ID = '4f0c5a5e-1b0e-4c39-9d0a-5d2b8b1f6e21';
const PIN_NAMES = ['OK_BRAIN', 'OK_BRAIN_ID', 'OK_PROJECT', 'OK_PROJECT_ID'] as const;

const INHERITED_PIN = {
  OK_BRAIN: 'acme/inherited',
  OK_BRAIN_ID: 'inherited-brain-id',
  OK_PROJECT: 'acme/inherited-project',
  OK_PROJECT_ID: 'inherited-project-id',
};

const tempDirs: string[] = [];
afterEach(() => {
  for (const dir of tempDirs.splice(0)) removeTempDirBestEffort(dir);
});

function pinOf(env: PtySpawnOptions['env']): Record<string, string | undefined> {
  return Object.fromEntries(PIN_NAMES.map((name) => [name, env[name]]));
}

function pathOf(env: PtySpawnOptions['env']): string | undefined {
  return env.PATH ?? env.Path;
}

const PLATFORM_NAMES = Object.keys(PLATFORMS) as Platform[];
const CLAUDE = { executable: 'claude', args: [] };

describe('a terminal the desktop creates with a brain pin', () => {
  test.each(PLATFORM_NAMES)(
    'starts its %s shell with that pin and none of the pin values the app inherited',
    (platform) => {
      const pin: BrainPin = { OK_BRAIN_ID: BRAIN_ID };
      const env = desktopTerminals(platform, INHERITED_PIN).open({ brainPin: pin });
      expect(pinOf(env)).toEqual({
        OK_BRAIN: undefined,
        OK_BRAIN_ID: BRAIN_ID,
        OK_PROJECT: undefined,
        OK_PROJECT_ID: undefined,
      });
    },
  );

  test.each(PLATFORM_NAMES)('hands the pin to an agent CLI it launches on %s', (platform) => {
    const env = desktopTerminals(platform, INHERITED_PIN).open({
      brainPin: { OK_BRAIN_ID: BRAIN_ID },
      launchCommand: CLAUDE,
    });
    expect(pinOf(env)).toEqual({
      OK_BRAIN: undefined,
      OK_BRAIN_ID: BRAIN_ID,
      OK_PROJECT: undefined,
      OK_PROJECT_ID: undefined,
    });
  });

  test.each(PLATFORM_NAMES)(
    'keeps the bundled command on PATH on %s exactly as an unpinned terminal does',
    (platform) => {
      const terminals = desktopTerminals(platform, INHERITED_PIN);
      const unpinned = pathOf(terminals.open());
      expect(unpinned).toBeDefined();
      expect(pathOf(terminals.open({ brainPin: { OK_BRAIN_ID: BRAIN_ID } }))).toBe(unpinned);
    },
  );

  test.each(PLATFORM_NAMES)(
    'on %s takes no pin value from the launch environment the renderer asked for',
    (platform) => {
      const terminals = desktopTerminals(platform);
      for (const brainPin of [{ OK_BRAIN_ID: BRAIN_ID }, undefined]) {
        const env = terminals.open({
          ...(brainPin === undefined ? {} : { brainPin }),
          launchCommand: {
            ...CLAUDE,
            env: {
              OK_BRAIN_ID: 'renderer-brain-id',
              OK_BRAIN: 'renderer/brain',
              ok_project_id: 'renderer-project-id',
              CLAUDE_CONFIG_FLAG: 'renderer-kept',
            },
          },
        });
        const values = Object.values(env);
        expect(values).toContain('renderer-kept');
        expect(values).not.toContain('renderer-brain-id');
        expect(values).not.toContain('renderer/brain');
        expect(values).not.toContain('renderer-project-id');
        expect(env.OK_BRAIN_ID).toBe(brainPin?.OK_BRAIN_ID);
      }
    },
  );
});

describe('a terminal the desktop creates without a brain pin', () => {
  test.each(PLATFORM_NAMES)(
    'starts its %s shell with the pin values the app inherited, as before',
    (platform) => {
      expect(pinOf(desktopTerminals(platform, INHERITED_PIN).open())).toEqual(INHERITED_PIN);
      expect(pinOf(desktopTerminals(platform).open())).toEqual({
        OK_BRAIN: undefined,
        OK_BRAIN_ID: undefined,
        OK_PROJECT: undefined,
        OK_PROJECT_ID: undefined,
      });
    },
  );
});

const POSIX_HOST = process.platform === 'darwin' || process.platform === 'linux';
const REAL_SHELLS = ['/bin/zsh', '/bin/bash'].filter((shell) => existsSync(shell));

describe.skipIf(!POSIX_HOST || REAL_SHELLS.length === 0)(
  'a pinned terminal in a real shell',
  () => {
    test.each(REAL_SHELLS)(
      '%s hands the pin, and no other pin value, to the CLI it launches and to commands typed at its prompt',
      (shell) => {
        const home = mkdtempSync(join(tmpdir(), 'ok-brain-pin-'));
        tempDirs.push(home);
        const cli = join(home, 'pinned-cli');
        writeFileSync(
          cli,
          `#!/bin/sh\nprintf '__%s__=%s|%s|%s|%s\\n' "$1" "\${OK_BRAIN-unset}" "\${OK_BRAIN_ID-unset}" "\${OK_PROJECT-unset}" "\${OK_PROJECT_ID-unset}"\n`,
          { mode: 0o755 },
        );
        const spawned = desktopTerminals(process.platform as 'darwin' | 'linux', INHERITED_PIN, {
          env: { HOME: home, SHELL: shell, PATH: '/usr/bin:/bin', TERM: 'dumb' },
          cwd: home,
        }).start({
          brainPin: { OK_BRAIN_ID: BRAIN_ID },
          launchCommand: {
            executable: cli,
            args: ['launch'],
            env: { OK_BRAIN_ID: 'renderer-brain-id' },
          },
        });
        if (!Array.isArray(spawned.args)) throw new Error('Expected POSIX argv');
        const result = spawnInteractiveShellSync(
          spawned.file,
          spawned.args,
          spawned.options.env,
          20_000,
          `'${cli}' prompt\nexit\n`,
        );
        expect(result.error).toBeUndefined();
        expect(result.status, result.stderr).toBe(0);
        const pin = `unset|${BRAIN_ID}|unset|unset`;
        expect(result.stdout).toContain(`__launch__=${pin}`);
        expect(result.stdout).toContain(`__prompt__=${pin}`);
      },
    );
  },
);
