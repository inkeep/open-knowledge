import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { constants, type Stats } from 'node:fs';
import { chmod, copyFile, type FileHandle, lstat, open, writeFile } from 'node:fs/promises';
import { basename, dirname } from 'node:path';
import type { ChatAttachmentRefusal } from '@inkeep/openknowledge-core/desktop-bridge';
import {
  isProtectedUploadSource,
  SECRET_FILE_HEAD_BYTES,
} from '@inkeep/openknowledge-core/secret-paths';
import { xattrFailureCode } from './cloud/quarantine.ts';
import { errnoCode } from './errno-code.ts';
import {
  LINK_FREE_OPEN_FLAGS,
  MOVED_AWAY,
  numbersOpenedAt,
  realPathOfOpenedFile,
} from './opened-file-real-path.ts';

const CLONE_FAILURE_CAUSES: ReadonlyMap<string, string> = new Map([
  ['Permission denied', 'EACCES'],
  ['Operation not permitted', 'EPERM'],
  ['No such file or directory', 'ENOENT'],
  ['Not a directory', 'ENOTDIR'],
  ['Is a directory', 'EISDIR'],
  ['File exists', 'EEXIST'],
  ['No space left on device', 'ENOSPC'],
  ['Disc quota exceeded', 'EDQUOT'],
  ['File too large', 'EFBIG'],
  ['Read-only file system', 'EROFS'],
  ['Input/output error', 'EIO'],
  ['Resource busy', 'EBUSY'],
  ['Operation timed out', 'ETIMEDOUT'],
]);
const SUPERUSER_UNLINK_LOCKS = 0x00020000 | 0x00040000 | 0x00100000;
export const READ_CHUNK_BYTES = 64 * 1024;
const XATTR = '/usr/bin/xattr';
const QUARANTINE_ATTRIBUTE = 'com.apple.quarantine';
const ZONE_IDENTIFIER_STREAM = ':Zone.Identifier';
const ZONE_IDENTIFIER_MAX_BYTES = 4096;
const INTERNET_ZONE_RECORD = '[ZoneTransfer]\r\nZoneId=3\r\n';
const DOWNLOAD_MARK_UNREADABLE = 'download-mark-unreadable';
const MARK_UNSUPPORTED: ReadonlySet<string> = new Set(
  process.platform === 'win32' ? ['ENOTSUP', 'EINVAL'] : ['ENOTSUP', 'EPERM'],
);
export const STAGE_OPEN_FLAGS =
  constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0);
const MARKED_PATH_OPEN_FLAGS =
  process.platform === 'win32' ? STAGE_OPEN_FLAGS : LINK_FREE_OPEN_FLAGS;
const COPY_CREATE_FLAGS = constants.O_RDWR | constants.O_CREAT | constants.O_EXCL;
export type RefusalDetail =
  | { readonly cause: string; readonly code?: string }
  | { readonly code: string };

export class AttachmentRefusal extends Error {
  readonly reason: ChatAttachmentRefusal;
  readonly detail: RefusalDetail;
  constructor(reason: ChatAttachmentRefusal, detail: RefusalDetail) {
    super(reason);
    this.reason = reason;
    this.detail = detail;
  }
}

export async function openWithoutWaiting(
  path: string,
  flags = STAGE_OPEN_FLAGS,
): Promise<{ handle: FileHandle; stat: Stats }> {
  const handle = await open(path, flags);
  try {
    return { handle, stat: await handle.stat() };
  } catch (error) {
    await handle.close();
    throw error;
  }
}

export async function readAtMost(handle: FileHandle, limit: number): Promise<Buffer | undefined> {
  const { size } = await handle.stat();
  if (size > limit) return undefined;
  const buffer = Buffer.alloc(size + 1);
  let filled = 0;
  while (filled < buffer.byteLength) {
    const { bytesRead } = await handle.read(buffer, filled, buffer.byteLength - filled, filled);
    if (bytesRead === 0) return buffer.subarray(0, filled);
    filled += bytesRead;
  }
  return undefined;
}

type ReadProgress = { readonly signal: AbortSignal; moved(): void };

function unreadableSource(error: unknown, cause?: string): unknown {
  const code = errnoCode(error);
  if (code === undefined) return error;
  return new AttachmentRefusal('unreadable', cause === undefined ? { code } : { cause, code });
}

export async function fileDigest(
  handle: FileHandle,
  limit = Number.POSITIVE_INFINITY,
  progress?: ReadProgress,
): Promise<{ hash: string; size: number }> {
  const hash = createHash('sha256');
  const chunk = Buffer.allocUnsafe(READ_CHUNK_BYTES);
  let size = 0;
  for (;;) {
    progress?.signal.throwIfAborted();
    const wanted = Math.min(chunk.byteLength, limit + 1 - size);
    const { bytesRead } = await handle.read(chunk, 0, wanted, size);
    progress?.moved();
    if (bytesRead === 0) return { hash: hash.digest('hex'), size };
    hash.update(chunk.subarray(0, bytesRead));
    size += bytesRead;
    if (size > limit) return { hash: hash.digest('hex'), size };
  }
}

type InspectedSource = {
  readonly handle: FileHandle;
  readonly head: Uint8Array;
  readonly real: string;
  readonly volume: bigint;
  readonly file: bigint;
};

const sourcePathChanged = () =>
  new AttachmentRefusal('unreadable', { cause: 'source-path-changed' });

async function inspectSource(path: string): Promise<InspectedSource> {
  try {
    if (!(await lstat(path)).isFile())
      throw new AttachmentRefusal('unreadable', { cause: 'not-a-file' });
    const handle = await open(path, STAGE_OPEN_FLAGS);
    try {
      const opened = await handle.stat({ bigint: true });
      if (!opened.isFile()) throw new AttachmentRefusal('unreadable', { cause: 'not-a-file' });
      const head = new Uint8Array(SECRET_FILE_HEAD_BYTES);
      const { bytesRead } = await handle.read(head, 0, head.byteLength, 0);
      const bound = await realPathOfOpenedFile(path, handle, opened, 'native-lookup');
      if (bound.kind === 'changed') throw sourcePathChanged();
      if (bound.kind === 'unverifiable')
        throw new AttachmentRefusal('unreadable', {
          cause: 'source-path-unverifiable',
          code: bound.code,
        });
      return {
        handle,
        head: head.subarray(0, bytesRead),
        real: bound.real,
        volume: opened.dev,
        file: opened.ino,
      };
    } catch (error) {
      await handle.close();
      throw error;
    }
  } catch (error) {
    if (error instanceof AttachmentRefusal) throw error;
    throw new AttachmentRefusal('unreadable', { code: errnoCode(error) ?? 'unknown' });
  }
}

async function copyWhileMoving(
  source: string,
  destination: string,
  watch: SourceProgress,
  pollMs: number,
): Promise<FileHandle> {
  let copying = true;
  let seen = -1;
  void (async () => {
    while (copying && !watch.signal.aborted) {
      await watch.wait(pollMs);
      if (!copying || watch.signal.aborted) return;
      const size = (await lstatIfPresent(destination).catch(() => undefined))?.size ?? -1;
      if (size > seen) {
        seen = size;
        watch.moved();
      }
    }
  })();
  try {
    return await copyWithinVolume(source, destination, watch.signal);
  } finally {
    copying = false;
  }
}

type DownloadMark = { readonly mark?: string; readonly unsupported?: string };

function unsupportedVolume(error: unknown): DownloadMark {
  const code = errnoCode(error);
  if (code === undefined || !MARK_UNSUPPORTED.has(code)) throw error;
  return { unsupported: code };
}

async function readDownloadMark(real: string, signal: AbortSignal): Promise<DownloadMark> {
  if (process.platform === 'win32') {
    let stream: FileHandle;
    try {
      stream = await open(`${real}${ZONE_IDENTIFIER_STREAM}`, 'r');
    } catch (error) {
      return errnoCode(error) === 'ENOENT' ? {} : unsupportedVolume(error);
    }
    try {
      const zone = await readAtMost(stream, ZONE_IDENTIFIER_MAX_BYTES);
      signal.throwIfAborted();
      return { mark: zone === undefined ? INTERNET_ZONE_RECORD : zone.toString('latin1') };
    } finally {
      await stream.close();
    }
  }
  const names = await runTool(XATTR, [real], signal).catch(unsupportedVolume);
  if (typeof names !== 'string') return names;
  if (!names.split('\n').includes(QUARANTINE_ATTRIBUTE)) return {};
  return { mark: await runTool(XATTR, ['-px', QUARANTINE_ATTRIBUTE, real], signal) };
}

async function carryDownloadMark(
  source: InspectedSource,
  destination: string,
  signal: AbortSignal,
  unmarked: (code: string) => void,
): Promise<void> {
  if (process.platform !== 'win32' && process.platform !== 'darwin') return;
  const read = await readDownloadMark(source.real, signal).then(
    (found) => ({ found }),
    (error: unknown) => ({ error }),
  );
  signal.throwIfAborted();
  const named = await numbersOpenedAt(source.real, MARKED_PATH_OPEN_FLAGS).catch(
    (error: unknown) => {
      throw MOVED_AWAY.has(errnoCode(error) ?? '')
        ? sourcePathChanged()
        : unreadableSource(error, 'source-path-unreadable');
    },
  );
  if (named.dev !== source.volume || named.ino !== source.file) throw sourcePathChanged();
  if ('error' in read) throw unreadableSource(read.error, DOWNLOAD_MARK_UNREADABLE);
  const { mark, unsupported } = read.found;
  if (unsupported !== undefined) unmarked(unsupported);
  if (mark === undefined) return;
  if (process.platform === 'win32')
    await writeFile(`${destination}${ZONE_IDENTIFIER_STREAM}`, mark, 'latin1');
  else await runTool(XATTR, ['-s', '-wx', QUARANTINE_ATTRIBUTE, mark, destination], signal);
}

async function copyInChunks(
  source: InspectedSource,
  destination: string,
  progress: ReadProgress,
  unmarked: (code: string) => void,
): Promise<FileHandle> {
  const copy = await open(destination, COPY_CREATE_FLAGS, 0o600);
  try {
    await copy.chmod(0o600);
    const chunk = Buffer.allocUnsafe(READ_CHUNK_BYTES);
    for (let position = 0; ; ) {
      progress.signal.throwIfAborted();
      const { bytesRead } = await source.handle
        .read(chunk, 0, chunk.byteLength, position)
        .catch((error: unknown) => {
          throw unreadableSource(error);
        });
      progress.moved();
      if (bytesRead === 0) break;
      for (let written = 0; written < bytesRead; ) {
        const { bytesWritten } = await copy.write(
          chunk,
          written,
          bytesRead - written,
          position + written,
        );
        written += bytesWritten;
      }
      position += bytesRead;
    }
    progress.signal.throwIfAborted();
    await carryDownloadMark(source, destination, progress.signal, unmarked);
    return copy;
  } catch (error) {
    await copy.close();
    throw error;
  }
}

async function copyOnStagingVolume(
  source: string,
  destination: string,
  watch: SourceProgress,
  pollMs: number,
): Promise<FileHandle> {
  if (process.platform !== 'win32') return copyWhileMoving(source, destination, watch, pollMs);
  watch.unbound();
  return copyWithinVolume(source, destination, watch.signal);
}

async function sharesVolume(source: InspectedSource, folder: string): Promise<boolean> {
  return (await lstat(folder, { bigint: true })).dev === source.volume;
}

export async function lstatIfPresent(path: string): Promise<Stats | undefined> {
  return lstat(path).catch((error: unknown) => {
    if (errnoCode(error) === 'ENOENT') return undefined;
    throw error;
  });
}

function toolFailureCode(tool: string, stderr: string): string {
  if (tool === 'xattr') return xattrFailureCode(stderr) ?? 'xattr-failed';
  const cause = stderr.trim().split('\n').at(-1)?.split(': ').at(-1) ?? '';
  return CLONE_FAILURE_CAUSES.get(cause) ?? `${tool}-failed`;
}

function runTool(path: string, args: readonly string[], signal: AbortSignal): Promise<string> {
  const tool = basename(path);
  return new Promise((resolveRun, rejectRun) => {
    signal.throwIfAborted();
    execFile(path, args, { windowsHide: true, signal }, (error, stdout, stderr) => {
      if (error === null) resolveRun(String(stdout));
      else if (error.name === 'AbortError') rejectRun(signal.reason);
      else
        rejectRun(
          Object.assign(new Error(`${tool} failed`), {
            code: toolFailureCode(tool, String(stderr)),
          }),
        );
    });
  });
}

async function cloneOnMac(source: string, destination: string, signal: AbortSignal): Promise<void> {
  const flags = Number.parseInt(
    (await runTool('/usr/bin/stat', ['-f', '%f', source], signal)).trim(),
    10,
  );
  if (!Number.isInteger(flags) || (flags & SUPERUSER_UNLINK_LOCKS) !== 0)
    throw new AttachmentRefusal('unreadable', { code: 'EPERM' });
  await runTool('/bin/cp', ['-c', source, destination], signal);
  await runTool('/usr/bin/chflags', ['-h', 'nouchg,nouappnd', destination], signal);
}

async function copyWithinVolume(
  source: string,
  destination: string,
  signal: AbortSignal,
): Promise<FileHandle> {
  if (process.platform === 'darwin') await cloneOnMac(source, destination, signal);
  else await copyFile(source, destination, constants.COPYFILE_EXCL | constants.COPYFILE_FICLONE);
  if (process.platform === 'win32') await chmod(destination, 0o600);
  const { handle, stat } = await openWithoutWaiting(
    destination,
    process.platform === 'win32' ? STAGE_OPEN_FLAGS | constants.O_RDWR : STAGE_OPEN_FLAGS,
  );
  try {
    if (!stat.isFile() || stat.nlink !== 1)
      throw new AttachmentRefusal('unsafe-path', { cause: 'staging-copy-not-single-link-file' });
    await handle.chmod(0o600);
  } catch (error) {
    await handle.close();
    throw error;
  }
  return handle;
}

export type SourcePhase = 'copy' | 'verify';

export interface SourceProgress {
  readonly signal: AbortSignal;
  inspect(): void;
  transfer(phase: SourcePhase): void;
  moved(): void;
  unbound(): void;
  settle(): void;
  wait(ms: number): Promise<void>;
}

export interface SourceRequest {
  readonly path: string;
  readonly destination: string;
  readonly copyPollMs: number;
}

export type SourceDigest = { readonly hash: string; readonly size: number };

export type SourceDigests = { readonly original: SourceDigest; readonly copied: SourceDigest };

export interface SourceNotes {
  unmarked(code: string): void;
  closeFailed(error: unknown): void;
}

export interface AttachmentSources {
  read(
    request: SourceRequest,
    progress: SourceProgress,
    notes: SourceNotes,
  ): Promise<SourceDigests>;
}

export type SourceRelease = { readonly closeError?: unknown };

async function copyAndDigest(
  source: InspectedSource,
  request: SourceRequest,
  progress: SourceProgress,
  unmarked: (code: string) => void,
): Promise<SourceDigests> {
  if (
    isProtectedUploadSource(request.path, source.head) ||
    isProtectedUploadSource(source.real, source.head)
  )
    throw new AttachmentRefusal('protected', { cause: 'protected-path' });
  progress.transfer('copy');
  const handle = !(await sharesVolume(source, dirname(request.destination)))
    ? await copyInChunks(source, request.destination, progress, unmarked)
    : await copyOnStagingVolume(request.path, request.destination, progress, request.copyPollMs);
  try {
    progress.transfer('verify');
    const { size } = await handle.stat();
    const original = await fileDigest(source.handle, size, progress).catch((error: unknown) => {
      throw unreadableSource(error);
    });
    progress.signal.throwIfAborted();
    progress.settle();
    const copied = await fileDigest(handle);
    await handle.sync();
    return { original, copied };
  } finally {
    await handle.close();
  }
}

export function readAttachmentSource(
  request: SourceRequest,
  progress: SourceProgress,
  unmarked: (code: string) => void,
): { readonly result: Promise<SourceDigests>; readonly released: Promise<SourceRelease> } {
  const released = Promise.withResolvers<SourceRelease>();
  const result = (async (): Promise<SourceDigests> => {
    progress.inspect();
    const source = await inspectSource(request.path).catch((error: unknown) => {
      released.resolve({});
      throw error;
    });
    try {
      return await copyAndDigest(source, request, progress, unmarked);
    } finally {
      source.handle.close().then(
        () => released.resolve({}),
        (closeError: unknown) => released.resolve({ closeError }),
      );
    }
  })();
  return { result, released: released.promise };
}

export const attachmentSourcesHere: AttachmentSources = {
  read(request, progress, notes) {
    const { result, released } = readAttachmentSource(request, progress, notes.unmarked);
    void released.then(({ closeError }) => {
      if (closeError !== undefined) notes.closeFailed(closeError);
    });
    return result;
  },
};
