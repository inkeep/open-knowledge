import {
  type BigIntStats,
  closeSync,
  createReadStream,
  openSync,
  readSync,
  realpathSync,
  statSync,
} from 'node:fs';
import { dirname, extname, relative, resolve } from 'node:path';
import { pipeline } from 'node:stream/promises';
import { ASSET_EXTENSIONS, INLINE_RENDERABLE_EXTENSIONS } from '@inkeep/openknowledge-core';
import type { ReadFileHead } from '@inkeep/openknowledge-core/secret-paths';
import { filesystemIdentity, statMtimeMs } from '@inkeep/openknowledge-core/server';
import type { UploadIntake, UploadPlacement } from '@inkeep/openknowledge-core/uploads';
import { fileTypeFromBuffer } from 'file-type';
import { toContentRelativePath } from '../asset-references.ts';
import type { BrainOpenRefusal } from '../brain-open-refusal.ts';
import { isReservedBrainStatePath } from '../content/managed-doc-enum.ts';
import { secretFileHeadAt } from '../content-filter.ts';
import { isWithinContentDir } from '../content-path.ts';
import type { DiskEvent } from '../file-watcher.ts';
import type { FolderSyncPausedError } from '../folder-sync-pause.ts';
import {
  assertNoSymlinkEscape,
  canonicalRelPathForNewTarget,
  isAlreadyExistsError,
  isClientPathErrno,
  isContainmentRejection,
} from '../fs-safety.ts';
import { normalizeFsPath, tracedCreateWriteStream, tracedMkdirSync } from '../fs-traced.ts';
import { errnoCode } from '../http/handler-utils.ts';
import { getLogger } from '../logger.ts';
import { toContentSeparators, toPosix } from '../path-utils.ts';
import {
  type AssetNameRefusalReason,
  assetCollisionCandidates,
  assetNameShapeRefusalOf,
  type CloudAssetNameProposal,
  foldAssetName,
  type HostNameRules,
  hostNameRulesOf,
  proposeCloudAssetName,
  resolveUploadPlacement,
  sanitizeFilename,
  takesPasteName,
  uploadAnchorDocument,
} from '../storage/asset-naming-policy.ts';
import type {
  AssetDuplicateCriteria,
  AssetPutRefusal,
  AssetStore,
  RestartableAssetSource,
} from '../storage/providers.ts';
import {
  findSymlinkedPath,
  type SymlinkFinder,
  symlinkedPathMessage,
} from '../symlinked-path-refusal.ts';
import { classifyUploadErrno, type UploadWriteReason } from '../upload-errors.ts';
import {
  mintTempUploadPath,
  UPLOAD_STAGING_CLEANUP,
  unlinkStagedQuiet,
} from '../upload-staging.ts';
import { fromWebReadable, toWebReadable } from '../web-stream.ts';
import {
  type AssetDisposition,
  ATTACHMENT_ONLY_CONTENT_TYPE,
  ATTACHMENT_ONLY_DISPOSITION,
  assetContentTypeForPath,
  classifyAssetDisposition,
} from './asset-classification.ts';
import { nextAvailableDuplicateAssetPath, splitContentPath } from './duplicate-name.ts';

interface ServableAsset extends AssetDisposition {
  relativePath: string;
  contentType: string;
}

type ServeResolution =
  | { ok: true; asset: ServableAsset }
  | {
      ok: false;
      reason: 'missing-path' | 'not-found' | 'invalid-path';
      cause?: unknown;
    };

interface StoreUploadInput {
  tempPath: string;
  sha: string;
  byteLength: number;
  filename: string;
  parentDocName: string;
  placement: UploadPlacement | undefined;
  folder?: string;
  intake?: Extract<UploadIntake, 'clipboard_paste'> | undefined;
  exact?: boolean;
  reservedNames?: readonly string[];
}

interface ReplaceUploadInput {
  readonly tempPath: string;
  readonly sha: string;
  readonly byteLength: number;
  readonly path: string;
  readonly expectedSha256: string;
}

type ReplaceUploadOutcome =
  | { readonly ok: true; readonly path: string }
  | { readonly ok: false; readonly kind: 'changed' }
  | Extract<
      StoreUploadOutcome,
      { kind: 'write-failed' | 'dest-validation-error' | 'folder-paused' | 'not-admitted' }
    >;

type StoreUploadOutcome =
  | { ok: true; src: string; path: string; deduped: boolean; mime: string | null }
  | { ok: false; kind: 'path-escape'; cause?: unknown }
  | { ok: false; kind: 'dest-validation-error'; cause: unknown; destDir: string }
  | { ok: false; kind: 'reserved-destination'; destDir: string }
  | { ok: false; kind: 'parent-not-found'; parentDocName: string }
  | { ok: false; kind: 'symlinked-destination'; message: string }
  | { ok: false; kind: 'mkdir-failed'; reason: UploadWriteReason; cause: unknown }
  | { ok: false; kind: 'name-refused'; reason: AssetNameRefusalReason }
  | { ok: false; kind: 'name-taken'; path: string }
  | {
      ok: false;
      kind: 'write-failed';
      reason: UploadWriteReason;
      filename: string;
    }
  | { ok: false; kind: 'not-admitted'; refusal: BrainOpenRefusal }
  | { ok: false; kind: 'folder-paused'; refusal: FolderSyncPausedError };

type AssetDeletePolicyRefusal = 'not-found' | 'type-mismatch' | 'invalid-path' | 'storage-error';

type AssetDeleteOutcome =
  | { readonly ok: true }
  | { readonly ok: false; readonly reason: AssetDeletePolicyRefusal };

type AssetDuplicateRefusal =
  | 'not-found'
  | 'type-mismatch'
  | 'destination-excluded'
  | 'invalid-path'
  | 'storage-full'
  | 'storage-readonly'
  | 'storage-error';

type AssetDuplicateOutcome =
  | { readonly ok: true; readonly path: string }
  | { readonly ok: false; readonly reason: AssetDuplicateRefusal };

type CreatedFileIndexEvent = Omit<Extract<DiskEvent, { kind: 'file-create' }>, 'kind'>;

export interface AssetService {
  resolveServableAsset(requestedPath: string | null): ServeResolution;
  storeUpload(input: StoreUploadInput): Promise<StoreUploadOutcome>;
  replaceUpload(input: ReplaceUploadInput): Promise<ReplaceUploadOutcome>;
  deleteAsset(
    relativePath: string,
    retire?: (relativePath: string) => Promise<void>,
  ): Promise<AssetDeleteOutcome>;
  duplicateAsset(relativePath: string): Promise<AssetDuplicateOutcome>;
}

export interface AssetServiceDeps {
  contentDir: string;
  uploadStagingDir: string;
  getAssetStore: () => AssetStore;
  assertContentPath?: (path: string) => void;
  documentAt: (path: string) => boolean;
  isPathIgnored?: (relativePath: string) => boolean;
  isPathWithheldFromReads: (relativePath: string, readHead?: ReadFileHead) => boolean;
  getAttachmentFolderPath: () => Promise<string>;
  resolveTrackedFile?: (relativePath: string) => string | undefined;
  mutateFileIndexFileCreate?: (event: CreatedFileIndexEvent) => void;
  hostNameRules?: HostNameRules;
  findSymlink?: SymlinkFinder;
}

type CanonicalResolution =
  | { ok: true; relativePath: string }
  | { ok: false; reason: 'not-found' | 'invalid-path'; cause?: unknown };

function readTempFileHead(path: string, n: number): Buffer {
  const fd = openSync(path, 'r');
  try {
    const buf = Buffer.alloc(n);
    const read = readSync(fd, buf, 0, n, 0);
    return buf.subarray(0, read);
  } finally {
    closeSync(fd);
  }
}

const PUT_REFUSAL_TO_UPLOAD_REASON = {
  'invalid-path': 'urn:openknowledge:error:storage-error',
  'too-large': 'urn:openknowledge:error:payload-too-large',
  'rate-limited': 'urn:openknowledge:error:rate-limited',
  'content-mismatch': 'urn:openknowledge:error:content-mismatch',
  'storage-full': 'urn:openknowledge:error:storage-full',
  'storage-readonly': 'urn:openknowledge:error:storage-readonly',
  'storage-error': 'urn:openknowledge:error:storage-error',
} as const satisfies Record<Exclude<AssetPutRefusal, 'exists'>, UploadWriteReason>;

const PUT_REFUSAL_TO_DUPLICATE_REFUSAL = {
  'invalid-path': 'invalid-path',
  'too-large': 'storage-error',
  'rate-limited': 'storage-error',
  'content-mismatch': 'storage-error',
  'storage-full': 'storage-full',
  'storage-readonly': 'storage-readonly',
  'storage-error': 'storage-error',
} as const satisfies Record<Exclude<AssetPutRefusal, 'exists'>, AssetDuplicateRefusal>;

type SuffixWalkResult =
  | { readonly ok: true; readonly name: string }
  | { readonly ok: false; readonly reason: UploadWriteReason };

function joinContentRelative(dir: string, name: string): string {
  return dir === '' ? name : `${dir}/${name}`;
}

export function proposeUploadName(naming: CloudAssetNameProposal): string {
  return takesPasteName(naming) ? proposeCloudAssetName(naming) : sanitizeFilename(naming.filename);
}

export function firstFreeUploadName(
  proposed: string,
  listed: readonly string[] | null | undefined,
): string | undefined {
  const takenFolds = new Set((listed ?? []).map(foldAssetName));
  return assetCollisionCandidates(proposed).find(
    (candidate) => !takenFolds.has(foldAssetName(candidate)),
  );
}

export function occupantAtExactName(
  exactName: string,
  listed: readonly string[] | null | undefined,
): string | undefined {
  if (listed === null || listed === undefined) return exactName;
  if (listed.includes(exactName)) return exactName;
  const fold = foldAssetName(exactName);
  return listed.find((name) => foldAssetName(name) === fold);
}

async function holdsSameBytes(
  store: AssetStore,
  path: string,
  claim: AssetDuplicateCriteria,
): Promise<boolean> {
  if (store.readSha256 === undefined) return false;
  if ((await store.head(path))?.byteLength !== claim.byteLength) return false;
  return (await store.readSha256(path)) === claim.sha256;
}

/** @lintignore Consumed only by assets.type-tests.ts, which knip treats as an unused file. */
export async function putAssetWithSuffixWalk(
  store: AssetStore,
  dirRelativePath: string,
  sanitized: string,
  source: RestartableAssetSource,
): Promise<SuffixWalkResult> {
  for (const name of assetCollisionCandidates(sanitized)) {
    const outcome = await store.put(joinContentRelative(dirRelativePath, name), source);
    if (outcome.ok) return { ok: true, name };
    if (outcome.reason === 'exists') continue;
    return { ok: false, reason: PUT_REFUSAL_TO_UPLOAD_REASON[outcome.reason] };
  }
  return { ok: false, reason: 'urn:openknowledge:error:collision-exhaustion' };
}

async function putAssetAtExactName(
  store: AssetStore,
  dirRelativePath: string,
  name: string,
  source: RestartableAssetSource,
): Promise<SuffixWalkResult | { readonly ok: false; readonly reason: 'name-taken' }> {
  const outcome = await store.put(joinContentRelative(dirRelativePath, name), source);
  if (outcome.ok) return { ok: true, name };
  if (outcome.reason === 'exists') return { ok: false, reason: 'name-taken' };
  return { ok: false, reason: PUT_REFUSAL_TO_UPLOAD_REASON[outcome.reason] };
}

export function createAssetService(deps: AssetServiceDeps): AssetService {
  function resolveCanonical(assetPath: string): CanonicalResolution {
    const resolvedContentDir = realpathSync(deps.contentDir);
    const requestedPath = resolve(resolvedContentDir, assetPath);
    let canonicalPath: string;
    try {
      canonicalPath = realpathSync(requestedPath);
      deps.assertContentPath?.(canonicalPath);
    } catch (err) {
      return { ok: false, reason: 'not-found', cause: err };
    }
    if (!isWithinContentDir(canonicalPath, resolvedContentDir)) {
      return { ok: false, reason: 'invalid-path' };
    }
    let stat: ReturnType<typeof statSync>;
    try {
      stat = statSync(canonicalPath);
    } catch (err) {
      return { ok: false, reason: 'not-found', cause: err };
    }
    if (!stat.isFile()) {
      return { ok: false, reason: 'not-found' };
    }
    const relativePath = toContentRelativePath(resolvedContentDir, canonicalPath);
    if (relativePath !== toContentSeparators(assetPath)) {
      return { ok: false, reason: 'invalid-path' };
    }
    return { ok: true, relativePath };
  }

  function resolveExactOrTracked(assetPath: string): CanonicalResolution {
    const exact = resolveCanonical(assetPath);
    if (exact.ok || exact.reason !== 'not-found') return exact;
    const requested = toPosix(assetPath);
    const tracked = deps.resolveTrackedFile?.(requested);
    if (tracked === undefined || tracked === requested || deps.isPathIgnored?.(tracked)) {
      return exact;
    }
    const resolved = resolveCanonical(tracked);
    return resolved.ok ? resolved : exact;
  }

  async function storeUpload(input: StoreUploadInput): Promise<StoreUploadOutcome> {
    const { tempPath, sha, byteLength, filename, parentDocName, placement, folder } = input;
    const { intake, exact, reservedNames } = input;

    const cleanupTempfile = () => {
      unlinkStagedQuiet(tempPath, UPLOAD_STAGING_CLEANUP);
    };

    const resolvedContentDir = resolve(deps.contentDir);
    const placedFolder = await resolveUploadPlacement(
      {
        folder,
        parentDocName,
        placement,
      },
      deps.getAttachmentFolderPath,
    );
    if (placedFolder === undefined) {
      cleanupTempfile();
      return { ok: false, kind: 'path-escape' };
    }
    const destDir = resolve(resolvedContentDir, placedFolder);
    if (!isWithinContentDir(destDir, resolvedContentDir)) {
      cleanupTempfile();
      return { ok: false, kind: 'path-escape' };
    }
    try {
      assertNoSymlinkEscape(destDir, resolvedContentDir);
      deps.assertContentPath?.(destDir);
    } catch (err) {
      cleanupTempfile();
      if (isContainmentRejection(err)) {
        return { ok: false, kind: 'path-escape' };
      }
      return { ok: false, kind: 'dest-validation-error', cause: err, destDir };
    }
    const anchor = uploadAnchorDocument({ folder, parentDocName, placement });
    if (anchor !== undefined && !deps.documentAt(anchor)) {
      cleanupTempfile();
      return { ok: false, kind: 'parent-not-found', parentDocName: anchor };
    }
    const linked = findSymlinkedPath(deps.findSymlink, [
      toContentSeparators(relative(resolvedContentDir, destDir)),
    ]);
    if (linked !== undefined) {
      cleanupTempfile();
      return {
        ok: false,
        kind: 'symlinked-destination',
        message: symlinkedPathMessage(linked, 'destination'),
      };
    }
    const canonicalDestRel = canonicalRelPathForNewTarget(
      destDir,
      resolvedContentDir,
      getLogger('upload'),
    );
    if (isReservedBrainStatePath(canonicalDestRel)) {
      cleanupTempfile();
      return { ok: false, kind: 'reserved-destination', destDir };
    }
    try {
      tracedMkdirSync(destDir, { recursive: true });
    } catch (err) {
      if (!isAlreadyExistsError(err)) {
        cleanupTempfile();
        const reason = classifyUploadErrno(err as NodeJS.ErrnoException);
        return { ok: false, kind: 'mkdir-failed', reason, cause: err };
      }
    }

    try {
      const realDestDir = realpathSync(destDir);
      deps.assertContentPath?.(realDestDir);
      let realContentDir: string;
      try {
        realContentDir = realpathSync(resolvedContentDir);
      } catch {
        realContentDir = resolvedContentDir;
      }
      if (!isWithinContentDir(realDestDir, realContentDir)) {
        cleanupTempfile();
        return { ok: false, kind: 'path-escape' };
      }
      if (isReservedBrainStatePath(toPosix(relative(realContentDir, realDestDir)))) {
        cleanupTempfile();
        return { ok: false, kind: 'reserved-destination', destDir };
      }
    } catch (e) {
      const code = errnoCode(e);
      if (code === 'ENOENT') {
      } else {
        cleanupTempfile();
        return { ok: false, kind: 'path-escape', cause: e };
      }
    }

    const SNIFF_HEAD_BYTES = 4100;
    const head = readTempFileHead(tempPath, SNIFF_HEAD_BYTES);
    const fileTypeResult = await fileTypeFromBuffer(head);
    let detectedMime: string | undefined = fileTypeResult?.mime;
    let detectedExt: string | undefined = fileTypeResult?.ext;
    /*
     * STOP: this fallback is LOAD-BEARING — SVG must render via
     * <img>, never inline DOM. Do not remove without a compensating guard.
     */
    if (!detectedMime || (detectedMime === 'application/xml' && detectedExt === 'xml')) {
      const headText = head.subarray(0, 256).toString('utf-8').replace(/^﻿/, '').trimStart();
      if (
        headText.startsWith('<svg') ||
        (headText.startsWith('<?xml') && headText.includes('<svg'))
      ) {
        detectedMime = 'image/svg+xml';
        detectedExt = 'svg';
      }
    }

    const store = deps.getAssetStore();
    const destDirRelative = toContentSeparators(relative(resolvedContentDir, destDir));
    const naming = { filename, sniffedExt: detectedExt, intake, now: new Date() };
    const proposed = proposeUploadName(naming);
    const shapeRefusal = assetNameShapeRefusalOf(
      proposed,
      deps.hostNameRules ?? hostNameRulesOf(process.platform),
    );
    if (shapeRefusal !== undefined) {
      cleanupTempfile();
      return { ok: false, kind: 'name-refused', reason: shapeRefusal };
    }
    const listed = await store.listNames?.(destDirRelative);

    const exactOccupant = takesPasteName(naming)
      ? undefined
      : occupantAtExactName(proposed, listed);
    if (
      exactOccupant !== undefined &&
      (await holdsSameBytes(store, joinContentRelative(destDirRelative, exactOccupant), {
        byteLength,
        sha256: sha,
      }))
    ) {
      cleanupTempfile();
      const occupantPath = resolve(destDir, exactOccupant);
      try {
        deps.assertContentPath?.(occupantPath);
      } catch (cause) {
        return { ok: false, kind: 'dest-validation-error', cause, destDir };
      }
      return {
        ok: true,
        src: exactOccupant,
        path: toContentSeparators(relative(deps.contentDir, occupantPath)),
        deduped: true,
        mime: detectedMime ?? null,
      };
    }

    if (exact === true && exactOccupant !== undefined && listed !== null && listed !== undefined) {
      cleanupTempfile();
      return {
        ok: false,
        kind: 'name-taken',
        path: joinContentRelative(destDirRelative, exactOccupant),
      };
    }

    const finalFilename =
      exact === true
        ? proposed
        : (firstFreeUploadName(proposed, [...(listed ?? []), ...(reservedNames ?? [])]) ??
          proposed);

    try {
      deps.assertContentPath?.(resolve(destDir, finalFilename));
    } catch (cause) {
      cleanupTempfile();
      return { ok: false, kind: 'dest-validation-error', cause, destDir };
    }

    const source: RestartableAssetSource = {
      kind: 'restartable',
      byteLength,
      contentType:
        detectedMime ?? assetContentTypeForPath(finalFilename) ?? 'application/octet-stream',
      sha256: sha,
      tempPath,
      openStream: () => toWebReadable(createReadStream(tempPath)),
    };

    const placed =
      exact === true
        ? await putAssetAtExactName(store, destDirRelative, finalFilename, source)
        : await putAssetWithSuffixWalk(store, destDirRelative, finalFilename, source);
    cleanupTempfile();
    if (!placed.ok && placed.reason === 'name-taken') {
      return {
        ok: false,
        kind: 'name-taken',
        path: joinContentRelative(destDirRelative, finalFilename),
      };
    }
    if (!placed.ok) {
      return { ok: false, kind: 'write-failed', reason: placed.reason, filename: finalFilename };
    }
    const relPath = toContentSeparators(relative(deps.contentDir, resolve(destDir, placed.name)));
    return {
      ok: true,
      src: placed.name,
      path: relPath,
      deduped: false,
      mime: detectedMime ?? null,
    };
  }

  function refineAbsentAsset(relativePath: string): AssetDeletePolicyRefusal {
    const resolvedContentDir = resolve(deps.contentDir);
    const absolute = resolve(resolvedContentDir, relativePath);
    if (!isWithinContentDir(absolute, resolvedContentDir)) return 'invalid-path';
    try {
      assertNoSymlinkEscape(absolute, resolvedContentDir);
    } catch (err) {
      if (isContainmentRejection(err)) return 'invalid-path';
      if (isClientPathErrno(err)) return 'not-found';
      return 'storage-error';
    }
    try {
      return statSync(absolute).isFile() ? 'not-found' : 'type-mismatch';
    } catch (err) {
      const code = errnoCode(err);
      if (code === 'ENOENT') return 'not-found';
      getLogger('upload').warn(
        { event: 'asset.delete.stat-failed', code, path: normalizeFsPath(absolute) },
        '[asset-delete] the target could not be read — answering storage-error',
      );
      return 'storage-error';
    }
  }

  async function deleteAsset(
    relativePath: string,
    retire?: (relativePath: string) => Promise<void>,
  ): Promise<AssetDeleteOutcome> {
    const store = deps.getAssetStore();
    if ((await store.head(relativePath)) === null) {
      return { ok: false, reason: refineAbsentAsset(relativePath) };
    }
    if (retire) {
      await retire(relativePath);
      return { ok: true };
    }
    const outcome = await store.delete(relativePath);
    return outcome.ok ? { ok: true } : { ok: false, reason: outcome.reason };
  }

  function refineDuplicateSource(sourcePath: string): AssetDuplicateRefusal {
    const refined = refineAbsentAsset(sourcePath);
    return refined === 'invalid-path' ? 'not-found' : refined;
  }

  async function placeDuplicate(
    store: AssetStore,
    sourcePath: string,
    source: RestartableAssetSource,
  ): Promise<AssetDuplicateOutcome> {
    const listed = await store.listNames?.(splitContentPath(sourcePath).parent);
    const takenFolds = new Set((listed ?? []).map(foldAssetName));
    const foldOf = (candidate: string) => foldAssetName(splitContentPath(candidate).basename);
    const isTaken = (candidate: string) => takenFolds.has(foldOf(candidate));
    for (;;) {
      const candidate = nextAvailableDuplicateAssetPath(sourcePath, isTaken);
      if (deps.isPathIgnored?.(candidate)) return { ok: false, reason: 'destination-excluded' };
      try {
        deps.assertContentPath?.(resolve(deps.contentDir, candidate));
      } catch (err) {
        if (isContainmentRejection(err)) return { ok: false, reason: 'invalid-path' };
        throw err;
      }
      const placed = await store.put(candidate, source);
      if (placed.ok) return { ok: true, path: candidate };
      if (placed.reason !== 'exists') {
        return { ok: false, reason: PUT_REFUSAL_TO_DUPLICATE_REFUSAL[placed.reason] };
      }
      takenFolds.add(foldOf(candidate));
    }
  }

  function indexCreatedFile(relativePath: string): void {
    if (deps.mutateFileIndexFileCreate === undefined) return;
    const path = resolve(deps.contentDir, relativePath);
    let stats: BigIntStats;
    try {
      stats = statSync(path, { bigint: true });
    } catch (err) {
      getLogger('upload').warn(
        {
          event: 'asset.duplicate.index-stat-failed',
          code: errnoCode(err),
          path: normalizeFsPath(path),
        },
        '[asset-duplicate] the copy could not be read back, so the file watcher indexes it',
      );
      return;
    }
    deps.mutateFileIndexFileCreate({
      path,
      relativePath,
      size: Number(stats.size),
      modifiedTs: statMtimeMs(stats),
      inode: filesystemIdentity(stats),
    });
  }

  async function duplicateAsset(relativePath: string): Promise<AssetDuplicateOutcome> {
    const sourcePath = toContentSeparators(relativePath);
    if (deps.isPathIgnored?.(sourcePath)) return { ok: false, reason: 'not-found' };
    const store = deps.getAssetStore();
    const staged = mintTempUploadPath(deps.uploadStagingDir);
    try {
      const read = await store.get(sourcePath);
      if (!read.ok) {
        return {
          ok: false,
          reason:
            read.reason === 'storage-error' ? 'storage-error' : refineDuplicateSource(sourcePath),
        };
      }
      if (
        foldAssetName(read.path) !== foldAssetName(sourcePath) ||
        deps.isPathIgnored?.(read.path)
      ) {
        try {
          await read.stream.cancel();
        } catch (err) {
          getLogger('upload').warn(
            { event: 'asset.duplicate.stream-cancel-failed', err },
            '[asset-duplicate] releasing an unused asset stream failed',
          );
        }
        return { ok: false, reason: 'not-found' };
      }
      await pipeline(fromWebReadable(read.stream), tracedCreateWriteStream(staged));
      const placed = await placeDuplicate(store, sourcePath, {
        kind: 'restartable',
        byteLength: read.byteLength,
        contentType: assetContentTypeForPath(sourcePath) ?? 'application/octet-stream',
        openStream: () => toWebReadable(createReadStream(staged)),
      });
      if (placed.ok) indexCreatedFile(placed.path);
      return placed;
    } finally {
      unlinkStagedQuiet(staged, UPLOAD_STAGING_CLEANUP);
    }
  }

  async function replaceUpload(input: ReplaceUploadInput): Promise<ReplaceUploadOutcome> {
    const store = deps.getAssetStore();
    const target = resolve(deps.contentDir, input.path);
    try {
      deps.assertContentPath?.(target);
    } catch (cause) {
      unlinkStagedQuiet(input.tempPath, UPLOAD_STAGING_CLEANUP);
      return { ok: false, kind: 'dest-validation-error', cause, destDir: dirname(target) };
    }
    const outcome =
      store.replace === undefined
        ? ({ ok: false, reason: 'storage-error' } as const)
        : await store.replace(
            input.path,
            {
              kind: 'restartable',
              byteLength: input.byteLength,
              contentType: assetContentTypeForPath(input.path) ?? 'application/octet-stream',
              sha256: input.sha,
              tempPath: input.tempPath,
              openStream: () => toWebReadable(createReadStream(input.tempPath)),
            },
            input.expectedSha256,
          );
    unlinkStagedQuiet(input.tempPath, UPLOAD_STAGING_CLEANUP);
    if (outcome.ok) return { ok: true, path: input.path };
    if (outcome.reason === 'changed') return { ok: false, kind: 'changed' };
    return {
      ok: false,
      kind: 'write-failed',
      filename: input.path,
      reason:
        outcome.reason === 'exists'
          ? 'urn:openknowledge:error:storage-error'
          : PUT_REFUSAL_TO_UPLOAD_REASON[outcome.reason],
    };
  }

  return {
    replaceUpload,
    resolveServableAsset(requestedPath) {
      if (!requestedPath || requestedPath.includes('\0')) {
        return { ok: false, reason: 'missing-path' };
      }
      const core = resolveExactOrTracked(requestedPath);
      if (!core.ok) return core;
      const contentType = assetContentTypeForPath(core.relativePath);
      const ext = extname(core.relativePath).slice(1).toLowerCase();
      const servedAsAsset = contentType !== null && ASSET_EXTENSIONS.has(ext);
      if (
        deps.isPathIgnored?.(core.relativePath) ||
        deps.isPathWithheldFromReads(
          core.relativePath,
          servedAsAsset ? secretFileHeadAt(deps.contentDir, core.relativePath) : undefined,
        )
      ) {
        return { ok: false, reason: 'not-found' };
      }
      if (!servedAsAsset) {
        return {
          ok: true,
          asset: {
            relativePath: core.relativePath,
            contentType: ATTACHMENT_ONLY_CONTENT_TYPE,
            ...ATTACHMENT_ONLY_DISPOSITION,
          },
        };
      }
      return {
        ok: true,
        asset: {
          relativePath: core.relativePath,
          contentType,
          ...classifyAssetDisposition(ext, INLINE_RENDERABLE_EXTENSIONS),
        },
      };
    },

    storeUpload,

    deleteAsset,

    duplicateAsset,
  };
}
