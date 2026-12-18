import { randomUUID } from 'node:crypto';
import {
  applyFastDiff,
  type TrashEntry,
  textFileYieldsToPageSibling,
} from '@inkeep/openknowledge-core';
import {
  ASSET_COLLISION_SUFFIX_LIMIT,
  assetCollisionCandidates,
  isStorableAssetName,
  isStoredAssetPath,
} from '@inkeep/openknowledge-core/asset-naming';
import { SKILL_FILE_ASSET_EXT } from '@inkeep/openknowledge-core/asset-type';
import { type DocumentPath, storedDocumentPath } from '@inkeep/openknowledge-core/document-path';
import { type LinkTree, resolveLinkPath } from '@inkeep/openknowledge-core/link-resolution';
import { generateResourceId } from '@inkeep/openknowledge-core/resource-ids';
import { isAbsoluteLinkTarget, isDocumentName } from '@inkeep/openknowledge-core/route-admit';
import {
  isSecretPath,
  movesIntoSecretPath,
  pathHasSecretBearingDirSegment,
} from '@inkeep/openknowledge-core/secret-paths';
import {
  inLiveSkillFolder,
  locateServedSkillPath,
} from '@inkeep/openknowledge-core/skills-catalog/served-skill';
import { contentAddressedAssetLeaf, type UploadDigest } from '@inkeep/openknowledge-core/uploads';
import { validateDestinationPath } from '@inkeep/openknowledge-core/util/doc-name';
import {
  classifyOperationError,
  type OperationAttributes,
} from '@inkeep/openknowledge-server/operation-tracing';
import {
  type AssetDocumentSwapRequest,
  type AssetDocumentSwapResult,
  assertBrainMutationAuthority,
  assertWorkspaceAdmits,
  type BrainActionAuthority,
  type CatalogSessionEvent,
  type CatalogSnapshotEntry,
  type CatalogTrash,
  type CloudAssetNameProposal,
  type CloudAssetNameResolution,
  type DocCreateResult,
  type DocDeleteEntry,
  type DocDeleteRequest,
  type DocDeleteResult,
  type DocExecutableRequest,
  type DocExecutableResult,
  type DocFolderCreateRequest,
  type DocFolderCreateResult,
  type DocId,
  type DocMutationAttribution,
  type DocMutationScope,
  type DocRegistry,
  type DocRegistryCapabilities,
  type DocRenameMapping,
  type DocRenameRequest,
  type DocRenameResult,
  type DocRestorePlan,
  type DocRestoreRequest,
  type DocRestoreResult,
  type DocTombstone,
  type DocumentFacts,
  type ExecCatalogPlan,
  type ExecCatalogRequest,
  type FolderNode,
  foldAssetName,
  foldCatalogName,
  getLogger,
  incrementCatalogMutationFenceRejected,
  isSystemDoc,
  keepsExactName,
  nextAvailableDuplicateAssetPath,
  parseDocId,
  type RecordedTimes,
  type ReleasedStoredObject,
  type ResolvePathResult,
  resolveCloudAssetName,
  StaleStagedWriteError,
  type StoredFileReference,
  type TrashEmptyOutcome,
  type TrashEmptyRequest,
  type TrashEntryDeleteRequest,
  type TrashEntryDeleteResult,
  type TrashEntryRestoreRefusal,
  type TrashEntryRestoreRequest,
  type TrashEntryRestoreResult,
  takesPasteName,
  UNLIMITED_WORKSPACE_STORAGE,
  type WorkspaceStorageGate,
  withSpan,
} from '@inkeep/openknowledge-server/storage-runtime';
import { and, eq, isNull } from 'drizzle-orm';
import * as Y from 'yjs';
import { type FoldCollision, summarizeFoldCollisions } from '../db/catalog-name-folds.ts';
import { alarmSchedulingTransaction, type Synchronous } from '../db/contract.ts';
import { isUniqueViolationOn } from '../db/errors.ts';
import type { BrainDb, BrainTransaction } from '../db/open.ts';
import {
  ASSETS_SIBLING_UNIQUE_INDEX,
  assets,
  type CatalogEventOp,
  DOCS_SIBLING_FOLD_UNIQUE_INDEX,
  DOCS_SIBLING_UNIQUE_INDEX,
  docs,
  FOLDERS_SIBLING_FOLD_UNIQUE_INDEX,
  FOLDERS_SIBLING_UNIQUE_INDEX,
  folders,
  localProjectionBindings,
  NEW_ASSET_FILE_FIELDS,
  NEW_ASSET_SCAN_VERDICT,
  SYMLINKS_SIBLING_UNIQUE_INDEX,
  type SymlinkTargetKind,
  symlinks,
  UPLOADS_HELD_NAME_UNIQUE_INDEX,
} from '../db/schema.ts';
import { appendLogUpdate } from '../doclog/append.ts';
import { isDocCleanupRestoreViolation, RestoreArchivedError } from '../doclog/cleanup-restore.ts';
import { queueObjectDelete } from '../doclog/object-deletes.ts';
import type { HistoryDoc } from '../history/history-store.ts';
import { FenceTokenChangedError, type SyncLeaseQueryExecutor } from '../lease/lease.ts';
import { replayContiguousInTransaction } from '../persistence/replay.ts';
import { assertDocWithinLimit, DEFAULT_MAX_DOC_BYTES } from '../persistence/size-limit.ts';
import { HeadMirrorProjection } from '../search-projection.ts';
import type {
  AssetHashLiveness,
  AssetRecordCreateRequest,
  AssetRecordCreateResult,
  AssetRecordDeleteRequest,
  AssetRecordDeleteResult,
  AssetRecordDuplicateOutcome,
  AssetRecordDuplicateRequest,
  AssetRecordRef,
  AssetRecordRenameRequest,
  AssetRecordRenameResult,
  AssetRecordReplaceRequest,
  AssetRecordReplaceResult,
  AssetRecords,
} from './asset-records.ts';
import { assetEtagOf, assetStoredLeafOf, storedDigestKind } from './asset-records.ts';
import { traceAssetMutation } from './catalog/asset-telemetry.ts';
import {
  type AssetVersionHistoryPage,
  type AssetVersionHistoryRequest,
  type AssetVersionLookup,
  type AssetVersionRecorded,
  type AssetVersionRestoreRequest,
  type AssetVersionRestoreResult,
  type AssetVersionRow,
  appendAssetVersion,
  appendRevivedAssetVersion,
  listAssetVersionHistory,
  type RecordedAssetVersion,
  readAssetVersion,
  readAssetVersionEntry,
  readAssetVersionEntryByEtag,
  writtenAssetVersionSource,
} from './catalog/asset-versions.ts';
import { type DeletedAncestor, sqlDeletedAncestors } from './catalog/folder-path.ts';
import {
  commentLinkRenames,
  docFileSuffix,
  isReservedPath,
  splitDocFileName,
  splitPath,
  storedDocFileName,
} from './catalog/names.ts';
import { planExecCatalog } from './catalog/plan.ts';
import {
  type CatalogContext,
  type CatalogObserver,
  insertCatalogEvent,
  insertFolderRows,
  RestoreNameTakenError,
  sqlCatalogEventsOfSession,
  sqlCreateAsset,
  sqlCreateDoc,
  sqlCreateSymlink,
  sqlDeleteAsset,
  sqlDeleteDoc,
  sqlDeletedDoc,
  sqlDeleteSubtree,
  sqlDeleteSymlink,
  sqlDocRestoreRefusedAsArchived,
  sqlIdHolder,
  sqlLiveAssetContent,
  sqlMoveTombstone,
  sqlNameHolder,
  sqlRecordStoredObject,
  sqlRecordSubtreeDocRenames,
  sqlRenameAsset,
  sqlRenameDoc,
  sqlRenameFolder,
  sqlRenameSymlink,
  sqlReplaceAsset,
  sqlReplaceAssetContent,
  sqlRepointSymlink,
  sqlRestoreAsset,
  sqlRestoreTombstone,
  sqlReviveDocAt,
  sqlRewriteCommentFileLinks,
  sqlSetDocExecutable,
} from './catalog/statements.ts';
import { traceSymlinkMutation } from './catalog/symlink-telemetry.ts';
import {
  parseTrashEntryId,
  sqlDeleteTrashEntryForGood,
  sqlEmptyTrash,
  sqlListTrashEntries,
  sqlLiveEntryOf,
  sqlLiveFilePathsUnder,
  sqlRenameTrashedFolder,
  sqlTrashEntryForDelete,
  sqlTrashRowState,
  type TrashRowRef,
  type TrashRowState,
  trashEntryId,
} from './catalog/trash.ts';
import {
  catalogSnapshotOf,
  folderGraphOf,
  joinFolderPath,
  recordedTimesOf,
} from './namespace-listing.ts';
import type {
  AssetRowInput,
  FolderRowInput,
  ReplicaAssetNode,
  ReplicaDocNode,
  ReplicaFolderNode,
  ReplicaSymlinkNode,
  ReplicaUploadNode,
} from './namespace-replica.ts';
import { NamespaceReplica } from './namespace-replica.ts';
import {
  isAncestorOrSelf,
  isReservedLinkPath,
  type SymlinkCreateRefusal,
  type SymlinkCreateRequest,
  type SymlinkCreateResult,
  type SymlinkRecord,
  type SymlinkRemoveRequest,
  type SymlinkRemoveResult,
  type SymlinkRenameRequest,
  type SymlinkRenameResult,
  type SymlinkRepointRequest,
  type SymlinkRepointResult,
  type SymlinkTargetState,
  symlinkPathIsValid,
  symlinkRecordRefusal,
} from './symlink-records.ts';
import type { UploadAssembledResult } from './uploads/assembled-marker.ts';
import { decideUploadEvent, type UploadEventKind } from './uploads/transitions.ts';
import {
  type AdmittedUploadRecord,
  type FolderSyncUploadPublication,
  type FolderSyncUploadPublicationResult,
  type FolderSyncUploadTarget,
  type HeldUploadEntry,
  storageQuotaExceeded,
  type UploadAssembledObject,
  type UploadBase,
  type UploadCommitRequest,
  type UploadCommitResult,
  type UploadDirectEvent,
  type UploadEntryState,
  type UploadEventResult,
  type UploadFolderSyncAssociation,
  type UploadHeldObject,
  type UploadKeyReplay,
  type UploadKeyReplayRequest,
  type UploadLeaseResult,
  type UploadMove,
  type UploadObjectSettlement,
  type UploadPageImportWrite,
  type UploadPagePosition,
  type UploadPartLeaseRequest,
  type UploadPartReceipt,
  type UploadPartRecord,
  type UploadPartTokenRecord,
  type UploadPartTokenResult,
  type UploadPrincipalDisplay,
  type UploadQuota,
  type UploadRecord,
  type UploadRecordPartResult,
  type UploadRecords,
  type UploadRequestAttempt,
  type UploadRequestPageAnswer,
  type UploadRequestPageAnswerResult,
  type UploadReserveRequest,
  type UploadReserveResult,
  type UploadReserveTarget,
  type UploadStorageUsage,
  type UploadsStartedByPage,
  type UploadsStartedByQuery,
} from './uploads/upload-records.ts';
import {
  isHeldEntry,
  sqlAdmitUpload,
  sqlApplyUploadEvent,
  sqlCountOpenUploads,
  sqlCountUploadsStartedBy,
  sqlDeletedDocumentAt,
  sqlDropParts,
  sqlDueAborts,
  sqlDueExpiries,
  sqlDueExpiriesStartedBy,
  sqlForgetParts,
  sqlHeldUploadsUnder,
  sqlInsertUpload,
  sqlLeasePart,
  sqlListUploadsStartedBy,
  sqlMarkUploadAssembled,
  sqlMoveUpload,
  sqlReadHeldUploads,
  sqlReadParts,
  sqlReadPrincipalDisplay,
  sqlReadStorageUsage,
  sqlReadUpload,
  sqlReadUploadByKey,
  sqlReadUploadByPartTokenHash,
  sqlRebindUpload,
  sqlReceivePart,
  sqlReclassifyUpload,
  sqlRecordPageImport,
  sqlReleaseAssembledObjectNotKept,
  sqlReleasePart,
  sqlRetireUploadKey,
  sqlSettleAssembledObject,
  sqlSettleObjectRelease,
  sqlSetUploadMultipart,
  sqlSetUploadPartToken,
  sqlSlideUploadExpiry,
  sqlStoredKeyForDigest,
  sqlStoredKeyReferenced,
  sqlStoredObjectRecorded,
  uploadExpiryEvent,
  uploadRowOf,
} from './uploads/upload-statements.ts';

const log = getLogger('sqlite-storage:registry');

export const RELEASED_STORED_OBJECT_GRACE_MS = 60 * 60 * 1000;

const SYMLINK_CREATE_SPAN_REFUSAL = {
  'invalid-path': 'invalid-name',
  'parent-not-found': 'not-found',
  'name-taken': 'name-taken',
  'reserved-path': 'reserved-path',
  'absolute-target': 'outside-brain',
  'outside-project': 'outside-brain',
  loop: 'symlink-loop',
  'into-own-ancestor': 'symlink-loop',
  'kind-mismatch': 'symlink-kind-mismatch',
} as const satisfies Record<SymlinkCreateRefusal, NonNullable<OperationAttributes['refusal']>>;

const EXEC_ENDED_BEFORE_REPLICA =
  'The exec commit ended before the replica applied its canonical write.';

export type MintResult = DocCreateResult;

interface LinkPosition {
  readonly folderId: string | null | undefined;
  readonly exactFolder: boolean;
  readonly exists: boolean;
}

interface CatalogFence {
  assertFenceTokenSync(executor: SyncLeaseQueryExecutor): undefined;
}

interface PlannedAncestors {
  readonly parentFolderId: string | null;
  readonly missingFolders: FolderRowInput[];
  readonly path: string;
  readonly clash: string | undefined;
}

type UploadAdmission =
  | { readonly kind: 'fits'; readonly upload: AdmittedUploadRecord }
  | Extract<UploadReserveResult, { kind: 'storage-limit-reached' | 'over-cap' | 'over-quota' }>;

export interface SqliteDocRegistryOptions {
  readonly db: BrainDb;
  readonly brainId: string;
  readonly brainName?: string;
  readonly maxDocBytes?: number;
  readonly fence?: CatalogFence;
  readonly observer?: CatalogObserver;
  readonly publicationReadiness?: boolean;
  readonly recordsAssetVersions?: boolean;
  readonly onAssetVersionRecorded?: AssetVersionRecorded;
  readonly deletedDocCleanup?: true;
  readonly trashLifetimeMs?: number;
  readonly workspaceStorage?: WorkspaceStorageGate;
  readonly storageQuota?: UploadQuota;
}

function sourceUpdateTo(document: Y.Doc, text: string, textOnly: boolean): Uint8Array | undefined {
  const updates: Uint8Array[] = [];
  const capture = (update: Uint8Array) => updates.push(update);
  const source = document.getText('source');
  document.on('update', capture);
  try {
    document.transact(() => {
      applyFastDiff(source, source.toString(), text);
      const fragment = document.getXmlFragment('default');
      if (textOnly && fragment.length > 0) fragment.delete(0, fragment.length);
    });
  } finally {
    document.off('update', capture);
  }
  if (source.toString() !== text)
    throw new Error('the document text does not hold the stored file bytes');
  return updates.length === 0 ? undefined : Y.mergeUpdates(updates);
}

interface PublicationToken {
  readonly names: ReadonlySet<DocumentPath>;
  readonly prefixes: readonly string[];
  state: 'armed' | 'unrepaired';
}

type PublicationScope = Pick<PublicationToken, 'names' | 'prefixes'>;

interface CatalogMutation<T, F> {
  readonly scope: PublicationScope | ((conn: BrainTransaction) => PublicationScope | undefined);
  readonly body: (conn: BrainTransaction) => Synchronous<T>;
  readonly refusal?: (error: unknown) => F | undefined;
  readonly applies?: (value: T) => boolean;
  readonly apply: (value: T) => unknown;
  readonly settled?: (value: T) => void;
}

type CatalogMutationResult<T, F> =
  | { readonly ok: true; readonly value: T }
  | { readonly ok: false; readonly refusal: F };

type TrashedRow = Extract<TrashRowState, { kind: 'trashed' }>;

class TrashRestoreRefused extends Error {
  readonly reason: TrashEntryRestoreRefusal;

  constructor(reason: TrashEntryRestoreRefusal) {
    super(`The trash restore was refused: ${reason}`);
    this.name = 'TrashRestoreRefused';
    this.reason = reason;
  }
}

interface TrashPlacement {
  readonly parentFolderId: string | null;
  readonly parentPath: string;
}

function isAssetSiblingViolation(err: unknown): boolean {
  return isUniqueViolationOn(err, ASSETS_SIBLING_UNIQUE_INDEX);
}

function publicationScopeOf(
  names: Iterable<DocumentPath>,
  prefixes: Iterable<string> = [],
): PublicationScope {
  return { names: new Set(names), prefixes: [...prefixes] };
}

function execPublicationScope(request: ExecCatalogRequest): PublicationScope {
  const names = [
    ...request.createdDocs,
    ...request.deletedDocs,
    ...request.renamedDocs.flatMap((entry) => [entry.from, entry.to]),
  ];
  const prefixes = [
    ...request.createdFolders,
    ...request.deletedFolders,
    ...(request.renamedFolders ?? []).flatMap((entry) => [entry.from, entry.to]),
  ];
  return publicationScopeOf(names, prefixes);
}

const TOMBSTONED_RESTORE_SUBTREE = `WITH RECURSIVE subtree(folder_id) AS (
  SELECT folder_id FROM folders WHERE folder_id = $1 AND brain_id = $2 AND deleted_at = $3
  UNION ALL
  SELECT f.folder_id FROM folders f JOIN subtree s ON f.parent_folder_id = s.folder_id
  WHERE f.brain_id = $2 AND f.deleted_at = $3
)`;

function folderSyncAssetContent(request: FolderSyncUploadPublication, executable: boolean) {
  return {
    executable,
    scanVerdict: NEW_ASSET_SCAN_VERDICT,
    sha256: request.digest.value,
    digestKind: storedDigestKind(request.digest),
    partSize: request.digest.kind === 'sha256_parts' ? request.digest.partSize : null,
    storedKey: request.storedKey,
    ext: request.ext,
    byteLength: request.byteLength,
    contentType: request.contentType,
  } as const;
}

function sameFolderSyncAssociation(
  stored: UploadFolderSyncAssociation | undefined,
  expected: UploadFolderSyncAssociation,
): boolean {
  return (
    stored !== undefined &&
    stored.bindingId === expected.bindingId &&
    stored.batchId === expected.batchId &&
    stored.operationId === expected.operationId
  );
}

function tombstoneTime(
  conn: BrainTransaction,
  table: 'docs' | 'folders' | 'assets',
  idColumn: 'doc_id' | 'folder_id' | 'asset_id',
  id: string,
): number {
  const deletedAt = conn.query<{ deleted_at: number | null }>(
    `SELECT deleted_at FROM ${table} WHERE ${idColumn} = $1`,
    [id],
  ).rows[0]?.deleted_at;
  if (deletedAt == null) throw new Error(`Deleted row has no tombstone time: ${id}`);
  return deletedAt;
}

function singleMutationOutcome(
  result: { readonly ok: true } | { readonly ok: false; readonly reason: string },
): { outcome: string; affected?: number } {
  return result.ok ? { outcome: 'ok', affected: 1 } : { outcome: result.reason };
}

function isDocSiblingViolation(err: unknown): boolean {
  return (
    isUniqueViolationOn(err, DOCS_SIBLING_UNIQUE_INDEX) ||
    isUniqueViolationOn(err, DOCS_SIBLING_FOLD_UNIQUE_INDEX)
  );
}

function isFolderSiblingViolation(err: unknown): boolean {
  return (
    isUniqueViolationOn(err, FOLDERS_SIBLING_UNIQUE_INDEX) ||
    isUniqueViolationOn(err, FOLDERS_SIBLING_FOLD_UNIQUE_INDEX)
  );
}

export class SqliteDocRegistry implements DocRegistry, AssetRecords, UploadRecords {
  readonly capabilities: DocRegistryCapabilities = { symlinkInodeAliasing: false };

  private readonly db: BrainDb;
  readonly brainId: string;
  private readonly fence: CatalogFence | undefined;
  private readonly maxDocBytes: number;
  private readonly observer: CatalogObserver;
  private readonly recordsAssetVersions: boolean;
  private readonly onAssetVersionRecorded: AssetVersionRecorded | undefined;
  private readonly deletedDocCleanup: true | undefined;
  private readonly trashLifetimeMs: number | null;
  private readonly workspaceStorage: WorkspaceStorageGate;
  private readonly storageQuota: UploadQuota | undefined;
  private replica = new NamespaceReplica();
  private replicaStale = false;
  private readonly readinessEnabled: boolean;
  private readonly publicationTokens = new Map<symbol, PublicationToken>();
  #locallyProjected = false;
  #admitted:
    | {
        readonly gen: number;
        readonly replica: NamespaceReplica;
        readonly names: readonly DocumentPath[];
      }
    | undefined;
  private gen = 0;
  private readonly changeListeners = new Set<() => void>();
  private mutationChain: Promise<unknown> = Promise.resolve();

  constructor(
    options: Pick<
      SqliteDocRegistryOptions,
      | 'db'
      | 'brainId'
      | 'fence'
      | 'observer'
      | 'maxDocBytes'
      | 'publicationReadiness'
      | 'recordsAssetVersions'
      | 'onAssetVersionRecorded'
      | 'deletedDocCleanup'
      | 'trashLifetimeMs'
      | 'workspaceStorage'
      | 'storageQuota'
    >,
  ) {
    this.db = options.db;
    this.maxDocBytes = options.maxDocBytes ?? DEFAULT_MAX_DOC_BYTES;
    this.brainId = options.brainId;
    this.fence = options.fence;
    this.observer = options.observer ?? {};
    this.readinessEnabled = options.publicationReadiness === true;
    this.recordsAssetVersions = options.recordsAssetVersions ?? false;
    this.onAssetVersionRecorded = options.onAssetVersionRecorded;
    this.deletedDocCleanup = options.deletedDocCleanup;
    this.trashLifetimeMs = options.trashLifetimeMs ?? null;
    this.workspaceStorage = options.workspaceStorage ?? UNLIMITED_WORKSPACE_STORAGE;
    this.storageQuota = options.storageQuota;
  }

  private trashLifetimeFor(request: { readonly permanent?: true }): number | null {
    return request.permanent === true ? null : this.trashLifetimeMs;
  }

  private trashEntryIdFor(
    request: { readonly permanent?: true },
    ref: TrashRowRef,
  ): { readonly trashEntryId?: string; readonly trashEntryExpiresAt?: number } {
    const lifetimeMs = this.trashLifetimeFor(request);
    return lifetimeMs === null
      ? {}
      : { trashEntryId: trashEntryId(ref), trashEntryExpiresAt: ref.deletedAt + lifetimeMs };
  }

  catalogTrash(): CatalogTrash | undefined {
    const lifetimeMs = this.trashLifetimeMs;
    if (lifetimeMs === null) return undefined;
    return {
      lifetimeMs,
      list: () => this.listTrash(),
      restore: (request) => this.restoreTrashEntry(request),
      deleteForGood: (request) => this.deleteTrashEntryForGood(request),
      empty: (request) => this.emptyTrash(request),
    };
  }

  private versionRecorded(version: RecordedAssetVersion | undefined): void {
    if (version !== undefined) this.onAssetVersionRecorded?.([version]);
  }

  resolvePath(path: string): ResolvePathResult {
    const candidate = path.startsWith('./') ? path.slice(2) : path;
    if (isSystemDoc(candidate)) return { ok: false, reason: 'system-doc' };
    const node = this.replica.resolveDoc(candidate);
    if (node) return { ok: true, id: node.id, path: this.docPath(node) };
    const linked = this.resolveLinkedPath(path);
    return linked === undefined ? { ok: false, reason: 'not-found' } : this.resolvePath(linked);
  }

  resolveLinkedPath(path: string): string | undefined {
    const resolution = resolveLinkPath(this.linkTree(), path);
    return resolution.kind === 'resolved' && resolution.viaLink ? resolution.path : undefined;
  }

  private docPath(node: ReplicaDocNode): DocumentPath {
    return storedDocumentPath(this.replica.pathOf(node));
  }

  pathForId(id: DocId): DocumentPath | undefined {
    const node = this.replica.docById(id);
    return node ? this.docPath(node) : undefined;
  }

  documentFacts(id: DocId): DocumentFacts | undefined {
    const node = this.replica.docById(id);
    if (!node) return undefined;
    return {
      path: this.docPath(node),
      executable: node.executable,
      ...(node.createdAt === undefined ? {} : { createdAt: node.createdAt }),
    };
  }

  idForPath(path: DocumentPath): DocId | undefined {
    return this.replica.resolveDoc(path)?.id;
  }

  stemHolder(path: string): DocId | undefined {
    const { parentPath, leaf } = splitPath(path);
    const parentFolderId =
      parentPath === '' ? null : this.replica.resolveFolder(parentPath)?.folderId;
    if (parentFolderId === undefined) return undefined;
    const stem = splitDocFileName(leaf).leaf;
    return this.replica
      .stemOccupants(parentFolderId, leaf)
      .find((node) => splitDocFileName(node.name).leaf === stem)?.id;
  }

  resolveDocSpelling(path: DocumentPath): DocumentPath | undefined {
    const node = this.replica.resolveDocSpelling(path);
    return node ? this.docPath(node) : undefined;
  }

  clashingSibling(path: string): string | undefined {
    const { parentPath, leaf } = splitPath(path);
    return this.clashAt(this.resolveOrPlanAncestors(parentPath), leaf);
  }

  lookupForLoad(path: DocumentPath): { readonly id: DocId; readonly epoch: string } | undefined {
    const node = this.replica.resolveDoc(path);
    return node ? { id: node.id, epoch: node.currentEpoch } : undefined;
  }

  async historyHolder(name: DocumentPath): Promise<HistoryDoc | undefined> {
    const held = await this.db.transaction(
      (conn) => sqlNameHolder(conn, this.brainId, name, this.db.now()),
      { mode: 'deferred' },
    );
    if (held === undefined) return undefined;
    const live = this.pathForId(held.docId);
    if (live !== undefined) {
      const lookup = this.lookupForLoad(live);
      return lookup && { ...lookup, name: live };
    }
    return held.deletedAs === undefined
      ? undefined
      : { id: held.docId, epoch: held.epoch, name: held.deletedAs };
  }

  async historyHolderById(id: DocId): Promise<HistoryDoc | undefined> {
    const live = this.pathForId(id);
    if (live !== undefined) {
      const lookup = this.lookupForLoad(live);
      return lookup && { ...lookup, name: live };
    }
    const held = await this.db.transaction(
      (conn) => sqlIdHolder(conn, this.brainId, id, this.db.now()),
      { mode: 'deferred' },
    );
    return held?.deletedAs === undefined
      ? undefined
      : { id: held.docId, epoch: held.epoch, name: held.deletedAs };
  }

  currentEpochForPath(path: DocumentPath): string | undefined {
    return this.replica.resolveDoc(path)?.currentEpoch;
  }

  list(): readonly DocumentPath[] {
    const paths: DocumentPath[] = [];
    for (const { node, path } of this.replica.walk()) {
      if (node.kind === 'doc') paths.push(storedDocumentPath(path));
    }
    return paths;
  }

  async foldUnheldNames(): Promise<void> {
    await this.db.transaction((conn) => {
      for (const [table, idColumn, entity] of [
        ['folders', 'folder_id', 'folder'],
        ['docs', 'doc_id', 'document'],
      ] as const) {
        const unheld = conn.query<{ id: string; name: string }>(
          `SELECT ${idColumn} AS id, name FROM ${table}
            WHERE brain_id = $1 AND deleted_at IS NULL AND name_fold IS NULL
            ORDER BY created_at, ${idColumn}`,
          [this.brainId],
        ).rows;
        for (const row of unheld) {
          conn.query(
            `UPDATE OR IGNORE ${table} SET name_fold = $1
              WHERE ${idColumn} = $2 AND brain_id = $3 AND name = $4 AND name_fold IS NULL`,
            [foldCatalogName(row.name), row.id, this.brainId, row.name],
          );
          conn.wrote(entity);
        }
      }
    });
  }

  async enumerate(): Promise<readonly DocumentPath[]> {
    return this.runExclusive(() => this.reloadReplica());
  }

  async admittedNames(): Promise<readonly DocumentPath[]> {
    return this.runExclusive(async () => {
      if (this.replicaStale) await this.reloadReplica();
      const cached = this.#admitted;
      if (cached?.gen === this.gen && cached.replica === this.replica) return cached.names;
      const names = Object.freeze(this.list());
      this.#admitted = { gen: this.gen, replica: this.replica, names };
      return names;
    });
  }

  published(name: DocumentPath): boolean {
    if (!this.readinessEnabled) return true;
    for (const token of this.publicationTokens.values()) {
      if (token.names.has(name)) return false;
      for (const prefix of token.prefixes)
        if (name === prefix || name.startsWith(`${prefix}/`)) return false;
    }
    return true;
  }

  private armPublication(scope: PublicationScope): symbol | undefined {
    if (!this.readinessEnabled) return undefined;
    if (scope.names.size === 0 && scope.prefixes.length === 0) return undefined;
    const key = Symbol('publication');
    this.publicationTokens.set(key, { ...scope, state: 'armed' });
    this.bump();
    return key;
  }

  private releasePublicationToken(key: symbol | undefined): void {
    if (key === undefined || !this.publicationTokens.has(key)) return;
    this.publicationTokens.delete(key);
    this.bump();
  }

  private async catalogMutation<T, F = never>(
    mutation: CatalogMutation<T, F>,
  ): Promise<CatalogMutationResult<T, F>> {
    const { scope, body } = mutation;
    let publication = typeof scope === 'function' ? undefined : this.armPublication(scope);
    let completed = false;
    let value: T;
    try {
      value = await this.withCatalogTransaction(
        (conn) => {
          if (typeof scope === 'function') {
            const armed = scope(conn);
            publication = armed === undefined ? undefined : this.armPublication(armed);
          }
          return body(conn);
        },
        () => {
          completed = true;
        },
      );
    } catch (err) {
      if (completed) {
        await this.retainUnknownPublication(publication, err);
        throw err;
      }
      this.releasePublicationToken(publication);
      const refused = mutation.refusal?.(err);
      if (refused !== undefined) return { ok: false, refusal: refused };
      throw err;
    }
    if (mutation.applies?.(value) === false) {
      this.releasePublicationToken(publication);
      return { ok: true, value };
    }
    if (publication === undefined) {
      try {
        const applied = mutation.apply(value);
        if (applied instanceof Promise) await applied;
      } catch (error) {
        this.markReplicaStale(error);
        throw error;
      }
    } else await this.appliedPublication(publication, () => mutation.apply(value));
    mutation.settled?.(value);
    return { ok: true, value };
  }

  private async retainUnknownPublication(key: symbol | undefined, error: unknown): Promise<void> {
    if (key === undefined || !this.publicationTokens.has(key)) return;
    this.markPublicationUnrepaired(key, error);
    try {
      await this.repairReplica();
    } catch (repairError) {
      log.warn(
        { brainId: this.brainId, err: repairError },
        'the namespace replica could not be rebuilt after an unknown catalog outcome, so the affected names stay unavailable until it is',
      );
    }
  }

  private markPublicationUnrepaired(key: symbol | undefined, error: unknown): void {
    const token = key === undefined ? undefined : this.publicationTokens.get(key);
    if (token === undefined) return;
    token.state = 'unrepaired';
    this.replicaStale = true;
    log.warn(
      { brainId: this.brainId, err: error },
      'the catalog committed, but the namespace replica did not apply it, so the affected names stay unavailable until it is rebuilt',
    );
  }

  private markReplicaStale(error: unknown): void {
    this.replicaStale = true;
    log.warn(
      { brainId: this.brainId, err: error },
      'a catalog change may have committed without reaching the namespace replica, so the replica is rebuilt from the catalog before it answers again',
    );
  }

  private releaseRepairedPublications(): boolean {
    if (![...this.publicationTokens.values()].some((token) => token.state === 'unrepaired')) {
      return false;
    }
    this.bump();
    for (const [key, token] of this.publicationTokens)
      if (token.state === 'unrepaired') this.publicationTokens.delete(key);
    return true;
  }

  private async appliedPublication<T>(
    key: symbol | undefined,
    apply: () => T | Promise<T>,
  ): Promise<T> {
    try {
      const applied = await apply();
      this.releasePublicationToken(key);
      return applied;
    } catch (error) {
      this.markPublicationUnrepaired(key, error);
      throw error;
    }
  }

  async #hasLocalProjectionBinding(): Promise<boolean> {
    const row = await this.db.drizzle
      .select({ bindingId: localProjectionBindings.bindingId })
      .from(localProjectionBindings)
      .where(eq(localProjectionBindings.brainId, this.brainId))
      .limit(1);
    return row.length > 0;
  }

  private async reloadReplica(): Promise<readonly DocumentPath[]> {
    const folderRows = await this.db.drizzle
      .select({
        folderId: folders.folderId,
        parentFolderId: folders.parentFolderId,
        name: folders.name,
        nameFold: folders.nameFold,
        createdAt: folders.createdAt,
      })
      .from(folders)
      .where(and(eq(folders.brainId, this.brainId), isNull(folders.deletedAt)));
    const docRows = await this.db.drizzle
      .select({
        docId: docs.docId,
        parentFolderId: docs.parentFolderId,
        name: docs.name,
        nameFold: docs.nameFold,
        currentEpoch: docs.currentEpoch,
        executable: docs.executable,
        createdAt: docs.createdAt,
      })
      .from(docs)
      .where(and(eq(docs.brainId, this.brainId), isNull(docs.deletedAt)));

    const assetRows = await this.db.drizzle
      .select({
        assetId: assets.assetId,
        parentFolderId: assets.parentFolderId,
        name: assets.name,
        nameFold: assets.nameFold,
        ext: assets.ext,
        sha256: assets.sha256,
        digestKind: assets.digestKind,
        partSize: assets.partSize,
        storedKey: assets.storedKey,
        byteLength: assets.byteLength,
        contentType: assets.contentType,
        executable: assets.executable,
        scanVerdict: assets.scanVerdict,
        createdAt: assets.createdAt,
        updatedAt: assets.updatedAt,
        contentModifiedAt: assets.contentModifiedAt,
      })
      .from(assets)
      .where(and(eq(assets.brainId, this.brainId), isNull(assets.deletedAt)));
    const heldUploads = await this.db.transaction((conn) => sqlReadHeldUploads(conn, this.brainId));
    const symlinkRows = await this.db.drizzle
      .select({
        symlinkId: symlinks.symlinkId,
        parentFolderId: symlinks.parentFolderId,
        name: symlinks.name,
        nameFold: symlinks.nameFold,
        target: symlinks.target,
        targetKind: symlinks.targetKind,
        createdAt: symlinks.createdAt,
      })
      .from(symlinks)
      .where(and(eq(symlinks.brainId, this.brainId), isNull(symlinks.deletedAt)));
    this.#locallyProjected = await this.#hasLocalProjectionBinding();
    const next = NamespaceReplica.fromRows(
      folderRows.map(({ nameFold, createdAt, ...row }) => ({
        ...row,
        createdAt: createdAt.getTime(),
        holdsFold: nameFold !== null,
      })),
      docRows.map((row) => ({
        id: parseDocId(row.docId),
        parentFolderId: row.parentFolderId,
        name: row.name,
        currentEpoch: row.currentEpoch,
        executable: row.executable,
        createdAt: row.createdAt.getTime(),
        holdsFold: row.nameFold !== null,
      })),
      assetRows.map(
        (row) =>
          ({
            ...row,
            createdAt: row.createdAt.getTime(),
            updatedAt: row.updatedAt.getTime(),
            contentModifiedAt: row.contentModifiedAt.getTime(),
          }) satisfies AssetRowInput,
      ),
      heldUploads.map(uploadRowOf),
      symlinkRows.map((row) => ({ ...row, createdAt: row.createdAt.getTime() })),
    );
    const before = this.listingSignature();
    this.replica = next;
    this.replicaStale = false;
    const repaired = this.releaseRepairedPublications();
    if (repaired || this.listingSignature() !== before) this.bump();
    return this.list();
  }

  private async repairReplica(): Promise<void> {
    if (!this.replicaStale) return;
    await this.reloadReplica();
  }

  private async rebuildStaleReplica(): Promise<void> {
    try {
      await this.repairReplica();
    } catch (err) {
      log.warn(
        { brainId: this.brainId, err },
        'rebuilding the namespace replica from the catalog failed, the next catalog command retries it',
      );
    }
  }

  folderGraph(): readonly FolderNode[] {
    return folderGraphOf(this.replica);
  }

  heldUploads(): readonly ReplicaUploadNode[] {
    return this.replica.heldUploads();
  }

  private listingSignature(): string {
    const graph = this.folderGraph().toSorted((a, b) => a.path.localeCompare(b.path));
    return JSON.stringify(graph);
  }

  getGeneration(): number {
    return this.gen;
  }

  onChange(listener: () => void): () => void {
    this.changeListeners.add(listener);
    return () => {
      this.changeListeners.delete(listener);
    };
  }

  catalogSnapshot(): readonly CatalogSnapshotEntry[] {
    return catalogSnapshotOf(this.replica);
  }

  recordedTimes(): RecordedTimes {
    return recordedTimesOf(this.replica);
  }

  private bump(): void {
    this.gen++;
    for (const listener of this.changeListeners) {
      try {
        listener();
      } catch (err) {
        log.warn(
          { error_kind: classifyOperationError(err) },
          'cloud registry change listener threw; notifying the rest',
        );
      }
    }
  }

  private runExclusive<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.mutationChain.then(fn, fn);
    this.mutationChain = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }

  private async withCatalogTransaction<T>(
    fn: (conn: BrainTransaction) => Synchronous<T>,
    onBodyCompleted?: () => void,
  ): Promise<T> {
    let bodyCompleted = false;
    try {
      return await this.fencedTransaction(
        (conn) => {
          const result = fn(conn);
          bodyCompleted = true;
          onBodyCompleted?.();
          return result;
        },
        (body) => alarmSchedulingTransaction(this.db, body),
      );
    } catch (error) {
      if (bodyCompleted) this.markReplicaStale(error);
      throw error;
    }
  }

  private applyCommitted(apply: () => void): void {
    try {
      apply();
    } catch (error) {
      this.markReplicaStale(error);
      throw error;
    }
  }

  private withUploadTransaction<T>(fn: (conn: BrainTransaction) => Synchronous<T>): Promise<T> {
    return this.fencedTransaction(fn, (body) => alarmSchedulingTransaction(this.db, body));
  }

  private async fencedTransaction<T>(
    fn: (conn: BrainTransaction) => Synchronous<T>,
    transact: (body: (conn: BrainTransaction) => Synchronous<T>) => Promise<T>,
  ): Promise<T> {
    try {
      return await transact((conn) => {
        this.fence?.assertFenceTokenSync(conn);
        const result = fn(conn);
        this.observer.settled?.(conn);
        return result;
      });
    } catch (err) {
      if (err instanceof FenceTokenChangedError) incrementCatalogMutationFenceRejected();
      throw err;
    }
  }

  async create(
    path: DocumentPath,
    attribution?: DocMutationAttribution,
    authority?: BrainActionAuthority,
  ): Promise<MintResult> {
    return this.withMutationSpan(
      'create',
      'doc',
      () => this.runExclusive(() => this.createExclusive(path, attribution, undefined, authority)),
      singleMutationOutcome,
    );
  }

  async createSeeded(
    path: DocumentPath,
    attribution: DocMutationAttribution,
    update: Uint8Array,
    authority?: BrainActionAuthority,
  ): Promise<MintResult> {
    const staged = new Y.Doc();
    try {
      Y.applyUpdate(staged, update);
      assertDocWithinLimit(staged, this.maxDocBytes);
    } finally {
      staged.destroy();
    }
    return this.withMutationSpan(
      'create',
      'doc',
      () => this.runExclusive(() => this.createExclusive(path, attribution, update, authority)),
      singleMutationOutcome,
    );
  }

  private storedPath(requested: DocumentPath): DocumentPath {
    return storedDocumentPath(storedDocFileName(requested, this.#locallyProjected));
  }

  private async createExclusive(
    requested: DocumentPath,
    attribution: DocMutationAttribution | undefined,
    update?: Uint8Array,
    authority?: BrainActionAuthority,
  ): Promise<MintResult> {
    const path = this.storedPath(requested);
    if (!validateDestinationPath(path).ok) return { ok: false, reason: 'invalid-name' };
    if (isReservedPath(path)) return { ok: false, reason: 'reserved-name' };
    if (isSecretPath(path)) return { ok: false, reason: 'secret-path' };
    const { parentPath, leaf } = splitPath(path);
    const ancestors = this.resolveOrPlanAncestors(parentPath);
    const { parentFolderId, missingFolders } = ancestors;
    if (this.replica.resolveDoc(path)) return { ok: false, reason: 'duplicate' };
    if (this.stemSiblingAt(ancestors, leaf)) return { ok: false, reason: 'name-collision' };
    const clashesWith = this.clashAt(ancestors, leaf) ?? this.docTwinAt(ancestors, leaf);
    if (clashesWith !== undefined) return { ok: false, reason: 'case-clash', clashesWith };
    if (this.newFolderLandsOnFile(missingFolders)) return { ok: false, reason: 'parent-collision' };
    if (
      this.fileHolds(parentFolderId, leaf) ||
      this.replica.folderChild(parentFolderId, leaf) !== undefined
    )
      return { ok: false, reason: 'asset-collision' };

    const id = parseDocId(generateResourceId('document'));
    const currentEpoch = randomUUID();
    const createdAt = this.db.now();
    const mutation = await this.catalogMutation({
      scope: publicationScopeOf([path]),
      body: (conn) => {
        assertBrainMutationAuthority(authority);
        this.db.capacity.assertGrowthAllowed('doc-create');
        assertWorkspaceAdmits(this.workspaceStorage, 'createDocuments');
        insertFolderRows(this.catalog, conn, missingFolders);
        sqlCreateDoc(this.catalog, conn, {
          id,
          currentEpoch,
          parentFolderId,
          leaf,
          path,
          createdAt,
          attribution,
        });
        if (update && attribution) {
          const seq = appendLogUpdate(conn, {
            docId: id,
            epoch: currentEpoch,
            bytes: update,
            principal: attribution.onBehalfOf ?? attribution.actor,
            session: attribution.session,
            ...(attribution.writer === undefined ? {} : { writer: attribution.writer }),
            brainId: this.brainId,
            actorTimestamp: this.db.now(),
            summary: attribution.summary,
          });
          HeadMirrorProjection.enqueue(conn, id, currentEpoch, seq, this.db.now());
        }
      },
      refusal: (err) =>
        isDocSiblingViolation(err) ? ({ ok: false, reason: 'duplicate' } as const) : undefined,
      apply: () => {
        for (const folder of missingFolders) this.replica.addFolder(folder);
        this.replica.addDoc({
          id,
          parentFolderId,
          name: leaf,
          currentEpoch,
          createdAt,
        });
      },
      settled: () => this.bump(),
    });
    if (!mutation.ok) return mutation.refusal;
    return { ok: true, id, path };
  }

  async setExecutable(request: DocExecutableRequest): Promise<DocExecutableResult> {
    return this.withMutationSpan(
      'mode',
      'doc',
      () => this.runExclusive(() => this.setExecutableExclusive(request)),
      (result) => ({ outcome: result.ok ? (result.changed ? 'ok' : 'unchanged') : result.reason }),
    );
  }

  private async setExecutableExclusive(
    request: DocExecutableRequest,
  ): Promise<DocExecutableResult> {
    const node = this.replica.resolveDoc(request.name);
    if (!node) return { ok: false, reason: 'not-found' };
    if (node.executable === request.executable) {
      assertBrainMutationAuthority(request.authority);
      return { ok: true, name: this.docPath(node), changed: false };
    }
    await this.withCatalogTransaction((conn) => {
      assertBrainMutationAuthority(request.authority);
      // oxlint-disable-next-line ok/no-unchecked-executable-bit-write -- setExecutable takes the bit only with a bound folder identity in its request
      sqlSetDocExecutable(this.catalog, conn, node.id, request.executable);
    });
    this.applyCommitted(() => this.replica.setDocExecutable(node.id, request.executable));
    this.bump();
    return { ok: true, name: this.docPath(node), changed: true };
  }

  async swapAssetForDocument(request: AssetDocumentSwapRequest): Promise<AssetDocumentSwapResult> {
    return this.withMutationSpan(
      'swap',
      'doc',
      () => this.runExclusive(() => this.swapAssetExclusive(request)),
      (result) => ({ outcome: result.ok ? result.state : result.reason }),
    );
  }

  async restoreTrashEntry(request: TrashEntryRestoreRequest): Promise<TrashEntryRestoreResult> {
    const ref = parseTrashEntryId(request.entryId);
    if (ref === undefined) return { ok: false, reason: 'not-found' };
    return this.withMutationSpan(
      'restore',
      ref.kind === 'folder' ? 'subtree' : 'doc',
      () => this.runExclusive(() => this.restoreTrashEntryExclusive(ref, request)),
      (result) =>
        result.ok
          ? { outcome: result.state, affected: result.restoredDocs.length }
          : { outcome: result.reason },
    );
  }

  private async restoreTrashEntryExclusive(
    ref: TrashRowRef,
    request: TrashEntryRestoreRequest,
  ): Promise<TrashEntryRestoreResult> {
    const read = await this.db.transaction(
      (conn) => {
        const state = sqlTrashRowState(this.catalog, conn, ref, this.db.now());
        switch (state.kind) {
          case 'trashed':
            return {
              kind: 'trashed',
              state,
              ancestors: sqlDeletedAncestors(this.catalog, conn, state.parentFolderId),
            } as const;
          case 'live':
            return {
              kind: 'live',
              path: state.path,
              entry: sqlLiveEntryOf(this.catalog, conn, ref, state.path, this.trashLifetimeMs ?? 0),
            } as const;
          default:
            return state;
        }
      },
      { mode: 'deferred' },
    );
    if (read.kind === 'missing') return { ok: false, reason: 'not-found' };
    if (read.kind === 'stale') return { ok: false, reason: 'stale' };
    if (read.kind === 'live')
      return {
        ok: true,
        state: 'already-live',
        restoredPath: read.path,
        entry: read.entry,
        restoredDocs:
          ref.kind === 'doc'
            ? [{ id: parseDocId(ref.id), path: storedDocumentPath(read.path) }]
            : [],
      };
    const { state } = read;
    const placement = this.planTrashPlacement(read.ancestors);
    if (ref.kind === 'asset') return this.restoreTrashedAsset(ref, state, placement, request);
    if (ref.kind === 'doc') return this.restoreTrashedDoc(ref, state, placement, request);
    return this.restoreTrashedFolder(ref, state, placement, request);
  }

  private planTrashPlacement(ancestors: {
    readonly liveAncestorId: string | null;
    readonly deleted: readonly DeletedAncestor[];
  }): TrashPlacement {
    let parentFolderId = ancestors.liveAncestorId;
    let parentPath = this.folderPathOf(parentFolderId);
    for (const folder of ancestors.deleted) {
      const live =
        this.replica.folderOccupants(parentFolderId, folder.name)[0] ??
        this.linkedFolder(joinFolderPath(parentPath, folder.name));
      if (live === undefined) break;
      parentFolderId = live.folderId;
      parentPath = this.replica.pathOf(live);
    }
    return { parentFolderId, parentPath };
  }

  private linkedFolder(path: string): ReplicaFolderNode | undefined {
    const target = this.resolveLinkedPath(path);
    return target === undefined ? undefined : this.replica.resolveFolder(target);
  }

  private restoredDocsOf(docIds: readonly DocId[]): DocDeleteEntry[] {
    const restored: DocDeleteEntry[] = [];
    for (const id of docIds) {
      const node = this.replica.docById(id);
      if (node) restored.push({ id, path: this.docPath(node) });
    }
    return restored.sort((a, b) => a.path.localeCompare(b.path));
  }

  private refuseSecretPathsUnder(conn: BrainTransaction, folderId: string, path: string): void {
    if (
      sqlLiveFilePathsUnder(this.catalog, conn, { folderId, path }).some((file) =>
        movesIntoSecretPath(file, file),
      )
    )
      throw new TrashRestoreRefused('secret-path');
  }

  private freeFolderName(parentFolderId: string | null, name: string): string | undefined {
    const occupied = this.replica.occupiedFolds(parentFolderId, foldAssetName);
    const candidates = [
      name,
      ...Array.from({ length: ASSET_COLLISION_SUFFIX_LIMIT }, (_unused, n) => `${name}-${n + 1}`),
    ];
    return candidates.find(
      (candidate) =>
        isStorableAssetName(candidate) &&
        !occupied.has(foldAssetName(candidate)) &&
        this.replica.folderOccupants(parentFolderId, candidate).length === 0,
    );
  }

  private async restoreTrashedFolder(
    ref: TrashRowRef,
    state: TrashedRow,
    placement: TrashPlacement,
    request: TrashEntryRestoreRequest,
  ): Promise<TrashEntryRestoreResult> {
    const skillFolder = locateServedSkillPath(`${state.entry.path}/SKILL.md`)?.rel === 'SKILL.md';
    const freeName = this.freeFolderName(placement.parentFolderId, state.name);
    const name = skillFolder && freeName !== state.name ? undefined : freeName;
    if (name === undefined) return { ok: false, reason: 'name-taken' };
    const restoredPath = joinFolderPath(placement.parentPath, name);
    const tombstone = { scope: 'subtree', folderId: ref.id, deletedAt: ref.deletedAt } as const;
    const mutation = await this.catalogMutation({
      scope: publicationScopeOf([], [restoredPath]),
      body: (conn) => {
        assertBrainMutationAuthority(request.authority);
        if (placement.parentFolderId !== state.parentFolderId)
          sqlMoveTombstone(this.catalog, conn, {
            table: 'folders',
            id: ref.id,
            deletedAt: ref.deletedAt,
            parentFolderId: placement.parentFolderId,
          });
        if (name !== state.name)
          sqlRenameTrashedFolder(this.catalog, conn, {
            folderId: ref.id,
            deletedAt: ref.deletedAt,
            name,
          });
        const restored = sqlRestoreTombstone(
          this.catalog,
          conn,
          tombstone,
          restoredPath,
          request.attribution,
          () => this.restoreClashes(conn, tombstone),
        );
        if (!restored.ok)
          throw new TrashRestoreRefused(restored.reason === 'stale' ? 'stale' : 'not-found');
        this.refuseSecretPathsUnder(conn, ref.id, restoredPath);
        return restored;
      },
      refusal: (err) => {
        if (err instanceof TrashRestoreRefused) return { ok: false, reason: err.reason } as const;
        if (
          err instanceof RestoreNameTakenError ||
          isDocSiblingViolation(err) ||
          isFolderSiblingViolation(err)
        )
          return { ok: false, reason: 'name-taken' } as const;
        if (isDocCleanupRestoreViolation(err)) return { ok: false, reason: 'not-found' } as const;
        return undefined;
      },
      apply: () => this.reloadReplica(),
    });
    if (!mutation.ok) return mutation.refusal;
    return {
      ok: true,
      state: 'restored',
      restoredPath,
      entry: state.entry,
      restoredDocs: this.restoredDocsOf(mutation.value.docIds),
    };
  }

  private async restoreTrashedAsset(
    ref: TrashRowRef,
    state: TrashedRow,
    placement: TrashPlacement,
    request: TrashEntryRestoreRequest,
  ): Promise<TrashEntryRestoreResult> {
    const resolved = this.resolveAssetNameIn(
      { filename: state.name, now: new Date(this.db.now()) },
      placement.parentFolderId,
    );
    if (!resolved.ok) return { ok: false, reason: 'name-taken' };
    const restoredPath = joinFolderPath(placement.parentPath, resolved.name);
    if (movesIntoSecretPath(state.entry.path, restoredPath))
      return { ok: false, reason: 'secret-path' };
    const tombstone = { scope: 'asset', assetId: ref.id, deletedAt: ref.deletedAt } as const;
    const mutation = await this.catalogMutation({
      scope: publicationScopeOf([]),
      body: (conn) => {
        assertBrainMutationAuthority(request.authority);
        if (placement.parentFolderId !== state.parentFolderId)
          sqlMoveTombstone(this.catalog, conn, {
            table: 'assets',
            id: ref.id,
            deletedAt: ref.deletedAt,
            parentFolderId: placement.parentFolderId,
          });
        const restored = sqlRestoreAsset(this.catalog, conn, {
          tombstone,
          parentFolderId: placement.parentFolderId,
          name: resolved.name,
          nameFold: resolved.fold,
          path: restoredPath,
          attribution: request.attribution,
        });
        return this.recordsAssetVersions ? appendRevivedAssetVersion(conn, restored) : undefined;
      },
      refusal: (err) => {
        if (isAssetSiblingViolation(err)) return { ok: false, reason: 'name-taken' } as const;
        if (err instanceof RestoreArchivedError) return { ok: false, reason: 'not-found' } as const;
        return undefined;
      },
      apply: () => this.reloadReplica(),
      settled: (recorded) => this.versionRecorded(recorded),
    });
    if (!mutation.ok) return mutation.refusal;
    return { ok: true, state: 'restored', restoredPath, entry: state.entry, restoredDocs: [] };
  }

  private freePageLeaf(parentFolderId: string | null, filename: string): string | undefined {
    const occupied = this.replica.occupiedFolds(parentFolderId, foldAssetName);
    for (const candidate of assetCollisionCandidates(filename)) {
      if (!isStorableAssetName(candidate) || occupied.has(foldAssetName(candidate))) continue;
      if (this.replica.stemOccupants(parentFolderId, candidate).length === 0) return candidate;
    }
    return undefined;
  }

  private async restoreTrashedDoc(
    ref: TrashRowRef,
    state: TrashedRow,
    placement: TrashPlacement,
    request: TrashEntryRestoreRequest,
  ): Promise<TrashEntryRestoreResult> {
    const id = parseDocId(ref.id);
    const leaf = this.freePageLeaf(placement.parentFolderId, splitPath(state.entry.path).leaf);
    if (leaf === undefined) return { ok: false, reason: 'name-taken' };
    const path = storedDocumentPath(joinFolderPath(placement.parentPath, leaf));
    if (movesIntoSecretPath(state.entry.path, path)) return { ok: false, reason: 'secret-path' };
    const mutation = await this.catalogMutation({
      scope: publicationScopeOf([path]),
      body: (conn) => {
        assertBrainMutationAuthority(request.authority);
        const deleted = sqlDeletedDoc(this.catalog, conn, id);
        if (deleted === undefined || deleted.deletedAt !== ref.deletedAt) return false;
        if (sqlDocRestoreRefusedAsArchived(this.catalog, conn, deleted)) return false;
        sqlReviveDocAt(this.catalog, conn, deleted, {
          parentFolderId: placement.parentFolderId,
          leaf,
          path,
          attribution: request.attribution,
        });
        return true;
      },
      refusal: (err) => {
        if (isDocSiblingViolation(err)) return { ok: false, reason: 'name-taken' } as const;
        if (isDocCleanupRestoreViolation(err)) return { ok: false, reason: 'not-found' } as const;
        return undefined;
      },
      applies: (revived) => revived,
      apply: () => this.reloadReplica(),
    });
    if (!mutation.ok) return mutation.refusal;
    if (!mutation.value) return { ok: false, reason: 'not-found' };
    return {
      ok: true,
      state: 'restored',
      restoredPath: path,
      entry: state.entry,
      restoredDocs: [{ id, path }],
    };
  }

  async deleteTrashEntryForGood(request: TrashEntryDeleteRequest): Promise<TrashEntryDeleteResult> {
    const ref = parseTrashEntryId(request.entryId);
    if (ref === undefined) return { ok: false, reason: 'not-found' };
    return this.withMutationSpan(
      'delete-for-good',
      ref.kind === 'folder' ? 'subtree' : 'doc',
      () =>
        this.runExclusive(() =>
          this.withCatalogTransaction((conn): TrashEntryDeleteResult => {
            assertBrainMutationAuthority(request.authority);
            const now = this.db.now();
            const found = sqlTrashEntryForDelete(this.catalog, conn, ref, now);
            if (found.kind === 'missing') return { ok: false, reason: 'not-found' };
            if (found.kind === 'stale') return { ok: false, reason: 'stale' };
            if (found.expired) return { ok: true, state: 'already-deleted', entry: found.entry };
            sqlDeleteTrashEntryForGood(this.catalog, conn, ref, now);
            return { ok: true, state: 'deleted', entry: found.entry };
          }),
        ),
      (result) => ({ outcome: result.ok ? result.state : result.reason }),
    );
  }

  async emptyTrash(request: TrashEmptyRequest): Promise<TrashEmptyOutcome> {
    return this.withMutationSpan(
      'empty-trash',
      'subtree',
      () =>
        this.runExclusive(() =>
          this.withCatalogTransaction((conn) => {
            assertBrainMutationAuthority(request.authority);
            return { removed: sqlEmptyTrash(this.catalog, conn, this.db.now()) };
          }),
        ),
      (result) => ({ outcome: 'ok', affected: result.removed }),
    );
  }

  listTrash(): Promise<TrashEntry[]> {
    return this.db.transaction((conn) => sqlListTrashEntries(this.catalog, conn, this.db.now()), {
      mode: 'deferred',
    });
  }

  catalogEventsOfSession(session: string): Promise<readonly CatalogSessionEvent[]> {
    return this.db.transaction((conn) => sqlCatalogEventsOfSession(this.catalog, conn, session), {
      mode: 'deferred',
    });
  }

  private async swapAssetExclusive(
    request: AssetDocumentSwapRequest,
  ): Promise<AssetDocumentSwapResult> {
    const asset = this.liveAssetAt(request.path);
    if (asset === undefined) return { ok: false, reason: 'not-found' };
    if (assetEtagOf(asset) !== request.expectedEtag) return { ok: false, reason: 'changed' };
    const path = storedDocumentPath(this.replica.pathOf(asset));
    const target = {
      parentFolderId: asset.parentFolderId,
      leaf: asset.name,
      path,
      attribution: request.attribution,
    };
    if (textFileYieldsToPageSibling(path, (pagePath) => this.livePageAt(pagePath)))
      return { ok: false, reason: 'page-sibling' };
    if (this.replica.stemOccupants(target.parentFolderId, target.leaf).length > 0)
      return { ok: false, reason: 'occupied' };
    let swapped: Awaited<ReturnType<typeof this.swapInTransaction>>;
    try {
      swapped = await this.withCatalogTransaction((conn) =>
        this.swapInTransaction(conn, request, asset, target),
      );
    } catch (err) {
      if (isDocSiblingViolation(err)) return { ok: false, reason: 'occupied' };
      if (isDocCleanupRestoreViolation(err)) return { ok: false, reason: 'not-restorable' };
      throw err;
    }
    if (swapped === 'not-restorable') return { ok: false, reason: 'not-restorable' };
    this.applyCommitted(() => {
      this.replica.removeAsset(asset.assetId);
      this.replica.addDoc({
        id: swapped.id,
        parentFolderId: target.parentFolderId,
        name: target.leaf,
        currentEpoch: swapped.currentEpoch,
        createdAt: swapped.createdAt,
      });
    });
    this.bump();
    return { ok: true, id: swapped.id, path, state: swapped.state };
  }

  private swapInTransaction(
    conn: BrainTransaction,
    request: AssetDocumentSwapRequest,
    asset: ReplicaAssetNode,
    target: Parameters<typeof sqlReviveDocAt>[3],
  ):
    | 'not-restorable'
    | {
        readonly state: 'restored' | 'created';
        readonly id: DocId;
        readonly currentEpoch: string;
        readonly createdAt: number;
      } {
    assertBrainMutationAuthority(request.authority);
    this.db.capacity.assertGrowthAllowed('doc-create');
    const deleted =
      request.restores === undefined
        ? undefined
        : sqlDeletedDoc(this.catalog, conn, request.restores);
    if (request.restores !== undefined && deleted === undefined) return 'not-restorable';
    if (deleted !== undefined && sqlDocRestoreRefusedAsArchived(this.catalog, conn, deleted))
      return 'not-restorable';
    if (
      deleted !== undefined &&
      this.db.rebuildGuard?.check({
        caller: 'migration-restore',
        docId: deleted.id,
        epoch: deleted.currentEpoch,
      }) !== undefined
    )
      return 'not-restorable';
    const content = new Y.Doc();
    try {
      if (
        deleted !== undefined &&
        !replayContiguousInTransaction(conn, content, deleted.id, deleted.currentEpoch).ok
      )
        return 'not-restorable';
      sqlDeleteAsset(this.catalog, conn, asset.assetId, this.db.now(), null);
      insertCatalogEvent(this.catalog, conn, {
        docId: null,
        folderId: null,
        assetId: asset.assetId,
        op: 'delete',
        fromName: this.replica.pathOf(asset),
        toName: null,
        attribution: request.attribution,
      });
      const id = deleted?.id ?? parseDocId(generateResourceId('document'));
      const currentEpoch = deleted?.currentEpoch ?? randomUUID();
      const createdAt = deleted?.createdAt ?? this.db.now();
      if (deleted === undefined)
        sqlCreateDoc(this.catalog, conn, { id, currentEpoch, createdAt, ...target });
      else sqlReviveDocAt(this.catalog, conn, deleted, target);
      const update = sourceUpdateTo(content, request.text, docFileSuffix(target.leaf) === '');
      assertDocWithinLimit(content, this.maxDocBytes);
      if (update !== undefined) {
        const { attribution } = request;
        const seq = appendLogUpdate(conn, {
          docId: id,
          epoch: currentEpoch,
          bytes: update,
          principal: attribution.onBehalfOf ?? attribution.actor,
          session: attribution.session,
          ...(attribution.writer === undefined ? {} : { writer: attribution.writer }),
          brainId: this.brainId,
          actorTimestamp: this.db.now(),
          summary: attribution.summary,
        });
        HeadMirrorProjection.enqueue(conn, id, currentEpoch, seq, this.db.now());
      }
      return {
        state: deleted === undefined ? 'created' : 'restored',
        id,
        currentEpoch,
        createdAt,
      };
    } finally {
      content.destroy();
    }
  }

  private livePageAt(pagePath: string): boolean {
    return this.replica.resolveDoc(pagePath) !== undefined;
  }

  async createFolder(request: DocFolderCreateRequest): Promise<DocFolderCreateResult> {
    return this.withMutationSpan(
      'create',
      'subtree',
      () => this.runExclusive(() => this.createFolderExclusive(request)),
      singleMutationOutcome,
    );
  }

  private async createFolderExclusive(
    request: DocFolderCreateRequest,
  ): Promise<DocFolderCreateResult> {
    if (!validateDestinationPath(request.path, 'folder').ok)
      return { ok: false, reason: 'invalid-name' };
    if (isReservedPath(request.path)) return { ok: false, reason: 'reserved-name' };
    if (pathHasSecretBearingDirSegment(request.path)) return { ok: false, reason: 'secret-path' };
    if (this.replica.resolveFolder(request.path)) return { ok: false, reason: 'duplicate' };

    const { missingFolders, clash } = this.resolveOrPlanAncestors(request.path);
    if (clash !== undefined) return { ok: false, reason: 'case-clash', clashesWith: clash };
    const target = missingFolders.at(-1);
    if (!target) throw new Error('folder create planned no rows for an unresolved path');
    if (this.landsOnFile(target.parentFolderId, missingFolders, target.name))
      return { ok: false, reason: 'asset-collision' };
    try {
      await this.withCatalogTransaction((conn) => {
        assertBrainMutationAuthority(request.authority);
        this.db.capacity.assertGrowthAllowed('doc-create');
        insertFolderRows(this.catalog, conn, missingFolders);
        insertCatalogEvent(this.catalog, conn, {
          docId: null,
          folderId: target.folderId,
          op: 'create',
          fromName: null,
          toName: request.path,
          attribution: request.attribution,
        });
      });
    } catch (err) {
      if (isFolderSiblingViolation(err)) {
        return { ok: false, reason: 'duplicate' };
      }
      throw err;
    }
    this.applyCommitted(() => {
      for (const folder of missingFolders) this.replica.addFolder(folder);
    });
    this.bump();
    return { ok: true };
  }

  async rename(request: DocRenameRequest): Promise<DocRenameResult> {
    return this.withMutationSpan(
      'rename',
      request.scope,
      () => this.runExclusive(() => this.renameExclusive(request)),
      (result) =>
        result.ok ? { outcome: 'ok', affected: result.renamed.length } : { outcome: result.reason },
    );
  }

  private async renameExclusive(request: DocRenameRequest): Promise<DocRenameResult> {
    if (!validateDestinationPath(request.to, request.scope === 'doc' ? 'file' : 'folder').ok)
      return { ok: false, reason: 'invalid-name' };
    if (request.scope === 'doc') return this.renameDocExclusive(request);
    if (isReservedPath(request.from) || isReservedPath(request.to))
      return { ok: false, reason: 'reserved-name' };
    const result = await this.renameSubtreeExclusive(request);
    if (result.ok && request.captureMovedFolder) await request.captureMovedFolder(request.from);
    return result;
  }

  checkDocumentRename(from: DocumentPath, to: DocumentPath, replaceableSibling?: string) {
    const plan = this.planDocumentRename(from, to);
    if (!plan.ok) {
      if (
        plan.reason !== 'duplicate' ||
        replaceableSibling === undefined ||
        this.replica.resolveDoc(to) ||
        !this.replica.resolveDoc(storedDocumentPath(replaceableSibling))
      )
        return plan;
    } else if (plan.unchanged) return undefined;
    return this.db.capacity.admitsGrowth(0) ? undefined : ('storage-full' as const);
  }

  private planDocumentRename(
    from: DocumentPath,
    requested: DocumentPath,
    expectedId?: string,
  ):
    | Extract<DocRenameResult, { ok: false }>
    | {
        ok: true;
        source: ReplicaDocNode;
        to: DocumentPath;
        leaf: string;
        ancestors: PlannedAncestors;
        unchanged: boolean;
      } {
    if (isReservedPath(from) || isReservedPath(requested))
      return { ok: false, reason: 'reserved-name' };
    const source = this.replica.resolveDoc(from);
    if (!source || !occupiedBy(source.id, expectedId)) return { ok: false, reason: 'not-found' };
    const to = this.storedPath(requested);
    if (to !== requested && !validateDestinationPath(to).ok)
      return { ok: false, reason: 'invalid-name' };
    const { parentPath, leaf } = splitPath(to);
    const ancestors = this.resolveOrPlanAncestors(parentPath);
    const { parentFolderId, missingFolders } = ancestors;
    const exactOccupant = this.replica.resolveDoc(to);
    if ((exactOccupant && exactOccupant !== source) || this.stemSiblingAt(ancestors, leaf, source))
      return { ok: false, reason: 'duplicate' };

    if (movesIntoSecretPath(from, to)) return { ok: false, reason: 'secret-path' };
    const unchanged = foldCatalogName(from) === foldCatalogName(to);
    if (!unchanged) {
      const clashesWith =
        this.clashAt(ancestors, leaf, source.id) ?? this.docTwinAt(ancestors, leaf, source);
      if (clashesWith !== undefined) return { ok: false, reason: 'case-clash', clashesWith };
      if (this.landsOnFile(parentFolderId, missingFolders, leaf))
        return { ok: false, reason: 'asset-collision' };
    }
    return { ok: true, source, to, leaf, ancestors, unchanged };
  }

  private async renameDocExclusive(
    request: Extract<DocRenameRequest, { scope: 'doc' }>,
  ): Promise<DocRenameResult> {
    const plan = this.planDocumentRename(request.from, request.to, request.expectedId);
    if (!plan.ok) return plan;
    if (plan.unchanged) {
      assertBrainMutationAuthority(request.authority);
      if (request.documentCondition) await request.documentCondition.assertCurrent();
      return { ok: true, renamed: [] };
    }
    const {
      source,
      to,
      leaf,
      ancestors: { parentFolderId, missingFolders },
    } = plan;
    if (request.documentCondition) {
      this.db.capacity.assertGrowthAllowed('doc-rename');
      await request.documentCondition.assertCurrent();
    }
    const mutation = await this.catalogMutation({
      scope: publicationScopeOf([request.from, to]),
      body: (conn) => {
        assertBrainMutationAuthority(request.authority);
        this.db.capacity.assertGrowthAllowed('doc-rename');
        insertFolderRows(this.catalog, conn, missingFolders);
        const renamedEpoch = sqlRenameDoc(this.catalog, conn, source.id, {
          ...(request.documentCondition && {
            assertContent: request.documentCondition.assertContent,
          }),
          parentFolderId,
          leaf,
          from: request.from,
          to,
          attribution: request.attribution,
        });
        sqlRewriteCommentFileLinks(this.catalog, conn, commentLinkRenames([[request.from, to]]));
        return renamedEpoch;
      },
      refusal: (err) =>
        isDocSiblingViolation(err) ? ({ ok: false, reason: 'duplicate' } as const) : undefined,
      apply: () => {
        for (const folder of missingFolders) this.replica.addFolder(folder);
        this.replica.moveNode(source.id, { parentFolderId, name: leaf });
      },
      settled: () => this.bump(),
    });
    if (!mutation.ok) return mutation.refusal;
    return {
      ok: true,
      renamed: [{ id: source.id, from: request.from, to, epoch: mutation.value }],
    };
  }

  private async renameSubtreeExclusive(
    request: Extract<DocRenameRequest, { scope: 'subtree' }>,
  ): Promise<DocRenameResult> {
    const source = this.replica.resolveFolder(request.from);
    if (!source || !occupiedBy(source.folderId, request.expectedId))
      return { ok: false, reason: 'not-found' };
    const exactOccupant = this.replica.resolveFolder(request.to);
    if (exactOccupant && exactOccupant !== source) return { ok: false, reason: 'duplicate' };

    if (foldCatalogName(request.from) === foldCatalogName(request.to)) {
      assertBrainMutationAuthority(request.authority);
      request.assertFolder?.();
      return { ok: true, renamed: [] };
    }

    const { parentPath, leaf } = splitPath(request.to);
    if (parentPath === request.from || parentPath.startsWith(`${request.from}/`)) {
      return { ok: false, reason: 'into-own-subtree' };
    }
    if (
      pathHasSecretBearingDirSegment(request.to) ||
      this.replica
        .filePathsUnder(source.folderId)
        .some((relPath) =>
          movesIntoSecretPath(`${request.from}/${relPath}`, `${request.to}/${relPath}`),
        )
    )
      return { ok: false, reason: 'secret-path' };

    const ancestors = this.resolveOrPlanAncestors(parentPath);
    const { parentFolderId, missingFolders } = ancestors;
    const clashesWith = this.clashAt(ancestors, leaf, source.folderId);
    if (clashesWith !== undefined) return { ok: false, reason: 'case-clash', clashesWith };
    if (this.landsOnFile(parentFolderId, missingFolders, leaf))
      return { ok: false, reason: 'asset-collision' };
    let childRows: Array<{ doc_id: string; current_epoch: string; rel_path: string }> = [];
    const mutation = await this.catalogMutation({
      scope: publicationScopeOf([], [request.from, request.to]),
      body: (conn) => {
        assertBrainMutationAuthority(request.authority);
        this.db.capacity.assertGrowthAllowed('doc-rename');
        request.assertFolder?.();
        insertFolderRows(this.catalog, conn, missingFolders);
        sqlRenameFolder(this.catalog, conn, {
          folderId: source.folderId,
          parentFolderId,
          name: leaf,
          timestamp: this.db.now(),
        });
        const children = conn.query<{ doc_id: string; current_epoch: string; rel_path: string }>(
          `WITH RECURSIVE subtree AS (
             SELECT folder_id, '' AS rel_path
               FROM folders
              WHERE folder_id = $1 AND brain_id = $2 AND deleted_at IS NULL
             UNION ALL
             SELECT f.folder_id,
                    CASE WHEN s.rel_path = '' THEN f.name
                         ELSE s.rel_path || '/' || f.name END
               FROM folders f
               JOIN subtree s ON f.parent_folder_id = s.folder_id
              WHERE f.brain_id = $2 AND f.deleted_at IS NULL
           )
           SELECT d.doc_id, d.current_epoch,
                  CASE WHEN s.rel_path = '' THEN d.name
                       ELSE s.rel_path || '/' || d.name END AS rel_path
             FROM docs d
             JOIN subtree s ON d.parent_folder_id = s.folder_id
            WHERE d.brain_id = $2 AND d.deleted_at IS NULL`,
          [source.folderId, this.brainId],
        );
        childRows = children.rows;
        this.observer.docsMoved?.(
          conn,
          childRows.map((row) => row.doc_id),
        );
        sqlRewriteCommentFileLinks(
          this.catalog,
          conn,
          commentLinkRenames(
            childRows.map((row) => [
              `${request.from}/${row.rel_path}`,
              `${request.to}/${row.rel_path}`,
            ]),
          ),
        );
        insertCatalogEvent(this.catalog, conn, {
          docId: null,
          folderId: source.folderId,
          op: 'rename',
          fromName: request.from,
          toName: request.to,
          attribution: request.attribution,
        });
        sqlRecordSubtreeDocRenames(this.catalog, conn, {
          folderId: source.folderId,
          moves: childRows.map((row) => ({
            docId: parseDocId(row.doc_id),
            from: `${request.from}/${row.rel_path}`,
            to: `${request.to}/${row.rel_path}`,
          })),
          attribution: request.attribution,
        });
      },
      refusal: (err) =>
        isFolderSiblingViolation(err) ? ({ ok: false, reason: 'duplicate' } as const) : undefined,
      apply: () => {
        for (const folder of missingFolders) this.replica.addFolder(folder);
        this.replica.moveNode(source.folderId, { parentFolderId, name: leaf });
      },
      settled: () => this.bump(),
    });
    if (!mutation.ok) return mutation.refusal;
    const renamed: DocRenameMapping[] = childRows.map((row) => ({
      id: parseDocId(row.doc_id),
      from: storedDocumentPath(`${request.from}/${row.rel_path}`),
      to: storedDocumentPath(`${request.to}/${row.rel_path}`),
      epoch: row.current_epoch,
    }));
    return { ok: true, renamed };
  }

  async delete(request: DocDeleteRequest): Promise<DocDeleteResult> {
    return this.withMutationSpan(
      'delete',
      request.scope,
      () => this.runExclusive(() => this.deleteExclusive(request)),
      (result) =>
        result.ok ? { outcome: 'ok', affected: result.deleted.length } : { outcome: result.reason },
    );
  }

  private async deleteExclusive(request: DocDeleteRequest): Promise<DocDeleteResult> {
    return request.scope === 'doc'
      ? this.deleteDocExclusive(request)
      : this.deleteSubtreeExclusive(request);
  }

  private async deleteDocExclusive(
    request: Extract<DocDeleteRequest, { scope: 'doc' }>,
  ): Promise<DocDeleteResult> {
    const source = this.replica.resolveDoc(request.path);
    if (!source || !occupiedBy(source.id, request.expectedId))
      return { ok: false, reason: 'not-found' };

    if (request.documentCondition) await request.documentCondition.assertCurrent();
    const mutation = await this.catalogMutation({
      scope: publicationScopeOf([request.path]),
      body: (conn) => {
        assertBrainMutationAuthority(request.authority);
        const deletedEpoch = sqlDeleteDoc(
          this.catalog,
          conn,
          source.id,
          request.path,
          request.attribution,
          this.trashLifetimeFor(request),
          request.documentCondition?.assertContent,
        );
        return {
          epoch: deletedEpoch,
          deletedAt: tombstoneTime(conn, 'docs', 'doc_id', source.id),
        };
      },
      apply: () => this.replica.removeNode(source.id),
      settled: () => this.bump(),
    });
    if (!mutation.ok) return mutation.refusal;
    const { epoch, deletedAt } = mutation.value;
    return {
      ok: true,
      deleted: [{ id: source.id, path: request.path, epoch }],
      tombstone: { scope: 'doc', id: source.id, deletedAt },
      ...this.trashEntryIdFor(request, { kind: 'doc', id: source.id, deletedAt }),
    };
  }

  private async deleteSubtreeExclusive(
    request: Extract<DocDeleteRequest, { scope: 'subtree' }>,
  ): Promise<DocDeleteResult> {
    const source = this.replica.resolveFolder(request.path);
    if (!source || !occupiedBy(source.folderId, request.expectedId))
      return { ok: false, reason: 'not-found' };
    if (
      request.requiredDocument !== undefined &&
      !this.replica.resolveDoc(request.requiredDocument)
    )
      return { ok: false, reason: 'not-found' };

    const links = (request.symlinksToRemove ?? []).flatMap(({ path, target }) => {
      const link = this.symlinkAt(path);
      return link?.target === target ? [link] : [];
    });
    let deleted: DocDeleteEntry[] = [];
    let discards: UploadMove[] = [];
    const mutation = await this.catalogMutation({
      scope: publicationScopeOf([], [request.path]),
      body: (conn) => {
        assertBrainMutationAuthority(request.authority);
        for (const link of links) this.deleteSymlinkInTransaction(conn, link, request.attribution);
        discards = this.discardUploadsUnder(conn, source.folderId);
        const lifetimeMs = this.trashLifetimeFor(request);
        deleted = sqlDeleteSubtree(
          this.catalog,
          conn,
          source.folderId,
          request.path,
          request.attribution,
          lifetimeMs,
        );
        const deletedAt = tombstoneTime(conn, 'folders', 'folder_id', source.folderId);
        const ref: TrashRowRef = { kind: 'folder', id: source.folderId, deletedAt };
        const state =
          request.includeTrashEntry && lifetimeMs !== null
            ? sqlTrashRowState(this.catalog, conn, ref, deletedAt)
            : undefined;
        return { ref, trashEntry: state?.kind === 'trashed' ? state.entry : undefined };
      },
      apply: () => {
        for (const link of links) this.replica.removeSymlink(link.symlinkId);
        this.replica.removeNode(source.folderId);
      },
      settled: () => {
        this.bump();
        for (const link of links)
          traceSymlinkMutation('install', 'remove', {
            outcome: 'ok',
            target_kind: link.targetKind,
          });
        this.notifyDiscards(discards);
      },
    });
    if (!mutation.ok) return mutation.refusal;
    const { ref, trashEntry } = mutation.value;
    return {
      ok: true,
      deleted,
      ...(links.length > 0 && { removedSymlinks: links.map((link) => link.path) }),
      tombstone: { scope: 'subtree', folderId: source.folderId, deletedAt: ref.deletedAt },
      ...this.trashEntryIdFor(request, ref),
      ...(trashEntry === undefined ? {} : { trashEntry }),
    };
  }

  async restoreDeleted(request: DocRestoreRequest): Promise<DocRestoreResult> {
    return this.withMutationSpan(
      'restore',
      request.tombstone.scope,
      () => this.runExclusive(() => this.restoreDeletedExclusive(request)),
      (result) =>
        result.ok
          ? { outcome: 'ok', affected: result.restored.length }
          : { outcome: result.reason },
    );
  }

  private async restoreDeletedExclusive(request: DocRestoreRequest): Promise<DocRestoreResult> {
    const { tombstone } = request;
    let path = '';
    const mutation = await this.catalogMutation({
      scope: (conn) => {
        assertBrainMutationAuthority(request.authority);
        path = this.tombstonedPath(conn, tombstone);
        if (path === '') return undefined;
        return tombstone.scope === 'doc'
          ? publicationScopeOf([storedDocumentPath(path)])
          : publicationScopeOf([], [path]);
      },
      body: (conn) =>
        sqlRestoreTombstone(this.catalog, conn, tombstone, path, request.attribution, () =>
          this.restoreClashes(conn, tombstone),
        ),
      refusal: (err) => {
        if (
          err instanceof RestoreNameTakenError ||
          isDocSiblingViolation(err) ||
          isFolderSiblingViolation(err)
        )
          return { ok: false, reason: 'duplicate' } as const;
        if (isDocCleanupRestoreViolation(err)) return { ok: false, reason: 'archived' } as const;
        return undefined;
      },
      applies: (outcome) => outcome.ok,
      apply: () => this.reloadReplica(),
    });
    if (!mutation.ok) return mutation.refusal;
    const outcome = mutation.value;
    if (!outcome.ok) return outcome;
    const restored: DocDeleteEntry[] = [];
    for (const id of outcome.docIds) {
      const node = this.replica.docById(id);
      if (node) restored.push({ id, path: this.docPath(node) });
    }
    return {
      ok: true,
      restored: restored.sort((a, b) => a.path.localeCompare(b.path)),
      state: outcome.state,
    };
  }

  async planRestore(tombstone: DocTombstone): Promise<DocRestorePlan> {
    return this.db.transaction(
      (conn) => {
        const target = this.tombstonedPath(conn, tombstone);
        if (tombstone.scope === 'doc') {
          return target === ''
            ? { docs: [] }
            : { docs: [{ id: tombstone.id, path: storedDocumentPath(target) }] };
        }
        const args = [tombstone.folderId, this.brainId, tombstone.deletedAt];
        const folders = conn.query<{
          folder_id: string;
          parent_folder_id: string | null;
          name: string;
        }>(
          `${TOMBSTONED_RESTORE_SUBTREE} SELECT f.folder_id, f.parent_folder_id, f.name
            FROM folders f JOIN subtree s ON f.folder_id = s.folder_id`,
          args,
        ).rows;
        const folderPaths = new Map<string, string>([[tombstone.folderId, target]]);
        for (let grew = true; grew; ) {
          grew = false;
          for (const folder of folders) {
            const parent =
              folder.parent_folder_id === null
                ? undefined
                : folderPaths.get(folder.parent_folder_id);
            if (folderPaths.has(folder.folder_id) || parent === undefined) continue;
            folderPaths.set(folder.folder_id, joinFolderPath(parent, folder.name));
            grew = true;
          }
        }
        const docs = conn
          .query<{
            doc_id: string;
            parent_folder_id: string;
            name: string;
          }>(
            `${TOMBSTONED_RESTORE_SUBTREE} SELECT doc_id, parent_folder_id, name FROM docs
              WHERE brain_id = $2 AND deleted_at = $3
                AND parent_folder_id IN (SELECT folder_id FROM subtree)`,
            args,
          )
          .rows.flatMap((row) => {
            const folder = folderPaths.get(row.parent_folder_id);
            if (folder === undefined) return [];
            return [
              {
                id: parseDocId(row.doc_id),
                path: storedDocumentPath(joinFolderPath(folder, row.name)),
              },
            ];
          });
        return target === '' ? { docs } : { docs, folder: target };
      },
      { mode: 'deferred' },
    );
  }

  private restoreClashes(
    conn: BrainTransaction,
    tombstone: DocRestoreRequest['tombstone'],
  ): boolean {
    const [table, idColumn, id] =
      tombstone.scope === 'doc'
        ? (['docs', 'doc_id', tombstone.id] as const)
        : (['folders', 'folder_id', tombstone.folderId] as const);
    const row = conn.query<{ parent_folder_id: string | null; name: string }>(
      `SELECT parent_folder_id, name FROM ${table} WHERE ${idColumn} = $1 AND brain_id = $2 AND deleted_at IS NOT NULL`,
      [id, this.brainId],
    ).rows[0];
    if (row === undefined) return false;
    if (
      tombstone.scope === 'doc' &&
      this.replica.stemOccupants(row.parent_folder_id, row.name).length > 0
    )
      return true;
    return this.replica.clashingSibling(row.parent_folder_id, row.name) !== undefined;
  }

  private tombstonedPath(
    conn: BrainTransaction,
    tombstone: DocRestoreRequest['tombstone'],
  ): string {
    const [table, idColumn, id] =
      tombstone.scope === 'doc'
        ? (['docs', 'doc_id', tombstone.id] as const)
        : (['folders', 'folder_id', tombstone.folderId] as const);
    const row = conn.query<{ parent_folder_id: string | null; name: string }>(
      `SELECT parent_folder_id, name FROM ${table} WHERE ${idColumn} = $1 AND brain_id = $2`,
      [id, this.brainId],
    ).rows[0];
    if (row === undefined) return '';
    const parent =
      row.parent_folder_id === null ? undefined : this.replica.folderById(row.parent_folder_id);
    return parent ? joinFolderPath(this.replica.pathOf(parent), row.name) : row.name;
  }

  async hashLiveness(sha256: string, leaf?: string): Promise<AssetHashLiveness> {
    const rows = await this.db.drizzle
      .select({ deletedAt: assets.deletedAt, storedKey: assets.storedKey, ext: assets.ext })
      .from(assets)
      .where(
        and(
          eq(assets.brainId, this.brainId),
          eq(assets.sha256, sha256),
          eq(assets.digestKind, 'sha256'),
        ),
      );
    if (rows.length === 0) return { kind: 'unreferenced' };
    const live = rows.filter((row) => row.deletedAt === null);
    if (live.length === 0) return { kind: 'deleted' };
    return leaf === undefined || live.some((row) => assetStoredLeafOf({ ...row, sha256 }) === leaf)
      ? { kind: 'live' }
      : { kind: 'live', leafUnstored: true };
  }

  resolveAssetPath(path: string): AssetRecordRef | undefined {
    const linked = this.liveAssetAt(path) === undefined ? this.resolveLinkedPath(path) : undefined;
    const live = this.liveAssetAt(linked ?? path);
    return live ? this.assetRefOf(live) : undefined;
  }

  resolveAssetId(assetId: string): AssetRecordRef | undefined {
    const node = this.replica.assetByIdentity(assetId);
    return node === undefined ? undefined : this.assetRefOf(node);
  }

  async createAsset(request: AssetRecordCreateRequest): Promise<AssetRecordCreateResult> {
    return this.withMutationSpan(
      'create',
      'doc',
      () => this.runExclusive(() => this.createAssetExclusive(request)),
      singleMutationOutcome,
    );
  }

  private async createAssetExclusive(
    request: AssetRecordCreateRequest,
  ): Promise<AssetRecordCreateResult> {
    const naming = { filename: request.filename, sniffedExt: request.ext, now: request.now };
    const proposal = this.resolveAssetNameIn(naming, undefined);
    if (!proposal.ok) return { ok: false, reason: proposal.reason };
    const ancestors = this.resolveOrPlanAncestors(request.folder, 'folded');
    const { parentFolderId, missingFolders } = ancestors;
    const settled = missingFolders.length === 0 ? parentFolderId : undefined;
    const clashesWith = this.clashAt(ancestors, proposal.name);
    if (clashesWith !== undefined) return { ok: false, reason: 'case-clash', clashesWith };
    if (this.newFolderLandsOnFile(missingFolders)) return { ok: false, reason: 'name-collision' };
    if (settled !== undefined) {
      const exact = this.sameBytesAtRequestedName(settled, naming, proposal.fold, request.sha256);
      if (exact !== undefined) return { ok: true, record: this.assetRefOf(exact), deduped: true };
    }
    const resolved = this.resolveAssetNameIn(naming, settled);
    if (!resolved.ok) return { ok: false, reason: resolved.reason };
    const path = joinFolderPath(ancestors.path, resolved.name);
    if (!validateDestinationPath(path).ok) return { ok: false, reason: 'invalid-name' };
    if (isReservedPath(path)) return { ok: false, reason: 'reserved-path' };

    const assetId = generateResourceId('asset');
    const timestamp = this.db.now();
    let recorded: AssetVersionRow | undefined;
    try {
      await this.withCatalogTransaction((conn) => {
        insertFolderRows(this.catalog, conn, missingFolders);
        // oxlint-disable-next-line ok/no-unchecked-executable-bit-write -- a stored file created from bytes is never executable
        sqlCreateAsset(this.catalog, conn, {
          assetId,
          parentFolderId,
          name: resolved.name,
          nameFold: resolved.fold,
          ext: request.ext,
          sha256: request.sha256,
          byteLength: request.byteLength,
          contentType: request.contentType,
          ...NEW_ASSET_FILE_FIELDS,
          uploadedBy: request.uploadedBy,
          uploadedVia: request.uploadedVia ?? null,
          timestamp,
        });
        const uploader = {
          principalId: request.uploadedBy,
          clientId: null,
          connectionType: null,
          sessionId: null,
          sessionName: null,
        };
        insertCatalogEvent(this.catalog, conn, {
          docId: null,
          folderId: null,
          assetId,
          op: 'create',
          fromName: null,
          toName: path,
          attribution: {
            actor: request.uploadedBy,
            session: request.uploadedVia ?? 'upload',
            summary: undefined,
            writer: uploader,
          },
        });
        if (this.recordsAssetVersions)
          recorded = appendAssetVersion(conn, {
            assetId,
            sha256: request.sha256,
            digestKind: 'sha256',
            partSize: null,
            storedKey: '',
            ext: request.ext,
            byteLength: request.byteLength,
            contentType: request.contentType,
            name: resolved.name,
            ...NEW_ASSET_FILE_FIELDS,
            source: 'upload',
            session: request.uploadedVia ?? 'upload',
            writer: uploader,
            createdAt: timestamp,
          });
      });
    } catch (err) {
      if (isUniqueViolationOn(err, ASSETS_SIBLING_UNIQUE_INDEX)) {
        return { ok: false, reason: 'name-taken' };
      }
      throw err;
    }
    this.versionRecorded(recorded);
    this.applyCommitted(() => {
      for (const folder of missingFolders) this.replica.addFolder(folder);
      this.replica.addAsset({
        assetId,
        parentFolderId,
        name: resolved.name,
        nameFold: resolved.fold,
        ext: request.ext,
        sha256: request.sha256,
        digestKind: 'sha256',
        partSize: null,
        storedKey: '',
        byteLength: request.byteLength,
        contentType: request.contentType,
        ...NEW_ASSET_FILE_FIELDS,
        createdAt: timestamp,
        updatedAt: timestamp,
        contentModifiedAt: timestamp,
      });
    });
    this.bump();
    return {
      ok: true,
      deduped: false,
      record: {
        assetId,
        path,
        name: resolved.name,
        sha256: request.sha256,
        digestKind: 'sha256',
        partSize: null,
        storedKey: '',
        ext: request.ext,
        byteLength: request.byteLength,
        contentType: request.contentType,
        ...NEW_ASSET_FILE_FIELDS,
      },
    };
  }

  async renameAssetRecord(request: AssetRecordRenameRequest): Promise<AssetRecordRenameResult> {
    return this.withMutationSpan(
      'rename',
      'doc',
      () =>
        this.runExclusive(async () => {
          const result = await this.renameAssetExclusive(request);
          if (!result.ok)
            traceAssetMutation('http', 'rename', { outcome: 'refused', refusal: result.reason });
          else if (foldCatalogName(request.fromPath) !== foldCatalogName(request.toPath))
            traceAssetMutation('http', 'rename', { outcome: 'ok', affected: 1 });
          return result;
        }),
      singleMutationOutcome,
    );
  }

  private async renameAssetExclusive(
    request: AssetRecordRenameRequest,
  ): Promise<AssetRecordRenameResult> {
    const source = this.liveAssetAt(request.fromPath);
    if (!occupiedBy(this.assetOccupantAt(request.fromPath, source), request.expectedAssetId))
      return { ok: false, reason: 'not-found' };
    if (source === undefined)
      return this.uploadEntryAt(request.fromPath) === undefined
        ? { ok: false, reason: 'not-found' }
        : { ok: false, reason: 'uploading' };
    if (request.fromPath === request.toPath) {
      assertBrainMutationAuthority(request.authority);
      request.assertEtag?.(assetEtagOf(source));
      return { ok: true, from: request.fromPath, to: request.toPath };
    }
    if (foldCatalogName(request.fromPath) === foldCatalogName(request.toPath)) {
      if (this.liveAssetAt(request.toPath)?.assetId !== source.assetId)
        return { ok: false, reason: 'destination-exists' };
      assertBrainMutationAuthority(request.authority);
      request.assertEtag?.(assetEtagOf(source));
      return { ok: true, from: request.fromPath, to: request.toPath };
    }
    if (!validateDestinationPath(request.toPath).ok) return { ok: false, reason: 'invalid-name' };
    if (isReservedPath(request.toPath)) return { ok: false, reason: 'reserved-path' };
    if (movesIntoSecretPath(request.fromPath, request.toPath))
      return { ok: false, reason: 'secret-path' };

    const { parentPath, leaf } = splitPath(request.toPath);
    if (request.refuseDocumentName && this.takesDocumentName(source, request.toPath, leaf))
      return { ok: false, reason: 'page-extension' };
    const ancestors = this.resolveOrPlanAncestors(parentPath, 'folded');
    const { parentFolderId, missingFolders } = ancestors;
    const clashesWith = this.clashAt(ancestors, leaf, source.assetId);
    if (clashesWith !== undefined) return { ok: false, reason: 'case-clash', clashesWith };
    const fold = foldAssetName(leaf);
    if (missingFolders.length === 0) {
      const occupied = this.replica.occupiedFolds(parentFolderId, foldAssetName);
      const occupant = this.replica.assetByFold(parentFolderId, fold);
      if (occupied.has(fold) && occupant?.assetId !== source.assetId) {
        return { ok: false, reason: 'destination-exists' };
      }
    } else if (this.landsOnFile(parentFolderId, missingFolders, leaf)) {
      return { ok: false, reason: 'destination-exists' };
    }

    request.assertEtag?.(assetEtagOf(source));
    const timestamp = this.db.now();
    try {
      await this.withCatalogTransaction((conn) => {
        assertBrainMutationAuthority(request.authority);
        insertFolderRows(this.catalog, conn, missingFolders);
        sqlRenameAsset(this.catalog, conn, {
          assetId: source.assetId,
          parentFolderId,
          name: leaf,
          nameFold: fold,
          timestamp,
        });
        insertCatalogEvent(this.catalog, conn, {
          docId: null,
          folderId: null,
          assetId: source.assetId,
          op: 'rename',
          fromName: request.fromPath,
          toName: request.toPath,
          attribution: request.attribution,
        });
      });
    } catch (err) {
      if (isUniqueViolationOn(err, ASSETS_SIBLING_UNIQUE_INDEX)) {
        return { ok: false, reason: 'destination-exists' };
      }
      throw err;
    }
    this.applyCommitted(() => {
      for (const folder of missingFolders) this.replica.addFolder(folder);
      this.replica.moveAsset(source.assetId, {
        parentFolderId,
        name: leaf,
        nameFold: fold,
        updatedAt: timestamp,
      });
    });
    this.bump();
    return { ok: true, from: request.fromPath, to: request.toPath };
  }

  async replaceAsset(request: AssetRecordReplaceRequest): Promise<AssetRecordReplaceResult> {
    return this.withMutationSpan(
      'replace',
      'doc',
      () => this.runExclusive(() => this.replaceAssetExclusive(request)),
      (result) =>
        result.kind === 'replaced' ? { outcome: 'ok', affected: 1 } : { outcome: result.kind },
    );
  }

  private async replaceAssetExclusive(
    request: AssetRecordReplaceRequest,
  ): Promise<AssetRecordReplaceResult> {
    const node = this.replica.assetByIdentity(request.assetId);
    if (node === undefined) return { kind: 'not-found' };
    const current = this.assetRefOf(node);
    if (node.digestKind !== 'sha256' || node.sha256 !== request.expectedSha256)
      return { kind: 'precondition-failed', current };
    if (request.sha256 === node.sha256) return { kind: 'unchanged', record: current };

    const content = {
      sha256: request.sha256,
      ext: request.ext,
      byteLength: request.byteLength,
      contentType: request.contentType,
      scanVerdict: NEW_ASSET_SCAN_VERDICT,
    };
    const timestamp = this.db.now();
    const result = await this.withCatalogTransaction(
      (conn): Exclude<AssetRecordReplaceResult, { kind: 'unchanged' }> => {
        const swapped = sqlReplaceAsset(this.catalog, conn, {
          assetId: node.assetId,
          expectedSha256: request.expectedSha256,
          ...content,
          uploadedBy: request.replacedBy,
          uploadedVia: request.replacedVia ?? null,
          timestamp,
        });
        if (!swapped) {
          const live = sqlLiveAssetContent(this.catalog, conn, node.assetId);
          return live === undefined
            ? { kind: 'not-found' }
            : { kind: 'precondition-failed', current: { ...current, ...live } };
        }
        insertCatalogEvent(this.catalog, conn, {
          docId: null,
          folderId: null,
          assetId: node.assetId,
          op: 'replace',
          fromName: current.path,
          toName: current.path,
          attribution: {
            actor: request.replacedBy,
            session: request.replacedVia ?? 'upload',
            summary: undefined,
            ...(request.writer === undefined ? {} : { writer: request.writer }),
          },
        });
        return {
          kind: 'replaced',
          record: { ...current, ...content, digestKind: 'sha256', partSize: null, storedKey: '' },
        };
      },
    );
    this.applyCommitted(() => {
      this.replica.removeAsset(node.assetId);
      if (result.kind !== 'not-found') {
        const stored = result.kind === 'replaced' ? result.record : result.current;
        this.replica.addAsset({
          assetId: node.assetId,
          parentFolderId: node.parentFolderId,
          name: node.name,
          nameFold: node.nameFold,
          sha256: stored.sha256,
          digestKind: stored.digestKind,
          partSize: stored.partSize,
          storedKey: stored.storedKey,
          ext: stored.ext,
          byteLength: stored.byteLength,
          contentType: stored.contentType,
          executable: stored.executable,
          scanVerdict: stored.scanVerdict,
          createdAt: node.createdAt,
          updatedAt: result.kind === 'replaced' ? timestamp : node.updatedAt,
          contentModifiedAt: result.kind === 'replaced' ? timestamp : node.contentModifiedAt,
        });
      }
    });
    this.bump();
    return result;
  }

  async listAssetVersionHistory(
    request: AssetVersionHistoryRequest,
  ): Promise<AssetVersionHistoryPage> {
    return this.db.transaction((conn) => listAssetVersionHistory(conn, request));
  }

  async readAssetVersionEntry(request: {
    readonly assetId: string;
    readonly versionId: string;
  }): Promise<AssetVersionLookup | undefined> {
    return this.db.transaction((conn) => readAssetVersionEntry(conn, request));
  }

  async readAssetVersionEntryByEtag(request: {
    readonly assetId: string;
    readonly etag: string;
  }): Promise<AssetVersionLookup | undefined> {
    return this.db.transaction((conn) => readAssetVersionEntryByEtag(conn, request));
  }

  async restoreAssetVersion(
    request: AssetVersionRestoreRequest,
  ): Promise<AssetVersionRestoreResult> {
    return this.withMutationSpan(
      'replace',
      'doc',
      () => this.runExclusive(() => this.restoreAssetVersionExclusive(request)),
      (result) =>
        result.kind === 'restored' ? { outcome: 'ok', affected: 1 } : { outcome: result.kind },
    );
  }

  private async restoreAssetVersionExclusive(
    request: AssetVersionRestoreRequest,
  ): Promise<AssetVersionRestoreResult> {
    const node = this.replica.assetByIdentity(request.assetId);
    if (node === undefined) return { kind: 'file-not-found' };
    const known = this.assetRefOf(node);
    const { attribution } = request;
    const timestamp = this.db.now();
    const result = await this.withUploadTransaction((conn): AssetVersionRestoreResult => {
      const live = sqlLiveAssetContent(this.catalog, conn, node.assetId);
      if (live === undefined) return { kind: 'file-not-found' };
      const current = { ...known, ...live };
      const chosen = readAssetVersion(conn, {
        assetId: node.assetId,
        versionId: request.versionId,
      });
      if (chosen === undefined) return { kind: 'version-not-found' };
      const currentEtag = assetEtagOf(current);
      if (request.ifMatch !== currentEtag) return { kind: 'precondition-failed', current };
      if (assetEtagOf(chosen) === currentEtag) return { kind: 'unchanged', record: current };
      request.assertCurrent({ path: current.path, ext: chosen.ext });
      const content = {
        sha256: chosen.sha256,
        digestKind: chosen.digestKind,
        partSize: chosen.partSize,
        storedKey: chosen.storedKey,
        ext: chosen.ext,
        byteLength: chosen.byteLength,
        contentType: chosen.contentType,
        executable: current.executable,
        scanVerdict: chosen.scanVerdict,
      };
      if (
        // oxlint-disable-next-line ok/no-unchecked-executable-bit-write -- a version restore keeps the file's bit
        !sqlReplaceAssetContent(this.catalog, conn, {
          assetId: node.assetId,
          expected: live,
          ...content,
          uploadedBy: attribution.actor,
          uploadedVia: attribution.session,
          timestamp,
        })
      )
        throw new Error('A guarded version restore found no live attachment');
      insertCatalogEvent(this.catalog, conn, {
        docId: null,
        folderId: null,
        assetId: node.assetId,
        op: 'replace',
        fromName: current.path,
        toName: current.path,
        attribution,
      });
      const version = appendAssetVersion(conn, {
        assetId: node.assetId,
        ...content,
        name: current.name,
        source: 'restored',
        restoredFromSeq: chosen.seq,
        session: attribution.session,
        writer: attribution.writer,
        createdAt: timestamp,
      });
      return {
        kind: 'restored',
        record: { ...current, ...content },
        version,
        restoredFrom: chosen,
      };
    });
    if (result.kind !== 'restored') return result;
    this.versionRecorded(result.version);
    this.replica.removeAsset(node.assetId);
    this.replica.addAsset({
      assetId: node.assetId,
      parentFolderId: node.parentFolderId,
      name: node.name,
      nameFold: node.nameFold,
      sha256: result.record.sha256,
      digestKind: result.record.digestKind,
      partSize: result.record.partSize,
      storedKey: result.record.storedKey,
      ext: result.record.ext,
      byteLength: result.record.byteLength,
      contentType: result.record.contentType,
      executable: result.record.executable,
      scanVerdict: result.record.scanVerdict,
      createdAt: node.createdAt,
      updatedAt: timestamp,
      contentModifiedAt: timestamp,
    });
    this.bump();
    return result;
  }

  async deleteAssetRecord(request: AssetRecordDeleteRequest): Promise<AssetRecordDeleteResult> {
    return this.withMutationSpan(
      'delete',
      'doc',
      () => this.runExclusive(() => this.deleteAssetExclusive(request)),
      singleMutationOutcome,
    );
  }

  private async deleteAssetExclusive(
    request: AssetRecordDeleteRequest,
  ): Promise<AssetRecordDeleteResult> {
    const source = this.liveAssetAt(request.path);
    if (!occupiedBy(this.assetOccupantAt(request.path, source), request.expectedAssetId))
      return { ok: false, reason: 'not-found' };
    if (source === undefined) {
      const discarded = await this.discardUploadEntryExclusive(request);
      if (!discarded.ok)
        traceAssetMutation('http', 'delete', { outcome: 'refused', refusal: discarded.reason });
      return discarded;
    }
    request.beforeDelete?.({
      kind: 'asset',
      state: 'complete',
      id: source.assetId,
      parentFolderId: source.parentFolderId,
      path: request.path,
      size: source.byteLength,
      assetClass: source.ext,
      contentType: source.contentType,
      sha256: source.digestKind === 'sha256' ? source.sha256 : null,
      etag: assetEtagOf(source),
      executable: source.executable,
      ...(source.createdAt === undefined ? {} : { createdAt: source.createdAt }),
      updatedAt: source.contentModifiedAt,
    });
    const deletedAt = await this.withCatalogTransaction((conn) => {
      assertBrainMutationAuthority(request.authority);
      sqlDeleteAsset(
        this.catalog,
        conn,
        source.assetId,
        this.db.now(),
        this.trashLifetimeFor(request),
      );
      insertCatalogEvent(this.catalog, conn, {
        docId: null,
        folderId: null,
        assetId: source.assetId,
        op: 'delete',
        fromName: request.path,
        toName: null,
        attribution: request.attribution,
      });
      return tombstoneTime(conn, 'assets', 'asset_id', source.assetId);
    });
    this.applyCommitted(() => this.replica.removeAsset(source.assetId));
    this.bump();
    traceAssetMutation('http', 'delete', { outcome: 'ok', affected: 1 });
    return {
      ok: true,
      path: request.path,
      tombstone: { scope: 'asset', assetId: source.assetId, deletedAt },
      ...this.trashEntryIdFor(request, { kind: 'asset', id: source.assetId, deletedAt }),
    };
  }

  private folderPathOf(folderId: string | null): string {
    if (folderId === null) return '';
    const folder = this.replica.folderById(folderId);
    if (folder === undefined)
      throw new Error(`Live folder is missing from the replica: ${folderId}`);
    return this.replica.pathOf(folder);
  }

  async duplicateAssetRecord(
    request: AssetRecordDuplicateRequest,
  ): Promise<AssetRecordDuplicateOutcome> {
    return this.withMutationSpan(
      'create',
      'doc',
      () => this.runExclusive(() => this.duplicateAssetExclusive(request)),
      singleMutationOutcome,
    );
  }

  private async duplicateAssetExclusive(
    request: AssetRecordDuplicateRequest,
  ): Promise<AssetRecordDuplicateOutcome> {
    const source = this.liveAssetAt(request.path);
    if (!occupiedBy(this.assetOccupantAt(request.path, source), request.expectedAssetId))
      return { ok: false, reason: 'not-found' };
    if (source === undefined)
      return this.uploadEntryAt(request.path) === undefined
        ? { ok: false, reason: 'not-found' }
        : { ok: false, reason: 'uploading' };
    const from = this.replica.pathOf(source);
    const occupied = this.replica.occupiedFolds(source.parentFolderId, foldAssetName);
    const path = nextAvailableDuplicateAssetPath(from, (candidate) => {
      const { leaf } = splitPath(candidate);
      return (
        occupied.has(foldAssetName(leaf)) ||
        this.replica.clashingSibling(source.parentFolderId, leaf) !== undefined ||
        request.isTakenOnDisk?.(candidate) === true
      );
    });
    const plan = this.planExecCatalog({
      origin: 'http',
      deletedDocs: [],
      deletedFolders: [],
      renamedDocs: [],
      createdFolders: [],
      createdDocs: [],
      createdAssets: [{ from, to: path }],
      attribution: request.attribution,
    });
    if (!plan.ok && plan.reason === 'invalid-name') return { ok: false, reason: plan.reason };
    if (!plan.ok) throw new Error(`asset duplicate planned no copy: ${plan.reason}`);
    request.assertEtag?.(assetEtagOf(source));
    await this.withCatalogTransaction((conn) => {
      assertBrainMutationAuthority(request.authority);
      plan.sql(conn as never);
    });
    plan.settle();
    const copy = this.liveAssetAt(path);
    if (copy === undefined) throw new Error('asset duplicate left no copy in the replica');
    return { ok: true, path, record: this.assetRefOf(copy) };
  }

  private sameBytesAtRequestedName(
    parentFolderId: string | null,
    naming: CloudAssetNameProposal,
    fold: string,
    sha256: string,
  ): ReplicaAssetNode | undefined {
    if (takesPasteName(naming)) return undefined;
    const occupant = this.replica.assetByFold(parentFolderId, fold);
    return occupant?.digestKind === 'sha256' && occupant.sha256 === sha256 ? occupant : undefined;
  }

  private matchingImport(
    parentFolderId: string | null,
    filename: string,
    sha256: string,
  ): ReplicaAssetNode | undefined {
    const taken = this.replica.occupiedFolds(parentFolderId, foldAssetName);
    for (const name of assetCollisionCandidates(filename)) {
      if (!isStorableAssetName(name)) continue;
      const fold = foldAssetName(name);
      const asset = this.replica.assetByFold(parentFolderId, fold);
      if (asset?.name === name && asset.digestKind === 'sha256' && asset.sha256 === sha256)
        return asset;
      if (!taken.has(fold) && this.replica.clashingSibling(parentFolderId, name) === undefined)
        break;
    }
    return undefined;
  }

  private fileHolds(parentFolderId: string | null, name: string): boolean {
    const fold = foldAssetName(name);
    return (
      this.replica.assetByFold(parentFolderId, fold) !== undefined ||
      this.replica.uploadByFold(parentFolderId, fold) !== undefined
    );
  }

  private clashAt(ancestors: PlannedAncestors, name: string, self?: string): string | undefined {
    if (ancestors.clash !== undefined) return ancestors.clash;
    return ancestors.missingFolders.length === 0
      ? this.replica.clashingSibling(ancestors.parentFolderId, name, self)
      : undefined;
  }

  private docTwinAt(
    ancestors: PlannedAncestors,
    leaf: string,
    self?: ReplicaDocNode,
  ): string | undefined {
    if (ancestors.missingFolders.length > 0) return undefined;
    const twin = this.replica
      .stemOccupants(ancestors.parentFolderId, leaf)
      .find((node) => node !== self);
    return twin === undefined ? undefined : this.replica.pathOf(twin);
  }

  private stemSiblingAt(ancestors: PlannedAncestors, leaf: string, self?: ReplicaDocNode): boolean {
    if (ancestors.missingFolders.length > 0) return false;
    const stem = splitDocFileName(leaf).leaf;
    return this.replica
      .stemOccupants(ancestors.parentFolderId, leaf)
      .some((node) => node !== self && splitDocFileName(node.name).leaf === stem);
  }

  private landsOnFile(
    parentFolderId: string | null,
    missingFolders: readonly FolderRowInput[],
    leaf: string,
  ): boolean {
    return missingFolders.length === 0
      ? this.fileHolds(parentFolderId, leaf)
      : this.newFolderLandsOnFile(missingFolders);
  }

  private landsOnNamespaceEntry(
    parentFolderId: string | null,
    missingFolders: readonly FolderRowInput[],
    leaf: string,
  ): boolean {
    const first = missingFolders[0];
    const parent = first === undefined ? parentFolderId : first.parentFolderId;
    const name = first === undefined ? leaf : first.name;
    return this.replica.occupiedFolds(parent, foldAssetName).has(foldAssetName(name));
  }

  private newFolderLandsOnFile(missingFolders: readonly FolderRowInput[]): boolean {
    const [first] = missingFolders;
    if (first === undefined) return false;
    if (this.fileHolds(first.parentFolderId, first.name)) return true;
    const fold = foldCatalogName(first.name);
    return this.replica
      .stemOccupants(first.parentFolderId, first.name)
      .some((doc) => foldCatalogName(doc.name) === fold);
  }

  private takesDocumentName(source: ReplicaAssetNode, toPath: string, leaf: string): boolean {
    if (!isDocumentName(toPath)) return false;
    if (source.nameFold === foldAssetName(leaf)) return false;
    return source.ext !== SKILL_FILE_ASSET_EXT || !inLiveSkillFolder(this, toPath);
  }

  private liveAssetAt(path: string): ReplicaAssetNode | undefined {
    const { parentPath, leaf } = splitPath(path);
    const parent = this.folderIdFor(parentPath);
    if (parent === undefined) return undefined;
    return this.replica.assetByFold(parent, foldAssetName(leaf));
  }

  private resolveAssetNameIn(
    naming: CloudAssetNameProposal,
    parentFolderId: string | null | undefined,
  ): CloudAssetNameResolution {
    if (parentFolderId === undefined)
      return resolveCloudAssetName({ ...naming, takenFolds: new Set() });
    return resolveCloudAssetName({
      ...naming,
      takenFolds: this.replica.occupiedFolds(parentFolderId, foldAssetName),
      admits: (candidate) => this.replica.clashingSibling(parentFolderId, candidate) === undefined,
    });
  }

  symlinkAt(path: string): SymlinkRecord | undefined {
    const node = this.symlinkNodeAt(path);
    return node === undefined ? undefined : this.symlinkRecordOf(node);
  }

  listSymlinks(): readonly SymlinkRecord[] {
    return this.replica
      .symlinks()
      .map((node) => this.symlinkRecordOf(node))
      .sort((a, b) => a.path.localeCompare(b.path));
  }

  symlinkTargetState(path: string): SymlinkTargetState | undefined {
    return this.readSymlink(path)?.state;
  }

  symlinkResolution(path: string): StoredFileReference | null | undefined {
    return this.readSymlink(path)?.reference;
  }

  private readSymlink(path: string):
    | {
        state: SymlinkTargetState;
        reference: StoredFileReference | null;
      }
    | undefined {
    const node = this.symlinkNodeAt(path);
    if (node === undefined) return undefined;
    const resolution = resolveLinkPath(this.linkTree(), path);
    const live = resolution.kind === 'resolved' ? this.realEntryAt(resolution.path) : undefined;
    if (live === undefined)
      return { state: { targetKind: 'unknown', broken: true }, reference: null };
    const pageLink = docFileSuffix(node.name) !== '';
    const broken =
      node.targetKind === 'unknown'
        ? pageLink !== (live.kind === 'page')
        : live.kind !== node.targetKind;
    return {
      state: { targetKind: live.reference?.kind ?? 'folder', broken },
      reference: broken ? null : live.reference,
    };
  }

  private linkTree(): LinkTree<LinkPosition> {
    return {
      root: { folderId: null, exactFolder: true, exists: true },
      lookupChild: ({ folderId, exactFolder }, name) => {
        if (folderId === undefined) return undefined;
        const fold = foldAssetName(name);
        if (exactFolder) {
          const link = this.replica.symlinkByFold(folderId, fold);
          if (link !== undefined) return link;
          const folder = this.replica.folderChild(folderId, name);
          if (folder !== undefined)
            return { node: { folderId: folder.folderId, exactFolder: true, exists: true } };
        }
        const exists =
          this.replica.assetByFold(folderId, fold) !== undefined ||
          (exactFolder &&
            this.replica.stemOccupants(folderId, name).some((doc) => doc.name === name));
        const folded = this.replica.folderNamed(folderId, name);
        if (!exists && folded === undefined) return undefined;
        return { node: { folderId: folded?.folderId, exactFolder: false, exists } };
      },
      targetExists: (node) => node?.exists === true,
    };
  }

  async createSymlink(request: SymlinkCreateRequest): Promise<SymlinkCreateResult> {
    const result = await this.withMutationSpan(
      'create',
      'doc',
      () => this.runExclusive(() => this.createSymlinkExclusive(request)),
      singleMutationOutcome,
    );
    if (request.origin !== undefined && !result.ok)
      traceSymlinkMutation(request.origin, 'create', {
        outcome: 'refused',
        refusal: SYMLINK_CREATE_SPAN_REFUSAL[result.reason],
      });
    return result;
  }

  private async createSymlinkExclusive(
    request: SymlinkCreateRequest,
  ): Promise<SymlinkCreateResult> {
    const { path, target } = request;
    const refusal = symlinkRecordRefusal(path, target);
    if (refusal !== undefined) return { ok: false, reason: refusal };
    const { parentPath, leaf } = splitPath(path);
    const parentFolderId = this.realFolderIdAt(parentPath);
    if (parentFolderId === undefined) return { ok: false, reason: 'parent-not-found' };
    const nameFold = foldAssetName(leaf);
    if (this.replica.occupiedFolds(parentFolderId, foldAssetName).has(nameFold))
      return { ok: false, reason: 'name-taken' };
    const checked = this.checkSymlinkTarget(path, target);
    if (!checked.ok) return checked;
    const { targetKind, hops } = checked;

    const row = {
      symlinkId: generateResourceId('symlink'),
      parentFolderId,
      name: leaf,
      nameFold,
      target,
      targetKind,
      createdAt: this.db.now(),
    };
    let copiesForgotten = 0;
    try {
      await this.withCatalogTransaction((conn) => {
        assertBrainMutationAuthority(request.authority);
        this.db.capacity.assertGrowthAllowed('doc-create');
        copiesForgotten = sqlCreateSymlink(this.catalog, conn, row);
        insertCatalogEvent(this.catalog, conn, {
          docId: null,
          folderId: null,
          symlinkId: row.symlinkId,
          op: 'create',
          fromName: null,
          toName: path,
          attribution: request.attribution,
        });
      });
    } catch (err) {
      if (isUniqueViolationOn(err, SYMLINKS_SIBLING_UNIQUE_INDEX))
        return { ok: false, reason: 'name-taken' };
      throw err;
    }
    this.replica.addSymlink(row);
    this.bump();
    if (request.origin !== undefined)
      traceSymlinkMutation(request.origin, 'create', {
        outcome: 'ok',
        target_kind: targetKind,
        dangling: targetKind === 'unknown',
        hops,
        ...(copiesForgotten > 0 ? { copies_forgotten: copiesForgotten } : {}),
      });
    return { ok: true, record: { symlinkId: row.symlinkId, path, target, targetKind } };
  }

  checkSymlinkTarget(
    path: string,
    target: string,
  ):
    | { readonly ok: true; readonly targetKind: SymlinkTargetKind; readonly hops: number }
    | { readonly ok: false; readonly reason: SymlinkCreateRefusal } {
    if (target.length === 0) return { ok: false, reason: 'invalid-path' };
    if (isAbsoluteLinkTarget(target)) return { ok: false, reason: 'absolute-target' };
    const { parentPath, leaf } = splitPath(path);
    const resolution = resolveLinkPath(
      { ...this.linkTree(), proposedLink: { path, target } },
      path,
    );
    if (resolution.kind === 'loop' || resolution.kind === 'outside-project')
      return { ok: false, reason: resolution.kind };
    if (isReservedPath(resolution.path)) return { ok: false, reason: 'reserved-path' };
    const targetKind: SymlinkTargetKind =
      resolution.kind === 'dangling'
        ? 'unknown'
        : (this.realEntryAt(resolution.path)?.kind ?? 'unknown');
    if (targetKind !== 'unknown' && (docFileSuffix(leaf) !== '') !== (targetKind === 'page'))
      return { ok: false, reason: 'kind-mismatch' };
    if (targetKind === 'folder' && isAncestorOrSelf(resolution.path, parentPath))
      return { ok: false, reason: 'into-own-ancestor' };
    return { ok: true, targetKind, hops: resolution.hops };
  }

  async repointSymlink(request: SymlinkRepointRequest): Promise<SymlinkRepointResult> {
    const result = await this.withMutationSpan(
      'rename',
      'doc',
      () => this.runExclusive(() => this.repointSymlinkExclusive(request)),
      singleMutationOutcome,
    );
    if (request.origin !== undefined && !result.ok && result.reason !== 'not-found')
      traceSymlinkMutation(request.origin, 'repoint', {
        outcome: 'refused',
        refusal: SYMLINK_CREATE_SPAN_REFUSAL[result.reason],
      });
    return result;
  }

  private async repointSymlinkExclusive(
    request: SymlinkRepointRequest,
  ): Promise<SymlinkRepointResult> {
    const source = this.symlinkNodeAt(request.path);
    if (source === undefined) return { ok: false, reason: 'not-found' };
    const checked = this.checkSymlinkTarget(request.path, request.target);
    if (!checked.ok) return checked;
    const path = this.replica.pathOf(source);
    await this.withCatalogTransaction((conn) => {
      assertBrainMutationAuthority(request.authority);
      sqlRepointSymlink(this.catalog, conn, {
        symlinkId: source.symlinkId,
        target: request.target,
        targetKind: checked.targetKind,
      });
      insertCatalogEvent(this.catalog, conn, {
        docId: null,
        folderId: null,
        symlinkId: source.symlinkId,
        op: 'replace',
        fromName: path,
        toName: path,
        attribution: request.attribution,
      });
    });
    this.replica.repointSymlink(source.symlinkId, request.target, checked.targetKind);
    this.bump();
    if (request.origin !== undefined)
      traceSymlinkMutation(request.origin, 'repoint', {
        outcome: 'ok',
        target_kind: checked.targetKind,
        dangling: checked.targetKind === 'unknown',
        hops: checked.hops,
      });
    return {
      ok: true,
      record: {
        symlinkId: source.symlinkId,
        path,
        target: request.target,
        targetKind: checked.targetKind,
      },
    };
  }

  async removeSymlink(request: SymlinkRemoveRequest): Promise<SymlinkRemoveResult> {
    return this.withMutationSpan(
      'delete',
      'doc',
      () => this.runExclusive(() => this.removeSymlinkExclusive(request)),
      singleMutationOutcome,
    );
  }

  private deleteSymlinkInTransaction(
    conn: BrainTransaction,
    record: SymlinkRecord,
    attribution: DocMutationAttribution,
  ): void {
    sqlDeleteSymlink(this.catalog, conn, record.symlinkId);
    insertCatalogEvent(this.catalog, conn, {
      docId: null,
      folderId: null,
      symlinkId: record.symlinkId,
      op: 'delete',
      fromName: record.path,
      toName: null,
      attribution,
    });
  }

  private async removeSymlinkExclusive(
    request: SymlinkRemoveRequest,
  ): Promise<SymlinkRemoveResult> {
    const source = this.symlinkNodeAt(request.path);
    if (source === undefined || !occupiedBy(source.symlinkId, request.expectedSymlinkId))
      return { ok: false, reason: 'not-found' };
    const record = this.symlinkRecordOf(source);
    await this.withCatalogTransaction((conn) => {
      assertBrainMutationAuthority(request.authority);
      this.deleteSymlinkInTransaction(conn, record, request.attribution);
    });
    this.replica.removeSymlink(source.symlinkId);
    this.bump();
    if (request.origin !== undefined)
      traceSymlinkMutation(request.origin, 'remove', {
        outcome: 'ok',
        target_kind: record.targetKind,
      });
    return { ok: true, record };
  }

  async renameSymlink(request: SymlinkRenameRequest): Promise<SymlinkRenameResult> {
    return this.withMutationSpan(
      'rename',
      'doc',
      () => this.runExclusive(() => this.renameSymlinkExclusive(request)),
      singleMutationOutcome,
    );
  }

  private async renameSymlinkExclusive(
    request: SymlinkRenameRequest,
  ): Promise<SymlinkRenameResult> {
    const source = this.symlinkNodeAt(request.from);
    if (source === undefined) return { ok: false, reason: 'not-found' };
    if (!symlinkPathIsValid(request.to)) return { ok: false, reason: 'invalid-path' };
    if (isReservedLinkPath(request.to)) return { ok: false, reason: 'reserved-path' };
    const { parentPath, leaf } = splitPath(request.to);
    const parentFolderId = this.realFolderIdAt(parentPath);
    if (parentFolderId === undefined) return { ok: false, reason: 'parent-not-found' };
    const nameFold = foldAssetName(leaf);
    const occupant = this.replica.symlinkByFold(parentFolderId, nameFold);
    if (
      occupant?.symlinkId !== source.symlinkId &&
      this.replica.occupiedFolds(parentFolderId, foldAssetName).has(nameFold)
    )
      return { ok: false, reason: 'name-taken' };
    const from = this.replica.pathOf(source);
    const destination = { parentFolderId, name: leaf, nameFold };
    try {
      await this.withCatalogTransaction((conn) => {
        assertBrainMutationAuthority(request.authority);
        sqlRenameSymlink(this.catalog, conn, { symlinkId: source.symlinkId, ...destination });
        insertCatalogEvent(this.catalog, conn, {
          docId: null,
          folderId: null,
          symlinkId: source.symlinkId,
          op: 'rename',
          fromName: from,
          toName: request.to,
          attribution: request.attribution,
        });
      });
    } catch (err) {
      if (isUniqueViolationOn(err, SYMLINKS_SIBLING_UNIQUE_INDEX))
        return { ok: false, reason: 'name-taken' };
      throw err;
    }
    this.replica.moveSymlink(source.symlinkId, destination);
    this.bump();
    if (request.origin !== undefined)
      traceSymlinkMutation(request.origin, 'rename', {
        outcome: 'ok',
        target_kind: source.targetKind,
      });
    return {
      ok: true,
      from,
      record: { ...this.symlinkRecordOf(source), path: request.to },
    };
  }

  private symlinkNodeAt(path: string): ReplicaSymlinkNode | undefined {
    const { parentPath, leaf } = splitPath(path);
    const parent = this.realFolderIdAt(parentPath);
    return parent === undefined
      ? undefined
      : this.replica.symlinkByFold(parent, foldAssetName(leaf));
  }

  private symlinkRecordOf(node: ReplicaSymlinkNode): SymlinkRecord {
    return {
      symlinkId: node.symlinkId,
      path: this.replica.pathOf(node),
      target: node.target,
      targetKind: node.targetKind,
    };
  }

  private realFolderIdAt(path: string): string | null | undefined {
    if (path === '') return null;
    return this.replica.resolveFolder(path)?.folderId;
  }

  private realEntryAt(path: string):
    | {
        readonly kind: Exclude<SymlinkTargetKind, 'unknown'>;
        readonly reference: StoredFileReference | null;
      }
    | undefined {
    if (path === '') return { kind: 'folder', reference: null };
    const folder = this.replica.resolveFolder(path);
    if (folder !== undefined)
      return { kind: 'folder', reference: { kind: 'folder', id: folder.folderId } };
    const doc = this.replica.resolveDoc(path);
    if (doc !== undefined)
      return {
        kind: docFileSuffix(doc.name) === '' ? 'file' : 'page',
        reference: { kind: 'document', id: doc.id },
      };
    const asset = this.liveAssetAt(path);
    return asset === undefined
      ? undefined
      : { kind: 'file', reference: { kind: 'asset', id: asset.assetId } };
  }

  private folderIdFor(folder: string): string | null | undefined {
    if (folder === '') return null;
    return this.replica.resolveFolderByFold(folder)?.folderId;
  }

  private assetRefOf(node: ReplicaAssetNode): AssetRecordRef {
    return {
      assetId: node.assetId,
      path: this.replica.pathOf(node),
      name: node.name,
      sha256: node.sha256,
      digestKind: node.digestKind,
      partSize: node.partSize,
      storedKey: node.storedKey,
      ext: node.ext,
      byteLength: node.byteLength,
      contentType: node.contentType,
      executable: node.executable,
      scanVerdict: node.scanVerdict,
    };
  }

  private readonly discardListeners = new Set<(discards: readonly UploadMove[]) => void>();

  onUploadsDiscarded(listener: (discards: readonly UploadMove[]) => void): () => void {
    this.discardListeners.add(listener);
    return () => {
      this.discardListeners.delete(listener);
    };
  }

  private notifyDiscards(discards: readonly UploadMove[]): void {
    if (discards.length === 0) return;
    for (const listener of this.discardListeners) {
      try {
        listener(discards);
      } catch (err) {
        log.warn(
          { error_kind: classifyOperationError(err) },
          'upload discard listener threw; notifying the rest',
        );
      }
    }
  }

  private assetOccupantAt(path: string, source: ReplicaAssetNode | undefined): string | undefined {
    return source?.assetId ?? this.uploadEntryAt(path)?.assetId;
  }

  private uploadEntryAt(path: string): ReplicaUploadNode | undefined {
    const { parentPath, leaf } = splitPath(path);
    const parent = this.folderIdFor(parentPath);
    if (parent === undefined) return undefined;
    return this.replica.uploadByFold(parent, foldAssetName(leaf));
  }

  resolveUploadEntry(path: string): UploadEntryState | undefined {
    const node = this.uploadEntryAt(path);
    return node === undefined ? undefined : { state: node.state };
  }

  resolveUploadEntryById(assetId: string): HeldUploadEntry | undefined {
    const node = this.replica.uploadByAsset(assetId);
    return node === undefined ? undefined : { state: node.state, name: node.name };
  }

  uploadPath(upload: UploadRecord): string | undefined {
    if (upload.folderSync !== undefined) return undefined;
    if (upload.replaceExpectedEtag !== null) {
      const target = this.replica.assetByIdentity(upload.assetId);
      return target === undefined ? undefined : this.replica.pathOf(target);
    }
    if (upload.parentFolderId !== null && !this.replica.folderById(upload.parentFolderId))
      return undefined;
    return this.replica.pathOf({ name: upload.name, parentFolderId: upload.parentFolderId });
  }

  private settleReplicaUpload(before: UploadRecord, after: UploadRecord): void {
    if (isHeldEntry(before)) this.replica.removeUpload(before.assetId);
    if (isHeldEntry(after)) this.replica.addUpload(uploadRowOf(after));
  }

  private moveUploadInTx(
    conn: BrainTransaction,
    before: UploadRecord,
    event: UploadEventKind,
    now: number,
  ): UploadEventResult {
    return sqlApplyUploadEvent(conn, this.brainId, before, event, now);
  }

  private expireIfDueInTx(
    conn: BrainTransaction,
    upload: UploadRecord,
    now: number,
  ): { readonly upload: UploadRecord; readonly discard?: UploadMove } {
    if (upload.state !== 'uploading' || now < Math.min(upload.expiresAt, upload.hardExpiresAt))
      return { upload };
    const expired = this.moveUploadInTx(conn, upload, uploadExpiryEvent(upload), now);
    return expired.kind === 'moved' ? { upload: expired.after, discard: expired } : { upload };
  }

  private discardUploadsUnder(conn: BrainTransaction, folderId: string): UploadMove[] {
    const now = this.db.now();
    const discards: UploadMove[] = [];
    for (const held of sqlHeldUploadsUnder(conn, this.brainId, folderId)) {
      const moved = this.moveUploadInTx(conn, held, 'folder-delete', now);
      if (moved.kind === 'moved') discards.push(moved);
    }
    return discards;
  }

  private discardUploadEntryInTx(conn: BrainTransaction, uploadId: string): UploadMove {
    const stored = sqlReadUpload(conn, this.brainId, uploadId);
    if (stored === undefined) throw new Error(`Upload disappeared before deletion: ${uploadId}`);
    const deleted = this.moveUploadInTx(conn, stored, 'member-delete', this.db.now());
    if (deleted.kind !== 'moved')
      throw new Error(`Upload ${uploadId} refused deletion: ${deleted.kind}`);
    return deleted;
  }

  private async discardUploadEntryExclusive(
    request: AssetRecordDeleteRequest,
  ): Promise<AssetRecordDeleteResult> {
    const { path, attribution } = request;
    const node = this.uploadEntryAt(path);
    if (node === undefined) return { ok: false, reason: 'not-found' };
    const now = this.db.now();
    const outcome = await this.withUploadTransaction((conn) => {
      assertBrainMutationAuthority(request.authority);
      const stored = sqlReadUpload(conn, this.brainId, node.uploadId);
      if (stored === undefined) return undefined;
      const settled = this.expireIfDueInTx(conn, stored, now);
      if (settled.upload.state === 'unfinished')
        request.beforeDelete?.({
          kind: 'asset',
          state: 'unfinished',
          id: settled.upload.assetId,
          parentFolderId: settled.upload.parentFolderId,
          path,
          size: settled.upload.declaredSize,
          assetClass: settled.upload.declaredExt,
          createdAt: settled.upload.createdAt,
          updatedAt: settled.upload.lastProgressAt,
        });
      const deleted = this.moveUploadInTx(conn, settled.upload, 'member-delete', now);
      const discards = settled.discard === undefined ? [] : [settled.discard];
      if (deleted.kind === 'moved') discards.push(deleted);
      return {
        stored,
        deleted,
        discards,
        last: deleted.kind === 'moved' ? deleted.after : settled.upload,
      };
    });
    if (outcome === undefined) return { ok: false, reason: 'not-found' };
    this.settleReplicaUpload(outcome.stored, outcome.last);
    this.bump();
    this.notifyDiscards(outcome.discards);
    if (outcome.deleted.kind === 'refused')
      return outcome.deleted.refusal === 'uploading'
        ? { ok: false, reason: 'uploading' }
        : { ok: false, reason: 'not-found' };
    if (outcome.deleted.kind === 'moved')
      log.info(
        {
          event: 'asset.upload.entry-deleted',
          brainId: this.brainId,
          uploadId: outcome.stored.uploadId,
          actor: attribution.onBehalfOf ?? attribution.actor,
          session: attribution.session,
          holder: outcome.stored.uploadedBy,
        },
        'a member deleted a didn’t-finish upload entry',
      );
    return { ok: true, path };
  }

  async readUpload(uploadId: string): Promise<UploadRecord | undefined> {
    return this.db.transaction((conn) => sqlReadUpload(conn, this.brainId, uploadId));
  }

  async readUploadByPartTokenHash(hash: string): Promise<UploadRecord | undefined> {
    return this.db.transaction((conn) => sqlReadUploadByPartTokenHash(conn, this.brainId, hash));
  }

  async readPrincipalDisplay(principalId: string): Promise<UploadPrincipalDisplay | undefined> {
    return this.db.transaction((conn) => sqlReadPrincipalDisplay(conn, principalId));
  }

  async listUploadsStartedBy(
    query: UploadsStartedByQuery & {
      readonly after?: UploadPagePosition;
      readonly limit: number;
    },
  ): Promise<UploadsStartedByPage> {
    return this.db.transaction((conn) => sqlListUploadsStartedBy(conn, this.brainId, query));
  }

  async countUploadsStartedBy(query: UploadsStartedByQuery): Promise<number> {
    return this.db.transaction((conn) => sqlCountUploadsStartedBy(conn, this.brainId, query));
  }

  async recordRequestPageAnswer(
    answer: UploadRequestPageAnswer,
  ): Promise<UploadRequestPageAnswerResult> {
    return this.runExclusive(async () => {
      const path = this.pathForId(answer.documentId);
      if (path === undefined) return { kind: 'document-not-found' };
      const { parentPath, leaf: name } = splitPath(path);
      const parentFolderId = this.folderIdFor(parentPath);
      if (parentFolderId === undefined) return { kind: 'folder-not-found' };
      const upload: UploadRecord = {
        uploadId: answer.uploadId,
        assetId: answer.uploadId,
        replaceExpectedEtag: null,
        state: 'complete',
        reason: null,
        endCause: null,
        mode: 'single',
        declaredSize: answer.size,
        declaredContentType: 'text/markdown',
        declaredExt: 'text',
        demotedFromDocId: null,
        admittedExt: null,
        admittedContentType: null,
        parentFolderId,
        name,
        nameFold: foldAssetName(name),
        sha256Claim: null,
        storedKey: null,
        r2UploadId: null,
        partSize: answer.size,
        partCount: 1,
        uploadedBy: answer.uploadedBy,
        uploadedVia: answer.uploadedVia ?? null,
        idempotencyKey: null,
        requestHash: null,
        result: answer.result(path, name),
        createdAt: answer.now,
        lastProgressAt: answer.now,
        expiresAt: answer.now,
        hardExpiresAt: answer.now,
        endedAt: answer.now,
        abortAfter: null,
        usageBefore: null,
        channel: answer.channel,
        requestId: answer.requestId,
        agentHold: false,
        partSha256Claims: null,
        partToken: null,
        supersededPartTokenHash: null,
      };
      await this.withUploadTransaction((conn) => sqlInsertUpload(conn, this.brainId, upload));
      return { kind: 'recorded', upload };
    });
  }

  async replaceUploadPartToken(
    uploadId: string,
    token: UploadPartTokenRecord,
  ): Promise<UploadPartTokenResult> {
    return this.runExclusive(() =>
      this.withUploadTransaction((conn): UploadPartTokenResult => {
        const upload = sqlReadUpload(conn, this.brainId, uploadId);
        if (upload === undefined) return { kind: 'not-found' };
        if (!sqlSetUploadPartToken(conn, this.brainId, uploadId, token))
          return {
            kind: 'refused',
            refusal: upload.state === 'complete' ? 'complete' : 'ended',
            upload,
          };
        return { kind: 'issued', upload: { ...upload, partToken: token } };
      }),
    );
  }

  async readUploadParts(uploadId: string): Promise<readonly UploadPartRecord[]> {
    return this.db.transaction((conn) => sqlReadParts(conn, uploadId));
  }

  async reserveUpload(request: UploadReserveRequest): Promise<UploadReserveResult> {
    return this.runExclusive(() => this.reserveUploadExclusive(request));
  }

  async readUploadByKey(uploadedBy: string, key: string): Promise<UploadRecord | undefined> {
    return this.db.transaction((conn) => sqlReadUploadByKey(conn, this.brainId, uploadedBy, key));
  }

  async replayUploadKey(request: UploadKeyReplayRequest): Promise<UploadKeyReplay | undefined> {
    return this.runExclusive(async () => {
      const keyed = await this.keyedUpload(request);
      return keyed.kind === 'unanswered' ? undefined : keyed;
    });
  }

  private async keyedUpload(
    request: Omit<UploadKeyReplayRequest, 'idempotencyKey'> & {
      readonly idempotencyKey: string | undefined;
    },
  ): Promise<UploadKeyReplay | { readonly kind: 'unanswered'; readonly staleReceipt?: string }> {
    const key = request.idempotencyKey;
    const existing =
      key === undefined
        ? undefined
        : await this.db.transaction((conn) =>
            sqlReadUploadByKey(conn, this.brainId, request.uploadedBy, key),
          );
    if (existing === undefined) return { kind: 'unanswered' };
    const recordedHash = existing.requestHash;
    if (
      existing.agentHold !== request.agentHold ||
      (existing.partSha256Claims !== null) !== request.descriptorsRequested ||
      (recordedHash !== request.requestHash &&
        (recordedHash === null || !request.formerRequestHashes?.includes(recordedHash)))
    )
      return { kind: 'key-reused' };
    if (this.landedAssetIsGone(existing))
      return { kind: 'unanswered', staleReceipt: existing.uploadId };
    return {
      kind: 'replayed',
      upload: existing,
      path: this.uploadPath(existing) ?? existing.name,
    };
  }

  private landedAssetIsGone(upload: UploadRecord): boolean {
    return (
      upload.state === 'complete' &&
      upload.folderSync === undefined &&
      this.replica.assetByIdentity(upload.assetId) === undefined
    );
  }

  private async reserveUploadExclusive(
    request: UploadReserveRequest,
  ): Promise<UploadReserveResult> {
    const keyed = await this.keyedUpload({
      ...request,
      agentHold: request.agentHold === true,
      descriptorsRequested: request.partSha256Claims !== undefined,
    });
    if (keyed.kind !== 'unanswered') return keyed;
    const { staleReceipt } = keyed;
    const target = request.target;
    const base: UploadBase = {
      uploadId: request.uploadId,
      state: 'uploading',
      reason: null,
      endCause: null,
      mode: request.mode,
      declaredSize: request.declaredSize,
      declaredContentType: request.declaredContentType,
      declaredExt: request.declaredExt,
      admittedExt: null,
      admittedContentType: null,
      storedKey: null,
      r2UploadId: null,
      partSize: request.partSize,
      partCount: request.partCount,
      uploadedBy: request.uploadedBy,
      uploadedVia: request.uploadedVia ?? null,
      idempotencyKey: request.idempotencyKey ?? null,
      requestHash: request.requestHash,
      result: null,
      createdAt: request.now,
      lastProgressAt: request.now,
      expiresAt: Math.min(request.expiresAt, request.hardExpiresAt),
      hardExpiresAt: request.hardExpiresAt,
      endedAt: null,
      abortAfter: null,
      usageBefore: null,
      channel: request.channel ?? null,
      requestId: request.attempt?.requestId ?? null,
      agentHold: request.agentHold === true,
      partSha256Claims: request.partSha256Claims ?? null,
      partToken: request.partToken ?? null,
      supersededPartTokenHash: null,
    };
    if (target.kind === 'folder-sync') {
      const upload: UploadRecord = {
        ...base,
        assetId: target.assetId,
        replaceExpectedEtag: null,
        parentFolderId: null,
        name: target.filename,
        nameFold: foldAssetName(target.filename),
        sha256Claim: target.sha256Claim,
        storedKey: target.storedKey,
        demotedFromDocId: null,
        folderSync: target.association,
      };
      const { parentPath, leaf } = splitPath(target.path);
      const admitted = await this.withUploadTransaction((conn) => {
        request.assertCurrent();
        const admission = this.admitInTx(conn, request, {
          ...upload,
          demotedFromDocId: this.demotedPageIn(conn, target, this.folderIdFor(parentPath), leaf),
        });
        if (admission.kind === 'fits') sqlInsertUpload(conn, this.brainId, admission.upload);
        return admission;
      });
      if (admitted.kind !== 'fits') return admitted;
      return { kind: 'created', upload: admitted.upload, path: target.path };
    }
    if (target.kind === 'replace') {
      const node = this.replica.assetByIdentity(target.assetId);
      if (node === undefined)
        return this.replica.uploadByAsset(target.assetId) === undefined
          ? { kind: 'asset-not-found' }
          : { kind: 'asset-uploading' };
      const current = this.assetRefOf(node);
      if (assetEtagOf(current) !== target.expectedEtag)
        return { kind: 'precondition-failed', current };
      const upload: UploadRecord = {
        ...base,
        assetId: node.assetId,
        replaceExpectedEtag: target.expectedEtag,
        parentFolderId: node.parentFolderId,
        name: node.name,
        nameFold: node.nameFold,
        sha256Claim: target.sha256Claim ?? null,
        demotedFromDocId: null,
      };
      const admitted = await this.withUploadTransaction((conn) => {
        request.assertCurrent();
        const admission = this.admitInTx(conn, request, upload);
        if (admission.kind === 'fits') sqlInsertUpload(conn, this.brainId, admission.upload);
        return admission;
      });
      if (admitted.kind !== 'fits') return admitted;
      return { kind: 'created', upload: admitted.upload, path: current.path };
    }
    const naming = {
      filename: target.filename,
      sniffedExt: request.declaredExt,
      intake: target.intake,
      now: new Date(request.now),
    };
    const proposal = this.resolveAssetNameIn(naming, undefined);
    if (!proposal.ok) return { kind: 'name-refused', reason: proposal.reason };
    const ancestors = this.resolveOrPlanAncestors(target.folder, 'folded');
    const settled = ancestors.missingFolders.length === 0 ? ancestors.parentFolderId : undefined;
    const clashesWith = takesPasteName(naming)
      ? ancestors.clash
      : this.clashAt(ancestors, proposal.name);
    if (
      clashesWith !== undefined &&
      !(
        target.matchCollisionCandidates &&
        clashesWith === joinFolderPath(ancestors.path, proposal.name)
      )
    )
      return { kind: 'name-refused', reason: 'case-clash', clashesWith };
    if (this.newFolderLandsOnFile(ancestors.missingFolders)) return { kind: 'name-collision' };
    if (settled !== undefined && target.sha256Claim !== undefined) {
      const match = target.matchCollisionCandidates
        ? this.matchingImport(settled, proposal.name, target.sha256Claim)
        : this.sameBytesAtRequestedName(settled, naming, proposal.fold, target.sha256Claim);
      if (match !== undefined) {
        const asset = this.assetRefOf(match);
        if (request.attempt !== undefined)
          await this.recordDedupedAttempt(request.attempt, base, {
            node: match,
            ref: asset,
            sha256Claim: target.sha256Claim,
          });
        return { kind: 'deduped', asset };
      }
    }
    if (settled !== undefined) {
      const held = this.replica.uploadByFold(settled, proposal.fold);
      if (held?.state === 'unfinished')
        return this.takeOverUpload(held, base, target, request, staleReceipt);
    }
    const resolved = this.resolveAssetNameIn(naming, settled);
    if (!resolved.ok) return { kind: 'name-refused', reason: resolved.reason };
    if (keepsExactName(naming) && resolved.fold !== proposal.fold)
      return { kind: 'name-refused', reason: 'name-taken' };
    const path = joinFolderPath(ancestors.path, resolved.name);
    if (!validateDestinationPath(path).ok) return { kind: 'name-refused', reason: 'invalid-name' };
    if (isReservedPath(path)) return { kind: 'name-refused', reason: 'reserved-path' };
    const upload: UploadRecord = {
      ...base,
      assetId: target.assetId,
      replaceExpectedEtag: null,
      parentFolderId: ancestors.parentFolderId,
      name: resolved.name,
      nameFold: resolved.fold,
      sha256Claim: target.sha256Claim ?? null,
      demotedFromDocId: null,
    };
    let admitted: UploadAdmission;
    try {
      admitted = await this.withUploadTransaction((conn) => {
        request.assertCurrent();
        const admission = this.admitInTx(conn, request, {
          ...upload,
          demotedFromDocId: this.demotedPageIn(conn, target, settled, resolved.name),
        });
        if (admission.kind !== 'fits') return admission;
        if (staleReceipt !== undefined) sqlRetireUploadKey(conn, this.brainId, staleReceipt);
        insertFolderRows(this.catalog, conn, ancestors.missingFolders);
        sqlInsertUpload(conn, this.brainId, admission.upload);
        return admission;
      });
    } catch (err) {
      if (isUniqueViolationOn(err, UPLOADS_HELD_NAME_UNIQUE_INDEX))
        return { kind: 'name-refused', reason: 'name-taken' };
      throw err;
    }
    if (admitted.kind !== 'fits') return admitted;
    for (const folder of ancestors.missingFolders) this.replica.addFolder(folder);
    this.replica.addUpload(uploadRowOf(admitted.upload));
    this.bump();
    return { kind: 'created', upload: admitted.upload, path };
  }

  private demotedPageIn(
    conn: BrainTransaction,
    target: { readonly demotesPage?: true | undefined },
    parentFolderId: string | null | undefined,
    name: string,
  ): string | null {
    if (target.demotesPage !== true || parentFolderId === undefined) return null;
    return sqlDeletedDocumentAt(conn, this.brainId, parentFolderId, name);
  }

  private async recordDedupedAttempt(
    attempt: UploadRequestAttempt,
    base: UploadBase,
    asset: {
      readonly node: ReplicaAssetNode;
      readonly ref: AssetRecordRef;
      readonly sha256Claim: string;
    },
  ): Promise<void> {
    const upload: UploadRecord = {
      ...base,
      state: 'complete',
      idempotencyKey: null,
      partToken: null,
      result: attempt.dedupedResult(asset.ref),
      endedAt: base.createdAt,
      assetId: asset.node.assetId,
      replaceExpectedEtag: null,
      parentFolderId: asset.node.parentFolderId,
      name: asset.node.name,
      nameFold: asset.node.nameFold,
      sha256Claim: asset.sha256Claim,
      demotedFromDocId: null,
    };
    await this.withUploadTransaction((conn) => sqlInsertUpload(conn, this.brainId, upload));
  }

  private overCap(
    open: ReturnType<typeof sqlCountOpenUploads>,
    caps: UploadReserveRequest['caps'],
  ): Extract<UploadReserveResult, { kind: 'over-cap' }> | undefined {
    if (open.member >= caps.perMember)
      return open.memberAgentHolds === 0
        ? { kind: 'over-cap', scope: 'member' }
        : { kind: 'over-cap', scope: 'member', agentHolds: open.memberAgentHolds };
    if (open.brain >= caps.perBrain) return { kind: 'over-cap', scope: 'project' };
    return undefined;
  }

  private admitInTx(
    conn: BrainTransaction,
    request: UploadReserveRequest,
    upload: UploadRecord,
  ): UploadAdmission {
    if (request.refusesNewUpload?.() === true) return { kind: 'storage-limit-reached' };
    const overCap = this.overCap(
      sqlCountOpenUploads(conn, this.brainId, request.uploadedBy),
      request.caps,
    );
    if (overCap !== undefined) return overCap;
    return this.quotaInTx(conn, upload, request.quota);
  }

  private quotaInTx(
    conn: BrainTransaction,
    upload: UploadRecord,
    quota: UploadQuota,
  ): UploadAdmission {
    const usage = sqlReadStorageUsage(conn, this.brainId);
    const over = storageQuotaExceeded(usage, upload.declaredSize, quota);
    if (over === undefined) return { kind: 'fits', upload: { ...upload, usageBefore: usage } };
    return { kind: 'over-quota', ...over, reservedBytes: usage.reservedBytes };
  }

  private async storageQuotaRefusal(
    request: ExecCatalogRequest,
  ): Promise<ExecCatalogPlan | undefined> {
    const quota = this.storageQuota;
    const stored = [...(request.importedAssets ?? []), ...(request.replacedAssets ?? [])];
    const [first] = stored;
    if (quota === undefined || request.enforceStorageQuota !== true || first === undefined)
      return undefined;
    const added = new Map(
      stored.map((file) => [contentAddressedAssetLeaf(file.sha256, file.ext), file.byteLength]),
    );
    return this.db.transaction((conn): ExecCatalogPlan | undefined => {
      let requestedBytes = 0;
      for (const [storedKey, byteLength] of added)
        if (!sqlStoredObjectRecorded(conn, this.brainId, storedKey)) requestedBytes += byteLength;
      const over = storageQuotaExceeded(
        sqlReadStorageUsage(conn, this.brainId),
        requestedBytes,
        quota,
      );
      return over === undefined
        ? undefined
        : {
            ok: false,
            reason: 'storage-quota-exceeded',
            subject: first.path,
            requestedBytes,
            ...over,
          };
    });
  }

  private async takeOverUpload(
    held: ReplicaUploadNode,
    base: UploadBase,
    target: Extract<UploadReserveTarget, { kind: 'create' }>,
    request: UploadReserveRequest,
    staleReceipt: string | undefined,
  ): Promise<UploadReserveResult> {
    const taken = await this.withUploadTransaction((conn) => {
      request.assertCurrent();
      const before = sqlReadUpload(conn, this.brainId, held.uploadId);
      if (before === undefined) return undefined;
      const step = decideUploadEvent(before.state, 'takeover');
      if (step.kind !== 'move') return undefined;
      const admitted = this.admitInTx(conn, request, {
        ...base,
        assetId: before.assetId,
        replaceExpectedEtag: null,
        parentFolderId: before.parentFolderId,
        name: before.name,
        nameFold: before.nameFold,
        sha256Claim: target.sha256Claim ?? null,
        demotedFromDocId: this.demotedPageIn(conn, target, before.parentFolderId, before.name),
      });
      if (admitted.kind !== 'fits') return admitted;
      if (staleReceipt !== undefined) sqlRetireUploadKey(conn, this.brainId, staleReceipt);
      const next: AdmittedUploadRecord =
        before.abortAfter === null
          ? admitted.upload
          : {
              ...admitted.upload,
              r2UploadId: before.r2UploadId,
              storedKey: before.storedKey,
              abortAfter: before.abortAfter,
            };
      sqlRebindUpload(conn, this.brainId, before.uploadId, next);
      return { kind: 'rebound' as const, before, next };
    });
    if (taken === undefined) return { kind: 'name-refused', reason: 'name-taken' };
    if (taken.kind !== 'rebound') return taken;
    this.settleReplicaUpload(taken.before, taken.next);
    this.bump();
    return {
      kind: 'created',
      upload: taken.next,
      path: this.uploadPath(taken.next) ?? taken.next.name,
      previous: taken.before,
    };
  }

  async settleUploadExpiry(uploadId: string, now: number): Promise<UploadEventResult> {
    return this.runExclusive(async () => {
      const outcome = await this.withUploadTransaction((conn): UploadEventResult => {
        const before = sqlReadUpload(conn, this.brainId, uploadId);
        if (before === undefined) return { kind: 'not-found' };
        const settled = this.expireIfDueInTx(conn, before, now);
        return settled.discard === undefined
          ? { kind: 'unchanged', upload: before }
          : { kind: 'moved', ...settled.discard };
      });
      if (outcome.kind === 'moved') {
        this.settleReplicaUpload(outcome.before, outcome.after);
        this.bump();
      }
      return outcome;
    });
  }

  applyUploadEvent(
    uploadId: string,
    event: UploadDirectEvent,
    now: number,
  ): Promise<UploadEventResult> {
    return this.moveUpload(uploadId, event, now, (_conn, moved) => moved);
  }

  startPageImport(uploadId: string, now: number, importing: string): Promise<UploadEventResult> {
    return this.moveUpload(uploadId, 'page-import', now, (conn, moved) => {
      sqlRecordPageImport(conn, this.brainId, uploadId, {
        from: moved.after.result,
        to: importing,
      });
      return { ...moved, after: { ...moved.after, result: importing } };
    });
  }

  private moveUpload(
    uploadId: string,
    event: UploadEventKind,
    now: number,
    alsoInTx: (conn: BrainTransaction, moved: UploadMove) => UploadMove,
  ): Promise<UploadEventResult> {
    return this.runExclusive(async () => {
      const outcome = await this.withUploadTransaction((conn): UploadEventResult => {
        const before = sqlReadUpload(conn, this.brainId, uploadId);
        if (before === undefined) return { kind: 'not-found' };
        const moved = this.moveUploadInTx(conn, before, event, now);
        return moved.kind === 'moved' ? { kind: 'moved', ...alsoInTx(conn, moved) } : moved;
      });
      if (outcome.kind === 'moved') {
        this.settleReplicaUpload(outcome.before, outcome.after);
        if (outcome.effects.listing !== 'none') this.bump();
      }
      return outcome;
    });
  }

  async leaseUploadPart(input: UploadPartLeaseRequest): Promise<UploadLeaseResult> {
    return this.runExclusive(() =>
      this.withUploadTransaction((conn): UploadLeaseResult => {
        const upload = sqlReadUpload(conn, this.brainId, input.uploadId);
        if (upload === undefined) return { kind: 'not-found' };
        const step = decideUploadEvent(upload.state, 'part');
        if (step.kind === 'refuse') return { kind: 'refused', refusal: step.refusal, upload };
        const held = sqlReadParts(conn, input.uploadId).find(
          (part) => part.partNumber === input.partNumber,
        );
        const busyUntil = held?.leaseToken === null ? 0 : (held?.leaseExpiresAt ?? 0);
        if (busyUntil > input.now)
          return { kind: 'busy', upload, retryAfterMs: busyUntil - input.now };
        if (input.partMatches?.(held !== undefined && held.sha256 !== null) === false)
          return { kind: 'precondition-failed' };
        sqlLeasePart(conn, input.uploadId, input.partNumber, input.token, input.leaseExpiresAt);
        if (upload.agentHold)
          sqlSlideUploadExpiry(
            conn,
            this.brainId,
            input.uploadId,
            input.now,
            input.now + input.agentHoldMs,
          );
        return { kind: 'leased', upload, retried: held !== undefined };
      }),
    );
  }

  async releaseUploadPart(uploadId: string, partNumber: number, token: string): Promise<void> {
    await this.db.transaction((conn) => sqlReleasePart(conn, uploadId, partNumber, token));
  }

  async recordUploadPart(receipt: UploadPartReceipt): Promise<UploadRecordPartResult> {
    return this.runExclusive(() =>
      this.withUploadTransaction((conn): UploadRecordPartResult => {
        const storedKey = receipt.admitted?.storedKey;
        if (storedKey != null) sqlRecordStoredObject(conn, this.brainId, storedKey, receipt.size);
        const upload = sqlReadUpload(conn, this.brainId, receipt.uploadId);
        if (upload === undefined) return { kind: 'not-found' };
        const step = decideUploadEvent(upload.state, 'part');
        if (step.kind === 'refuse') return { kind: 'refused', refusal: step.refusal, upload };
        if (!sqlReceivePart(conn, receipt)) return { kind: 'lease-lost', upload };
        if (receipt.admitted !== undefined)
          sqlAdmitUpload(conn, this.brainId, receipt.uploadId, receipt.admitted);
        sqlSlideUploadExpiry(
          conn,
          this.brainId,
          receipt.uploadId,
          receipt.now,
          receipt.now + (upload.agentHold ? receipt.agentHoldMs : receipt.idleExpiryMs),
        );
        return {
          kind: 'recorded',
          upload: sqlReadUpload(conn, this.brainId, receipt.uploadId) ?? upload,
        };
      }),
    );
  }

  setUploadMultipart(
    uploadId: string,
    r2UploadId: string,
    storedKey: string,
    now: number,
  ): Promise<boolean> {
    return alarmSchedulingTransaction(this.db, (conn) =>
      sqlSetUploadMultipart(conn, this.brainId, uploadId, r2UploadId, storedKey, now),
    );
  }

  async forgetUploadParts(uploadId: string, partNumbers: readonly number[]): Promise<void> {
    await this.db.transaction((conn) => sqlForgetParts(conn, uploadId, partNumbers));
  }

  async reclassifyUpload(
    uploadId: string,
    reclassified: { readonly ext: string; readonly contentType: string },
  ): Promise<UploadRecord | undefined> {
    return this.runExclusive(async () => {
      const moved = await this.withUploadTransaction((conn) => {
        const before = sqlReadUpload(conn, this.brainId, uploadId);
        if (before === undefined || before.state !== 'uploading' || before.mode !== 'parts')
          return undefined;
        sqlReclassifyUpload(conn, this.brainId, uploadId, reclassified);
        sqlDropParts(conn, uploadId);
        const after = sqlReadUpload(conn, this.brainId, uploadId);
        return after === undefined ? undefined : { before, after };
      });
      if (moved === undefined) return undefined;
      this.settleReplicaUpload(moved.before, moved.after);
      return moved.before;
    });
  }

  async commitUpload(request: UploadCommitRequest): Promise<UploadCommitResult> {
    return this.runExclusive(() => this.commitUploadExclusive(request));
  }

  private async commitUploadExclusive(request: UploadCommitRequest): Promise<UploadCommitResult> {
    const shareLost = () =>
      request.fallbackStoredKey === undefined
        ? undefined
        : { ...request, storedKey: request.fallbackStoredKey, fallbackStoredKey: undefined };
    const ownCopy = shareLost();
    const before = await this.readUpload(request.uploadId);
    if (before === undefined) return { kind: 'not-found' };
    if (before.folderSync !== undefined) return { kind: 'folder-sync-staged', upload: before };
    const step = decideUploadEvent(before.state, 'complete');
    if (step.kind === 'refuse') return { kind: 'refused', refusal: step.refusal, upload: before };
    if (step.kind === 'stay') return { kind: 'replayed', upload: before };
    const content = {
      sha256: request.digest.value,
      digestKind: storedDigestKind(request.digest),
      partSize: request.digest.kind === 'sha256_parts' ? request.digest.partSize : null,
      storedKey: request.storedKey,
      ext: request.ext,
      byteLength: request.byteLength,
      contentType: request.contentType,
    } as const;
    const replacing =
      before.replaceExpectedEtag === null
        ? undefined
        : this.replica.assetByIdentity(before.assetId);
    if (before.replaceExpectedEtag !== null && replacing === undefined)
      return { kind: 'replace-target-gone' };
    const replaced = replacing === undefined ? undefined : this.assetRefOf(replacing);
    if (replaced !== undefined && assetEtagOf(replaced) !== before.replaceExpectedEtag)
      return { kind: 'precondition-failed', current: replaced };
    const placement = replacing ?? {
      name: before.name,
      nameFold: before.nameFold,
      parentFolderId: before.parentFolderId,
    };
    const path = this.replica.pathOf(placement);
    const fileFields = {
      executable: replaced?.executable ?? NEW_ASSET_FILE_FIELDS.executable,
      scanVerdict: NEW_ASSET_SCAN_VERDICT,
    };
    const record: AssetRecordRef = {
      assetId: before.assetId,
      path,
      name: placement.name,
      ...content,
      ...fileFields,
    };
    const after: UploadRecord = {
      ...before,
      state: 'complete',
      reason: null,
      endCause: null,
      endedAt: request.now,
      result: request.result(record),
    };
    const attribution = {
      ...(request.attribution ?? {
        actor: before.uploadedBy,
        session: before.uploadedVia ?? 'upload',
        onBehalfOf: null,
      }),
      summary: undefined,
      ...(request.writer === undefined ? {} : { writer: request.writer }),
    };
    const newVersion =
      this.recordsAssetVersions &&
      (replaced === undefined || assetEtagOf(replaced) !== assetEtagOf(content));
    let recorded: AssetVersionRow | undefined;
    const committed = await this.withUploadTransaction((conn): boolean | 'share-lost' => {
      request.assertCurrent();
      if (ownCopy !== undefined && !sqlStoredObjectRecorded(conn, this.brainId, request.storedKey))
        return 'share-lost';
      if (replaced === undefined) {
        // oxlint-disable-next-line ok/no-unchecked-executable-bit-write -- upload completion takes the bit from the replaced file or false
        sqlCreateAsset(this.catalog, conn, {
          assetId: before.assetId,
          parentFolderId: before.parentFolderId,
          name: before.name,
          nameFold: before.nameFold,
          ...content,
          ...fileFields,
          demotedFromDocId: before.demotedFromDocId,
          uploadedBy: before.uploadedBy,
          uploadedVia: before.uploadedVia,
          timestamp: request.now,
        });
      } else if (
        // oxlint-disable-next-line ok/no-unchecked-executable-bit-write -- upload completion takes the bit from the replaced file or false
        !sqlReplaceAssetContent(this.catalog, conn, {
          assetId: before.assetId,
          expected: replaced,
          ...content,
          ...fileFields,
          uploadedBy: before.uploadedBy,
          uploadedVia: before.uploadedVia,
          timestamp: request.now,
        })
      ) {
        return false;
      }
      insertCatalogEvent(this.catalog, conn, {
        docId: null,
        folderId: null,
        assetId: before.assetId,
        op: replaced === undefined ? 'create' : 'replace',
        fromName: replaced === undefined ? null : path,
        toName: path,
        attribution,
      });
      if (newVersion)
        recorded = appendAssetVersion(conn, {
          assetId: before.assetId,
          ...content,
          name: record.name,
          ...fileFields,
          source: writtenAssetVersionSource(attribution, request.declaredSource),
          session: attribution.session,
          writer: attribution.writer,
          createdAt: request.now,
        });
      sqlMoveUpload(conn, this.brainId, before, after);
      sqlReleaseAssembledObjectNotKept(conn, this.brainId, before, request.storedKey, request.now);
      sqlDropParts(conn, before.uploadId);
      return true;
    });
    if (committed === 'share-lost' && ownCopy !== undefined)
      return this.commitUploadExclusive(ownCopy);
    if (!committed && replaced !== undefined)
      return { kind: 'precondition-failed', current: replaced };
    this.versionRecorded(recorded);
    this.settleReplicaUpload(before, after);
    if (replacing !== undefined) this.replica.removeAsset(replacing.assetId);
    this.replica.addAsset({
      assetId: record.assetId,
      parentFolderId: placement.parentFolderId,
      name: placement.name,
      nameFold: placement.nameFold,
      ...content,
      ...fileFields,
      createdAt: replacing?.createdAt ?? request.now,
      updatedAt: request.now,
      contentModifiedAt: request.now,
    });
    this.bump();
    return {
      kind: 'committed',
      before,
      upload: after,
      record,
      ...(replaced === undefined ? {} : { replaced }),
    };
  }

  async publishFolderSyncUpload(
    request: FolderSyncUploadPublication,
  ): Promise<FolderSyncUploadPublicationResult> {
    return this.runExclusive(() => this.publishFolderSyncUploadExclusive(request));
  }

  private async publishFolderSyncUploadExclusive(
    request: FolderSyncUploadPublication,
  ): Promise<FolderSyncUploadPublicationResult> {
    const before = await this.readUpload(request.uploadId);
    if (
      before?.state !== 'uploading' ||
      !sameFolderSyncAssociation(before.folderSync, request.association)
    )
      return { kind: 'not-staged' };
    const attribution = { ...request.attribution, summary: undefined };
    const placement = this.folderSyncPlacement(request, before.assetId);
    if (placement.kind !== 'ready') return placement;
    const { record, created, replacing } = placement;
    const content = folderSyncAssetContent(request, record.executable);
    const after: UploadRecord = {
      ...before,
      state: 'complete',
      reason: null,
      endCause: null,
      endedAt: request.now,
      result: request.result(record),
      partToken: null,
    };
    let recorded: AssetVersionRow | undefined;
    await this.withUploadTransaction((conn) => {
      let unchangedBytes = false;
      request.sql(conn);
      if (created !== undefined) {
        insertFolderRows(this.catalog, conn, created.missingFolders);
        for (const folder of created.missingFolders)
          insertCatalogEvent(this.catalog, conn, {
            docId: null,
            folderId: folder.folderId,
            op: 'create',
            fromName: null,
            toName: created.folderPaths.get(folder.folderId) ?? folder.name,
            attribution,
          });
        // oxlint-disable-next-line ok/no-unchecked-executable-bit-write -- folder sync publication takes the bit its operation carried with the bound folder identity, else the replaced file's or false
        sqlCreateAsset(this.catalog, conn, {
          assetId: before.assetId,
          parentFolderId: created.parentFolderId,
          name: record.name,
          nameFold: created.nameFold,
          ...content,
          uploadedBy: before.uploadedBy,
          uploadedVia: before.uploadedVia,
          timestamp: request.now,
          demotedFromDocId: before.demotedFromDocId,
        });
      } else {
        const current = sqlLiveAssetContent(this.catalog, conn, before.assetId);
        if (
          current === undefined ||
          // oxlint-disable-next-line ok/no-unchecked-executable-bit-write -- folder sync publication takes the bit its operation carried with the bound folder identity, else the replaced file's or false
          !sqlReplaceAssetContent(this.catalog, conn, {
            assetId: before.assetId,
            expected: current,
            ...content,
            uploadedBy: before.uploadedBy,
            uploadedVia: before.uploadedVia,
            timestamp: request.now,
          })
        )
          throw new Error('A guarded attachment replacement found no live attachment');
        unchangedBytes = assetEtagOf(current) === assetEtagOf(content);
      }
      insertCatalogEvent(this.catalog, conn, {
        docId: null,
        folderId: null,
        assetId: before.assetId,
        op: created === undefined ? 'replace' : 'create',
        fromName: created === undefined ? record.path : null,
        toName: record.path,
        attribution,
      });
      if (this.recordsAssetVersions && !unchangedBytes)
        recorded = appendAssetVersion(conn, {
          assetId: before.assetId,
          ...content,
          name: record.name,
          source: writtenAssetVersionSource(attribution, request.declaredSourceOf(before)),
          session: attribution.session,
          writer: attribution.writer,
          createdAt: request.now,
        });
      sqlMoveUpload(conn, this.brainId, before, after);
      sqlDropParts(conn, before.uploadId);
      request.complete(conn, before.assetId);
    });
    this.versionRecorded(recorded);
    if (created !== undefined) {
      for (const folder of created.missingFolders) this.replica.addFolder(folder);
      this.replica.addAsset({
        assetId: record.assetId,
        parentFolderId: created.parentFolderId,
        name: record.name,
        nameFold: created.nameFold,
        ...content,
        createdAt: request.now,
        updatedAt: request.now,
        contentModifiedAt: request.now,
      });
    } else if (replacing !== undefined) {
      this.replica.removeAsset(replacing.assetId);
      this.replica.addAsset({
        assetId: record.assetId,
        parentFolderId: replacing.parentFolderId,
        name: replacing.name,
        nameFold: replacing.nameFold,
        ...content,
        createdAt: replacing.createdAt,
        updatedAt: request.now,
        contentModifiedAt: request.now,
      });
    }
    this.bump();
    return {
      kind: 'published',
      upload: after,
      record,
      ...(replacing === undefined ? {} : { replaced: this.assetRefOf(replacing) }),
    };
  }

  private folderSyncPlacement(
    request: FolderSyncUploadPublication,
    assetId: string,
  ):
    | {
        readonly kind: 'ready';
        readonly record: AssetRecordRef;
        readonly created?: {
          readonly parentFolderId: string | null;
          readonly missingFolders: readonly FolderRowInput[];
          readonly folderPaths: ReadonlyMap<string, string>;
          readonly nameFold: string;
        };
        readonly replacing?: ReplicaAssetNode;
      }
    | Extract<
        FolderSyncUploadPublicationResult,
        { kind: 'name-refused' | 'destination-taken' | 'target-missing' }
      > {
    const executable = request.executable?.executable;
    if (request.target.kind === 'update') {
      const replacing = this.replica.assetByIdentity(request.target.assetId);
      if (replacing === undefined) return { kind: 'target-missing' };
      const path = this.replica.pathOf(replacing);
      return {
        kind: 'ready',
        record: {
          assetId: replacing.assetId,
          path,
          name: replacing.name,
          ...folderSyncAssetContent(request, executable ?? replacing.executable),
        },
        replacing,
      };
    }
    const content = folderSyncAssetContent(request, executable ?? NEW_ASSET_FILE_FIELDS.executable);
    const target = request.target;
    const { parentPath, leaf: requested } = splitPath(target.path);
    if (
      !validateDestinationPath(target.path).ok ||
      isReservedPath(target.path) ||
      !isStoredAssetPath(target.path)
    )
      return { kind: 'name-refused' };
    const ancestors = this.resolveOrPlanAncestors(parentPath, 'folded');
    if (ancestors.clash !== undefined) return { kind: 'destination-taken' };
    const leaf = this.folderSyncLeaf(target, ancestors, requested, request.now);
    if (leaf === undefined) return { kind: 'destination-taken' };
    const segments = ancestors.path === '' ? [] : ancestors.path.split('/');
    const existing = segments.length - ancestors.missingFolders.length;
    const folderPaths = new Map(
      ancestors.missingFolders.map((folder, index) => [
        folder.folderId,
        segments.slice(0, existing + index + 1).join('/'),
      ]),
    );
    const assetPath = joinFolderPath(ancestors.path, leaf);
    return {
      kind: 'ready',
      record: { assetId, path: assetPath, name: leaf, ...content },
      created: {
        parentFolderId: ancestors.parentFolderId,
        missingFolders: ancestors.missingFolders,
        folderPaths,
        nameFold: foldAssetName(leaf),
      },
    };
  }

  private folderSyncLeaf(
    target: Extract<FolderSyncUploadTarget, { kind: 'create' }>,
    ancestors: PlannedAncestors,
    requested: string,
    now: number,
  ): string | undefined {
    if (target.naming === 'keep' && ancestors.missingFolders.length === 0) {
      const resolved = this.resolveAssetNameIn(
        { filename: requested, now: new Date(now) },
        ancestors.parentFolderId,
      );
      return resolved.ok ? resolved.name : undefined;
    }
    return this.clashAt(ancestors, requested) !== undefined ||
      this.landsOnNamespaceEntry(ancestors.parentFolderId, ancestors.missingFolders, requested)
      ? undefined
      : requested;
  }

  markUploadAssembled(
    uploadId: string,
    r2UploadId: string,
    result: UploadAssembledResult,
  ): Promise<boolean> {
    return this.db.transaction((conn) =>
      sqlMarkUploadAssembled(conn, this.brainId, uploadId, r2UploadId, result),
    );
  }

  recordPageImport(uploadId: string, phase: UploadPageImportWrite): Promise<boolean> {
    return this.db.transaction((conn) => sqlRecordPageImport(conn, this.brainId, uploadId, phase));
  }

  storedKeyReferenced(storedKey: string): Promise<boolean> {
    return this.db.transaction((conn) => sqlStoredKeyReferenced(conn, this.brainId, storedKey), {
      mode: 'deferred',
    });
  }

  async storedKeyForDigest(digest: UploadDigest, ext: string): Promise<string | undefined> {
    return this.db.transaction((conn) => sqlStoredKeyForDigest(conn, this.brainId, digest, ext));
  }

  settleAssembledObject(
    uploadId: string,
    held: UploadAssembledObject,
    byteLength: number,
  ): Promise<'charged' | 'released'> {
    const now = this.db.now();
    return alarmSchedulingTransaction(this.db, (conn) =>
      sqlSettleAssembledObject(conn, this.brainId, uploadId, held, byteLength, now),
    );
  }

  async readStorageUsage(): Promise<UploadStorageUsage> {
    return this.db.transaction((conn) => sqlReadStorageUsage(conn, this.brainId));
  }

  async dueUploadExpiries(now: number, limit: number): Promise<readonly string[]> {
    return this.db.transaction((conn) => sqlDueExpiries(conn, this.brainId, now, limit));
  }

  async dueUploadExpiriesStartedBy(
    query: UploadsStartedByQuery,
    now: number,
  ): Promise<readonly string[]> {
    return this.db.transaction((conn) => sqlDueExpiriesStartedBy(conn, this.brainId, query, now));
  }

  async dueUploadAborts(now: number, limit: number): Promise<readonly UploadRecord[]> {
    return this.db.transaction((conn) => sqlDueAborts(conn, this.brainId, now, limit));
  }

  async settleObjectRelease(
    uploadId: string,
    held: UploadHeldObject,
    settlement: UploadObjectSettlement,
  ): Promise<void> {
    const now = this.db.now();
    await alarmSchedulingTransaction(this.db, (conn) =>
      sqlSettleObjectRelease(conn, this.brainId, uploadId, held, settlement, now),
    );
  }

  async releaseStoredObjects(objects: readonly ReleasedStoredObject[]): Promise<void> {
    if (objects.length === 0) return;
    const now = this.db.now();
    await alarmSchedulingTransaction(this.db, (conn) => {
      for (const { storedKey, byteLength } of objects)
        queueObjectDelete(
          conn,
          this.brainId,
          storedKey,
          byteLength,
          now + RELEASED_STORED_OBJECT_GRACE_MS,
        );
    });
  }

  runExecCommit<T>(
    commit: (plan: ExecCatalogPlan) => Promise<T>,
    request: ExecCatalogRequest,
  ): Promise<T> {
    return this.runExclusive(async () => {
      await this.rebuildStaleReplica();
      if (request.expectedFolders !== undefined) {
        const snapshot = this.catalogSnapshot();
        for (const folder of request.expectedFolders) {
          const prefix = `${folder.path}/`;
          const current = snapshot
            .filter((entry) => entry.path.startsWith(prefix))
            .map((entry) => entry.path.slice(prefix.length))
            .sort();
          if (
            current.length !== folder.files.length ||
            current.some((path, index) => path !== folder.files[index])
          )
            throw new StaleStagedWriteError();
        }
      }
      const overQuota = await this.storageQuotaRefusal(request);
      if (overQuota !== undefined) return commit(overQuota);
      if (request.renamedDocs.some((rename) => rename.assertContent))
        this.db.capacity.assertGrowthAllowed('exec-commit');
      const publication = this.armPublication(execPublicationScope(request));
      let canonicalWriteStarted = false;
      const plan = this.planExecCatalog(request, {
        token: publication,
        onCanonicalWrite: () => {
          canonicalWriteStarted = true;
        },
      });
      let closed = false;
      try {
        const result = await commit(plan);
        const repairFailure = await this.closePublication(publication, canonicalWriteStarted);
        closed = true;
        if (repairFailure !== undefined)
          throw new AggregateError(
            [repairFailure],
            'The catalog commit succeeded, but the namespace replica could not be rebuilt, so the affected names stay unavailable until it is.',
          );
        return result;
      } catch (error) {
        if (closed) throw error;
        if (publication === undefined && canonicalWriteStarted)
          this.markReplicaStale(new Error(EXEC_ENDED_BEFORE_REPLICA));
        const repairFailure = await this.closePublication(publication, canonicalWriteStarted);
        if (repairFailure === undefined) throw error;
        throw new AggregateError(
          [error, repairFailure],
          'The catalog commit outcome is unknown and the namespace replica could not be rebuilt, so the affected names stay unavailable until it is.',
        );
      }
    });
  }

  private async closePublication(
    publication: symbol | undefined,
    canonicalWriteStarted: boolean,
  ): Promise<unknown> {
    if (
      publication === undefined ||
      !this.publicationTokens.has(publication) ||
      !canonicalWriteStarted
    ) {
      this.releasePublicationToken(publication);
      await this.rebuildStaleReplica();
      return undefined;
    }
    this.markPublicationUnrepaired(publication, new Error(EXEC_ENDED_BEFORE_REPLICA));
    try {
      await this.repairReplica();
      return undefined;
    } catch (error) {
      return error;
    }
  }

  planExecCatalog(
    request: ExecCatalogRequest,
    publication?: { readonly token: symbol | undefined; readonly onCanonicalWrite: () => void },
  ): ExecCatalogPlan {
    const token = publication?.token;
    const plan = planExecCatalog(
      {
        ctx: this.catalog,
        replica: this.replica,
        bump: () => this.bump(),
        storedPath: (path) => this.storedPath(path),
        recordsAssetVersions: this.recordsAssetVersions,
        onAssetVersionRecorded: this.onAssetVersionRecorded,
        trashLifetimeMs: this.trashLifetimeMs,
        discardUploadsUnder: (conn, folderId) => this.discardUploadsUnder(conn, folderId),
        discardUploadEntry: (conn, uploadId) => this.discardUploadEntryInTx(conn, uploadId),
        notifyDiscards: (discards) => this.notifyDiscards(discards),
        ...(token === undefined
          ? {}
          : { replicaApplied: () => this.releasePublicationToken(token) }),
        replicaDiverged: (err) => {
          if (token === undefined) this.markReplicaStale(err);
          else this.markPublicationUnrepaired(token, err);
        },
      },
      request,
    );
    if (!plan.ok) {
      this.releasePublicationToken(token);
      return plan;
    }
    return {
      ...plan,
      ...(token === undefined ? {} : { repair: () => this.repairReplica() }),
      sql: (transaction) => {
        if (
          request.createdDocs.length > 0 ||
          request.createdFolders.length > 0 ||
          request.createdAssets.length > 0 ||
          (request.importedAssets?.length ?? 0) > 0 ||
          (request.replacedAssets?.length ?? 0) > 0 ||
          (request.renamedAssets?.length ?? 0) > 0 ||
          (request.renamedFolders?.length ?? 0) > 0 ||
          request.renamedDocs.length > 0 ||
          (request.createdSymlinks?.length ?? 0) > 0 ||
          (request.renamedSymlinks?.length ?? 0) > 0
        )
          this.db.capacity.assertGrowthAllowed('exec-commit');
        if (request.createdDocs.length > 0)
          assertWorkspaceAdmits(this.workspaceStorage, 'createDocuments');
        if (request.createdAssets.length > 0 || (request.importedAssets?.length ?? 0) > 0)
          assertWorkspaceAdmits(this.workspaceStorage, 'upload');
        request.assertSource?.();
        publication?.onCanonicalWrite();
        plan.sql(transaction);
        this.observer.settled?.(transaction);
      },
    };
  }

  private get catalog(): CatalogContext {
    return {
      brainId: this.brainId,
      rebuildGuard: this.db.rebuildGuard,
      ...(this.deletedDocCleanup === undefined ? {} : { deletedDocCleanup: true }),
      now: () => this.db.now(),
      observer: this.observer,
    };
  }

  private resolveOrPlanAncestors(
    parentPath: string,
    spelling: 'exact' | 'folded' = 'exact',
  ): PlannedAncestors {
    const missingFolders: FolderRowInput[] = [];
    const segments: string[] = [];
    let parentFolderId: string | null = null;
    let clash: string | undefined;
    const createdAt = this.db.now();
    if (parentPath !== '') {
      for (const segment of parentPath.split('/')) {
        if (missingFolders.length === 0) {
          const existing: ReplicaFolderNode | undefined =
            spelling === 'folded'
              ? this.replica.folderNamed(parentFolderId, segment)
              : this.replica.folderChild(parentFolderId, segment);
          if (existing) {
            parentFolderId = existing.folderId;
            segments.push(existing.name);
            continue;
          }
          clash = this.replica.clashingSibling(parentFolderId, segment);
        }
        const folderId = generateResourceId('folder');
        missingFolders.push({ folderId, parentFolderId, name: segment, createdAt });
        parentFolderId = folderId;
        segments.push(segment);
      }
    }
    return { parentFolderId, missingFolders, path: segments.join('/'), clash };
  }

  foldCollisions(): readonly FoldCollision[] {
    return this.replica.foldCollisions();
  }

  private withMutationSpan<T>(
    op: CatalogEventOp | 'mode' | 'swap' | 'delete-for-good' | 'empty-trash',
    scope: DocMutationScope,
    fn: () => Promise<T>,
    summarize: (result: T) => { outcome: string; affected?: number },
  ): Promise<T> {
    return withSpan(
      'registry.cloud.mutation',
      {
        attributes: {
          'registry.cloud.mutation.op': op,
          'registry.cloud.mutation.scope': scope,
        },
      },
      async (span) => {
        const result = await fn();
        const { outcome, affected } = summarize(result);
        span.setAttribute('registry.cloud.mutation.outcome', outcome);
        span.setAttribute('registry.cloud.mutation.affected', affected ?? 0);
        return result;
      },
    );
  }
}

export async function createSqliteDocRegistry(
  options: SqliteDocRegistryOptions,
): Promise<SqliteDocRegistry> {
  const { brainId, brainName = 'default' } = options;
  await options.db.transaction((tx) =>
    tx.query('INSERT INTO brains (brain_id, name) VALUES (?, ?) ON CONFLICT DO NOTHING', [
      brainId,
      brainName,
    ]),
  );
  const registry = new SqliteDocRegistry(options);
  await registry.foldUnheldNames();
  await registry.enumerate();
  const collisions = registry.foldCollisions();
  if (collisions.length > 0) {
    log.warn(
      { brainId, collisions: summarizeFoldCollisions(collisions) },
      'live catalog names collide once Unicode-normalized; each keeps its exact spelling, and each unfolded record stays outside the fold index until it is renamed to a distinct name or deleted',
    );
  }
  return registry;
}

function occupiedBy(occupant: string | undefined, expected: string | undefined): boolean {
  return expected === undefined || occupant === expected;
}
