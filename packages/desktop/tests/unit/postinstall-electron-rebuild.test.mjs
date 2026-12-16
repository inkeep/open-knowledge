import { spawnSync } from 'node:child_process';
import {
  copyFileSync,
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
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, test } from 'vitest';

const scriptsDir = fileURLToPath(new URL('../../scripts/', import.meta.url));
const fixtures = [];

const REBUILD_STUB = `import { EventEmitter } from 'node:events';
import { writeFileSync } from 'node:fs';
export function rebuild(options) {
  writeFileSync(process.env.OK_TEST_REBUILD_RECORD, JSON.stringify(options));
  const result = process.env.OK_TEST_REBUILD_FAIL === '1'
    ? Promise.reject(new Error(process.env.OK_TEST_REBUILD_FAIL_MESSAGE || 'stub rebuild failed'))
    : Promise.resolve();
  result.lifecycle = new EventEmitter();
  return result;
}
`;

function writeJson(path, value) {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, JSON.stringify(value));
}

function desktopFixture() {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'ok-desktop-postinstall-')));
  fixtures.push(root);
  const desktop = join(root, 'packages', 'desktop');
  mkdirSync(join(desktop, 'scripts'), { recursive: true });
  for (const name of ['postinstall.mjs', 'ensure-node-pty-exec.mjs']) {
    copyFileSync(join(scriptsDir, name), join(desktop, 'scripts', name));
  }
  writeJson(join(desktop, 'package.json'), { name: 'desktop-fixture', type: 'module' });
  const modules = join(desktop, 'node_modules');
  writeJson(join(modules, 'electron', 'package.json'), { name: 'electron', version: '43.4.0' });
  const builder = join(modules, 'electron-builder');
  writeJson(join(builder, 'package.json'), { name: 'electron-builder', version: '0.0.0' });
  const builderLib = join(builder, 'node_modules', 'app-builder-lib');
  writeJson(join(builderLib, 'package.json'), { name: 'app-builder-lib', version: '0.0.0' });
  const rebuildPackage = join(builderLib, 'node_modules', '@electron', 'rebuild');
  writeJson(join(rebuildPackage, 'package.json'), {
    name: '@electron/rebuild',
    version: '0.0.0',
    type: 'module',
    exports: './main.js',
  });
  writeFileSync(join(rebuildPackage, 'main.js'), REBUILD_STUB);
  return { root, desktop, record: join(root, 'rebuild-options.json') };
}

function asPlatform(platform) {
  const preload = `Object.defineProperty(process, 'platform', { value: ${JSON.stringify(platform)} });`;
  return ['--import', `data:text/javascript,${encodeURIComponent(preload)}`];
}

function runPostinstall(fixture, env, args = [], nodeArgs = []) {
  const inherited = { ...process.env };
  delete inherited.CI;
  delete inherited.ELECTRON_SKIP_REBUILD;
  return spawnSync(
    process.execPath,
    [...nodeArgs, join(fixture.desktop, 'scripts', 'postinstall.mjs'), ...args],
    {
      cwd: fixture.desktop,
      encoding: 'utf8',
      env: { ...inherited, OK_TEST_REBUILD_RECORD: fixture.record, ...env },
    },
  );
}

function recordedOptions(fixture) {
  return existsSync(fixture.record) ? JSON.parse(readFileSync(fixture.record, 'utf8')) : null;
}

afterEach(() => {
  for (const root of fixtures.splice(0)) rmSync(root, { recursive: true, force: true });
});

describe('desktop postinstall Electron rebuild', () => {
  test('a local install rebuilds for the pinned Electron and leaves better-sqlite3 to prepare-sqlite', () => {
    const fixture = desktopFixture();
    const result = runPostinstall(fixture, {});
    expect(result.status, result.stderr).toBe(0);
    expect(recordedOptions(fixture)).toMatchObject({
      buildPath: fixture.desktop,
      projectRootPath: fixture.root,
      electronVersion: '43.4.0',
    });
    expect(recordedOptions(fixture).ignoreModules).toContain('better-sqlite3');
  });

  test.each([
    ['linux', true, []],
    ['darwin', false, []],
    ['win32', true, []],
    ['win32', true, ['--strict']],
  ])('on %s, skips archive codecs: %s (args: %j)', (platform, skipped, args) => {
    const fixture = desktopFixture();
    const result = runPostinstall(fixture, {}, args, asPlatform(platform));
    expect(result.status, result.stderr).toBe(0);
    const ignored = recordedOptions(fixture).ignoreModules;
    expect(ignored).toContain('better-sqlite3');
    expect(ignored).not.toContain('node-pty');
    expect(ignored).not.toContain('@parcel/watcher');
    for (const name of ['node-liblzma', '@mongodb-js/zstd']) {
      expect(ignored.includes(name), name).toBe(skipped);
    }
  });

  test('a forced CI rebuild also leaves better-sqlite3 in place', () => {
    const fixture = desktopFixture();
    const result = runPostinstall(fixture, { CI: 'true', ELECTRON_SKIP_REBUILD: '0' });
    expect(result.status, result.stderr).toBe(0);
    expect(recordedOptions(fixture)?.ignoreModules).toContain('better-sqlite3');
  });

  test.each([
    ['ELECTRON_SKIP_REBUILD=1', { ELECTRON_SKIP_REBUILD: '1' }],
    ['CI without a forced rebuild', { CI: 'true' }],
  ])('%s skips the rebuild', (_label, env) => {
    const fixture = desktopFixture();
    const result = runPostinstall(fixture, env);
    expect(result.status, result.stderr).toBe(0);
    expect(recordedOptions(fixture)).toBeNull();
  });

  test('a failed rebuild fails the install with a toolchain remedy', () => {
    const fixture = desktopFixture();
    const result = runPostinstall(fixture, {
      OK_TEST_REBUILD_FAIL: '1',
      OK_TEST_REBUILD_FAIL_MESSAGE: 'spawn make ENOENT',
    });
    expect(result.status).toBe(1);
    expect(result.stderr).toContain('spawn make ENOENT');
    expect(result.stderr).toContain('native build toolchain');
  });

  test.each([
    ['ELECTRON_SKIP_REBUILD=1', { ELECTRON_SKIP_REBUILD: '1' }],
    ['CI without a forced rebuild', { CI: 'true' }],
  ])('a strict rebuild runs despite %s', (_label, env) => {
    const fixture = desktopFixture();
    const result = runPostinstall(fixture, env, ['--strict']);
    expect(result.status, result.stderr).toBe(0);
    expect(recordedOptions(fixture)?.ignoreModules).toContain('better-sqlite3');
  });

  test('a strict rebuild exits non-zero when the rebuild fails', () => {
    const fixture = desktopFixture();
    const result = runPostinstall(fixture, { OK_TEST_REBUILD_FAIL: '1' }, ['--strict']);
    expect(result.status).toBe(1);
    expect(result.stderr).toContain('stub rebuild failed');
  });
});
