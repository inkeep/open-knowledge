import { realpathSync, statSync } from 'node:fs';
import { basename, dirname, join, posix, resolve } from 'node:path';
import { HOST_NAME_RULES, type HostNameRules, refusesHostName } from './windows-names.ts';

export class SymlinkCycleError extends Error {
  readonly path: string;

  constructor(path: string, options?: { cause?: unknown }) {
    super(`Symlink cycle while resolving '${path}'.`, options);
    this.name = 'SymlinkCycleError';
    this.path = path;
  }
}

export interface FolderResolution {
  readonly escaped: boolean;
  readonly canonical: string;
}

const CASE_INSENSITIVE_FS = process.platform === 'darwin' || process.platform === 'win32';

export function isSamePath(a: string, b: string): boolean {
  return CASE_INSENSITIVE_FS ? foldPathForComparison(a) === foldPathForComparison(b) : a === b;
}

export function foldPathForComparison(p: string): string {
  return p.normalize('NFC').toLowerCase();
}

function isDirectory(absPath: string): boolean {
  try {
    return statSync(absPath).isDirectory();
  } catch {
    return false;
  }
}

const BACKSLASH_SEPARATES_PATHS = process.platform === 'win32';

export function toPosix(p: string): string {
  return BACKSLASH_SEPARATES_PATHS ? p.replace(/\\/g, '/') : p;
}

function climbsOutOfFolder(relPath: string): boolean {
  const normalized = posix.normalize(toPosix(relPath));
  return normalized === '..' || normalized.startsWith('../');
}

export function isWithinFolder(child: string, parent: string): boolean {
  const c = toPosix(child);
  const p = toPosix(parent);
  return c === p || c.startsWith(`${p}/`);
}

export function resolveWithinFolder(rawPath: string, canonicalFolder: string): FolderResolution {
  let canonical: string;
  try {
    canonical = realpathSync(rawPath);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === 'ENOENT') {
      canonical = rawPath;
    } else if (code === 'ELOOP') {
      throw new SymlinkCycleError(rawPath, { cause: err });
    } else {
      throw err;
    }
  }
  return { escaped: !isWithinFolder(canonical, canonicalFolder), canonical };
}

export const WRITE_TARGET_REFUSED = 'write-target-refused';

export type WriteRefusal =
  | 'path-traversal'
  | 'symlink-escape'
  | 'symlink-alias'
  | 'not-a-file'
  | 'host-name';

export type ReadRefusal = Exclude<WriteRefusal, 'host-name'> | 'symlink-cycle';

export class ReadEscapeError extends Error {
  readonly relPath: string;
  readonly refusal: ReadRefusal;

  constructor(relPath: string, refusal: ReadRefusal) {
    super(`Refused to read '${relPath}': ${refusal}.`);
    this.name = 'ReadEscapeError';
    this.relPath = relPath;
    this.refusal = refusal;
  }
}

export class WriteEscapeError extends Error {
  readonly relPath: string;
  readonly refusal: WriteRefusal;

  constructor(relPath: string, refusal: WriteRefusal, options?: { cause?: unknown }) {
    super(`Refused a write to '${relPath}': ${refusal}.`, options);
    this.name = 'WriteEscapeError';
    this.relPath = relPath;
    this.refusal = refusal;
  }
}

export function resolveWriteTargetWithinFolder(
  relPath: string,
  boundFolder: string,
  hostNames: HostNameRules = HOST_NAME_RULES,
): string {
  if (climbsOutOfFolder(relPath)) throw new WriteEscapeError(relPath, 'path-traversal');
  if (refusesHostName(relPath, hostNames)) throw new WriteEscapeError(relPath, 'host-name');
  let canonicalFolder: string;
  try {
    canonicalFolder = realpathSync(boundFolder);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === 'ELOOP') throw new SymlinkCycleError(boundFolder, { cause: err });
    if (code !== 'ENOENT') throw err;
    canonicalFolder = boundFolder;
  }
  const requested = resolve(canonicalFolder, relPath);
  if (!isWithinFolder(requested, canonicalFolder)) {
    throw new WriteEscapeError(relPath, 'path-traversal');
  }

  const missing: string[] = [];
  for (let probe = requested; ; probe = dirname(probe)) {
    let canonical: string;
    try {
      canonical = realpathSync(probe);
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code === 'ELOOP') throw new SymlinkCycleError(probe, { cause: err });
      if (code !== 'ENOENT') throw err;
      missing.unshift(basename(probe));
      continue;
    }
    const target = missing.length === 0 ? canonical : join(canonical, ...missing);
    if (!isWithinFolder(target, canonicalFolder)) {
      throw new WriteEscapeError(relPath, 'symlink-escape');
    }
    if (missing.length === 0 && isDirectory(canonical)) {
      throw new WriteEscapeError(relPath, 'not-a-file');
    }
    if (!isSamePath(target, requested)) {
      throw new WriteEscapeError(relPath, 'symlink-alias');
    }
    return requested;
  }
}
