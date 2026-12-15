import { type BigIntStats, lstatSync, readlinkSync } from 'node:fs';
import { join, posix, resolve, win32 } from 'node:path';
import { isAbsoluteLinkTarget } from '@inkeep/openknowledge-core/route-admit';
import {
  tracedMkdirSync,
  tracedSymlinkSync,
  tracedUnlinkSync,
} from '@inkeep/openknowledge-server/fs-traced';
import { isErrno, isLocalReadUnavailable, isMissingEntry } from './errno.ts';
import { type FileId, fileIdOf } from './file-id.ts';
import { WriteEscapeError } from './folder-escape.ts';
import { contentFingerprint, mirrorContent } from './managed-copies.ts';
import type { SymlinkDiskForm, SymlinkDiskType } from './symlink-custody.ts';

export type DiskLinkTargetKind = 'folder' | 'file' | 'unknown';

export type DiskEntry =
  | { readonly kind: 'absent' }
  | { readonly kind: 'not-link' }
  | {
      readonly kind: 'link';
      readonly target: string;
      readonly diskTarget: string;
      readonly targetKind: DiskLinkTargetKind;
      readonly fileId: FileId;
    }
  | { readonly kind: 'outside'; readonly diskTarget: string }
  | { readonly kind: 'loop'; readonly diskTarget: string }
  | { readonly kind: 'unreadable'; readonly error: unknown };

export interface WrittenDiskLink {
  readonly diskForm: SymlinkDiskForm;
  readonly diskTarget: string;
  readonly diskType: SymlinkDiskType;
  readonly fileId: FileId;
}

export type DiskLinkRemoval = 'removed' | 'absent' | 'not-link';

export interface DiskLinkFs {
  readonly lstat: (path: string) => BigIntStats;
  readonly readlink: (path: string) => string;
  readonly mkdir: (path: string) => void;
  readonly symlink: (target: string, path: string, type: SymlinkDiskType | 'junction') => void;
  readonly unlink: (path: string) => void;
}

export const NODE_DISK_LINK_FS: DiskLinkFs = {
  lstat: (path) => lstatSync(path, { bigint: true }),
  readlink: (path) => readlinkSync(path),
  mkdir: (path) => {
    tracedMkdirSync(path);
  },
  symlink: tracedSymlinkSync,
  unlink: tracedUnlinkSync,
};

const WINDOWS = process.platform === 'win32';
const MAX_LINK_HOPS = 40;

export function linkTargetInFolder(
  diskTarget: string,
  linkRelPath: string,
  canonicalRoot: string,
  windows = WINDOWS,
): string | null {
  const linkFolder = posix.dirname(linkRelPath);
  let target = windows ? diskTarget.replaceAll('\\', '/') : diskTarget;
  const absolute = windows ? win32.isAbsolute(diskTarget) : posix.isAbsolute(diskTarget);
  if (!absolute && isAbsoluteLinkTarget(diskTarget)) return null;
  if (absolute) {
    const fromRoot = windows
      ? win32.relative(canonicalRoot, diskTarget).replaceAll('\\', '/')
      : posix.relative(canonicalRoot, diskTarget);
    if (climbsOut(fromRoot) || posix.isAbsolute(fromRoot) || win32.isAbsolute(fromRoot)) {
      return null;
    }
    target = posix.relative(linkFolder, fromRoot) || '.';
  }
  return climbsOut(posix.normalize(posix.join(linkFolder, target))) ? null : target;
}

export function classifyDiskEntry(
  canonicalRoot: string,
  relPath: string,
  fs: DiskLinkFs = NODE_DISK_LINK_FS,
): DiskEntry {
  try {
    return readDiskEntry(canonicalRoot, relPath, fs);
  } catch (error) {
    if (isLocalReadUnavailable(error)) return { kind: 'unreadable', error };
    throw error;
  }
}

function readDiskEntry(canonicalRoot: string, relPath: string, fs: DiskLinkFs): DiskEntry {
  if (parentCrossesLink(canonicalRoot, relPath, fs)) return { kind: 'absent' };
  const path = join(canonicalRoot, relPath);
  const stats = lstatOrNull(path, fs);
  if (stats === null) return { kind: 'absent' };
  if (!stats.isSymbolicLink()) return { kind: 'not-link' };
  const read = readDiskTarget(path, fs);
  if (read.kind !== 'read') return read;
  const { diskTarget } = read;
  const target = linkTargetInFolder(diskTarget, relPath, canonicalRoot);
  if (target === null) return { kind: 'outside', diskTarget };
  const { kind } = resolveInFolder(canonicalRoot, relPath, target, fs);
  if (kind === 'outside' || kind === 'loop') return { kind, diskTarget };
  return { kind: 'link', target, diskTarget, targetKind: kind, fileId: fileIdOf(stats) };
}

export function linkEscapes(
  canonicalRoot: string,
  relPath: string,
  target: string,
  fs: DiskLinkFs = NODE_DISK_LINK_FS,
  pendingLink?: { readonly path: string; readonly target: string },
): boolean {
  return (
    isAbsoluteLinkTarget(target) ||
    linkTargetInFolder(target, relPath, canonicalRoot) === null ||
    resolveInFolder(canonicalRoot, relPath, target, fs, pendingLink).kind === 'outside'
  );
}

export function writeDiskLink(
  canonicalRoot: string,
  relPath: string,
  target: string,
  fs: DiskLinkFs = NODE_DISK_LINK_FS,
): WrittenDiskLink {
  if (linkEscapes(canonicalRoot, relPath, target, fs))
    throw new WriteEscapeError(relPath, 'symlink-escape');
  ensureParentFolders(canonicalRoot, relPath, fs);
  const resolved = resolvedTarget(canonicalRoot, relPath, target, fs);
  const diskType = resolved?.kind === 'folder' ? 'dir' : 'file';
  const path = join(canonicalRoot, relPath);
  try {
    fs.symlink(target, path, diskType);
  } catch (error) {
    if (resolved === null || !symlinkRefused(error)) throw error;
    if (diskType === 'dir' && writeJunction(canonicalRoot, relPath, target, fs))
      return writtenLink(path, 'junction', diskType, fs);
    mirrorContent(canonicalRoot, resolved.relPath, relPath);
    return {
      diskForm: 'managed-copy',
      diskTarget: contentFingerprint(canonicalRoot, relPath) ?? '',
      diskType,
      fileId: fileIdOf(fs.lstat(path)),
    };
  }
  return writtenLink(path, 'symlink', diskType, fs);
}

export function resolvedTarget(
  canonicalRoot: string,
  linkRelPath: string,
  target: string,
  fs: DiskLinkFs = NODE_DISK_LINK_FS,
): { readonly kind: 'folder' | 'file'; readonly relPath: string } | null {
  const resolved = resolveInFolder(canonicalRoot, linkRelPath, target, fs);
  return resolved.kind === 'folder' || resolved.kind === 'file'
    ? { kind: resolved.kind, relPath: resolved.relPath }
    : null;
}

function writeJunction(
  canonicalRoot: string,
  relPath: string,
  target: string,
  fs: DiskLinkFs,
): boolean {
  try {
    fs.symlink(
      resolve(canonicalRoot, posix.join(posix.dirname(relPath), target)),
      join(canonicalRoot, relPath),
      'junction',
    );
    return true;
  } catch (error) {
    if (symlinkRefused(error)) return false;
    throw error;
  }
}

function writtenLink(
  path: string,
  diskForm: SymlinkDiskForm,
  diskType: SymlinkDiskType,
  fs: DiskLinkFs,
): WrittenDiskLink {
  return { diskForm, diskTarget: fs.readlink(path), diskType, fileId: fileIdOf(fs.lstat(path)) };
}

function symlinkRefused(error: unknown): boolean {
  const code = (error as NodeJS.ErrnoException).code;
  return code === 'EPERM' || code === 'EACCES';
}

export function removeDiskLink(
  canonicalRoot: string,
  relPath: string,
  fs: DiskLinkFs = NODE_DISK_LINK_FS,
): DiskLinkRemoval {
  if (parentCrossesLink(canonicalRoot, relPath, fs)) return 'absent';
  const path = join(canonicalRoot, relPath);
  const stats = lstatOrNull(path, fs);
  if (stats === null) return 'absent';
  if (!stats.isSymbolicLink()) return 'not-link';
  fs.unlink(path);
  return 'removed';
}

function climbsOut(relPath: string): boolean {
  return relPath === '..' || relPath.startsWith('../');
}

function segments(relPath: string): string[] {
  return relPath.split('/').filter((part) => part !== '' && part !== '.');
}

function lstatOrNull(path: string, fs: DiskLinkFs): BigIntStats | null {
  try {
    return fs.lstat(path);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === 'ENOENT' || code === 'ENOTDIR') return null;
    throw error;
  }
}

function readDiskTarget(
  path: string,
  fs: DiskLinkFs,
):
  | { readonly kind: 'read'; readonly diskTarget: string }
  | { readonly kind: 'absent' | 'not-link' } {
  try {
    return { kind: 'read', diskTarget: fs.readlink(path) };
  } catch (error) {
    if (isErrno(error, 'EINVAL')) return { kind: 'not-link' };
    if (isMissingEntry(error)) return { kind: 'absent' };
    throw error;
  }
}

function parentCrossesLink(canonicalRoot: string, relPath: string, fs: DiskLinkFs): boolean {
  const parent = segments(posix.dirname(relPath));
  for (let depth = 1; depth <= parent.length; depth++) {
    const stats = lstatOrNull(join(canonicalRoot, ...parent.slice(0, depth)), fs);
    if (stats === null) return false;
    if (stats.isSymbolicLink() || !stats.isDirectory()) return true;
  }
  return false;
}

function ensureParentFolders(canonicalRoot: string, relPath: string, fs: DiskLinkFs): void {
  const parent = segments(posix.dirname(relPath));
  for (let depth = 1; depth <= parent.length; depth++) {
    const path = join(canonicalRoot, ...parent.slice(0, depth));
    const stats = lstatOrNull(path, fs);
    if (stats === null) fs.mkdir(path);
    else if (stats.isSymbolicLink() || !stats.isDirectory()) {
      throw new WriteEscapeError(relPath, 'symlink-alias');
    }
  }
}

function climbsOutLexically(resolved: readonly string[], pending: readonly string[]): boolean {
  let depth = resolved.length;
  for (const part of pending) {
    if (part === '' || part === '.') continue;
    if (part !== '..') depth += 1;
    else if (depth === 0) return true;
    else depth -= 1;
  }
  return false;
}

function resolveInFolder(
  canonicalRoot: string,
  linkRelPath: string,
  target: string,
  fs: DiskLinkFs,
  pendingLink?: { readonly path: string; readonly target: string },
): { readonly kind: DiskLinkTargetKind | 'outside' | 'loop'; readonly relPath: string } {
  let resolved = segments(posix.dirname(linkRelPath));
  let pending = target.split('/');
  let kind: DiskLinkTargetKind = 'folder';
  let hops = 0;
  const ended = (end: DiskLinkTargetKind | 'outside' | 'loop') => ({
    kind: end,
    relPath: resolved.join('/'),
  });
  const unresolved = (part: string) =>
    ended(climbsOutLexically(resolved, [part, ...pending]) ? 'outside' : 'unknown');
  for (let part = pending.shift(); part !== undefined; part = pending.shift()) {
    if (part === '' || part === '.') continue;
    if (kind === 'file') return unresolved(part);
    if (part === '..') {
      if (resolved.length === 0) return ended('outside');
      resolved = resolved.slice(0, -1);
      continue;
    }
    const candidate = [...resolved, part];
    const path = join(canonicalRoot, ...candidate);
    const pendingTarget = candidate.join('/') === pendingLink?.path ? pendingLink.target : null;
    const stats = pendingTarget === null ? lstatOrNull(path, fs) : null;
    if (pendingTarget === null && stats === null) return unresolved(part);
    if (stats !== null && !stats.isSymbolicLink()) {
      resolved = candidate;
      kind = stats.isDirectory() ? 'folder' : 'file';
      continue;
    }
    hops += 1;
    if (hops > MAX_LINK_HOPS) return ended('loop');
    const read =
      pendingTarget === null
        ? readDiskTarget(path, fs)
        : { kind: 'read' as const, diskTarget: pendingTarget };
    if (read.kind !== 'read') return unresolved(part);
    const next = linkTargetInFolder(read.diskTarget, candidate.join('/'), canonicalRoot);
    if (next === null) return ended('outside');
    pending = [...next.split('/'), ...pending];
  }
  return ended(kind);
}
