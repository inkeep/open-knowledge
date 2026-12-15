import { createHash } from 'node:crypto';
import { type BigIntStats, constants, createReadStream, type Stats, statSync } from 'node:fs';
import { type FileHandle, open, readdir, realpath, stat } from 'node:fs/promises';
import { dirname, extname, isAbsolute, join, relative, resolve } from 'node:path';
import { pipeline } from 'node:stream/promises';
import { ASSET_EXTENSIONS } from '@inkeep/openknowledge-core';
import { ASSET_PUBLISH_TEMP_STEM, atomicTempPath } from '@inkeep/openknowledge-core/server';
import { isWithinContentDir } from '../content-path.ts';
import { classifyFilesystemErrno, type FilesystemErrnoClass } from '../fs-errno.ts';
import {
  assertNoSymlinkEscape,
  isAlreadyExistsError,
  isClientPathErrno,
  isContainmentRejection,
} from '../fs-safety.ts';
import {
  normalizeFsPath,
  tracedChmodSync,
  tracedCopyFile,
  tracedCreateWriteStream,
  tracedLinkSync,
  tracedMkdirSync,
  tracedRenameSync,
  tracedUnlinkSync,
} from '../fs-traced.ts';
import { errnoCode } from '../http/handler-utils.ts';
import { getLogger } from '../logger.ts';
import { BACKSLASH_IS_PATH_SEPARATOR, toContentSeparators } from '../path-utils.ts';
import {
  mintTempUploadPath,
  recordPublishCopy,
  stagedCleanupReporter,
  unlinkStagedQuiet,
} from '../upload-staging.ts';
import { fromWebReadable, toWebReadable } from '../web-stream.ts';
import {
  type AssetDeleteResult,
  type AssetDuplicateCriteria,
  type AssetGetOptions,
  type AssetGetRefusal,
  type AssetGetResult,
  type AssetHead,
  type AssetPutRefusal,
  type AssetPutResult,
  AssetReadEndedEarlyError,
  type AssetReplaceResult,
  type AssetSource,
  type AssetStore,
  type RestartableAssetSource,
} from './providers.ts';

export interface LocalAssetStoreOptions {
  readonly contentDir: string;
  readonly uploadStagingDir: string;
}

const MAX_DEDUP_SCAN_CANDIDATES = 1000;

const storeLog = getLogger('asset-store');

const STORE_CLEANUP = stagedCleanupReporter('asset-store', 'asset.store.cleanup-failed');

type MechanismRefusal = 'storage-full' | 'storage-readonly' | 'storage-error';

type LogFields = Readonly<Record<string, string | undefined>>;

type LinkOutcome =
  | { readonly ok: true }
  | {
      readonly ok: false;
      readonly reason: AssetPutRefusal | 'cross-device';
      readonly code: string | undefined;
    };

type CanonicalRelative =
  | { readonly ok: true; readonly path: string }
  | { readonly ok: false; readonly reason: AssetGetRefusal };

type ResolvedTarget =
  | { readonly ok: true; readonly absolute: string }
  | { readonly ok: false; readonly reason: 'invalid-path' | 'storage-error' };

const MECHANISM_REFUSAL_BY_ERRNO_CLASS = {
  full: 'storage-full',
  readonly: 'storage-readonly',
  error: 'storage-error',
} as const satisfies Record<FilesystemErrnoClass, MechanismRefusal>;

function classifyAssetErrno(err: unknown): MechanismRefusal {
  return MECHANISM_REFUSAL_BY_ERRNO_CLASS[classifyFilesystemErrno(err)];
}

const SEGMENT_SEPARATOR = BACKSLASH_IS_PATH_SEPARATOR ? /[/\\]/ : '/';

function relativeSegments(path: string): readonly string[] | null {
  if (path.includes('\0')) return null;
  if (isAbsolute(path) || /^[a-zA-Z]:/.test(path)) return null;
  const segments = path.split(SEGMENT_SEPARATOR);
  if (segments.some((segment) => segment === '' || segment === '.' || segment === '..')) {
    return null;
  }
  return segments;
}

async function streamingSha256(path: string): Promise<string> {
  const hash = createHash('sha256');
  await pipeline(createReadStream(path), hash);
  return hash.digest('hex');
}

function isSameVersion(before: BigIntStats, after: BigIntStats): boolean {
  return (
    before.ino === after.ino &&
    before.size === after.size &&
    before.mtimeNs === after.mtimeNs &&
    before.ctimeNs === after.ctimeNs
  );
}

async function statOfVersion(
  path: string,
  expectedSha256: string,
): Promise<BigIntStats | undefined> {
  try {
    const before = statSync(path, { bigint: true });
    if (!before.isFile()) return undefined;
    if ((await streamingSha256(path)) !== expectedSha256) return undefined;
    const after = statSync(path, { bigint: true });
    return isSameVersion(before, after) ? after : undefined;
  } catch (err) {
    if (errnoCode(err) === 'ENOENT') return undefined;
    throw err;
  }
}

function readFullAsset(
  absolute: string,
  file: FileHandle,
  byteLength: number,
): ReadableStream<Uint8Array> {
  const stream = toWebReadable(
    createReadStream(absolute, { fd: file, end: Math.max(0, byteLength - 1) }),
  );
  let deliveredBytes = 0;
  return stream.pipeThrough(
    new TransformStream<Uint8Array, Uint8Array>({
      transform(chunk, controller) {
        if (byteLength === 0) return;
        deliveredBytes += chunk.byteLength;
        controller.enqueue(chunk);
      },
      flush() {
        if (deliveredBytes !== byteLength) {
          throw new AssetReadEndedEarlyError();
        }
      },
    }),
  );
}

export class LocalAssetStore implements AssetStore {
  private readonly contentDir: string;
  private readonly uploadStagingDir: string;

  constructor(options: LocalAssetStoreOptions) {
    this.contentDir = resolve(options.contentDir);
    this.uploadStagingDir = resolve(options.uploadStagingDir);
  }

  async put(path: string, source: AssetSource): Promise<AssetPutResult> {
    const target = this.resolveTarget(path);
    if (!target.ok) return target;

    const destDir = dirname(target.absolute);
    try {
      tracedMkdirSync(destDir, { recursive: true });
    } catch (err) {
      if (!isAlreadyExistsError(err)) {
        return refuse(
          'asset.store.dest-mkdir-failed',
          classifyAssetErrno(err),
          { code: errnoCode(err), path: normalizeFsPath(destDir) },
          '[asset-store] the destination directory could not be created',
        );
      }
    }

    if (source.kind === 'restartable' && source.tempPath !== undefined) {
      return this.finalize(source.tempPath, target.absolute);
    }

    let staged: string;
    try {
      staged = mintTempUploadPath(this.uploadStagingDir);
    } catch (err) {
      return refuse(
        'asset.store.staging-mint-failed',
        classifyAssetErrno(err),
        { code: errnoCode(err), path: normalizeFsPath(this.uploadStagingDir) },
        '[asset-store] the staging directory could not be prepared',
      );
    }
    const web = source.kind === 'restartable' ? source.openStream() : source.stream;
    try {
      await pipeline(fromWebReadable(web), tracedCreateWriteStream(staged));
    } catch (err) {
      unlinkStagedQuiet(staged, STORE_CLEANUP);
      return refuse(
        'asset.store.staging-write-failed',
        classifyAssetErrno(err),
        { code: errnoCode(err), path: normalizeFsPath(staged) },
        '[asset-store] staging the incoming bytes failed',
      );
    }
    const result = await this.finalize(staged, target.absolute);
    unlinkStagedQuiet(staged, STORE_CLEANUP);
    return result;
  }

  private async finalize(from: string, to: string): Promise<AssetPutResult> {
    const linked = linkInto(from, to);
    if (linked.ok) return linked;
    if (linked.reason !== 'cross-device') return refuseLink(linked.reason, linked.code, to);

    const destDir = dirname(to);
    const restaged = join(destDir, atomicTempPath(ASSET_PUBLISH_TEMP_STEM));
    let record: string;
    try {
      record = recordPublishCopy(this.uploadStagingDir, this.contentDir, restaged);
    } catch (err) {
      return refuseFinalize('asset.store.publish-record-failed', classifyAssetErrno(err), {
        code: errnoCode(err),
        path: normalizeFsPath(this.uploadStagingDir),
      });
    }
    try {
      await tracedCopyFile(from, restaged);
    } catch (err) {
      releasePublishCopy(restaged, record);
      return refuseFinalize('asset.store.restage-copy-failed', classifyAssetErrno(err), {
        code: errnoCode(err),
        destDir: normalizeFsPath(destDir),
      });
    }
    const relinked = linkInto(restaged, to);
    releasePublishCopy(restaged, record);
    if (relinked.ok) return relinked;
    if (relinked.reason !== 'cross-device') return refuseLink(relinked.reason, relinked.code, to);
    return refuseFinalize('asset.store.restage-still-cross-device', 'storage-error', {
      destDir: normalizeFsPath(destDir),
    });
  }

  async replace(
    path: string,
    source: RestartableAssetSource,
    expectedSha256: string,
  ): Promise<AssetReplaceResult> {
    const target = this.resolveTarget(path);
    if (!target.ok) return target;
    if (source.tempPath === undefined) return { ok: false, reason: 'storage-error' };
    const restaged = join(dirname(target.absolute), atomicTempPath(ASSET_PUBLISH_TEMP_STEM));
    let record: string;
    try {
      record = recordPublishCopy(this.uploadStagingDir, this.contentDir, restaged);
    } catch (err) {
      return refuseFinalize('asset.store.publish-record-failed', classifyAssetErrno(err), {
        code: errnoCode(err),
        path: normalizeFsPath(this.uploadStagingDir),
      });
    }
    try {
      await tracedCopyFile(source.tempPath, restaged);
      const current = await statOfVersion(target.absolute, expectedSha256);
      if (current === undefined) {
        releasePublishCopy(restaged, record);
        return { ok: false, reason: 'changed' };
      }
      tracedChmodSync(restaged, Number(current.mode) & 0o777);
      tracedRenameSync(restaged, target.absolute);
    } catch (err) {
      releasePublishCopy(restaged, record);
      return refuse(
        'asset.store.replace-failed',
        classifyAssetErrno(err),
        { code: errnoCode(err), path: normalizeFsPath(target.absolute) },
        '[asset-store] replacing the file in place failed',
      );
    }
    unlinkStagedQuiet(record, STORE_CLEANUP);
    return { ok: true };
  }

  async head(path: string): Promise<AssetHead | null> {
    const target = this.resolveTarget(path);
    if (!target.ok) return null;
    try {
      const stats = statSync(target.absolute);
      return stats.isFile() ? { byteLength: stats.size } : null;
    } catch (err) {
      const code = errnoCode(err);
      if (code !== 'ENOENT') {
        storeLog.warn(
          { event: 'asset.store.head-failed', code, path: normalizeFsPath(target.absolute) },
          '[asset-store] head could not read the asset — reporting it as missing',
        );
      }
      return null;
    }
  }

  async readSha256(path: string): Promise<string | null> {
    const target = this.resolveTarget(path);
    if (!target.ok) return null;
    try {
      if (!statSync(target.absolute).isFile()) return null;
      return await streamingSha256(target.absolute);
    } catch (err) {
      const code = errnoCode(err);
      if (code !== 'ENOENT') {
        storeLog.warn(
          { event: 'asset.store.hash-read-failed', code, path: normalizeFsPath(target.absolute) },
          '[asset-store] the asset could not be hashed — reporting it as missing',
        );
      }
      return null;
    }
  }

  async delete(path: string): Promise<AssetDeleteResult> {
    const target = this.resolveTarget(path);
    if (!target.ok) return target;
    try {
      tracedUnlinkSync(target.absolute);
      return { ok: true };
    } catch (err) {
      if (errnoCode(err) === 'ENOENT') return { ok: true };
      return refuse(
        'asset.store.delete-failed',
        'storage-error',
        { code: errnoCode(err), path: normalizeFsPath(target.absolute) },
        '[asset-store] the asset could not be removed',
      );
    }
  }

  async get(path: string, options?: AssetGetOptions): Promise<AssetGetResult> {
    const target = this.resolveTarget(path);
    if (!target.ok) return target;

    let file: FileHandle;
    try {
      file = await open(target.absolute, constants.O_RDONLY | (constants.O_NONBLOCK ?? 0));
    } catch (err) {
      return this.answerUnopened(err, target.absolute);
    }
    const result = await this.readOpened(file, target.absolute, options);
    if (!result.ok) await closeRefusedAsset(file, target.absolute);
    return result;
  }

  private async answerUnopened(openError: unknown, absolute: string): Promise<AssetGetResult> {
    let stats: Stats;
    try {
      stats = await stat(absolute);
    } catch {
      return refuseUnreadable(openError, absolute, 'asset.store.get-open-failed');
    }
    if (!stats.isFile()) return { ok: false, reason: 'not-found' };

    const canonical = await this.canonicalRelative(absolute);
    if (!canonical.ok) return canonical;

    storeLog.warn(
      {
        event: 'asset.store.get-open-failed',
        code: errnoCode(openError),
        path: normalizeFsPath(absolute),
      },
      '[asset-store] the asset could not be opened, so reading it will fail',
    );
    return {
      ok: true,
      stream: failedRead(openError),
      byteLength: stats.size,
      path: canonical.path,
      mtimeMs: stats.mtimeMs,
    };
  }

  private async readOpened(
    file: FileHandle,
    absolute: string,
    options: AssetGetOptions | undefined,
  ): Promise<AssetGetResult> {
    let stats: Stats;
    try {
      stats = await file.stat();
    } catch (err) {
      return refuseUnreadable(err, absolute, 'asset.store.get-stat-failed');
    }
    if (!stats.isFile()) return { ok: false, reason: 'not-found' };

    const canonical = await this.canonicalRelative(absolute);
    if (!canonical.ok) return canonical;

    const range = options?.range;
    const byteLength = stats.size;
    const stream =
      range === undefined
        ? readFullAsset(absolute, file, byteLength)
        : toWebReadable(
            createReadStream(absolute, { fd: file, start: range.start, end: range.end }),
          );

    return {
      ok: true,
      stream,
      byteLength,
      path: canonical.path,
      mtimeMs: stats.mtimeMs,
    };
  }

  async listNames(dir: string): Promise<readonly string[] | null> {
    const target =
      dir === '' ? ({ ok: true, absolute: this.contentDir } as const) : this.resolveTarget(dir);
    if (!target.ok) return null;
    try {
      return await readdir(target.absolute);
    } catch (err) {
      const code = errnoCode(err);
      if (code === 'ENOENT') return [];
      getLogger('upload').warn(
        {
          event: 'upload-name-precheck-skip',
          reason: 'listing-failed',
          code,
          destDir: normalizeFsPath(target.absolute),
        },
        '[upload] directory listing failed — the collision walk falls back to exclusive create',
      );
      return null;
    }
  }

  async findDuplicate(dir: string, criteria: AssetDuplicateCriteria): Promise<string | null> {
    const target =
      dir === '' ? ({ ok: true, absolute: this.contentDir } as const) : this.resolveTarget(dir);
    if (!target.ok) return null;

    const log = getLogger('upload');
    let entries: string[];
    try {
      entries = await readdir(target.absolute);
    } catch (err) {
      const code = errnoCode(err);
      if (code !== 'ENOENT') {
        log.warn(
          {
            event: 'upload-dedup-skip',
            reason: 'listing-failed',
            code,
            destDir: normalizeFsPath(target.absolute),
          },
          '[upload-dedup] directory listing failed — degrading to no-dedup for this upload',
        );
      }
      return null;
    }

    let scanned = 0;
    for (const entry of entries) {
      const ext = extname(entry).slice(1).toLowerCase();
      if (!ASSET_EXTENSIONS.has(ext)) continue;
      const fullPath = resolve(target.absolute, entry);
      let entryStat: Awaited<ReturnType<typeof stat>>;
      try {
        entryStat = await stat(fullPath);
      } catch (err) {
        const code = errnoCode(err);
        if (code !== 'ENOENT') {
          log.warn(
            { event: 'upload-dedup-skip', reason: 'stat-failed', code, entry },
            '[upload-dedup] skipped candidate — stat failed',
          );
        }
        continue;
      }
      if (!entryStat.isFile() || entryStat.size !== criteria.byteLength) continue;
      scanned++;
      if (scanned > MAX_DEDUP_SCAN_CANDIDATES) {
        log.warn(
          {
            event: 'upload-dedup-skip',
            reason: 'scan-cap-exceeded',
            destDir: normalizeFsPath(target.absolute),
            scanned: MAX_DEDUP_SCAN_CANDIDATES,
            expectedSize: criteria.byteLength,
          },
          `[upload-dedup] candidate scan exceeded ${MAX_DEDUP_SCAN_CANDIDATES} same-size siblings — degrading to no-dedup for this upload`,
        );
        return null;
      }
      let candidateSha: string;
      try {
        candidateSha = await streamingSha256(fullPath);
      } catch (err) {
        const code = errnoCode(err);
        if (code !== 'ENOENT') {
          log.warn(
            { event: 'upload-dedup-skip', reason: 'read-failed', code, entry },
            '[upload-dedup] skipped candidate — read failed',
          );
        }
        continue;
      }
      if (candidateSha === criteria.sha256) return entry;
    }
    return null;
  }

  private resolveTarget(path: string): ResolvedTarget {
    const segments = relativeSegments(path);
    if (segments === null) return { ok: false, reason: 'invalid-path' };
    const absolute = resolve(this.contentDir, segments.join('/'));
    if (!isWithinContentDir(absolute, this.contentDir)) {
      return { ok: false, reason: 'invalid-path' };
    }
    try {
      assertNoSymlinkEscape(absolute, this.contentDir);
    } catch (err) {
      if (isContainmentRejection(err) || isClientPathErrno(err)) {
        return { ok: false, reason: 'invalid-path' };
      }
      return refuse(
        'asset.store.target-probe-failed',
        'storage-error',
        { code: errnoCode(err), path: normalizeFsPath(absolute) },
        '[asset-store] the containment probe could not complete',
      );
    }
    return { ok: true, absolute };
  }

  private async canonicalRelative(absolute: string): Promise<CanonicalRelative> {
    try {
      const root = await realpath(this.contentDir);
      const canonical = await realpath(absolute);
      if (!isWithinContentDir(canonical, root)) return { ok: false, reason: 'invalid-path' };
      return { ok: true, path: toContentSeparators(relative(root, canonical)) };
    } catch (err) {
      const code = errnoCode(err);
      if (code === 'ENOENT') return { ok: false, reason: 'not-found' };
      storeLog.warn(
        { event: 'asset.store.canonicalization-failed', code, path: normalizeFsPath(absolute) },
        '[asset-store] canonicalization failed — refusing the read as a storage error',
      );
      return { ok: false, reason: 'storage-error' };
    }
  }
}

function failedRead(error: unknown): ReadableStream<Uint8Array> {
  return new ReadableStream<Uint8Array>(
    {
      pull(controller) {
        controller.error(error);
      },
    },
    { highWaterMark: 0 },
  );
}

async function closeRefusedAsset(file: FileHandle, absolute: string): Promise<void> {
  try {
    await file.close();
  } catch (err) {
    storeLog.warn(
      {
        event: 'asset.store.get-close-failed',
        code: errnoCode(err),
        path: normalizeFsPath(absolute),
      },
      '[asset-store] a refused asset could not be closed',
    );
  }
}

function refuseUnreadable(
  err: unknown,
  absolute: string,
  event: 'asset.store.get-open-failed' | 'asset.store.get-stat-failed',
): AssetGetResult {
  const code = errnoCode(err);
  if (code === 'ENOENT') return { ok: false, reason: 'not-found' };
  if (isClientPathErrno(err)) return { ok: false, reason: 'invalid-path' };
  return refuse(
    event,
    'storage-error',
    { code, path: normalizeFsPath(absolute) },
    '[asset-store] the asset could not be read',
  );
}

function releasePublishCopy(copy: string, record: string): void {
  if (unlinkStagedQuiet(copy, STORE_CLEANUP)) unlinkStagedQuiet(record, STORE_CLEANUP);
}

function linkInto(from: string, to: string): LinkOutcome {
  try {
    tracedLinkSync(from, to);
    return { ok: true };
  } catch (err) {
    const code = errnoCode(err);
    if (code === 'EEXIST') return { ok: false, reason: 'exists', code };
    if (code === 'EXDEV') return { ok: false, reason: 'cross-device', code };
    return { ok: false, reason: classifyAssetErrno(err), code };
  }
}

function refuse<R extends string>(
  event: string,
  reason: R,
  fields: LogFields,
  message: string,
): { readonly ok: false; readonly reason: R } {
  storeLog.warn({ event, reason, ...fields }, message);
  return { ok: false, reason };
}

function refuseFinalize(
  event: string,
  reason: MechanismRefusal,
  fields: LogFields,
): AssetPutResult {
  return refuse(event, reason, fields, '[asset-store] cross-device finalize could not complete');
}

function refuseLink(reason: AssetPutRefusal, code: string | undefined, to: string): AssetPutResult {
  if (reason === 'exists') return { ok: false, reason };
  return refuse(
    'asset.store.link-failed',
    reason,
    { code, path: normalizeFsPath(to) },
    '[asset-store] linking the staged bytes into place failed',
  );
}
