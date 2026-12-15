import { posix as pathPosix, win32 as pathWin32 } from 'node:path';
import { fallbackPaths } from './git-preflight.ts';

function isPathKey(key: string): boolean {
  return /^path$/i.test(key);
}

export function enrichedSpawnEnv(
  platform: NodeJS.Platform,
  env: Readonly<Record<string, string | undefined>>,
): Record<string, string | undefined> {
  const delimiter = platform === 'win32' ? ';' : ':';
  const dirname = platform === 'win32' ? pathWin32.dirname : pathPosix.dirname;
  let inherited: string | undefined;
  const rest: Record<string, string | undefined> = {};
  for (const [key, value] of Object.entries(env)) {
    if (isPathKey(key)) inherited ??= value;
    else rest[key] = value;
  }
  const segments = [
    ...fallbackPaths(platform).map((path) => dirname(path)),
    ...(inherited ?? '').split(delimiter).filter(Boolean),
  ];
  return { ...rest, PATH: [...new Set(segments)].join(delimiter) };
}
