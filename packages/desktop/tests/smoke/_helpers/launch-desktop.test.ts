import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import {
  CLOUD_CREDENTIAL_SEED_ENV,
  parseCloudCredentialSeed,
} from '@inkeep/openknowledge-core/cloud-auth';
import {
  isInsideLocalHostSandbox,
  LOCAL_HOST_SANDBOX_MARKER,
  OK_TEST_STATE_ROOT_ENV,
} from '@inkeep/openknowledge-core/server';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  DEFAULT_LAUNCH_TIMEOUT_MS,
  DESKTOP_ROOT,
  defaultLocalPackagedApp,
  desktopLaunchOptions,
  desktopLaunchOptionsInHome,
  executableForAppBundle,
  localHostSandboxEnv,
  NOBODY_SIGNED_IN_SEED,
  PACKAGED_APP_ENV,
  resolveDesktopTarget,
  sandboxStateRoot,
  UNPACKAGED_APP_FOLDER,
  UNPACKAGED_MAIN_ENTRY,
  UNREACHABLE_CLOUD_ORIGIN,
  UNREACHABLE_UPDATE_FEED,
  windowsPackagedExecutable,
} from './launch-desktop';
import { homeEnv } from './platform-gate';

const unpackaged = {
  mode: 'unpackaged' as const,
  targetPath: '/repo/out/main/index.js',
  exists: true,
  missingReason: 'x',
};
const packaged = {
  mode: 'packaged' as const,
  appPath: '/mnt/OpenKnowledge.app',
  targetPath: '/mnt/OpenKnowledge.app/Contents/MacOS/OpenKnowledge',
  exists: true,
  missingReason: 'x',
};

describe('resolveDesktopTarget', () => {
  it('resolves the unpackaged main entry when no packaged override is set', () => {
    const target = resolveDesktopTarget({ env: {} });
    expect(target.mode).toBe('unpackaged');
    expect(target.targetPath).toBe(UNPACKAGED_MAIN_ENTRY);
    expect(target.appPath).toBeUndefined();
  });

  it('treats an empty override as absent', () => {
    expect(resolveDesktopTarget({ env: { [PACKAGED_APP_ENV]: '' } }).mode).toBe('unpackaged');
  });

  it('resolves the bundle executable when the override names an .app', () => {
    const target = resolveDesktopTarget({
      env: { [PACKAGED_APP_ENV]: '/mnt/OpenKnowledge.app' },
      platform: 'darwin',
    });
    expect(target.mode).toBe('packaged');
    expect(target.appPath).toBe(resolve('/mnt/OpenKnowledge.app'));
    expect(target.targetPath).toBe(
      join(resolve('/mnt/OpenKnowledge.app'), 'Contents', 'MacOS', 'OpenKnowledge'),
    );
  });

  it('falls back to the local packaged build for packaged-only suites', () => {
    const target = resolveDesktopTarget({ env: {}, requirePackaged: true, platform: 'darwin' });
    expect(target.mode).toBe('packaged');
    expect(target.appPath).toBe(
      join(DESKTOP_ROOT, 'dist-desktop', 'mac-arm64', 'OpenKnowledge.app'),
    );
    expect(target.appPath).toBe(defaultLocalPackagedApp({}));
  });

  it.each([
    [
      'darwin',
      'x64',
      join('mac-arm64', 'OpenKnowledge Cloud.app', 'Contents', 'MacOS', 'OpenKnowledge Cloud'),
    ],
    ['linux', 'x64', join('linux-unpacked', 'openknowledge-cloud')],
    ['linux', 'arm64', join('linux-arm64-unpacked', 'openknowledge-cloud')],
    ['win32', 'x64', join('win-unpacked', 'OpenKnowledge Cloud.exe')],
  ] as const)(
    'resolves the packaged Cloud build on %s %s by the names the Cloud build ships under',
    (platform, arch, executable) => {
      const target = resolveDesktopTarget({
        env: { OK_DESKTOP_VARIANT: 'cloud' },
        requirePackaged: true,
        platform,
        arch,
      });
      expect(target.mode).toBe('packaged');
      expect(target.targetPath).toBe(join(DESKTOP_ROOT, 'dist-desktop', executable));
    },
  );

  it('names the Cloud build executable inside an overridden Linux unpacked directory', () => {
    const target = resolveDesktopTarget({
      env: { [PACKAGED_APP_ENV]: '/mnt/linux-unpacked', OK_DESKTOP_VARIANT: 'cloud' },
      platform: 'linux',
      arch: 'x64',
    });
    expect(target.targetPath).toBe(join(resolve('/mnt/linux-unpacked'), 'openknowledge-cloud'));
  });

  it.each([
    ['x64', 'linux-unpacked'],
    ['arm64', 'linux-arm64-unpacked'],
  ] as const)('resolves the canonical %s Linux packaged executable', (arch, directory) => {
    const target = resolveDesktopTarget({
      env: {},
      requirePackaged: true,
      platform: 'linux',
      arch,
    });
    expect(target.mode).toBe('packaged');
    expect(target.appPath).toBe(join(DESKTOP_ROOT, 'dist-desktop', directory));
    expect(target.targetPath).toBe(join(DESKTOP_ROOT, 'dist-desktop', directory, 'openknowledge'));
  });

  it.each([
    ['x64', 'win-unpacked'],
    ['arm64', 'win-arm64-unpacked'],
  ] as const)('resolves the canonical %s Windows packaged executable', (arch, directory) => {
    const target = resolveDesktopTarget({
      env: {},
      requirePackaged: true,
      platform: 'win32',
      arch,
    });
    expect(target.mode).toBe('packaged');
    expect(target.appPath).toBe(join(DESKTOP_ROOT, 'dist-desktop', directory));
    expect(target.targetPath).toBe(
      join(DESKTOP_ROOT, 'dist-desktop', directory, 'OpenKnowledge.exe'),
    );
    expect(target.targetPath).toBe(
      join(DESKTOP_ROOT, 'dist-desktop', directory, windowsPackagedExecutable({})),
    );
  });

  it('resolves a Windows unpacked directory override to its packaged executable', () => {
    const target = resolveDesktopTarget({
      env: { [PACKAGED_APP_ENV]: '/mnt/win-unpacked' },
      platform: 'win32',
      arch: 'x64',
    });
    expect(target.mode).toBe('packaged');
    expect(target.targetPath).toBe(join(resolve('/mnt/win-unpacked'), 'OpenKnowledge.exe'));
  });

  it('resolves a Linux unpacked directory override to its packaged executable', () => {
    const target = resolveDesktopTarget({
      env: { [PACKAGED_APP_ENV]: '/mnt/linux-unpacked' },
      requirePackaged: true,
      platform: 'linux',
      arch: 'x64',
    });
    expect(target.appPath).toBe(resolve('/mnt/linux-unpacked'));
    expect(target.targetPath).toBe(join(resolve('/mnt/linux-unpacked'), 'openknowledge'));
    expect(target.exists).toBe(false);
  });

  it('lets the override win over the packaged-only fallback', () => {
    const target = resolveDesktopTarget({
      env: { [PACKAGED_APP_ENV]: '/mnt/OpenKnowledge.app' },
      requirePackaged: true,
      platform: 'darwin',
    });
    expect(target.appPath).toBe(resolve('/mnt/OpenKnowledge.app'));
  });

  it('reports a mode-appropriate skip reason', () => {
    const missing = resolveDesktopTarget({
      env: { [PACKAGED_APP_ENV]: '/nope/Absent.app' },
      platform: 'darwin',
    });
    expect(missing.missingReason).toContain(
      join(resolve('/nope/Absent.app'), 'Contents', 'MacOS', 'Absent'),
    );
    expect(resolveDesktopTarget({ env: {} }).missingReason).toContain('pnpm run build:desktop');
    expect(resolveDesktopTarget({ env: {} }).missingReason).not.toContain('bun run');
  });

  it('probes the target when existence is read, not when the target resolves', () => {
    const root = mkdtempSync(join(tmpdir(), 'ok-launch-target-'));
    try {
      const target = resolveDesktopTarget({
        env: { [PACKAGED_APP_ENV]: join(root, 'Absent.app') },
        platform: 'darwin',
      });
      expect(target.exists).toBe(false);
      mkdirSync(dirname(target.targetPath), { recursive: true });
      writeFileSync(target.targetPath, '');
      expect(target.exists).toBe(true);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe('executableForAppBundle', () => {
  it('derives Contents/MacOS/<name> from the bundle name', () => {
    expect(executableForAppBundle('/Applications/OpenKnowledge.app')).toBe(
      join('/Applications/OpenKnowledge.app', 'Contents', 'MacOS', 'OpenKnowledge'),
    );
  });
});

describe('desktopLaunchOptions', () => {
  it('unpackaged: the package folder leads args and no executablePath is set', () => {
    const opts = desktopLaunchOptions({ target: unpackaged, args: ['--user-data-dir=/tmp/u'] });
    expect(opts.args).toEqual([UNPACKAGED_APP_FOLDER, '--user-data-dir=/tmp/u']);
    expect('executablePath' in opts).toBe(false);
  });

  it("unpackaged: the package folder's main is the built entry the target checks for", () => {
    const pkg = JSON.parse(readFileSync(join(UNPACKAGED_APP_FOLDER, 'package.json'), 'utf8'));
    expect(resolve(UNPACKAGED_APP_FOLDER, pkg.main)).toBe(UNPACKAGED_MAIN_ENTRY);
  });

  it('packaged: executablePath is set and the main entry is omitted from args', () => {
    const opts = desktopLaunchOptions({ target: packaged, args: ['--user-data-dir=/tmp/u'] });
    expect(opts.executablePath).toBe('/mnt/OpenKnowledge.app/Contents/MacOS/OpenKnowledge');
    expect(opts.args).toEqual(['--user-data-dir=/tmp/u']);
    expect(opts.args).not.toContain(UNPACKAGED_MAIN_ENTRY);
    expect(opts.args.some((a) => a.endsWith('out/main/index.js'))).toBe(false);
  });

  it('inherits the parent environment when the caller supplies none', () => {
    const opts = desktopLaunchOptions({ target: unpackaged });
    expect(opts.env?.PATH).toBe(process.env.PATH);
    expect(opts.env?.OK_DESKTOP_E2E_SMOKE).toBe(process.env.OK_DESKTOP_E2E_SMOKE);
  });

  it('pins the interface language to English on every launch', () => {
    expect(desktopLaunchOptions({ target: unpackaged }).env?.OPENKNOWLEDGE_LANG).toBe('en');
    expect(desktopLaunchOptions({ target: packaged }).env?.OPENKNOWLEDGE_LANG).toBe('en');
    expect(
      desktopLaunchOptions({ target: unpackaged, env: { OPENKNOWLEDGE_LANG: 'es' } }).env
        ?.OPENKNOWLEDGE_LANG,
    ).toBe('en');
  });

  it('opts the unpackaged build into claiming the URL scheme so open -g deep links reach it', () => {
    expect(desktopLaunchOptions({ target: unpackaged }).env?.OK_DEV_PROTOCOL).toBe('1');
  });

  it('passes a supplied env through, over the inherited copy', () => {
    const env = { HOME: '/tmp/home', OK_DESKTOP_E2E_SMOKE: '1' };
    const opts = desktopLaunchOptions({ target: unpackaged, env });
    expect(opts.env?.HOME).toBe('/tmp/home');
    expect(opts.env?.OK_DESKTOP_E2E_SMOKE).toBe('1');
  });

  it('defaults the timeout to 30s and lets a caller override it', () => {
    expect(desktopLaunchOptions({ target: unpackaged }).timeout).toBe(DEFAULT_LAUNCH_TIMEOUT_MS);
    expect(DEFAULT_LAUNCH_TIMEOUT_MS).toBe(30_000);
    expect(desktopLaunchOptions({ target: unpackaged, timeout: 90_000 }).timeout).toBe(90_000);
  });

  it('does not alias the caller args array', () => {
    const args = ['--flag'];
    const opts = desktopLaunchOptions({ target: packaged, args });
    args.push('--mutated-after');
    expect(opts.args).toEqual(['--flag']);
  });
});

describe('desktopLaunchOptions keeps a packaged launch off the live update feed', () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it('points the updater of a packaged launch at the unreachable feed when nothing names one', () => {
    vi.stubEnv('OPENKNOWLEDGE_UPDATER_FEED_URL', undefined);
    expect(
      desktopLaunchOptions({ target: packaged, env: { HOME: '/tmp/home' } }).env
        ?.OPENKNOWLEDGE_UPDATER_FEED_URL,
    ).toBe(UNREACHABLE_UPDATE_FEED);
  });

  it('keeps a feed the parent env or the spec names on purpose', () => {
    vi.stubEnv('OPENKNOWLEDGE_UPDATER_FEED_URL', 'http://127.0.0.1:4100/parent/');
    expect(desktopLaunchOptions({ target: packaged }).env?.OPENKNOWLEDGE_UPDATER_FEED_URL).toBe(
      'http://127.0.0.1:4100/parent/',
    );
    expect(
      desktopLaunchOptions({
        target: packaged,
        env: { OPENKNOWLEDGE_UPDATER_FEED_URL: 'http://127.0.0.1:4200/mock/' },
      }).env?.OPENKNOWLEDGE_UPDATER_FEED_URL,
    ).toBe('http://127.0.0.1:4200/mock/');
  });
});

describe('desktopLaunchOptions gives every launch a Cloud origin', () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it('points a launch that names no Cloud origin at a closed local port, packaged or not', () => {
    vi.stubEnv('OK_CLOUD_ORIGIN', undefined);
    expect(desktopLaunchOptions({ target: unpackaged }).env?.OK_CLOUD_ORIGIN).toBe(
      UNREACHABLE_CLOUD_ORIGIN,
    );
    expect(desktopLaunchOptions({ target: packaged }).env?.OK_CLOUD_ORIGIN).toBe(
      UNREACHABLE_CLOUD_ORIGIN,
    );
  });

  it('treats a blank Cloud origin as none', () => {
    vi.stubEnv('OK_CLOUD_ORIGIN', '  ');
    expect(desktopLaunchOptions({ target: unpackaged }).env?.OK_CLOUD_ORIGIN).toBe(
      UNREACHABLE_CLOUD_ORIGIN,
    );
  });

  it('keeps a Cloud origin the parent env or the spec names', () => {
    vi.stubEnv('OK_CLOUD_ORIGIN', 'http://127.0.0.1:4300');
    expect(desktopLaunchOptions({ target: unpackaged }).env?.OK_CLOUD_ORIGIN).toBe(
      'http://127.0.0.1:4300',
    );
    expect(
      desktopLaunchOptions({
        target: unpackaged,
        env: { OK_CLOUD_ORIGIN: 'http://127.0.0.1:4400' },
      }).env?.OK_CLOUD_ORIGIN,
    ).toBe('http://127.0.0.1:4400');
  });
});

describe('desktopLaunchOptions starts a launch that can reach no Cloud with nobody signed in', () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it('seeds an empty sign-in list when the launch names no Cloud origin and no seed', () => {
    vi.stubEnv('OK_CLOUD_ORIGIN', undefined);
    vi.stubEnv(CLOUD_CREDENTIAL_SEED_ENV, undefined);
    expect(desktopLaunchOptions({ target: unpackaged }).env?.[CLOUD_CREDENTIAL_SEED_ENV]).toBe(
      NOBODY_SIGNED_IN_SEED,
    );
    expect(desktopLaunchOptions({ target: packaged }).env?.[CLOUD_CREDENTIAL_SEED_ENV]).toBe(
      NOBODY_SIGNED_IN_SEED,
    );
  });

  it('leaves the sign-in store alone when the launch names a Cloud origin', () => {
    vi.stubEnv(CLOUD_CREDENTIAL_SEED_ENV, undefined);
    vi.stubEnv('OK_CLOUD_ORIGIN', 'http://127.0.0.1:4300');
    expect(desktopLaunchOptions({ target: unpackaged }).env).not.toHaveProperty(
      CLOUD_CREDENTIAL_SEED_ENV,
    );
  });

  it('keeps a seed the parent env or the spec names', () => {
    vi.stubEnv('OK_CLOUD_ORIGIN', undefined);
    vi.stubEnv(CLOUD_CREDENTIAL_SEED_ENV, '[{"named":"parent"}]');
    expect(desktopLaunchOptions({ target: unpackaged }).env?.[CLOUD_CREDENTIAL_SEED_ENV]).toBe(
      '[{"named":"parent"}]',
    );
    expect(
      desktopLaunchOptions({
        target: unpackaged,
        env: { [CLOUD_CREDENTIAL_SEED_ENV]: '[{"named":"spec"}]' },
      }).env?.[CLOUD_CREDENTIAL_SEED_ENV],
    ).toBe('[{"named":"spec"}]');
  });

  it('is the seed the app reads as a sign-in store holding nobody, so it never lists the keychain', () => {
    expect(
      parseCloudCredentialSeed({
        OK_DESKTOP_E2E_SMOKE: '1',
        [CLOUD_CREDENTIAL_SEED_ENV]: NOBODY_SIGNED_IN_SEED,
      }),
    ).toEqual([]);
  });
});

describe('desktopLaunchOptions answers the first-run MCP consent when the launch arms the wiring', () => {
  const homes: string[] = [];

  function tempHome(): string {
    const home = mkdtempSync(join(tmpdir(), 'ok-launch-consent-'));
    homes.push(home);
    return home;
  }

  function markerIn(home: string, homeDir = '.openknowledge'): Record<string, unknown> | null {
    const path = join(home, homeDir, 'mcp-status.json');
    return existsSync(path)
      ? (JSON.parse(readFileSync(path, 'utf8')) as Record<string, unknown>)
      : null;
  }

  afterEach(() => {
    vi.unstubAllEnvs();
    for (const home of homes.splice(0)) rmSync(home, { recursive: true, force: true });
  });

  it('a forced unpackaged launch into a temp home starts with the consent answered', () => {
    const home = tempHome();
    desktopLaunchOptions({
      target: unpackaged,
      env: {
        HOME: home,
        USERPROFILE: home,
        OK_M6B_FORCE: '1',
        OK_DESKTOP_E2E_SMOKE: '1',
        OK_DESKTOP_VARIANT: 'stable',
      },
    });
    expect(markerIn(home)).toMatchObject({ configured: true });
  });

  it('a forced unpackaged Cloud launch answers the consent in the Cloud home the app reads', () => {
    const home = tempHome();
    desktopLaunchOptions({
      target: unpackaged,
      env: {
        HOME: home,
        USERPROFILE: home,
        OK_M6B_FORCE: '1',
        OK_DESKTOP_E2E_SMOKE: '1',
        OK_DESKTOP_VARIANT: 'cloud',
      },
    });
    expect(markerIn(home, '.openknowledge-cloud')).toMatchObject({ configured: true });
    expect(markerIn(home)).toBeNull();
  });

  it('a packaged launch into a temp home starts with the consent answered', () => {
    const home = tempHome();
    desktopLaunchOptions({ target: packaged, env: { HOME: home, USERPROFILE: home } });
    expect(markerIn(home)).toMatchObject({ configured: true });
  });

  it('a packaged launch given its home late is answered like one given it early', () => {
    const earlyHome = tempHome();
    const lateHome = tempHome();
    desktopLaunchOptions({
      target: packaged,
      env: { HOME: earlyHome, USERPROFILE: earlyHome },
    });
    const launch = desktopLaunchOptions({
      target: packaged,
    });

    desktopLaunchOptionsInHome(lateHome, launch);

    expect(markerIn(earlyHome)).toMatchObject({
      configured: true,
      editors: [],
      firstRunVersion: 2,
    });
    expect(markerIn(lateHome)).toMatchObject({
      configured: true,
      editors: [],
      firstRunVersion: 2,
    });
    expect(markerIn(lateHome, '.openknowledge-cloud')).toBeNull();
  });

  it('a forced unpackaged launch given its home late answers in the Cloud home', () => {
    const home = tempHome();
    const launch = desktopLaunchOptions({
      target: unpackaged,
      env: {
        OK_M6B_FORCE: '1',
        OK_DESKTOP_VARIANT: 'cloud',
        OK_DESKTOP_E2E_SMOKE: '1',
        OPENKNOWLEDGE_CHANNEL: '',
      },
    });

    desktopLaunchOptionsInHome(home, launch);

    expect(markerIn(home, '.openknowledge-cloud')).toMatchObject({ configured: true });
    expect(markerIn(home)).toBeNull();
  });

  it('an unpackaged launch that does not force the wiring leaves the home untouched', () => {
    const home = tempHome();
    desktopLaunchOptions({
      target: unpackaged,
      env: { HOME: home, USERPROFILE: home, OK_M6B_FORCE: '0' },
    });
    desktopLaunchOptions({ target: unpackaged, env: { HOME: home, USERPROFILE: home } });
    expect(markerIn(home)).toBeNull();
  });

  it('an unarmed launch given its home late leaves the home untouched', () => {
    const home = tempHome();
    vi.stubEnv(OK_TEST_STATE_ROOT_ENV, undefined);
    const launch = desktopLaunchOptions({
      target: unpackaged,
      env: { HOME: undefined, OK_M6B_FORCE: '0' },
      platform: 'darwin',
    });

    const prepared = desktopLaunchOptionsInHome(home, launch);

    expect(prepared.env?.HOME).toBe(home);
    expect(prepared.env).not.toHaveProperty(OK_TEST_STATE_ROOT_ENV);
    expect(readdirSync(home)).toEqual([]);
  });

  it('a spec that owns the marker gets no seeded consent', () => {
    const home = tempHome();
    desktopLaunchOptions({
      target: unpackaged,
      env: { HOME: home, USERPROFILE: home, OK_M6B_FORCE: '1' },
      mcpConsentMarker: 'spec-owned',
    });
    desktopLaunchOptions({
      target: packaged,
      env: { HOME: home, USERPROFILE: home },
      mcpConsentMarker: 'spec-owned',
    });
    expect(markerIn(home)).toBeNull();
  });

  it('a spec-owned launch given its home late gets no seeded consent', () => {
    const home = tempHome();
    const launch = desktopLaunchOptions({ target: packaged, mcpConsentMarker: 'spec-owned' });

    desktopLaunchOptionsInHome(home, launch);

    expect(markerIn(home)).toBeNull();
  });

  it('a marker the spec already wrote is kept byte for byte', () => {
    const home = tempHome();
    mkdirSync(join(home, '.openknowledge'), { recursive: true });
    const skipped = JSON.stringify({ configured: false, skippedAt: '2026-01-01T00:00:00.000Z' });
    writeFileSync(join(home, '.openknowledge', 'mcp-status.json'), skipped);
    desktopLaunchOptions({
      target: unpackaged,
      env: { HOME: home, USERPROFILE: home, OK_M6B_FORCE: '1' },
    });
    expect(readFileSync(join(home, '.openknowledge', 'mcp-status.json'), 'utf8')).toBe(skipped);
  });

  it('a launch given its home late keeps an existing marker byte for byte', () => {
    const home = tempHome();
    mkdirSync(join(home, '.openknowledge'), { recursive: true });
    const skipped = JSON.stringify({ configured: false, skippedAt: '2026-01-01T00:00:00.000Z' });
    writeFileSync(join(home, '.openknowledge', 'mcp-status.json'), skipped);

    desktopLaunchOptionsInHome(home, desktopLaunchOptions({ target: packaged }));

    expect(readFileSync(join(home, '.openknowledge', 'mcp-status.json'), 'utf8')).toBe(skipped);
  });

  it("never writes into the user's own home or a home the spec did not create", () => {
    const ownHome = tempHome();
    vi.stubEnv('HOME', ownHome);
    vi.stubEnv('USERPROFILE', ownHome);
    desktopLaunchOptions({ target: unpackaged, env: { OK_M6B_FORCE: '1' } });
    desktopLaunchOptions({ target: packaged, env: { HOME: ownHome, USERPROFILE: ownHome } });
    const missingHome = join(tempHome(), 'not-created');
    desktopLaunchOptions({
      target: unpackaged,
      env: { HOME: missingHome, USERPROFILE: missingHome, OK_M6B_FORCE: '1' },
    });
    expect({ ownHome: markerIn(ownHome), missingHomeExists: existsSync(missingHome) }).toEqual({
      ownHome: null,
      missingHomeExists: false,
    });
  });

  it("a late home never writes into the runner's own home or creates a missing home", () => {
    const ownHome = tempHome();
    vi.stubEnv('HOME', ownHome);
    vi.stubEnv('USERPROFILE', ownHome);
    const launch = desktopLaunchOptions({ target: packaged });
    const missingHome = join(tempHome(), 'not-created');

    desktopLaunchOptionsInHome(ownHome, launch);
    desktopLaunchOptionsInHome(missingHome, launch);

    expect(readdirSync(ownHome)).toEqual([]);
    expect(existsSync(missingHome)).toBe(false);
  });

  it('plain launch options still receive a late home without acquiring consent seeding', () => {
    const home = tempHome();
    const launch = { args: ['app'], env: { OK_M6B_FORCE: '1', LANG: 'en_US.UTF-8' } };

    const prepared = desktopLaunchOptionsInHome(home, launch);

    expect(prepared.args).toEqual(['app']);
    expect(prepared.env).toMatchObject({ HOME: home, OK_M6B_FORCE: '1', LANG: 'en_US.UTF-8' });
    expect(
      isDeepStrictEqual(prepared.env, { ...process.env, ...launch.env, ...homeEnv(home) }),
    ).toBe(true);
    expect(readdirSync(home)).toEqual([]);
  });
});

describe('desktopLaunchOptions puts a sandboxed launch inside a test sandbox', () => {
  const homes: string[] = [];

  function tempHome(): string {
    const home = mkdtempSync(join(tmpdir(), 'ok-launch-sandbox-'));
    homes.push(home);
    return home;
  }

  function brainIn(home: string): string {
    const brain = join(home, 'project');
    mkdirSync(brain, { recursive: true });
    return brain;
  }

  afterEach(() => {
    vi.unstubAllEnvs();
    for (const home of homes.splice(0)) rmSync(home, { recursive: true, force: true });
  });

  it('a sandboxed launch into a temp home keeps a brain in that home inside the sandbox', () => {
    const home = tempHome();
    const launched = desktopLaunchOptions({
      target: packaged,
      env: { HOME: home, USERPROFILE: home },
      localHostSandbox: true,
    });
    const stateRoot = launched.env?.[OK_TEST_STATE_ROOT_ENV];
    expect(stateRoot).toBe(sandboxStateRoot(home));
    expect(existsSync(join(home, LOCAL_HOST_SANDBOX_MARKER))).toBe(true);
    expect(existsSync(sandboxStateRoot(home))).toBe(true);
    expect(isInsideLocalHostSandbox(stateRoot ?? '', brainIn(home))).toBe(true);
  });

  it('a sandboxed launch given its home late keeps a brain in that home inside the sandbox', () => {
    const home = tempHome();
    const launch = desktopLaunchOptions({
      target: unpackaged,
      env: {
        HOME: undefined,
        OK_M6B_FORCE: '0',
        [OK_TEST_STATE_ROOT_ENV]: join(tempHome(), 'custom-state'),
      },
      localHostSandbox: true,
      platform: 'darwin',
    });

    const prepared = desktopLaunchOptionsInHome(home, launch);

    const stateRoot = join(home, 'state');
    expect(prepared.env?.[OK_TEST_STATE_ROOT_ENV]).toBe(stateRoot);
    expect(statSync(stateRoot, { throwIfNoEntry: false })?.isDirectory()).toBe(true);
    expect(existsSync(join(home, LOCAL_HOST_SANDBOX_MARKER))).toBe(true);
    expect(isInsideLocalHostSandbox(stateRoot, brainIn(home))).toBe(true);
  });

  it('the sandbox covers only the launch home, so a brain outside it is outside the sandbox', () => {
    const home = tempHome();
    const launched = desktopLaunchOptions({
      target: unpackaged,
      env: { HOME: home, USERPROFILE: home },
      localHostSandbox: true,
    });
    const outside = brainIn(tempHome());
    expect(isInsideLocalHostSandbox(launched.env?.[OK_TEST_STATE_ROOT_ENV] ?? '', outside)).toBe(
      false,
    );
  });

  it('a launch that asks for no sandbox plants nothing and passes no state root', () => {
    const home = tempHome();
    vi.stubEnv(OK_TEST_STATE_ROOT_ENV, '');
    const launched = desktopLaunchOptions({
      target: packaged,
      env: { HOME: home, USERPROFILE: home },
    });
    expect(launched.env?.[OK_TEST_STATE_ROOT_ENV] ?? '').toBe('');
    expect(existsSync(join(home, LOCAL_HOST_SANDBOX_MARKER))).toBe(false);
    expect(existsSync(sandboxStateRoot(home))).toBe(false);
    expect(readdirSync(home).filter((name) => name !== '.openknowledge')).toEqual(
      process.platform === 'win32' ? ['AppData'] : [],
    );
    if (process.platform === 'win32') {
      expect(readdirSync(join(home, 'AppData')).sort()).toEqual(['Local', 'Roaming']);
      expect(readdirSync(join(home, 'AppData', 'Local'))).toEqual([]);
      expect(readdirSync(join(home, 'AppData', 'Roaming'))).toEqual([]);
    }
  });

  it("never plants the marker in the user's own home or a home the spec did not create", () => {
    const ownHome = tempHome();
    vi.stubEnv('HOME', ownHome);
    vi.stubEnv('USERPROFILE', ownHome);
    const missingHome = join(tempHome(), 'not-created');
    const fromOwnHome = localHostSandboxEnv({ HOME: ownHome, USERPROFILE: ownHome });
    const fromMissingHome = localHostSandboxEnv({ HOME: missingHome, USERPROFILE: missingHome });
    expect({
      fromOwnHome,
      fromMissingHome,
      ownHomeMarked: existsSync(join(ownHome, LOCAL_HOST_SANDBOX_MARKER)),
      missingHomeExists: existsSync(missingHome),
    }).toEqual({
      fromOwnHome: {},
      fromMissingHome: {},
      ownHomeMarked: false,
      missingHomeExists: false,
    });
  });

  it("a sandboxed launch given the runner's own home or a missing home late leaves it alone", () => {
    const ownHome = tempHome();
    vi.stubEnv('HOME', ownHome);
    vi.stubEnv('USERPROFILE', ownHome);
    vi.stubEnv(OK_TEST_STATE_ROOT_ENV, undefined);
    expect(homedir()).toBe(ownHome);
    const missingHome = join(tempHome(), 'not-created');
    const launch = desktopLaunchOptions({
      target: unpackaged,
      env: { HOME: undefined, OK_M6B_FORCE: '0' },
      localHostSandbox: true,
      platform: 'darwin',
    });

    for (const home of [ownHome, missingHome]) {
      const prepared = desktopLaunchOptionsInHome(home, launch);
      expect(prepared.env?.HOME).toBe(home);
      expect(prepared.env).not.toHaveProperty(OK_TEST_STATE_ROOT_ENV);
    }
    expect(readdirSync(ownHome)).toEqual([]);
    expect(existsSync(missingHome)).toBe(false);
  });
});

describe('desktopLaunchOptions gives a Linux launch its config, data and cache folders inside its home', () => {
  const homes: string[] = [];

  function tempHome(): string {
    const home = mkdtempSync(join(tmpdir(), 'ok-launch-profile-'));
    homes.push(home);
    return home;
  }

  const runnerFolders = {
    XDG_CONFIG_HOME: '/runner/.config',
    XDG_DATA_HOME: '/runner/.local/share',
    XDG_CACHE_HOME: '/runner/.cache',
  };

  const folders = (env: NodeJS.ProcessEnv | undefined) => ({
    XDG_CONFIG_HOME: env?.XDG_CONFIG_HOME,
    XDG_DATA_HOME: env?.XDG_DATA_HOME,
    XDG_CACHE_HOME: env?.XDG_CACHE_HOME,
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    for (const home of homes.splice(0)) rmSync(home, { recursive: true, force: true });
  });

  it("a Linux launch into a temp home keeps its folders there, over the runner's own", () => {
    for (const [name, value] of Object.entries(runnerFolders)) vi.stubEnv(name, value);
    const home = tempHome();
    const inside = {
      XDG_CONFIG_HOME: join(home, '.config'),
      XDG_DATA_HOME: join(home, '.local', 'share'),
      XDG_CACHE_HOME: join(home, '.cache'),
    };
    for (const env of [{ HOME: home }, { ...process.env, HOME: home }]) {
      expect(
        folders(desktopLaunchOptions({ target: packaged, env, platform: 'linux' }).env),
      ).toEqual(inside);
    }
  });

  it("a Linux launch given its home late uses it over the runner's and the spec's folders", () => {
    for (const [name, value] of Object.entries(runnerFolders)) vi.stubEnv(name, value);
    const home = tempHome();
    const configDir = join(tempHome(), 'custom-config');
    const launch = desktopLaunchOptions({
      target: packaged,
      env: { HOME: undefined, XDG_CONFIG_HOME: configDir },
      platform: 'linux',
    });
    expect(folders(launch.env)).toEqual({ ...runnerFolders, XDG_CONFIG_HOME: configDir });

    const prepared = desktopLaunchOptionsInHome(home, launch);

    expect(folders(prepared.env)).toEqual({
      XDG_CONFIG_HOME: join(home, '.config'),
      XDG_DATA_HOME: join(home, '.local', 'share'),
      XDG_CACHE_HOME: join(home, '.cache'),
    });
  });

  it("a launch on another platform keeps the data and cache folders it was given, and one into the user's own home or into a home the spec did not create keeps all of them", () => {
    for (const [name, value] of Object.entries(runnerFolders)) vi.stubEnv(name, value);
    const home = tempHome();
    expect(
      folders(
        desktopLaunchOptions({
          target: packaged,
          env: { HOME: home, USERPROFILE: home },
          platform: 'darwin',
        }).env,
      ),
    ).toEqual({ ...runnerFolders, XDG_CONFIG_HOME: join(home, '.config') });
    vi.stubEnv('HOME', home);
    vi.stubEnv('USERPROFILE', home);
    expect(
      folders(desktopLaunchOptions({ target: packaged, env: {}, platform: 'linux' }).env),
    ).toEqual(runnerFolders);
    const missingHome = join(tempHome(), 'not-created');
    expect(
      folders(
        desktopLaunchOptions({
          target: packaged,
          env: { HOME: missingHome, USERPROFILE: missingHome },
          platform: 'linux',
        }).env,
      ),
    ).toEqual(runnerFolders);
  });

  it("a Linux launch given the runner's own home or a missing home late keeps its profile values", () => {
    for (const [name, value] of Object.entries(runnerFolders)) vi.stubEnv(name, value);
    const ownHome = tempHome();
    vi.stubEnv('HOME', ownHome);
    vi.stubEnv('USERPROFILE', ownHome);
    expect(homedir()).toBe(ownHome);
    const missingHome = join(tempHome(), 'not-created');
    const launch = desktopLaunchOptions({
      target: unpackaged,
      env: { HOME: undefined, OK_M6B_FORCE: '0' },
      platform: 'linux',
    });

    for (const home of [ownHome, missingHome]) {
      const prepared = desktopLaunchOptionsInHome(home, launch);
      expect(prepared.env?.HOME).toBe(home);
      expect(folders(prepared.env)).toEqual(runnerFolders);
    }
  });
});

describe('desktopLaunchOptions gives a Windows launch home the folders of a Windows profile', () => {
  const homes: string[] = [];

  function tempHome(): string {
    const home = mkdtempSync(join(tmpdir(), 'ok-launch-profile-'));
    homes.push(home);
    return home;
  }

  const appData = (home: string) =>
    ['Roaming', 'Local'].map((dir) => existsSync(join(home, 'AppData', dir)));

  afterEach(() => {
    vi.unstubAllEnvs();
    for (const home of homes.splice(0)) rmSync(home, { recursive: true, force: true });
  });

  it('a Windows launch into a temp home finds AppData\\Roaming and AppData\\Local there', () => {
    const home = tempHome();
    desktopLaunchOptions({
      target: packaged,
      env: { HOME: home, USERPROFILE: home },
      platform: 'win32',
    });
    expect(appData(home)).toEqual([true, true]);
  });

  it('a Windows launch given its home late creates AppData\\Roaming and AppData\\Local there', () => {
    const home = tempHome();
    const launch = desktopLaunchOptions({
      target: packaged,
      env: { HOME: undefined, USERPROFILE: undefined },
      platform: 'win32',
    });

    const prepared = desktopLaunchOptionsInHome(home, launch);

    expect(prepared.env?.HOME).toBe(home);
    expect(
      ['Roaming', 'Local'].map((dir) =>
        statSync(join(home, 'AppData', dir), { throwIfNoEntry: false })?.isDirectory(),
      ),
    ).toEqual([true, true]);
  });

  it('a launch on another platform leaves the temp home without them', () => {
    const home = tempHome();
    desktopLaunchOptions({
      target: packaged,
      env: { HOME: home, USERPROFILE: home },
      platform: 'linux',
    });
    expect(appData(home)).toEqual([false, false]);
  });

  it("a Windows launch never writes into the user's own profile or a home the spec did not create", () => {
    const ownHome = tempHome();
    vi.stubEnv('HOME', ownHome);
    vi.stubEnv('USERPROFILE', ownHome);
    desktopLaunchOptions({ target: packaged, env: {}, platform: 'win32' });
    const missingHome = join(tempHome(), 'not-created');
    desktopLaunchOptions({
      target: packaged,
      env: { HOME: missingHome, USERPROFILE: missingHome },
      platform: 'win32',
    });
    expect({ ownHome: appData(ownHome), missingHomeExists: existsSync(missingHome) }).toEqual({
      ownHome: [false, false],
      missingHomeExists: false,
    });
  });

  it("a Windows launch given the runner's own home or a missing home late leaves it alone", () => {
    const ownHome = tempHome();
    vi.stubEnv('HOME', ownHome);
    vi.stubEnv('USERPROFILE', ownHome);
    expect(homedir()).toBe(ownHome);
    const missingHome = join(tempHome(), 'not-created');
    const launch = desktopLaunchOptions({
      target: unpackaged,
      env: { HOME: undefined, USERPROFILE: undefined, OK_M6B_FORCE: '0' },
      platform: 'win32',
    });

    for (const home of [ownHome, missingHome]) {
      expect(desktopLaunchOptionsInHome(home, launch).env?.HOME).toBe(home);
    }
    expect(readdirSync(ownHome)).toEqual([]);
    expect(existsSync(missingHome)).toBe(false);
  });
});

describe('desktopLaunchOptions keeps agent tool homes inside a temp home', () => {
  const homes: string[] = [];

  function tempHome(): string {
    const home = mkdtempSync(join(tmpdir(), 'ok-launch-tool-homes-'));
    homes.push(home);
    return home;
  }

  const shellToolHomes = {
    CODEX_HOME: '/shell/.codex',
    COPILOT_HOME: '/shell/.copilot',
    PI_CODING_AGENT_DIR: '/shell/.pi/agent',
    XDG_CONFIG_HOME: '/shell/.config',
  };

  const toolHomes = (env: NodeJS.ProcessEnv | undefined) => ({
    CODEX_HOME: env?.CODEX_HOME,
    COPILOT_HOME: env?.COPILOT_HOME,
    PI_CODING_AGENT_DIR: env?.PI_CODING_AGENT_DIR,
    XDG_CONFIG_HOME: env?.XDG_CONFIG_HOME,
  });

  const homeToolFolders = (home: string) => ({
    CODEX_HOME: join(home, '.codex'),
    COPILOT_HOME: join(home, '.copilot'),
    PI_CODING_AGENT_DIR: join(home, '.pi', 'agent'),
    XDG_CONFIG_HOME: join(home, '.config'),
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    for (const home of homes.splice(0)) rmSync(home, { recursive: true, force: true });
  });

  it.each(['darwin', 'linux', 'win32'] as const)(
    "a %s launch into a temp home uses that home's tool folders over the shell's",
    (platform) => {
      for (const [name, value] of Object.entries(shellToolHomes)) vi.stubEnv(name, value);
      const home = tempHome();
      expect(
        toolHomes(
          desktopLaunchOptions({
            target: packaged,
            env: { HOME: home, USERPROFILE: home },
            platform,
          }).env,
        ),
      ).toEqual(homeToolFolders(home));
    },
  );

  it.each(['darwin', 'linux'] as const)(
    "a %s launch given its temp home late uses that home's tool folders over the shell's",
    (platform) => {
      for (const [name, value] of Object.entries(shellToolHomes)) vi.stubEnv(name, value);
      const home = tempHome();
      const launch = desktopLaunchOptions({ target: packaged, platform });
      expect(toolHomes(desktopLaunchOptionsInHome(home, launch).env)).toEqual(
        homeToolFolders(home),
      );
    },
  );

  it("a launch handed a copy of the shell's environment still uses the temp home's tool folders", () => {
    for (const [name, value] of Object.entries(shellToolHomes)) vi.stubEnv(name, value);
    const home = tempHome();
    const env = desktopLaunchOptions({
      target: packaged,
      env: { ...process.env, HOME: home, USERPROFILE: home },
      platform: 'darwin',
    }).env;
    expect(toolHomes(env)).toEqual(homeToolFolders(home));
  });

  it("a spec's own tool folder wins over the temp home's", () => {
    for (const [name, value] of Object.entries(shellToolHomes)) vi.stubEnv(name, value);
    const home = tempHome();
    const codexHome = join(tempHome(), 'custom-codex');
    const env = desktopLaunchOptions({
      target: packaged,
      env: { HOME: home, CODEX_HOME: codexHome },
      platform: 'darwin',
    }).env;
    expect(toolHomes(env)).toEqual({ ...homeToolFolders(home), CODEX_HOME: codexHome });
  });

  it("a spec's own tool folder wins over a temp home given late", () => {
    for (const [name, value] of Object.entries(shellToolHomes)) vi.stubEnv(name, value);
    const home = tempHome();
    const codexHome = join(tempHome(), 'custom-codex');
    const launch = desktopLaunchOptions({
      target: packaged,
      env: { CODEX_HOME: codexHome },
      platform: 'darwin',
    });
    expect(toolHomes(desktopLaunchOptionsInHome(home, launch).env)).toEqual({
      ...homeToolFolders(home),
      CODEX_HOME: codexHome,
    });
  });
});
