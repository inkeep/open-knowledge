import { createHash } from 'node:crypto';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  compile,
  type DesktopBuild,
  requireMatchingBuild,
} from '@inkeep/openknowledge-core/desktop-build';

export function desktopBuildInputs(
  command: DesktopBuild['command'],
  intent: DesktopBuild['intent'],
  env: NodeJS.ProcessEnv,
  root = process.cwd(),
) {
  const requested = env.OK_DESKTOP_BUILD_PURPOSE;
  if (requested && requested !== 'isolated-qa' && requested !== 'distribution')
    throw new Error('Invalid OK_DESKTOP_BUILD_PURPOSE.');
  const purpose =
    intent === 'self'
      ? 'local'
      : command === 'serve'
        ? 'local-dev'
        : requested === 'isolated-qa'
          ? 'isolated-qa'
          : 'distribution';
  return {
    command,
    purpose,
    rawVariant: env.OK_DESKTOP_VARIANT,
    embeddedOrigin: env.OK_CLOUD_ORIGIN,
    offlineFlag: env.OK_DESKTOP_SIMULATE_OFFLINE,
    buildSha: env.GITHUB_SHA,
    sourceVersion: JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')).version,
    releaseVersion: env.BUILD_VERSION,
  } as const;
}

export function checkedBuild(
  intent: DesktopBuild['intent'],
  inputs: ReturnType<typeof desktopBuildInputs>,
  buildId: string,
  entry?: Parameters<typeof compile>[1]['entry'],
) {
  const result = compile(intent, { ...inputs, buildId, entry });
  if (result.kind === 'refused') throw new Error(result.message);
  return result;
}

export function compiledBuildId(main: string, cli: string) {
  const hash = createHash('sha256');
  for (const { dir, label, extension, entry, missing } of [
    {
      dir: main,
      label: 'main',
      extension: '.js',
      entry: 'index.js',
      missing: 'Missing compiled desktop main entry. Run pnpm run build:desktop first.',
    },
    {
      dir: cli,
      label: 'cli',
      extension: '.mjs',
      entry: 'cli.mjs',
      missing: 'Missing ../cli/dist/cli.mjs. Build the workspace CLI before packaging.',
    },
  ]) {
    const files = readdirSync(dir, { recursive: true, encoding: 'utf8' })
      .filter((file) => file.endsWith(extension))
      .sort();
    if (!files.includes(entry)) throw new Error(missing);
    for (const file of files) {
      const bytes = readFileSync(join(dir, file));
      hash
        .update(JSON.stringify([`${label}/${file.replaceAll('\\', '/')}`, bytes.length]))
        .update(bytes);
    }
  }
  return hash.digest('hex');
}

export function readVerifiedDesktopBuild(
  intent: DesktopBuild['intent'],
  env: NodeJS.ProcessEnv,
  root = process.cwd(),
) {
  const inputs = desktopBuildInputs('build', intent, env, root);
  const main = join(root, 'out/main');
  const expected = checkedBuild(intent, inputs, compiledBuildId(main, join(root, '../cli/dist')));
  const bytes = readFileSync(join(main, 'desktop-build.json'));
  const manifest = requireMatchingBuild(JSON.parse(bytes.toString('utf8')), expected.manifest);
  return { manifest, bytes };
}

export function verifyDesktopBuild(
  intent: DesktopBuild['intent'],
  env: NodeJS.ProcessEnv,
  root = process.cwd(),
) {
  return readVerifiedDesktopBuild(intent, env, root).manifest;
}
