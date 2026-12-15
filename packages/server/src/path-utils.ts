import { isAbsolute, type PlatformPath } from 'node:path';

export function toPosix(p: string): string {
  return p.replace(/\\/g, '/');
}

export const BACKSLASH_IS_PATH_SEPARATOR = process.platform === 'win32';

export function toContentSeparators(p: string): string {
  return BACKSLASH_IS_PATH_SEPARATOR ? toPosix(p) : p;
}

export function isWithinDir(child: string, parent: string): boolean {
  const c = toContentSeparators(child);
  const p = toContentSeparators(parent);
  return c === p || c.startsWith(`${p}/`);
}

export function escapesRoot(
  rel: string,
  pathApi: Pick<PlatformPath, 'isAbsolute'> = { isAbsolute },
): boolean {
  const forwardSlashed = toPosix(rel);
  return forwardSlashed === '..' || forwardSlashed.startsWith('../') || pathApi.isAbsolute(rel);
}
