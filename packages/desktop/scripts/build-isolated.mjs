import { execFileSync } from 'node:child_process';
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { gitCleanEnv } from '../../../scripts/git-clean-env.mjs';
import { isolatedBuild } from '../../core/scripts/isolated-build.ts';

if (process.argv.includes('--help')) {
  process.stdout.write(`From a checkout of the desired beta commit, run in the OpenKnowledge workspace:
OK_ISOLATED_BUILD=1 OK_CLOUD_ORIGIN=https://api.example.test OK_SITE_ORIGIN=https://site.example.test pnpm --dir packages/desktop run build:isolated

Packages committed HEAD only, unsigned, for the current platform. Both origins are
required (HTTPS, or HTTP on loopback). Changing either creates a new profile.
Use a separate empty sync folder for each profile. No updates or publication.
Linux requires a working Chromium sandbox (for example, enabled unprivileged
user namespaces); unpacked builds do not install a sandbox helper or AppArmor rules.
Output: packages/desktop/dist-desktop/isolated-<profile>-<revision>/
`);
  process.exit(0);
}

const profile = isolatedBuild(process.env);
const root = fileURLToPath(new URL('../../../', import.meta.url));
const git = (...args) =>
  execFileSync('git', args, { cwd: root, env: gitCleanEnv(), encoding: 'utf8' }).trim();
const revision = git('rev-parse', 'HEAD');
const prefix = git('rev-parse', '--show-prefix');
const output = join(
  root,
  'packages/desktop/dist-desktop',
  `isolated-${profile.id}-${revision.slice(0, 12)}`,
);
if (existsSync(output)) throw new Error(`Internal desktop output already exists: ${output}`);
const temp = mkdtempSync(join(tmpdir(), 'openknowledge-isolated-'));
try {
  const archive = join(temp, 'source.tar');
  git(
    '-C',
    git('rev-parse', '--show-toplevel'),
    'archive',
    '--format=tar',
    '--output',
    archive,
    prefix ? `${revision}:${prefix.slice(0, -1)}` : revision,
  );
  const tar =
    process.platform === 'win32'
      ? join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'tar.exe')
      : 'tar';
  execFileSync(tar, ['-xf', archive, '-C', temp]);
  const profileFile = join(temp, 'packages/core/src/constants/isolated-profile.ts');
  if (!existsSync(profileFile)) throw new Error('HEAD does not support isolated desktop builds.');
  writeFileSync(
    profileFile,
    `export const ISOLATED_PROFILE = ${JSON.stringify(profile)} as const;\n`,
  );
  const { currentDesktopProduct } = await import(
    pathToFileURL(join(temp, 'packages/core/src/constants/product.ts')).href
  );
  const product = currentDesktopProduct();
  if (!product.cliCommandName.endsWith(profile.id)) throw new Error('Internal profile not active.');
  const exe = `${product.productName}.exe`;
  for (const [name, original, replacement] of [
    [
      'ok-linux.sh',
      'openknowledge openknowledge-beta openknowledge-cloud',
      product.linuxExecutableName,
    ],
    [
      'ok.cmd',
      '"OpenKnowledge.exe" "OpenKnowledge Beta.exe" "OpenKnowledge Cloud.exe"',
      `"${exe}"`,
    ],
    [
      'ok.ps1',
      "'OpenKnowledge.exe', 'OpenKnowledge Beta.exe', 'OpenKnowledge Cloud.exe'",
      `'${exe}'`,
    ],
  ]) {
    const path = join(temp, 'packages/desktop/resources/cli/bin', name);
    const template = readFileSync(path, 'utf8');
    if (!template.includes(original)) throw new Error(`Missing executable list in ${name}`);
    writeFileSync(path, template.replace(original, replacement));
  }
  const env = {
    ...gitCleanEnv(),
    GITHUB_SHA: revision,
    OK_DESKTOP_VARIANT: 'cloud',
    OK_DESKTOP_BUILD_PURPOSE: 'isolated-qa',
    OK_CLOUD_ORIGIN: profile.cloudOrigin,
    CSC_IDENTITY_AUTO_DISCOVERY: 'false',
  };
  for (const key of Object.keys(env)) {
    if (
      /^(?:APPLE_|CSC_|WIN_CSC_|GH_TOKEN|GITHUB_TOKEN|TURBO_TOKEN)/i.test(key) &&
      key !== 'CSC_IDENTITY_AUTO_DISCOVERY'
    )
      delete env[key];
  }
  const launcher = process.env.npm_execpath;
  if (!launcher) throw new Error('Use pnpm run build:isolated.');
  const [command, ...entry] = /\.[cm]?js$/i.test(launcher)
    ? [process.execPath, launcher]
    : [launcher];
  const pnpm = (...args) =>
    execFileSync(command, [...entry, ...args], {
      cwd: temp,
      env,
      stdio: 'inherit',
    });
  pnpm('install', '--frozen-lockfile');
  pnpm('exec', 'turbo', 'run', 'build:desktop:dir:official', '--cache=local:rw');
  mkdirSync(dirname(output), { recursive: true });
  const staging = mkdtempSync(join(dirname(output), '.isolated-'));
  try {
    cpSync(join(temp, 'packages/desktop/dist-desktop'), staging, {
      recursive: true,
      verbatimSymlinks: true,
    });
    renameSync(staging, output);
  } finally {
    rmSync(staging, { recursive: true, force: true });
  }
  process.stdout.write(`Isolated desktop: ${output}\n`);
} finally {
  rmSync(temp, { recursive: true, force: true });
}
