import { relative } from 'node:path';
import { isWithinDir, toPosix } from './path-utils.ts';

export function displayPathFor(abs: string, brainDir: string | null, home: string): string {
  if (brainDir !== null && isWithinDir(abs, brainDir)) return toPosix(relative(brainDir, abs));
  if (isWithinDir(abs, home)) return `~/${toPosix(relative(home, abs))}`;
  return toPosix(abs);
}
