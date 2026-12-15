import { createHash } from 'node:crypto';
import { createReadStream, lstatSync, realpathSync } from 'node:fs';
import { type FileHandle, lstat, open, readdir } from 'node:fs/promises';
import { dirname, join, posix, relative, sep } from 'node:path';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { assetCollisionCandidates, foldAssetName } from '@inkeep/openknowledge-core/asset-naming';
import {
  ASSET_PUBLISH_TEMP_STEM,
  atomicTempPath,
  statMtimeMs,
} from '@inkeep/openknowledge-core/server';
import type { FileId } from '@inkeep/openknowledge-daemon';
import {
  fileIdOf,
  resolveWriteTargetWithinFolder,
  SymlinkCycleError,
  toPosix,
  WriteEscapeError,
} from '@inkeep/openknowledge-daemon/containment';
import {
  tracedCreateWriteStream,
  tracedFlush,
  tracedLinkSync,
  tracedMkdirSync,
  tracedRenameSync,
  tracedUnlinkSync,
  withSpan,
} from '@inkeep/openknowledge-server';
import { getLogger } from '../desktop-logger.ts';
import { errnoCode } from '../errno-code.ts';

export type AssetPublishSource =
  | { readonly kind: 'file'; readonly handle: FileHandle; readonly size: number }
  | { readonly kind: 'bytes'; readonly bytes: Uint8Array };

type AssetDiskOperation =
  | 'check-folder'
  | 'resolve-staging'
  | 'stage'
  | 'place'
  | 'publish'
  | 'inspect'
  | 'locate'
  | 'stat'
  | 'hash'
  | 'unlink';

interface AssetPublishRequest {
  readonly folder: string;
  readonly relPath: string;
  readonly source: AssetPublishSource;
  readonly skipPaths?: readonly string[];
  readonly listed?: readonly ListedAsset[];
  readonly exactName: string | null;
  readonly candidates?: readonly string[];
}

interface ListedAsset {
  readonly path: string;
  readonly sha256?: string;
}

interface Skips {
  readonly folds: ReadonlySet<string>;
  readonly listed: ReadonlyMap<string, string | null>;
}

interface PublishedAssetFile {
  readonly relPath: string;
  readonly sha256: string;
  readonly size: number;
  readonly mtimeMs: number;
  readonly inode: FileId;
}

export type AssetPublishRefusal = 'path-escape' | 'folder-missing' | 'names-exhausted';

export type AssetPublishResult =
  | (PublishedAssetFile & { readonly kind: 'published'; readonly fallback: boolean })
  | (PublishedAssetFile & { readonly kind: 'deduped' })
  | { readonly kind: 'refused'; readonly reason: AssetPublishRefusal }
  | { readonly kind: 'refused'; readonly reason: 'disk'; readonly code: string | undefined };

export interface AssetPublisherDeps {
  readonly link?: (existingPath: string, newPath: string) => void;
  readonly syncFile?: (abs: string) => Promise<void>;
  readonly syncDirectory?: ((abs: string) => Promise<void>) | null;
}

export interface AssetPublisher {
  publish(request: AssetPublishRequest): Promise<AssetPublishResult>;
}

interface StagedFile {
  readonly abs: string;
  readonly sha256: string;
  readonly size: number;
  readonly mtimeMs: number;
  readonly inode: FileId;
}

type Placement =
  | {
      readonly kind: 'placed';
      readonly fallback: boolean;
      readonly mtimeMs: number;
      readonly inode: FileId;
    }
  | { readonly kind: 'taken' }
  | { readonly kind: 'failed'; readonly error: unknown };

const HARD_LINK_UNSUPPORTED: ReadonlySet<string> = new Set(['ENOTSUP', 'EPERM', 'EISDIR']);

const ATTEMPTS_PER_NAME = 2;

const FOLDER_GONE: ReadonlySet<string> = new Set(['ENOENT', 'ENOTDIR']);

const log = getLogger('cloud');

export function createAssetPublisher(deps: AssetPublisherDeps = {}): AssetPublisher {
  const link = deps.link ?? tracedLinkSync;
  const syncFile = deps.syncFile ?? ((abs: string) => syncToDisk(abs, 'r+'));
  const syncDirectory =
    deps.syncDirectory === undefined ? defaultDirectorySync() : deps.syncDirectory;
  const foldersWithoutHardLinks = new Set<string>();

  async function flushFolder(dirAbs: string): Promise<void> {
    if (syncDirectory === null) return;
    try {
      await syncDirectory(dirAbs);
    } catch (err) {
      log.warn(
        { code: errnoCode(err) },
        'a folder could not be flushed after a file was published',
      );
    }
  }

  async function place(
    folderKey: string,
    staged: StagedFile,
    targetAbs: string,
  ): Promise<Placement> {
    if (!foldersWithoutHardLinks.has(folderKey)) {
      try {
        link(staged.abs, targetAbs);
        return { kind: 'placed', fallback: false, mtimeMs: staged.mtimeMs, inode: staged.inode };
      } catch (err) {
        const code = errnoCode(err);
        if (code === 'EEXIST') return { kind: 'taken' };
        if (code === undefined || !HARD_LINK_UNSUPPORTED.has(code)) {
          return { kind: 'failed', error: err };
        }
        foldersWithoutHardLinks.add(folderKey);
      }
    }
    return createExclusively(staged.abs, targetAbs);
  }

  async function publishStaged(
    folderKey: string,
    dirAbs: string,
    dirRel: string,
    name: string,
    staged: StagedFile,
    skips: Skips,
    exactName: string | null,
    candidates: readonly string[],
  ): Promise<AssetPublishResult> {
    const relPathOf = (entry: string) => (dirRel === '' ? entry : `${dirRel}/${entry}`);
    const dedupedAt = (twin: SameBytesTwin): AssetPublishResult => ({
      kind: 'deduped',
      relPath: relPathOf(twin.name),
      sha256: staged.sha256,
      ...twin.hints,
    });
    let occupantsByFold = await listOccupants(dirAbs);
    if (exactName !== null && exactName !== name) {
      const exactOccupants = occupantsByFold.get(foldAssetName(exactName)) ?? [];
      const twin = await findSameBytes(dirAbs, exactOccupants, staged);
      if (twin !== null) return dedupedAt(twin);
    }
    for (const candidate of candidates) {
      for (let attempt = 0; attempt < ATTEMPTS_PER_NAME; attempt += 1) {
        const occupants = occupantsByFold.get(foldAssetName(candidate)) ?? [];
        if (occupants.length > 0) {
          if (candidate !== exactName) break;
          const twin = await findSameBytes(dirAbs, occupants, staged);
          if (twin === null) break;
          return dedupedAt(twin);
        }
        if (skipped(skips, foldAssetName(relPathOf(candidate)), candidate === exactName, staged))
          break;
        const placement = await place(folderKey, staged, join(dirAbs, candidate));
        if (placement.kind === 'failed') return diskRefusal('place', placement.error);
        if (placement.kind === 'placed') {
          await flushFolder(dirAbs);
          return {
            kind: 'published',
            relPath: relPathOf(candidate),
            sha256: staged.sha256,
            size: staged.size,
            mtimeMs: placement.mtimeMs,
            inode: placement.inode,
            fallback: placement.fallback,
          };
        }
        occupantsByFold = await listOccupants(dirAbs);
      }
    }
    return { kind: 'refused', reason: 'names-exhausted' };
  }

  return {
    async publish(request) {
      const name = posix.basename(request.relPath);
      if (!isPlainName(name)) return { kind: 'refused', reason: 'path-escape' };

      const check = checkBoundFolder(request.folder);
      if (check.kind === 'gone') return { kind: 'refused', reason: 'folder-missing' };
      if (check.kind === 'unreadable') return diskRefusal('check-folder', check.error);
      const folder = request.folder;

      let stagingAbs: string;
      try {
        stagingAbs = resolveWriteTargetWithinFolder(
          posix.join(posix.dirname(request.relPath), atomicTempPath(ASSET_PUBLISH_TEMP_STEM)),
          folder,
        );
      } catch (err) {
        if (err instanceof WriteEscapeError || err instanceof SymlinkCycleError) {
          return { kind: 'refused', reason: 'path-escape' };
        }
        return diskRefusal('resolve-staging', err);
      }
      const dirAbs = dirname(stagingAbs);

      let staged: StagedFile;
      try {
        tracedMkdirSync(dirAbs, { recursive: true });
        staged = await stage(request.source, stagingAbs, syncFile);
      } catch (err) {
        unlinkStaging(stagingAbs);
        return diskRefusal('stage', err);
      }
      try {
        return await publishStaged(
          folder,
          dirAbs,
          toPosix(relative(folder, dirAbs)),
          name,
          staged,
          skipsOf(request),
          request.exactName,
          request.candidates ?? assetCollisionCandidates(name),
        );
      } catch (err) {
        return diskRefusal('publish', err);
      } finally {
        unlinkStaging(stagingAbs);
      }
    },
  };
}

function skipsOf(request: AssetPublishRequest): Skips {
  return {
    folds: new Set((request.skipPaths ?? []).map(foldAssetName)),
    listed: new Map(
      (request.listed ?? []).map((entry) => [foldAssetName(entry.path), entry.sha256 ?? null]),
    ),
  };
}

function skipped(skips: Skips, fold: string, exact: boolean, staged: StagedFile): boolean {
  if (skips.folds.has(fold)) return true;
  const listedSha256 = skips.listed.get(fold);
  if (listedSha256 === undefined) return false;
  return !exact || listedSha256 !== staged.sha256;
}

type BoundFolderCheck =
  | { readonly kind: 'as-bound' }
  | { readonly kind: 'gone' }
  | { readonly kind: 'unreadable'; readonly error: unknown };

export function checkBoundFolder(folder: string): BoundFolderCheck {
  try {
    if (!lstatSync(folder).isDirectory() || realpathSync(folder) !== folder) {
      return { kind: 'gone' };
    }
    return { kind: 'as-bound' };
  } catch (err) {
    const code = errnoCode(err);
    return code !== undefined && FOLDER_GONE.has(code)
      ? { kind: 'gone' }
      : { kind: 'unreadable', error: err };
  }
}

function sourceBytes(source: AssetPublishSource): Readable {
  if (source.kind === 'bytes') return Readable.from([source.bytes]);
  if (source.size === 0) return Readable.from([]);
  return source.handle.createReadStream({ start: 0, end: source.size - 1, autoClose: false });
}

function defaultDirectorySync(): ((abs: string) => Promise<void>) | null {
  return process.platform === 'win32' ? null : (abs) => syncToDisk(abs, 'r');
}

function syncToDisk(abs: string, flags: 'r' | 'r+'): Promise<void> {
  return tracedFlush(abs, async () => {
    const handle = await open(abs, flags);
    try {
      await handle.sync();
    } finally {
      await handle.close();
    }
  });
}

async function stage(
  source: AssetPublishSource,
  stagingAbs: string,
  syncFile: (abs: string) => Promise<void>,
): Promise<StagedFile> {
  const hash = createHash('sha256');
  await pipeline(
    sourceBytes(source),
    async function* (chunks: AsyncIterable<Uint8Array>) {
      for await (const chunk of chunks) {
        hash.update(chunk);
        yield chunk;
      }
    },
    tracedCreateWriteStream(stagingAbs, { flags: 'wx' }),
  );
  await syncFile(stagingAbs);
  const info = await lstat(stagingAbs, { bigint: true });
  return {
    abs: stagingAbs,
    sha256: hash.digest('hex'),
    size: Number(info.size),
    mtimeMs: statMtimeMs(info),
    inode: fileIdOf(info),
  };
}

function createExclusively(stagingAbs: string, targetAbs: string): Promise<Placement> {
  return withSpan(
    'desktop.asset_publish.exclusive_create',
    { attributes: { 'asset_publish.mode': 'exclusive-create' } },
    async (span) => {
      const placement = await moveIntoReservedName(stagingAbs, targetAbs);
      span.setAttribute('asset_publish.outcome', placement.kind);
      return placement;
    },
  );
}

async function moveIntoReservedName(stagingAbs: string, targetAbs: string): Promise<Placement> {
  const reservation = await reserveEmptyName(targetAbs);
  if (reservation.kind !== 'reserved') return reservation;
  try {
    if (!(await isEmptyFile(targetAbs))) return { kind: 'taken' };
    tracedRenameSync(stagingAbs, targetAbs);
  } catch (err) {
    await removeOwnReservation(targetAbs);
    return { kind: 'failed', error: err };
  }
  try {
    const info = await lstat(targetAbs, { bigint: true });
    return { kind: 'placed', fallback: true, mtimeMs: statMtimeMs(info), inode: fileIdOf(info) };
  } catch (err) {
    return { kind: 'failed', error: err };
  }
}

async function reserveEmptyName(
  targetAbs: string,
): Promise<{ readonly kind: 'reserved' } | Exclude<Placement, { kind: 'placed' }>> {
  let handle: FileHandle;
  try {
    handle = await open(targetAbs, 'wx');
  } catch (err) {
    return errnoCode(err) === 'EEXIST' ? { kind: 'taken' } : { kind: 'failed', error: err };
  }
  try {
    await handle.close();
    return { kind: 'reserved' };
  } catch (err) {
    await removeOwnReservation(targetAbs);
    return { kind: 'failed', error: err };
  }
}

async function isEmptyFile(abs: string): Promise<boolean> {
  const info = await lstat(abs);
  return info.isFile() && info.size === 0;
}

async function listOccupants(dirAbs: string): Promise<ReadonlyMap<string, readonly string[]>> {
  const byFold = new Map<string, string[]>();
  for (const entry of await readdir(dirAbs)) {
    const fold = foldAssetName(entry);
    const names = byFold.get(fold);
    if (names === undefined) byFold.set(fold, [entry]);
    else names.push(entry);
  }
  return byFold;
}

interface SameBytesTwin {
  readonly name: string;
  readonly hints: { readonly size: number; readonly mtimeMs: number; readonly inode: FileId };
}

async function findSameBytes(
  dirAbs: string,
  occupants: readonly string[],
  staged: StagedFile,
): Promise<SameBytesTwin | null> {
  for (const name of occupants) {
    const hints = await sameBytesHints(join(dirAbs, name), staged);
    if (hints !== null) return { name, hints };
  }
  return null;
}

async function sameBytesHints(
  abs: string,
  staged: StagedFile,
): Promise<SameBytesTwin['hints'] | null> {
  try {
    const info = await lstat(abs, { bigint: true });
    if (!info.isFile() || Number(info.size) !== staged.size) return null;
    if ((await sha256OfFile(abs)) !== staged.sha256) return null;
    return { size: Number(info.size), mtimeMs: statMtimeMs(info), inode: fileIdOf(info) };
  } catch {
    return null;
  }
}

export async function sha256OfFile(abs: string): Promise<string> {
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(abs)) hash.update(chunk as Uint8Array);
  return hash.digest('hex');
}

function isPlainName(name: string): boolean {
  return name !== '' && name !== '.' && name !== '..' && !name.includes(sep);
}

function unlinkStaging(stagingAbs: string): void {
  try {
    tracedUnlinkSync(stagingAbs);
  } catch (err) {
    if (errnoCode(err) !== 'ENOENT') {
      log.warn({ code: errnoCode(err) }, 'a staged upload copy could not be removed');
    }
  }
}

async function removeOwnReservation(targetAbs: string): Promise<void> {
  try {
    if (await isEmptyFile(targetAbs)) tracedUnlinkSync(targetAbs);
  } catch (err) {
    if (errnoCode(err) !== 'ENOENT') {
      log.warn({ code: errnoCode(err) }, 'a reserved upload name could not be released');
    }
  }
}

function diskRefusal(operation: AssetDiskOperation, error: unknown): AssetPublishResult {
  return { kind: 'refused', reason: 'disk', code: logDiskRefusal(operation, error) };
}

export function logDiskRefusal(operation: AssetDiskOperation, error: unknown): string | undefined {
  const code = errnoCode(error);
  if (code === undefined) {
    log.error(
      { operation, err: error instanceof Error ? error : new Error(String(error)) },
      'an asset file operation failed with an unexpected error',
    );
  } else {
    log.warn({ operation, code }, 'an asset file operation was refused by the disk');
  }
  return code;
}
