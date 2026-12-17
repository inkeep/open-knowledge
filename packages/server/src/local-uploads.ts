import { createHash } from 'node:crypto';
import { createReadStream, existsSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { finished, type Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { CLOUD_INTAKE_MAX_ASSET_BYTES } from '@inkeep/openknowledge-core';
import { storageRefusalData } from '@inkeep/openknowledge-core/public-api/capabilities';
import { generateResourceId } from '@inkeep/openknowledge-core/resource-ids';
import { skillCompanionDocumentPaths } from '@inkeep/openknowledge-core/skills-catalog/served-skill';
import {
  CLOUD_UPLOAD_AGENT_HOLD_MS,
  CLOUD_UPLOAD_IDLE_EXPIRY_MS,
  CLOUD_UPLOAD_LIMITS,
  CLOUD_UPLOAD_OPEN_CAP_RETRY_AFTER_SECONDS,
  CLOUD_UPLOAD_OPEN_PER_MEMBER,
  formatUploadEtag,
  type InternalNameReason,
  type KnownUploadedAsset,
  type KnownUploadedDocument,
  parseUploadEtag,
  planUpload,
  publishedUploadState,
  type UploadCompletedSchema,
  type UploadCreateAnswerSchema,
  type UploadCreateRequest,
  type UploadLifecycleProblemType,
  type UploadLimits,
  type UploadPartResponse,
  type UploadPlan,
  type UploadResultSchema,
  type UploadSchema,
  uploadParentNotFoundMessage,
  uploadPartRange,
} from '@inkeep/openknowledge-core/uploads';
import type * as z from 'zod';
import { ifMatchSatisfied } from './asset-conditional.ts';
import { isReservedBrainStatePath } from './content/managed-doc-enum.ts';
import { classifyFilesystemErrno } from './fs-errno.ts';
import { tracedCreateWriteStream } from './fs-traced.ts';
import { createKeyedSerializer } from './keyed-serializer.ts';
import type { PinoLogger } from './logger.ts';
import { isValidRelativeContentPath } from './relative-content-path.ts';
import {
  type AssetService,
  firstFreeUploadName,
  occupantAtExactName,
  proposeUploadName,
} from './services/assets.ts';
import {
  assetNameShapeRefusalOf,
  foldAssetName,
  hostNameRulesOf,
  isGenericPasteName,
  resolveUploadPlacement,
  sanitizeFilename,
  uploadAnchorDocument,
} from './storage/asset-naming-policy.ts';
import type { DocId } from './storage/doc-id.ts';
import type { AssetStore } from './storage/providers.ts';
import { mintTempUploadPath, UPLOAD_STAGING_CLEANUP, unlinkStagedQuiet } from './upload-staging.ts';
import { HashingPassThrough } from './upload-streaming.ts';

type Upload = z.input<typeof UploadSchema>;
type UploadCompleted = z.input<typeof UploadCompletedSchema>;
type UploadCreateAnswer = z.input<typeof UploadCreateAnswerSchema>;
type UploadResult = z.input<typeof UploadResultSchema>;

export const LOCAL_UPLOAD_LIMITS: UploadLimits = Object.freeze({
  ...CLOUD_UPLOAD_LIMITS,
  maxSize: CLOUD_INTAKE_MAX_ASSET_BYTES,
});

export interface LocalUploadRefusal {
  readonly kind: 'refused';
  readonly type: UploadLifecycleProblemType;
  readonly message?: string;
  readonly field?: string;
  readonly nameReason?: InternalNameReason;
  readonly clashesWith?: string;
  readonly etag?: string;
  readonly missingParts?: readonly number[];
  readonly reason?: 'failed' | 'expired' | 'abandoned' | 'discarded' | 'storage_full';
  readonly reasons?: readonly ['storage_full'];
  readonly state?: 'complete';
  readonly limitBytes?: number;
  readonly capScope?: 'member';
  readonly agentHolds?: number;
  readonly retryAfterSeconds?: number;
}

export type LocalUploadAnswer<T> = { readonly kind: 'ok'; readonly value: T } | LocalUploadRefusal;

type StoreOutcome = Awaited<ReturnType<AssetService['storeUpload']>>;

const INDEXING_RETRY_AFTER_SECONDS = 1;

export interface LocalUploadsOptions {
  readonly projectId: string;
  readonly contentDir: string;
  readonly uploadStagingDir: string;
  readonly store: AssetStore;
  readonly assets: Pick<AssetService, 'storeUpload' | 'replaceUpload'>;
  readonly attachmentFolderPath: () => Promise<string>;
  readonly assetIdFor: (path: string) => string | undefined;
  readonly documentIdFor: (path: string) => DocId | undefined;
  readonly assetPathFor: (assetId: string) => string | undefined;
  readonly canonicalTargetIsReserved: (lexicalRelPath: string) => boolean;
  readonly documentAt: (path: string) => boolean;
  readonly storeRefusal: (
    outcome: Exclude<StoreOutcome, { ok: true }>,
    size: number,
  ) => LocalUploadRefusal;
  readonly pausedFolderRefusal: () => LocalUploadRefusal | undefined;
  readonly log: PinoLogger;
  readonly now?: () => number;
}

export interface UploadedItemReads {
  readonly asset: (assetId: string) => Promise<KnownUploadedAsset | undefined>;
  readonly document: (documentId: DocId) => Promise<KnownUploadedDocument | undefined>;
}

export interface LocalUploadCaller {
  readonly principalId: string;
  readonly user: Upload['createdBy'];
}

export function uploadParentRefusal(
  parentDocName: string,
  canonicalTargetIsReserved: (lexicalRelPath: string) => boolean,
): 'path-escape' | 'reserved-document-name' | undefined {
  if (
    parentDocName.includes('\x00') ||
    parentDocName.split(/[/\\]/).includes('..') ||
    parentDocName.startsWith('/')
  )
    return 'path-escape';
  const parentDirComponent = dirname(parentDocName);
  if (parentDirComponent !== '.' && !isValidRelativeContentPath(parentDirComponent))
    return 'path-escape';
  if (
    isReservedBrainStatePath(parentDocName) ||
    (parentDirComponent !== '.' && canonicalTargetIsReserved(parentDirComponent))
  )
    return 'reserved-document-name';
  return undefined;
}

export type LocalUploadCreate = Omit<UploadCreateRequest, 'contentType'> & {
  readonly contentType?: string;
  readonly idempotencyKey?: string;
  readonly agentHold?: boolean;
  readonly descriptors?: { readonly partSha256?: readonly string[] };
};

type Destination =
  | {
      readonly kind: 'new';
      readonly folder: string;
      readonly name: string;
      readonly requestedName: string;
      readonly parentDocumentPath: string;
      readonly paste: boolean;
      readonly exact: boolean;
    }
  | { readonly kind: 'skill_file'; readonly folder: string; readonly name: string }
  | {
      readonly kind: 'replace';
      readonly assetId: string;
      readonly path: string;
      readonly ifMatch: string;
    };

interface StagedPart {
  readonly tempPath: string;
  readonly size: number;
}

interface StoredUpload {
  readonly path: string;
  readonly sha256: string;
  readonly deduped: boolean;
}

type Landed =
  | {
      readonly kind: 'file';
      readonly assetId: string;
      readonly sha256: string;
      readonly deduped: boolean;
    }
  | { readonly kind: 'document'; readonly documentId: DocId; readonly deduped: boolean };

interface Session {
  readonly id: string;
  readonly caller: LocalUploadCaller;
  readonly createdAt: number;
  readonly idempotencyKey: string | undefined;
  readonly bodyKey: string;
  readonly destination: Destination;
  readonly reservedName: string;
  readonly agentHold: boolean;
  path: string;
  readonly size: number;
  readonly sha256: string | undefined;
  readonly plan: UploadPlan;
  readonly parts: Map<number, StagedPart>;
  state: 'uploading' | 'unfinished' | 'complete';
  reason: 'failed' | 'expired' | 'abandoned' | null;
  landed: Landed | null;
  stored: StoredUpload | undefined;
  lastProgressAt: number;
  completing: Promise<Landed | LocalUploadRefusal> | undefined;
}

const NOT_LOCAL = 'A local server does not take';

export interface LocalUploads {
  readonly limits: UploadLimits;
  create(
    caller: LocalUploadCaller,
    body: LocalUploadCreate,
    reads: UploadedItemReads,
  ): Promise<LocalUploadAnswer<UploadCreateAnswer>>;
  get(
    caller: LocalUploadCaller,
    uploadId: string,
    reads: UploadedItemReads,
  ): Promise<LocalUploadAnswer<Upload>>;
  putPart(
    uploadId: string,
    partNumber: number,
    declared: {
      readonly length: number;
      readonly sha256: string;
      readonly ifMatch?: string | null;
    },
    body: Readable,
  ): Promise<LocalUploadAnswer<UploadPartResponse>>;
  complete(
    caller: LocalUploadCaller,
    uploadId: string,
    reads: UploadedItemReads,
    checkPrecondition?: () => void,
  ): Promise<LocalUploadAnswer<UploadCompleted>>;
  end(
    caller: LocalUploadCaller,
    uploadId: string,
    checkPrecondition?: () => void,
  ): LocalUploadAnswer<Upload>;
  discard(
    caller: LocalUploadCaller,
    uploadId: string,
    checkPrecondition?: () => void,
  ): LocalUploadAnswer<Upload>;
  close(): void;
}

export function refused(
  type: UploadLifecycleProblemType,
  fields: Omit<LocalUploadRefusal, 'kind' | 'type'> = {},
): LocalUploadRefusal {
  return {
    kind: 'refused',
    type,
    ...fields,
    ...(type === 'urn:openknowledge:error:storage-full' ? storageRefusalData('storage_full') : {}),
  };
}

function ok<T>(value: T): LocalUploadAnswer<T> {
  return { kind: 'ok', value };
}

function storageRefusal(cause: unknown): LocalUploadRefusal {
  return classifyFilesystemErrno(cause) === 'full'
    ? refused('urn:openknowledge:error:storage-full')
    : refused('urn:openknowledge:error:storage-error');
}

function isOpen(session: Session): boolean {
  return session.state === 'uploading' && session.stored === undefined;
}

function indexingRefusal(stored: StoredUpload): LocalUploadRefusal {
  return refused('urn:openknowledge:error:concurrent-operation', {
    message: `The file was saved at \`${stored.path}\`, but the brain has not indexed it yet. Repeat complete for its result.`,
    retryAfterSeconds: INDEXING_RETRY_AFTER_SECONDS,
  });
}

function unindexedVersionRefusal(path: string): LocalUploadRefusal {
  return refused('urn:openknowledge:error:concurrent-operation', {
    message: `The file at \`${path}\` already holds these bytes, but the brain has not indexed this version yet. Repeat create for its answer.`,
    retryAfterSeconds: INDEXING_RETRY_AFTER_SECONDS,
  });
}

function refusedByState(session: Pick<Session, 'state' | 'reason' | 'stored'>): LocalUploadRefusal {
  if (session.state === 'uploading' && session.stored !== undefined)
    return indexingRefusal(session.stored);
  if (session.state === 'unfinished')
    return refused(
      'urn:openknowledge:error:upload-not-found',
      session.reason === null ? {} : { reason: session.reason },
    );
  return refused(
    'urn:openknowledge:error:upload-state-conflict',
    session.state === 'complete' ? { state: 'complete' } : {},
  );
}

function joinPath(folder: string, name: string): string {
  return folder === '' ? name : `${folder}/${name}`;
}

function leafOf(path: string): string {
  return path.slice(path.lastIndexOf('/') + 1);
}

function exactNameRefusal(name: string, occupantPath: string): LocalUploadRefusal {
  return refused(
    'urn:openknowledge:error:asset-name-refused',
    leafOf(occupantPath) === name
      ? { nameReason: 'name-taken' }
      : { nameReason: 'case-clash', clashesWith: occupantPath },
  );
}

function etagOf(sha256: string): string {
  return formatUploadEtag({ kind: 'sha256', value: sha256 });
}

function sameEtag(ifMatch: string, sha256: string): boolean {
  const expected = parseUploadEtag(ifMatch);
  return expected?.kind === 'sha256' && expected.value === sha256;
}

function idleMsOf(session: Session): number {
  return session.agentHold && session.state === 'uploading'
    ? CLOUD_UPLOAD_AGENT_HOLD_MS
    : CLOUD_UPLOAD_IDLE_EXPIRY_MS;
}

async function resultOf(landed: Landed, reads: UploadedItemReads): Promise<UploadResult> {
  if (landed.kind === 'document')
    return {
      kind: 'document',
      document: (await reads.document(landed.documentId)) ?? null,
      deduped: landed.deduped,
    };
  return {
    kind: 'asset',
    asset: (await reads.asset(landed.assetId)) ?? null,
    digest: { kind: 'sha256', value: landed.sha256 },
    storedEtag: etagOf(landed.sha256),
    deduped: landed.deduped,
    storedAssetReason: null,
  };
}

export function createLocalUploads(options: LocalUploadsOptions): LocalUploads {
  const { store, log } = options;

  function sessionAsUpload(session: Session): Upload {
    return {
      id: session.id,
      brainId: options.projectId,
      status: publishedUploadState(session.state),
      reason: session.reason,
      path: session.path,
      name: leafOf(session.path),
      size: session.size,
      mode: session.plan.mode,
      partSize: session.plan.partSize,
      partCount: session.plan.partCount,
      maxConcurrentParts: LOCAL_UPLOAD_LIMITS.maxConcurrentParts,
      partsReceived:
        session.state === 'uploading' ? [...session.parts.keys()].sort((a, b) => a - b) : [],
      expiresAt: new Date(session.lastProgressAt + idleMsOf(session)).toISOString(),
      requestId: null,
      createdBy: session.caller.user,
      createdAt: new Date(session.createdAt).toISOString(),
      result: null,
    };
  }

  const now = options.now ?? Date.now;
  const sessions = new Map<string, Session>();
  const byKey = new Map<string, string>();
  const inLine = createKeyedSerializer();

  const releaseParts = (session: Session) => {
    for (const part of session.parts.values())
      unlinkStagedQuiet(part.tempPath, UPLOAD_STAGING_CLEANUP);
    session.parts.clear();
  };

  const forget = (session: Session) => {
    releaseParts(session);
    sessions.delete(session.id);
    if (session.idempotencyKey !== undefined)
      byKey.delete(`${session.caller.principalId}\0${session.idempotencyKey}`);
  };

  const sweep = () => {
    const at = now();
    for (const session of sessions.values()) {
      if (session.completing !== undefined || at - session.lastProgressAt < idleMsOf(session))
        continue;
      if (!isOpen(session) || session.agentHold) {
        forget(session);
        continue;
      }
      releaseParts(session);
      session.state = 'unfinished';
      session.reason = 'expired';
      session.lastProgressAt = at;
    }
  };

  const owned = (caller: LocalUploadCaller, uploadId: string): Session | LocalUploadRefusal => {
    sweep();
    const session = sessions.get(uploadId);
    if (session === undefined) return refused('urn:openknowledge:error:upload-not-found');
    if (session.caller.principalId !== caller.principalId)
      return refused('urn:openknowledge:error:forbidden');
    return session;
  };

  const shaAt = async (path: string): Promise<string | null> =>
    (await store.readSha256?.(path)) ?? null;

  const existingAsset = async (
    path: string,
    sha256: string | undefined,
    reads: UploadedItemReads,
  ): Promise<UploadCreateAnswer | LocalUploadRefusal | undefined> => {
    if (sha256 === undefined || (await shaAt(path)) !== sha256) return undefined;
    const assetId = options.assetIdFor(path);
    const asset = assetId === undefined ? undefined : await reads.asset(assetId);
    if (asset === undefined) return undefined;
    if (asset.sha256 !== sha256)
      return options.pausedFolderRefusal() ?? unindexedVersionRefusal(path);
    return { kind: 'existing_asset', asset, uploadId: null, requestId: null, pageUrl: null };
  };

  const destinationOf = async (
    target: LocalUploadCreate['target'],
  ): Promise<Destination | LocalUploadRefusal> => {
    switch (target.kind) {
      case 'folder_sync':
        return refused('urn:openknowledge:error:invalid-request', {
          field: 'target',
          message: `${NOT_LOCAL} a \`folder_sync\` target: a folder brain on this computer has no folder sync batches.`,
        });
      case 'replace': {
        const path = options.assetPathFor(target.assetId);
        if (path === undefined) return refused('urn:openknowledge:error:asset-not-found');
        if (parseUploadEtag(target.ifMatch) === undefined)
          return refused('urn:openknowledge:error:invalid-request', { field: 'target.ifMatch' });
        return { kind: 'replace', assetId: target.assetId, path, ifMatch: target.ifMatch };
      }
      case 'skill_file': {
        const { name, folder } = target;
        if (folder === '')
          return refused('urn:openknowledge:error:invalid-request', { field: 'target.folder' });
        const manifests = skillCompanionDocumentPaths(joinPath(folder, name));
        if (sanitizeFilename(name) !== name || manifests.length === 0)
          return refused('urn:openknowledge:error:invalid-request', { field: 'target.name' });
        if (!manifests.some((manifest) => existsSync(resolve(options.contentDir, manifest))))
          return refused('urn:openknowledge:error:invalid-request', { field: 'target.folder' });
        return { kind: 'skill_file', folder, name };
      }
      case 'new': {
        const parentDocumentPath = target.parentDocumentPath ?? '';
        if (
          uploadParentRefusal(parentDocumentPath, options.canonicalTargetIsReserved) !== undefined
        )
          return refused('urn:openknowledge:error:invalid-request', {
            field: 'target.parentDocumentPath',
          });
        const placement = {
          parentDocName: parentDocumentPath,
          ...(target.folder === undefined ? {} : { folder: target.folder }),
          ...(target.placement === undefined ? {} : { placement: target.placement }),
        };
        const folder = await resolveUploadPlacement(placement, options.attachmentFolderPath);
        if (folder === undefined)
          return refused('urn:openknowledge:error:invalid-request', {
            field: target.folder === undefined ? 'target.parentDocumentPath' : 'target.folder',
          });
        const anchor = uploadAnchorDocument(placement);
        if (anchor !== undefined && !options.documentAt(anchor))
          return refused('urn:openknowledge:error:document-not-found', {
            message: uploadParentNotFoundMessage(anchor),
          });
        const paste = target.naming === 'paste' && isGenericPasteName(target.name);
        const proposed = proposeUploadName({
          filename: target.name,
          sniffedExt: undefined,
          ...(paste ? { intake: 'clipboard_paste' as const } : {}),
          now: new Date(now()),
        });
        const nameReason = assetNameShapeRefusalOf(proposed, hostNameRulesOf(process.platform));
        if (nameReason !== undefined)
          return refused('urn:openknowledge:error:asset-name-refused', { nameReason });
        return {
          kind: 'new',
          folder,
          name: proposed,
          requestedName: target.name,
          parentDocumentPath,
          paste,
          exact: target.naming === 'exact',
        };
      }
    }
  };

  const pathOf = (destination: Destination): string =>
    destination.kind === 'replace'
      ? destination.path
      : joinPath(destination.folder, destination.name);

  const answerExisting = async (
    destination: Destination,
    sha256: string | undefined,
    listed: readonly string[] | null | undefined,
    reads: UploadedItemReads,
  ): Promise<UploadCreateAnswer | LocalUploadRefusal | undefined> => {
    if (destination.kind === 'replace') {
      const current = await shaAt(destination.path);
      if (current === null) return refused('urn:openknowledge:error:asset-not-found');
      if (!sameEtag(destination.ifMatch, current))
        return refused('urn:openknowledge:error:asset-precondition-failed', {
          etag: etagOf(current),
        });
      return undefined;
    }
    if (destination.kind === 'new' && destination.paste) return undefined;
    const occupant =
      destination.kind === 'new' ? occupantAtExactName(destination.name, listed) : destination.name;
    if (occupant === undefined) return undefined;
    const path = joinPath(destination.folder, occupant);
    const existing = await existingAsset(path, sha256, reads);
    if (existing !== undefined) return existing;
    if (destination.kind === 'skill_file')
      return (await store.head(path)) === null
        ? undefined
        : refused('urn:openknowledge:error:name-collision');
    if (destination.exact)
      return (await store.head(path)) === null
        ? undefined
        : exactNameRefusal(destination.name, path);
    const documentId = sha256 === undefined ? undefined : options.documentIdFor(path);
    const document =
      documentId !== undefined && (await shaAt(path)) === sha256
        ? await reads.document(documentId)
        : undefined;
    if (document === undefined) return undefined;
    return { kind: 'existing_document', document, requestId: null, pageUrl: null };
  };

  const reservedNamesIn = (folder: string): string[] =>
    [...sessions.values()]
      .filter(
        (session) =>
          isOpen(session) &&
          session.destination.kind !== 'replace' &&
          session.destination.folder === folder,
      )
      .map((session) => session.reservedName);

  const reserveName = (
    destination: Destination,
    listed: readonly string[],
  ): Destination | LocalUploadRefusal => {
    if (destination.kind === 'replace') return destination;
    const held = reservedNamesIn(destination.folder);
    if (destination.kind === 'new' && !destination.exact)
      return {
        ...destination,
        name: firstFreeUploadName(destination.name, [...listed, ...held]) ?? destination.name,
      };
    const holder = held.find((name) => foldAssetName(name) === foldAssetName(destination.name));
    if (holder === undefined) return destination;
    return destination.kind === 'skill_file'
      ? refused('urn:openknowledge:error:name-collision')
      : exactNameRefusal(destination.name, joinPath(destination.folder, holder));
  };

  const stagePath = (uploadId: string): string | LocalUploadRefusal => {
    try {
      return mintTempUploadPath(options.uploadStagingDir);
    } catch (cause) {
      log.error({ err: cause, uploadId }, '[upload] the staging folder could not be prepared');
      return storageRefusal(cause);
    }
  };

  const assemble = async (
    session: Session,
  ): Promise<{ readonly tempPath: string; readonly sha256: string } | LocalUploadRefusal> => {
    const tempPath = stagePath(session.id);
    if (typeof tempPath !== 'string') return tempPath;
    const hash = createHash('sha256');
    const stagedParts = [...session.parts.entries()]
      .sort(([a], [b]) => a - b)
      .map(([, staged]) => staged.tempPath);
    try {
      await pipeline(async function* () {
        for (const staged of stagedParts)
          for await (const chunk of createReadStream(staged)) {
            hash.update(chunk as Buffer);
            yield chunk;
          }
      }, tracedCreateWriteStream(tempPath));
    } catch (cause) {
      unlinkStagedQuiet(tempPath, UPLOAD_STAGING_CLEANUP);
      log.error({ err: cause, uploadId: session.id }, '[upload] assembling the parts failed');
      return storageRefusal(cause);
    }
    return { tempPath, sha256: hash.digest('hex') };
  };

  const landedOf = async (
    { path, sha256, deduped }: StoredUpload,
    reads: UploadedItemReads,
  ): Promise<Landed | undefined> => {
    const assetId = options.assetIdFor(path);
    if (assetId !== undefined) {
      const asset = await reads.asset(assetId);
      if (
        asset !== undefined &&
        asset.sha256 !== sha256 &&
        asset.sha256 !== (await shaAt(asset.path))
      )
        return undefined;
      return { kind: 'file', assetId, sha256, deduped };
    }
    const documentId = options.documentIdFor(path);
    return documentId === undefined ? undefined : { kind: 'document', documentId, deduped };
  };

  const replace = async (
    session: Session,
    destination: Extract<Destination, { kind: 'replace' }>,
    tempPath: string,
    sha256: string,
  ): Promise<StoredUpload | LocalUploadRefusal> => {
    const path = options.assetPathFor(destination.assetId);
    const current = path === undefined ? null : await shaAt(path);
    if (path === undefined || current === null)
      return refused('urn:openknowledge:error:asset-not-found');
    if (!sameEtag(destination.ifMatch, current))
      return refused('urn:openknowledge:error:asset-precondition-failed', {
        etag: etagOf(current),
      });
    if (current === sha256) return { path, sha256, deduped: true };
    const replaced = await options.assets.replaceUpload({
      tempPath,
      sha: sha256,
      byteLength: session.size,
      path,
      expectedSha256: current,
    });
    if (replaced.ok) return { path, sha256, deduped: false };
    if (replaced.kind !== 'changed') return options.storeRefusal(replaced, session.size);
    const changed = await shaAt(path);
    return changed === null
      ? refused('urn:openknowledge:error:asset-not-found')
      : refused('urn:openknowledge:error:asset-precondition-failed', { etag: etagOf(changed) });
  };

  const publish = async (
    session: Session,
    tempPath: string,
    sha256: string,
  ): Promise<StoredUpload | LocalUploadRefusal> => {
    const { destination } = session;
    if (destination.kind === 'replace')
      return inLine(`asset\0${destination.assetId}`, () =>
        replace(session, destination, tempPath, sha256).finally(() =>
          unlinkStagedQuiet(tempPath, UPLOAD_STAGING_CLEANUP),
        ),
      );
    const parentDocName = destination.kind === 'new' ? destination.parentDocumentPath : '';
    const stored = await options.assets.storeUpload({
      tempPath,
      sha: sha256,
      byteLength: session.size,
      filename: destination.name,
      parentDocName,
      placement: undefined,
      folder: destination.folder,
      exact: true,
    });
    if (stored.ok) return { path: stored.path, sha256, deduped: stored.deduped };
    if (stored.kind !== 'name-taken') return options.storeRefusal(stored, session.size);
    if (destination.kind === 'skill_file') return refused('urn:openknowledge:error:name-collision');
    if (destination.exact) return exactNameRefusal(destination.name, stored.path);
    const again = await assemble(session);
    if ('type' in again) return again;
    const walked = await options.assets.storeUpload({
      tempPath: again.tempPath,
      sha: sha256,
      byteLength: session.size,
      filename: destination.requestedName,
      parentDocName,
      placement: undefined,
      folder: destination.folder,
      reservedNames: reservedNamesIn(destination.folder),
      ...(destination.paste ? { intake: 'clipboard_paste' } : {}),
    });
    return walked.ok
      ? { path: walked.path, sha256, deduped: walked.deduped }
      : walked.kind === 'name-taken'
        ? refused('urn:openknowledge:error:asset-name-refused', { nameReason: 'name-taken' })
        : options.storeRefusal(walked, session.size);
  };

  const storeOnce = async (session: Session): Promise<StoredUpload | LocalUploadRefusal> => {
    if (session.stored !== undefined) return session.stored;
    const assembled = await assemble(session);
    if ('type' in assembled) return assembled;
    if (session.sha256 !== undefined && assembled.sha256 !== session.sha256) {
      unlinkStagedQuiet(assembled.tempPath, UPLOAD_STAGING_CLEANUP);
      forget(session);
      return refused('urn:openknowledge:error:content-mismatch');
    }
    const stored = await publish(session, assembled.tempPath, assembled.sha256);
    if ('type' in stored) {
      if (stored.type === 'urn:openknowledge:error:asset-not-found') forget(session);
      return stored;
    }
    session.stored = stored;
    session.path = stored.path;
    session.lastProgressAt = now();
    return stored;
  };

  const finishComplete = async (
    session: Session,
    reads: UploadedItemReads,
  ): Promise<Landed | LocalUploadRefusal> => {
    const stored = await storeOnce(session);
    if ('type' in stored) return stored;
    releaseParts(session);
    const landed = await landedOf(stored, reads);
    if (landed === undefined) return indexingRefusal(stored);
    session.state = 'complete';
    session.landed = landed;
    session.lastProgressAt = now();
    return landed;
  };

  const landing = async (
    session: Session,
    reads: UploadedItemReads,
    checkPrecondition?: () => void,
  ): Promise<Landed | LocalUploadRefusal> => {
    if (session.landed === null && session.state !== 'uploading') return refusedByState(session);
    if (session.stored === undefined && session.completing === undefined) {
      const missingParts: number[] = [];
      for (let part = 1; part <= session.plan.partCount; part += 1)
        if (!session.parts.has(part)) missingParts.push(part);
      if (missingParts.length > 0)
        return refused('urn:openknowledge:error:upload-state-conflict', { missingParts });
    }
    checkPrecondition?.();
    if (session.landed !== null) return session.landed;
    session.completing ??= finishComplete(session, reads).finally(() => {
      session.completing = undefined;
    });
    return session.completing;
  };

  const createUpload = async (
    caller: LocalUploadCaller,
    body: LocalUploadCreate,
    reads: UploadedItemReads,
  ): Promise<LocalUploadAnswer<UploadCreateAnswer>> => {
    sweep();
    const { idempotencyKey, ...described } = body;
    const bodyKey = JSON.stringify(described);
    const keyed =
      idempotencyKey === undefined ? undefined : `${caller.principalId}\0${idempotencyKey}`;
    const earlier = keyed === undefined ? undefined : sessions.get(byKey.get(keyed) ?? '');
    if (earlier !== undefined) {
      if (earlier.bodyKey !== bodyKey)
        return refused('urn:openknowledge:error:idempotency-key-reused');
      return ok({
        ...sessionAsUpload(earlier),
        kind: 'upload',
        status: 'uploading',
        reason: null,
        partsReceived: [],
        result: null,
        pageUrl: null,
      });
    }
    if (body.requestId !== undefined)
      return refused('urn:openknowledge:error:invalid-request', {
        field: 'requestId',
        message: `${NOT_LOCAL} upload requests.`,
      });
    if (body.descriptors !== undefined)
      return refused('urn:openknowledge:error:invalid-request', {
        field: 'descriptors',
        message: `${NOT_LOCAL} part requests: send each part to its part URL.`,
      });
    const planned = planUpload(body.size, LOCAL_UPLOAD_LIMITS);
    if (!planned.ok)
      return planned.reason === 'too-large'
        ? refused('urn:openknowledge:error:file-too-large', {
            limitBytes: LOCAL_UPLOAD_LIMITS.maxSize,
          })
        : refused('urn:openknowledge:error:invalid-request', { field: 'size' });
    const destination = await destinationOf(body.target);
    if ('type' in destination) return destination;
    if (isReservedBrainStatePath(pathOf(destination)))
      return refused('urn:openknowledge:error:asset-name-refused', { nameReason: 'reserved-path' });
    const listed =
      destination.kind === 'new' ? await store.listNames?.(destination.folder) : undefined;
    const existing = await answerExisting(destination, body.sha256, listed, reads);
    if (existing !== undefined) return existing.kind === 'refused' ? existing : ok(existing);
    const open = [...sessions.values()].filter(isOpen);
    if (open.length >= CLOUD_UPLOAD_OPEN_PER_MEMBER) {
      const agentHolds = open.filter((session) => session.agentHold).length;
      return refused('urn:openknowledge:error:rate-limited', {
        capScope: 'member',
        ...(agentHolds === 0
          ? { retryAfterSeconds: CLOUD_UPLOAD_OPEN_CAP_RETRY_AFTER_SECONDS }
          : { agentHolds }),
      });
    }
    const reserved = reserveName(destination, listed ?? []);
    if ('type' in reserved) return reserved;
    const path = pathOf(reserved);
    const at = now();
    const session: Session = {
      id: generateResourceId('upload'),
      caller,
      createdAt: at,
      idempotencyKey,
      bodyKey,
      destination: reserved,
      reservedName: leafOf(path),
      agentHold: body.agentHold === true,
      path,
      size: body.size,
      sha256: body.sha256,
      plan: planned.plan,
      parts: new Map(),
      state: 'uploading',
      reason: null,
      landed: null,
      stored: undefined,
      lastProgressAt: at,
      completing: undefined,
    };
    sessions.set(session.id, session);
    if (keyed !== undefined) byKey.set(keyed, session.id);
    return ok({
      ...sessionAsUpload(session),
      kind: 'upload',
      status: 'uploading',
      reason: null,
      result: null,
      pageUrl: null,
    });
  };

  return {
    limits: LOCAL_UPLOAD_LIMITS,

    create(caller, body, reads) {
      return body.idempotencyKey === undefined
        ? createUpload(caller, body, reads)
        : inLine(`key\0${caller.principalId}\0${body.idempotencyKey}`, () =>
            createUpload(caller, body, reads),
          );
    },

    async get(caller, uploadId, reads) {
      const session = owned(caller, uploadId);
      if ('type' in session) return session;
      const result = session.landed === null ? null : await resultOf(session.landed, reads);
      return ok({ ...sessionAsUpload(session), result });
    },

    async putPart(uploadId, partNumber, declared, body) {
      sweep();
      const session = sessions.get(uploadId);
      if (session === undefined) return refused('urn:openknowledge:error:upload-not-found');
      if (!isOpen(session) || session.completing !== undefined) return refusedByState(session);
      const range = uploadPartRange(session.plan, partNumber);
      if (range === undefined)
        return refused('urn:openknowledge:error:invalid-request', { field: 'partNumber' });
      const expected = range.end - range.start;
      if (declared.length !== expected)
        return refused('urn:openknowledge:error:part-size-mismatch');
      if (!ifMatchSatisfied(declared.ifMatch ?? null, undefined, session.parts.has(partNumber)))
        return refused('urn:openknowledge:error:asset-precondition-failed', {
          message: 'The upload part does not match If-Match.',
        });
      const tempPath = stagePath(uploadId);
      if (typeof tempPath !== 'string') return refused('urn:openknowledge:error:storage-error');
      const hashing = new HashingPassThrough();
      const sink = tracedCreateWriteStream(tempPath);
      let failedFirst: 'body' | 'sink' | undefined;
      finished(body, { writable: false }, (cause) => {
        if (cause == null) return;
        failedFirst ??= 'body';
        hashing.destroy(cause);
      });
      sink.once('error', () => {
        failedFirst ??= 'sink';
      });
      try {
        await pipeline(body.pipe(hashing), sink);
      } catch (cause) {
        body.resume();
        unlinkStagedQuiet(tempPath, UPLOAD_STAGING_CLEANUP);
        if (failedFirst === 'body') {
          log.info({ err: cause, uploadId, partNumber }, '[upload] the part stopped arriving');
          return refused('urn:openknowledge:error:storage-error');
        }
        log.error({ err: cause, uploadId, partNumber }, '[upload] storing a part failed');
        return refused('urn:openknowledge:error:storage-error');
      }
      const digest = hashing.digest();
      const refusal =
        sink.bytesWritten !== expected
          ? refused('urn:openknowledge:error:part-size-mismatch')
          : declared.sha256 !== digest
            ? refused('urn:openknowledge:error:content-mismatch')
            : !sessions.has(uploadId)
              ? refused('urn:openknowledge:error:upload-not-found')
              : !isOpen(session) || session.completing !== undefined
                ? refusedByState(session)
                : undefined;
      if (refusal !== undefined) {
        unlinkStagedQuiet(tempPath, UPLOAD_STAGING_CLEANUP);
        return refusal;
      }
      const previous = session.parts.get(partNumber);
      if (previous !== undefined) unlinkStagedQuiet(previous.tempPath, UPLOAD_STAGING_CLEANUP);
      session.parts.set(partNumber, { tempPath, size: expected });
      session.lastProgressAt = now();
      return ok({ partNumber, size: expected });
    },

    async complete(caller, uploadId, reads, checkPrecondition) {
      const session = owned(caller, uploadId);
      if ('type' in session) return session;
      const landed = await landing(session, reads, checkPrecondition);
      if (landed.kind === 'refused') return landed;
      const result = await resultOf(landed, reads);
      return ok({ ...sessionAsUpload(session), status: 'complete', reason: null, result });
    },

    end(caller, uploadId, checkPrecondition) {
      const session = owned(caller, uploadId);
      if ('type' in session) return session;
      if (session.stored !== undefined || session.completing !== undefined)
        return refusedByState(session);
      checkPrecondition?.();
      if (session.state === 'uploading') {
        releaseParts(session);
        session.state = 'unfinished';
        session.reason = 'abandoned';
        session.lastProgressAt = now();
      }
      return ok(sessionAsUpload(session));
    },

    discard(caller, uploadId, checkPrecondition) {
      const session = owned(caller, uploadId);
      if ('type' in session) return session;
      if (session.stored !== undefined || session.completing !== undefined)
        return refusedByState(session);
      checkPrecondition?.();
      const answer = sessionAsUpload(session);
      forget(session);
      return ok(answer);
    },

    close() {
      for (const session of sessions.values()) forget(session);
    },
  };
}
