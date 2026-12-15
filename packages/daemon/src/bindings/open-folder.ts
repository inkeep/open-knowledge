import { lstatSync } from 'node:fs';
import type { CloudFolderOpenResult } from '@inkeep/openknowledge-core/desktop-bridge';

export type FolderStatKind = 'directory' | 'symlink' | 'other' | 'missing';

export interface OpenBoundFolderDeps {
  readonly statKind: (folder: string) => FolderStatKind;
  readonly realpath: (folder: string) => string;
  readonly openPath: (folder: string) => Promise<string>;
}

export function folderStatKind(folder: string): FolderStatKind {
  try {
    const stat = lstatSync(folder);
    if (stat.isSymbolicLink()) return 'symlink';
    return stat.isDirectory() ? 'directory' : 'other';
  } catch {
    return 'missing';
  }
}

export function isBundleDirectory(folder: string): boolean {
  return folder.toLowerCase().endsWith('.app');
}

export async function openBoundFolder(
  folder: string | null,
  deps: OpenBoundFolderDeps,
): Promise<CloudFolderOpenResult> {
  if (folder === null || folder.length === 0) return { ok: false, reason: 'not-bound' };
  const kind = deps.statKind(folder);
  if (kind === 'missing') return { ok: false, reason: 'folder-missing' };
  if (kind !== 'directory') return { ok: false, reason: 'error' };
  if (isBundleDirectory(folder)) return { ok: false, reason: 'error' };
  let canonical: string;
  try {
    canonical = deps.realpath(folder);
  } catch {
    return { ok: false, reason: 'folder-missing' };
  }
  if (canonical !== folder) return { ok: false, reason: 'error' };
  // STOP: second sanctioned `shell.openPath` call site beside `openAssetSafely` (asset-allowlist.ts) — the argument is the persisted binding's canonical folder, admitted above as a real directory that is its own realpath and not a macOS bundle, never a renderer-supplied path.
  const osError = await deps.openPath(folder);
  return osError.length === 0 ? { ok: true } : { ok: false, reason: 'error' };
}
