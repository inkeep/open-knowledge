import { accessSync, constants as fsConstants, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { delimiter, isAbsolute, join } from 'node:path';
import { canonicalizeForCompare } from '../util/canonicalize-for-compare.ts';

export function isRunnableFile(path: string): boolean {
  try {
    if (!statSync(path).isFile()) return false;
    if (process.platform !== 'win32') accessSync(path, fsConstants.X_OK);
    return true;
  } catch {
    return false;
  }
}

export interface DeveloperToolShim {
  readonly path: string;
  readonly developerDirectoryGits: readonly string[];
}

const MAC_DEVELOPER_DIRECTORIES = [
  '/var/db/xcode_select_link',
  '/var/select/developer_dir',
  '/Applications/Xcode.app/Contents/Developer',
  '/Library/Developer/CommandLineTools',
] as const;

export function developerToolGitShim(
  env: Readonly<Record<string, string | undefined>> = process.env,
): DeveloperToolShim | null {
  if (process.platform !== 'darwin') return null;
  const selected = env.DEVELOPER_DIR?.trim();
  const directories = selected
    ? [selected, join(selected, 'Contents', 'Developer'), ...MAC_DEVELOPER_DIRECTORIES]
    : MAC_DEVELOPER_DIRECTORIES;
  return {
    path: '/usr/bin/git',
    developerDirectoryGits: directories.map((directory) => join(directory, 'usr', 'bin', 'git')),
  };
}

export function isGitShimWithoutDeveloperTools(
  path: string,
  shim: DeveloperToolShim | null,
): boolean {
  return (
    shim !== null &&
    canonicalizeForCompare(path) === canonicalizeForCompare(shim.path) &&
    !shim.developerDirectoryGits.some(isRunnableFile)
  );
}

export function fallbackPaths(platform: NodeJS.Platform): readonly string[] {
  switch (platform) {
    case 'darwin':
      return [
        '/opt/homebrew/bin/git',
        '/usr/local/bin/git',
        '/Library/Developer/CommandLineTools/usr/bin/git',
        '/usr/bin/git',
      ];
    case 'win32':
      return [
        'C:\\Program Files\\Git\\cmd\\git.exe',
        'C:\\Program Files (x86)\\Git\\cmd\\git.exe',
        join(homedir(), 'scoop', 'apps', 'git', 'current', 'cmd', 'git.exe'),
      ];
    default:
      return [
        '/usr/bin/git',
        '/usr/local/bin/git',
        join(homedir(), '.local', 'bin', 'git'),
        '/snap/bin/git',
      ];
  }
}

export function* gitReadExecutables(
  env: Readonly<NodeJS.ProcessEnv>,
  fallbacks: readonly string[] = fallbackPaths(process.platform),
  shim: DeveloperToolShim | null = developerToolGitShim(env),
): Generator<string, undefined> {
  const pathValue = env.PATH ?? '';
  const name = process.platform === 'win32' ? 'git.exe' : 'git';
  const fromPath = pathValue
    .split(delimiter)
    .map((dir) => dir.trim().replace(/^"(.*)"$/, '$1'))
    .filter((dir) => dir !== '' && isAbsolute(dir))
    .map((dir) => join(dir, name));
  const seen = new Set<string>();
  for (const candidate of [...fromPath, ...fallbacks]) {
    if (!isAbsolute(candidate) || seen.has(candidate)) continue;
    seen.add(candidate);
    if (isRunnableFile(candidate) && !isGitShimWithoutDeveloperTools(candidate, shim))
      yield candidate;
  }
}
