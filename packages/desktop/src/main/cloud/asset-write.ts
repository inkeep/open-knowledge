import { createHash } from 'node:crypto';
import { type FileHandle, open, readdir, stat } from 'node:fs/promises';
import { join, win32 } from 'node:path';
import { CLOUD_DOCUMENT_MAX_BYTES, isReservedCatalogPath } from '@inkeep/openknowledge-core';
import {
  checkCloudAssetName,
  conflictCopyName,
  foldAssetName,
  resolveUploadFolder,
  takesPasteName,
} from '@inkeep/openknowledge-core/asset-naming';
import { ASSET_CLASS_PROBE_BYTES, cloudAssetClassFor } from '@inkeep/openknowledge-core/asset-type';
import {
  CLOUD_ASSET_WRITE_LINKED_PATHS_MAX,
  CLOUD_ASSET_WRITE_LISTED_ASSETS_MAX,
  CLOUD_ASSET_WRITE_PAGE_ID_MAX_LENGTH,
  type CloudAssetWriteIntake,
  type CloudAssetWriteListedAsset,
  type CloudAssetWriteNameReason,
  type CloudAssetWriteRefusal,
  type CloudAssetWriteResult,
  type CloudAssetWriteTarget,
  isCloudAssetWritePath,
  isSha256Hex,
} from '@inkeep/openknowledge-core/desktop-bridge';
import {
  fileRouteOfName,
  isDocumentName,
  isWholeFileUtf8,
  NAME_ONLY_SCOPE,
  type OutOfScopeReason,
  type RoutedFile,
  type RouteScope,
  type RouteVerdict,
  routeAndAdmit,
  routedBytes,
} from '@inkeep/openknowledge-core/route-admit';
import {
  isProtectedUploadSource,
  SECRET_FILE_HEAD_BYTES,
} from '@inkeep/openknowledge-core/secret-paths';
import {
  normalizeUploadLimits,
  OUT_OF_SCOPE_NAME_REFUSALS,
  planUpload,
  type UploadLimits,
  type UploadPlacement,
  UploadPlacementSchema,
} from '@inkeep/openknowledge-core/uploads';
import type { FileId, UploadNowHandoff } from '@inkeep/openknowledge-daemon';
import type { AssetRoot, AssetWriteRoot } from '@inkeep/openknowledge-daemon/bindings';
import {
  createFolderRouteScope,
  IgnorePolicyUnavailableError,
  secretFileHeadAt,
} from '@inkeep/openknowledge-server';
import { CLOUD_ASSET_WRITE_BYTES_MAX } from '../../shared/asset-write-bytes-max.ts';
import type { CloudAssetWriteRequest, CloudAssetWriteSource } from '../../shared/ipc-channels.ts';
import { getLogger } from '../desktop-logger.ts';
import { realPathOfOpenedFile } from '../opened-file-real-path.ts';
import { isPlainAbsolutePath } from '../plain-absolute-path.ts';
import {
  type AssetPublisher,
  type AssetPublishRefusal,
  type AssetPublishResult,
  type AssetPublishSource,
  checkBoundFolder,
  logDiskRefusal,
} from './asset-publish.ts';
import { recordAssetStaged, recordAssetWriteRefusal } from './asset-write-telemetry.ts';
import { attachmentFolderOf, attachmentFolderReading } from './attachment-folder-setting.ts';
import { isRecordWithKeys } from './strict-record.ts';

export interface AssetWriteHandoff {
  readonly projectUrl: string;
  readonly root: AssetRoot;
  readonly relPath: string;
  readonly sha256: string;
  readonly size: number;
  readonly mtimeMs: number;
  readonly inode: FileId;
  readonly pageDocName: string | null;
  readonly pageId: string | null;
  readonly fallback: boolean;
  readonly deduped: boolean;
}

export function uploadNowHandoff(handoff: AssetWriteHandoff): UploadNowHandoff {
  return {
    relPath: handoff.relPath,
    sha256: handoff.sha256,
    size: handoff.size,
    mtimeMs: handoff.mtimeMs,
    inode: handoff.inode,
    pageDocName: handoff.pageDocName,
    ...(handoff.pageId === null ? {} : { pageId: handoff.pageId }),
  };
}

export interface AssetWriterDeps {
  readonly writeRoot: (brainUrl: string) => AssetWriteRoot;
  readonly isBound: (brainUrl: string) => boolean;
  readonly rememberAttachmentFolder: (
    brainUrl: string,
    handed: string | undefined,
  ) => string | undefined;
  readonly publisher: AssetPublisher;
  readonly onWritten: (handoff: AssetWriteHandoff) => void;
  readonly now?: () => Date;
}

export interface AssetWriter {
  write(shownBrainUrl: string | null, request: unknown): Promise<CloudAssetWriteResult>;
}

type Readable<Source extends AssetPublishSource, From> = {
  readonly kind: 'readable';
  readonly size: number;
  readonly head: Uint8Array;
  readonly wholeUtf8: boolean | undefined;
  readonly from: From;
  readonly source: Source;
  release(): Promise<void>;
};

type SourceInspection =
  | Readable<Extract<AssetPublishSource, { readonly kind: 'bytes' }>, { readonly kind: 'bytes' }>
  | Readable<
      Extract<AssetPublishSource, { readonly kind: 'file' }>,
      { readonly kind: 'path'; readonly requested: string; readonly real: string }
    >
  | { readonly kind: 'refused'; readonly reason: 'unreadable' | 'unsupported-file' };

type ReadableInspection = Extract<SourceInspection, { readonly kind: 'readable' }>;

const log = getLogger('cloud');

const REQUEST_KEYS: ReadonlySet<string> = new Set(['kind', 'name', 'source', 'target']);

const TARGET_KEYS: ReadonlySet<string> = new Set([
  'projectUrl',
  'parentDocName',
  'linksPage',
  'intake',
  'pageId',
  'placement',
  'folder',
  'linkedAssetPaths',
  'listedAssets',
  'uploadLimits',
  'attachmentFolder',
]);

const LISTED_ASSET_KEYS: ReadonlySet<string> = new Set(['path', 'sha256']);

const BYTES_SOURCE_KEYS: ReadonlySet<string> = new Set(['kind', 'bytes']);

const PATH_SOURCE_KEYS: ReadonlySet<string> = new Set(['kind', 'path']);

const UPLOAD_PLACEMENTS: ReadonlySet<string> = new Set(UploadPlacementSchema.options);

const CLIPBOARD_PASTE: CloudAssetWriteIntake = 'clipboard_paste';

const NAME_ROUTE_REFUSALS = OUT_OF_SCOPE_NAME_REFUSALS satisfies Record<
  Exclude<OutOfScopeReason, 'size'>,
  CloudAssetWriteNameReason
>;

const FOLDER_ROUTE_REFUSALS = {
  ...NAME_ROUTE_REFUSALS,
  ignored: 'folder-ignored',
} as const satisfies Record<Exclude<OutOfScopeReason, 'size'>, CloudAssetWriteNameReason>;

type LinkedPage = Pick<AssetWriteHandoff, 'pageDocName' | 'pageId'>;

const NO_PAGE: LinkedPage = { pageDocName: null, pageId: null };

const PUBLISH_REFUSALS = {
  'path-escape': { ok: false, reason: 'path-escape' },
  'folder-missing': { ok: false, reason: 'folder-missing' },
  'names-exhausted': { ok: false, reason: 'name-refused', nameReason: 'collision-exhausted' },
  disk: { ok: false, reason: 'disk' },
} as const satisfies Record<AssetPublishRefusal | 'disk', CloudAssetWriteResult>;

export function createAssetWriter(deps: AssetWriterDeps): AssetWriter {
  const now = deps.now ?? (() => new Date());

  async function attempt(
    shownBrainUrl: string | null,
    raw: unknown,
  ): Promise<CloudAssetWriteResult> {
    const request = parseAssetWriteRequest(raw);
    if (request === null) return refused('invalid-request');
    const { projectUrl: brainUrl, uploadLimits } = request.target;
    if (brainUrl !== shownBrainUrl) return refused('not-cloud-window');

    const inspection = await inspectSource(request.source, isDocumentName(request.name));
    if (inspection.kind === 'refused') return refused(inspection.reason);
    try {
      return await placeInspected(brainUrl, request, uploadLimits, inspection);
    } finally {
      await inspection.release();
    }
  }

  async function placeInspected(
    brainUrl: string,
    request: CloudAssetWriteRequest,
    limits: UploadLimits,
    inspection: ReadableInspection,
  ): Promise<CloudAssetWriteResult> {
    if (readsCredentialFile(inspection)) return nameRefused('secret-path');
    if (inspection.source.kind === 'bytes' && inspection.size > CLOUD_ASSET_WRITE_BYTES_MAX) {
      return tooLarge(CLOUD_ASSET_WRITE_BYTES_MAX);
    }
    const plan = planUpload(inspection.size, limits);
    if (!plan.ok) {
      return plan.reason === 'too-large' ? tooLarge(limits.maxSize) : refused('invalid-request');
    }

    const folder = resolveUploadFolder({
      parentDocName: request.target.parentDocName,
      placement: request.target.placement,
      dropTargetFolder: request.target.folder,
      attachmentFolderPath: deps.rememberAttachmentFolder(
        brainUrl,
        request.target.attachmentFolder === undefined
          ? undefined
          : attachmentFolderOf(request.target.attachmentFolder),
      ),
    });
    if (folder === undefined || !isFolderInside(folder)) return refused('path-escape');
    const naming = {
      filename: request.name,
      sniffedExt: await cloudAssetClassFor(request.name, inspection.head),
      now: now(),
      intake: request.target.intake,
    };
    const named = checkCloudAssetName(naming);
    if (!named.ok) return nameRefused(named.reason);
    const relPath = folder === '' ? named.name : `${folder}/${named.name}`;
    if (isReservedCatalogPath(relPath)) return nameRefused('reserved-path');
    const dropped = routedInspection(relPath, inspection);
    const byName = routeAndAdmit(dropped, NAME_ONLY_SCOPE);
    if (byName.route === 'out-of-scope') return routeRefused(byName, NAME_ROUTE_REFUSALS, limits);
    if ((fileRouteOfName(relPath) === 'page' || byName.route === 'page') && !deps.isBound(brainUrl))
      return refused('not-bound');

    const target = deps.writeRoot(brainUrl);
    if (target.kind === 'refused') return refused(target.reason);
    const { projectDir: brainDir, ...root } = target;
    const check = checkBoundFolder(root.folder);
    if (check.kind === 'unreadable') logDiskRefusal('check-folder', check.error);
    if (check.kind !== 'as-bound') return refused('folder-missing');
    let routed: RouteVerdict;
    try {
      routed = routeAndAdmit(dropped, folderScope(root.folder, brainDir, dropped));
    } catch (error) {
      if (!(error instanceof IgnorePolicyUnavailableError)) throw error;
      log.warn(
        { errorName: error.name, ...(error.code === undefined ? {} : { code: error.code }) },
        'a file was refused because the ignore rules for its folder could not be read',
      );
      return refused('disk');
    }
    if (routed.route === 'out-of-scope') return routeRefused(routed, FOLDER_ROUTE_REFUSALS, limits);
    if (root.kind === 'folder') {
      const sibling = await siblingSpelledOtherwise(root.folder, folder, named.name);
      if (sibling.kind === 'unreadable') return refused('disk');
      if (sibling.kind === 'found') {
        return {
          ok: false,
          reason: 'name-refused',
          nameReason: 'case-clash',
          clashesWith: folder === '' ? sibling.name : `${folder}/${sibling.name}`,
        };
      }
    }
    if (routed.route === 'page') {
      if (root.kind !== 'folder') return refused('not-bound');
      return await placePage(brainUrl, root, relPath, named.name, inspection);
    }
    const published = await deps.publisher.publish({
      folder: root.folder,
      relPath,
      source: inspection.source,
      skipPaths: request.target.linkedAssetPaths ?? [],
      listed: root.kind === 'staging' ? (request.target.listedAssets ?? []) : [],
      exactName: takesPasteName(naming) ? null : named.name,
    });
    const page = request.target.linksPage
      ? { pageDocName: request.target.parentDocName, pageId: request.target.pageId ?? null }
      : NO_PAGE;
    return settle(brainUrl, root, page, published);
  }

  async function placePage(
    brainUrl: string,
    root: AssetRoot,
    relPath: string,
    name: string,
    inspection: ReadableInspection,
  ): Promise<CloudAssetWriteResult> {
    const conflictCopy = conflictCopyName(name, now(), conflictActorOf(root.folder));
    const published = await deps.publisher.publish({
      folder: root.folder,
      relPath,
      source: inspection.source,
      exactName: name,
      candidates: [name, conflictCopy],
    });
    if (published.kind === 'refused' || published.relPath === relPath) {
      return settlePage(root, published);
    }
    return settle(brainUrl, root, NO_PAGE, published);
  }

  function settle(
    brainUrl: string,
    root: AssetRoot,
    page: LinkedPage,
    published: AssetPublishResult,
  ): CloudAssetWriteResult {
    if (published.kind === 'refused') return PUBLISH_REFUSALS[published.reason];
    const deduped = published.kind === 'deduped';
    deps.onWritten({
      projectUrl: brainUrl,
      root,
      relPath: published.relPath,
      sha256: published.sha256,
      size: published.size,
      mtimeMs: published.mtimeMs,
      inode: published.inode,
      pageDocName: page.pageDocName,
      pageId: page.pageId,
      fallback: published.kind === 'published' && published.fallback,
      deduped,
    });
    if (!deduped) recordAssetStaged(root.kind);
    return { ok: true, path: published.relPath, deduped };
  }

  return {
    async write(shownBrainUrl, raw) {
      const result = await attempt(shownBrainUrl, raw);
      if (!result.ok) recordAssetWriteRefusal(result.reason);
      return result;
    },
  };
}

function refused(
  reason: Exclude<CloudAssetWriteRefusal, 'name-refused' | 'too-large'>,
): CloudAssetWriteResult {
  return { ok: false, reason };
}

function readsCredentialFile({ from, head }: ReadableInspection): boolean {
  if (from.kind !== 'path') return false;
  return [from.requested, from.real].some((path) => isProtectedUploadSource(path, head));
}

async function siblingSpelledOtherwise(
  rootFolder: string,
  folder: string,
  name: string,
): Promise<
  { readonly kind: 'none' | 'unreadable' } | { readonly kind: 'found'; readonly name: string }
> {
  let entries: string[];
  try {
    entries = await readdir(join(rootFolder, folder));
  } catch (error) {
    if (isMissingFolder(error)) return { kind: 'none' };
    logDiskRefusal('locate', error);
    return { kind: 'unreadable' };
  }
  const fold = foldAssetName(name);
  const sibling = entries.find((entry) => entry !== name && foldAssetName(entry) === fold);
  return sibling === undefined ? { kind: 'none' } : { kind: 'found', name: sibling };
}

function isMissingFolder(error: unknown): boolean {
  return (
    error instanceof Error &&
    'code' in error &&
    (error.code === 'ENOENT' || error.code === 'ENOTDIR')
  );
}

function isFolderInside(folder: string): boolean {
  return (
    folder === '' ||
    (!folder.includes('\\') &&
      !folder.includes('\0') &&
      win32.parse(folder).root === '' &&
      folder.split('/').every((segment) => segment !== '' && segment !== '.' && segment !== '..'))
  );
}

function nameRefused(nameReason: CloudAssetWriteNameReason): CloudAssetWriteResult {
  return { ok: false, reason: 'name-refused', nameReason };
}

function routeRefused(
  verdict: Extract<RouteVerdict, { readonly route: 'out-of-scope' }>,
  reasons: Readonly<Record<Exclude<OutOfScopeReason, 'size'>, CloudAssetWriteNameReason>>,
  limits: UploadLimits,
): CloudAssetWriteResult {
  return verdict.reason === 'size'
    ? tooLarge(limits.maxSize)
    : nameRefused(reasons[verdict.reason]);
}

function settlePage(root: AssetRoot, published: AssetPublishResult): CloudAssetWriteResult {
  if (published.kind === 'refused') return PUBLISH_REFUSALS[published.reason];
  const deduped = published.kind === 'deduped';
  if (!deduped) recordAssetStaged(root.kind);
  return { ok: true, path: published.relPath, deduped, page: true };
}

function conflictActorOf(folder: string): string {
  return createHash('sha256').update(folder).digest('hex').slice(0, 8);
}

function routedInspection(relPath: string, inspection: ReadableInspection): RoutedFile {
  if (inspection.source.kind === 'bytes') return routedBytes(relPath, inspection.source.bytes);
  return {
    relPath,
    readSize: () => inspection.size,
    readsAsUtf8: () => inspection.wholeUtf8,
    readHead: () => inspection.head.subarray(0, SECRET_FILE_HEAD_BYTES),
  };
}

function folderScope(folder: string, brainDir: string, dropped: RoutedFile): RouteScope {
  return createFolderRouteScope(folder, {
    projectDir: brainDir,
    liveIgnoreFiles: true,
    secretFileHead: (relPath) =>
      relPath === dropped.relPath && dropped.readHead !== undefined
        ? dropped.readHead
        : secretFileHeadAt(folder, relPath),
  });
}

function tooLarge(maxSize: number): CloudAssetWriteResult {
  return { ok: false, reason: 'too-large', maxSize };
}

async function inspectSource(
  source: CloudAssetWriteSource,
  namedAsPage: boolean,
): Promise<SourceInspection> {
  if (source.kind === 'bytes') {
    return {
      kind: 'readable',
      size: source.bytes.byteLength,
      head: source.bytes.subarray(0, ASSET_CLASS_PROBE_BYTES),
      wholeUtf8: undefined,
      from: { kind: 'bytes' },
      source,
      release: () => Promise.resolve(),
    };
  }
  let handle: FileHandle;
  try {
    if (!(await stat(source.path)).isFile()) return { kind: 'refused', reason: 'unsupported-file' };
    handle = await open(source.path, 'r');
  } catch (err) {
    logDiskRefusal('inspect', err);
    return { kind: 'refused', reason: 'unreadable' };
  }
  const release = () => handle.close().catch(() => undefined);
  try {
    const info = await handle.stat({ bigint: true });
    if (!info.isFile()) {
      await release();
      return { kind: 'refused', reason: 'unsupported-file' };
    }
    const bound = await realPathOfOpenedFile(source.path, handle, info, 'followed-stat');
    if (bound.kind !== 'bound') {
      log.warn(
        {
          operation: 'inspect',
          cause: `source-path-${bound.kind}`,
          code: bound.kind === 'unverifiable' ? bound.code : undefined,
        },
        'a dropped file could not be tied to the path it resolves to',
      );
      await release();
      return { kind: 'refused', reason: 'unreadable' };
    }
    const size = Number(info.size);
    const readsWhole = namedAsPage && size <= CLOUD_DOCUMENT_MAX_BYTES;
    const head = new Uint8Array(readsWhole ? size : Math.min(size, ASSET_CLASS_PROBE_BYTES));
    const { bytesRead } = await handle.read(head, 0, head.byteLength, 0);
    const read = head.subarray(0, bytesRead);
    return {
      kind: 'readable',
      size,
      head: read.subarray(0, ASSET_CLASS_PROBE_BYTES),
      wholeUtf8: readsWhole && bytesRead === size ? isWholeFileUtf8(read) : undefined,
      from: { kind: 'path', requested: source.path, real: bound.real },
      source: { kind: 'file', handle, size },
      release,
    };
  } catch (err) {
    logDiskRefusal('inspect', err);
    await release();
    return { kind: 'refused', reason: 'unreadable' };
  }
}

function parseAssetWriteRequest(raw: unknown): CloudAssetWriteRequest | null {
  if (!isRecordWithKeys(raw, REQUEST_KEYS)) return null;
  if (raw.kind !== 'asset-write' || typeof raw.name !== 'string' || raw.name === '') return null;
  const source = parseSource(raw.source);
  const target = parseTarget(raw.target);
  if (source === null || target === null) return null;
  return { kind: 'asset-write', name: raw.name, source, target };
}

function parseSource(raw: unknown): CloudAssetWriteSource | null {
  if (isRecordWithKeys(raw, BYTES_SOURCE_KEYS) && raw.kind === 'bytes') {
    return raw.bytes instanceof Uint8Array ? { kind: 'bytes', bytes: raw.bytes } : null;
  }
  if (isRecordWithKeys(raw, PATH_SOURCE_KEYS) && raw.kind === 'path') {
    return isPlainAbsolutePath(raw.path) ? { kind: 'path', path: raw.path } : null;
  }
  return null;
}

function parseTarget(raw: unknown): CloudAssetWriteTarget | null {
  if (!isRecordWithKeys(raw, TARGET_KEYS) || typeof raw.parentDocName !== 'string') return null;
  const {
    projectUrl: brainUrl,
    parentDocName,
    linksPage,
    intake,
    pageId,
    placement,
    folder,
    linkedAssetPaths,
    listedAssets,
    uploadLimits,
    attachmentFolder,
  } = raw;
  if (typeof brainUrl !== 'string' || typeof linksPage !== 'boolean') return null;
  if (intake !== undefined && intake !== CLIPBOARD_PASTE) return null;
  if (pageId !== undefined && !isPageId(pageId)) return null;
  if (placement !== undefined && !isUploadPlacement(placement)) return null;
  if (folder !== undefined && typeof folder !== 'string') return null;
  if (linkedAssetPaths !== undefined && !isLinkedAssetPathList(linkedAssetPaths)) return null;
  if (listedAssets !== undefined && !isListedAssetList(listedAssets)) return null;
  const limits = normalizeUploadLimits(uploadLimits);
  if (limits === null) return null;
  const folderReading =
    attachmentFolder === undefined ? undefined : attachmentFolderReading(attachmentFolder);
  if (attachmentFolder !== undefined && folderReading === undefined) return null;
  return {
    projectUrl: brainUrl,
    parentDocName,
    linksPage,
    ...(intake === undefined ? {} : { intake: CLIPBOARD_PASTE }),
    ...(pageId === undefined ? {} : { pageId }),
    ...(placement === undefined ? {} : { placement }),
    ...(folder === undefined ? {} : { folder }),
    ...(linkedAssetPaths === undefined ? {} : { linkedAssetPaths }),
    ...(listedAssets === undefined ? {} : { listedAssets }),
    uploadLimits: limits,
    ...(folderReading === undefined ? {} : { attachmentFolder: folderReading }),
  };
}

function isLinkedAssetPathList(value: unknown): value is readonly string[] {
  return (
    Array.isArray(value) &&
    value.length <= CLOUD_ASSET_WRITE_LINKED_PATHS_MAX &&
    value.every(isCloudAssetWritePath)
  );
}

function isListedAssetList(value: unknown): value is readonly CloudAssetWriteListedAsset[] {
  return (
    Array.isArray(value) &&
    value.length <= CLOUD_ASSET_WRITE_LISTED_ASSETS_MAX &&
    value.every(
      (entry) =>
        isRecordWithKeys(entry, LISTED_ASSET_KEYS) &&
        isCloudAssetWritePath(entry.path) &&
        (entry.sha256 === undefined || isSha256Hex(entry.sha256)),
    )
  );
}

function isPageId(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    value.trim() !== '' &&
    value.length <= CLOUD_ASSET_WRITE_PAGE_ID_MAX_LENGTH &&
    !value.includes('\0')
  );
}

function isUploadPlacement(value: unknown): value is UploadPlacement {
  return typeof value === 'string' && UPLOAD_PLACEMENTS.has(value);
}
