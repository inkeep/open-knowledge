import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

export const SINGLE_NOTARIZER_ARG = '--config.mac.notarize=false';

function afterSignNotarizes(cwd) {
  const afterSign = join(cwd, 'scripts', 'afterSign.mjs');
  return existsSync(afterSign) && readFileSync(afterSign, 'utf8').includes('@electron/notarize');
}

function withSingleNotarizer(cwd, args) {
  if (!args.includes('--mac') || args.includes(SINGLE_NOTARIZER_ARG)) return args;
  return afterSignNotarizes(cwd) ? [...args, SINGLE_NOTARIZER_ARG] : args;
}

export function desktopCompileScript(
  cwd,
  read = (path) => readFileSync(path, 'utf8'),
  exists = existsSync,
) {
  const { scripts } = JSON.parse(read(join(cwd, 'package.json')));
  const modern = scripts?.['build:desktop:official'];
  const compiler = exists(join(cwd, 'scripts', 'compile-desktop.mjs'));
  if (
    typeof modern === 'string' &&
    modern.includes('compile-desktop.mjs official build') &&
    compiler &&
    exists(join(cwd, 'scripts', 'run-electron-builder.mjs'))
  )
    return 'build:desktop:official';
  if (
    modern === undefined &&
    !compiler &&
    scripts?.['build:desktop']?.includes('electron-vite build')
  )
    return 'build:desktop';
  throw new Error('Incomplete desktop checkout. Cannot select a distribution build.');
}

export function packagingInvocation({ cwd, args: requestedArgs, variant }) {
  desktopCompileScript(cwd);
  const args = withSingleNotarizer(cwd, requestedArgs);
  const launcher = join(cwd, 'scripts', 'run-electron-builder.mjs');
  if (existsSync(launcher)) return [launcher, ...args];
  if (variant !== 'stable')
    throw new Error(
      'This source predates product variants; only its original Stable identity can be packaged',
    );
  const legacyArgs = args.includes('--linux')
    ? [...args, '--config', 'electron-builder.linux.yml']
    : args;
  return [join(cwd, 'node_modules', 'electron-builder', 'cli.js'), ...legacyArgs];
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  if (!process.env.npm_config_user_agent?.startsWith('pnpm/')) {
    throw new Error(
      'Run desktop packaging through pnpm exec node so dependency collection uses pnpm',
    );
  }
  const result = spawnSync(
    process.execPath,
    packagingInvocation({
      cwd: resolve(process.cwd()),
      args: process.argv.slice(2),
      variant: process.env.OK_DESKTOP_VARIANT,
    }),
    { stdio: 'inherit', env: process.env },
  );
  if (result.error) throw result.error;
  if (result.signal) throw new Error(`Desktop packaging terminated by ${result.signal}`);
  process.exit(result.status ?? 1);
}
