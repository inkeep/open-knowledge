import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { cpSync, existsSync, mkdirSync, readFileSync, rmSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { sqliteBuildArches } from './sqlite-build-targets.mjs';
import { stageSqlitePackage } from './sqlite-package-staging.mjs';

const desktopRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const storageRoot = resolve(desktopRoot, '../sqlite-storage');
const require = createRequire(join(desktopRoot, 'package.json'));
const electron = require('electron');
const runtime = JSON.parse(
  execFileSync(
    electron,
    ['-e', 'process.stdout.write(JSON.stringify({ ...process.versions, arch: process.arch }))'],
    {
      env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' },
      encoding: 'utf8',
    },
  ),
);
const args = process.argv.slice(2);
const arches = sqliteBuildArches(args);
const requireStorage = createRequire(join(storageRoot, 'package.json'));
const driverRoot = dirname(requireStorage.resolve('better-sqlite3/package.json'));
const version = JSON.parse(readFileSync(join(driverRoot, 'package.json'), 'utf8')).version;
const nativeStaging = join(desktopRoot, 'build/sqlite-staging/native');
rmSync(nativeStaging, { recursive: true, force: true });
mkdirSync(nativeStaging, { recursive: true });

for (const arch of arches) {
  const started = performance.now();
  const directory = join(
    storageRoot,
    'native',
    `${process.platform}-${arch}-electron-${runtime.modules}`,
  );
  const manifestPath = join(directory, 'manifest.json');
  const binary = join(directory, 'better_sqlite3.node');
  const initialState = existsSync(binary) ? 'present' : 'cold';
  const usePrebuild =
    process.platform === 'win32' && arch === process.arch && arch === runtime.arch;
  let current = false;
  if (existsSync(manifestPath) && existsSync(binary)) {
    const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'));
    current =
      manifest.target === runtime.electron &&
      manifest.version === version &&
      manifest.sha256 === createHash('sha256').update(readFileSync(binary)).digest('hex');
  }
  if (!current) {
    execFileSync(
      usePrebuild ? electron : process.execPath,
      [
        join(storageRoot, 'scripts/build-native.mjs'),
        '--runtime=electron',
        `--target=${runtime.electron}`,
        `--abi=${runtime.modules}`,
        `--arch=${arch}`,
        ...(usePrebuild ? ['--use-prebuild'] : []),
      ],
      {
        stdio: 'inherit',
        env: usePrebuild ? { ...process.env, ELECTRON_RUN_AS_NODE: '1' } : process.env,
      },
    );
  }
  cpSync(
    directory,
    join(nativeStaging, `${process.platform}-${arch}-electron-${runtime.modules}`),
    {
      recursive: true,
    },
  );
  process.stdout.write(
    `${JSON.stringify({
      step: 'prepare-sqlite',
      runtime: 'electron',
      target: runtime.electron,
      abi: runtime.modules,
      napi: runtime.napi,
      platform: process.platform,
      arch,
      version,
      source: current ? 'current-binding' : usePrebuild ? 'npm-prebuild' : 'source-build',
      initialState,
      verification: current ? 'manifest-sha256' : usePrebuild ? 'load-and-query' : 'source-build',
      elapsedMs: Math.round(performance.now() - started),
    })}\n`,
  );
}

const staging = join(desktopRoot, 'build/sqlite-staging/node_modules');
stageSqlitePackage(driverRoot, join(staging, 'better-sqlite3'));
