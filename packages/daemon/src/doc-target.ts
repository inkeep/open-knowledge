import { type BigIntStats, constants, realpath as realpathCallback } from 'node:fs';
import { type FileHandle, lstat, open, readlink, realpath } from 'node:fs/promises';
import { basename, dirname, isAbsolute, resolve, sep } from 'node:path';
import { promisify } from 'node:util';
import { resolveDiskSpelling } from './disk-spelling.ts';
import { isErrno, isMissingEntry } from './errno.ts';
import { isSamePath, isWithinFolder, type ReadRefusal } from './folder-escape.ts';
import type { FileObservation } from './publication.ts';

export type DocLocation =
  | { readonly kind: 'found'; readonly diskRelPath: string }
  | { readonly kind: 'absent' }
  | { readonly kind: 'refused'; readonly refusal: ReadRefusal }
  | { readonly kind: 'undetermined'; readonly cause: Error };

export type DocTarget =
  | {
      readonly kind: 'found';
      readonly diskRelPath: string;
      readonly absPath: string;
      readonly bytes: Uint8Array;
      readonly text: string;
      readonly file: FileObservation;
      readonly mode: number;
    }
  | Exclude<DocLocation, { readonly kind: 'found' }>;

export interface UnadmittedDoc<R> {
  readonly kind: 'unadmitted';
  readonly diskRelPath: string;
  readonly size: number;
  readonly refusal: R;
}

export interface DocAdmission<R> {
  readonly atSize: (size: number) => R | undefined;
  readonly ofBytes?: (bytes: Uint8Array) => R | undefined;
}

interface ReadAdmission<O> {
  readonly atSize: (diskRelPath: string, size: bigint) => O | undefined;
  readonly ofBytes: (diskRelPath: string, bytes: Uint8Array) => O | undefined;
}

export interface SizedDoc {
  readonly kind: 'sized';
  readonly diskRelPath: string;
  readonly size: number;
}

export type FoundLocation = Extract<DocLocation, { readonly kind: 'found' }>;

export type FoundDoc = Extract<DocTarget, { readonly kind: 'found' }>;

type Unfound = Exclude<DocTarget, { readonly kind: 'found' }>;

export interface ContainedFile {
  readonly kind: 'opened';
  readonly diskRelPath: string;
  readonly absPath: string;
  readonly size: number;
  readonly handle: FileHandle;
}

export type ContainedOpen = ContainedFile | Unfound;

export interface DocReadFs {
  realpath(path: string): Promise<string>;
  lstat(path: string): Promise<BigIntStats>;
  readlink(path: string): Promise<string>;
  open(path: string, flags: number): Promise<FileHandle>;
}

const jsRealpath = promisify(realpathCallback);

export async function realpathNativeOrJs(
  path: string,
  native: (path: string) => Promise<string> = realpath,
  fallback: (path: string) => Promise<string> = jsRealpath,
): Promise<string> {
  try {
    return await native(path);
  } catch (err) {
    if (isErrno(err, 'EISDIR')) return fallback(path);
    throw err;
  }
}

export const nodeDocReadFs: DocReadFs = {
  realpath: (path) => realpathNativeOrJs(path),
  lstat: (path) => lstat(path, { bigint: true }),
  readlink: (path) => readlink(path),
  open: (path, flags) => open(path, flags),
};

const O_NOFOLLOW_ANY = 0x20000000;

type ReadFlagConstants = Readonly<
  Partial<Record<'O_RDONLY' | 'O_NOFOLLOW' | 'O_NONBLOCK', number>>
>;

export function docReadFlags(platform: NodeJS.Platform, fsConstants: ReadFlagConstants): number {
  const noFollow = platform === 'darwin' ? O_NOFOLLOW_ANY : (fsConstants.O_NOFOLLOW ?? 0);
  return (fsConstants.O_RDONLY ?? 0) | noFollow | (fsConstants.O_NONBLOCK ?? 0);
}

const READ_FLAGS = docReadFlags(process.platform, constants);

const DOC_READ_ATTEMPTS = 3;

const ABSENT: Unfound = { kind: 'absent' };

type ChangedCheck = 'file type check' | 'open' | 'opened file check' | 'real path recheck';

export class DocReadUnstableError extends Error {
  constructor(relPath: string, check: ChangedCheck | null) {
    super(`'${relPath}' kept changing while it was read (last at the ${check}); nothing was read`);
    this.name = 'DocReadUnstableError';
  }
}

class Changed {
  readonly kind = 'changed';
  readonly check: ChangedCheck;

  constructor(check: ChangedCheck) {
    this.check = check;
  }
}

interface Located {
  readonly kind: 'located';
  readonly diskRelPath: string;
  readonly requested: string;
  readonly canonical: string;
  readonly stats: BigIntStats;
}

interface Roots {
  readonly given: string;
  readonly canonical: string;
}

function refused(refusal: ReadRefusal): Unfound {
  return { kind: 'refused', refusal };
}

function undetermined(err: unknown): Unfound {
  return { kind: 'undetermined', cause: err instanceof Error ? err : new Error(String(err)) };
}

function movedAway(err: unknown): boolean {
  return isMissingEntry(err) || isErrno(err, 'ELOOP');
}

function sameFile(a: BigIntStats, b: BigIntStats): boolean {
  return a.dev === b.dev && a.ino === b.ino;
}

const admitsAnyRead: ReadAdmission<never> = {
  atSize: () => undefined,
  ofBytes: () => undefined,
};

export function resolveDocTarget(
  boundFolder: string,
  relPath: string,
  fs: DocReadFs = nodeDocReadFs,
  assertAdmitted?: () => void,
): Promise<DocTarget> {
  return attemptWithinRoot(boundFolder, relPath, fs, (roots) =>
    readContained(roots, relPath, fs, admitsAnyRead, assertAdmitted),
  );
}

export function resolveDocTargetWithin<R>(
  boundFolder: string,
  relPath: string,
  admission: DocAdmission<R>,
  fs: DocReadFs = nodeDocReadFs,
  assertAdmitted?: () => void,
): Promise<DocTarget | UnadmittedDoc<R>> {
  const unadmitted = (
    diskRelPath: string,
    size: number,
    refusal: R | undefined,
  ): UnadmittedDoc<R> | undefined =>
    refusal === undefined ? undefined : { kind: 'unadmitted', diskRelPath, size, refusal };
  const read: ReadAdmission<UnadmittedDoc<R>> = {
    atSize: (diskRelPath, size) =>
      unadmitted(diskRelPath, Number(size), admission.atSize(Number(size))),
    ofBytes: (diskRelPath, bytes) =>
      unadmitted(diskRelPath, bytes.byteLength, admission.ofBytes?.(bytes)),
  };
  return attemptWithinRoot(boundFolder, relPath, fs, (roots) =>
    readContained(roots, relPath, fs, read, assertAdmitted),
  );
}

export function openContainedFile(
  boundFolder: string,
  relPath: string,
  fs: DocReadFs = nodeDocReadFs,
  assertAdmitted?: () => void,
): Promise<ContainedOpen> {
  return attemptWithinRoot(boundFolder, relPath, fs, (roots) =>
    openContained(roots, relPath, fs, assertAdmitted),
  );
}

export function sizeDocTarget(
  boundFolder: string,
  relPath: string,
  fs: DocReadFs = nodeDocReadFs,
): Promise<SizedDoc | Unfound> {
  return attemptWithinRoot(boundFolder, relPath, fs, async (roots) => {
    const located = await locateContained(roots.canonical, relPath, fs);
    if (located.kind !== 'located') return located;
    return { kind: 'sized', diskRelPath: located.diskRelPath, size: Number(located.stats.size) };
  });
}

export function locateDocTarget(
  boundFolder: string,
  relPath: string,
  fs: DocReadFs = nodeDocReadFs,
): Promise<DocLocation> {
  return attemptWithinRoot(boundFolder, relPath, fs, async (roots) => {
    const located = await locateContained(roots.canonical, relPath, fs);
    if (located.kind !== 'located') return located;
    return { kind: 'found', diskRelPath: located.diskRelPath };
  });
}

async function attemptWithinRoot<T>(
  boundFolder: string,
  relPath: string,
  fs: DocReadFs,
  attempt: (roots: Roots) => Promise<T | Unfound | Changed>,
): Promise<T | Unfound> {
  let canonical: string;
  try {
    canonical = await fs.realpath(boundFolder);
  } catch (err) {
    if (isErrno(err, 'ELOOP')) return refused('symlink-cycle');
    return isMissingEntry(err) ? ABSENT : undetermined(err);
  }
  if (!isWithinFolder(resolve(canonical, relPath), canonical)) return refused('path-traversal');
  let last: ChangedCheck | null = null;
  for (let index = 0; index < DOC_READ_ATTEMPTS; index++) {
    const outcome = await attempt({ given: boundFolder, canonical });
    if (!(outcome instanceof Changed)) return outcome;
    last = outcome.check;
  }
  return undetermined(new DocReadUnstableError(relPath, last));
}

async function locateContained(
  root: string,
  relPath: string,
  fs: DocReadFs,
): Promise<Located | Unfound | Changed> {
  const spelling = await resolveDiskSpelling(root, relPath);
  if (spelling.kind === 'undetermined') {
    return isErrno(spelling.cause, 'ELOOP') ? refused('symlink-cycle') : spelling;
  }
  if (spelling.kind === 'absent') return ABSENT;
  const diskRelPath = spelling.relPath;
  const requested = resolve(root, diskRelPath);

  let canonical: string;
  try {
    canonical = await fs.realpath(requested);
  } catch (err) {
    if (isErrno(err, 'ELOOP')) return refused('symlink-cycle');
    return isMissingEntry(err) ? danglingOrAbsent(root, requested, fs) : undetermined(err);
  }
  if (!isWithinFolder(canonical, root)) return refused('symlink-escape');
  if (!isSamePath(canonical, requested)) return refused('symlink-alias');

  let stats: BigIntStats;
  try {
    stats = await fs.lstat(canonical);
  } catch (err) {
    return isMissingEntry(err) ? new Changed('file type check') : undetermined(err);
  }
  if (stats.isSymbolicLink()) return new Changed('file type check');
  if (!stats.isFile()) return refused('not-a-file');
  return { kind: 'located', diskRelPath, requested, canonical, stats };
}

async function danglingOrAbsent(
  root: string,
  requested: string,
  fs: DocReadFs,
): Promise<Unfound | Changed> {
  let stats: BigIntStats;
  try {
    stats = await fs.lstat(requested);
  } catch (err) {
    return isMissingEntry(err) ? ABSENT : undetermined(err);
  }
  if (!stats.isSymbolicLink()) return new Changed('file type check');
  let target: string;
  try {
    target = await fs.readlink(requested);
  } catch (err) {
    return movedAway(err) || isErrno(err, 'EINVAL')
      ? new Changed('file type check')
      : undetermined(err);
  }
  const missing: string[] = [];
  const absoluteTarget =
    process.platform === 'win32'
      ? resolve(dirname(requested), target)
      : isAbsolute(target)
        ? target
        : `${dirname(requested)}${sep}${target}`;
  for (let probe = absoluteTarget; ; probe = dirname(probe)) {
    let canonical: string;
    try {
      canonical = await fs.realpath(probe);
    } catch (err) {
      if (isErrno(err, 'ELOOP')) return refused('symlink-cycle');
      if (!isMissingEntry(err) || dirname(probe) === probe) return refused('symlink-escape');
      try {
        await fs.lstat(probe);
        return refused('symlink-escape');
      } catch (statError) {
        if (!isMissingEntry(statError)) return refused('symlink-escape');
      }
      if (basename(probe) === '..') return refused('symlink-escape');
      missing.unshift(basename(probe));
      continue;
    }
    return refused(
      isWithinFolder(resolve(canonical, ...missing), root) ? 'symlink-alias' : 'symlink-escape',
    );
  }
}

async function closedWith<T>(handle: FileHandle, outcome: T): Promise<T> {
  await handle.close().catch(() => undefined);
  return outcome;
}

async function openLocated(
  located: Located,
  fs: DocReadFs,
): Promise<{ readonly handle: FileHandle } | Unfound | Changed> {
  let handle: FileHandle;
  try {
    handle = await fs.open(located.canonical, READ_FLAGS);
  } catch (err) {
    if (movedAway(err) || isErrno(err, 'EISDIR')) return new Changed('open');
    return undetermined(err);
  }
  try {
    if (sameFile(await handle.stat({ bigint: true }), located.stats)) return { handle };
    return closedWith(handle, new Changed('opened file check'));
  } catch (err) {
    return closedWith(handle, undetermined(err));
  }
}

async function recheckRealpath(
  located: Located,
  fs: DocReadFs,
): Promise<'unchanged' | Unfound | Changed> {
  let recheck: string;
  try {
    recheck = await fs.realpath(located.requested);
  } catch (err) {
    return movedAway(err) ? new Changed('real path recheck') : undetermined(err);
  }
  return recheck === located.canonical ? 'unchanged' : new Changed('real path recheck');
}

async function openContained(
  roots: Roots,
  relPath: string,
  fs: DocReadFs,
  assertAdmitted: (() => void) | undefined,
): Promise<ContainedOpen | Changed> {
  const located = await locateContained(roots.canonical, relPath, fs);
  if (located.kind !== 'located') return located;
  const opened = await openLocated(located, fs);
  if (!('handle' in opened)) return opened;
  const recheck = await recheckRealpath(located, fs);
  if (recheck !== 'unchanged') return closedWith(opened.handle, recheck);
  try {
    assertAdmitted?.();
  } catch (error) {
    await opened.handle.close();
    throw error;
  }
  return {
    kind: 'opened',
    diskRelPath: located.diskRelPath,
    absPath: resolve(roots.given, located.diskRelPath),
    size: Number(located.stats.size),
    handle: opened.handle,
  };
}

async function readContained<O>(
  roots: Roots,
  relPath: string,
  fs: DocReadFs,
  admission: ReadAdmission<O>,
  assertAdmitted: (() => void) | undefined,
): Promise<DocTarget | O | Changed> {
  const located = await locateContained(roots.canonical, relPath, fs);
  if (located.kind !== 'located') return located;
  const { diskRelPath } = located;
  const locatedOversize = admission.atSize(diskRelPath, located.stats.size);
  if (locatedOversize !== undefined) return locatedOversize;

  const opened = await openLocated(located, fs);
  if (!('handle' in opened)) return opened;
  const { handle } = opened;
  let read: { readonly bytes: Buffer; readonly stats: BigIntStats } | Unfound | Changed;
  try {
    const before = await handle.stat({ bigint: true });
    const openedOversize = admission.atSize(diskRelPath, before.size);
    if (openedOversize !== undefined) return await closedWith(handle, openedOversize);
    assertAdmitted?.();
    const bytes = await handle.readFile();
    const after = await handle.stat({ bigint: true });
    read =
      before.size === after.size &&
      before.mtimeNs === after.mtimeNs &&
      before.ctimeNs === after.ctimeNs
        ? { bytes, stats: after }
        : new Changed('opened file check');
  } catch (err) {
    read = undetermined(err);
  }
  try {
    await handle.close();
  } catch (err) {
    if ('bytes' in read) read = undetermined(err);
  }
  if (!('bytes' in read)) return read;
  const { bytes, stats } = read;

  const recheck = await recheckRealpath(located, fs);
  if (recheck !== 'unchanged') return recheck;
  try {
    const current = await fs.lstat(located.requested);
    if (
      !sameFile(current, stats) ||
      current.size !== stats.size ||
      current.mtimeNs !== stats.mtimeNs ||
      current.ctimeNs !== stats.ctimeNs
    )
      return new Changed('real path recheck');
  } catch (err) {
    return movedAway(err) ? new Changed('real path recheck') : undetermined(err);
  }
  const refusedBytes = admission.ofBytes(diskRelPath, bytes);
  if (refusedBytes !== undefined) return refusedBytes;
  return {
    kind: 'found',
    diskRelPath,
    absPath: resolve(roots.given, diskRelPath),
    bytes,
    text: bytes.toString('utf8'),
    file: {
      fileIdentity: `${stats.dev}:${stats.ino}`,
      size: Number(stats.size),
      mtimeNs: stats.mtimeNs.toString(),
      ctimeNs: stats.ctimeNs.toString(),
    },
    mode: Number(stats.mode),
  };
}

export async function* readContainedChunks(
  handle: FileHandle,
  assertAdmitted: () => void,
): AsyncGenerator<Buffer> {
  for (let position = 0; ; ) {
    const bytes = Buffer.allocUnsafe(64 * 1024);
    assertAdmitted();
    const { bytesRead } = await handle.read(bytes, 0, bytes.byteLength, position);
    if (bytesRead === 0) return;
    position += bytesRead;
    yield bytes.subarray(0, bytesRead);
  }
}
