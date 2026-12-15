import { existsSync } from 'node:fs';
import { dirname, join } from 'node:path';
import type { HostKind } from '../background-host/host/run-host.ts';

export function packagedAppRoot(cliEntry: string): string | null {
  let dir = dirname(cliEntry);
  for (let depth = 0; depth < 8; depth++) {
    if (existsSync(join(dir, 'app.asar'))) return dir;
    const parent = dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  return null;
}

export function hostKindFor(cliEntry: string): HostKind {
  return packagedAppRoot(cliEntry) === null ? 'cli' : 'app';
}

const NPX_CACHE_ENTRY = /[/\\]_npx[/\\][0-9a-f]{16}[/\\]node_modules[/\\]/;

export function runsFromNpxCache(cliEntry: string): boolean {
  return NPX_CACHE_ENTRY.test(cliEntry);
}
