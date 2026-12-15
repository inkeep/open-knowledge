import { spawnSync } from 'node:child_process';
import {
  copyFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const REGISTRY = 'https://registry.npmjs.org/';
const MINIMUM_NPM_MAJOR = 11;
const CANARY_BEFORE = '2000-01-01T00:00:00.000Z';
const pluginDir = fileURLToPath(new URL('../plugin', import.meta.url));
const manifestFile = join(pluginDir, 'package.json');
const workspaceFile = fileURLToPath(new URL('../../../pnpm-workspace.yaml', import.meta.url));

function fail(message) {
  process.stderr.write(`${message}\n`);
  process.exit(1);
}

function npmCli() {
  const besideNode = join(dirname(process.execPath), '..', 'lib', 'node_modules', 'npm', 'bin');
  const candidates = [
    join(besideNode, 'npm-cli.js'),
    ...(process.env.PATH ?? '')
      .split(delimiter)
      .map((dir) => join(dir, 'npm'))
      .filter((file) => existsSync(file))
      .map((file) => realpathSync(file)),
  ];
  const found = candidates.find((file) => file.endsWith('npm-cli.js') && existsSync(file));
  if (found === undefined) fail('No npm-cli.js found beside this Node or on PATH');
  return found;
}

function releaseAgeMinutes() {
  const match = /^minimumReleaseAge:\s*(\d+)\s*$/m.exec(readFileSync(workspaceFile, 'utf8'));
  if (match === null) fail(`No minimumReleaseAge in ${workspaceFile}`);
  return Number(match[1]);
}

const scratch = mkdtempSync(join(tmpdir(), 'ok-slidev-lock-'));
const userConfig = join(scratch, 'user.npmrc');
const globalConfig = join(scratch, 'global.npmrc');
writeFileSync(userConfig, '');
writeFileSync(globalConfig, '');
process.on('exit', () => rmSync(scratch, { recursive: true, force: true }));
const cli = npmCli();
const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^npm_/i.test(key)));

function npm(args, cwd) {
  return spawnSync(
    process.execPath,
    [
      cli,
      ...args,
      `--registry=${REGISTRY}`,
      `--userconfig=${userConfig}`,
      `--globalconfig=${globalConfig}`,
      '--no-audit',
      '--no-fund',
      '--update-notifier=false',
    ],
    { cwd, env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] },
  );
}

function npmOrFail(args, cwd) {
  const result = npm(args, cwd);
  if (result.error) throw result.error;
  if (result.status !== 0) fail(`npm ${args.join(' ')} exited ${result.status}\n${result.stderr}`);
  return result.stdout;
}

function diskBytes(dir) {
  let total = 0;
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name);
    const stats = lstatSync(path);
    total += stats.blocks === undefined ? stats.size : stats.blocks * 512;
    if (entry.isDirectory()) total += diskBytes(path);
  }
  return total;
}

function refuseIgnoredCooldown(dependencies) {
  const canary = join(scratch, 'canary');
  mkdirSync(canary);
  const pinned = Object.entries(dependencies)[0];
  writeFileSync(
    join(canary, 'package.json'),
    `${JSON.stringify({ name: 'ok-slidev-lock-canary', private: true, dependencies: Object.fromEntries([pinned]) })}\n`,
  );
  const result = npm(
    ['install', '--package-lock-only', '--ignore-scripts', `--before=${CANARY_BEFORE}`],
    canary,
  );
  if (result.error) throw result.error;
  if (result.status === 0)
    fail(`npm ${version} ignored --before: it resolved ${pinned.join('@')} as of ${CANARY_BEFORE}`);
  if (!result.stderr.includes('ETARGET'))
    fail(`npm could not check that it honors --before:\n${result.stderr}`);
}

const version = npmOrFail(['--version'], scratch).trim();
if (Number(version.split('.')[0]) < MINIMUM_NPM_MAJOR)
  fail(`npm ${version} is older than ${MINIMUM_NPM_MAJOR}; run this with the pinned Node`);
const manifest = JSON.parse(readFileSync(manifestFile, 'utf8'));
refuseIgnoredCooldown(manifest.dependencies);

const before = new Date(Date.now() - releaseAgeMinutes() * 60_000).toISOString();
const resolved = join(scratch, 'resolved');
mkdirSync(resolved);
copyFileSync(manifestFile, join(resolved, 'package.json'));
npmOrFail(['install', '--package-lock-only', '--ignore-scripts', `--before=${before}`], resolved);
copyFileSync(join(resolved, 'package-lock.json'), join(pluginDir, 'package-lock.json'));

const measured = join(scratch, 'measured');
const cache = join(scratch, 'cache');
mkdirSync(measured);
copyFileSync(manifestFile, join(measured, 'package.json'));
copyFileSync(join(pluginDir, 'package-lock.json'), join(measured, 'package-lock.json'));
npmOrFail(['ci', '--ignore-scripts', '--omit=dev', `--cache=${cache}`], measured);
const downloadMB = Math.ceil(diskBytes(join(cache, '_cacache', 'content-v2')) / 1_000_000);
const installedMB = Math.ceil(diskBytes(join(measured, 'node_modules')) / 1_000_000);
writeFileSync(
  manifestFile,
  `${JSON.stringify({ ...manifest, openKnowledge: { downloadMB, installedMB } }, null, 2)}\n`,
);
process.stdout.write(
  `Locked with npm ${version}, packages published before ${before}; download ${downloadMB} MB, installed ${installedMB} MB\n`,
);
