import type { BigIntStats } from 'node:fs';
import { lstat, mkdir } from 'node:fs/promises';
import { errnoCodeOrUnknown } from './util/cause-code.ts';

type UnreachedPath =
  | { readonly kind: 'missing' }
  | { readonly kind: 'unreadable'; readonly code: string };

export type InspectedFolder =
  | { readonly kind: 'usable'; readonly stats: BigIntStats }
  | { readonly kind: 'link' }
  | { readonly kind: 'not-owned-folder' }
  | UnreachedPath;

export type UploadsFolder =
  | InspectedFolder
  | { readonly kind: 'not-created'; readonly code: string };

export type UnusableFolder = Exclude<UploadsFolder, { readonly kind: 'usable' }>;

export function unreachedPath(error: unknown): UnreachedPath {
  const code = errnoCodeOrUnknown(error);
  return code === 'ENOENT' || code === 'ENOTDIR'
    ? { kind: 'missing' }
    : { kind: 'unreadable', code };
}

export async function inspectOwnedFolder(folder: string): Promise<InspectedFolder> {
  let stats: BigIntStats;
  try {
    stats = await lstat(folder, { bigint: true });
  } catch (error) {
    return unreachedPath(error);
  }
  if (stats.isSymbolicLink()) return { kind: 'link' };
  return stats.isDirectory() &&
    (process.platform === 'win32' || Number(stats.uid) === process.getuid?.())
    ? { kind: 'usable', stats }
    : { kind: 'not-owned-folder' };
}

export async function ensureUploadsFolder(folder: string): Promise<UploadsFolder> {
  try {
    await mkdir(folder, { recursive: true, mode: 0o700 });
  } catch (error) {
    const found = await inspectOwnedFolder(folder);
    return found.kind === 'missing'
      ? { kind: 'not-created', code: errnoCodeOrUnknown(error) }
      : found;
  }
  return inspectOwnedFolder(folder);
}
