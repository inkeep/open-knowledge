import { existsSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { resolveHelperBundleBinary } from '@inkeep/openknowledge-core/helper-bundle';
import { PACKAGE_VERSION } from '../constants.ts';
import { NPM_PACKAGE } from '../npm-package.ts';

const APP_CONTENTS_MACOS_RE = /\/[^/]+\.app\/Contents\/MacOS\/[^/]+$/;

export interface MaybeRedirectToHelperBundleInput {
  readonly execPath: string;
  readonly platform: NodeJS.Platform;
  readonly exists: (path: string) => boolean;
}

export function maybeRedirectToHelperBundle(
  input: MaybeRedirectToHelperBundleInput,
): string | null {
  if (input.platform !== 'darwin') return null;
  if (!APP_CONTENTS_MACOS_RE.test(input.execPath)) return null;
  const helperPath = resolveHelperBundleBinary(input.execPath);
  if (!input.exists(helperPath)) return null;
  return helperPath;
}

export interface ResolveSelfSpawnDeps {
  readonly execPath?: string;
  readonly platform?: NodeJS.Platform;
  readonly argv?: readonly string[];
  readonly exists?: (path: string) => boolean;
}

export function resolveSelfSpawn(deps: ResolveSelfSpawnDeps = {}): {
  command: string;
  prefixArgs: readonly string[];
} {
  const execPath = deps.execPath ?? process.execPath;
  const platform = deps.platform ?? process.platform;
  const argv = deps.argv ?? process.argv;
  const exists = deps.exists ?? existsSync;

  const entry = argv[1];
  if (!entry) {
    const spec = `${NPM_PACKAGE}@${PACKAGE_VERSION}`;
    console.warn(
      `[self-spawn] process.argv[1] is empty — falling back to \`npx -y ${spec}\`. ` +
        'This re-introduces the registry-fetch surface that re-exec was fixing. ' +
        `Observed argv: ${JSON.stringify(argv)}`,
    );
    return { command: 'npx', prefixArgs: ['-y', spec] };
  }

  const redirected = maybeRedirectToHelperBundle({ execPath, platform, exists });
  const command = redirected ?? execPath;
  return { command, prefixArgs: [mainCliEntry(entry, exists)] };
}

function mainCliEntry(entry: string, exists: (path: string) => boolean): string {
  const folder = dirname(entry);
  if (basename(entry) !== 'openknowledge.mjs' || basename(folder) !== 'project') return entry;
  const mainCli = join(folder, '..', 'dist', 'cli.mjs');
  return exists(mainCli) ? mainCli : entry;
}
