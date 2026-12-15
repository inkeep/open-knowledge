import { statSync } from 'node:fs';
import { isAbsolute, join, resolve, sep } from 'node:path';

export type CheckTargetExistsResult = 'exists' | 'missing' | 'unreadable';

function isSafeBrainPath(brainPath: string): boolean {
  if (typeof brainPath !== 'string') return false;
  if (brainPath.length === 0) return false;
  if (brainPath.includes('\0')) return false;
  if (!isAbsolute(brainPath)) return false;
  if (resolve(brainPath) !== brainPath) return false;
  return true;
}

function isSafeTargetPath(path: string): boolean {
  if (typeof path !== 'string') return false;
  if (path.length === 0) return false;
  if (isAbsolute(path)) return false;
  if (path.includes('\\')) return false;
  // biome-ignore lint/suspicious/noControlCharactersInRegex: control chars are exactly what we want to reject
  if (/[\x00-\x1F\x7F]/.test(path)) return false;
  const segments = path.split('/');
  if (segments.some((s) => s === '' || s === '..' || s === '.git')) return false;
  return true;
}

function joinContained(brainPath: string, path: string): string | null {
  const joined = resolve(join(brainPath, path));
  const brainResolved = resolve(brainPath);
  const brainWithSep = brainResolved.endsWith(sep) ? brainResolved : brainResolved + sep;
  if (joined === brainResolved) return joined;
  if (!joined.startsWith(brainWithSep)) return null;
  return joined;
}

export function checkTargetExists(
  brainPath: string,
  kind: 'doc' | 'folder',
  path: string,
): CheckTargetExistsResult {
  if (!isSafeBrainPath(brainPath)) return 'unreadable';
  if (!isSafeTargetPath(path)) return 'unreadable';
  const fullPath = joinContained(brainPath, path);
  if (fullPath === null) return 'unreadable';
  let stat: ReturnType<typeof statSync>;
  try {
    stat = statSync(fullPath);
  } catch (err) {
    if (
      typeof err === 'object' &&
      err !== null &&
      'code' in err &&
      (err as { code?: unknown }).code === 'ENOENT'
    ) {
      return 'missing';
    }
    return 'unreadable';
  }
  const matches = kind === 'folder' ? stat.isDirectory() : stat.isFile();
  if (!matches) return 'missing';
  return 'exists';
}
