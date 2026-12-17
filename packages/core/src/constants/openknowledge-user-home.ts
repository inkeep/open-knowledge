import { realpathSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, join, resolve, sep } from 'node:path';
import { UPLOADS_DIRNAME } from './openknowledge-dir.ts';
import {
  currentDesktopProduct,
  type DesktopProduct,
  PROTECTED_DESKTOP_PRODUCTS,
} from './product.ts';

export function openKnowledgeUserHomeDir(home: string = homedir()): string {
  return join(home, currentDesktopProduct().userHomeDirName);
}

export function currentHomePath(path: string, home: string = homedir()): string {
  const base = resolve(home);
  for (const product of PROTECTED_DESKTOP_PRODUCTS) {
    for (const retired of product.retiredUserHomeDirNames) {
      const root = join(base, retired);
      if (path === root) return join(base, product.userHomeDirName);
      if (path.startsWith(`${root}${sep}`))
        return join(base, product.userHomeDirName, path.slice(root.length + 1));
    }
  }
  return path;
}

export function openKnowledgeUploadsDir(globalDir: string): string {
  return join(realpathSync.native(dirname(globalDir)), basename(globalDir), UPLOADS_DIRNAME);
}

export function uploadsRoot(
  product: Pick<DesktopProduct, 'userHomeDirName'>,
  home: string,
): string {
  return openKnowledgeUploadsDir(join(home, product.userHomeDirName));
}

export function openKnowledgeAgentsDir(globalDir: string): string {
  return join(globalDir, 'agents');
}

function resolvedCreationPath(path: string): string {
  const absolute = resolve(path);
  const missing: string[] = [];
  let existing = absolute;
  for (;;) {
    try {
      return join(realpathSync.native(existing), ...missing);
    } catch (error) {
      if (
        !(error instanceof Error) ||
        !('code' in error) ||
        (error.code !== 'ENOENT' && error.code !== 'ENOTDIR')
      )
        throw error;
      const parent = dirname(existing);
      if (parent === existing) throw error;
      missing.unshift(basename(existing));
      existing = parent;
    }
  }
}

export function cloudStateDirectoryMode(
  directory: string,
  { home }: { home?: string | undefined } = {},
): 0o700 | 0o777 {
  const target = resolvedCreationPath(directory);
  const homes = home === undefined ? [] : [home];
  try {
    homes.push(homedir());
  } catch {}
  return homes.some((base) => {
    return PROTECTED_DESKTOP_PRODUCTS.some((product) => {
      try {
        const root = resolvedCreationPath(join(base, product.userHomeDirName));
        return target === root || target.startsWith(`${root}${sep}`);
      } catch {
        return false;
      }
    });
  })
    ? 0o700
    : 0o777;
}
