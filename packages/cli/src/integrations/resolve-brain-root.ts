import { realpathSync } from 'node:fs';
import { homedir as nodeHomedir } from 'node:os';
import { dirname, resolve } from 'node:path';
import { isHomeDir, isProjectRoot } from '@inkeep/openknowledge-server/cli-support';

export { isHomeDir };

const ANCESTOR_WALK_DEPTH_LIMIT = 30;

export interface ResolveBrainRootResult {
  readonly projectRoot: string;
  readonly ancestorPromoted: boolean;
}

export interface ResolveBrainRootOptions {
  homeDir?: string;
}

export function resolveBrainRoot(
  cwd: string,
  opts: ResolveBrainRootOptions = {},
): ResolveBrainRootResult {
  const home = opts.homeDir ?? nodeHomedir();

  const absCwd = resolve(cwd);
  let realCwd: string;
  try {
    realCwd = realpathSync(absCwd);
  } catch {
    realCwd = absCwd;
  }

  let cursor = realCwd;
  let depth = 0;
  while (depth < ANCESTOR_WALK_DEPTH_LIMIT) {
    if (cursor === home || cursor === '/' || cursor === '') break;
    if (isProjectRoot(cursor)) {
      return {
        projectRoot: cursor,
        ancestorPromoted: cursor !== realCwd,
      };
    }
    const next = dirname(cursor);
    if (next === cursor) break;
    cursor = next;
    depth += 1;
  }

  return {
    projectRoot: realCwd,
    ancestorPromoted: false,
  };
}
