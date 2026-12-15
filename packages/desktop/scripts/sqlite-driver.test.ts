import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire, registerHooks } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { afterAll, afterEach, beforeAll, describe, expect, test } from 'vitest';
import {
  SQLITE_DRIVER_STAGING,
  stageCloudSqliteDriver,
  stageCloudSqliteDrivers,
  stagedSqliteBindings,
  withCloudSqliteDriver,
} from './sqlite-driver.mjs';

const base = { extraResources: [{ from: 'resources/cli', to: 'cli' }] };

describe('the SQLite driver ships beside the bundled project CLI', () => {
  test('the build copies the staged driver onto the bundled CLI path', () => {
    expect(withCloudSqliteDriver(base).extraResources).toEqual([
      { from: 'resources/cli', to: 'cli' },
      { from: SQLITE_DRIVER_STAGING, to: 'cli/node_modules', filter: ['**/*'] },
    ]);
  });
});

const desktopRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const cliDriver = dirname(
  createRequire(join(desktopRoot, '../cli/package.json')).resolve('better-sqlite3/package.json'),
);
const cliDriverVersion: string = JSON.parse(
  readFileSync(join(cliDriver, 'package.json'), 'utf8'),
).version;

describe('a Cloud Linux or Windows build reuses the Electron SQLite binding staged for each arch', () => {
  const roots: string[] = [];
  afterEach(() => {
    for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
  });

  function stagedNative(platform: string, ...arches: string[]): string {
    const root = mkdtempSync(join(tmpdir(), 'ok-cloud-sqlite-native-'));
    roots.push(root);
    for (const arch of arches) {
      const directory = join(root, `${platform}-${arch}-electron-150`);
      mkdirSync(directory);
      writeFileSync(join(directory, 'better_sqlite3.node'), '');
      writeFileSync(join(directory, 'manifest.json'), JSON.stringify({ version: '13.0.3' }));
    }
    return root;
  }

  const binding = (root: string, platform: string, arch: string) => ({
    arch,
    prebuiltBinding: {
      path: join(root, `${platform}-${arch}-electron-150`, 'better_sqlite3.node'),
      version: '13.0.3',
    },
  });

  test.each([
    ['x64', ['--linux', 'deb:x64', 'rpm:x64']],
    ['arm64', ['--linux', 'deb:arm64', 'rpm:arm64']],
  ])('the Linux %s package takes the binding staged for its arch', (arch, args) => {
    const root = stagedNative('linux', 'x64', 'arm64');
    expect(stagedSqliteBindings(args, root)).toEqual([binding(root, 'linux', arch)]);
  });

  test('a Windows build that names no arch packages x64 and arm64, each with its own binding', () => {
    const root = stagedNative('win32', 'x64', 'arm64');
    expect(stagedSqliteBindings(['--win', 'dir', '--publish', 'never'], root)).toEqual([
      binding(root, 'win32', 'x64'),
      binding(root, 'win32', 'arm64'),
    ]);
  });

  test.each([
    [['--linux', 'deb:arm64'], 'linux', /expected one staged linux-arm64-electron-\* binding/],
    [['--win'], 'win32', /expected one staged win32-arm64-electron-\* binding/],
  ])(
    'a build with no staged binding for one of its arches is refused (%j)',
    (args, platform, error) => {
      expect(() => stagedSqliteBindings(args, stagedNative(platform, 'x64'))).toThrow(error);
    },
  );
});

test.for([
  { platform: 'linux', expected: 'linux staged' },
  { platform: 'win32', expected: 'win32 staged' },
  { platform: 'darwin', expected: 'rebuilt' },
])(
  'bare --dir on $platform ships only the host CLI SQLite binding ($expected)',
  async ({ platform, expected }, { onTestFinished }) => {
    const root = mkdtempSync(join(tmpdir(), 'ok-sqlite-dir-'));
    onTestFinished(() => rmSync(root, { recursive: true, force: true }));
    const nativeRoot = join(root, 'native');
    const stagingRoot = join(root, 'drivers');
    const arch = process.arch;
    const source = join(nativeRoot, `${platform}-${arch}-electron-150`);
    mkdirSync(source, { recursive: true });
    writeFileSync(join(source, 'manifest.json'), JSON.stringify({ version: cliDriverVersion }));
    writeFileSync(join(source, 'better_sqlite3.node'), `${platform} staged`);

    const rebuild = join(root, 'rebuild.cjs');
    writeFileSync(
      rebuild,
      `const fs = require('node:fs');
       const { join } = require('node:path');
       exports.rebuild = ({ buildPath }) => {
         const dir = join(buildPath, 'node_modules/better-sqlite3/build/Release');
         fs.mkdirSync(dir, { recursive: true });
         fs.writeFileSync(join(dir, 'better_sqlite3.node'), 'rebuilt');
       };`,
    );
    const hooks = registerHooks({
      resolve(specifier, context, nextResolve) {
        if (specifier === '@electron/rebuild')
          return { url: pathToFileURL(rebuild).href, shortCircuit: true };
        return nextResolve(specifier, context);
      },
    });
    onTestFinished(() => hooks.deregister());
    const original = process.platform;
    Object.defineProperty(process, 'platform', { value: platform });
    onTestFinished(() => {
      Object.defineProperty(process, 'platform', { value: original });
    });

    await stageCloudSqliteDrivers(['--dir', '--publish', 'never'], { nativeRoot, stagingRoot });
    expect(readdirSync(stagingRoot)).toEqual([arch]);
    const binary = join(
      stagingRoot,
      arch,
      'node_modules/better-sqlite3/build/Release/better_sqlite3.node',
    );
    expect(readFileSync(binary, 'utf8')).toBe(expected);
  },
);

describe('a Windows Cloud build stages a CLI SQLite driver for each arch it packages', () => {
  const bindings = {
    x64: Buffer.from('win32-x64 better_sqlite3 binding'),
    arm64: Buffer.from('win32-arm64 better_sqlite3 binding'),
  };
  let root: string;

  beforeAll(async () => {
    root = mkdtempSync(join(tmpdir(), 'ok-cloud-sqlite-windows-'));
    const nativeRoot = join(root, 'native');
    for (const [arch, bytes] of Object.entries(bindings)) {
      const directory = join(nativeRoot, `win32-${arch}-electron-150`);
      mkdirSync(directory, { recursive: true });
      writeFileSync(join(directory, 'better_sqlite3.node'), bytes);
      writeFileSync(
        join(directory, 'manifest.json'),
        JSON.stringify({ version: cliDriverVersion }),
      );
    }
    mkdirSync(join(root, 'build', 'sqlite-driver-staging', 'stale-arch'), { recursive: true });
    await stageCloudSqliteDrivers(['--win', 'dir', '--publish', 'never'], {
      nativeRoot,
      stagingRoot: join(root, 'build', 'sqlite-driver-staging'),
    });
  });

  afterAll(() => {
    rmSync(root, { recursive: true, force: true });
  });

  test.each(['x64', 'arm64'] as const)(
    'the path electron-builder expands for %s holds the binding staged for that arch',
    (arch) => {
      const modules = join(root, SQLITE_DRIVER_STAGING.replaceAll(`\${arch}`, arch));
      expect(
        readFileSync(join(modules, 'better-sqlite3', 'build', 'Release', 'better_sqlite3.node')),
      ).toEqual(bindings[arch]);
      expect(readdirSync(modules)).toEqual(['better-sqlite3']);
    },
  );

  test('staging replaces what an earlier build left, keeping only the arches this build packages', () => {
    expect(readdirSync(join(root, 'build', 'sqlite-driver-staging')).sort()).toEqual([
      'arm64',
      'x64',
    ]);
  });
});

describe('the staged Cloud SQLite driver payload holds only what the bundled CLI loads', () => {
  const binding = Buffer.from('prebuilt better_sqlite3 binding for the Cloud payload');
  let root: string;
  let modules: string;

  function files(dir: string): string[] {
    return readdirSync(dir, { recursive: true, withFileTypes: true })
      .filter((entry) => entry.isFile())
      .map((entry) => relative(dir, join(entry.parentPath, entry.name)))
      .sort();
  }

  beforeAll(async () => {
    root = mkdtempSync(join(tmpdir(), 'ok-cloud-sqlite-driver-'));
    const prebuilt = join(root, 'linux-x64-electron-150', 'better_sqlite3.node');
    mkdirSync(dirname(prebuilt));
    writeFileSync(prebuilt, binding);
    const stagingRoot = join(root, 'sqlite-driver-staging');
    await stageCloudSqliteDriver({
      arch: 'x64',
      prebuiltBinding: { path: prebuilt, version: cliDriverVersion },
      stagingRoot,
    });
    modules = join(stagingRoot, 'node_modules');
  });

  afterAll(() => {
    rmSync(root, { recursive: true, force: true });
  });

  test('the staged better-sqlite3 keeps its manifest, its JavaScript and the supplied binding', () => {
    const staged = join(modules, 'better-sqlite3');
    const javascript = (dir: string) => files(dir).filter((path) => path.startsWith('lib'));
    expect(javascript(cliDriver)).not.toEqual([]);
    expect(javascript(staged)).toEqual(javascript(cliDriver));
    expect(readFileSync(join(staged, 'package.json'))).toEqual(
      readFileSync(join(cliDriver, 'package.json')),
    );
    expect(readFileSync(join(staged, 'build', 'Release', 'better_sqlite3.node'))).toEqual(binding);
  });

  test('the payload ships better-sqlite3 alone, without its build-time headers package', () => {
    expect(readdirSync(modules).sort()).toEqual(['better-sqlite3']);
  });
});
