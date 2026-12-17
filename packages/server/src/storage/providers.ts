import type { beforeSyncPayload, Extension } from '@hocuspocus/server';
import type {
  SkillLockEntry,
  StoredAssetScanVerdict,
  TimelineEntry,
  TrashEntry,
} from '@inkeep/openknowledge-core';
import { LIFECYCLE_ROOT } from '@inkeep/openknowledge-core/constants/doc-lifecycle';
import type { DocumentPath } from '@inkeep/openknowledge-core/document-path';
import { SAVES_REFUSED_STORAGE_FULL_REASON } from '@inkeep/openknowledge-core/document-save-notices';
import type { Doc as YDoc } from 'yjs';
import { z } from 'zod';
import type { BrainActionAuthority } from '../brain-action-authority.ts';
import type { AdmissionRefusalReason } from '../document-admission.ts';
import type { AllFileEntries } from '../file-watcher.ts';
import type { BoundFolderIdentity } from '../folder-sync/admission.ts';
import type { WriterActor } from '../identity/resolve-actor.ts';
import type { PairedWriteOrigin } from '../server-observers.ts';
import type { BrainCapacityReader } from './brain-capacity.ts';
import type { DocId } from './doc-id.ts';
import type { FolderSyncStore } from './folder-sync-store.ts';

export type { WriterActor } from '../identity/resolve-actor.ts';

export interface WorkspaceUpdateActorMetadata {
  /** Writer identity per the precedent #classified-writer-ids taxonomy. */
  actor: string;
  session: string;
  writer?: WriterActor;

  onBehalfOf?: string | null;

  workspace: string;
  doc: DocId;
  timestamp: number;
  summary: string | undefined;
}

export interface DocRegistryCapabilities {
  readonly symlinkInodeAliasing: boolean;
}

export type DocResolveRefusal = 'system-doc' | 'symlink-escape' | 'ignored' | 'not-found';

export type ResolvePathResult =
  | { readonly ok: true; readonly id: DocId; readonly path: DocumentPath }
  | { readonly ok: false; readonly reason: DocResolveRefusal };

export type DocFileSuffix = '.md' | '.mdx' | '';

export type DocCreateRefusal =
  | 'invalid-name'
  | 'parent-collision'
  | 'reserved-name'
  | 'secret-path'
  | 'duplicate'
  | 'name-collision'
  | 'asset-collision';

export interface NameClashRefusal {
  readonly ok: false;
  readonly reason: 'case-clash';
  readonly clashesWith: string;
}

export type DocCreateResult =
  | { readonly ok: true; readonly id: DocId; readonly path: DocumentPath }
  | { readonly ok: false; readonly reason: DocCreateRefusal }
  | NameClashRefusal;

interface FolderFileNode {
  readonly path: string;
  readonly ext: string;
  readonly byteLength: number;
  readonly updatedAt: number;
  readonly contentModifiedAt: number;
}

interface FolderStoredAssetNode extends FolderFileNode {
  readonly state?: undefined;
  readonly contentType?: string;
  readonly executable?: boolean;
  readonly scanVerdict?: StoredAssetScanVerdict;
  readonly assetId?: string;
  readonly sha256?: string;
  readonly etag?: string;
  readonly storedLeaf?: string;
}

interface FolderHeldUploadNode extends FolderFileNode {
  readonly state: 'uploading' | 'unfinished';
  readonly contentType?: never;
  readonly executable?: never;
  readonly scanVerdict?: never;
  readonly assetId?: never;
  readonly sha256?: never;
  readonly etag?: never;
  readonly storedLeaf?: never;
}

export type FolderAssetNode = FolderStoredAssetNode | FolderHeldUploadNode;

export interface FolderNode {
  readonly path: string;
  readonly childFolders: readonly string[];
  readonly docs: readonly DocumentPath[];
  readonly assets?: readonly FolderAssetNode[];
}

export type DocMutationScope = 'doc' | 'subtree';

export interface DocumentFacts {
  readonly path: DocumentPath;
  readonly executable: boolean;
  readonly createdAt?: number;
}

export interface RecordedTimes {
  readonly folders: ReadonlyMap<string, number>;
  readonly documents: ReadonlyMap<DocumentPath, number>;
  readonly files: ReadonlyMap<string, number>;
  readonly links: ReadonlyMap<string, number>;
}

export interface SymlinkTreeEntry {
  readonly path: string;
  readonly target: string;
  readonly targetKind: 'page' | 'file' | 'folder' | 'unknown';
}

export interface DocMutationAttribution {
  /** Writer identity per the precedent #classified-writer-ids taxonomy. */
  readonly actor: string;
  readonly session: string;
  readonly summary: string | undefined;
  readonly onBehalfOf?: string | null;
  readonly writer?: WriterActor;
}

export interface DocumentMutationCondition {
  readonly assertCurrent: () => Promise<void>;
  readonly assertContent: (content: string) => void;
}

interface DocRenameRequestBase {
  readonly documentCondition?: DocumentMutationCondition;
  readonly authority?: BrainActionAuthority;
  readonly attribution: DocMutationAttribution;
  readonly expectedId?: string;
}

export type DocRenameRequest = DocRenameRequestBase &
  (
    | { readonly scope: 'doc'; readonly from: DocumentPath; readonly to: DocumentPath }
    | {
        readonly scope: 'subtree';
        readonly from: string;
        readonly to: string;
        readonly assertFolder?: () => void;
        readonly captureMovedFolder?: (fromPath: string) => Promise<void>;
      }
  );

export type DocRenameRefusal =
  | 'invalid-name'
  | 'reserved-name'
  | 'secret-path'
  | 'not-found'
  | 'duplicate'
  | 'into-own-subtree'
  | 'asset-collision';

export interface DocRenameMapping {
  readonly id: DocId;
  readonly from: DocumentPath;
  readonly to: DocumentPath;
  readonly epoch?: string;
}

export type DocRenameResult =
  | { readonly ok: true; readonly renamed: readonly DocRenameMapping[] }
  | { readonly ok: false; readonly reason: DocRenameRefusal }
  | NameClashRefusal;

interface DocDeleteRequestBase {
  readonly documentCondition?: DocumentMutationCondition;
  readonly authority?: BrainActionAuthority;
  readonly attribution: DocMutationAttribution;
  readonly permanent?: true;
  readonly expectedId?: string;
}

export type DocDeleteRequest = DocDeleteRequestBase &
  (
    | { readonly scope: 'doc'; readonly path: DocumentPath }
    | {
        readonly scope: 'subtree';
        readonly path: string;
        readonly includeTrashEntry?: true;
        readonly requiredDocument?: DocumentPath;
        readonly symlinksToRemove?: readonly Pick<SymlinkTreeEntry, 'path' | 'target'>[];
      }
  );

export type DocDeleteRefusal = 'not-found';

export interface DocDeleteEntry {
  readonly id: DocId;
  readonly path: DocumentPath;
  readonly epoch?: string;
}

export type DocTombstone =
  | { readonly scope: 'doc'; readonly id: DocId; readonly deletedAt: number }
  | { readonly scope: 'subtree'; readonly folderId: string; readonly deletedAt: number };

export interface AssetTombstone {
  readonly scope: 'asset';
  readonly assetId: string;
  readonly deletedAt: number;
}

export type DocDeleteResult =
  | {
      readonly ok: true;
      readonly deleted: readonly DocDeleteEntry[];
      readonly removedSymlinks?: readonly string[];
      readonly tombstone?: DocTombstone;
      readonly trashEntry?: TrashEntry;
      readonly trashEntryId?: string;
      readonly trashEntryExpiresAt?: number;
    }
  | { readonly ok: false; readonly reason: DocDeleteRefusal };

export interface DocRestoreRequest {
  readonly authority?: BrainActionAuthority;
  readonly tombstone: DocTombstone;
  readonly attribution: DocMutationAttribution;
}

export type DocRestoreRefusal = 'stale' | 'duplicate' | 'parent-deleted' | 'archived';

export interface DocRestorePlan {
  readonly docs: readonly DocDeleteEntry[];
  readonly folder?: string;
}

export type DocRestoreState = 'restored' | 'already-live';

export type DocRestoreResult =
  | {
      readonly ok: true;
      readonly restored: readonly DocDeleteEntry[];
      readonly state: DocRestoreState;
    }
  | { readonly ok: false; readonly reason: DocRestoreRefusal };

export type DocFolderCreateRefusal =
  | 'invalid-name'
  | 'reserved-name'
  | 'secret-path'
  | 'duplicate'
  | 'asset-collision';

export interface DocFolderCreateRequest {
  readonly authority?: BrainActionAuthority;
  readonly path: string;
  readonly attribution: DocMutationAttribution;
}

export type DocFolderCreateResult =
  | { readonly ok: true }
  | { readonly ok: false; readonly reason: DocFolderCreateRefusal }
  | NameClashRefusal;

export interface CatalogSnapshotEntry {
  readonly id: DocId;
  readonly path: DocumentPath;
  readonly executable?: true;
}

export interface FolderSyncExecutableBit {
  readonly executable: boolean;
  readonly boundFolder: BoundFolderIdentity;
}

export interface ExecDocExecutable extends FolderSyncExecutableBit {
  readonly name: DocumentPath;
}

export interface DocExecutableRequest extends ExecDocExecutable {
  readonly authority?: BrainActionAuthority;
}

export type DocExecutableResult =
  | { readonly ok: true; readonly name: DocumentPath; readonly changed: boolean }
  | { readonly ok: false; readonly reason: 'not-found' };

export interface AssetDocumentSwapRequest {
  readonly authority?: BrainActionAuthority;
  readonly path: string;
  readonly expectedEtag: string;
  readonly text: string;
  readonly restores?: DocId;
  readonly attribution: DocMutationAttribution;
}

export interface CatalogSessionEvent {
  readonly op: 'create' | 'rename' | 'delete' | 'replace' | 'restore';
  readonly docId: DocId | null;
  readonly assetId: string | null;
  readonly fromName: string | null;
  readonly toName: string | null;
}

export type AssetDocumentSwapRefusal =
  | 'not-found'
  | 'changed'
  | 'page-sibling'
  | 'occupied'
  | 'not-restorable';

export type AssetDocumentSwapResult =
  | {
      readonly ok: true;
      readonly id: DocId;
      readonly path: DocumentPath;
      readonly state: 'restored' | 'created';
    }
  | { readonly ok: false; readonly reason: AssetDocumentSwapRefusal };

export interface ReleasedStoredObject {
  readonly storedKey: string;
  readonly byteLength: number;
}

export type SymlinkCreateRefusal =
  | 'invalid-path'
  | 'parent-not-found'
  | 'name-taken'
  | 'reserved-path'
  | 'absolute-target'
  | 'outside-project'
  | 'loop'
  | 'into-own-ancestor'
  | 'kind-mismatch';

export interface DocRegistry {
  readonly capabilities: DocRegistryCapabilities;

  catalogSnapshot?(): readonly CatalogSnapshotEntry[];

  recordedTimes(): RecordedTimes;

  planExecCatalog?(request: ExecCatalogRequest): ExecCatalogPlan;

  runExecCommit?<T>(
    commit: (plan: ExecCatalogPlan) => Promise<T>,
    request: ExecCatalogRequest,
  ): Promise<T>;

  releaseStoredObjects?(objects: readonly ReleasedStoredObject[]): Promise<void>;

  resolvePath(path: string): ResolvePathResult;

  pathForId(id: DocId): DocumentPath | undefined;

  documentFacts?(id: DocId): DocumentFacts | undefined;

  idForPath(path: DocumentPath): DocId | undefined;
  stemHolder?(path: string): DocId | undefined;

  resolveDocSpelling?(path: DocumentPath): DocumentPath | undefined;

  resolveLinkedPath?(path: string): string | undefined;

  listSymlinks?(): readonly SymlinkTreeEntry[];

  symlinkTargetState?(path: string):
    | {
        readonly targetKind: 'folder' | 'document' | 'asset' | 'unknown';
        readonly broken: boolean;
      }
    | undefined;

  symlinkAt?(path: string): { readonly path: string } | undefined;

  checkSymlinkTarget?(
    path: string,
    target: string,
  ):
    | { readonly ok: true; readonly targetKind: ExecSymlinkTargetKind; readonly hops: number }
    | { readonly ok: false; readonly reason: SymlinkTargetRefusal };

  createSymlink?(request: {
    readonly path: string;
    readonly target: string;
    readonly attribution: DocMutationAttribution;
    readonly authority?: BrainActionAuthority;
    readonly origin?: 'install';
  }): Promise<
    | { readonly ok: true; readonly record: { readonly symlinkId: string; readonly path: string } }
    | { readonly ok: false; readonly reason: SymlinkCreateRefusal }
  >;

  removeSymlink?(request: {
    readonly path: string;
    readonly attribution: DocMutationAttribution;
    readonly authority?: BrainActionAuthority;
    readonly origin?: 'install';
    readonly expectedSymlinkId?: string;
  }): Promise<{ readonly ok: boolean }>;

  renameSymlink?(request: {
    readonly from: string;
    readonly to: string;
    readonly attribution: DocMutationAttribution;
    readonly authority?: BrainActionAuthority;
    readonly origin?: 'studio';
  }): Promise<{ readonly ok: true } | { readonly ok: false; readonly reason: string }>;

  repointSymlink?(request: {
    readonly path: string;
    readonly target: string;
    readonly attribution: DocMutationAttribution;
    readonly authority?: BrainActionAuthority;
    readonly origin?: 'studio';
  }): Promise<{ readonly ok: true } | { readonly ok: false; readonly reason: string }>;

  clashingSibling?(path: string): string | undefined;

  published?(path: DocumentPath): boolean;

  list(): readonly DocumentPath[];

  enumerate(): Promise<readonly DocumentPath[]>;

  admittedNames(): Promise<readonly DocumentPath[]>;

  folderGraph(): readonly FolderNode[];

  create?(
    path: DocumentPath,
    attribution: DocMutationAttribution,
    authority?: BrainActionAuthority,
  ): Promise<DocCreateResult>;

  currentEpochForPath?(path: DocumentPath): string | undefined;
  createSeeded?(
    path: DocumentPath,
    attribution: DocMutationAttribution,
    update: Uint8Array,
    authority?: BrainActionAuthority,
  ): Promise<DocCreateResult>;

  checkDocumentRename?(
    from: DocumentPath,
    to: DocumentPath,
    replaceableSibling?: string,
  ): Extract<DocRenameResult, { ok: false }> | 'storage-full' | undefined;

  rename?(request: DocRenameRequest): Promise<DocRenameResult>;

  delete?(request: DocDeleteRequest): Promise<DocDeleteResult>;

  setExecutable?(request: DocExecutableRequest): Promise<DocExecutableResult>;

  swapAssetForDocument?(request: AssetDocumentSwapRequest): Promise<AssetDocumentSwapResult>;

  catalogEventsOfSession?(session: string): Promise<readonly CatalogSessionEvent[]>;

  restoreDeleted?(request: DocRestoreRequest): Promise<DocRestoreResult>;

  planRestore?(tombstone: DocTombstone): Promise<DocRestorePlan>;

  createFolder?(request: DocFolderCreateRequest): Promise<DocFolderCreateResult>;

  renameAssetRecord?(request: AssetRecordRenameRequest): Promise<AssetRecordRenameResult>;

  deleteAssetRecord?(request: AssetRecordDeleteRequest): Promise<AssetRecordDeleteResult>;
  catalogTrash?(): CatalogTrash | undefined;

  duplicateAssetRecord?(request: AssetRecordDuplicateRequest): Promise<AssetRecordDuplicateResult>;

  onChange?(listener: () => void): () => void;
}

export type AssetRecordRenameRefusal =
  | 'invalid-name'
  | 'not-found'
  | 'destination-exists'
  | 'reserved-path'
  | 'secret-path'
  | 'uploading'
  | 'page-extension';

export interface AssetRecordRenameRequest {
  readonly assertEtag?: (etag: string) => void;
  readonly authority?: BrainActionAuthority;
  readonly fromPath: string;
  readonly toPath: string;
  readonly attribution: DocMutationAttribution;
  readonly refuseDocumentName?: true;
  readonly expectedAssetId?: string;
}

export type AssetRecordRenameResult =
  | { readonly ok: true; readonly from: string; readonly to: string }
  | { readonly ok: false; readonly reason: AssetRecordRenameRefusal }
  | NameClashRefusal;

type AssetBeforeDelete =
  | (Omit<StoredAssetRow, 'createdAt'> & { readonly createdAt?: number })
  | (StoredUploadRow & { readonly state: 'unfinished' });

export interface AssetRecordDeleteRequest {
  readonly beforeDelete?: (current: AssetBeforeDelete) => void;
  readonly authority?: BrainActionAuthority;
  readonly path: string;
  readonly attribution: DocMutationAttribution;
  readonly permanent?: true;
  readonly expectedAssetId?: string;
}

export type AssetRecordDeleteResult =
  | {
      readonly ok: true;
      readonly path: string;
      readonly tombstone?: AssetTombstone;
      readonly trashEntryId?: string;
      readonly trashEntryExpiresAt?: number;
    }
  | { readonly ok: false; readonly reason: 'not-found' | 'uploading' };

export interface TrashEntryRestoreRequest {
  readonly authority?: BrainActionAuthority;
  readonly entryId: string;
  readonly attribution: DocMutationAttribution;
}

export type TrashEntryRestoreRefusal = 'not-found' | 'stale' | 'name-taken' | 'secret-path';

export type TrashEntryRestoreResult =
  | {
      readonly ok: true;
      readonly state: 'restored';
      readonly restoredPath: string;
      readonly entry: TrashEntry;
      readonly restoredDocs: readonly DocDeleteEntry[];
      readonly bytesMissing?: true;
    }
  | {
      readonly ok: true;
      readonly state: 'already-live';
      readonly restoredPath: string;
      readonly entry: TrashEntry;
      readonly restoredDocs: readonly DocDeleteEntry[];
      readonly bytesMissing?: true;
    }
  | { readonly ok: false; readonly reason: TrashEntryRestoreRefusal };

export interface TrashEntryDeleteRequest {
  readonly authority?: BrainActionAuthority;
  readonly entryId: string;
}

export type TrashEntryDeleteResult =
  | {
      readonly ok: true;
      readonly state: 'deleted' | 'already-deleted';
      readonly entry: TrashEntry;
    }
  | { readonly ok: false; readonly reason: 'not-found' | 'stale' };

export interface TrashEmptyRequest {
  readonly authority?: BrainActionAuthority;
}

export interface TrashEmptyOutcome {
  readonly removed: number;
}

export interface CatalogTrash {
  readonly lifetimeMs: number;
  list(): Promise<readonly TrashEntry[]>;
  restore(request: TrashEntryRestoreRequest): Promise<TrashEntryRestoreResult>;
  deleteForGood(request: TrashEntryDeleteRequest): Promise<TrashEntryDeleteResult>;
  empty(request: TrashEmptyRequest): Promise<TrashEmptyOutcome>;
}

export interface AssetRecordDuplicateRequest {
  readonly assertEtag?: (etag: string) => void;
  readonly authority?: BrainActionAuthority;
  readonly path: string;
  readonly attribution: DocMutationAttribution;
  readonly isTakenOnDisk?: (path: string) => boolean;
  readonly expectedAssetId?: string;
}

export type AssetRecordDuplicateResult =
  | { readonly ok: true; readonly path: string }
  | { readonly ok: false; readonly reason: 'not-found' | 'uploading' | 'invalid-name' };

export type SeedStrategy = 'file-is-truth' | 'store-binary-is-identity';

export interface AgentWriteAttribution {
  /** Writer identity per the precedent #classified-writer-ids taxonomy (an agent write is `agent-<id>`). */
  readonly actor: string;
  readonly session: string;

  readonly onBehalfOf?: string | null;

  readonly summary: string | undefined;
  readonly writer?: WriterActor;
}

export type AgentWriteAuthorization =
  | { readonly authority?: undefined; readonly createStage?: () => YDoc }
  | { readonly authority: BrainActionAuthority; readonly createStage: () => YDoc };

export type StateGrowth = number | 'unbounded';

export interface AgentWriteContext {
  readonly admit: (nextSource: string, stateGrowth: StateGrowth) => void;
}

export type AgentLiveRoute = 'now' | 'next';

export type StagedMeasurementReason = 'unbounded' | 'over-bound';

export class StateMeasurementRequiredError extends Error {
  readonly reason: StagedMeasurementReason;

  constructor(reason: StagedMeasurementReason) {
    super('the agent write needs an exact size measurement on a staged copy');
    this.name = 'StateMeasurementRequiredError';
    this.reason = reason;
  }
}

export function isStagingRequest(error: unknown): error is StateMeasurementRequiredError {
  return error instanceof StateMeasurementRequiredError;
}

export interface StoredAppend {
  readonly rows: number;
  readonly bytes: number;
}

export type AgentDirectWrite = AgentWriteAuthorization & {
  readonly document: YDoc;
  readonly origin: unknown;
  readonly documentName: DocumentPath;
  readonly expectedDocumentId?: DocId;
  readonly attribution: AgentWriteAttribution;
  readonly mutate: (document: YDoc, write?: AgentWriteContext) => void;
  readonly liveRoute?: AgentLiveRoute;
  readonly onCommitted?: (receipt?: DocumentWriteReceipt) => void;
};

export interface StagedWriteFlash {
  readonly agentId: string;
  readonly threadId?: string;
  readonly principalId?: string;
}

export interface StagedDocumentWrite {
  readonly documentName: DocumentPath;
  readonly update: Uint8Array;
  readonly flash?: StagedWriteFlash;
  readonly residentWriter?: StagedResidentWriter;
}

export interface StagedResidentWriter {
  readonly documentName: DocumentPath;
  readonly document: YDoc;
  readonly epoch: string;
  settle(): boolean;
  publish(run: (origin: PairedWriteOrigin) => Promise<boolean>): Promise<boolean>;
}

export interface StagedWriterPublication {
  readonly origin: PairedWriteOrigin;
}

export interface ExecImportedAsset {
  readonly path: string;
  readonly sha256: string;
  readonly ext: string;
  readonly byteLength: number;
  readonly contentType: string;
  readonly replacesDocument?: DocumentPath;
}

export interface ExecReplacedAsset {
  readonly path: string;
  readonly expectedSha256: string;
  readonly sha256: string;
  readonly ext: string;
  readonly byteLength: number;
  readonly contentType: string;
}

export interface ExecCatalogRequest {
  readonly assertSource?: () => void;
  readonly observedOnDisk?: true;
  readonly origin?: 'exec' | 'http';
  readonly enforceStorageQuota?: true;
  readonly deletes?: 'trash' | 'none';
  readonly expectedFolders?: readonly {
    readonly path: string;
    readonly files: readonly string[];
  }[];
  readonly deletedDocs: readonly DocumentPath[];
  readonly writtenDocs?: readonly { readonly name: DocumentPath; readonly epoch?: string }[];
  readonly deletedFolders: readonly string[];
  readonly joinedRemovals?: {
    readonly docIds: readonly string[];
    readonly folderIds: readonly string[];
  };
  readonly renamedDocs: readonly {
    readonly from: DocumentPath;
    readonly to: DocumentPath;
    readonly expectedId?: DocId;
    readonly assertContent?: (content: string) => void;
  }[];
  readonly createdFolders: readonly string[];
  readonly createdDocs: readonly DocumentPath[];
  readonly createdAssets: readonly { readonly from: string; readonly to: string }[];
  readonly importedAssets?: readonly ExecImportedAsset[];
  readonly replacedAssets?: readonly ExecReplacedAsset[];
  readonly renamedAssets?: readonly { readonly from: string; readonly to: string }[];
  readonly assetLinkRewrites?: number;
  readonly deletedAssets?: readonly string[];
  readonly renamedFolders?: readonly { readonly from: string; readonly to: string }[];
  readonly removedSymlinks?: readonly string[];
  readonly renamedSymlinks?: readonly { readonly from: string; readonly to: string }[];
  readonly createdSymlinks?: readonly ExecCreatedSymlink[];
  readonly executableDocs?: readonly (ExecDocExecutable & { readonly id: DocId })[];
  readonly attribution: DocMutationAttribution;
}

export type ExecSymlinkTargetKind = 'page' | 'file' | 'folder' | 'unknown';

export type SymlinkTargetRefusal =
  | 'invalid-path'
  | 'parent-not-found'
  | 'name-taken'
  | 'reserved-path'
  | 'absolute-target'
  | 'outside-project'
  | 'loop'
  | 'into-own-ancestor'
  | 'kind-mismatch';

export interface ExecCreatedSymlink {
  readonly path: string;
  readonly target: string;
  readonly targetKind: ExecSymlinkTargetKind;
  readonly hops: number;
}

export interface ExecCatalogMovedDoc {
  readonly from: DocumentPath;
  readonly to: DocumentPath;
}

export interface ExecCatalogSettlement {
  readonly removedDocs: readonly DocDeleteEntry[];
  readonly deletedDocs: readonly DocDeleteEntry[];
  readonly deletedAssets: readonly string[];
  readonly discardedUploads: readonly string[];
  readonly movedDocs: readonly ExecCatalogMovedDoc[];
}

export type ExecCatalogRefusal =
  | 'not-found'
  | 'duplicate'
  | 'name-collision'
  | 'reserved-name'
  | 'invalid-name'
  | 'asset-uploading'
  | 'page-extension'
  | 'symlink-unsupported';

export type ExecCatalogPlan =
  | {
      readonly ok: true;
      readonly docIds: ReadonlyMap<DocumentPath, { readonly id: DocId; readonly epoch: string }>;
      readonly createdPaths: ReadonlyMap<DocumentPath, DocumentPath>;
      readonly executableChanges: readonly Pick<ExecDocExecutable, 'name' | 'executable'>[];
      repair?(): Promise<void>;
      sql(transaction: never): void;
      settle(): ExecCatalogSettlement;
    }
  | {
      readonly ok: false;
      readonly reason: ExecCatalogRefusal;
      readonly subject: string;
    }
  | {
      readonly ok: false;
      readonly reason: 'case-clash';
      readonly subject: string;
      readonly clashesWith: string;
    }
  | {
      readonly ok: false;
      readonly reason: 'storage-quota-exceeded';
      readonly subject: string;
      readonly limitBytes: number;
      readonly usedBytes: number;
      readonly requestedBytes: number;
    };

export interface StagedCatalogCommit {
  sql(transaction: unknown): void;
  complete?(transaction: unknown): void;
  readonly lineage: ReadonlyMap<DocumentPath, { readonly id: DocId; readonly epoch: string }>;
}

export interface RewrittenPageText {
  readonly documentName: DocumentPath;
  readonly markdown: string;
}

export interface StagedLinkRewrite {
  readonly rewritten: readonly (RewrittenPageText & {
    readonly baseVersion: StoredHeadVersion | undefined;
  })[];
  readonly moved?: readonly DocumentPath[];
}

export type CommittedPageRewrite = DocumentWriteReceipt & Pick<RewrittenPageText, 'markdown'>;

export interface LinkRenameSettlement {
  readonly phase: 'settle' | 'requeue' | 'wait-only';
  readonly referrers: readonly CommittedPageRewrite[];
}

export interface LinkRenameWindows {
  open(): Promise<string>;
  close(renameId: string, settlement?: LinkRenameSettlement): Promise<void>;
}

export interface StagedWritesCommit {
  readonly authority?: BrainActionAuthority;
  readonly linkRewrite?: StagedLinkRewrite;
  readonly writes: readonly StagedDocumentWrite[];
  readonly attribution: AgentWriteAttribution;
  readonly command: string;
  readonly stdinDigest?: string;
  readonly residentDocument: (documentName: DocumentPath) => Promise<YDoc | undefined>;
  readonly reserveResidentWriters?: (
    writers: readonly StagedResidentWriter[],
  ) => Promise<() => void>;
  readonly onUncaptured?: (documentName: DocumentPath, document: YDoc | undefined) => void;
  readonly validateResident?: (documentName: DocumentPath, document: YDoc | undefined) => void;
  readonly duplicateSince?: number;
  readonly catalog?: StagedCatalogCommit;
  readonly expectedHeads?: readonly {
    readonly name: DocumentPath;
    readonly version: StoredHeadVersion;
  }[];
}

export class StaleStagedWriteError extends Error {
  constructor() {
    super('The source changed before its staged write could commit.');
    this.name = 'StaleStagedWriteError';
  }
}

export class StagedPublicationUnsettledError extends Error {
  constructor(options?: ErrorOptions) {
    super(
      'Pending editor changes could not be confirmed on this page. Nothing was applied by the shell command. Retry shortly.',
      options,
    );
    this.name = 'StagedPublicationUnsettledError';
  }
}

export class StagedTargetChangedError extends Error {
  readonly documentName: DocumentPath;

  constructor(documentName: DocumentPath) {
    super('Text a shell command changes on this page was changed by someone else first.');
    this.name = 'StagedTargetChangedError';
    this.documentName = documentName;
  }
}

export type ResidentRemoval =
  | { readonly status: 'deleted-upstream' }
  | { readonly status: 'renamed'; readonly newPath: string };

export function markResidentRemoved(document: YDoc, removal: ResidentRemoval): void {
  const lifecycle = document.getMap(LIFECYCLE_ROOT);
  lifecycle.set('status', removal.status);
  if (removal.status === 'renamed') lifecycle.set('newPath', removal.newPath);
}

export interface ResidentDocuments {
  readonly open: (name: DocumentPath) => Promise<YDoc | undefined>;
  readonly unload: (
    name: DocumentPath,
    removal?: ResidentRemoval,
    owner?: DocLifetime,
  ) => Promise<void>;
}

export interface ResidentTarget extends DocLifetime {
  readonly name: DocumentPath;
}

export type UnsettledResident = DocumentPath | ResidentTarget;

export function unsettledName(resident: UnsettledResident): DocumentPath {
  return typeof resident === 'string' ? resident : resident.name;
}

export async function unloadResidents(
  residents: ResidentDocuments,
  unsettled: Iterable<UnsettledResident>,
): Promise<void> {
  const unloads = Array.from(unsettled, (resident) =>
    typeof resident === 'string'
      ? ([resident, () => residents.unload(resident)] as const)
      : ([
          resident.name,
          () =>
            residents.unload(resident.name, undefined, {
              docId: resident.docId,
              epoch: resident.epoch,
            }),
        ] as const),
  );
  const failed: DocumentPath[] = [];
  const errors: unknown[] = [];
  for (const [name, unload] of unloads) {
    try {
      await unload();
    } catch (error) {
      failed.push(name);
      errors.push(error);
    }
  }
  if (errors.length > 0)
    throw new AggregateError(errors, `Unloading open documents failed: ${failed.join(', ')}`);
}

export interface CommittedDocumentVersion {
  readonly documentName: DocumentPath;
  readonly version: StoredHeadVersion;
}

export const DUPLICATE_WINDOW_MS = 5 * 60_000;

export interface CommittedCommand {
  readonly committedAt: number;
  readonly files: number;
  readonly changedSince?: number;
}

export type StagedWritesOutcome =
  | {
      readonly kind: 'committed';
      readonly committed: readonly CommittedDocumentVersion[];
      readonly unsettled: readonly UnsettledResident[];
      readonly notReplayed?: readonly DocumentPath[];
    }
  | { readonly kind: 'duplicate'; readonly duplicateOf: CommittedCommand };

export interface UndoDirectWrite {
  readonly authority?: BrainActionAuthority;
  readonly document: YDoc;
  readonly documentName: DocumentPath;
  readonly attribution: AgentWriteAttribution;
  readonly transact: () => boolean;
}

export type AgentWriteRefusalReason =
  | 'document-too-large'
  | 'document-not-registered'
  | 'document-replaced'
  | 'project-storage-full'
  | 'storage-limit-reached';

export class AgentWriteRefusedError extends Error {
  readonly reason: AgentWriteRefusalReason;
  readonly size: { readonly bytes: number; readonly limit: number } | undefined;

  constructor(
    reason: AgentWriteRefusalReason,
    message: string,
    size?: { readonly bytes: number; readonly limit: number },
  ) {
    super(message);
    this.reason = reason;
    this.size = size;
    this.name = 'AgentWriteRefusedError';
  }
}

export class StorageFullRefusedError extends Error {
  readonly reason = SAVES_REFUSED_STORAGE_FULL_REASON;

  constructor(cause: unknown) {
    super('storage is full, so the change was not saved', { cause });
    this.name = 'StorageFullRefusedError';
  }
}

export interface SocketEditWriter {
  readonly actor: string;
  readonly session: string;
  readonly writer: WriterActor;
}

export class UnregisteredDocumentEditError extends Error {
  readonly documentName: DocumentPath;
  readonly writer: SocketEditWriter;
  readonly authority?: BrainActionAuthority;

  constructor(
    documentName: DocumentPath,
    writer: SocketEditWriter,
    authority?: BrainActionAuthority,
  ) {
    super(`cannot append: ${documentName} is synced but absent from the registry`);
    this.name = 'UnregisteredDocumentEditError';
    this.documentName = documentName;
    this.writer = writer;
    this.authority = authority;
  }
}

export class DocumentClosingError extends Error {
  readonly documentPath: string;
  constructor(documentPath: string) {
    super(`Document is being renamed or deleted: ${documentPath}`);
    this.name = 'DocumentClosingError';
    this.documentPath = documentPath;
  }
}

export class StaleResidentEditError extends Error {
  readonly documentName: DocumentPath;

  constructor(documentName: DocumentPath) {
    super(`cannot append: ${documentName} is not the document lifetime the store holds`);
    this.name = 'StaleResidentEditError';
    this.documentName = documentName;
  }
}

export interface DocLifetime {
  readonly docId: DocId;
  readonly epoch: string;
}

export type ResidentBinding =
  | { readonly kind: 'current'; readonly lifetime: DocLifetime }
  | { readonly kind: 'ended'; readonly lifetime: DocLifetime }
  | { readonly kind: 'first-edit' }
  | { readonly kind: 'invalid' };

export function assertNeverResidentBinding(binding: never): never {
  throw new Error(`Unhandled resident binding: ${JSON.stringify(binding)}`);
}

export function currentResidentLifetime(binding: ResidentBinding): DocLifetime | undefined {
  switch (binding.kind) {
    case 'current':
      return binding.lifetime;
    case 'ended':
    case 'first-edit':
    case 'invalid':
      return undefined;
    default:
      return assertNeverResidentBinding(binding);
  }
}

export interface ResidentLifetimes {
  binding(document: YDoc, name: string): ResidentBinding;
  isRetired(document: YDoc): boolean;
  retire(document: YDoc): void;
}

export class CommittedWriteBookkeepingError extends Error {
  readonly doc: DocId;
  readonly epoch: string;
  readonly stored: StoredAppend;

  constructor(cause: unknown, doc: DocId, epoch: string, stored: StoredAppend) {
    super('Write committed to durable storage but post-commit bookkeeping failed', { cause });
    this.name = 'CommittedWriteBookkeepingError';
    this.doc = doc;
    this.epoch = epoch;
    this.stored = stored;
  }
}

export class CommittedWriteReplayError extends Error {
  readonly doc: DocId;
  readonly epoch: string;
  readonly stored: StoredAppend;

  constructor(cause: unknown, doc: DocId, epoch: string, stored: StoredAppend) {
    super('Write committed to durable storage but live replay failed', { cause });
    this.name = 'CommittedWriteReplayError';
    this.doc = doc;
    this.epoch = epoch;
    this.stored = stored;
  }
}

export const SEGMENT_REFUSED_ERROR_NAME = 'SegmentRefusedError';

export type SegmentRefusalCause = 'transient' | 'deterministic' | 'unusable' | 'capacity' | 'fence';

export type WriteRefusalEvent =
  | { readonly kind: 'refused'; readonly cause: SegmentRefusalCause }
  | { readonly kind: 'cleared' };

const RECOVERY_REQUIRED: AdmissionRefusalReason = 'recovery-required';

export function recoveryRefusalForStorage(
  error: unknown,
  segmentCause: SegmentRefusalCause | undefined,
): StorageFullRefusedError | undefined {
  if (segmentCause !== 'capacity' || typeof error !== 'object' || error === null) return undefined;
  return 'reason' in error && error.reason === RECOVERY_REQUIRED
    ? new StorageFullRefusedError(error)
    : undefined;
}

export const WRITE_LEASE_LOST_ERROR_NAME = 'FenceTokenChangedError';

export type StoredHeadResult =
  | { readonly ok: true; readonly content: string; readonly version?: StoredHeadVersion }
  | { readonly ok: false; readonly reason: 'not-found' };

export interface StoredHeadEntry {
  readonly name: DocumentPath;
  readonly content: string;
  readonly changeKey: string;
}

export const RENAME_CANDIDATE_BYTE_BUDGET = 32 * 1024 * 1024;

export interface RenameCandidateQuery {
  readonly keys: readonly string[];
  readonly movedDocs: readonly DocumentPath[];
  readonly stage: 'before-commit' | 'after-commit';
  readonly maxDocs: number;
}

export interface RenameCandidateTally {
  readonly docs: number;
  readonly bytes: number | undefined;
}

export type RenameCandidates =
  | {
      readonly linkIndex: 'incomplete';
      readonly condition: 'import-window' | 'backfill' | 'split-pending';
    }
  | {
      readonly linkIndex: 'complete';
      readonly referrers: RenameCandidateTally;
      readonly unindexed: RenameCandidateTally;
      read(): AsyncIterable<readonly StoredHeadEntry[]>;
    };

export type RenameCandidateReader = (query: RenameCandidateQuery) => Promise<RenameCandidates>;

export interface StoredHeadsMentionOptions {
  readonly limit: number;
  readonly signal?: AbortSignal;
}

export function mentionMatcher(needles: readonly string[]): (text: string) => boolean {
  const lowered = needles.map((needle) => needle.toLowerCase());
  return (text) => {
    const folded = text.toLowerCase();
    return lowered.some((needle) => folded.includes(needle));
  };
}

export interface StoredHeadsCap {
  readonly limit: number;
}

export type CappedStoredHeads =
  | { readonly truncated: false; readonly heads: readonly StoredHeadEntry[] }
  | { readonly truncated: true; readonly unindexedCounted?: boolean };

export interface StoredHeadVersion {
  readonly epoch: string;
  readonly seq: number;
}

export type MirroredHeadResult =
  | { readonly ok: true; readonly content: string; readonly version: StoredHeadVersion }
  | { readonly ok: false; readonly reason: 'not-mirrored' };

export interface StoredHeadStat {
  readonly size: number;
  readonly modifiedAt: number;
  readonly version?: StoredHeadVersion;
  readonly title?: string;
  readonly icon?: string;
  readonly lagging?: true;
}

export interface StoredKeyframe {
  readonly uptoSeq: number;
  readonly bytes: number;
}

export interface StoredStateSize {
  readonly keyframe: StoredKeyframe | undefined;
  readonly tailRows: number;
  readonly tailBytes: number;
  readonly storedBytes: number;
}

export const QUARANTINED_PAGE_DETAIL =
  "Loading this page crashed the brain's server twice, so the brain refuses it from now on; retrying, waiting or restoring a version does not clear it. Search keeps showing its last indexed text.";

export class QuarantinedDocumentError extends AgentWriteRefusedError {
  constructor() {
    super('document-too-large', QUARANTINED_PAGE_DETAIL);
    this.name = 'QuarantinedDocumentError';
  }
}

export type RebuildRefusalReason = 'quarantined' | 'busy';

export type GuardedOpen =
  | { readonly kind: 'admitted'; readonly run: <T>(body: () => Promise<T>) => Promise<T> }
  | { readonly kind: 'refused'; readonly reason: RebuildRefusalReason };

export interface CollaborationPersistence {
  readonly extension: Extension;

  readonly admitSync?: (frame: beforeSyncPayload) => Promise<boolean>;

  readonly seedStrategy: SeedStrategy;

  readStoredHead(name: DocumentPath): Promise<StoredHeadResult>;

  readonly readStoredStateSize?: (name: DocumentPath) => Promise<StoredStateSize | undefined>;

  readonly guardOpen?: (name: DocumentPath) => Promise<GuardedOpen>;

  readStoredHeads(): Promise<readonly StoredHeadEntry[]>;

  readonly readStoredHeadsMentioning?: (
    needles: readonly string[],
    options: StoredHeadsMentionOptions,
  ) => Promise<CappedStoredHeads>;

  readonly readStoredHeadsCapped?: (cap: StoredHeadsCap) => Promise<CappedStoredHeads>;

  readonly readMirroredHead?: (name: DocumentPath) => Promise<MirroredHeadResult>;

  readonly mirroredHeadsMentioning?: (
    needles: readonly string[],
  ) => Promise<ReadonlyMap<DocumentPath, boolean>>;

  readonly statStoredHeads?: (
    names: readonly DocumentPath[],
  ) => Promise<ReadonlyMap<DocumentPath, StoredHeadStat>>;

  readonly replayStoredState?: (
    name: DocumentPath,
    into: YDoc,
    at?: StoredHeadVersion,
  ) => Promise<StoredStateReplay>;

  readonly recentlyWrittenDocs?: (
    session: string,
    since: number,
  ) => Promise<readonly DocumentPath[]>;

  readonly findCommittedCommand?: (
    session: string,
    principal: string,
    command: string,
    since: number,
    stdinDigest?: string,
  ) => Promise<CommittedCommand | undefined>;

  readonly captureAgentWrite?: (write: AgentDirectWrite) => Promise<void>;

  readonly pageGrowthLimit?: number;

  readonly commitStagedWrites?: (commit: StagedWritesCommit) => Promise<StagedWritesOutcome>;

  readonly linkRenameWindows?: LinkRenameWindows;

  readonly unwrittenEmptyPageSeed?: (documentName: DocumentPath) => Uint8Array | undefined;

  readonly captureUndoWrite?: (write: UndoDirectWrite) => Promise<boolean>;

  readonly drain?: (
    timeoutMs: number,
    options?: { readonly stop?: boolean; readonly cacheTimeoutMs?: number },
  ) => Promise<boolean>;

  readonly retainedWork?: () => number;

  readonly reconcileStoredHeads?: (signal: AbortSignal) => Promise<void>;

  readonly onAppended?: (listener: (docId: DocId) => void) => () => void;

  readonly residentLifetimes?: ResidentLifetimes;

  readonly attachSettlement?: (sink: DocumentSettlementSink) => () => void;

  readonly settleDocument?: (
    lineage: DocumentLineage,
    timeoutMs: number,
    options?: { readonly retryParked?: boolean; readonly cacheTimeoutMs?: number },
  ) => Promise<boolean>;

  readonly segmentRefusing?: (lineage: DocumentLineage) => boolean;

  readonly segmentRefusalCause?: (lineage: DocumentLineage) => SegmentRefusalCause | undefined;

  readonly onWriteRefusal?: (
    listener: (lineage: DocumentLineage, event: WriteRefusalEvent) => void,
  ) => () => void;

  readonly reconcileResident?: (
    document: YDoc,
    lineage: DocumentLineage,
    options: { readonly applyDurable: boolean },
  ) => Promise<ResidentReconciliation>;
}

export interface DocumentLineage {
  readonly id: DocId;
  readonly epoch: string;
}

export type DocumentWriteReceipt = DocumentLineage & StoredHeadVersion;

export type DocumentSettlementFailure =
  | 'residual-append-failed'
  | 'resident-write-unsettled'
  | 'committed-replay-failed'
  | 'committed-replay-skipped'
  | 'socket-application-unproven'
  | 'bridge-failed';

export interface DocumentSettlementSink {
  loaded(document: YDoc, lineage: DocumentLineage, seq: number): void;
  admitCapture?(document: YDoc, connection: object): Promise<void>;
  assertResidentLineage(document: YDoc, lineage: DocumentLineage): void;
  captured(
    document: YDoc,
    connection: object,
    lineage: DocumentLineage,
    seq: number,
    update: Uint8Array,
  ): void;
  appended(lineage: DocumentLineage, seq: number, representedBy: YDoc | undefined): void;
  represented(document: YDoc, lineage: DocumentLineage, seq: number): void;
  failed(
    document: YDoc | undefined,
    lineage: DocumentLineage,
    cause: DocumentSettlementFailure,
  ): void;
  task(lineage: DocumentLineage, task: Promise<unknown>): void;
  retainedLanded(lineage: DocumentLineage): void;
}

export type ResidentReconciliation =
  | { readonly ok: true; readonly seq: number }
  | {
      readonly ok: false;
      readonly reason: 'segment-refusing' | 'lineage-changed' | 'unproven';
    };

export type HistoryCapability = 'checkpoint-history';

const logSequence = z.int().nonnegative();
const sqliteInt64 = z.int64();
const sqliteRowId = z
  .string()
  .regex(/^(?:0|-?[1-9]\d{0,18})$/)
  .pipe(z.string().refine((value) => sqliteInt64.safeParse(BigInt(value)).success));

export const HistoryPositionSchema = z.union([
  z.tuple([z.literal('wip'), z.int().positive()]),
  z.tuple([z.literal('rename'), logSequence, z.int(), sqliteRowId]),
]);

export type HistoryPosition = Readonly<z.infer<typeof HistoryPositionSchema>>;

export interface HistoryListing {
  readonly continuation?: { readonly offset: number; readonly after: HistoryPosition };
  readonly entries: readonly TimelineEntry[];
  readonly total: number;
  readonly hasMore: boolean;
  readonly document?: 'absent';
}

export type HistoryDocTarget =
  | { readonly doc: DocumentPath; readonly docId?: never }
  | { readonly docId: DocId; readonly doc?: never };

export type HistoryListRequest = HistoryDocTarget & {
  readonly limit: number;
  readonly offset: number;
  readonly after?: HistoryPosition;
};

export type VersionContentRequest = HistoryDocTarget & {
  readonly version: string;
  readonly withEntry?: boolean;
};

export type HistoryReadRefusal =
  | {
      readonly ok: false;
      readonly reason: 'unavailable';
      readonly cause: 'archive-unreachable' | 'archive-reads-saturated';
    }
  | {
      readonly ok: false;
      readonly reason: 'version-unreadable';
      readonly cause: 'gap' | 'digest' | 'quarantined';
    };

export type VersionContentResult =
  | {
      readonly ok: true;
      readonly version: string;
      readonly content: string;
      readonly timestamp: string;
      readonly entry?: TimelineEntry;
      readonly saturated?: boolean;
    }
  | { readonly ok: false; readonly reason: 'not-found'; readonly document?: 'absent' }
  | HistoryReadRefusal;

export type StoredStateReplay =
  | { readonly ok: true; readonly version: StoredHeadVersion }
  | { readonly ok: false; readonly reason: 'not-found' }
  | HistoryReadRefusal;

export type StoredTextAt =
  | { readonly ok: true; readonly content: string; readonly version: StoredHeadVersion }
  | Exclude<StoredStateReplay, { readonly ok: true }>;

export interface CheckpointHistoryStore {
  readonly capability: HistoryCapability;
  listHistory(request: HistoryListRequest): Promise<HistoryListing>;
  readVersionContent(request: VersionContentRequest): Promise<VersionContentResult>;
}

export type HistoryStore = CheckpointHistoryStore;

export interface AssetSourceMetadata {
  readonly byteLength: number;
  readonly contentType: string;
  readonly sha256?: string;
}

export interface RestartableAssetSource extends AssetSourceMetadata {
  readonly kind: 'restartable';
  readonly tempPath?: string;
  openStream(): ReadableStream<Uint8Array>;
}

export interface OneShotAssetSource extends AssetSourceMetadata {
  readonly kind: 'one-shot';
  readonly stream: ReadableStream<Uint8Array>;
}

export type AssetSource = RestartableAssetSource | OneShotAssetSource;

export type AssetPutRefusal =
  | 'exists'
  | 'invalid-path'
  | 'too-large'
  | 'rate-limited'
  | 'content-mismatch'
  | 'storage-full'
  | 'storage-readonly'
  | 'storage-error';

export type AssetPutResult =
  | { readonly ok: true }
  | { readonly ok: false; readonly reason: AssetPutRefusal };

export type AssetReplaceResult =
  | AssetPutResult
  | { readonly ok: false; readonly reason: 'changed' };

export interface AssetHead {
  readonly byteLength: number;
}

export type AssetDeleteRefusal = 'invalid-path' | 'storage-error';

export type AssetDeleteResult =
  | { readonly ok: true }
  | { readonly ok: false; readonly reason: AssetDeleteRefusal };

export interface AssetByteRange {
  readonly start: number;
  readonly end: number;
}

export interface AssetGetOptions {
  readonly range?: AssetByteRange;
}

export type AssetGetRefusal = 'invalid-path' | 'not-found' | 'storage-error';

export type AssetGetResult =
  | {
      readonly ok: true;
      readonly stream: ReadableStream<Uint8Array>;
      readonly byteLength: number;
      readonly path: string;
      readonly mtimeMs?: number;
    }
  | { readonly ok: false; readonly reason: AssetGetRefusal };

export class AssetReadEndedEarlyError extends Error {
  constructor() {
    super('The download ended before reaching its announced size');
    this.name = 'AssetReadEndedEarlyError';
  }
}

export interface AssetDuplicateCriteria {
  readonly byteLength: number;
  readonly sha256: string;
}

// STOP: every `path` below is content-relative and its `\` is a segment separator only on win32, so a backend resolves one through `BACKSLASH_IS_PATH_SEPARATOR` in `path-utils.ts` and never by unconditional normalization.
export interface AssetStore {
  put(path: string, source: AssetSource): Promise<AssetPutResult>;

  replace?(
    path: string,
    source: RestartableAssetSource,
    expectedSha256: string,
  ): Promise<AssetReplaceResult>;

  head(path: string): Promise<AssetHead | null>;

  delete(path: string): Promise<AssetDeleteResult>;

  get(path: string, options?: AssetGetOptions): Promise<AssetGetResult>;

  findDuplicate?(dir: string, criteria: AssetDuplicateCriteria): Promise<string | null>;

  listNames?(dir: string): Promise<readonly string[] | null>;

  readSha256?(path: string): Promise<string | null>;
}

export type AssetMultipartRefusal =
  | 'invalid-path'
  | 'not-found'
  | 'invalid-part'
  | 'part-too-small'
  | 'rate-limited'
  | 'storage-full'
  | 'storage-error';

export type AssetMultipartResult<T extends object> =
  | ({ readonly ok: true } & T)
  | { readonly ok: false; readonly reason: AssetMultipartRefusal };

export interface AssetUploadedPart {
  readonly partNumber: number;
  readonly etag: string;
}

export interface AssetMultipartStore {
  createMultipartUpload(
    path: string,
    metadata: { readonly contentType: string },
  ): Promise<AssetMultipartResult<{ readonly uploadId: string }>>;
  uploadPart(
    path: string,
    uploadId: string,
    partNumber: number,
    source: { readonly byteLength: number; readonly stream: ReadableStream<Uint8Array> },
  ): Promise<AssetMultipartResult<AssetUploadedPart>>;
  completeMultipartUpload(
    path: string,
    uploadId: string,
    parts: readonly AssetUploadedPart[],
  ): Promise<AssetMultipartResult<{ readonly byteLength: number }>>;
  abortMultipartUpload(path: string, uploadId: string): Promise<AssetMultipartResult<object>>;
}

export type ChangeListener = (generation: number) => void;

export type MarkdownBytesListener = (
  name: DocumentPath,
  bytes: number,
  previousBytes: number | undefined,
  replacedOversizedListing?: boolean,
) => void;

export interface ChangeSignal {
  getGeneration(): number;

  getContentGeneration(): number;

  getIndex(): AllFileEntries;

  subscribe(listener: ChangeListener): () => void;

  subscribeMarkdownBytes?(listener: MarkdownBytesListener): () => void;

  projectedMarkdownBytesCovering?(id: DocId, version: StoredHeadVersion): number | undefined;

  observeOversizedMarkdownListing?(id: DocId, version: StoredHeadVersion): void;
}

export interface LeaseHandle {
  markDraining(): Promise<void>;
  release(): Promise<void>;
}

export interface Lease {
  acquire(): Promise<LeaseHandle>;
}

export interface SkillCopyPlacement {
  readonly skillName: string;
  readonly copyPath: string;
  readonly syncedHash: string;
}

export interface SkillCopyPlacementStore {
  list(): Promise<readonly SkillCopyPlacement[]>;
  record(
    placements: readonly SkillCopyPlacement[],
    authority?: BrainActionAuthority,
  ): Promise<void>;
  forget(
    skillName: string,
    copyPaths?: readonly string[],
    authority?: BrainActionAuthority,
  ): Promise<void>;
  converted?(): Promise<boolean>;
  finishConversion?(authority?: BrainActionAuthority): Promise<void>;
}

export type SkillImportRecords = Readonly<Record<string, SkillLockEntry>>;

export interface SkillImportRecordStore {
  read(): Promise<SkillImportRecords>;
  change(
    update: (records: SkillImportRecords) => SkillImportRecords,
    authority?: BrainActionAuthority,
  ): Promise<void>;
}

export interface SkillBaselineHistory {
  recordArtifactVersion(input: {
    readonly subjectKey: string;
    readonly path: string;
    readonly createdBy: string;
    readonly onBehalfOf?: string;
    readonly files: readonly { readonly path: string; readonly bytes: Uint8Array }[];
  }): Promise<
    | { readonly ok: true; readonly version: string; readonly recorded: boolean }
    | { readonly ok: false; readonly reason: 'too-large' }
  >;
  revertableSkills(
    records: readonly { readonly name: string; readonly baselineRef?: string }[],
  ): Promise<ReadonlySet<string>>;
  readArtifactVersionById(input: { readonly version: string }): Promise<
    | {
        readonly files: readonly {
          readonly path: string;
          readonly bytes: Uint8Array<ArrayBuffer>;
        }[];
      }
    | undefined
  >;
}

export type StoredFileReference =
  | { readonly kind: 'document'; readonly id: string }
  | { readonly kind: 'asset'; readonly id: string }
  | { readonly kind: 'folder'; readonly id: string };

interface StoredFileRowBase {
  readonly id: string;
  readonly parentFolderId: string | null;
  readonly path: string;
  readonly createdAt: number;
  readonly updatedAt: number;
}

export interface StoredFolderRow extends StoredFileRowBase {
  readonly kind: 'folder';
  readonly hasChildren: boolean;
}

export interface StoredDocumentRow extends StoredFileRowBase {
  readonly kind: 'document';
  readonly path: DocumentPath;
  readonly executable: boolean;
}

export interface StoredAssetRow extends StoredFileRowBase {
  readonly kind: 'asset';
  readonly state: 'complete';
  readonly size: number;
  readonly assetClass: string;
  readonly contentType: string;
  readonly sha256: string | null;
  readonly etag: string;
  readonly executable: boolean;
}

export interface StoredUploadRow extends StoredFileRowBase {
  readonly kind: 'asset';
  readonly state: 'uploading' | 'unfinished';
  readonly size: number;
  readonly assetClass: string;
}

export interface StoredSymlinkRow extends StoredFileRowBase {
  readonly kind: 'symlink';
  readonly linkTarget: string;
  readonly resolved: StoredFileReference | null;
}

export type StoredFileRow =
  | StoredFolderRow
  | StoredDocumentRow
  | StoredAssetRow
  | StoredUploadRow
  | StoredSymlinkRow;

export interface StoredFileHistory {
  readonly historyBytes: number;
}

export type StoredListedFileRow =
  | StoredFolderRow
  | (StoredDocumentRow & StoredFileHistory)
  | (StoredAssetRow & StoredFileHistory)
  | (StoredUploadRow & StoredFileHistory)
  | StoredSymlinkRow;

export interface StoredFileListing {
  readonly rows: readonly StoredListedFileRow[];
  readonly folderId: string | null;
  readonly folderPath: string;
  readonly folderRevision: number;
}

type FileLeaf<Row> = Row extends StoredFileRow
  ? Omit<Row, 'path' | 'resolved'> & { readonly name: string }
  : never;

export type StoredFileLeaf = FileLeaf<StoredFileRow>;

export type StoredListedFileLeaf = FileLeaf<StoredListedFileRow>;

export interface FileListingScope {
  readonly folder: { readonly id: string } | { readonly path: string } | null;
  readonly recursive: boolean;
}

export interface StoredFileTree extends Omit<StoredFileListing, 'rows'> {
  readonly children: ReadonlyMap<string | null, readonly StoredListedFileLeaf[]>;
  materialize(leaf: StoredFileLeaf, path: string): StoredFileRow;
}

export type StoredFileKind = 'folder' | 'asset' | 'symlink';

export interface NamespaceRepository {
  readRevisions(folderIds: readonly string[]): Promise<{
    readonly revisions: readonly (number | null)[];
  }>;
  listFiles(input: FileListingScope): Promise<StoredFileListing>;
  listFileTree(input: FileListingScope): Promise<StoredFileTree>;
  resolveDirectory(path: string): Promise<{ readonly folderId: string | null } | undefined>;
  fileById(kind: StoredFileKind, id: string): Promise<StoredFileRow | undefined>;
  fileAtPath(kind: 'folder' | 'asset', path: string): Promise<StoredFileRow | undefined>;
}

export class DirectoryNotFoundError extends Error {
  constructor() {
    super('Folder not found');
    this.name = 'DirectoryNotFoundError';
  }
}

export interface StorageProviders {
  readonly docRegistry: DocRegistry;
  readonly collaborationPersistence: CollaborationPersistence;
  readonly historyStore: HistoryStore;
  readonly assetStore: AssetStore;
  readonly changeSignal: ChangeSignal;
  readonly lease: Lease;
  readonly skillCopyPlacements?: SkillCopyPlacementStore;
  readonly skillImports?: SkillImportRecordStore;
  readonly skillBaselines?: SkillBaselineHistory;
  readonly namespaceRepository?: NamespaceRepository;
  readonly folderSync?: FolderSyncStore;
  readonly capacity?: BrainCapacityReader;
}
