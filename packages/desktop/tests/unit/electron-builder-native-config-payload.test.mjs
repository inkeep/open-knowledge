import {
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join, relative, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, test } from 'vitest';
import { parse } from 'yaml';
import { removeTempDirBestEffort } from '../support/temp-dir-cleanup.test-helper.ts';

const desktopRoot = fileURLToPath(new URL('../..', import.meta.url));
const requireModule = createRequire(import.meta.url);
const builderRequire = createRequire(requireModule.resolve('electron-builder'));
const stackTraceHook = Error.prepareStackTrace;
const { getFileMatchers, getNodeModuleFileMatcher } = builderRequire(
  'app-builder-lib/out/fileMatcher.js',
);
Error.prepareStackTrace = stackTraceHook;
const config = parse(readFileSync(join(desktopRoot, 'electron-builder.yml'), 'utf8'));
const nativeConfigPackage = JSON.parse(
  readFileSync(join(desktopRoot, '..', 'native-config', 'package.json'), 'utf8'),
);
const fixtures = [];
const nativePackage = 'node_modules/@inkeep/openknowledge-native-config';
const cliNativeBundle = 'node_modules/@inkeep/openknowledge/dist/native';
const loaderFiles = ['index.js', 'package.json'];
const excludedFiles = [
  'target/release/CACHEDIR.TAG',
  'target/release/native-config.node',
  '.turbo/turbo-build.log',
  'src/lib.rs',
  'Cargo.toml',
  'Cargo.lock',
  'build.rs',
  'index.d.ts',
  'future-cache/output.bin',
  'unexpected.node',
  'native-config.fake.node/nested.bin',
];

const NAPI_PLATFORM = { darwin: 'darwin', linux: 'linux', windows: 'win32' };
const NAPI_ARCH = { aarch64: 'arm64', x86_64: 'x64' };
const BUILDER_PLATFORM = { mac: 'darwin', win: 'win32', linux: 'linux' };

function napiBinaryName(triple) {
  const [cpu, , os, abi] = triple.split('-');
  const suffix = abi ? `-${abi}` : '';
  return `native-config.${NAPI_PLATFORM[os]}-${NAPI_ARCH[cpu]}${suffix}.node`;
}

const binaries = nativeConfigPackage.napi.targets.map(napiBinaryName);
const ownBinaries = (platform) =>
  binaries.filter((name) => name.startsWith(`native-config.${BUILDER_PLATFORM[platform]}-`));

const portableRelative = (from, to) => relative(from, to).split(sep).join('/');

function makeFixture() {
  const fixture = mkdtempSync(join(tmpdir(), 'ok-native-payload-'));
  fixtures.push(fixture);
  return fixture;
}

function writeFiles(root, names) {
  const paths = names.map((name) => join(root, name));
  for (const file of paths) {
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, 'fixture');
  }
  return paths;
}

function walkFiles(root) {
  return readdirSync(root, { withFileTypes: true }).flatMap((entry) => {
    const path = join(root, entry.name);
    return entry.isDirectory() ? walkFiles(path) : [path];
  });
}

afterEach(() => {
  for (const fixture of fixtures.splice(0)) removeTempDirBestEffort(fixture);
});

describe('native-config runtime payload', () => {
  test('the napi target list names one binary per supported platform and arch', () => {
    expect(binaries).toContain('native-config.darwin-arm64.node');
    expect(binaries).toContain('native-config.win32-x64-msvc.node');
    expect(binaries).toContain('native-config.linux-x64-gnu.node');
    for (const platform of Object.keys(BUILDER_PLATFORM)) {
      expect(ownBinaries(platform), `${platform} has no native-config binary`).not.toEqual([]);
    }
  });

  test.each(['mac', 'win', 'linux'])(
    '%s packaging keeps its own native loading files and excludes foreign binaries and build/source payload',
    (platform) => {
      const fixture = makeFixture();
      const files = [
        ...writeFiles(join(fixture, nativePackage), [
          ...loaderFiles,
          ...binaries,
          ...excludedFiles,
        ]),
        ...writeFiles(join(fixture, cliNativeBundle), [...loaderFiles, ...binaries]),
      ];
      const matcher = getNodeModuleFileMatcher(
        fixture,
        join(fixture, 'output'),
        (value) => value,
        config[platform],
        { config, debugLogger: { isEnabled: false } },
      );
      const filter = matcher.createFilter();
      const retained = files
        .filter((file) => filter(file, statSync(file)))
        .map((file) => portableRelative(fixture, file));
      expect(retained.filter((file) => file.startsWith(nativePackage))).toEqual(
        [...loaderFiles, ...ownBinaries(platform)].map((name) => `${nativePackage}/${name}`),
      );
      expect(retained.filter((file) => file.startsWith(cliNativeBundle))).toEqual(
        [...loaderFiles, ...ownBinaries(platform)].map((name) => `${cliNativeBundle}/${name}`),
      );
    },
  );

  test.each(['mac', 'win', 'linux'])(
    '%s extraResources give the bundled CLI its loader and only its own native-config binaries',
    (platform) => {
      const fixture = makeFixture();
      const brainDir = join(fixture, 'desktop');
      const resources = join(fixture, 'resources');
      mkdirSync(brainDir, { recursive: true });
      writeFiles(join(fixture, 'native-config'), [
        ...loaderFiles,
        'index.d.ts',
        ...binaries,
        'target/release/native-config.node',
        'Cargo.toml',
      ]);
      writeFiles(join(fixture, 'cli', 'dist'), [
        'cli.mjs',
        ...[...loaderFiles, ...binaries].map((name) => `native/${name}`),
      ]);
      const matchers = getFileMatchers(config, 'extraResources', resources, {
        macroExpander: (value) => value,
        customBuildOptions: config[platform],
        globalOutDir: join(brainDir, 'dist-desktop'),
        defaultSrc: brainDir,
      });
      const copied = matchers
        .filter((matcher) => {
          const from = portableRelative(fixture, matcher.from);
          return (
            (from === 'native-config' || from.startsWith('cli/dist')) &&
            statSync(matcher.from, { throwIfNoEntry: false })?.isDirectory()
          );
        })
        .flatMap((matcher) => {
          const filter = matcher.createFilter();
          return walkFiles(matcher.from)
            .filter((file) => filter(file, statSync(file)))
            .map((file) =>
              portableRelative(resources, join(matcher.to, relative(matcher.from, file))),
            );
        });
      const nativeIn = (dir) =>
        copied
          .filter((file) => file.startsWith(`${dir}/`) && file.endsWith('.node'))
          .map((file) => file.slice(dir.length + 1))
          .sort();
      const own = [...ownBinaries(platform)].sort();
      expect(nativeIn('cli/node_modules/@inkeep/openknowledge-native-config')).toEqual(own);
      expect(nativeIn('cli/dist/native')).toEqual(own);
      expect(copied).toEqual(
        expect.arrayContaining([
          'cli/node_modules/@inkeep/openknowledge-native-config/index.js',
          'cli/node_modules/@inkeep/openknowledge-native-config/package.json',
          'cli/dist/native/index.js',
          'cli/dist/native/package.json',
          'cli/dist/cli.mjs',
        ]),
      );
    },
  );
});
