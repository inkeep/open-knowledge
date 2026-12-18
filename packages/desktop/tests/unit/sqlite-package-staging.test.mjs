import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { basename, dirname, join, relative } from 'node:path';
import { pathToFileURL } from 'node:url';
import { afterEach, expect, test } from 'vitest';
import { parse } from 'yaml';
import { stageCloudSqliteDriver, withCloudSqliteDriver } from '../../scripts/sqlite-driver.mjs';
import { stageSqlitePackage } from '../../scripts/sqlite-package-staging.mjs';
import { capturedTails, spawnSyncBounded } from '../support/bounded-sync-spawn.test-helper.ts';

const roots = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function childTimeoutMs(deadline, phase, now = performance.now()) {
  const remaining = Math.floor(deadline - now);
  if (!Number.isFinite(remaining) || remaining <= 0)
    throw new Error(`${phase}: layout case budget exhausted before child launch`);
  return Math.min(5000, remaining);
}

test('layout child allowances are capped by the remaining case budget', () => {
  expect(childTimeoutMs(15_000, 'logical ASAR', 0)).toBe(5000);
  expect(childTimeoutMs(15_000, 'physical CLI', 12_499.1)).toBe(2500);
});

test('an exhausted or invalid layout budget refuses a child launch', () => {
  for (const now of [15_000, 15_001, 14_999.5, Number.NaN, Number.POSITIVE_INFINITY]) {
    expect(() => childTimeoutMs(15_000, 'physical CLI', now)).toThrow(
      'physical CLI: layout case budget exhausted before child launch',
    );
  }
});

test.each([
  ['win', 'x64'],
  ['win', 'arm64'],
  ['linux', 'x64'],
  ['mac', 'arm64'],
])('bundled %s %s CLI SQLite files have one writer', async (platform, arch) => {
  const root = mkdtempSync(join(tmpdir(), 'ok-sqlite-copy-'));
  roots.push(root);
  const desktop = join(root, 'packages', 'desktop');
  const resources = join(root, 'dist', 'resources');
  const manifest = createRequire(new URL('../../../cli/package.json', import.meta.url)).resolve(
    'better-sqlite3/package.json',
  );
  stageSqlitePackage(
    dirname(manifest),
    join(desktop, 'build', 'sqlite-staging', 'node_modules', 'better-sqlite3'),
  );
  const binding = join(root, 'better_sqlite3.node');
  writeFileSync(binding, `${platform} ${arch} binding`);
  await stageCloudSqliteDriver({
    arch,
    prebuiltBinding: { path: binding, version: JSON.parse(readFileSync(manifest, 'utf8')).version },
    stagingRoot: join(desktop, 'build', 'sqlite-driver-staging', arch),
  });

  const require_ = createRequire(import.meta.url);
  const builderRequire = createRequire(require_.resolve('electron-builder/package.json'));
  const matcherModule = builderRequire.resolve('app-builder-lib/out/fileMatcher.js');
  const stackTraceHook = Error.prepareStackTrace;
  const { copyFiles, getFileMatchers } = builderRequire(matcherModule);
  const { CopyFileTransformer } = createRequire(matcherModule)('builder-util');
  Error.prepareStackTrace = stackTraceHook;
  const config = withCloudSqliteDriver(
    parse(readFileSync(new URL('../../electron-builder.yml', import.meta.url), 'utf8')),
  );
  const matchers = getFileMatchers(config, 'extraResources', resources, {
    defaultSrc: desktop,
    globalOutDir: join(root, 'dist'),
    macroExpander: (value) => value.replaceAll(`\${arch}`, arch),
    customBuildOptions: config[platform],
  }).filter(({ from }) => statSync(from, { throwIfNoEntry: false }));
  const copies = new Map();
  const recordCopy = (source, target) => {
    const destination = relative(resources, target);
    const inputs = copies.get(destination) ?? [];
    inputs.push(relative(desktop, source));
    copies.set(destination, inputs);
  };
  for (const matcher of matchers) {
    await copyFiles(
      [matcher],
      (source) => {
        recordCopy(source, join(matcher.to, relative(matcher.from, source)));
        return new CopyFileTransformer(() => Promise.resolve());
      },
      false,
    );
    if (statSync(matcher.from).isFile()) {
      const target = statSync(matcher.to).isDirectory()
        ? join(matcher.to, basename(matcher.from))
        : matcher.to;
      recordCopy(matcher.from, target);
    }
  }
  const cliSqlite = join('cli', 'node_modules', 'better-sqlite3');
  expect(readFileSync(join(resources, cliSqlite, 'package.json'))).toEqual(readFileSync(manifest));
  expect(
    readFileSync(join(resources, cliSqlite, 'build', 'Release', 'better_sqlite3.node')),
  ).toEqual(readFileSync(binding));
  expect([...copies].filter(([, inputs]) => inputs.length > 1)).toEqual([]);
});

test.each(['x64', 'arm64'])(
  'Linux %s keeps SQLite JavaScript resolvable from the unpacked CLI',
  async (arch) => {
    const deadline = performance.now() + 15_000;
    const root = mkdtempSync(join(tmpdir(), 'ok-sqlite-layout-'));
    roots.push(root);
    const source = join(root, 'supplier');
    const supplierPackage = createRequire(
      new URL('../../../sqlite-storage/package.json', import.meta.url),
    ).resolve('better-sqlite3/package.json');
    const supplierRoot = dirname(supplierPackage);
    stageSqlitePackage(supplierRoot, source);
    mkdirSync(join(source, 'prebuilds'));
    mkdirSync(join(root, 'out', 'main'), { recursive: true });
    writeFileSync(
      join(root, 'package.json'),
      JSON.stringify({
        name: 'sqlite-layout-fixture',
        version: '1.0.0',
        main: 'out/main/index.js',
      }),
    );
    writeFileSync(join(root, 'out', 'main', 'index.js'), 'require("better-sqlite3");');
    const cliSource = join(root, 'cli');
    mkdirSync(join(cliSource, 'dist', 'native'), { recursive: true });
    writeFileSync(
      join(cliSource, 'package.json'),
      JSON.stringify({ name: '@inkeep/openknowledge', type: 'module' }),
    );
    writeFileSync(
      join(cliSource, 'dist', 'cli.mjs'),
      'import Database from "better-sqlite3"; process.stdout.write(typeof Database + "\\n");',
    );
    const marker = `unloaded native-config ${arch}`;
    writeFileSync(join(cliSource, 'dist', 'native', 'native-config.node'), marker);
    writeFileSync(join(source, 'prebuilds', 'linux-x64.node'), 'unloaded supplier x64');
    writeFileSync(join(source, 'prebuilds', 'linux-arm64.node'), 'unloaded supplier arm64');

    const require_ = createRequire(import.meta.url);
    const builderRequire = createRequire(require_.resolve('electron-builder/package.json'));
    const builderLib = dirname(builderRequire.resolve('app-builder-lib/package.json'));
    const stackTraceHook = Error.prepareStackTrace;
    const { FileMatcher, getFileMatchers, getMainFileMatchers, getNodeModuleFileMatcher } =
      require_(join(builderLib, 'out/fileMatcher.js'));
    const { computeFileSets } = require_(join(builderLib, 'out/util/appFileCopier.js'));
    const { NodeModuleCopyHelper } = require_(join(builderLib, 'out/util/NodeModuleCopyHelper.js'));
    const { AsarPackager } = require_(join(builderLib, 'out/asar/asarUtil.js'));
    Error.prepareStackTrace = stackTraceHook;
    const asar = await import(
      pathToFileURL(createRequire(join(builderLib, 'package.json')).resolve('@electron/asar')).href
    );
    const config = parse(
      readFileSync(new URL('../../electron-builder.yml', import.meta.url), 'utf8'),
    );
    const resources = join(root, 'result', 'resources');
    const destination = join(resources, 'app');
    const macro = (value) => value.replaceAll(/\$\{arch\}/g, arch);
    const info = {
      appDir: root,
      projectDir: root,
      buildResourcesDir: join(root, 'build'),
      config,
      debugLogger: { isEnabled: false },
      appInfo: { type: 'commonjs' },
      getWorkspaceRoot: async () => root,
    };
    const platformPackager = { info };
    const matchers = getMainFileMatchers(
      root,
      destination,
      macro,
      config.linux,
      platformPackager,
      join(root, 'dist-desktop'),
      false,
    );
    const fileSets = await computeFileSets(matchers, null, platformPackager, false);
    const moduleMatcher = getNodeModuleFileMatcher(root, destination, macro, config.linux, info);
    const copier = new NodeModuleCopyHelper(
      new FileMatcher(
        source,
        join(destination, 'node_modules', 'better-sqlite3'),
        macro,
        moduleMatcher.patterns,
      ),
      info,
    );
    const supplierFiles = await copier.collectNodeModules(
      { name: 'better-sqlite3', dir: source },
      [],
      'node_modules/better-sqlite3',
    );
    expect(supplierFiles).not.toHaveLength(0);
    fileSets.push({
      src: source,
      destination: join(destination, 'node_modules', 'better-sqlite3'),
      files: supplierFiles,
      metadata: copier.metadata,
    });
    const cliDestination = join(destination, 'node_modules', '@inkeep', 'openknowledge');
    const cliCopier = new NodeModuleCopyHelper(
      new FileMatcher(cliSource, cliDestination, macro, moduleMatcher.patterns),
      info,
    );
    const cliFiles = await cliCopier.collectNodeModules(
      { name: '@inkeep/openknowledge', dir: cliSource },
      [],
      'node_modules/@inkeep/openknowledge',
    );
    fileSets.push({
      src: cliSource,
      destination: cliDestination,
      files: cliFiles,
      metadata: cliCopier.metadata,
    });
    const unpack = getFileMatchers(config, 'asarUnpack', destination, {
      defaultSrc: root,
      globalOutDir: join(root, 'dist-desktop'),
      macroExpander: macro,
      customBuildOptions: config.linux,
    })[0].createFilter();
    mkdirSync(resources, { recursive: true });
    await new AsarPackager(platformPackager, {
      resourcePath: resources,
      defaultDestination: destination,
      options: {},
      unpackPattern: unpack,
    }).pack(fileSets);
    const archive = join(resources, 'app.asar');
    let logicalExecutable;
    expect(() => {
      logicalExecutable = require_('electron');
    }, 'Electron acquisition failed; run pnpm --dir packages/desktop exec install-electron').not.toThrow();
    const logicalArgs = [
      '-e',
      'const assert = require("node:assert/strict"); assert(process.versions.electron); const D = require("node:module").createRequire(process.argv[1])("better-sqlite3"); process.stdout.write(typeof D + "\\n");',
      join(archive, 'package.json'),
    ];
    const logicalEnv = { ...process.env, ELECTRON_RUN_AS_NODE: '1' };
    const logical = spawnSyncBounded(logicalExecutable, logicalArgs, {
      env: logicalEnv,
      timeoutMs: childTimeoutMs(deadline, 'logical ASAR'),
    });
    expect(logical.error).toBeUndefined();
    expect(logical.signal).toBeNull();
    expect(logical.status, capturedTails(logical)).toBe(0);
    expect(logical.stdout).toBe('function\n');
    const physicalCli = join(
      `${archive}.unpacked`,
      'node_modules',
      '@inkeep',
      'openknowledge',
      'dist',
      'cli.mjs',
    );
    const physicalExecutable = process.execPath;
    const physicalArgs = [physicalCli];
    const physical = spawnSyncBounded(physicalExecutable, physicalArgs, {
      cwd: root,
      timeoutMs: childTimeoutMs(deadline, 'physical CLI'),
    });
    expect(physical.error).toBeUndefined();
    expect(physical.signal).toBeNull();
    expect(physical.status, capturedTails(physical)).toBe(0);
    expect(physical.stdout).toBe('function\n');
    for (const entry of ['package.json', 'lib/index.js', 'lib/database.js', 'lib/binding.js']) {
      const relative = `node_modules/better-sqlite3/${entry}`;
      expect(readFileSync(join(`${archive}.unpacked`, relative))).toEqual(
        readFileSync(join(supplierRoot, entry)),
      );
      expect(asar.statFile(archive, join(relative)).unpacked).toBe(true);
    }
    const nativePath = 'node_modules/@inkeep/openknowledge/dist/native/native-config.node';
    expect(asar.statFile(archive, join(nativePath)).unpacked).toBe(true);
    const nativeBytes = readFileSync(join(`${archive}.unpacked`, nativePath));
    expect(nativeBytes.toString()).toBe(marker);
    expect(
      asar
        .listPackage(archive)
        .map((name) => name.replaceAll('\\', '/'))
        .filter((name) => name.endsWith('.node')),
    ).toEqual([`/${nativePath}`]);
    expect(readFileSync(join(source, 'prebuilds', 'linux-x64.node'), 'utf8')).toBe(
      'unloaded supplier x64',
    );
    expect(readFileSync(join(source, 'prebuilds', 'linux-arm64.node'), 'utf8')).toBe(
      'unloaded supplier arm64',
    );
    expect(performance.now(), 'layout case exceeded its 15000ms budget').toBeLessThanOrEqual(
      deadline,
    );
  },
  15_000,
);
