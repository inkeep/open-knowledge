import { mkdirSync, mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { brainStateRoot } from '@inkeep/openknowledge-core/brain-discovery';
import { storedDocumentPath } from '@inkeep/openknowledge-core/document-path';
import type { ElectronApplication } from '@playwright/test';
import { describe, expect, onTestFinished, test, vi } from 'vitest';
import {
  type AppMainIdentity,
  appLaunchOf,
  appProductOf,
  brainOpenLink,
  builtVariantProduct,
  reportAppProducts,
  settleAppProductReads,
  smokeBrainStateDir,
  smokeUserHomeDir,
  startAppProductRead,
} from './app-product';
import {
  defaultLocalPackagedApp,
  executableForAppBundle,
  resolveDesktopTarget,
  UNPACKAGED_APP_FOLDER,
} from './desktop-target';

const UNPACKAGED_ELECTRON = '/repo/node_modules/electron/dist/Electron.app/Contents/MacOS/Electron';
const PACKAGED_STABLE = '/Applications/OpenKnowledge.app/Contents/MacOS/OpenKnowledge';
const PLAYWRIGHT_FLAGS = ['--inspect=0', '--remote-debugging-port=0'];
const UNPACKAGED_SPAWN = [
  UNPACKAGED_ELECTRON,
  '-r',
  '/repo/node_modules/playwright-core/lib/server/electron/loader.js',
  ...PLAYWRIGHT_FLAGS,
  UNPACKAGED_APP_FOLDER,
  '--user-data-dir=/smoke-home/user-data',
];
const PACKAGED_SPAWN = [
  PACKAGED_STABLE,
  ...PLAYWRIGHT_FLAGS,
  '--user-data-dir=/smoke-home/user-data',
];
const WINDOWS_SHELL_UNPACKAGED_SPAWN = [
  'C:\\Windows\\system32\\cmd.exe',
  '/d',
  '/s',
  '/c',
  `""C:\\repo\\electron.exe" "-r" "loader.js" "--inspect=0" "--remote-debugging-port=0" "${UNPACKAGED_APP_FOLDER}""`,
];

function fakeApp(
  pid: number,
  answer: () => Promise<AppMainIdentity>,
  spawnargs: readonly string[] = UNPACKAGED_SPAWN,
): ElectronApplication {
  return {
    process: () => ({ pid, spawnargs }),
    evaluate: answer,
  } as unknown as ElectronApplication;
}

const neverReported = () => Promise.reject(new Error('Target page has been closed'));

describe('builtVariantProduct', () => {
  test.each([
    [{}, 'stable'],
    [{ OK_DESKTOP_VARIANT: 'stable' }, 'stable'],
    [{ OK_DESKTOP_VARIANT: 'legacy-beta' }, 'stable'],
    [{ OK_DESKTOP_VARIANT: 'beta' }, 'beta'],
    [{ OK_DESKTOP_VARIANT: 'cloud' }, 'cloud'],
  ])('a run built with %o is for the %s product', (env, product) => {
    expect(builtVariantProduct(env)).toBe(product);
  });
});

describe('appLaunchOf', () => {
  test.each([
    ['an unpackaged launch', UNPACKAGED_SPAWN, 'unpackaged'],
    ['a packaged launch', PACKAGED_SPAWN, 'packaged'],
    [
      'a packaged launch of a build inside the package folder',
      [
        executableForAppBundle(defaultLocalPackagedApp({ OK_DESKTOP_VARIANT: 'cloud' })),
        ...PLAYWRIGHT_FLAGS,
        '--user-data-dir=/smoke-home/user-data',
      ],
      'packaged',
    ],
    [
      'a packaged launch of a build inside the package folder through the Windows shell',
      [
        'C:\\Windows\\system32\\cmd.exe',
        '/d',
        '/s',
        '/c',
        `""${join(UNPACKAGED_APP_FOLDER, 'dist-desktop', 'win-unpacked', 'OpenKnowledge.exe')}" "--inspect=0" "--remote-debugging-port=0""`,
      ],
      'packaged',
    ],
    [
      'an unpackaged launch through the Windows shell',
      WINDOWS_SHELL_UNPACKAGED_SPAWN,
      'unpackaged',
    ],
  ])('reads %s from what the test process spawned', (_name, spawnargs, launch) => {
    expect(appLaunchOf(spawnargs)).toBe(launch);
  });
});

describe('reportAppProducts', () => {
  test('fails an unpackaged app that resolved another product than its build variant', () => {
    const lines: string[] = [];
    const read = appProductOf(4242, 'unpackaged', {
      home: '/smoke-home',
      channel: null,
      execPath: UNPACKAGED_ELECTRON,
      packaged: false,
    });

    const mismatches = reportAppProducts([read], 'cloud', (line) => lines.push(line));

    expect(mismatches).toHaveLength(1);
    expect(lines).toEqual([expect.stringContaining('product=stable')]);
  });

  test('passes an unpackaged app that resolved its build variant product', () => {
    const lines: string[] = [];
    const read = appProductOf(4242, 'unpackaged', {
      home: '/smoke-home',
      channel: 'cloud',
      execPath: UNPACKAGED_ELECTRON,
      packaged: false,
    });

    expect(reportAppProducts([read], 'cloud', (line) => lines.push(line))).toEqual([]);
    expect(lines).toEqual([expect.stringContaining('product=cloud')]);
  });

  test('records a packaged app without checking it, since its bundle names its product', () => {
    const lines: string[] = [];
    const read = appProductOf(4242, 'packaged', {
      home: '/smoke-home',
      channel: null,
      execPath: PACKAGED_STABLE,
      packaged: true,
    });

    expect(reportAppProducts([read], 'cloud', (line) => lines.push(line))).toEqual([]);
    expect(lines).toEqual([expect.stringContaining('product=stable')]);
  });
});

describe('reading the product from the app', () => {
  test('reads the channel main runs with and resolves it the way main does', async () => {
    const app = fakeApp(31, async () => ({
      home: '/smoke-home',
      channel: 'cloud',
      execPath: UNPACKAGED_ELECTRON,
      packaged: false,
    }));

    const [read] = await settleAppProductReads([startAppProductRead(app)]);

    expect(read).toMatchObject({ kind: 'read', pid: 31, product: 'cloud', executable: 'Electron' });
  });

  test('fails an unpackaged app whose main never reported its product, naming its pid and why', async () => {
    const app = fakeApp(32, neverReported);

    const reads = await settleAppProductReads([startAppProductRead(app)]);

    expect(reads).toEqual([expect.objectContaining({ kind: 'unread', pid: 32 })]);
    const failures = reportAppProducts(reads, 'cloud', () => {});
    expect(failures).toHaveLength(1);
    expect(failures[0]).toContain('pid 32');
    expect(failures[0]).toContain('Target page has been closed');
  });

  test('records a packaged app whose main never reported its product without failing it', async () => {
    const lines: string[] = [];
    const app = fakeApp(33, neverReported, PACKAGED_SPAWN);

    const reads = await settleAppProductReads([startAppProductRead(app)]);

    expect(reads).toEqual([expect.objectContaining({ kind: 'unread', pid: 33 })]);
    expect(reportAppProducts(reads, 'cloud', (line) => lines.push(line))).toEqual([]);
    expect(lines).toEqual([expect.stringContaining('product=unread')]);
  });

  test('decides for each app, so a run with both kinds fails only the unpackaged one', async () => {
    const reads = await settleAppProductReads([
      startAppProductRead(fakeApp(34, neverReported, PACKAGED_SPAWN)),
      startAppProductRead(fakeApp(35, neverReported, UNPACKAGED_SPAWN)),
    ]);

    const failures = reportAppProducts(reads, 'cloud', () => {});

    expect(failures).toHaveLength(1);
    expect(failures[0]).toContain('pid 35');
  });

  test('checks an app that answered unpackaged for the wrong product, however it was launched', async () => {
    const relativeEntrySpawn = [UNPACKAGED_ELECTRON, ...PLAYWRIGHT_FLAGS, 'out/main/index.js'];
    const app = fakeApp(
      36,
      async () => ({
        home: '/smoke-home',
        channel: null,
        execPath: UNPACKAGED_ELECTRON,
        packaged: false,
      }),
      relativeEntrySpawn,
    );

    const reads = await settleAppProductReads([startAppProductRead(app)]);
    const failures = reportAppProducts(reads, 'cloud', () => {});

    expect(reads).toEqual([expect.objectContaining({ kind: 'read', launch: 'packaged' })]);
    expect(failures).toHaveLength(1);
    expect(failures[0]).toContain('pid 36');
  });

  test('stops waiting on a main that never answers, and keeps the reads that did settle', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    onTestFinished(() => {
      vi.useRealTimers();
    });
    const answered = startAppProductRead(
      fakeApp(41, async () => ({
        home: '/smoke-home',
        channel: 'cloud',
        execPath: UNPACKAGED_ELECTRON,
        packaged: false,
      })),
    );
    const silent = startAppProductRead(fakeApp(42, () => new Promise<never>(() => {})));

    const settling = settleAppProductReads([answered, silent], 1_000);
    expect(vi.getTimerCount()).toBe(1);
    await vi.advanceTimersByTimeAsync(1_000);

    expect(await settling).toEqual([
      expect.objectContaining({ kind: 'read', pid: 41, product: 'cloud' }),
      expect.objectContaining({ kind: 'unread', pid: 42 }),
    ]);
  });
});

describe('smokeUserHomeDir', () => {
  const home = '/smoke-home';
  const unpackaged = resolveDesktopTarget({ env: {} });

  test('is the Cloud home for an unpackaged Cloud smoke build', () => {
    const env = { OK_DESKTOP_E2E_SMOKE: '1', OK_DESKTOP_VARIANT: 'cloud' };
    expect(smokeUserHomeDir(home, unpackaged, env)).toBe(join(home, '.openknowledge-cloud'));
  });

  test('is the Stable home for an unpackaged Stable smoke build', () => {
    expect(smokeUserHomeDir(home, unpackaged, { OK_DESKTOP_E2E_SMOKE: '1' })).toBe(
      join(home, '.openknowledge'),
    );
  });

  test('follows a channel the caller pins for the app it launches', () => {
    const env = {
      OK_DESKTOP_E2E_SMOKE: '1',
      OK_DESKTOP_VARIANT: 'cloud',
      OPENKNOWLEDGE_CHANNEL: 'stable',
    };
    expect(smokeUserHomeDir(home, unpackaged, env)).toBe(join(home, '.openknowledge'));
  });

  test('is the home a packaged app names by its bundle, whatever variant the run built', () => {
    const packaged = resolveDesktopTarget({
      env: { OK_DESKTOP_PACKAGED_APP: '/Applications/OpenKnowledge Cloud.app' },
      platform: 'darwin',
    });
    expect(smokeUserHomeDir(home, packaged, { OK_DESKTOP_VARIANT: 'stable' })).toBe(
      join(home, '.openknowledge-cloud'),
    );
  });

  test('is the home a packaged app bundle names, on whichever platform reads the run', () => {
    for (const platform of ['darwin', 'linux', 'win32'] as const) {
      const env = { OK_DESKTOP_PACKAGED_APP: '/candidate/OpenKnowledge Beta.app' };
      const packaged = resolveDesktopTarget({ env, platform });
      expect(smokeUserHomeDir(home, packaged, env), platform).toBe(
        join(home, '.openknowledge-beta'),
      );
    }
  });

  test('is the Cloud home for a packaged Linux or Windows Cloud app, whose folder names no product', () => {
    for (const [platform, appPath] of [
      ['linux', '/repo/dist-desktop/linux-unpacked'],
      ['win32', 'C:\\repo\\dist-desktop\\win-unpacked'],
    ] as const) {
      const env = { OK_DESKTOP_PACKAGED_APP: appPath, OK_DESKTOP_VARIANT: 'cloud' };
      const packaged = resolveDesktopTarget({ env, platform });
      expect(smokeUserHomeDir(home, packaged, env), platform).toBe(
        join(home, '.openknowledge-cloud'),
      );
    }
  });

  test('reads the packaged app from the run when no target is given', () => {
    const env = { OK_DESKTOP_PACKAGED_APP: '/Applications/OpenKnowledge Beta.app' };
    expect(smokeUserHomeDir(home, undefined, env)).toBe(join(home, '.openknowledge-beta'));
  });
});

describe('smokeBrainStateDir', () => {
  const unpackaged = resolveDesktopTarget({ env: {} });
  const cloudBuild = { OK_DESKTOP_E2E_SMOKE: '1', OK_DESKTOP_VARIANT: 'cloud' };

  function sandbox() {
    const root = realpathSync.native(mkdtempSync(join(tmpdir(), 'ok-smoke-state-dir-')));
    onTestFinished(() => rmSync(root, { recursive: true, force: true }));
    const home = join(root, 'home');
    mkdirSync(home);
    return { root, home };
  }

  function asCloudProduct(tmp: string) {
    vi.stubEnv('OPENKNOWLEDGE_CHANNEL', 'cloud');
    vi.stubEnv('TMPDIR', tmp);
    vi.stubEnv('TEMP', tmp);
    vi.stubEnv('TMP', tmp);
    onTestFinished(() => vi.unstubAllEnvs());
  }

  test("is the folder the Cloud product keeps a brain folder's state in", () => {
    const { root, home } = sandbox();
    const folder = join(root, 'notes');
    mkdirSync(folder);
    const stateDir = smokeBrainStateDir(folder, home, unpackaged, cloudBuild);
    asCloudProduct(root);
    expect(stateDir).toBe(brainStateRoot(folder, home));
    expect(stateDir.startsWith(join(home, '.openknowledge-cloud', 'folders'))).toBe(true);
  });

  test("is the folder the Cloud product keeps the state in for a brain folder inside the home, as converged-host's sandboxes are", () => {
    const { root, home } = sandbox();
    const folder = join(home, 'notes');
    mkdirSync(folder, { recursive: true });
    const stateDir = smokeBrainStateDir(folder, home, unpackaged, cloudBuild);
    asCloudProduct(root);
    expect(stateDir).toBe(brainStateRoot(folder, home));
    expect(stateDir.startsWith(join(home, '.openknowledge-cloud', 'folders'))).toBe(true);
  });

  test('is the folder itself for a single-file brain, which the Cloud product keeps in place', () => {
    const { root, home } = sandbox();
    const ephemeral = join(root, 'ok-ephemeral-a1b2c3');
    mkdirSync(ephemeral);
    const stateDir = smokeBrainStateDir(ephemeral, home, unpackaged, cloudBuild);
    asCloudProduct(root);
    expect(stateDir).toBe(brainStateRoot(ephemeral, home));
    expect(stateDir).toBe(ephemeral);
  });

  test('is the folder itself for a Stable build', () => {
    const { root, home } = sandbox();
    const folder = join(root, 'notes');
    mkdirSync(folder);
    expect(smokeBrainStateDir(folder, home, unpackaged, { OK_DESKTOP_E2E_SMOKE: '1' })).toBe(
      folder,
    );
  });

  test('follows the packaged app the run names, whatever variant the run built', () => {
    const { root, home } = sandbox();
    const folder = join(root, 'notes');
    mkdirSync(folder);
    const packaged = resolveDesktopTarget({
      env: { OK_DESKTOP_PACKAGED_APP: '/Applications/OpenKnowledge Cloud.app' },
      platform: 'darwin',
    });
    const stateDir = smokeBrainStateDir(folder, home, packaged, { OK_DESKTOP_VARIANT: 'stable' });
    asCloudProduct(root);
    expect(stateDir).toBe(brainStateRoot(folder, home));
  });
});

describe('projectOpenLink', () => {
  test('uses the scheme the Cloud build registers, so a Cloud app opens the brain', () => {
    vi.stubEnv('OK_DESKTOP_E2E_SMOKE', '1');
    vi.stubEnv('OK_DESKTOP_VARIANT', 'cloud');
    vi.stubEnv('OPENKNOWLEDGE_CHANNEL', '');
    vi.stubEnv('OK_DESKTOP_PACKAGED_APP', '');
    onTestFinished(() => vi.unstubAllEnvs());
    expect(brainOpenLink('/work/my project', storedDocumentPath('notes/meeting.md'))).toBe(
      'openknowledge-cloud://open?project=%2Fwork%2Fmy%20project&path=notes%2Fmeeting.md',
    );
  });

  test('uses the Stable scheme for a Stable build', () => {
    vi.stubEnv('OK_DESKTOP_E2E_SMOKE', '1');
    vi.stubEnv('OK_DESKTOP_VARIANT', 'stable');
    vi.stubEnv('OPENKNOWLEDGE_CHANNEL', '');
    vi.stubEnv('OK_DESKTOP_PACKAGED_APP', '');
    onTestFinished(() => vi.unstubAllEnvs());
    expect(brainOpenLink('/work/p', storedDocumentPath('start.md'))).toBe(
      'openknowledge://open?project=%2Fwork%2Fp&path=start.md',
    );
  });
});
