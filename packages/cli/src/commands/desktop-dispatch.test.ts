import type { SpawnOptions } from 'node:child_process';
import { OK_CHANNEL_ENV } from '@inkeep/openknowledge-core';
import { describe, expect, test, vi } from 'vitest';
import {
  DESKTOP_BUNDLE_ID,
  type DetectDeps,
  detectDesktop,
  detectDesktopForBareCommand,
  launchDesktop,
  notFoundMessage,
} from './desktop-dispatch.ts';

function baseDeps(overrides: Partial<DetectDeps> = {}): DetectDeps {
  return {
    platform: 'darwin',
    env: {},
    execPath: '/usr/local/bin/node',
    isTTY: true,
    statSync: () => null,
    homeDir: '/Users/tester',
    ...overrides,
  };
}

function statForFile(path: string): DetectDeps['statSync'] {
  return (p) => (p === path ? { isFile: () => true, isDirectory: () => false } : null);
}

const APP_EXEC = '/Applications/OpenKnowledge.app/Contents/MacOS/OpenKnowledge';
const HOME_EXEC = '/Users/tester/Applications/OpenKnowledge.app/Contents/MacOS/OpenKnowledge';
const BETA_APP_EXEC = '/Applications/OpenKnowledge Beta.app/Contents/MacOS/OpenKnowledge Beta';
const HOME_BETA_APP_EXEC =
  '/Users/tester/Applications/OpenKnowledge Beta.app/Contents/MacOS/OpenKnowledge Beta';

describe('detectDesktop — platform gate (FR10)', () => {
  test('unknown platform → unsupported-platform', () => {
    const result = detectDesktop(
      baseDeps({ platform: 'freebsd' as NodeJS.Platform, statSync: statForFile(APP_EXEC) }),
    );
    expect(result).toEqual({
      available: false,
      reason: 'unsupported-platform',
      cliProduct: 'stable',
    });
  });

  test('linux with no install → no-bundle (falls back to browser mode)', () => {
    const result = detectDesktop(baseDeps({ platform: 'linux', statSync: statForFile(APP_EXEC) }));
    expect(result).toEqual({ available: false, reason: 'no-bundle', cliProduct: 'stable' });
  });

  test('win32 with no install → no-bundle (falls back to browser mode)', () => {
    const result = detectDesktop(baseDeps({ platform: 'win32', statSync: statForFile(APP_EXEC) }));
    expect(result).toEqual({ available: false, reason: 'no-bundle', cliProduct: 'stable' });
  });
});

describe('detectDesktop — Windows/Linux install resolution', () => {
  const WIN_EXE =
    'C:\\Users\\u\\AppData\\Local\\Programs\\@inkeepopen-knowledge-desktop\\OpenKnowledge.exe';
  const BETA_WIN_EXE =
    'C:\\Users\\u\\AppData\\Local\\Programs\\openknowledge-beta-desktop\\OpenKnowledge Beta.exe';
  const DEB_EXE = '/opt/OpenKnowledge/openknowledge';
  const BETA_DEB_EXE = '/opt/OpenKnowledge Beta/openknowledge-beta';

  test('win32: %LOCALAPPDATA% per-user install → available', () => {
    const result = detectDesktop(
      baseDeps({
        platform: 'win32',
        env: { LOCALAPPDATA: 'C:\\Users\\u\\AppData\\Local' },
        statSync: statForFile(WIN_EXE),
      }),
    );
    expect(result).toEqual({
      available: true,
      reason: 'available',
      bundlePath: WIN_EXE,
      product: 'stable',
      cliProduct: 'stable',
    });
  });

  test('win32: bundled-CLI introspection (ok.cmd wrapper) → the running exe', () => {
    const result = detectDesktop(
      baseDeps({
        platform: 'win32',
        env: { ELECTRON_RUN_AS_NODE: '1' },
        execPath: WIN_EXE,
        statSync: () => null,
      }),
    );
    expect(result).toEqual({
      available: true,
      reason: 'available',
      bundlePath: WIN_EXE,
      product: 'stable',
      cliProduct: 'stable',
    });
  });

  test('win32: bundled-CLI introspection reports the Beta product for the Beta exe', () => {
    const result = detectDesktop(
      baseDeps({
        platform: 'win32',
        env: { ELECTRON_RUN_AS_NODE: '1' },
        execPath: BETA_WIN_EXE,
        statSync: () => null,
      }),
    );
    expect(result).toEqual({
      available: true,
      reason: 'available',
      bundlePath: BETA_WIN_EXE,
      product: 'beta',
      cliProduct: 'beta',
    });
  });

  test('win32: Beta per-user install → available', () => {
    const result = detectDesktop(
      baseDeps({
        platform: 'win32',
        env: { LOCALAPPDATA: 'C:\\Users\\u\\AppData\\Local' },
        statSync: statForFile(BETA_WIN_EXE),
      }),
    );
    expect(result).toEqual({
      available: true,
      reason: 'available',
      bundlePath: BETA_WIN_EXE,
      product: 'beta',
      cliProduct: 'stable',
    });
  });

  test('linux: deb install at /opt → available (with a display)', () => {
    const result = detectDesktop(
      baseDeps({
        platform: 'linux',
        env: { DISPLAY: ':0' },
        statSync: statForFile(DEB_EXE),
      }),
    );
    expect(result).toEqual({
      available: true,
      reason: 'available',
      bundlePath: DEB_EXE,
      product: 'stable',
      cliProduct: 'stable',
    });
  });

  test('linux: no DISPLAY/WAYLAND_DISPLAY → headless even on a TTY', () => {
    const result = detectDesktop(
      baseDeps({ platform: 'linux', env: {}, statSync: statForFile(DEB_EXE) }),
    );
    expect(result).toEqual({
      available: false,
      reason: 'headless',
      bundlePath: DEB_EXE,
      product: 'stable',
      cliProduct: 'stable',
    });
  });

  test('linux: Beta deb install at /opt → available', () => {
    const result = detectDesktop(
      baseDeps({
        platform: 'linux',
        env: { DISPLAY: ':0' },
        statSync: statForFile(BETA_DEB_EXE),
      }),
    );
    expect(result).toEqual({
      available: true,
      reason: 'available',
      bundlePath: BETA_DEB_EXE,
      product: 'beta',
      cliProduct: 'stable',
    });
  });
});

describe('detectDesktop: Cloud product', () => {
  const LOCAL_APP_DATA = 'C:\\Users\\u\\AppData\\Local';
  const WIN_EXE = `${LOCAL_APP_DATA}\\Programs\\@inkeepopen-knowledge-desktop\\OpenKnowledge.exe`;
  const BETA_WIN_EXE = `${LOCAL_APP_DATA}\\Programs\\openknowledge-beta-desktop\\OpenKnowledge Beta.exe`;
  const CLOUD_WIN_EXE = `${LOCAL_APP_DATA}\\Programs\\openknowledge-cloud-desktop\\OpenKnowledge Cloud.exe`;
  const DEB_EXE = '/opt/OpenKnowledge/openknowledge';
  const BETA_DEB_EXE = '/opt/OpenKnowledge Beta/openknowledge-beta';
  const CLOUD_DEB_EXE = '/opt/OpenKnowledge Cloud/openknowledge-cloud';
  const CLOUD_APP_EXEC = '/Applications/OpenKnowledge Cloud.app/Contents/MacOS/OpenKnowledge Cloud';

  function statForFiles(...paths: string[]): DetectDeps['statSync'] {
    const installed = new Set(paths);
    return (p) => (installed.has(p) ? { isFile: () => true, isDirectory: () => false } : null);
  }

  test('linux: the bundled Cloud CLI opens its own app', () => {
    const result = detectDesktop(
      baseDeps({
        platform: 'linux',
        env: { ELECTRON_RUN_AS_NODE: '1', DISPLAY: ':0' },
        execPath: CLOUD_DEB_EXE,
        statSync: () => null,
      }),
    );
    expect(result).toEqual({
      available: true,
      reason: 'available',
      bundlePath: CLOUD_DEB_EXE,
      product: 'cloud',
      cliProduct: 'cloud',
    });
  });

  test('linux: a Cloud CLI finds the Cloud install at /opt', () => {
    const result = detectDesktop(
      baseDeps({
        platform: 'linux',
        env: { OPENKNOWLEDGE_CHANNEL: 'cloud', DISPLAY: ':0' },
        statSync: statForFiles(CLOUD_DEB_EXE),
      }),
    );
    expect(result).toEqual({
      available: true,
      reason: 'available',
      bundlePath: CLOUD_DEB_EXE,
      product: 'cloud',
      cliProduct: 'cloud',
    });
  });

  test('linux: a Cloud CLI prefers the Cloud app over Stable and Beta', () => {
    const result = detectDesktop(
      baseDeps({
        platform: 'linux',
        env: { OPENKNOWLEDGE_CHANNEL: 'cloud', DISPLAY: ':0' },
        statSync: statForFiles(DEB_EXE, BETA_DEB_EXE, CLOUD_DEB_EXE),
      }),
    );
    expect(result.bundlePath).toBe(CLOUD_DEB_EXE);
  });

  test('win32: the bundled Cloud CLI opens its own app', () => {
    const result = detectDesktop(
      baseDeps({
        platform: 'win32',
        env: { ELECTRON_RUN_AS_NODE: '1' },
        execPath: CLOUD_WIN_EXE,
        statSync: () => null,
      }),
    );
    expect(result).toEqual({
      available: true,
      reason: 'available',
      bundlePath: CLOUD_WIN_EXE,
      product: 'cloud',
      cliProduct: 'cloud',
    });
  });

  test('win32: a Cloud CLI finds the Cloud per-user install', () => {
    const result = detectDesktop(
      baseDeps({
        platform: 'win32',
        env: { LOCALAPPDATA: LOCAL_APP_DATA, OPENKNOWLEDGE_CHANNEL: 'cloud' },
        statSync: statForFiles(WIN_EXE, CLOUD_WIN_EXE),
      }),
    );
    expect(result).toEqual({
      available: true,
      reason: 'available',
      bundlePath: CLOUD_WIN_EXE,
      product: 'cloud',
      cliProduct: 'cloud',
    });
  });

  test('darwin: a Cloud CLI prefers the Cloud app over Stable', () => {
    const result = detectDesktop(
      baseDeps({
        env: { OPENKNOWLEDGE_CHANNEL: 'cloud' },
        statSync: statForFiles(APP_EXEC, CLOUD_APP_EXEC),
      }),
    );
    expect(result.bundlePath).toBe('/Applications/OpenKnowledge Cloud.app');
  });

  test('darwin: the bundled Cloud CLI reports the Cloud product for its own bundle', () => {
    const result = detectDesktop(
      baseDeps({
        env: { ELECTRON_RUN_AS_NODE: '1' },
        execPath: CLOUD_APP_EXEC,
        statSync: () => null,
      }),
    );
    expect(result.bundlePath).toBe('/Applications/OpenKnowledge Cloud.app');
    expect(result.product).toBe('cloud');
  });

  test('linux: a Stable CLI keeps opening Stable when Cloud is also installed', () => {
    const result = detectDesktop(
      baseDeps({
        platform: 'linux',
        env: { DISPLAY: ':0' },
        statSync: statForFiles(CLOUD_DEB_EXE, DEB_EXE),
      }),
    );
    expect(result.bundlePath).toBe(DEB_EXE);
  });

  test('linux: a Stable CLI never opens a Cloud-only install', () => {
    const result = detectDesktop(
      baseDeps({
        platform: 'linux',
        env: { DISPLAY: ':0' },
        statSync: statForFiles(CLOUD_DEB_EXE),
      }),
    );
    expect(result).toEqual({ available: false, reason: 'no-bundle', cliProduct: 'stable' });
  });

  test('win32: a Beta CLI keeps the Stable-then-Beta probe order', () => {
    const result = detectDesktop(
      baseDeps({
        platform: 'win32',
        env: { LOCALAPPDATA: LOCAL_APP_DATA, OPENKNOWLEDGE_CHANNEL: 'beta' },
        statSync: statForFiles(BETA_WIN_EXE, WIN_EXE, CLOUD_WIN_EXE),
      }),
    );
    expect(result.bundlePath).toBe(WIN_EXE);
  });

  test('an unrecognised OPENKNOWLEDGE_CHANNEL falls back to the Stable probe order', () => {
    const result = detectDesktop(
      baseDeps({
        platform: 'linux',
        env: { OPENKNOWLEDGE_CHANNEL: 'nightly', DISPLAY: ':0' },
        statSync: statForFiles(DEB_EXE, CLOUD_DEB_EXE),
      }),
    );
    expect(result).toEqual({
      available: true,
      reason: 'available',
      bundlePath: DEB_EXE,
      product: 'stable',
      cliProduct: 'stable',
    });
  });
});

describe('detectDesktop — bundle resolution (FR10 D2 a/b/c)', () => {
  test('darwin + bundle in /Applications → available', () => {
    const result = detectDesktop(baseDeps({ statSync: statForFile(APP_EXEC) }));
    expect(result.available).toBe(true);
    expect(result.reason).toBe('available');
    expect(result.bundlePath).toBe('/Applications/OpenKnowledge.app');
  });

  test('darwin + bundle only in ~/Applications → available, home path', () => {
    const result = detectDesktop(baseDeps({ statSync: statForFile(HOME_EXEC) }));
    expect(result.available).toBe(true);
    expect(result.bundlePath).toBe('/Users/tester/Applications/OpenKnowledge.app');
  });

  test('darwin + only Beta in /Applications → available', () => {
    const result = detectDesktop(baseDeps({ statSync: statForFile(BETA_APP_EXEC) }));
    expect(result).toEqual({
      available: true,
      reason: 'available',
      bundlePath: '/Applications/OpenKnowledge Beta.app',
      product: 'beta',
      cliProduct: 'stable',
    });
  });

  test('darwin prefers Stable across install locations when both products exist', () => {
    const installed = new Set([APP_EXEC, HOME_BETA_APP_EXEC]);
    const result = detectDesktop(
      baseDeps({ statSync: (path) => (installed.has(path) ? { isFile: () => true } : null) }),
    );
    expect(result.bundlePath).toBe('/Applications/OpenKnowledge.app');
  });

  test('darwin + no bundle → no-bundle', () => {
    const result = detectDesktop(baseDeps());
    expect(result).toEqual({ available: false, reason: 'no-bundle', cliProduct: 'stable' });
  });

  test('bundled-CLI introspection (FR10 D2 path a) — ELECTRON_RUN_AS_NODE + execPath in .app', () => {
    const result = detectDesktop(
      baseDeps({
        env: { ELECTRON_RUN_AS_NODE: '1' },
        execPath: '/Applications/OpenKnowledge.app/Contents/MacOS/OpenKnowledge',
        statSync: () => null,
      }),
    );
    expect(result.available).toBe(true);
    expect(result.bundlePath).toBe('/Applications/OpenKnowledge.app');
  });

  test('bundled-CLI introspection reports the Beta product for the Beta bundle', () => {
    const result = detectDesktop(
      baseDeps({
        env: { ELECTRON_RUN_AS_NODE: '1' },
        execPath: BETA_APP_EXEC,
        statSync: () => null,
      }),
    );
    expect(result.bundlePath).toBe('/Applications/OpenKnowledge Beta.app');
    expect(result.product).toBe('beta');
  });

  test('bundled-CLI introspection — execPath outside .app falls through to stat probes', () => {
    const result = detectDesktop(
      baseDeps({
        env: { ELECTRON_RUN_AS_NODE: '1' },
        execPath: '/usr/local/bin/electron',
        statSync: statForFile(APP_EXEC),
      }),
    );
    expect(result.available).toBe(true);
    expect(result.bundlePath).toBe('/Applications/OpenKnowledge.app');
  });

  test('stat throws unexpectedly → no-bundle (probeBundle catches before reason can bubble)', () => {
    const result = detectDesktop(
      baseDeps({
        statSync: () => {
          throw new Error('EACCES: synthetic');
        },
      }),
    );
    expect(result).toEqual({ available: false, reason: 'no-bundle', cliProduct: 'stable' });
  });
});

describe('detectDesktop — env overrides (FR8)', () => {
  test('OK_FORCE_BROWSER=1 wins over everything', () => {
    const result = detectDesktop(
      baseDeps({
        env: { OK_FORCE_BROWSER: '1', OK_FORCE_DESKTOP: '1' },
        statSync: statForFile(APP_EXEC),
      }),
    );
    expect(result).toEqual({ available: false, reason: 'force-browser', cliProduct: 'stable' });
  });

  test('OK_FORCE_BROWSER=1 with darwin + bundle still returns false', () => {
    const result = detectDesktop(
      baseDeps({
        env: { OK_FORCE_BROWSER: '1' },
        statSync: statForFile(APP_EXEC),
      }),
    );
    expect(result.available).toBe(false);
    expect(result.reason).toBe('force-browser');
  });

  test('OK_FORCE_DESKTOP=1 skips headless gate when bundle present (FR10 ordering)', () => {
    const result = detectDesktop(
      baseDeps({
        env: { OK_FORCE_DESKTOP: '1', SSH_CONNECTION: '10.0.0.1 22' },
        isTTY: false,
        statSync: statForFile(APP_EXEC),
      }),
    );
    expect(result.available).toBe(true);
    expect(result.reason).toBe('available');
  });

  test('OK_FORCE_DESKTOP=1 still requires a bundle to exist', () => {
    const result = detectDesktop(
      baseDeps({
        env: { OK_FORCE_DESKTOP: '1' },
        statSync: () => null,
      }),
    );
    expect(result.available).toBe(false);
    expect(result.reason).toBe('no-bundle');
  });
});

describe('detectDesktop — unsupported channel override', () => {
  test('an unsupported channel falls back to the npm CLI product and warns once', () => {
    const warn = vi.fn();
    const result = detectDesktop(
      baseDeps({ env: { [OK_CHANNEL_ENV]: 'nightly' }, statSync: statForFile(APP_EXEC), warn }),
    );
    expect(result).toEqual({
      available: true,
      reason: 'available',
      bundlePath: '/Applications/OpenKnowledge.app',
      product: 'stable',
      cliProduct: 'stable',
    });
    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn).toHaveBeenCalledWith(
      `Treating this CLI as OpenKnowledge (Stable) for this command: Unsupported ${OK_CHANNEL_ENV}="nightly". Expected stable or beta or cloud or oss or dev.`,
    );
  });

  test('inside the bundled Beta executable an unsupported channel is ignored without a warning', () => {
    const warn = vi.fn();
    const result = detectDesktop(
      baseDeps({
        platform: 'linux',
        env: { [OK_CHANNEL_ENV]: 'nightly', ELECTRON_RUN_AS_NODE: '1', DISPLAY: ':0' },
        execPath: '/opt/OpenKnowledge Beta/openknowledge-beta',
        warn,
      }),
    );
    expect(result).toEqual({
      available: true,
      reason: 'available',
      bundlePath: '/opt/OpenKnowledge Beta/openknowledge-beta',
      product: 'beta',
      cliProduct: 'beta',
    });
    expect(warn).not.toHaveBeenCalled();
  });

  test('a supported channel override does not warn', () => {
    const warn = vi.fn();
    const result = detectDesktop(baseDeps({ env: { [OK_CHANNEL_ENV]: 'beta' }, warn }));
    expect(result.cliProduct).toBe('beta');
    expect(warn).not.toHaveBeenCalled();
  });
});

describe('detectDesktop — dev channel', () => {
  test('a dev-channel CLI never probes for a dev app, which is never packaged', () => {
    const probed: string[] = [];
    const result = detectDesktop(
      baseDeps({
        env: { [OK_CHANNEL_ENV]: 'dev' },
        statSync: (p) => {
          probed.push(p);
          return p === APP_EXEC ? { isFile: () => true, isDirectory: () => false } : null;
        },
      }),
    );
    expect(result).toMatchObject({ available: true, product: 'stable', cliProduct: 'dev' });
    expect(probed.filter((p) => p.includes('OpenKnowledge Dev'))).toEqual([]);
  });
});

describe('detectDesktop — headless gate (FR9 — CI is intentionally NOT a trigger)', () => {
  const WIN_EXE =
    'C:\\Users\\u\\AppData\\Local\\Programs\\@inkeepopen-knowledge-desktop\\OpenKnowledge.exe';

  test('isTTY=false → headless', () => {
    const result = detectDesktop(baseDeps({ isTTY: false, statSync: statForFile(APP_EXEC) }));
    expect(result.available).toBe(false);
    expect(result.reason).toBe('headless');
    expect(result.bundlePath).toBe('/Applications/OpenKnowledge.app');
  });

  test('isTTY=undefined → headless (treated as false)', () => {
    const result = detectDesktop(baseDeps({ isTTY: undefined, statSync: statForFile(APP_EXEC) }));
    expect(result.reason).toBe('headless');
  });

  test('win32: isTTY=undefined → available (console-wrapper signature)', () => {
    const result = detectDesktop(
      baseDeps({
        platform: 'win32',
        isTTY: undefined,
        env: { LOCALAPPDATA: 'C:\\Users\\u\\AppData\\Local' },
        statSync: statForFile(WIN_EXE),
      }),
    );
    expect(result).toEqual({
      available: true,
      reason: 'available',
      bundlePath: WIN_EXE,
      product: 'stable',
      cliProduct: 'stable',
    });
  });

  test('win32: isTTY=undefined + CI env → headless', () => {
    const result = detectDesktop(
      baseDeps({
        platform: 'win32',
        isTTY: undefined,
        env: { LOCALAPPDATA: 'C:\\Users\\u\\AppData\\Local', CI: 'true' },
        statSync: statForFile(WIN_EXE),
      }),
    );
    expect(result.reason).toBe('headless');
  });

  test('win32: isTTY=undefined + SSH_CONNECTION → headless', () => {
    const result = detectDesktop(
      baseDeps({
        platform: 'win32',
        isTTY: undefined,
        env: { LOCALAPPDATA: 'C:\\Users\\u\\AppData\\Local', SSH_CONNECTION: '10.0.0.1 22' },
        statSync: statForFile(WIN_EXE),
      }),
    );
    expect(result.reason).toBe('headless');
  });

  test('win32: isTTY=false stays headless (explicit non-TTY signal)', () => {
    const result = detectDesktop(
      baseDeps({
        platform: 'win32',
        isTTY: false,
        env: { LOCALAPPDATA: 'C:\\Users\\u\\AppData\\Local' },
        statSync: statForFile(WIN_EXE),
      }),
    );
    expect(result.reason).toBe('headless');
  });

  test('SSH_CONNECTION set → headless', () => {
    const result = detectDesktop(
      baseDeps({
        env: { SSH_CONNECTION: '10.0.0.1 22 192.168.1.1 22' },
        statSync: statForFile(APP_EXEC),
      }),
    );
    expect(result.reason).toBe('headless');
  });

  test('SSH_TTY set → headless', () => {
    const result = detectDesktop(
      baseDeps({
        env: { SSH_TTY: '/dev/pts/0' },
        statSync: statForFile(APP_EXEC),
      }),
    );
    expect(result.reason).toBe('headless');
  });

  test('CI=1 with isTTY=true → still available (CI not a trigger per design challenge 4)', () => {
    const result = detectDesktop(
      baseDeps({
        env: { CI: '1' },
        isTTY: true,
        statSync: statForFile(APP_EXEC),
      }),
    );
    expect(result.available).toBe(true);
    expect(result.reason).toBe('available');
  });

  test('CI=true with isTTY=false → headless via isTTY (CI redundant)', () => {
    const result = detectDesktop(
      baseDeps({
        env: { CI: 'true' },
        isTTY: false,
        statSync: statForFile(APP_EXEC),
      }),
    );
    expect(result.reason).toBe('headless');
  });
});

describe('launchDesktop — spawn shape (FR11)', () => {
  test('spawns open with the detected bundle path, detached, stdio:ignore, unref()', () => {
    let captured: { command?: string; args?: readonly string[]; opts?: SpawnOptions } = {};
    let unrefCalled = false;

    const fakeChild = {
      unref: () => {
        unrefCalled = true;
      },
    };
    const fakeSpawn = ((command: string, args: readonly string[], opts: SpawnOptions) => {
      captured = { command, args, opts };
      return fakeChild;
    }) as unknown as Parameters<typeof launchDesktop>[0]['spawn'];

    let logged = '';
    launchDesktop(
      { spawn: fakeSpawn, log: (m) => (logged = m), platform: 'darwin' },
      {
        available: true,
        reason: 'available',
        bundlePath: '/Applications/OpenKnowledge.app',
        product: 'stable',
        cliProduct: 'stable',
      },
    );

    expect(captured.command).toBe('open');
    expect(captured.args).toEqual(['-a', '/Applications/OpenKnowledge.app']);
    expect(captured.opts?.cwd).toBe(
      process.platform === 'win32' ? process.env.SystemRoot || 'C:\\Windows' : '/usr',
    );
    expect(captured.opts?.detached).toBe(true);
    expect(captured.opts?.stdio).toBe('ignore');
    expect(unrefCalled).toBe(true);
    expect(logged).toContain('Launching OpenKnowledge desktop');
    expect(logged).toContain('OK_FORCE_BROWSER=1');
    expect(logged).toContain('openknowledge start');
  });

  test('a Stable CLI opening a Beta-only install names the Beta app but its own start command', () => {
    let spawnedArgs: readonly string[] | undefined;
    const fakeSpawn = ((_command: string, args: readonly string[]) => {
      spawnedArgs = args;
      return { unref: () => {} };
    }) as unknown as Parameters<typeof launchDesktop>[0]['spawn'];
    const detection = detectDesktop(baseDeps({ statSync: statForFile(BETA_APP_EXEC) }));
    let logged = '';
    launchDesktop({ spawn: fakeSpawn, log: (m) => (logged = m), platform: 'darwin' }, detection);

    expect(spawnedArgs).toEqual(['-a', '/Applications/OpenKnowledge Beta.app']);
    expect(logged).toContain('Launching OpenKnowledge Beta desktop');
    expect(logged).toContain('`openknowledge start`');
    expect(logged).not.toContain('openknowledge-beta');
  });

  test('a Cloud CLI that falls back to the Stable app still names its own start command', () => {
    const fakeSpawn = (() => ({ unref: () => {} })) as unknown as Parameters<
      typeof launchDesktop
    >[0]['spawn'];
    let logged = '';
    launchDesktop(
      { spawn: fakeSpawn, log: (m) => (logged = m), platform: 'linux' },
      {
        available: true,
        reason: 'available',
        bundlePath: '/opt/OpenKnowledge/openknowledge',
        product: 'stable',
        cliProduct: 'cloud',
      },
    );
    expect(logged).toContain('Launching OpenKnowledge desktop');
    expect(logged).toContain('`openknowledge-cloud start`');
  });

  test('skips the spawn when the detection carries no executable', () => {
    let spawned = false;
    const fakeSpawn = (() => {
      spawned = true;
      return { unref: () => {} };
    }) as unknown as Parameters<typeof launchDesktop>[0]['spawn'];
    const logs: string[] = [];
    launchDesktop(
      { spawn: fakeSpawn, log: (m) => logs.push(m), platform: 'darwin' },
      { available: false, reason: 'no-bundle', cliProduct: 'stable' },
    );
    expect(spawned).toBe(false);
    expect(logs).toEqual(['Desktop launch skipped: no resolved desktop executable (caller bug).']);
  });

  test('names the Cloud product and its own CLI command when launching the Cloud app', () => {
    const fakeSpawn = (() => ({ unref: () => {} })) as unknown as Parameters<
      typeof launchDesktop
    >[0]['spawn'];
    let logged = '';
    launchDesktop(
      { spawn: fakeSpawn, log: (m) => (logged = m), platform: 'linux' },
      {
        available: true,
        reason: 'available',
        bundlePath: '/opt/OpenKnowledge Cloud/openknowledge-cloud',
        product: 'cloud',
        cliProduct: 'cloud',
      },
    );
    expect(logged).toContain('Launching OpenKnowledge Cloud desktop');
    expect(logged).toContain('openknowledge-cloud start');
  });

  test('a Beta CLI that falls back to the Stable app still names its own start command', () => {
    const fakeSpawn = (() => ({ unref: () => {} })) as unknown as Parameters<
      typeof launchDesktop
    >[0]['spawn'];
    const detection = detectDesktop(
      baseDeps({ env: { [OK_CHANNEL_ENV]: 'beta' }, statSync: statForFile(APP_EXEC) }),
    );
    let logged = '';
    launchDesktop({ spawn: fakeSpawn, log: (m) => (logged = m), platform: 'darwin' }, detection);

    expect(detection).toMatchObject({ product: 'stable', cliProduct: 'beta' });
    expect(logged).toContain('Launching OpenKnowledge desktop');
    expect(logged).toContain('`openknowledge-beta start`');
  });

  for (const platform of ['win32', 'linux'] as const) {
    test(`${platform}: spawns the detected desktop executable directly, detached + unref, with its window shown`, () => {
      let captured: { command?: string; args?: readonly string[]; opts?: SpawnOptions } = {};
      let unrefCalled = false;
      const fakeSpawn = ((command: string, args: readonly string[], opts: SpawnOptions) => {
        captured = { command, args, opts };
        return {
          unref: () => {
            unrefCalled = true;
          },
        };
      }) as unknown as Parameters<typeof launchDesktop>[0]['spawn'];

      const exe =
        platform === 'win32'
          ? 'C:\\Users\\u\\AppData\\Local\\Programs\\@inkeepopen-knowledge-desktop\\OpenKnowledge.exe'
          : '/opt/OpenKnowledge/openknowledge';
      launchDesktop(
        { spawn: fakeSpawn, log: () => {}, platform },
        {
          available: true,
          reason: 'available',
          bundlePath: exe,
          product: 'stable',
          cliProduct: 'stable',
        },
      );

      expect(captured.command).toBe(exe);
      expect(captured.args).toEqual([]);
      expect(captured.opts?.cwd).toBe(
        process.platform === 'win32' ? process.env.SystemRoot || 'C:\\Windows' : '/usr',
      );
      expect(captured.opts?.detached).toBe(true);
      expect(captured.opts?.stdio).toBe('ignore');
      expect(captured.opts?.windowsHide).toBe(false);
      expect(unrefCalled).toBe(true);
    });
  }

  test('spawn env omits ELECTRON_RUN_AS_NODE so the launched GUI does not boot as a Node host', () => {
    const prevValue = process.env.ELECTRON_RUN_AS_NODE;
    process.env.ELECTRON_RUN_AS_NODE = '1';
    try {
      let captured: { opts?: SpawnOptions } = {};
      const fakeSpawn = ((_command: string, _args: readonly string[], opts: SpawnOptions) => {
        captured = { opts };
        return { unref: () => {} };
      }) as unknown as Parameters<typeof launchDesktop>[0]['spawn'];

      launchDesktop(
        { spawn: fakeSpawn, log: () => {}, platform: 'darwin' },
        {
          available: true,
          reason: 'available',
          bundlePath: '/Applications/OpenKnowledge.app',
          product: 'stable',
          cliProduct: 'stable',
        },
      );

      expect(captured.opts?.env).toBeDefined();
      expect(captured.opts?.env).not.toHaveProperty('ELECTRON_RUN_AS_NODE');
    } finally {
      if (prevValue === undefined) delete process.env.ELECTRON_RUN_AS_NODE;
      else process.env.ELECTRON_RUN_AS_NODE = prevValue;
    }
  });

  test('uses bundle ID com.inkeep.open-knowledge (matches electron-builder appId)', () => {
    expect(DESKTOP_BUNDLE_ID).toBe('com.inkeep.open-knowledge');
  });
});

describe('UX message helpers — FR5 contextual notFoundMessage(reason)', () => {
  test('default (no-bundle) explains the miss + omit-mode hint', () => {
    const msg = notFoundMessage();
    expect(msg).toContain('not found');
    expect(msg).toContain('https://openknowledge.ai/download');
    expect(msg).toContain('--mode');
  });

  test('headless reason explains the gate + names OK_FORCE_DESKTOP override', () => {
    const msg = notFoundMessage('headless');
    expect(msg).toContain('headless');
    expect(msg).toContain('OK_FORCE_DESKTOP');
    expect(msg).not.toContain('not found');
  });

  test('unsupported-platform (and legacy darwin-only) name the platform constraint', () => {
    for (const reason of ['darwin-only', 'unsupported-platform'] as const) {
      const msg = notFoundMessage(reason);
      expect(msg).toContain('platform');
      expect(msg).toContain('--mode=browser');
    }
  });

  test('force-browser reason names the env override', () => {
    const msg = notFoundMessage('force-browser');
    expect(msg).toContain('OK_FORCE_BROWSER');
  });

  test('stat-error reason names the filesystem failure, platform-agnostically', () => {
    const msg = notFoundMessage('stat-error');
    expect(msg).not.toContain('/Applications');
    expect(msg).toMatch(/filesystem|permission/i);
  });

  test("'available' is a defensive case — caller bug surfaced in the message", () => {
    const msg = notFoundMessage('available');
    expect(msg).toContain('caller bug');
  });
});

describe('detectDesktopForBareCommand — /usr/bin/openknowledge typed into a Linux launcher', () => {
  const DEB_EXE = '/opt/OpenKnowledge/openknowledge';
  const linuxLauncher = (env: NodeJS.ProcessEnv): DetectDeps =>
    baseDeps({ platform: 'linux', isTTY: undefined, env, statSync: statForFile(DEB_EXE) });

  test.each([{ DISPLAY: ':0' }, { WAYLAND_DISPLAY: 'wayland-0' }])(
    'opens the app with no terminal when a display is set (%o)',
    (env) => {
      expect(detectDesktopForBareCommand(linuxLauncher(env))).toEqual({
        available: true,
        reason: 'available',
        bundlePath: DEB_EXE,
        product: 'stable',
        cliProduct: 'stable',
      });
    },
  );

  test.each([
    { DISPLAY: ':0', SSH_CONNECTION: '10.0.0.1 22 192.168.1.1 22' },
    { DISPLAY: ':0', SSH_TTY: '/dev/pts/0' },
    { DISPLAY: ':0', CI: 'true' },
    {},
  ])('stays headless with no terminal when %o', (env) => {
    expect(detectDesktopForBareCommand(linuxLauncher(env)).reason).toBe('headless');
  });

  test('leaves macOS with no terminal headless', () => {
    const result = detectDesktopForBareCommand(
      baseDeps({ isTTY: undefined, env: { DISPLAY: ':0' }, statSync: statForFile(APP_EXEC) }),
    );
    expect(result.reason).toBe('headless');
  });

  test('changes nothing for a Linux call made from a terminal', () => {
    const deps = baseDeps({
      platform: 'linux',
      env: { DISPLAY: ':0' },
      statSync: statForFile(DEB_EXE),
    });
    expect(detectDesktopForBareCommand(deps)).toEqual(detectDesktop(deps));
  });
});

test.each([
  [
    'darwin',
    '/Applications/OpenKnowledge-OSS.app/Contents/MacOS/OpenKnowledge-OSS',
    '/Applications/OpenKnowledge-OSS.app',
  ],
  ['linux', '/opt/OpenKnowledge-OSS/openknowledge-oss', '/opt/OpenKnowledge-OSS/openknowledge-oss'],
  [
    'win32',
    'C:\\Local\\Programs\\openknowledge-oss-desktop\\OpenKnowledge-OSS.exe',
    'C:\\Local\\Programs\\openknowledge-oss-desktop\\OpenKnowledge-OSS.exe',
  ],
] as const)(
  'OSS on %s refuses to search or launch vendor installations',
  (platform, exe, bundlePath) => {
    const env = { OPENKNOWLEDGE_CHANNEL: ' oss ', DISPLAY: ':0', LOCALAPPDATA: 'C:\\Local' };
    const searched: string[] = [];
    const deps = baseDeps({
      platform,
      env,
      statSync: (path) => {
        searched.push(path);
        return /openknowledge(?!-oss)/i.test(path) ? { isFile: () => true } : null;
      },
    });
    expect(detectDesktop(deps)).toEqual({
      available: false,
      reason: 'no-bundle',
      cliProduct: 'oss',
    });
    expect(searched.length).toBeGreaterThan(0);
    expect(searched.every((path) => /openknowledge-oss/i.test(path))).toBe(true);
    expect(detectDesktop({ ...deps, statSync: statForFile(exe) })).toMatchObject({
      available: true,
      bundlePath,
      product: 'oss',
    });
    expect(
      detectDesktop({
        ...deps,
        execPath: exe,
        env: { ...env, OPENKNOWLEDGE_CHANNEL: 'beta', ELECTRON_RUN_AS_NODE: '1' },
      }),
    ).toMatchObject({ available: true, bundlePath, product: 'oss' });
  },
);

test('an OSS helper launches its enclosing app from a nonstandard location', () => {
  const bundle = '/Other/OpenKnowledge-OSS.app';
  const execPath =
    bundle +
    '/Contents/Frameworks/OpenKnowledge-OSS Server.app/Contents/MacOS/OpenKnowledge-OSS Helper';
  expect(
    detectDesktop(
      baseDeps({ execPath, env: { ELECTRON_RUN_AS_NODE: '1', OPENKNOWLEDGE_CHANNEL: 'beta' } }),
    ),
  ).toEqual({
    cliProduct: 'oss',
    product: 'oss',
    bundlePath: bundle,
    reason: 'available',
    available: true,
  });
});
