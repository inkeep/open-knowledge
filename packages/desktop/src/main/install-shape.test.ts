import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, test } from 'vitest';
import { wrapperPathInBundle } from './bundle-paths.ts';
import {
  agentConnectionsAvailability,
  appImagePathForExecutable,
  classifyInstallShape,
} from './install-shape.ts';

const installedLinuxExecutable = '/opt/OpenKnowledge Cloud/openknowledge-cloud';

describe('classifyInstallShape', () => {
  test('darwin bundle → mac-bundle with Contents/Resources wrapper', () => {
    const shape = classifyInstallShape(
      'darwin',
      '/Applications/OpenKnowledge.app/Contents/MacOS/OpenKnowledge',
      {},
    );
    expect(shape).toEqual({
      kind: 'mac-bundle',
      wrapperPath: '/Applications/OpenKnowledge.app/Contents/Resources/cli/bin/ok.sh',
    });
  });

  test('darwin non-bundle executable is unsupported', () => {
    expect(classifyInstallShape('darwin', '/usr/local/bin/electron', {})).toEqual({
      kind: 'unsupported',
    });
  });

  test('win32 NSIS layout → resources\\cli\\bin\\openknowledge.cmd', () => {
    const shape = classifyInstallShape(
      'win32',
      'C:\\Users\\u\\AppData\\Local\\Programs\\OpenKnowledge\\OpenKnowledge.exe',
      {},
    );
    expect(shape).toEqual({
      kind: 'windows',
      installRoot: 'C:\\Users\\u\\AppData\\Local\\Programs\\OpenKnowledge',
      wrapperPath:
        'C:\\Users\\u\\AppData\\Local\\Programs\\OpenKnowledge\\resources\\cli\\bin\\openknowledge.cmd',
    });
  });

  test('win32 non-exe is unsupported', () => {
    expect(classifyInstallShape('win32', 'C:\\weird\\electron', {})).toEqual({
      kind: 'unsupported',
    });
  });

  test('linux deb layout → resources/cli/bin/ok.sh', () => {
    const shape = classifyInstallShape('linux', installedLinuxExecutable, {});
    expect(shape).toEqual({
      kind: 'linux',
      installRoot: '/opt/OpenKnowledge Cloud',
      wrapperPath: '/opt/OpenKnowledge Cloud/resources/cli/bin/ok.sh',
    });
  });

  test.each([
    ['marker', { APPIMAGE: '/home/u/Other.AppImage' }],
    ['marker and AppDir', { APPIMAGE: '/home/u/Other.AppImage', APPDIR: '/tmp/.mount_OtherXYZ' }],
  ])('keeps the installed Linux identity with a foreign AppImage %s', (_case, env) => {
    expect(classifyInstallShape('linux', installedLinuxExecutable, env)).toEqual({
      kind: 'linux',
      installRoot: '/opt/OpenKnowledge Cloud',
      wrapperPath: '/opt/OpenKnowledge Cloud/resources/cli/bin/ok.sh',
    });
    expect(agentConnectionsAvailability(true, 'linux', installedLinuxExecutable, env)).toEqual({
      available: true,
      devBuild: false,
    });
  });

  test('linux AppImage launch declines persistent integrations', () => {
    const shape = classifyInstallShape('linux', '/tmp/.mount_OpenKnXYZ/openknowledge', {
      APPIMAGE: '/home/u/OpenKnowledge-x86_64.AppImage',
      APPDIR: '/tmp/.mount_OpenKnXYZ',
    });
    expect(shape).toEqual({ kind: 'appimage' });
  });

  describe.skipIf(process.platform === 'win32')(
    'with an AppDir reached through a directory alias',
    () => {
      let root: string;
      let mountDir: string;
      let mountedExecutable: string;
      const appImage = '/home/u/OpenKnowledge-x86_64.AppImage';

      beforeEach(() => {
        root = realpathSync(mkdtempSync(join(tmpdir(), 'ok-appdir-alias-')));
        mountDir = join(root, 'mount');
        mkdirSync(mountDir);
        mkdirSync(join(root, 'sibling'));
        symlinkSync(mountDir, join(root, 'alias'));
        mountedExecutable = join(mountDir, 'openknowledge');
      });

      afterEach(() => {
        rmSync(root, { recursive: true, force: true });
      });

      test('an alias of the running mount classifies as the AppImage', () => {
        const env = { APPIMAGE: appImage, APPDIR: join(root, 'alias') };
        expect(classifyInstallShape('linux', mountedExecutable, env)).toEqual({ kind: 'appimage' });
        expect(appImagePathForExecutable(mountedExecutable, env)).toBe(appImage);
      });

      test('an unrelated existing directory keeps the installed Linux identity', () => {
        const env = { APPIMAGE: appImage, APPDIR: join(root, 'sibling') };
        expect(classifyInstallShape('linux', mountedExecutable, env)).toEqual({
          kind: 'linux',
          installRoot: mountDir,
          wrapperPath: join(mountDir, 'resources', 'cli', 'bin', 'ok.sh'),
        });
        expect(appImagePathForExecutable(mountedExecutable, env)).toBeUndefined();
      });
    },
  );

  test('unknown platform is unsupported', () => {
    expect(classifyInstallShape('freebsd', '/opt/ok/ok', {})).toEqual({ kind: 'unsupported' });
  });
});

describe('wrapperPathInBundle per-platform layouts', () => {
  test('darwin default stays byte-identical to the historical mapping', () => {
    expect(
      wrapperPathInBundle('/Applications/OpenKnowledge.app/Contents/MacOS/OpenKnowledge', 'darwin'),
    ).toBe('/Applications/OpenKnowledge.app/Contents/Resources/cli/bin/ok.sh');
  });

  test('win32 maps beside the exe under resources\\', () => {
    expect(wrapperPathInBundle('C:\\Programs\\OpenKnowledge\\OpenKnowledge.exe', 'win32')).toBe(
      'C:\\Programs\\OpenKnowledge\\resources\\cli\\bin\\openknowledge.cmd',
    );
  });

  test('linux maps beside the executable under resources/', () => {
    expect(wrapperPathInBundle('/opt/OpenKnowledge/openknowledge', 'linux')).toBe(
      '/opt/OpenKnowledge/resources/cli/bin/ok.sh',
    );
  });
});

describe('agentConnectionsAvailability', () => {
  const devExe = '/repo/node_modules/electron/dist/Electron.app/Contents/MacOS/Electron';
  const packagedExe = '/Applications/OpenKnowledge.app/Contents/MacOS/OpenKnowledge';

  test.each([
    ['plain unpackaged build', false, 'darwin', devExe, {}, { available: false, devBuild: true }],
    [
      'unpackaged build forced open',
      false,
      'darwin',
      devExe,
      { OK_M6B_FORCE: '1' },
      { available: true, devBuild: false },
    ],
    [
      'unpackaged build locked by OPENKNOWLEDGE_RECLAIM_DISABLE',
      false,
      'darwin',
      devExe,
      { OPENKNOWLEDGE_RECLAIM_DISABLE: '1' },
      { available: false, devBuild: false },
    ],
    [
      'unpackaged build forced open but locked by OPENKNOWLEDGE_RECLAIM_DISABLE',
      false,
      'darwin',
      devExe,
      { OK_M6B_FORCE: '1', OPENKNOWLEDGE_RECLAIM_DISABLE: '1' },
      { available: false, devBuild: false },
    ],
    [
      'unpackaged build forced open but locked by install shape',
      false,
      'linux',
      '/tmp/.mount_ok/openknowledge',
      { OK_M6B_FORCE: '1', APPIMAGE: '/home/u/OK.AppImage', APPDIR: '/tmp/.mount_ok' },
      { available: false, devBuild: false },
    ],
    ['packaged build', true, 'darwin', packagedExe, {}, { available: true, devBuild: false }],
    [
      'packaged build in an unsupported shape',
      true,
      'darwin',
      '/usr/local/bin/OpenKnowledge',
      {},
      { available: false, devBuild: false },
    ],
  ] as const)('%s', (_label, isPackaged, platform, exe, env, expected) => {
    expect(agentConnectionsAvailability(isPackaged, platform, exe, env)).toEqual(expected);
  });
});
