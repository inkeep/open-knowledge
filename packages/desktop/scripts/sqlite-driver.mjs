import {
  cpSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildTargetPlatform, sqliteBuildArches } from './sqlite-build-targets.mjs';

const DESKTOP_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const STAGING_ROOT = join(DESKTOP_ROOT, 'build', 'sqlite-driver-staging');
export const SQLITE_DRIVER_STAGING = `build/sqlite-driver-staging/\${arch}/node_modules`;
const DRIVER_SOURCE = ['package.json', 'LICENSE', 'README.md', 'binding.gyp', 'src', 'deps', 'lib'];
const SQLITE_NATIVE_STAGING = join(DESKTOP_ROOT, 'build', 'sqlite-staging', 'native');

export function withCloudSqliteDriver(config) {
  const extraResources = (config.extraResources ?? []).filter(
    (resource) => resource.to !== 'cli/node_modules/better-sqlite3',
  );
  return {
    ...config,
    extraResources: [
      ...extraResources,
      { from: SQLITE_DRIVER_STAGING, to: 'cli/node_modules', filter: ['**/*'] },
    ],
  };
}

function packageDir(requireFrom, name) {
  return dirname(requireFrom.resolve(`${name}/package.json`));
}

function version(dir) {
  return JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8')).version;
}

export function stagedSqliteBindings(args, nativeRoot = SQLITE_NATIVE_STAGING) {
  const platform = buildTargetPlatform(args);
  return sqliteBuildArches(args, { platform, arch: process.arch }).map((arch) => {
    const prefix = `${platform}-${arch}-electron-`;
    const matches = existsSync(nativeRoot)
      ? readdirSync(nativeRoot).filter((name) => name.startsWith(prefix))
      : [];
    if (matches.length !== 1)
      throw new Error(
        `[cloud-sqlite-driver] expected one staged ${prefix}* binding under ${nativeRoot}; found ${matches.length}.`,
      );
    const directory = join(nativeRoot, matches[0]);
    const manifest = JSON.parse(readFileSync(join(directory, 'manifest.json'), 'utf8'));
    return {
      arch,
      prebuiltBinding: { path: join(directory, 'better_sqlite3.node'), version: manifest.version },
    };
  });
}

export async function stageCloudSqliteDrivers(
  args,
  { nativeRoot = SQLITE_NATIVE_STAGING, stagingRoot = STAGING_ROOT } = {},
) {
  const targetPlatform = buildTargetPlatform(args);
  const drivers =
    targetPlatform === 'win32' || targetPlatform === 'linux'
      ? stagedSqliteBindings(args, nativeRoot)
      : sqliteBuildArches(args).map((arch) => ({ arch }));
  rmSync(stagingRoot, { recursive: true, force: true });
  for (const driver of drivers)
    await stageCloudSqliteDriver({ ...driver, stagingRoot: join(stagingRoot, driver.arch) });
}

export async function stageCloudSqliteDriver({
  arch,
  prebuiltBinding,
  stagingRoot = join(STAGING_ROOT, arch),
}) {
  const requireFromCli = createRequire(join(DESKTOP_ROOT, '..', 'cli', 'package.json'));
  const driver = packageDir(requireFromCli, 'better-sqlite3');
  const requireFromDesktop = createRequire(join(DESKTOP_ROOT, 'package.json'));
  const electronVersion = version(packageDir(requireFromDesktop, 'electron'));
  const builderLib = packageDir(
    createRequire(join(packageDir(requireFromDesktop, 'electron-builder'), 'package.json')),
    'app-builder-lib',
  );

  rmSync(stagingRoot, { recursive: true, force: true });
  const modules = join(stagingRoot, 'node_modules');
  mkdirSync(join(modules, 'better-sqlite3'), { recursive: true });
  for (const entry of DRIVER_SOURCE)
    cpSync(join(driver, entry), join(modules, 'better-sqlite3', entry), { recursive: true });

  const keep = join(stagingRoot, 'better_sqlite3.node');
  if (prebuiltBinding === undefined) {
    const nodeAddonApi = packageDir(createRequire(join(driver, 'package.json')), 'node-addon-api');
    cpSync(nodeAddonApi, join(modules, 'node-addon-api'), { recursive: true, dereference: true });
    writeFileSync(
      join(stagingRoot, 'package.json'),
      JSON.stringify({
        name: 'ok-cloud-sqlite-driver-staging',
        private: true,
        dependencies: {
          'better-sqlite3': version(driver),
          'node-addon-api': version(nodeAddonApi),
        },
      }),
    );
    const { rebuild } = createRequire(join(builderLib, 'package.json'))('@electron/rebuild');
    await rebuild({
      buildPath: stagingRoot,
      electronVersion,
      arch,
      onlyModules: ['better-sqlite3'],
      force: true,
    });
    const built = join(modules, 'better-sqlite3', 'build', 'Release', 'better_sqlite3.node');
    if (!existsSync(built))
      throw new Error(
        `[cloud-sqlite-driver] no better_sqlite3.node was built for Electron ${electronVersion}.`,
      );
    cpSync(built, keep);
    rmSync(join(modules, 'node-addon-api'), { recursive: true });
  } else {
    if (prebuiltBinding.version !== version(driver))
      throw new Error(
        `[cloud-sqlite-driver] ${prebuiltBinding.path} is better-sqlite3 v${prebuiltBinding.version}, but the CLI ships v${version(driver)}.`,
      );
    cpSync(prebuiltBinding.path, keep);
  }
  for (const entry of ['build', 'src', 'deps'])
    rmSync(join(modules, 'better-sqlite3', entry), { recursive: true, force: true });
  mkdirSync(join(modules, 'better-sqlite3', 'build', 'Release'), { recursive: true });
  cpSync(keep, join(modules, 'better-sqlite3', 'build', 'Release', 'better_sqlite3.node'));
  rmSync(keep);
  console.log(
    `[cloud-sqlite-driver] better-sqlite3 v${version(driver)} ${prebuiltBinding === undefined ? 'built' : `staged from ${prebuiltBinding.path}`} for Electron ${electronVersion} (${arch}) → ${relative(DESKTOP_ROOT, modules)}`,
  );
}
