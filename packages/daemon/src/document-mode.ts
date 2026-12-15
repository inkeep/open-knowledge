import { constants } from 'node:fs';
import { lstat, open } from 'node:fs/promises';
import { carriedMode, FILE_PERMISSION_BITS } from './asset-model.ts';
import { isMissingEntry } from './errno.ts';

export type DocumentModeStep =
  | { readonly kind: 'none' }
  | { readonly kind: 'push'; readonly executable: boolean }
  | { readonly kind: 'apply'; readonly executable: boolean }
  | { readonly kind: 'settle'; readonly executable: boolean };

export interface DocumentModeSides {
  readonly local: boolean | undefined;
  readonly base: boolean;
  readonly cloud: boolean;
  readonly outstanding?: boolean;
}

export function documentModeStep({
  local,
  base,
  cloud,
  outstanding,
}: DocumentModeSides): DocumentModeStep {
  if (local === undefined) return { kind: 'none' };
  if (outstanding === undefined && local === base)
    return cloud === base ? { kind: 'none' } : { kind: 'apply', executable: cloud };
  return local === cloud
    ? { kind: 'settle', executable: local }
    : { kind: 'push', executable: local };
}

export function createdExecutable(local: boolean | undefined): { readonly executable?: true } {
  return local === true ? { executable: true } : {};
}

export async function regularFileMode(absPath: string): Promise<number | null> {
  try {
    const stats = await lstat(absPath);
    return stats.isFile() ? stats.mode : null;
  } catch (error) {
    if (isMissingEntry(error)) return null;
    throw error;
  }
}

export function keptMode(mode: number, platform: NodeJS.Platform): number | null {
  return platform === 'win32' ? null : mode & FILE_PERMISSION_BITS;
}

export async function setRegularFileExecutable(
  absPath: string,
  executable: boolean,
): Promise<boolean> {
  const handle = await open(
    absPath,
    constants.O_RDONLY | constants.O_NONBLOCK | (constants.O_NOFOLLOW ?? 0),
  );
  try {
    const stats = await handle.stat();
    if (!stats.isFile()) return false;
    await handle.chmod(carriedMode(stats.mode & FILE_PERMISSION_BITS, executable));
    return true;
  } finally {
    await handle.close();
  }
}
