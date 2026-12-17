import type { IncomingMessage, ServerResponse } from 'node:http';
import {
  ASSET_EXTENSIONS,
  folderSyncPauseAdvice,
  INLINE_RENDERABLE_EXTENSIONS,
} from '@inkeep/openknowledge-core';
import { cloudAssetExtFor, SNIFF_HEAD_BYTES } from '@inkeep/openknowledge-core/asset-type';
import {
  CONNECTION_TYPE_HEADER,
  refusesConnectionType,
} from '@inkeep/openknowledge-core/client-version';
import { CLOUD_REQUEST_HEADER } from '@inkeep/openknowledge-core/cloud-request-headers';
import {
  FILE_TRANSFER_UPLOAD_PART,
  isCauseCode,
  problemTypeName,
} from '@inkeep/openknowledge-core/public-api';
import {
  brainApiMountOf,
  brainPublicApiSuffix,
} from '@inkeep/openknowledge-core/public-api/brain-routes';
import {
  type ErrorAnswer,
  runtimeErrorAnswer,
} from '@inkeep/openknowledge-core/public-api/error-answer';
import {
  formatUploadEtag,
  type InternalNameReason,
  sha256Hex,
  UPLOAD_PROBLEM_TITLES,
  type UploadLifecycleProblemType,
  uploadParentNotFoundMessage,
  uploadProblemAnswer,
  withPublishedNameReason,
} from '@inkeep/openknowledge-core/uploads';
import { createStoreServeMiddleware } from './asset-serve-layer.ts';
import { type AssetServeFilter, createAssetServeMiddleware } from './asset-serve-middleware.ts';
import { NestedBrainScopeError } from './brain-content-scope.ts';
import { BrainOpenRefusal } from './brain-open-refusal.ts';
import {
  createCanonicalTargetReservation,
  resolveUncheckedFolderEntryPath,
} from './content-entry-path.ts';
import { isPathWithheldFromReads } from './content-filter.ts';
import {
  assertFolderWritableNow,
  type FolderBranchCheck,
  type FolderSyncHold,
  FolderSyncPausedError,
} from './folder-sync-pause.ts';
import { tracedWriteFileSync } from './fs-traced.ts';
import { stampApiRoute } from './http/api-boundary.ts';
import {
  ASSET_DOWNLOAD_ALLOW,
  ASSET_DOWNLOAD_HANDLER,
  createAssetDownloadHandler,
  localAssetDownloadOf,
  refuseForeignBrain,
} from './http/asset-download-route.ts';
import { writeErrorAnswer } from './http/error-answer-writer.ts';
import {
  createLocalUploads,
  type LocalUploadRefusal,
  type LocalUploads,
  refused,
  type UploadedItemReads,
  uploadParentRefusal,
} from './local-uploads.ts';
import type { PinoLogger } from './logger.ts';
import type { BrainMcpOptions } from './mcp/brain/handler.ts';
import {
  type BrainUploadProblemType,
  type BrainUploadRefusal,
  brainOpenUploadRefusal,
} from './mcp/brain/shared/upload-answers.ts';
import type { WriteAdmission } from './mutation-gate.ts';
import { brainIdMatcher } from './public-api/brain-id.ts';
import { ContentScopeAdmissionError } from './server-content-policy.ts';
import { type AssetService, createAssetService } from './services/assets.ts';
import type { DocId } from './storage/doc-id.ts';
import type { AssetStore } from './storage/providers.ts';
import type { SymlinkFinder } from './symlinked-path-refusal.ts';
import type { UploadWriteReason } from './upload-errors.ts';
import { mintTempUploadPath, UPLOAD_STAGING_CLEANUP, unlinkStagedQuiet } from './upload-staging.ts';

type StoreUploadOutcome = Awaited<ReturnType<AssetService['storeUpload']>>;

type McpUploads = NonNullable<BrainMcpOptions['uploads']>;

const WRITE_REASON_PROBLEM: Readonly<Record<UploadWriteReason, UploadLifecycleProblemType>> = {
  'urn:openknowledge:error:collision-exhaustion': 'urn:openknowledge:error:asset-name-refused',
  'urn:openknowledge:error:storage-full': 'urn:openknowledge:error:storage-full',
  'urn:openknowledge:error:storage-readonly': 'urn:openknowledge:error:storage-error',
  'urn:openknowledge:error:storage-error': 'urn:openknowledge:error:storage-error',
  'urn:openknowledge:error:payload-too-large': 'urn:openknowledge:error:storage-error',
  'urn:openknowledge:error:rate-limited': 'urn:openknowledge:error:rate-limited',
  'urn:openknowledge:error:content-mismatch': 'urn:openknowledge:error:content-mismatch',
};

function refusal(
  type: BrainUploadProblemType,
  explained: {
    readonly nameReason?: InternalNameReason;
    readonly message?: string;
    readonly retryable?: boolean;
  } = {},
): BrainUploadRefusal {
  return { kind: 'refused', type, ...explained };
}

const NOTHING_SAVED = 'Nothing was saved.';
const DO_NOT_REPEAT_UPLOAD = 'Do not repeat the upload: a repeat can store a second copy.';

const UPLOAD_ACTION = 'Adding an attachment';

const FOLDER_HOST_UPLOAD_PROFILE = {
  largeFileDoor:
    'For a larger file, copy it into the brain folder on disk; the brain picks it up from there.',
  unsupportedType:
    'This brain on this computer did not accept the file type. To add this file, copy it into the brain folder on disk instead.',
} as const;

function pausedUploadRefusal(hold: FolderSyncHold): BrainUploadRefusal {
  const { cause, wayOut } = folderSyncPauseAdvice(hold.pause);
  return refusal('urn:openknowledge:error:sync-not-active', {
    message: `${UPLOAD_ACTION} isn't available. ${cause}. ${wayOut}. ${NOTHING_SAVED}`,
    retryable: false,
  });
}

function storeUploadRefusal(
  outcome: Exclude<StoreUploadOutcome, { ok: true }>,
  log: PinoLogger,
  size: number,
  endpoint: 'mcp:upload' | 'brains_uploads_complete',
): BrainUploadRefusal {
  switch (outcome.kind) {
    case 'path-escape':
      return refusal('urn:openknowledge:error:invalid-request', {
        message: `\`folder\` or \`parentDocumentPath\` points outside the brain folder. ${NOTHING_SAVED}`,
      });
    case 'reserved-destination':
      return refusal('urn:openknowledge:error:invalid-request', {
        message: `The destination is a folder reserved for brain state. Choose another \`folder\`. ${NOTHING_SAVED}`,
      });
    case 'parent-not-found':
      return refusal('urn:openknowledge:error:document-not-found', {
        message: `${uploadParentNotFoundMessage(outcome.parentDocName)} ${NOTHING_SAVED}`,
      });
    case 'name-refused':
      return refusal('urn:openknowledge:error:asset-name-refused', { nameReason: outcome.reason });
    case 'name-taken':
      return refusal('urn:openknowledge:error:asset-name-refused', { nameReason: 'name-taken' });
    case 'not-admitted':
      return brainOpenUploadRefusal(outcome.refusal);
    case 'folder-paused':
      return pausedUploadRefusal(outcome.refusal);
    case 'symlinked-destination':
      return refusal('urn:openknowledge:error:invalid-request', {
        message: `${outcome.message} ${NOTHING_SAVED}`,
      });
    case 'dest-validation-error':
      if (
        outcome.cause instanceof NestedBrainScopeError ||
        outcome.cause instanceof ContentScopeAdmissionError
      )
        return refusal('urn:openknowledge:error:forbidden', {
          message: `${outcome.cause.message} ${NOTHING_SAVED}`,
        });
      log.error(
        { err: outcome.cause, destDir: outcome.destDir },
        '[upload] failed to validate destination directory',
      );
      return refusal('urn:openknowledge:error:storage-error');
    case 'mkdir-failed':
    case 'write-failed': {
      log.error(
        {
          event: 'upload',
          endpoint,
          reason: outcome.reason,
          size,
          ...(outcome.kind === 'write-failed'
            ? { filename: outcome.filename }
            : { err: outcome.cause }),
        },
        outcome.kind === 'write-failed'
          ? '[upload] write failed'
          : '[upload] failed to create the destination folder',
      );
      return outcome.reason === 'urn:openknowledge:error:collision-exhaustion'
        ? refusal('urn:openknowledge:error:asset-name-refused', {
            nameReason: 'collision-exhausted',
          })
        : refusal(WRITE_REASON_PROBLEM[outcome.reason]);
    }
  }
}

function localUploadRefusal(answer: BrainUploadRefusal): LocalUploadRefusal {
  return refused(answer.type, {
    ...(answer.message === undefined ? {} : { message: answer.message }),
    ...(answer.nameReason === undefined ? {} : { nameReason: answer.nameReason }),
  });
}

const UPLOAD_PART_HANDLER = 'upload-part';

type LocalAssetRouteHandler = typeof ASSET_DOWNLOAD_HANDLER | typeof UPLOAD_PART_HANDLER;

export interface LocalAssetRoute {
  readonly handler: LocalAssetRouteHandler;
  readonly allow: 'PUT' | typeof ASSET_DOWNLOAD_ALLOW;
}

const ASSET_DOWNLOAD_ROUTE: LocalAssetRoute = {
  handler: ASSET_DOWNLOAD_HANDLER,
  allow: ASSET_DOWNLOAD_ALLOW,
};

const UPLOAD_PART_ROUTE: LocalAssetRoute = { handler: UPLOAD_PART_HANDLER, allow: 'PUT' };

const UPLOAD_PART_SUFFIX = /^uploads\/([^/]+)\/parts\/([^/]+)$/;

const PART_NUMBER = /^[1-9][0-9]{0,4}$/;

const SHA256_HEX = /^[0-9a-f]{64}$/;

interface UploadPartRequest {
  readonly brainId: string;
  readonly uploadId: string;
  readonly partNumber: number | undefined;
}

function uploadPartOf(path: string): UploadPartRequest | undefined {
  const mount = brainApiMountOf(path);
  const match = UPLOAD_PART_SUFFIX.exec(brainPublicApiSuffix(path) ?? '');
  if (mount?.by !== 'brain' || match === null) return undefined;
  const [, uploadId = '', partNumber = ''] = match;
  return {
    brainId: mount.brainId,
    uploadId,
    partNumber: PART_NUMBER.test(partNumber) ? Number(partNumber) : undefined,
  };
}

export function localAssetRouteOf(path: string): LocalAssetRoute | undefined {
  if (uploadPartOf(path) !== undefined) return UPLOAD_PART_ROUTE;
  return localAssetDownloadOf(path) === undefined ? undefined : ASSET_DOWNLOAD_ROUTE;
}

function partRefusalAnswer(refusal: LocalUploadRefusal): ErrorAnswer {
  const { kind: _kind, type, message, ...details } = withPublishedNameReason(refusal);
  const { code, data } = uploadProblemAnswer({ type, ...details });
  const named = isCauseCode(code) ? data : { ...data, type: problemTypeName(type) };
  const retryAfterSeconds = refusal.retryAfterSeconds ?? (isCauseCode(code) ? undefined : null);
  return runtimeErrorAnswer(code, {
    ...(named === undefined ? {} : { data: named }),
    message: message ?? UPLOAD_PROBLEM_TITLES[type],
    ...(retryAfterSeconds === undefined ? {} : { retryAfterSeconds }),
  });
}

function answerPartRefusal(res: ServerResponse, refusal: LocalUploadRefusal): void {
  writeErrorAnswer(res, partRefusalAnswer(refusal), {
    handler: UPLOAD_PART_HANDLER,
    type: refusal.type,
    title: UPLOAD_PROBLEM_TITLES[refusal.type],
    ...(refusal.message === undefined ? {} : { detail: refusal.message }),
  });
}

export interface LocalAssetsOptions {
  readonly projectId: string;
  readonly contentDir: string;
  readonly uploadStagingDir: string;
  readonly assetStore: AssetStore;
  readonly contentFilter: AssetServeFilter;
  readonly assertContentPath: (path: string) => void;
  readonly documentAt: (path: string) => boolean;
  readonly getAttachmentFolderPath: () => Promise<string>;
  readonly log: PinoLogger;
  readonly afterUpload?: (path: string) => Promise<void>;
  readonly assetIdFor: (path: string) => string | undefined;
  readonly documentIdFor: (path: string) => DocId | undefined;
  readonly assetPathFor: (assetId: string) => string | undefined;
  readonly findSymlink?: SymlinkFinder;
  readonly writeAdmission?: WriteAdmission;
  readonly folderBranch: FolderBranchCheck;
}

export interface LocalAssets {
  readonly store: AssetStore;
  mcpUploads(reads: Pick<UploadedItemReads, 'asset'>): McpUploads;
  readonly uploads: LocalUploads;
  handlerFor(req: IncomingMessage): LocalAssetRouteHandler | undefined;
  handle(req: IncomingMessage, res: ServerResponse): Promise<boolean>;
  serveContent(req: IncomingMessage, res: ServerResponse, next: () => void): void;
}

export function createLocalAssets(options: LocalAssetsOptions): LocalAssets {
  const { contentDir, uploadStagingDir, assetStore, contentFilter, assertContentPath, log } =
    options;
  const { afterUpload, writeAdmission, folderBranch } = options;
  const { findDuplicate, listNames, readSha256, replace } = assetStore;
  const folderWrites: AssetStore = {
    put: (path, source) => {
      assertFolderWritableNow(folderBranch, UPLOAD_ACTION);
      return assetStore.put(path, source);
    },
    ...(replace === undefined
      ? {}
      : {
          replace: (path, source, expectedSha256) => {
            assertFolderWritableNow(folderBranch, UPLOAD_ACTION);
            return replace.call(assetStore, path, source, expectedSha256);
          },
        }),
    head: (path) => assetStore.head(path),
    delete: (path) => assetStore.delete(path),
    get: (path, getOptions) => assetStore.get(path, getOptions),
    ...(findDuplicate ? { findDuplicate: findDuplicate.bind(assetStore) } : {}),
    ...(listNames ? { listNames: listNames.bind(assetStore) } : {}),
    ...(readSha256 ? { readSha256: readSha256.bind(assetStore) } : {}),
  };
  const assetService = createAssetService({
    contentDir,
    uploadStagingDir,
    getAssetStore: () => folderWrites,
    assertContentPath,
    documentAt: options.documentAt,
    isPathIgnored: (relativePath) => contentFilter.isPathIgnored(relativePath),
    isPathWithheldFromReads,
    getAttachmentFolderPath: options.getAttachmentFolderPath,
    ...(options.findSymlink === undefined ? {} : { findSymlink: options.findSymlink }),
  });
  const gated = async <O extends { readonly ok: boolean; readonly path?: string }>(
    tempPath: string,
    write: () => Promise<O>,
  ): Promise<O | Extract<StoreUploadOutcome, { kind: 'folder-paused' | 'not-admitted' }>> => {
    const guarded = async () => {
      const hold = await folderBranch.settled();
      if (hold !== undefined)
        return {
          ok: false,
          kind: 'folder-paused',
          refusal: new FolderSyncPausedError(UPLOAD_ACTION, hold),
        } as const;
      let outcome: O;
      try {
        outcome = await write();
      } catch (error) {
        if (!(error instanceof FolderSyncPausedError)) throw error;
        return { ok: false, kind: 'folder-paused', refusal: error } as const;
      }
      if (outcome.ok && outcome.path !== undefined) await afterUpload?.(outcome.path);
      return outcome;
    };
    let ran = false;
    try {
      if (writeAdmission === undefined) return await guarded();
      return await writeAdmission.admit(() => {
        ran = true;
        return guarded();
      }, {});
    } catch (error) {
      if (ran || !(error instanceof BrainOpenRefusal)) throw error;
      return { ok: false, kind: 'not-admitted', refusal: error };
    } finally {
      unlinkStagedQuiet(tempPath, UPLOAD_STAGING_CLEANUP);
    }
  };
  const uploadService: AssetService = {
    ...assetService,
    storeUpload: (input) => gated(input.tempPath, () => assetService.storeUpload(input)),
    replaceUpload: (input) => gated(input.tempPath, () => assetService.replaceUpload(input)),
  };
  const canonicalTargetIsReserved = createCanonicalTargetReservation({
    contentDir,
    resolveContentEntryPath: (dir, _kind, path) => {
      const resolved = resolveUncheckedFolderEntryPath(dir, path);
      assertContentPath(resolved);
      return resolved;
    },
    log,
  });
  const mcpUploads = (reads: Pick<UploadedItemReads, 'asset'>): McpUploads => ({
    profile: FOLDER_HOST_UPLOAD_PROFILE,
    attachmentFolderPath: options.getAttachmentFolderPath,
    async upload(actor, { request, bytes }) {
      if (!actor.authorized()) return refusal('urn:openknowledge:error:membership-unavailable');
      if (request.replaceAssetId !== undefined)
        return refusal('urn:openknowledge:error:invalid-request', {
          message: `A local folder brain cannot replace a file in place. Upload it under a new \`name\` instead. ${NOTHING_SAVED}`,
        });
      const parentDocName = request.parentDocName ?? '';
      if (uploadParentRefusal(parentDocName, canonicalTargetIsReserved))
        return refusal('urn:openknowledge:error:invalid-request', {
          message: `\`parentDocumentPath\` names a page in a reserved folder or outside the brain. ${NOTHING_SAVED}`,
        });
      if ((await cloudAssetExtFor(request.name, bytes.subarray(0, SNIFF_HEAD_BYTES))) === undefined)
        return refusal('urn:openknowledge:error:unsupported-asset-type');
      const tempPath = mintTempUploadPath(uploadStagingDir);
      try {
        tracedWriteFileSync(tempPath, bytes);
      } catch (cause) {
        unlinkStagedQuiet(tempPath, UPLOAD_STAGING_CLEANUP);
        log.error({ err: cause }, '[upload] staging the inline upload failed');
        return refusal('urn:openknowledge:error:storage-error');
      }
      const sha = request.sha256 ?? (await sha256Hex(bytes));
      const outcome = await uploadService.storeUpload({
        tempPath,
        sha,
        byteLength: bytes.byteLength,
        filename: request.name,
        parentDocName,
        placement: request.placement,
        ...(request.folder === undefined ? {} : { folder: request.folder }),
      });
      if (!outcome.ok) return storeUploadRefusal(outcome, log, bytes.byteLength, 'mcp:upload');
      const assetId = options.assetIdFor(outcome.path);
      if (assetId === undefined) {
        log.warn(
          { event: 'upload', endpoint: 'mcp:upload', destPath: outcome.path },
          '[upload] the stored file has no catalog record yet',
        );
        return refusal('urn:openknowledge:error:asset-not-ready', {
          message: `The file was saved at \`${outcome.path}\`, but the brain has not indexed it yet; it is reachable at that path. ${DO_NOT_REPEAT_UPLOAD}`,
        });
      }
      let asset: Awaited<ReturnType<UploadedItemReads['asset']>>;
      try {
        asset = await reads.asset(assetId);
      } catch (cause) {
        log.error(
          { err: cause, event: 'upload', endpoint: 'mcp:upload', destPath: outcome.path },
          '[upload] the stored file could not be read back',
        );
        return refusal('urn:openknowledge:error:asset-not-ready', {
          message: `The file was saved at \`${outcome.path}\`, but it could not be read back to describe it here. ${DO_NOT_REPEAT_UPLOAD}`,
        });
      }
      if (asset === undefined)
        return refusal('urn:openknowledge:error:asset-not-found', {
          message: `The file was saved at \`${outcome.path}\`, but it has since been moved to the trash or deleted. Someone may have removed it on purpose: restore it or upload it again only if the user asks.`,
        });
      log.info(
        {
          event: 'upload',
          endpoint: 'mcp:upload',
          dedup: outcome.deduped,
          mime: outcome.mime,
          size: bytes.byteLength,
          destPath: outcome.path,
        },
        outcome.deduped ? '[upload] dedup hit' : '[upload] write ok',
      );
      return {
        kind: 'uploaded',
        asset,
        storedEtag: formatUploadEtag({ kind: 'sha256', value: sha }),
        deduped: outcome.deduped,
      };
    },
  });
  const uploads = createLocalUploads({
    projectId: options.projectId,
    contentDir,
    uploadStagingDir,
    store: assetStore,
    assets: uploadService,
    attachmentFolderPath: options.getAttachmentFolderPath,
    assetIdFor: options.assetIdFor,
    documentIdFor: options.documentIdFor,
    assetPathFor: options.assetPathFor,
    canonicalTargetIsReserved,
    documentAt: options.documentAt,
    storeRefusal: (outcome, size) =>
      localUploadRefusal(storeUploadRefusal(outcome, log, size, 'brains_uploads_complete')),
    pausedFolderRefusal: () => {
      const hold = folderBranch.now();
      return hold === undefined ? undefined : localUploadRefusal(pausedUploadRefusal(hold));
    },
    log,
  });
  const ownsBrain = brainIdMatcher({ projectId: options.projectId, acceptLocalAlias: true });
  const downloads = createAssetDownloadHandler({
    assetService,
    getSource: () => assetStore,
    log,
    ownsBrain,
    assetPathFor: options.assetPathFor,
  });
  const putPart = async (req: IncomingMessage, res: ServerResponse, part: UploadPartRequest) => {
    stampApiRoute(req, res, FILE_TRANSFER_UPLOAD_PART.path);
    if (req.method !== 'PUT') {
      res.writeHead(405, {
        Allow: 'PUT',
        'Cache-Control': 'no-store',
        'Content-Type': 'text/plain; charset=utf-8',
      });
      res.end('Method not allowed');
      return;
    }
    if (!ownsBrain(part.brainId)) {
      refuseForeignBrain(res);
      return;
    }
    if (part.partNumber === undefined) {
      answerPartRefusal(res, {
        kind: 'refused',
        type: 'urn:openknowledge:error:invalid-request',
        field: 'partNumber',
      });
      return;
    }
    const length = req.headers['content-length'];
    const sha256 = req.headers[CLOUD_REQUEST_HEADER.assetSha256];
    if (length === undefined || typeof sha256 !== 'string' || !SHA256_HEX.test(sha256)) {
      answerPartRefusal(res, {
        kind: 'refused',
        type: 'urn:openknowledge:error:invalid-request',
        field: length === undefined ? 'content-length' : CLOUD_REQUEST_HEADER.assetSha256,
      });
      return;
    }
    if (refusesConnectionType((name) => req.headers[name]?.toString())) {
      answerPartRefusal(res, {
        kind: 'refused',
        type: 'urn:openknowledge:error:invalid-request',
        field: CONNECTION_TYPE_HEADER,
      });
      return;
    }
    const answer = await uploads.putPart(
      part.uploadId,
      part.partNumber,
      { length: Number(length), sha256, ifMatch: req.headers['if-match'] ?? null },
      req,
    );
    if (answer.kind === 'refused' && req.readableAborted) {
      res.destroy();
      return;
    }
    if (answer.kind === 'refused') {
      answerPartRefusal(res, answer);
      return;
    }
    res.writeHead(200, { 'content-type': 'application/json', 'Cache-Control': 'no-store' });
    res.end(JSON.stringify(answer.value));
  };
  const routeOf = (req: IncomingMessage) => {
    const path = req.url?.split('?')[0] ?? '';
    const part = uploadPartOf(path);
    if (part !== undefined)
      return {
        handler: UPLOAD_PART_ROUTE.handler,
        dispatch: (request: IncomingMessage, response: ServerResponse) =>
          putPart(request, response, part),
      };
    const download = localAssetDownloadOf(path);
    return download === undefined
      ? undefined
      : {
          handler: ASSET_DOWNLOAD_ROUTE.handler,
          dispatch: (request: IncomingMessage, response: ServerResponse) =>
            downloads(request, response, download),
        };
  };
  const serveContent = createAssetServeMiddleware({
    contentFilter,
    contentSirv: createStoreServeMiddleware(assetStore, {
      contentFilter,
      handler: 'content-asset',
    }),
    inlineExtensions: INLINE_RENDERABLE_EXTENSIONS,
    assetExtensions: ASSET_EXTENSIONS,
  });
  return {
    store: assetStore,
    mcpUploads,
    uploads,
    handlerFor: (req) => routeOf(req)?.handler,
    async handle(req, res) {
      const route = routeOf(req);
      if (!route) return false;
      await route.dispatch(req, res);
      return true;
    },
    serveContent,
  };
}
