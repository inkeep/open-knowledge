import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir, userInfo } from 'node:os';
import { dirname, join, relative, resolve } from 'node:path';
import { afterEach, describe, expect, test, vi } from 'vitest';
import {
  initializeLocalDesktopDev,
  initializeOssCheckout,
  localDesktopIsolation,
} from './local-dev.ts';

const roots: string[] = [];
function fixture() {
  const profile = realpathSync(mkdtempSync(join(tmpdir(), 'ok-desktop-dev-')));
  roots.push(profile);
  const env: NodeJS.ProcessEnv = {
    OK_LOCAL_DEV_PROFILE: profile,
    HOME: join(profile, 'home'),
    OK_CLOUD_ORIGIN: 'http://worktree.localtest.me:8789',
    OK_M6B_FORCE: '1',
    OK_UPDATER_FORCE_DEV: '1',
    OPENKNOWLEDGE_UPDATER_FEED_URL: 'http://localhost:9999',
  };
  return { profile, env, app: { isPackaged: false, setPath: vi.fn() } };
}
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

describe('local desktop bootstrap', () => {
  test('self serve has an Electron profile of its own and requires the checkout CLI', () => {
    const { app, profile } = fixture();
    const root = join(profile, 'checkout');
    const main = join(root, 'packages', 'desktop', 'out', 'main');
    const checkout = join(root, 'packages', 'cli');
    const paths = new Map<string, string>();
    const desktop = {
      ...app,
      getPath: () => profile,
      setPath: (key: string, value: string) => paths.set(key, value),
    };
    expect(initializeOssCheckout(desktop, main)).toMatch(/CLI/);
    expect(paths.size).toBe(0);
    for (const filename of ['dist/cli.mjs', 'project/openknowledge.mjs']) {
      const path = join(checkout, filename);
      mkdirSync(dirname(path), { recursive: true });
      writeFileSync(path, '');
    }
    expect(initializeOssCheckout(desktop, main)).toBeUndefined();
    expect(paths.get('userData')).toContain('OpenKnowledge-OSS');
    expect(paths.get('sessionData')).toContain('OpenKnowledge-OSS');
    expect(paths.has('home')).toBe(false);
    expect(paths.has('appData')).toBe(false);
  });

  test('OSS can use an explicit local dev profile without a Cloud origin', () => {
    const { app, profile, env } = fixture();
    delete env.OK_CLOUD_ORIGIN;
    expect(initializeLocalDesktopDev(app, 'oss', env)).toBeUndefined();
    expect(app.setPath).toHaveBeenCalledWith('userData', join(profile, 'oss', 'OpenKnowledge-OSS'));
    expect(initializeLocalDesktopDev(app, 'cloud', env)).toMatch(/OK_CLOUD_ORIGIN/);
  });

  test('isolates Electron storage and disables system integration and update overrides', () => {
    const { profile, env, app } = fixture();
    expect(initializeLocalDesktopDev(app, 'cloud', env)).toBeUndefined();
    expect(app.setPath).toHaveBeenCalledWith('appData', join(profile, 'appData'));
    for (const path of ['sessionData', 'logs', 'crashDumps'])
      expect(app.setPath).toHaveBeenCalledWith(path, join(profile, 'cloud', path));
    expect(app.setPath).toHaveBeenCalledWith(
      'userData',
      join(profile, 'cloud', 'OpenKnowledge Cloud (worktree)'),
    );
    expect(app.setPath).toHaveBeenCalledWith('home', join(profile, 'home'));
    expect(env.OPENKNOWLEDGE_RECLAIM_DISABLE).toBe('1');
    expect(env.OK_M6B_FORCE).toBeUndefined();
    expect(env.OK_UPDATER_FORCE_DEV).toBeUndefined();
    expect(env.OPENKNOWLEDGE_UPDATER_FEED_URL).toBeUndefined();
  });

  test('gives each variant its own Electron state, lock and dumps beside one shared home', () => {
    const { profile, env } = fixture();
    const pathsFor = (variant: 'stable' | 'cloud') => {
      const paths = new Map<string, string>();
      const app = {
        isPackaged: false,
        setPath: (name: string, path: string) => paths.set(name, path),
      };
      expect(initializeLocalDesktopDev(app, variant, { ...env })).toBeUndefined();
      return paths;
    };
    const stable = pathsFor('stable');
    const cloud = pathsFor('cloud');
    expect(stable.get('home')).toBe(join(profile, 'home'));
    expect(cloud.get('home')).toBe(stable.get('home'));
    expect(cloud.get('appData')).toBe(stable.get('appData'));
    for (const path of ['userData', 'sessionData', 'logs', 'crashDumps'])
      expect({ path, stable: stable.get(path) }).not.toEqual({ path, stable: cloud.get(path) });
    expect(stable.get('userData')).toBe(join(profile, 'stable', 'OpenKnowledge (worktree)'));
    expect(cloud.get('userData')).toBe(join(profile, 'cloud', 'OpenKnowledge Cloud (worktree)'));
  });

  test.each(['stable', 'beta', 'cloud'] as const)(
    'the %s app reads none of the Electron state an earlier launcher left in the profile',
    (variant) => {
      const { profile, env } = fixture();
      const legacy = ['OpenKnowledge (worktree)', 'sessionData', 'logs', 'crashDumps'].map((name) =>
        join(profile, name),
      );
      for (const folder of legacy) mkdirSync(folder);
      writeFileSync(join(legacy[0], 'state.json'), '{"savedWindows":[]}');
      const paths = new Map<string, string>();
      const app = {
        isPackaged: false,
        setPath: (name: string, path: string) => paths.set(name, path),
      };
      expect(initializeLocalDesktopDev(app, variant, env)).toBeUndefined();
      const reused = ['userData', 'sessionData', 'logs', 'crashDumps'].flatMap((name) => {
        const path = paths.get(name) ?? '';
        return legacy
          .filter((folder) => !relative(folder, path).startsWith('..'))
          .map((folder) => `${name} -> ${folder}`);
      });
      expect(paths.get('userData')).toBeDefined();
      expect(reused).toEqual([]);
    },
  );

  test.each(['stable', 'beta', 'cloud'] as const)(
    'accepts the unpackaged %s development app',
    (variant) => {
      const { profile, env, app } = fixture();
      expect(initializeLocalDesktopDev(app, variant, env)).toBeUndefined();
      expect(app.setPath).toHaveBeenCalledWith('home', join(profile, 'home'));
    },
  );

  test.each(['stable', 'cloud'] as const)(
    'refuses the packaged %s app before storage relocation',
    (variant) => {
      const { env, app } = fixture();
      app.isPackaged = true;
      expect(initializeLocalDesktopDev(app, variant, env)).toContain(`packaged ${variant} app`);
      expect(app.setPath).not.toHaveBeenCalled();
    },
  );

  test('leaves normal launches untouched', () => {
    const app = { isPackaged: true, setPath: vi.fn() };
    const env = { HOME: '/home/user', OK_UPDATER_FORCE_DEV: '1' };
    expect(initializeLocalDesktopDev(app, 'stable', env)).toBeUndefined();
    expect(app.setPath).not.toHaveBeenCalled();
    expect(env).toEqual({ HOME: '/home/user', OK_UPDATER_FORCE_DEV: '1' });
    expect(localDesktopIsolation(env)).toEqual({ isolated: false });
  });

  const dedicated = 'OK_LOCAL_DEV_PROFILE must be a dedicated absolute directory';
  test.each([
    { override: { HOME: '/home/user' }, message: 'HOME must be' },
    {
      override: {
        OK_LOCAL_DEV_PROFILE: '/',
        HOME: join(resolve('/'), 'home'),
        OK_CLOUD_ORIGIN: '',
      },
      message: dedicated,
    },
    {
      override: {
        OK_LOCAL_DEV_PROFILE: 'relative',
        HOME: join(resolve('relative'), 'home'),
        OK_CLOUD_ORIGIN: '',
      },
      message: dedicated,
    },
    {
      override: {
        OK_LOCAL_DEV_PROFILE: userInfo().homedir,
        HOME: join(userInfo().homedir, 'home'),
        OK_CLOUD_ORIGIN: '',
      },
      message: dedicated,
    },
    { override: { OK_CLOUD_ORIGIN: 'https://cloud.openknowledge.ai' }, message: 'OK_CLOUD_ORIGIN' },
    { override: { OK_CLOUD_ORIGIN: 'http://localhost:8789/path' }, message: 'OK_CLOUD_ORIGIN' },
  ])('refuses invalid configuration before storage relocation: %j', ({ override, message }) => {
    const { env, app } = fixture();
    Object.assign(env, override);
    expect(initializeLocalDesktopDev(app, 'cloud', env)).toContain(message);
    expect(app.setPath).not.toHaveBeenCalled();
  });

  test('names the observed value when it refuses', () => {
    const { env, app } = fixture();
    env.OK_CLOUD_ORIGIN = 'https://cloud.openknowledge.ai';
    expect(initializeLocalDesktopDev(app, 'cloud', env)).toContain(
      '"https://cloud.openknowledge.ai"',
    );
  });

  test('refuses a home symlink to another profile', () => {
    const first = fixture();
    const second = fixture();
    symlinkSync(second.profile, join(first.profile, 'home'), 'dir');
    expect(initializeLocalDesktopDev(first.app, 'cloud', first.env)).toContain('symbolic links');
    expect(first.app.setPath).not.toHaveBeenCalled();
  });
});

test.each([
  'appData',
  'cloud',
  'cloud/OpenKnowledge Cloud (worktree)',
  'cloud/sessionData',
  'cloud/logs',
  'cloud/crashDumps',
])('refuses a linked %s before registering any Electron storage paths', (path) => {
  const first = fixture();
  const second = fixture();
  mkdirSync(dirname(join(first.profile, path)), { recursive: true });
  symlinkSync(second.profile, join(first.profile, path), 'dir');
  expect(initializeLocalDesktopDev(first.app, 'cloud', first.env)).toContain(
    'must not traverse symbolic links',
  );
  expect(first.app.setPath).not.toHaveBeenCalled();
});
