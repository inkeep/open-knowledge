import { type ChildProcess, spawn } from 'node:child_process';
import {
  copyFileSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import {
  checkedBuild,
  compiledBuildId,
  desktopBuildInputs,
} from '../../scripts/desktop-build-config.ts';
import { removeTempDirBestEffort } from './temp-dir-cleanup.test-helper';

const desktopRoot = resolve(dirname(fileURLToPath(import.meta.url)), '../..');

export const MAC_MANIFEST = `version: 1.0.0
files:
  - url: OpenKnowledge-arm64.zip
    sha512: abc
    size: 1
path: OpenKnowledge-arm64.zip
sha512: abc
releaseDate: '2026-10-01T00:00:00.000Z'
`;

const fixtures: string[] = [];

const scriptModule = (name: string) =>
  JSON.stringify(pathToFileURL(join(desktopRoot, 'scripts', name)).href);

export const SQLITE_DRIVER_STUB = `
import { writeFileSync } from 'node:fs';
export { SQLITE_DRIVER_STAGING, withCloudSqliteDriver } from ${scriptModule('sqlite-driver.mjs')};
export async function stageCloudSqliteDrivers(args) {
  writeFileSync('sqlite-driver.json', JSON.stringify(args));
}
`;

export const PROJECT_CLI_STUB = `
import { writeFileSync } from 'node:fs';
export { withCloudProjectCli } from ${scriptModule('project-cli.mjs')};
export function buildCloudProjectCli() {
  writeFileSync('project-cli.json', '{}');
}
`;

const MENU_BAR_STUB = `
import { writeFileSync } from 'node:fs';
export { withMenuBar } from ${scriptModule('menubar.mjs')};
export async function buildMenuBarApp(options) {
  writeFileSync('menubar.json', JSON.stringify(options));
  return {
    menuBar: 'menubar/' + options.productName + ' Menu.app',
    launcher: 'menubar/' + options.productName + ' Launcher.app',
    tool: 'menubar/login-item',
  };
}
`;

const children = new Map<ChildProcess, Promise<void>>();

function wrapperChildEnv(
  ambient: NodeJS.ProcessEnv,
  overrides: Record<string, string | undefined>,
): NodeJS.ProcessEnv {
  const overridden = new Set(Object.keys(overrides).map((key) => key.toLowerCase()));
  const env: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(ambient)) {
    if (value !== undefined && !overridden.has(key.toLowerCase())) env[key] = value;
  }
  for (const [key, value] of Object.entries(overrides)) {
    if (value !== undefined) env[key] = value;
  }
  return env;
}

export async function cleanupBuilderFixtures(): Promise<void> {
  for (const [child, closed] of children) {
    if (child.pid !== undefined && child.exitCode === null && child.signalCode === null)
      child.kill();
    await closed;
  }
  children.clear();
  for (const fixture of fixtures.splice(0)) removeTempDirBestEffort(fixture);
}

export async function runBuilder(
  args: string[],
  status = 0,
  signal = false,
  host: NodeJS.Platform | Pick<NodeJS.Process, 'platform' | 'arch'> = process,
  variant = args[0] === '--self' ? 'oss' : 'stable',
  scripts: Record<string, string> = {},
  writesMacManifest = true,
  extraFiles: readonly string[] = [],
  packageManager: 'script' | 'native' | 'unset' = 'script',
  {
    omit,
    manifestChanges,
    purpose = 'distribution',
    buildVersion = '',
  }: {
    omit?: string;
    manifestChanges?: Record<string, unknown>;
    purpose?: 'distribution' | 'isolated-qa';
    buildVersion?: string;
  } = {},
) {
  const root = mkdtempSync(join(tmpdir(), 'ok-builder-wrapper-'));
  fixtures.push(root);
  const fixture = join(root, 'desktop');
  for (const file of [
    'scripts/run-electron-builder.mjs',
    'scripts/desktop-variant-config.ts',
    'scripts/desktop-build-config.ts',
    'scripts/mac-update-manifest.ts',
    'scripts/packaging-diagnostics.mjs',
    'scripts/sqlite-build-targets.mjs',
    'src/shared/desktop-variant.ts',
    'package.json',
    'electron-builder.yml',
    'build/installer.nsh',
    'build/deb-postinst.sh',
    'build/deb-postrm.sh',
    'build/entitlements.mac.plist',
    'build/helper-bundle/Info.plist',
    'resources/cli/bin/oss.cmd',
    'resources/cli/bin/oss.ps1',
    'resources/cli/bin/oss-linux.sh',
    'resources/cli/bin/oss-mac.sh',
    'resources/cli/bin/oss-project.sh',
    ...extraFiles,
  ]) {
    const target = join(fixture, file);
    mkdirSync(dirname(target), { recursive: true });
    copyFileSync(join(desktopRoot, file), target);
  }
  for (const dep of ['yaml', '@inkeep/openknowledge-core']) {
    const target = join(fixture, 'node_modules', dep);
    mkdirSync(dirname(target), { recursive: true });
    symlinkSync(realpathSync(join(desktopRoot, 'node_modules', dep)), target, 'junction');
  }
  writeFileSync(
    join(fixture, 'scripts/prepare-sqlite.mjs'),
    `
    import { writeFileSync } from 'node:fs';
    writeFileSync('prepare-sqlite.json', JSON.stringify(process.argv.slice(2)));
  `,
  );
  for (const [name, body] of Object.entries({
    'prepare-platform-natives.mjs': '',
    'stage-parcel-watcher.mjs': '',
    'sqlite-driver.mjs': SQLITE_DRIVER_STUB,
    'project-cli.mjs': PROJECT_CLI_STUB,
    'menubar.mjs': MENU_BAR_STUB,
    ...scripts,
  })) {
    writeFileSync(join(fixture, 'scripts', name), body);
  }
  const builderDir = join(fixture, 'node_modules/electron-builder');
  mkdirSync(builderDir, { recursive: true });
  writeFileSync(
    join(builderDir, 'package.json'),
    JSON.stringify({ name: 'electron-builder', type: 'module' }),
  );
  writeFileSync(
    join(builderDir, 'cli.js'),
    `
    import { mkdirSync, writeFileSync } from 'node:fs';
    if (process.argv.includes('--mac') && process.env.OK_BUILDER_TEST_MAC_MANIFEST === '1') {
      mkdirSync('dist-desktop', { recursive: true });
      writeFileSync('dist-desktop/latest-mac.yml', ${JSON.stringify(MAC_MANIFEST)});
    }
    writeFileSync('invocation.json', JSON.stringify({
      execPath: process.execPath,
      args: process.argv.slice(2),
      entry: process.argv[1],
      cwd: process.cwd(),
      marker: process.env.OK_BUILDER_TEST_MARKER,
    }));
    process.exit(Number(process.env.OK_BUILDER_TEST_STATUS));
  `,
  );
  writeFileSync(
    join(fixture, 'pnpm.cjs'),
    `require('node:fs').writeFileSync('pnpm.json', JSON.stringify(process.argv.slice(2)));`,
  );
  writeFileSync(
    join(fixture, 'run'),
    `import('node:fs').then((fs) => fs.writeFileSync('pnpm.json', JSON.stringify(['run', ...process.argv.slice(2)])));`,
  );
  const npmExecpath = {
    script: join(fixture, 'pnpm.cjs'),
    native: process.execPath,
    unset: undefined,
  }[packageManager];
  const preload = join(fixture, 'platform.mjs');
  writeFileSync(
    preload,
    `
    import childProcess from 'node:child_process';
    import { writeFileSync } from 'node:fs';
    import { syncBuiltinESMExports } from 'node:module';
    Object.defineProperty(process, 'platform', { value: process.env.OK_BUILDER_TEST_PLATFORM });
    Object.defineProperty(process, 'arch', { value: process.env.OK_BUILDER_TEST_ARCH });
    const spawnSync = childProcess.spawnSync;
    childProcess.spawnSync = (command, args, options) => {
      writeFileSync('spawn.json', JSON.stringify({ command, args, shell: options?.shell ?? false, platform: process.platform }));
      return process.env.OK_BUILDER_TEST_SIGNAL === '1'
        ? { status: null, signal: 'SIGTERM' }
        : spawnSync(command, args, options);
    };
    syncBuiltinESMExports();
  `,
  );
  const buildEnv = {
    OK_CLOUD_ORIGIN:
      variant === 'oss' || purpose === 'isolated-qa' ? undefined : 'https://build.example',
    OK_DESKTOP_VARIANT: variant === 'oss' ? '' : variant,
    OK_DESKTOP_SIMULATE_OFFLINE: '',
    OK_DESKTOP_BUILD_PURPOSE: variant === 'oss' ? '' : purpose,
    BUILD_VERSION: buildVersion,
    GITHUB_SHA: '',
  };
  for (const file of [
    'cli/dist/cli.mjs',
    'cli/project/openknowledge.mjs',
    'desktop/out/main/index.js',
  ]) {
    const path = join(root, file);
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, 'export default 42;');
  }
  const main = join(fixture, 'out/main');
  const intent = variant === 'oss' ? 'self' : 'official';
  const checked = checkedBuild(
    intent,
    desktopBuildInputs('build', intent, buildEnv, fixture),
    compiledBuildId(main, join(root, 'cli/dist')),
  );
  writeFileSync(
    join(main, 'desktop-build.json'),
    JSON.stringify({ ...checked.manifest, ...manifestChanges }),
  );
  if (omit) rmSync(join(root, omit));
  const child = spawn(
    process.execPath,
    [
      '--import',
      pathToFileURL(preload).href,
      join(fixture, 'scripts/run-electron-builder.mjs'),
      ...(variant === 'oss' && args[0] !== '--self' ? ['--self'] : []),
      ...args,
    ],
    {
      cwd: fixture,
      env: wrapperChildEnv(process.env, {
        PATH: '',
        npm_execpath: npmExecpath,
        NODE_OPTIONS: '',
        CSC_LINK: '',
        CSC_KEYCHAIN: '',
        ...buildEnv,
        OK_BUILDER_TEST_MARKER: 'forwarded',
        OK_BUILDER_TEST_STATUS: String(status),
        OK_BUILDER_TEST_SIGNAL: signal ? '1' : '0',
        OK_BUILDER_TEST_PLATFORM: typeof host === 'string' ? host : host.platform,
        OK_BUILDER_TEST_ARCH: typeof host === 'string' ? process.arch : host.arch,
        OK_BUILDER_TEST_MAC_MANIFEST: writesMacManifest ? '1' : '0',
      }),
      stdio: ['ignore', 'pipe', 'pipe'],
    },
  );
  children.set(child, new Promise<void>((resolve) => child.once('close', () => resolve())));
  let stderr = '';
  child.stdout.resume();
  child.stderr.setEncoding('utf8');
  child.stderr.on('data', (chunk: string) => {
    stderr += chunk;
  });
  const result = await new Promise<{
    status: number | null;
    signal: NodeJS.Signals | null;
    stderr: string;
  }>((resolve, reject) => {
    child.once('error', reject);
    child.once('close', (status, signal) => resolve({ status, signal, stderr }));
  });
  return { fixture: realpathSync(fixture), result };
}
