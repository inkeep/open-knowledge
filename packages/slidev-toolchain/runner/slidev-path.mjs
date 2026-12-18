import { realpathSync } from 'node:fs';
import nodePath from 'node:path';

export function slidevEntryPath(entry) {
  try {
    const resolved = realpathSync.native(entry);
    if (!resolved.startsWith('\\\\')) return resolved;
  } catch (error) {
    if (error.code !== 'EISDIR') throw error;
  }
  return realpathSync(entry);
}

export const slidevPackageRoot = (packageJsonPath, path = nodePath) =>
  path.dirname(packageJsonPath).split(path.sep).join('/');
