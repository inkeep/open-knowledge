import { lstatSync, realpathSync } from 'node:fs';
import { dirname, isAbsolute, relative, resolve, sep } from 'node:path';

export class BrainPathSafetyError extends Error {
  override readonly name = 'ProjectPathSafetyError';
  readonly code = 'PROJECT_PATH_SAFETY';
}

export function assertBrainPathSafe(targetPath: string, cwd: string): void {
  let leafStat: ReturnType<typeof lstatSync> | undefined;
  try {
    leafStat = lstatSync(targetPath);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
  }
  if (leafStat?.isSymbolicLink()) {
    throw new BrainPathSafetyError(
      `Refusing to write through a symbolic link at ${targetPath}. ` +
        'Remove the symlink and re-run brain setup.',
    );
  }

  assertBrainAncestorsContained(targetPath, cwd);
}

export function assertBrainRemovalSafe(targetPath: string, cwd: string): void {
  assertBrainAncestorsContained(targetPath, cwd);
}

function brainEscape(
  targetPath: string,
): (cursor: string, cursorRealpath: string, realBase: string) => string {
  return (cursor, cursorRealpath, realBase) =>
    `Refusing to write at ${targetPath}: ancestor ${cursor} resolves to ${cursorRealpath}, ` +
    `which is outside the brain folder ${realBase}. A symbolic link in the path likely ` +
    'escapes the brain. Remove the symlink and re-run brain setup.';
}

function assertBrainAncestorsContained(targetPath: string, cwd: string): void {
  assertAncestorsContainedIn(targetPath, cwd);
}

export function assertAncestorsContainedIn(
  targetPath: string,
  base: string,
  escaped: (cursor: string, cursorRealpath: string, realBase: string) => string = brainEscape(
    targetPath,
  ),
): void {
  const cwd = base;
  let realCwd: string;
  try {
    realCwd = realpathSync(cwd);
  } catch {
    realCwd = resolve(cwd);
  }

  let cursor = dirname(targetPath);
  while (cursor.length > 1 && cursor !== sep) {
    let cursorRealpath: string;
    try {
      cursorRealpath = realpathSync(cursor);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
        cursor = dirname(cursor);
        continue;
      }
      throw err;
    }
    const rel = relative(realCwd, cursorRealpath);
    if (rel === '' || (!rel.startsWith('..') && !isAbsolute(rel))) return;
    throw new BrainPathSafetyError(escaped(cursor, cursorRealpath, realCwd));
  }
}
