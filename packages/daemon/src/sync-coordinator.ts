import { randomUUID } from 'node:crypto';
import {
  closeSync,
  existsSync,
  constants as fsConstants,
  fstatSync,
  lstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  readSync,
  realpathSync,
  type Stats,
  statSync,
} from 'node:fs';
import { access, lstat, readdir, rename, rmdir, writeFile } from 'node:fs/promises';
import { basename, dirname, isAbsolute, join, posix, relative, sep } from 'node:path';
import {
  applyFastDiff,
  CLOUD_DOCUMENT_MAX_BYTES,
  DOCUMENT_OPEN_BYTE_LIMIT,
  DocumentSchema,
  documentSourceBytes,
  isReservedBrainStatePath,
  LIFECYCLE_ROOT,
  LINEAGE_DOC_ID_KEY,
  textSiblingOfPage,
} from '@inkeep/openknowledge-core';
import { decomposedPathSegment } from '@inkeep/openknowledge-core/asset-naming';
import { cloudStateDirectoryMode } from '@inkeep/openknowledge-core/constants/openknowledge-user-home';
import type {
  CloudFolderCommandResult,
  CloudFolderConflictContent,
  CloudFolderHistoryRow,
  CloudFolderRecoveryRearmCause,
  CloudFolderResolution,
  CloudFolderStuckDoc,
} from '@inkeep/openknowledge-core/desktop-bridge';
import {
  cloudFolderRecoveryCause,
  cloudFolderStuckStopped,
  isFolderSyncUnregisteredHold,
  REJECTED_ATTACHMENT_CHANGE_DETAIL,
  REJECTED_NEW_ATTACHMENT_DETAIL,
} from '@inkeep/openknowledge-core/desktop-bridge';
import {
  createMachineTransitionLog,
  type MachineTransitionLog,
} from '@inkeep/openknowledge-core/machine-transition-log';
import {
  classifyPublicApiError,
  cloudBrainApiAddress,
  FILE_LIST_MAX_LIMIT,
  FOLDER_SYNC_UPGRADE_REQUIRED,
  isPublicApiAnswerObject,
  type OperationRefusalReason,
} from '@inkeep/openknowledge-core/public-api';
import {
  type FileRoute,
  fileRouteOfName,
  isDocumentName,
  isWholeFileUtf8,
  NAME_ONLY_SCOPE,
} from '@inkeep/openknowledge-core/route-admit';
import { isTransientName, statMtimeMs } from '@inkeep/openknowledge-core/server';
import type { UploadLimits } from '@inkeep/openknowledge-core/uploads';
import { formatFileSize } from '@inkeep/openknowledge-core/utils/file-size';
import type { Utf8VerdictCache } from '@inkeep/openknowledge-server';
import { IgnorePolicyUnavailableError } from '@inkeep/openknowledge-server';
import { isRacyStat, sampleWallClockNs } from '@inkeep/openknowledge-server/stat-signature';
import { setActiveSpanAttributes, withSpan } from '@inkeep/openknowledge-server/telemetry';
import {
  type RecoveryEpisode,
  type RecoveryEvidence,
  type RecoveryOperation,
  unknownRecoveryEvidence,
} from '@inkeep/openknowledge-sqlite-storage/local-projection/recovery-state';
import { context, ROOT_CONTEXT, SpanStatusCode } from '@opentelemetry/api';
import * as Y from 'yjs';
import type {
  DirtyHint,
  DirtySet,
  RelevanceToken,
  RelevanceVerdict,
  SettlerClock,
  SettlerTimers,
} from './activity-settler.ts';
import { AdmissionReplicaRetentionError } from './admission-retention.ts';
import { decideApply, decideLocalPush } from './apply-decision.ts';
import type { ApprovedBatchRunner } from './approved-batch.ts';
import {
  handoffBase,
  type StoredFileHandoff,
  storedFilesReplacedByDocuments,
} from './asset-document-handoff.ts';
import {
  type AssetBaseHttp,
  type AssetHttp,
  createAssetHttp,
  parseAssetListingRow,
  parseListedUpload,
} from './asset-http.ts';
import {
  AssetLane,
  type AssetLaneFs,
  assetStuckSubject,
  bindingActor,
  type ChurnWindows,
  type DrainStep,
  defaultAssetLaneFs,
  type EndedUploads,
  isAssetStuckSubject,
  type TransferWidths,
  toUploadFileStatus,
  type UploadNudge,
} from './asset-lane.ts';
import {
  type AssetHold,
  type AssetRecord,
  type AssetSettlement,
  cloudEquivalent,
  cloudNameFold,
  cloudNameFolds,
  executableBitOf,
  fullCaseFold,
  heldStuckFacts,
  isCaseVariant,
  isLinkOnInboundFloor,
  isOnInboundFloor,
  isOnInboundFloorPath,
  type ListedUpload,
  type LocalCopy,
  PATH_EXCLUDED,
  type PathFold,
  parseAssetId,
  parseSha256Hex,
  pathFold,
  type RelPath,
  type RoutedAdmission,
  type SyncMode,
  sameStatHints,
  sha256Bytes,
  UPLOAD_CHANNEL_BY_SYNC_MODE,
  UPLOAD_END_MODES,
  type UploadEndMode,
} from './asset-model.ts';
import {
  noteOwnAssetTrash,
  noteOwnAssetWrites,
  type OwnAssetEffects,
} from './asset-own-effects.ts';
import {
  type BindingCommandResult,
  BindingSafetyGate,
  type RootCommandExpectation,
  type RootCommandResult,
} from './binding-safety/binding-safety-gate.ts';
import {
  type ConfirmGitCoverageRequest,
  type ConfirmGitCoverageResult,
  GitCoverageGuard,
  type GitCoverageOptions,
  type GitCoverageResult,
} from './binding-safety/git-coverage-guard.ts';
import type { StagedChoiceRecord } from './binding-safety/held-conflict-store.ts';
import { assertAdmitted, ensureDirectoryInRoot } from './binding-safety/root-directory.ts';
import {
  crossAll,
  isSafetyRefusal,
  ROOT_HOLD_KINDS,
  type SafetyGrant,
  type SafetyHold,
  type SafetyPermit,
  type SafetyRefusal,
  type SafetyScope,
  type SafetyStatus,
} from './binding-safety/safety-model.ts';
import type { UnackedPushStore } from './binding-safety/unacked-push-store.ts';
import {
  BindingSettling,
  type ReviewItemRequest,
  type ReviewItemResult,
  type StagedReviewContent,
  safetyStatusWith,
} from './binding-settling.ts';
import { DETECTOR_POLICY } from './bulk-policy.ts';
import { createDaemonLiveness, discoverDaemonLiveness } from './collaboration-liveness.ts';
import { mapWithConcurrency } from './concurrency.ts';
import { containsConflictBlock } from './conflict-block.ts';
import { contentHash } from './content-hash.ts';
import {
  COORDINATOR_LIFECYCLE_TRANSITIONS,
  COORDINATOR_STARTING,
  type CoordinatorLifecycleEvent,
  type CoordinatorLifecycleEventKind,
  type CoordinatorLifecycleRefusal,
  type CoordinatorLifecycleState,
  type CoordinatorLifecycleStateKind,
  type CoordinatorLifecycleStep,
  coordinatorActivated,
  coordinatorInputsClosed,
  coordinatorStopRequested,
  stepCoordinatorLifecycle,
} from './coordinator-lifecycle-machine.ts';
import {
  type CollisionServerClient,
  CreateCollisionResolver,
  connectionCollisionClient,
  type LocalCreate,
  type ServerDocSnapshot,
} from './create-collision.ts';
import {
  type CloudAttachment,
  type CloudFolderRecords,
  type CloudSnapshotRead,
  type ListingVersion,
  preserveAfterStartFailure,
  recheckDamagedCustody,
  type UnusableRecords,
} from './custody-preservation.ts';
import {
  type CheckpointVersion,
  type ConflictRow,
  CustodyStore,
  type DocKey,
  type DocMapping,
  type DocMappingWithId,
  EMPTY_REPLICA_UPDATE,
} from './custody-store.ts';
import { DeleteSync, type LocalDeleteOutcome } from './delete-sync.ts';
import { DiskFullHold, type HeldDownload, measureVolume } from './disk-full-hold.ts';
import { classifyDiskEntry, type DiskEntry, type DiskLinkFs } from './disk-links.ts';
import { resolveDiskSpelling } from './disk-spelling.ts';
import {
  bindGuardedDoc,
  DocLineageMismatchError,
  DocNotFoundError,
  DocumentOpenFailedError,
  type GuardedDocConnection,
  isMovedAwayRefusal,
  LiveDocumentTooLargeError,
  type LiveEditRefusal,
  LiveResidentLimitError,
  ResidentLimitError,
} from './doc-connection.ts';
import {
  type DocLocation,
  type DocReadFs,
  type DocTarget,
  docReadFlags,
  type FoundDoc,
  type FoundLocation,
  locateDocTarget,
  nodeDocReadFs,
  openContainedFile,
  resolveDocTarget,
  resolveDocTargetWithin,
  sizeDocTarget,
  type UnadmittedDoc,
} from './doc-target.ts';
import { downloadDocument } from './document-download.ts';
import {
  documentModeStep,
  keptMode,
  regularFileMode,
  setRegularFileExecutable,
} from './document-mode.ts';
import {
  type DocumentRecoveryProvider,
  discoverDocumentRecoveryProvider,
} from './document-recovery-provider.ts';
import {
  assertCloudDocumentSize,
  assertPageGrowth,
  CloudDocumentTooLargeError,
  PageNotUtf8Error,
  type PageRefusal,
  type PageSizeRefusal,
  PageTooLargeError,
  pageEncodingRefusal,
  pageSizeRefusal,
} from './document-size.ts';
import { isErrno, isLocalReadUnavailable, isMissingEntry } from './errno.ts';
import type {
  ConflictShape,
  DaemonEvent,
  DaemonEventListener,
  RepairOutcome,
  SafetyOutcomeFields,
  StuckReason,
  UnstuckHow,
  UploadRecheckResult,
} from './events.ts';
import {
  CloudConflictMarkersError,
  CloudNameClashError,
  clashTargetOf,
  classifyFailure,
  conflictShapeOf,
  creationNotCommitted,
  DISK_FULL,
  DocumentAdmissionRefused,
  type FailureClassification,
  type FailureInjector,
  type FailureSite,
  FolderSyncNotReadyError,
  FolderSyncOperationFailedError,
  FolderSyncOutcomeUnknownError,
  FolderSyncUnknownRefusalError,
  failureDetail,
  failureErrnoCode,
  folderWideFailure,
  isAuthFailure,
  TextSiblingSettlingError,
} from './failure-classes.ts';
import { fenceUnackedReplicas } from './fence-unacked-replicas.ts';
import { type FileId, fileIdOf, fileIdOfIdentity, parseFileId } from './file-id.ts';
import {
  createFolderFailureReporter,
  type FolderCleanupStep,
  type FolderFailureReporter,
  policyFailureCause,
} from './folder-diagnostics.ts';
import {
  ReadEscapeError,
  resolveWriteTargetWithinFolder,
  SymlinkCycleError,
  toPosix,
  WRITE_TARGET_REFUSED,
  WriteEscapeError,
} from './folder-escape.ts';
import {
  createFolderRouter,
  createFolderScope,
  type FolderScope,
  holdsRegularFile,
  mayReadFile,
  type RefreshableFolderScope,
  scopedRouter,
} from './folder-scope.ts';
import {
  type ConditionalCreateOutcome,
  type InitialCreateResult,
  pagePathRefusal,
} from './folder-sync/document-operations.ts';
import {
  type ConflictSides,
  HeldConflicts,
  type LocalEffectHalt,
  type StageRequest,
  type StageResult,
  type UnstageRequest,
  type UnstageResult,
} from './folder-sync/held-conflicts.ts';
import type { OperationAttempt } from './folder-sync/journal.ts';
import type { LinkSyncOutcome } from './folder-sync/link-operations.ts';
import type { CreatedPageSettlement } from './folder-sync/local-phases.ts';
import { ReviewItemReader } from './folder-sync/review-item-content.ts';
import { type FolderSyncSession, targetPath } from './folder-sync/session.ts';
import {
  createFolderSyncWiring,
  type FolderSyncProtocolConfig,
  type FolderSyncWiring,
} from './folder-sync/wiring.ts';
import { nextRefusalRecheckMs } from './folder-sync-binding-machine.ts';
import {
  countDiskLink,
  recordHoldTransitions,
  registerSafetyTelemetrySource,
} from './folder-sync-telemetry.ts';
import {
  type FolderWalk,
  type LocalSkipReason,
  syncedDiskLink,
  walkFolder,
} from './folder-walk.ts';
import {
  type AssetTouchSignals,
  type FileChangeObservation,
  type FolderEvent,
  type ObservedDocument,
  type RawEventKind,
  REVIEWED_UNLINK,
  type WatcherSignal,
} from './folder-watcher.ts';
import {
  birthsAgree,
  encodeFsIdentity,
  fileBirthFrom,
  fileStatHints,
  probeFsIdentity,
  sameEncodedFsIdentity,
} from './fs-identity.ts';
import {
  documentReconciler,
  evaluateMerge,
  mergesTextLines,
  type ReconcileInput,
} from './guarded-merge.ts';
import { IncomingChanges, type IncomingCustody, type IncomingRef } from './incoming-changes.ts';
import { createLaneRouter, type LaneRouter, type RoutedPath, type RouteOutcome } from './lane.ts';
import {
  type FolderContentDeps,
  type LinkCustody,
  type LinkRow,
  ownsDiskLink,
  projectLinkRows,
  recordDiskLink,
  standsInForLink,
  trackManagedCopies,
  unbackedInFolder,
} from './link-projection.ts';
import { type LocalOnlyFiles, readLocalOnlyFiles } from './local-only-files.ts';
import {
  inboundFloorSubject,
  isInboundRefusalSubject,
  isLocalSkipSubject,
  localSkipSubject,
  unsupportedNameSubject,
} from './local-skips.ts';
import { createDaemonLogger, type DaemonLogger } from './logger.ts';
import { ManagedCopyPaths } from './managed-copies.ts';
import { type HeldPublication, Materializer, type RecoveredPublication } from './materializer.ts';
import { NoticeRecorder } from './notices.ts';
import {
  OUTSTANDING_PUSH_NONE,
  OUTSTANDING_PUSH_TRANSITIONS,
  type OutstandingPushEvent,
  type OutstandingPushEventKind,
  type OutstandingPushState,
  type OutstandingPushStateKind,
  stepOutstandingPush,
} from './outstanding-push-machine.ts';
import {
  type DaemonPublicApi,
  daemonPublicApi,
  documentVersionTexts,
  isMissingDocument,
  publicApiFailure,
  readServerDocument,
  type ServerDocument,
} from './public-api.ts';
import {
  equalPublicationBytes,
  type FileObservation,
  PublicationFileError,
  type PublicationRecord,
} from './publication.ts';
import { safetyPollBase } from './reconcile-cadence.ts';
import { type DetectedOp, detectRenames, type FileIdentityHint } from './rename-detect.ts';
import {
  aliasAwareLookup,
  custodyLookup,
  mappingVacated,
  RenameSync,
  renameChangesKind,
  type ServerRename,
} from './rename-sync.ts';
import { retainLocalText } from './retain-local-text.ts';
import type {
  ReviewCommandResult,
  ReviewExpectation,
  ReviewKeepPausedResult,
  ReviewPageRequest,
  ReviewPageResult,
  ReviewRevisionExpectation,
  ReviewStaleness,
  ReviewStatusResult,
  SettlingDetail,
} from './review-commands.ts';
import {
  planReviewRevert,
  type RevertRemoval,
  type RevertRestore,
  type RevertStep,
  type ReviewRevertOutcome,
  type ReviewRevertStop,
} from './review-revert.ts';
import type { LocalPresence, ReviewOperation, ReviewSnapshot } from './review-snapshot.ts';
import { RouteTally } from './route-tally.ts';
import { type RunningDaemon, runDaemon } from './run-daemon.ts';
import { openServerChangeFeed, type ServerChangeFeed } from './server-change-feed.ts';
import {
  isObservationUnavailable,
  observeSettled,
  type ScopedBaseline,
  type SettledObservation,
} from './settled-inventory.ts';
import {
  assetItemId,
  type BaselineEntity,
  type CloudSnapshotSource,
  documentItemId,
} from './settled-plan.ts';
import { readStableFileDigest } from './stable-file-digest.ts';
import { StagingCopies } from './staging-copies.ts';
import {
  type AdmittedCloudMove,
  DEFAULT_RETRY_BACKOFF_MS,
  type DownloadOrigin,
  isBestEffortDownload,
  isLiveEditRefusal,
  isResidentLimitRefusal,
  jitterBackoff,
  LOCAL_DELETE_ORIGIN,
  LOCAL_RENAME_ORIGIN,
  type ObservedEvidence,
  RETRY_MAX_PER_TICK,
  type RetryEscalation,
  retriesUntilResolved,
  type StuckEntry,
  type StuckMark,
  StuckRegistry,
} from './stuck-registry.ts';
import type { SymlinkDiskForm } from './symlink-custody.ts';
import { SyncFailureBackoff } from './sync-failure-backoff.ts';
import { isFolderRelPath, parseSyncedItem, type SyncedLocationResult } from './synced-location.ts';
import {
  countDiskFullHold,
  countEchoHits,
  countMergeOutcome,
  countReachabilityTransition,
  countRecoveryReplay,
  countRecoveryStart,
  countRepair,
} from './telemetry.ts';
import {
  CollaborationUnavailableError,
  type DaemonTransport,
  daemonBuildIdentity,
  FolderSyncIdentityRefusedError,
} from './transport.ts';
import { syncTrashDir, Trash, trashStamp } from './trash.ts';
import { HOST_NAME_RULES, type HostNameRules, refusesHostName } from './windows-names.ts';

const encoder = new TextEncoder();
const decoder = new TextDecoder('utf-8', { ignoreBOM: true });

class OriginalAdmissionRefused extends Error {
  readonly deferred: boolean;

  constructor(message: string, options: ErrorOptions & { readonly deferred?: boolean } = {}) {
    super(message, options);
    this.deferred = options.deferred ?? false;
  }
}

class OriginalAdmissionGated extends OriginalAdmissionRefused {
  constructor() {
    super('Folder sync is not admitting changes', { deferred: true });
  }
}

interface AccountWait {
  readonly accountId: string | null;
  readonly docId: string | null;
  readonly diskPath: string;
  readonly unresolvedInode: FileId | null;
}

class LocalAccountAdmissionRefused extends OriginalAdmissionRefused {
  readonly accountId: string | null;

  constructor(
    message: string,
    { accountId, deferred }: { accountId: string | null; deferred: boolean },
  ) {
    super(message, { deferred });
    this.accountId = accountId;
  }
}

const LOCAL_SAVE_ORIGINS = ['local-create', 'local-edit', LOCAL_RENAME_ORIGIN] as const;
type LocalSaveOrigin = (typeof LOCAL_SAVE_ORIGINS)[number];

function isLocalSaveOrigin(origin: string): origin is LocalSaveOrigin {
  return (LOCAL_SAVE_ORIGINS as readonly string[]).includes(origin);
}

function accountAdmissionRefusal(origin: string, accountId: string | null, message: string) {
  return isLocalSaveOrigin(origin)
    ? new LocalAccountAdmissionRefused(message, { accountId, deferred: true })
    : new OriginalAdmissionRefused(message, { deferred: true });
}

class SavedReplicaRetentionError extends Error {
  constructor(relPath: string, options: ErrorOptions) {
    super(
      `The damaged saved copy of '${relPath}' could not be kept, so it was not replaced`,
      options,
    );
    this.name = 'SavedReplicaRetentionError';
  }
}

interface DiscoveredCloudPage {
  readonly cloudIdentity: string;
  readonly moveName?: string;
}

type IncomingCloudMove = AdmittedCloudMove & { readFailure?: Error };

interface FailureOptions {
  readonly failedCloudMove?: AdmittedCloudMove;
  readonly shape?: ConflictShape;
  readonly origin?: DownloadOrigin;
  readonly content?: string | null;
  readonly evidence?: ObservedEvidence;
  readonly conflictEnded?: true;
}
class RecordedOriginalFailure extends Error {}

type OriginalOperationCheckpoint =
  | 'after-admission'
  | 'before-completion'
  | 'before-creation'
  | 'after-creation'
  | 'before-collision-rename'
  | 'after-collision-rename'
  | 'after-preservation'
  | 'after-effect-failure';

type OriginalOperationPhase =
  | { kind: 'ordinary' }
  | { kind: 'server-change' }
  | { kind: 'namespace-refresh' }
  | { kind: 'metadata-probe'; scheduled: RecoveryEpisode };

declare const admittedDocument: unique symbol;
type AdmittedDocumentPath = string & { readonly [admittedDocument]: true };

interface AwaitingMoves {
  readonly folders: ReadonlySet<string>;
  readonly movesOut: ReadonlyMap<string, AdmittedDocumentPath>;
}

const NO_AWAITING_MOVES: AwaitingMoves = { folders: new Set(), movesOut: new Map() };

type DocumentAdmission =
  | {
      readonly kind: 'admitted';
      readonly path: AdmittedDocumentPath;
      readonly diskPath: AdmittedDocumentPath;
    }
  | { readonly kind: 'excluded' }
  | { readonly kind: 'outside-document-lane' };
type AdmittedTarget = Omit<OpTarget, 'relPath'> & { readonly relPath: AdmittedDocumentPath };
type AdmittedStuckEntry = Omit<StuckEntry, 'relPath'> & { readonly relPath: AdmittedDocumentPath };
type StuckAdmission =
  | { readonly kind: 'admitted'; readonly entry: AdmittedStuckEntry }
  | { readonly kind: 'excluded' }
  | { readonly kind: 'inactive' }
  | { readonly kind: 'unreadable'; readonly cause: Error };
type DocumentAdmissionRouting = { readonly unread: LaneRouter; readonly read: LaneRouter };
type ExcludedDownloadIncident = Readonly<
  Pick<StuckEntry, 'docId' | 'documentPath' | 'relPath' | 'incidentId'>
>;
type LinkRefusal =
  | { readonly reason: 'symlink'; readonly diskTarget: string }
  | {
      readonly reason: 'lost-access';
      readonly diskTarget: string;
      readonly principal: string | null;
      readonly recheckAt: number;
      readonly recheckMs: number;
    };

const LOCAL_SKIP_OUTCOME = {
  symlink: 'symlink',
  'special-file': 'special',
  'secret-floor': null,
} as const satisfies Record<LocalSkipReason, RouteOutcome | null>;

interface Binding {
  readonly docId: string;
  documentPath: string;
  readonly relPath: string;
  conn: GuardedDocConnection;
  unobserve: () => void;
  lastUsed: number;
  lastActiveAt: number;
}

interface EvictedLineageRefusal {
  readonly conn: GuardedDocConnection;
  readonly documentPath: string;
  readonly relPath: string;
  readonly settledBase: string | null;
}

export interface ServerDeltaBoundEntry {
  readonly docId: string;
  readonly cloudPath: string;
  readonly relPath: string;
  readonly baseHash: string;
  readonly remoteRevision?: string | null;
}

type BoundCloudDocument = Omit<ServerDeltaBoundEntry, 'baseHash'>;

interface ServerDocRow {
  readonly relPath: string;
  readonly docId: string | null;
}

export interface ServerListing {
  readonly documents: readonly ServerDocRow[];
  readonly folders: readonly string[];
  readonly assets: readonly AssetRecord[];
  readonly symlinks: readonly { readonly path: string; readonly target: string }[];
  readonly uploads: readonly ListedUpload[];
  readonly skippedPaths: readonly string[];
  readonly outsideLaneDocuments: readonly ServerDocRow[];
  readonly inboundFloor: readonly string[];
  readonly unsupportedNames: readonly string[];
  readonly revisions: ReadonlyMap<string, string>;
  readonly executables: ReadonlySet<string>;
}

interface CloudNamespaceDiscovery {
  readonly listing: ServerListing;
  readonly documentRowsComplete: boolean;
  readonly identities: Map<string, Promise<string | null>>;
}

type CloudDocumentDiscovery =
  | { readonly kind: 'present'; readonly document: ServerDocRow }
  | { readonly kind: 'renamed'; readonly document: ServerDocRow }
  | { readonly kind: 'missing' }
  | { readonly kind: 'inconclusive'; readonly error: Error };

type MissingCloudDocumentRecovery =
  | { readonly kind: 'present'; readonly binding: Binding }
  | { readonly kind: 'renamed' }
  | { readonly kind: 'replaced' }
  | { readonly kind: 'missing' };

type AppliedListing = {
  readonly listing: ServerListing;
  readonly claimed: ReadonlySet<PathFold>;
  readonly canRetireMissingDownloads: boolean;
  readonly readEpoch: number;
};

type ListingRefusal = 'no-documents' | 'malformed-asset-row';

class ListingRefusedError extends Error {
  constructor(refusal: ListingRefusal) {
    super(`the cloud listing is incomplete (${refusal}), so nothing is reconciled against it`);
    this.name = 'ListingRefusedError';
  }
}

function refuseListing(refusal: ListingRefusal): never {
  throw new ListingRefusedError(refusal);
}

export function parseServerListing(
  body: unknown,
  router: LaneRouter,
  hostNames: HostNameRules = HOST_NAME_RULES,
): ServerListing {
  return parseServerListingWithCompleteness(body, router, hostNames).listing;
}

function claimedFolds(
  settlements: readonly AssetSettlement[],
  uploadFolds: ReadonlySet<PathFold>,
): Set<PathFold> {
  return new Set([...settlements.map((row) => row.relPathFold), ...uploadFolds]);
}

function parseServerListingWithCompleteness(
  body: unknown,
  router: LaneRouter,
  hostNames: HostNameRules = HOST_NAME_RULES,
): { listing: ServerListing; documentRowsComplete: boolean } {
  if (!isRecord(body) || !Array.isArray(body.items)) {
    refuseListing('no-documents');
  }
  const documents: ServerDocRow[] = [];
  const folders: string[] = [];
  const assets: AssetRecord[] = [];
  const symlinks: { path: string; target: string }[] = [];
  const uploads: ListedUpload[] = [];
  const skippedPaths: string[] = [];
  const outsideLaneDocuments: ServerDocRow[] = [];
  const inboundFloor: string[] = [];
  const unsupportedNames: string[] = [];
  const revisions = new Map<string, string>();
  const executables = new Set<string>();
  let documentRowsComplete = true;
  for (const row of body.items) {
    if (!isRecord(row)) {
      documentRowsComplete = false;
      continue;
    }
    if (row.kind === 'folder') {
      if (typeof row.path === 'string') folders.push(row.path);
      continue;
    }
    if (row.kind === 'asset') {
      if (row.status !== 'complete') {
        const upload = parseListedUpload(row);
        if (upload === null) refuseListing('malformed-asset-row');
        uploads.push(upload);
        continue;
      }
      const record = parseAssetListingRow(row);
      if (record === null) refuseListing('malformed-asset-row');
      if (isOnInboundFloor(record)) inboundFloor.push(record.path);
      else if (refusesHostName(record.path, hostNames)) unsupportedNames.push(record.path);
      assets.push(record);
      continue;
    }
    if (row.kind === 'symlink') {
      if (
        typeof row.path !== 'string' ||
        row.path.length === 0 ||
        typeof row.linkTarget !== 'string' ||
        row.linkTarget.length === 0
      )
        documentRowsComplete = false;
      else if (isLinkOnInboundFloor(row.path)) inboundFloor.push(row.path);
      else if (refusesHostName(row.path, hostNames)) unsupportedNames.push(row.path);
      else symlinks.push({ path: row.path, target: row.linkTarget });
      continue;
    }
    if (row.kind !== 'document') {
      documentRowsComplete = false;
      continue;
    }
    if (typeof row.path !== 'string' || row.path === '') {
      documentRowsComplete = false;
      continue;
    }
    const relPath = row.path;
    const revision = documentRevision(row);
    if (revision !== undefined) revisions.set(relPath, revision);
    if (isOnInboundFloorPath(relPath, null)) {
      inboundFloor.push(relPath);
      skippedPaths.push(relPath);
      continue;
    }
    if (refusesHostName(relPath, hostNames)) {
      unsupportedNames.push(relPath);
      skippedPaths.push(relPath);
      continue;
    }
    const docId = typeof row.id === 'string' && row.id !== '' ? row.id : null;
    if (router.route(relPath).lane !== 'document') {
      skippedPaths.push(relPath);
      outsideLaneDocuments.push({ relPath, docId });
      continue;
    }
    documents.push({ relPath, docId });
    if (row.executable === true) executables.add(relPath);
  }
  return {
    listing: {
      documents,
      folders,
      assets,
      symlinks,
      uploads,
      skippedPaths,
      outsideLaneDocuments,
      inboundFloor,
      unsupportedNames,
      revisions,
      executables,
    },
    documentRowsComplete,
  };
}

function documentRevision(row: Record<string, unknown>): string | undefined {
  return typeof row.version === 'string' ? row.version : undefined;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

export function assetHoldDetail(hold: Pick<AssetHold, 'reason' | 'subject'>): string | null {
  if (hold.reason === 'name-refused') {
    return hold.subject.kind === 'path' ? 'Rename the file or its folder to sync it.' : null;
  }
  if (hold.reason !== 'cloud-rejected') return null;
  return hold.subject.kind === 'path'
    ? REJECTED_NEW_ATTACHMENT_DETAIL
    : REJECTED_ATTACHMENT_CHANGE_DETAIL;
}

export function restoredLimitBytes(
  entry: Pick<StuckEntry, 'docId' | 'reason'>,
  uploadCap: number,
): number | null {
  if (entry.reason === 'page-too-large') return DOCUMENT_OPEN_BYTE_LIMIT;
  if (entry.reason !== 'too-large') return null;
  return isAssetStuckSubject(entry.docId) ? uploadCap : CLOUD_DOCUMENT_MAX_BYTES;
}

function restoredClashOf(entry: Pick<StuckEntry, 'reason' | 'detail'>): {
  readonly clashesWith?: string;
} {
  if (entry.reason !== 'name-clash') return {};
  const clashesWith = clashTargetOf(entry.detail);
  return clashesWith === null ? {} : { clashesWith };
}

export const DEFAULT_RECONCILE_INTERVAL_MS = 60_000;

export const DEFAULT_LIVE_RECONCILE_INTERVAL_MS = 600_000;

const DEFAULT_MAINTENANCE_INTERVAL_MS = 2_000;

const SUSPENSION_THRESHOLD_MS = 5_000;

export const ACCESS_PROBE_INTERVAL_MS = 30_000;

const CLOUD_ABSENT = 'absent';

const READ_REFUSALS: ReadonlySet<StuckReason> = new Set([
  'page-too-large',
  'page-not-utf8',
  'path-refused',
  'permission',
]);

const RECOVERY_BIND_TIMEOUT_MS = 5_000;

const RETRY_PASS_BUDGET_MS = 6_000;

const LOGGED_GONE_PAGES = 20;

const REPLACE_WATCH_GAP_MS = 250;

const SERVER_SIGNAL_SETTLE_MS = 500;

const SERVER_SIGNAL_MAX_WAIT_MS = 2_000;

const STARTUP_LIMITS_TIMEOUT_MS = 5_000;

const RECONCILE_JITTER = 0.1;

function jittered(ms: number): number {
  return Math.round(ms * (1 - RECONCILE_JITTER + Math.random() * 2 * RECONCILE_JITTER));
}

const DEFAULT_MAX_RESIDENT_BINDINGS = 16;

const DEFAULT_BINDING_IDLE_MS = 20_000;

const RECONCILE_FETCH_CONCURRENCY = 8;

const LISTING_DRIFT_ATTEMPTS = 3;

const MOVING_LISTING_SKIP_WARN_AT = 3;

const MOVED_DISCOVERY_FOLLOW_UPS = 3;

const LISTING_MOVED = Symbol('listing-moved');

function isListingChanged(err: unknown): boolean {
  const failure = classifyPublicApiError(err);
  return (
    failure.source === 'api' &&
    failure.code === 'PRECONDITION_FAILED' &&
    isPublicApiAnswerObject(failure.data) &&
    failure.data.reason === 'listing_changed'
  );
}

interface FileMappedElsewhere {
  readonly kind: 'file-mapped-elsewhere';
  readonly holder: DocMappingWithId;
}

class ListingKeptMovingError extends Error {
  constructor() {
    super('the cloud listing kept changing while it was paged, so this pass is skipped');
    this.name = 'ListingKeptMovingError';
  }
}

interface RememberedListing {
  readonly etag: string;
  readonly body: unknown;
}

type ListingPass =
  | { readonly kind: 'moved' }
  | { readonly kind: 'remembered'; readonly body: unknown }
  | { readonly kind: 'unassembled'; readonly body: unknown }
  | { readonly kind: 'listed'; readonly body: unknown; readonly etag: string | undefined };

async function listingPage(
  api: DaemonPublicApi,
  cursor: string | null,
  ifNoneMatch: string | undefined,
): Promise<
  Awaited<ReturnType<DaemonPublicApi['client']['brains']['files']['list']>> | typeof LISTING_MOVED
> {
  try {
    return await api.client.brains.files.list({
      params: { brainId: api.projectId },
      query: {
        recursive: true,
        limit: FILE_LIST_MAX_LIMIT,
        ...(cursor === null ? {} : { cursor }),
      },
      headers: cursor === null && ifNoneMatch !== undefined ? { 'if-none-match': ifNoneMatch } : {},
    });
  } catch (err) {
    if (cursor !== null && isListingChanged(err)) return LISTING_MOVED;
    throw publicApiFailure(err, 'document list', api.requestId);
  }
}

async function listingPass(
  api: DaemonPublicApi,
  known: RememberedListing | null,
): Promise<ListingPass> {
  const items: unknown[] = [];
  let etag: string | undefined;
  let cursor: string | null = null;
  do {
    const page = await listingPage(api, cursor, known?.etag);
    if (page === LISTING_MOVED) return { kind: 'moved' };
    if (page.status === 304) {
      if (cursor !== null || known === null)
        throw new Error(
          `document list answered 304 to a request it could not match (request ${api.requestId})`,
        );
      return { kind: 'remembered', body: known.body };
    }
    const { body } = page;
    if (!isRecord(body) || !Array.isArray(body.items)) return { kind: 'unassembled', body };
    if (body.nextCursor !== null && typeof body.nextCursor !== 'string')
      return { kind: 'unassembled', body: null };
    if (cursor === null) etag = page.headers.etag;
    items.push(...body.items);
    cursor = body.nextCursor;
  } while (cursor !== null);
  return { kind: 'listed', body: { items }, etag };
}

function cloudFolderRecords(config: SyncCoordinatorConfig): CloudFolderRecords {
  const textDocuments = cloudBrainApiAddress(config.serverUrl) !== null;
  const hostNames = config.hostNames ?? HOST_NAME_RULES;
  const unprovable: CloudSnapshotRead = { kind: 'doubt', because: 'unprovable' };
  return {
    async snapshot() {
      const pass = await listingPass(daemonPublicApi(config.serverUrl, config.transport), null);
      if (pass.kind === 'moved') return { kind: 'doubt', because: 'cloud-busy' };
      if (pass.kind !== 'listed' || pass.etag === undefined) return unprovable;
      const { listing, documentRowsComplete } = parseServerListingWithCompleteness(
        pass.body,
        createLaneRouter({ scope: NAME_ONLY_SCOPE, textDocuments }),
        hostNames,
      );
      if (listing.uploads.length > 0) return { kind: 'doubt', because: 'cloud-busy' };
      if (!documentRowsComplete || listing.outsideLaneDocuments.length > 0) return unprovable;
      const leftOut = new Set([...listing.inboundFloor, ...listing.unsupportedNames]);
      const attachments: CloudAttachment[] = [];
      for (const asset of listing.assets) {
        if (leftOut.has(asset.path)) continue;
        if (asset.sha256 === null || asset.byteLength === undefined) return unprovable;
        attachments.push({
          relPath: asset.path,
          assetId: asset.assetId,
          sha256: asset.sha256,
          byteLength: asset.byteLength,
        });
      }
      return {
        kind: 'read',
        snapshot: {
          version: pass.etag as ListingVersion,
          textDocuments,
          pages: listing.documents.map(({ relPath, docId }) => ({
            relPath,
            docId,
            executable: listing.executables.has(relPath),
          })),
          attachments,
          links: listing.symlinks.map(({ path, target }) => ({ relPath: path, target })),
        },
      };
    },
    async pageBytes(page) {
      const read = await readServerDocument(config.serverUrl, page.relPath, config.transport);
      if (read === null || (page.docId !== null && read.docId !== page.docId)) return null;
      return encoder.encode(read.content);
    },
    async unchangedSince(version) {
      const page = await listingPage(
        daemonPublicApi(config.serverUrl, config.transport),
        null,
        version,
      );
      return page !== LISTING_MOVED && page.status === 304;
    },
  };
}

function unusableRecordsPolicy(config: SyncCoordinatorConfig): UnusableRecords {
  if (config.mode === 'upload-only') return { kind: 'discard' };
  if (cloudBrainApiAddress(config.serverUrl) === null) return { kind: 'refuse' };
  return {
    kind: 'rebuild-if-cloud-matches',
    cloud: cloudFolderRecords(config),
    ...(config.projectDir === undefined ? {} : { projectDir: config.projectDir }),
    ...(config.gitCoverage === undefined ? {} : { git: config.gitCoverage }),
  };
}

const UNSENDABLE_MODE_CHANGE_REASONS: ReadonlySet<string> = new Set([
  'folder_sync_identity_required',
  'upgrade_required',
  'operation_required',
] satisfies OperationRefusalReason[]);

class ModeChangeRefusedError extends Error {
  readonly reason: string;

  constructor(reason: string, cause: unknown) {
    super(`the cloud refused the document mode change: ${reason}`, { cause });
    this.name = 'ModeChangeRefusedError';
    this.reason = reason;
  }
}

interface ModeSend {
  readonly key: DocKey;
  readonly documentPath: string;
  readonly relPath: string;
  readonly executable: boolean;
  readonly outstanding: boolean | undefined;
}

function unsendableModeChangeReason(error: unknown): string | null {
  if (!(error instanceof FolderSyncOperationFailedError) || error.stop.kind !== 'refused')
    return null;
  const { reason } = error.stop;
  return reason !== null && UNSENDABLE_MODE_CHANGE_REASONS.has(reason) ? reason : null;
}

const INITIAL_SCAN_CHUNK = 100;
const INITIAL_CREATE_GROUP = 12;

const HEAL_MAX_PER_TICK = 32;

const HEAL_SCAN_MAX_PER_TICK = 256;

const SERVER_CHANGE_COALESCE_MS = 200;

const PENDING_PUSH_EVIDENCE_PHASE_TIMEOUT_MS = 2_000;

export const FOLDER_MISSING = 'folder-missing';

export const DEFAULT_INVENTORY_INTERVAL_MS = 30_000;

export const INVENTORY_MAX_READS_PER_TICK = 50;

const REACHABILITY_FAILURE_THRESHOLD = 2;

const FOLDER_REPAIR_CONCURRENCY = 4;

const FOLDER_REPAIR_ACK_WAIT_MS = 10_000;

const ACK_POLL_INTERVAL_MS = 50;

const DISK_SPACE_AVAILABLE = 'disk-space-available';

const REPAIR_DIVERGENCE = 'repair-divergence';

const CREATE_DIVERGENCE = 'create-collision-diverged';

const REFUSED_CREATE_REASONS: ReadonlySet<StuckReason> = new Set([
  'cloud-rejected',
  'too-large',
  'name-clash',
  'name-refused',
  'reserved-path',
  'project-storage-full',
  'page-storage-limit',
  'lost-access',
]);

const CLOUD_DELETED = 'cloud-deleted';

const CONFLICT_MARKERS = 'conflict-markers';

const SERVICE_ACTOR = 'openknowledge-service';

interface OwedBirth {
  readonly docId: string;
  readonly relPath: string;
  readonly inode: FileId;
  readonly fileBirth: string;
}

interface OpTarget {
  readonly docId: string;
  readonly documentPath: string;
  readonly relPath: string;
}

interface OrderedRead {
  readonly local: FoundDoc | null;
  readonly readOrder: number;
}

interface AdmissionRead extends OrderedRead {
  dispatched: boolean;
}

interface EvidenceRead {
  readonly startedAtNs: bigint;
  found?: FoundDoc;
}

interface ObservationProvenance {
  readonly readOrder: number;
  superseded: boolean;
}

interface ReviewedDocumentObservation {
  readonly file: FileObservation;
  readonly digest: string;
}

interface ReviewDocumentObservations {
  readonly review: ReviewSnapshot;
  readonly files: ReadonlyMap<string, ReviewedDocumentObservation>;
}

type PushDropReport = 'now' | 'by-caller';

interface AnnouncedPush {
  readonly documentPath: string;
  readonly relPath: string;
}

type PushTransitionLog = MachineTransitionLog<
  OutstandingPushStateKind,
  OutstandingPushEventKind,
  never
>;

type OutstandingPush = Exclude<OutstandingPushState, { readonly kind: 'none' }> & {
  readonly announced: AnnouncedPush;
  readonly log: PushTransitionLog;
};

type PendingPushEvidence = 'included' | 'excluded' | 'unknown';

type RecoveryPass = 'all' | 'before-inventory' | 'publications';

type StoppedWrite = 'held' | 'path-refused' | 'safety-held' | 'disk-full';

type MaterializeOutcome = 'written' | 'quarantined' | StoppedWrite;

type InitialPage = LocalCreate & {
  readonly docId: string;
  readonly relPath: AdmittedDocumentPath;
  readonly permit: SafetyPermit;
};

type MintOutcome = 'created' | 'adopted' | 'conflict';

type CreatePageOutcome =
  | 'created'
  | 'exists'
  | {
      readonly kind: 'created';
      readonly convertedSibling?: {
        readonly path: string;
        readonly assetId: string;
        readonly sha256: string;
        readonly byteLength: number;
      };
    };

type CreatedPage = Extract<CreatePageOutcome, 'created' | { readonly kind: 'created' }>;

function createdPage(outcome: CreatePageOutcome): outcome is CreatedPage {
  return outcome === 'created' || (typeof outcome === 'object' && outcome.kind === 'created');
}

type ResolutionOutcome = 'applied' | 'self-conflict' | 'stale' | 'chosen-markers' | StoppedWrite;

type PresentCloudRead =
  | { readonly kind: 'text'; readonly text: string }
  | { readonly kind: 'absent' };

type CloudRead = PresentCloudRead | { readonly kind: 'failed' };

interface ConflictSnapshot {
  readonly row: ConflictRow;
  readonly ours: string;
  readonly theirs: string;
  readonly shape: ConflictShape;
}

type FreshnessCheck =
  | { readonly kind: 'refused'; readonly result: CloudFolderCommandResult }
  | {
      readonly kind: 'fresh';
      readonly snapshot: ConflictSnapshot | null;
      readonly shape: ConflictShape;
    };

class UnsupportedResolutionError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'UnsupportedResolutionError';
  }
}

export function absenceConfirmed(probe: () => void): boolean {
  try {
    probe();
    return false;
  } catch (err) {
    return isErrno(err, 'ENOENT');
  }
}

export function inventoryStartIndex(relPaths: readonly string[], cursor: string | null): number {
  if (cursor === null) return 0;
  return Math.max(
    0,
    relPaths.findIndex((candidate) => candidate > cursor),
  );
}

export function healVisitOrder<T extends { readonly cloudPath: string }>(
  sorted: readonly T[],
  cursor: string | null,
  signalled: ReadonlySet<string>,
): { readonly order: readonly T[]; readonly signalledCount: number } {
  const start = inventoryStartIndex(
    sorted.map((entry) => entry.cloudPath),
    cursor,
  );
  const first = sorted.filter((entry) => signalled.has(entry.cloudPath));
  const rest = [...sorted.slice(start), ...sorted.slice(0, start)].filter(
    (entry) => !signalled.has(entry.cloudPath),
  );
  return { order: [...first, ...rest], signalledCount: first.length };
}

const CLOSED_FOLDER_SCOPE: RefreshableFolderScope = {
  dirAdmission: () => PATH_EXCLUDED,
  refusal: () => 'ignored',
  createDiscoveryRouteScope: () => CLOSED_FOLDER_SCOPE,
  isIgnoredByRules: () => true,
  assetAdmission: () => PATH_EXCLUDED,
  documentAdmission: () => PATH_EXCLUDED,
  watcherExcluded: () => true,
  createDiscoverySnapshot: () => CLOSED_FOLDER_SCOPE,
  refreshInPlaceSkillDirs: () => undefined,
  isDirExcluded: () => true,
  isSkillFolderFile: () => false,
  admits: () => false,
};

export function shouldHealStrandedDoc(state: {
  readonly alreadyBound: boolean;
  readonly serverKnowsDoc: boolean;
  readonly localFileExists: boolean;
}): boolean {
  return !state.alreadyBound && state.serverKnowsDoc && state.localFileExists;
}

export interface UploadNowHandoff {
  readonly relPath: string;
  readonly sha256: string;
  readonly size: number;
  readonly mtimeMs: number;
  readonly inode: FileId;
  readonly pagePath: string | null;
  readonly pageId?: string;
}

type UploadNowRefusal = 'invalid-handoff' | 'outside-asset-lane' | 'stopping' | 'held';

export type UploadNowResult =
  | { readonly kind: 'accepted' }
  | { readonly kind: 'refused'; readonly reason: UploadNowRefusal };

export interface LinkRemoval {
  readonly relPath: string;
  readonly sha256: string;
}

export type RemoveLinksResult =
  | { readonly kind: 'accepted'; readonly links: number }
  | { readonly kind: 'refused'; readonly reason: 'invalid-removal' | 'stopping' | 'held' };

export interface LinkLease {
  readonly relPath: string;
  readonly documentPath: string;
}

export type LinkLeaseResult =
  | { readonly kind: 'accepted' }
  | { readonly kind: 'refused'; readonly reason: 'invalid-lease' | 'stopping' | 'held' };

export interface StatusInheritance {
  readonly relPaths: readonly string[];
}

export type InheritStatusesResult =
  | { readonly kind: 'accepted'; readonly inherited: number }
  | { readonly kind: 'refused'; readonly reason: 'invalid-inheritance' | 'stopping' | 'held' };

export type StartNowResult =
  | { readonly kind: 'accepted' }
  | { readonly kind: 'refused'; readonly reason: 'stopping' | 'held' };

export type EndUploadsResult =
  | ({ readonly kind: 'ended' } & EndedUploads)
  | { readonly kind: 'refused'; readonly reason: 'stopping' | 'invalid-mode' | 'held' };

export type OweEndsResult =
  | { readonly kind: 'owed'; readonly owed: number }
  | { readonly kind: 'refused'; readonly reason: 'stopping' };

export type DrainCheckResult =
  | { readonly kind: 'drained' }
  | { readonly kind: 'pending' }
  | { readonly kind: 'refused'; readonly reason: 'stopping' };

export type LocalCopyResult =
  | { readonly kind: 'copy'; readonly copy: LocalCopy | null }
  | { readonly kind: 'refused'; readonly reason: 'stopping' | 'invalid-path' };

export type LocalCopiesResult =
  | { readonly kind: 'copies'; readonly copies: readonly LocalCopy[] }
  | { readonly kind: 'refused'; readonly reason: 'stopping' };

export type SafetyWait = 'release-rescan' | 'git-coverage' | 'binding-settling' | 'safety-change';

function isStatNumber(value: number): boolean {
  return Number.isFinite(value) && value >= 0;
}

function isPageId(value: unknown): value is string {
  return typeof value === 'string' && value.trim() !== '' && !value.includes('\0');
}

function parseUploadNudge(handoff: UploadNowHandoff, hostNames: HostNameRules): UploadNudge | null {
  const sha256 = parseSha256Hex(handoff.sha256);
  if (sha256 === null || !isFolderRelPath(handoff.relPath, hostNames)) return null;
  if (![handoff.size, handoff.mtimeMs].every(isStatNumber)) return null;
  const ino = parseFileId(handoff.inode);
  if (ino === null) return null;
  if (handoff.pagePath !== null && handoff.pagePath.trim() === '') return null;
  if (handoff.pageId !== undefined && !isPageId(handoff.pageId)) return null;
  return {
    relPath: handoff.relPath as RelPath,
    sha256,
    hints: { ino, size: handoff.size, mtimeMs: handoff.mtimeMs },
  };
}

export interface RecoveryClock {
  readonly now: () => number;
  readonly awake: () => number;
  readonly random: () => number;
}

const SYSTEM_RECOVERY_CLOCK: RecoveryClock = {
  now: () => Date.now(),
  awake: () => performance.now(),
  random: () => Math.random(),
};

export interface SyncCoordinatorConfig {
  readonly folder: string;
  readonly projectDir?: string;
  readonly serverUrl: string;
  readonly workspaceId: string;
  readonly stateDir: string;
  readonly backupsRoot?: string;
  readonly mode?: SyncMode;
  readonly holdbackMs?: number;
  readonly watchFolder?: boolean;
  readonly syncTimeoutMs?: number;
  readonly reconcileIntervalMs?: number;
  readonly liveReconcileIntervalMs?: number;
  readonly changeDriven?: boolean;
  readonly initialScanChunk?: number;
  readonly logger?: DaemonLogger;
  readonly docFilter?: (cloudPath: string) => boolean;
  readonly transport?: DaemonTransport;
  readonly onEvent?: DaemonEventListener;
  readonly onAdmissionRetentionPending?: () => void;
  readonly onAdmissionRetentionSettled?: () => void;
  readonly inventoryIntervalMs?: number;
  readonly retryBackoffMs?: readonly number[];
  readonly retryEscalation?: RetryEscalation;
  readonly retryMaxPerTick?: number;
  readonly buildIdentity?: string | null;
  readonly recoveryClock?: RecoveryClock;
  readonly maxResidentBindings?: number;
  readonly bindingIdleMs?: number;
  readonly failureInjector?: FailureInjector;
  readonly assetTransferWidths?: TransferWidths;
  readonly assetClock?: () => number;
  readonly drainHaltAfter?: DrainStep;
  readonly principal?: () => string | null;
  readonly refusalClock?: () => number;
  readonly refusalRandom?: () => number;
  readonly hostNames?: HostNameRules;
  readonly docReadFs?: DocReadFs;
  readonly assetFs?: AssetLaneFs;
  readonly diskLinkFs?: DiskLinkFs;
  readonly assetStabilityMs?: number;
  readonly assetChurn?: ChurnWindows;
  readonly operationCheckpoint?: (
    checkpoint: OriginalOperationCheckpoint,
    operation: RecoveryOperation,
  ) => Promise<void>;
  readonly settlerClock?: SettlerClock;
  readonly settlerTimers?: SettlerTimers;
  readonly batchRunner?: ApprovedBatchRunner;
  readonly gitCoverage?: GitCoverageOptions;
  readonly folderSync: FolderSyncProtocolConfig;
  readonly localEffectHaltAfter?: LocalEffectHalt;
}

const EMPTY_STAGED_REVIEW: StagedReviewContent = {
  choices: [],
  operations: [],
  effects: [],
  local: new Map(),
  reserved: new Set(),
};

const NO_CLOUD_SNAPSHOT: CloudSnapshotSource = {
  item: () => undefined,
  occupant: () => undefined,
};

export type ResolveDocResult =
  | CloudFolderCommandResult
  | { readonly ok: false; readonly reason: 'held-stage-instead'; readonly message: string };

const HELD_STAGE_INSTEAD =
  'Folder sync is paused, so the conflict was not resolved. Stage this choice instead; it applies with the reviewed changes.';

const OWN_EFFECT_WINDOW_MS = 10_000;

type OwnReservation = {
  active: boolean;
  readonly untilMs: number;
};

type OwnEffect =
  | {
      readonly kind: 'landed';
      readonly file: FileObservation;
      readonly untilMs: number;
      readonly capture?: { readonly path: string; readonly file: FileObservation };
      readonly reservation?: OwnReservation;
    }
  | { readonly kind: 'reserved'; readonly reservation: OwnReservation; readonly untilMs: number }
  | { readonly kind: 'removed'; readonly untilMs: number }
  | { readonly kind: 'directory'; readonly untilMs: number };

const HELD_COMMAND_LIMIT = 1_024;

const SETTLING_COMMAND_WAIT_MS = 10_000;

interface InventoryChange {
  readonly relPath: string;
  readonly fingerprint: string;
}

type FeedEntry =
  | { readonly kind: 'read'; readonly relPath: string }
  | { readonly kind: 'gone'; readonly relPath: string };

function opPaths(op: DetectedOp): string[] {
  switch (op.kind) {
    case 'edit':
      return [op.relPath];
    case 'create':
      return [op.toPath];
    case 'rename':
      return [op.fromPath, op.toPath];
    case 'delete':
      return [op.fromPath];
  }
}

export class SyncCoordinator {
  readonly #config: SyncCoordinatorConfig;
  readonly #boundFolder: string;
  readonly #workspaceId: string;
  readonly #serverUrl: string;
  readonly #custody: CustodyStore;
  readonly #log: DaemonLogger;
  readonly #lifecycleLog: MachineTransitionLog<
    CoordinatorLifecycleStateKind,
    CoordinatorLifecycleEventKind,
    CoordinatorLifecycleRefusal
  >;
  readonly #docFilter: (cloudPath: string) => boolean;
  #scope: RefreshableFolderScope;
  #scopeUnavailable = false;
  readonly #folderDiagnostics: FolderFailureReporter;
  readonly #retainedAdmissionReplicas = new WeakSet<GuardedDocConnection>();
  readonly #reconcileIntervalMs: number;
  readonly #liveReconcileIntervalMs: number;
  readonly #changeDriven: boolean;
  readonly #syncsDocuments: boolean;

  readonly #staging: StagingCopies;
  readonly #materializer: Materializer;
  readonly #notices: NoticeRecorder;
  readonly #refusalsNoticed = new Map<string, string>();
  readonly #observations = new Map<FileChangeObservation, ObservationProvenance>();
  #reviewDocumentObservations: ReviewDocumentObservations | null = null;
  readonly #renameSync: RenameSync;
  readonly #deleteSync: DeleteSync;
  readonly #collision: CreateCollisionResolver;
  readonly #reader: CollisionServerClient;
  readonly #evidenceReader: CollisionServerClient;

  readonly #liveness = createDaemonLiveness();
  #livenessSettled = false;
  #livenessDiscovery: Promise<void> | null = null;
  #documentRecoveryProvider: DocumentRecoveryProvider = {
    kind: 'unknown',
    reason: 'unavailable',
  };
  readonly #bindings = new Map<string, Binding>();
  readonly #onEvent: DaemonEventListener | null;
  readonly #outstandingPush = new Map<string, OutstandingPush>();
  readonly #pagesAwaitingTextSibling = new Map<string, string>();
  readonly #textSiblingSettledSinceCheck = new Map<string, boolean>();
  readonly #gate: BindingSafetyGate;
  #pendingDisable: SafetyHold | null = null;
  readonly #settling: BindingSettling;
  readonly #deferredIncoming = new Set<string>();
  readonly #deferredMovesOut = new Map<string, AdmittedDocumentPath>();
  readonly #deferredLineage = new Set<string>();
  readonly #evictedLineage = new Map<string, EvictedLineageRefusal>();
  readonly #heldCommands: (() => void)[] = [];
  #recoveryOwed = false;
  #publicationRecoveryOwed = false;
  #reconcileOwed = false;
  #assetsReconnectOwed = false;
  readonly #ownEffects = new Map<PathFold, OwnEffect>();
  #pendingRestore: { readonly documents: readonly string[]; readonly whole: boolean } | null = null;
  #lastListing: ServerListing | null = null;
  readonly #git: GitCoverageGuard;
  readonly #serverChangeTimers = new Map<string, ReturnType<typeof setTimeout>>();
  readonly #rescanPending = new Set<PathFold>();
  readonly #stuck: StuckRegistry;
  readonly #trash: Trash;
  readonly #unacked: UnackedPushStore;
  readonly #assets: AssetLane;
  readonly #localOnly: LocalOnlyFiles;
  readonly #inject: FailureInjector | null;
  readonly #inventoryIntervalMs: number;
  readonly #retryMaxPerTick: number;
  readonly #buildIdentity: string | null;
  readonly #clock: RecoveryClock;
  readonly #maxResidentBindings: number;
  readonly #bindingIdleMs: number;
  readonly #markedThisTurn = new Set<string>();
  readonly #excludedRevisits = new Set<string>();
  #excludedRevisitPass: Set<string> | null = null;
  readonly #refusedContentHashes = new Map<string, string>();
  readonly #caseAliases = new Map<PathFold, string>();
  readonly #renamedFromDirectories = new Set<string>();
  #cloudNames: ReadonlySet<string> = new Set();
  #reachable = true;
  readonly #listingBackoff: SyncFailureBackoff;
  readonly #serverBackoff: SyncFailureBackoff;
  #limitsRefreshOwed = false;
  #movingListingSkips = 0;
  #movedDiscoveryFollowUps = 0;
  #incoming: IncomingChanges | null = null;
  #incomingCountedByPass = false;
  #incomingRemaining = 0;
  #localListingFailure: string | null = null;
  #listingPassFailure: string | null = null;
  readonly #diskFull: DiskFullHold;
  #diskFullKeptCause: string | null = null;
  #lastInventoryMs = 0;
  readonly #pendingPolicyPaths = new Map<PathFold, string>();
  #pendingPolicyRescan = false;
  #lostEventsWalkQueued = false;
  #inventoryCarried = new Map<PathFold, string>();
  readonly #pathsAwaitingAccount = new Map<PathFold, AccountWait>();
  #inventoryCursor: string | null = null;
  #healCursor: string | null = null;
  readonly #signalledDocs = new Set<string>();
  #lifecycle: CoordinatorLifecycleState = COORDINATOR_STARTING;
  #stuckAnnounced = false;
  #watcherStale = false;
  #releaseRescan: Promise<void> = Promise.resolve();
  #tail: Promise<void> = Promise.resolve();
  #originalOperations = new Map<
    string,
    {
      receipt: RecoveryOperation;
      target: OpTarget;
      ready: Promise<void>;
      phase: OriginalOperationPhase;
      confirmedAbsentPath?: string;
      unconverged?: true;
    }
  >();
  #cloudDiscovery: Promise<CloudNamespaceDiscovery> | null = null;
  #unclosedReceipts = new Map<string, { operationId: string; scheduled: RecoveryEpisode | null }>();
  #recoveryStartWindow = { openedAtMs: 0, count: 0 };
  readonly #capacityEpoch = randomUUID();
  #capacityReleaseCount = 0;
  #slowRetryStartedAtMs: number | null = null;
  #recoveryBinds = false;
  #listedCloud = false;
  #announcedRecoveryCapability: DocumentRecoveryProvider['kind'] | null = null;
  readonly #accessProbedAt = new Map<string, number>();
  #pausedSinceMs: number | null = null;
  #lastClock: { readonly wallMs: number; readonly awakeMs: number } | null = null;
  #running: RunningDaemon | null = null;
  #reconcileTimer: ReturnType<typeof setTimeout> | null = null;
  #reconcileDueAt: number | null = null;
  #safetyPollBaseMs: number | null = null;
  #reconcileArmed = false;
  #reconcileRunning = false;
  #reconcileWanted = false;
  #signalSince: number | null = null;
  #fenceRetryTimer: ReturnType<typeof setTimeout> | null = null;
  #fencing = false;
  #fenceRetryMs = 1_000;
  #maintenanceTimer: ReturnType<typeof setTimeout> | null = null;
  readonly #replaceRechecks = new Set<unknown>();
  readonly #replaceTimers: SettlerTimers;
  #changeFeed: ServerChangeFeed | null = null;
  #unsubscribeLiveness: (() => void) | null = null;
  #rememberedListing: RememberedListing | null = null;
  #initialScanDone: Promise<void> = Promise.resolve();
  #initialMaterialization = true;
  #bindingClock = 0;
  #lastReadOrder = 0;
  #serverDocPaths: ReadonlySet<string> = new Set();
  #serverDocRevision = new Map<string, string>();
  #serverDocIdentity = new Map<string, string>();
  #serverExecutables: ReadonlySet<string> = new Set();
  #modeChangeRefusal: {
    readonly principal: string | null;
    readonly reason: string;
    readonly recheckAt: number;
    readonly recheckMs: number;
  } | null = null;
  readonly #syncsModes: boolean;
  readonly #holdsTextDocuments: boolean;
  #cloudFolderByFold = new Map<PathFold, string>();
  #cloudDocByFold = new Map<PathFold, string>();
  #cloudNamesInFlight: Promise<boolean> | null = null;
  #unsubscribeAuthFailure: (() => void) | null = null;
  #unsubscribeFolderSyncRefused: (() => void) | null = null;
  #unsubscribeClientOutdated: (() => void) | null = null;
  #unregisterSafetyTelemetry: (() => void) | null = null;
  readonly #folderSync: FolderSyncWiring;
  #heldConflicts: HeldConflicts | null = null;
  #heldLinkFolders: ReadonlyMap<string, readonly string[]> = new Map();
  #awaitingMoves: AwaitingMoves = NO_AWAITING_MOVES;
  #diskLinkPaths = new Set<string>();
  readonly #cloudFolderNotEmpty = new Set<string>();
  readonly #refusedLinks = new Map<PathFold, LinkRefusal>();
  readonly #restoredLinkNotices = new Map<
    string,
    'link-delete-lost-to-change' | 'link-delete-refused' | 'link-delete-workspace-read-only'
  >();
  readonly #managedCopies = new ManagedCopyPaths();
  #itemReader: ReviewItemReader | null = null;
  readonly #cloudMoves = new Map<string, number>();
  readonly #laneRouter: LaneRouter;
  readonly #unreadLaneRouterAssumingText: LaneRouter;
  readonly #unreadLaneRouterAssumingBinary: LaneRouter;
  readonly #hostNames: HostNameRules;
  readonly #docReadFs: DocReadFs;
  readonly #diskLinkFs: DiskLinkFs | undefined;
  readonly #utf8Verdicts: Utf8VerdictCache = new Map();
  readonly #router: LaneRouter = { route: (relPath) => this.#route(relPath) };
  readonly #routeTally = new RouteTally(
    (fold) => this.#custody.assets.byFold(this.#workspaceId, fold) !== null,
  );

  private constructor(
    config: SyncCoordinatorConfig,
    boundFolder: string,
    custody: CustodyStore,
    gate: BindingSafetyGate,
  ) {
    this.#config = config;
    this.#listingBackoff = new SyncFailureBackoff(config.refusalClock, config.refusalRandom);
    this.#serverBackoff = new SyncFailureBackoff(config.refusalClock, config.refusalRandom);
    this.#gate = gate;
    this.#boundFolder = boundFolder;
    this.#workspaceId = config.workspaceId;
    this.#serverUrl = config.serverUrl;
    this.#custody = custody;
    this.#unacked = custody.unackedPushesFor(config.workspaceId);
    this.#log = config.logger ?? createDaemonLogger('sync-coordinator');
    this.#lifecycleLog = createMachineTransitionLog({
      machine: 'folder-sync.coordinator',
      transitions: COORDINATOR_LIFECYCLE_TRANSITIONS,
      logger: this.#log,
    });
    this.#folderDiagnostics = createFolderFailureReporter(this.#log);
    const mode = config.mode ?? 'two-way';
    this.#hostNames = config.hostNames ?? HOST_NAME_RULES;
    this.#docReadFs = config.docReadFs ?? nodeDocReadFs;
    this.#diskLinkFs = config.diskLinkFs;
    this.#managedCopies.replace(custody.symlinks.list(this.#workspaceId));
    this.#syncsDocuments = mode === 'two-way';
    this.#docFilter = this.#syncsDocuments ? (config.docFilter ?? (() => true)) : () => false;
    this.#reconcileIntervalMs = config.reconcileIntervalMs ?? DEFAULT_RECONCILE_INTERVAL_MS;
    this.#liveReconcileIntervalMs =
      config.liveReconcileIntervalMs ?? DEFAULT_LIVE_RECONCILE_INTERVAL_MS;
    this.#changeDriven = config.changeDriven ?? true;
    const cloudBrain = cloudBrainApiAddress(config.serverUrl) !== null;
    this.#syncsModes = cloudBrain;
    this.#holdsTextDocuments = cloudBrain;
    this.#onEvent = config.onEvent ?? null;

    this.#diskFull = new DiskFullHold([boundFolder, config.stateDir]);
    this.#localOnly = readLocalOnlyFiles(config.stateDir);
    this.#scope = this.#buildScope();
    this.#laneRouter = createFolderRouter(
      boundFolder,
      {
        refusal: (path, route) => this.#scope.refusal(path, route),
        isSkillFolderFile: (path) => this.#scope.isSkillFolderFile(path),
      },
      {
        claimedRoute: (relPath) => this.#claimedRoute(relPath),
        pageExists: (pagePath) => this.#pageExists(pagePath),
        mode,
        utf8Cache: this.#utf8Verdicts,
        admitsRead: (relPath) => this.#admitsContentRead(relPath),
        textDocuments: this.#holdsTextDocuments,
      },
    );
    const unreadLaneRouter = (readsAsUtf8?: () => boolean): LaneRouter =>
      createLaneRouter({
        scope: {
          refusal: () => undefined,
          isSkillFolderFile: (relPath) => this.#scope.isSkillFolderFile(relPath),
          claimedRoute: (relPath) => this.#claimedRoute(relPath),
          pageExists: (pagePath) => this.#pageExists(pagePath),
        },
        fileAt: (relPath) => (readsAsUtf8 === undefined ? { relPath } : { relPath, readsAsUtf8 }),
        mode,
        textDocuments: this.#holdsTextDocuments,
      });
    this.#unreadLaneRouterAssumingText = unreadLaneRouter();
    this.#unreadLaneRouterAssumingBinary = unreadLaneRouter(() => false);
    this.#inject = config.failureInjector ?? null;
    this.#inventoryIntervalMs = config.inventoryIntervalMs ?? DEFAULT_INVENTORY_INTERVAL_MS;
    this.#retryMaxPerTick = config.retryMaxPerTick ?? RETRY_MAX_PER_TICK;
    this.#buildIdentity =
      config.buildIdentity === undefined ? daemonBuildIdentity() : config.buildIdentity;
    this.#clock = config.recoveryClock ?? SYSTEM_RECOVERY_CLOCK;
    this.#maxResidentBindings = Math.max(
      1,
      config.maxResidentBindings ?? DEFAULT_MAX_RESIDENT_BINDINGS,
    );
    this.#bindingIdleMs = config.bindingIdleMs ?? DEFAULT_BINDING_IDLE_MS;
    this.#stuck = new StuckRegistry({
      custody,
      workspaceId: config.workspaceId,
      emit: (event) => this.#emit(event),
      canKeepAsFile: (entry) =>
        entry.reason === 'page-too-large' ? this.#canKeepPageAsFile(entry.relPath) : undefined,
      subjectRecheck: (entry) => {
        if (entry.owner !== 'user') return undefined;
        if (entry.reason === 'lost-access' && isLocalSkipSubject(entry.docId)) return 'background';
        if (isBestEffortDownload(entry) && this.#excludedRevisits.has(entry.docId))
          return 'background';
        return this.#eligibleForAccessProbe(entry) && !this.#stuck.retriesSuspended(entry.docId)
          ? 'document-access'
          : undefined;
      },
      reachable: () => this.#reachable,
      now: () => this.#clock.now(),
      random: () => this.#clock.random(),
      restoredFactsOf: (entry) => ({
        limitBytes: restoredLimitBytes(entry, this.#assets.uploadLimits.maxSize),
        ...restoredClashOf(entry),
        ...this.#assets.heldFactsOf(entry.docId),
      }),
      scope: () => ({ accountId: this.#accountId(), bindingId: config.stateDir }),
      paused: () => this.#pausedSinceMs !== null || !this.#reachable || this.#diskFull.held,
      ...(config.retryBackoffMs !== undefined && { backoffMs: config.retryBackoffMs }),
      ...(config.retryEscalation !== undefined && { escalation: config.retryEscalation }),
    });

    const notices = new NoticeRecorder(custody, this.#log, (event) => {
      if (event.reason === WRITE_TARGET_REFUSED) {
        this.#markPathRefused(event.doc ?? null, event.detail ?? null);
        return;
      }
      this.#emit({
        kind: 'notice',
        reason: event.reason,
        doc: event.doc ?? null,
        detail: event.detail ?? null,
      });
    });
    this.#notices = notices;
    this.#reader = this.#readAtServerPath(
      connectionCollisionClient(config.serverUrl, undefined, config.transport),
    );
    this.#evidenceReader = this.#readAtServerPath(
      connectionCollisionClient(
        config.serverUrl,
        (bindConfig) =>
          bindGuardedDoc({
            ...bindConfig,
            syncTimeoutMs: PENDING_PUSH_EVIDENCE_PHASE_TIMEOUT_MS,
            existenceTimeoutMs: PENDING_PUSH_EVIDENCE_PHASE_TIMEOUT_MS,
          }),
        config.transport,
      ),
    );
    this.#folderSync = createFolderSyncWiring({
      config: config.folderSync,
      channel: UPLOAD_CHANNEL_BY_SYNC_MODE[mode],
      serverUrl: config.serverUrl,
      transport: config.transport,
      custody,
      workspaceId: config.workspaceId,
      boundFolder,
      assertAdmitted: (relPath) => this.#assertFolderPathAdmitted(relPath),
      gate,
      logger: this.#log,
      onStatus: () => this.#emitSafety(),
      onIdentityRefused: () => {
        this.#teardownBindings();
        this.#requestReconcile();
      },
      onNegotiated: () => {
        if (this.#activated()) this.#requestReconcile();
      },
      nextSeq: (key) => this.#nextSeq(key),
      noteAssetCloudChange: (assetId) => this.#assets.noteCloudChange(assetId),
      settleRecoveredAsset: (upload, applied) => this.#assets.settleRecovered(upload, applied),
      dropBinding: (docId) => {
        this.#dropBinding(docId);
      },
      clearStuck: (docId) => {
        this.#stuck.clear(docId, 'local');
      },
      relocateStuck: (docId, relPath) => {
        this.#stuck.relocate(docId, relPath);
      },
      completePageCreate: (key, relPath, committedSource, localSource) =>
        this.#completeFolderSyncPageCreate(key, relPath, committedSource, localSource),
      documentKey: (documentPath) => this.#documentKeyFor(documentPath),
      settleCreatedPage: (relPath, cloudIdentity) =>
        this.#settleFolderSyncCreatedPage(relPath, cloudIdentity),
      settleDiskLink: (relPath, target) => this.#settleFolderSyncDiskLink(relPath, target),
      ...(config.principal === undefined ? {} : { principal: config.principal }),
      localPresence: (relPath) => this.#reviewPresence(relPath),
      documentIdentity: (relPath) => this.#reviewDocumentIdentity(relPath),
      conflicts: () => this.#heldConflicts,
      onApprovedRecovered: (reviewId) => this.#completeRecoveredReview(reviewId),
    });
    this.#staging = new StagingCopies({
      custody,
      workspaceId: config.workspaceId,
      boundFolder,
      logger: this.#log,
      safety: gate,
    });
    this.#materializer = new Materializer({
      boundFolder,
      custody,
      hostNames: this.#hostNames,
      assertAdmitted: (relPath) => this.#assertDocumentAdmitted(relPath),
      ownDirectory: (absDir) => this.#noteOwnDirectory(absDir),
      onReplaced: (absPath) => this.#scheduleReplaceRecheck(absPath),
      onStaged: (relPath, file, capturePath) => this.#noteOwnLanding(relPath, file, capturePath),
      safety: gate,
    });
    this.#trash = new Trash({ boundFolder, trashDir: syncTrashDir(config.stateDir) });
    this.#renameSync = new RenameSync({
      workspaceId: config.workspaceId,
      boundFolder,
      custody,
      server: this.#folderSync.renameClient,
      safety: gate,
      assertAdmitted: (relPath) => this.#assertDocumentAdmitted(relPath),
      ownDirectory: (absDir) => this.#noteOwnDirectory(absDir),
    });
    this.#deleteSync = new DeleteSync({
      workspaceId: config.workspaceId,
      boundFolder,
      custody,
      server: this.#folderSync.deleteClient,
      assertAdmitted: (relPath) => this.#assertDocumentAdmitted(relPath),
      trash: this.#trash,
      notices,
      safety: gate,
      docReadFs: this.#docReadFs,
    });
    this.#collision = new CreateCollisionResolver({
      workspaceId: config.workspaceId,
      boundFolder,
      custody,
      server: this.#reader,
      notices,
      safety: gate,
      actor: bindingActor(config.stateDir),
      ...(config.assetClock !== undefined && { now: config.assetClock }),
      fsAdapter: {
        exists: async (path) => {
          try {
            await lstat(path);
            return true;
          } catch (error) {
            if (isMissingEntry(error)) return false;
            throw error;
          }
        },
        rename: async (from, to) => {
          const source = await this.#admitDocument(toPosix(relative(boundFolder, from)));
          const copy = await this.#admitDocument(toPosix(relative(boundFolder, to)));
          if (source.kind !== 'admitted' || this.#refusesCopyAt(copy, relative(boundFolder, to)))
            throw new DocumentAdmissionRefused();
          await rename(from, to);
        },
      },
      renameCheckpoint: async (stage, create) => {
        const docId = create.docId ?? create.relPath;
        const operation = this.#originalOperations.get(docId)?.receipt;
        if (operation === undefined) throw new Error('Collision rename has no admitted operation');
        await this.#config.operationCheckpoint?.(
          stage === 'before' ? 'before-collision-rename' : 'after-collision-rename',
          operation,
        );
        if (stage === 'before') {
          const local = await this.#readAdmittedLocal(create.relPath);
          const episode = this.#custody.readRecoveryEpisodeById(operation.incidentId);
          if (
            local === null ||
            local.text !== create.content ||
            episode?.evidence.local.kind !== 'present' ||
            episode.evidence.local.identity !== local.file.fileIdentity
          )
            throw new OriginalAdmissionRefused('Collision source changed after admission');
        }
      },
    });
    this.#assets = new AssetLane({
      workspaceId: config.workspaceId,
      boundFolder,
      mode,
      actor: bindingActor(config.stateDir),
      custody: custody.assets,
      staging: this.#staging,
      http: this.#protocolAssets(
        createAssetHttp(config.serverUrl, config.transport?.fetch ?? fetch, this.#log, {
          channel: UPLOAD_CHANNEL_BY_SYNC_MODE[mode],
          apiTimeoutMs: config.transport?.apiTimeoutMs,
        }),
      ),
      publishGroup: this.#folderSync.assets.publishGroup.bind(this.#folderSync.assets),
      trash: noteOwnAssetTrash(this.#trash, this.#ownAssetEffects),
      fs: noteOwnAssetWrites(defaultAssetLaneFs, this.#ownAssetEffects),
      ownDirectory: (absDir) => this.#ownAssetEffects.directory(absDir),
      ownReservation: (absPath) => this.#ownAssetEffects.reservation(absPath),
      docClaimed: () =>
        new Set(
          this.#custody.allMappings(this.#workspaceId).map((mapping) => pathFold(mapping.relPath)),
        ),
      notice: (reason, relPath, detail) =>
        notices.record({
          workspaceId: config.workspaceId,
          actor: SERVICE_ACTOR,
          reason,
          doc: relPath,
          detail,
        }),
      surface: { project: (holds, limits) => this.#projectAssetHolds(holds, limits) },
      schedule: (fn) => this.#enqueue(fn),
      emit: (event) => {
        if (event.kind === 'upload-status') {
          this.#emit({
            ...event,
            status: toUploadFileStatus(event.status),
          });
        } else {
          this.#emit(event);
        }
      },
      health: {
        diskFull: () => this.#diskFull.held,
        reportFolderWide: (err, held) => this.#absorbFolderWide(err, null, held),
      },
      logger: this.#log,
      widths: config.assetTransferWidths,
      ...(config.assetClock !== undefined && { now: config.assetClock }),
      ...(config.retryBackoffMs !== undefined && { backoffMs: config.retryBackoffMs }),
      ...(config.assetFs !== undefined && { fs: config.assetFs }),
      ...(config.assetStabilityMs !== undefined && { stabilityMs: config.assetStabilityMs }),
      ...(config.assetChurn !== undefined && { churn: config.assetChurn }),
      drainHaltAfter: config.drainHaltAfter,
      ...(config.principal !== undefined && { principal: config.principal }),
      reachCloud: () => this.#cloudAnswers(),
      requestListing: () => this.#requestReconcile(),
      listingRefreshIntervalMs: () =>
        this.#changeDriven ? safetyPollBase(this.#safetyPollState()) : this.#reconcileIntervalMs,
      routesToAssets: (relPath, admission) =>
        this.#routesThrough(this.#unreadLaneRouterAssumingText, relPath, admission),
      mayRouteToAssets: (relPath, admission) =>
        this.#routesThrough(this.#unreadLaneRouterAssumingBinary, relPath, admission),
      assetAdmission: (relPath) => this.#scope.assetAdmission(relPath),
      safety: gate,
      hostNames: this.#hostNames,
    });
    this.#replaceTimers = config.settlerTimers ?? {
      set: (callback, delayMs) => setTimeout(callback, delayMs),
      clear: (handle) => clearTimeout(handle as ReturnType<typeof setTimeout>),
    };
    this.#settling = new BindingSettling({
      gate,
      reviews: custody.reviewsFor(config.workspaceId),
      logger: this.#log,
      runner: config.batchRunner ?? this.approvedBatches,
      ...(config.settlerClock !== undefined && { clock: config.settlerClock }),
      ...(config.settlerTimers !== undefined && { timers: config.settlerTimers }),
      host: {
        schedule: (task) => this.#enqueue(task),
        observe: (dirty) => this.#observeSettled(dirty),
        inventory: () => this.#inventoryCount(),
        cloud: () => NO_CLOUD_SNAPSHOT,
        refreshCloud: (onlyIfUnknown) => this.#refreshCloudListing(onlyIfUnknown),
        publish: (observation) => this.#publishSettled(observation),
        afterSettled: () => this.#afterSettled(),
        stopping: () => this.#stopRequested(),
        statusChanged: () => this.#emitSafety(),
        reviewCloud: () => this.#folderSync.reviewCloud,
        retireDeletionsDoneInCloud: (operations) => this.#retireDeletionsDoneInCloud(operations),
        stagedReview: () => this.#heldConflicts?.content() ?? Promise.resolve(EMPTY_STAGED_REVIEW),
        stagedCount: () => this.#heldConflicts?.count() ?? 0,
        heldLinks: () => [
          ...[...this.#heldLinkFolders]
            .filter(([, unbacked]) =>
              unbacked.some(
                (path) =>
                  lstatSync(join(this.#boundFolder, path), { throwIfNoEntry: false }) !== undefined,
              ),
            )
            .map(([path]) => ({ path, cause: 'link-held' as const })),
          ...[...this.#awaitingMoves.folders]
            .filter((path) => this.#holdsMoreThanMovesOut(path))
            .map((path) => ({ path, cause: 'link-held' as const })),
          ...[...this.#cloudFolderNotEmpty]
            .filter((path) => this.#linkUnsettled(path))
            .map((path) => ({ path, cause: 'link-cloud-not-empty' as const })),
        ],
        reviewRetired: () => this.#cloudFolderNotEmpty.clear(),
        itemContent: (entry, snapshot) => {
          const reader = this.#itemReader;
          if (reader === null) throw new Error('review item content needs folder sync operations');
          return reader.read(entry, snapshot);
        },
        revertReview: (snapshot, generation) => this.#revertReview(snapshot, generation),
      },
    });
    this.#wireHeldConflicts(this.#folderSync.session);
    this.#git = new GitCoverageGuard({
      gate,
      store: custody.branchLockFor(config.workspaceId),
      exclusion: () => this.#gitExclusion(),
      logger: this.#log,
      ...(config.gitCoverage !== undefined && { options: config.gitCoverage }),
    });
    gate.onChange((status, previous) => this.#onSafetyChange(status, previous));
    gate.onRelease(() => this.#onSafetyRelease());
    this.#unregisterSafetyTelemetry = registerSafetyTelemetrySource({
      holds: () => gate.status.holds,
    });
  }

  #gitExclusion(): ((relDir: string) => boolean) | null {
    if (this.#gate.rootHeld()) return null;
    if (this.#scopeUnavailable) {
      this.#scope = this.#buildScope();
      if (this.#scopeUnavailable) return null;
    }
    const scope = this.#scope;
    return (relDir) => scope.isDirExcluded(relDir);
  }

  #listedSkillFiles: readonly string[] = [];

  #buildScope(): RefreshableFolderScope {
    try {
      const scope = createFolderScope(
        this.#boundFolder,
        (relPath) => this.#localOnly.keeps(relPath),
        this.#log,
        this.#folderDiagnostics,
        {
          ...(this.#config.projectDir !== undefined && { projectDir: this.#config.projectDir }),
          withheld: (relPath) => this.#managedCopies.covers(relPath),
          listedSkillFiles: () => this.#listedSkillFiles,
        },
      );
      this.#scopeUnavailable = false;
      return scope;
    } catch (err) {
      if (!this.#gate.rootHeld()) throw err;
      this.#scopeUnavailable = true;
      return CLOSED_FOLDER_SCOPE;
    }
  }

  #isAssetClaimed(fold: PathFold): boolean {
    if (this.#inputsClosed()) return false;
    return (
      this.#custody.assets.byFold(this.#workspaceId, fold) !== null ||
      this.#custody.assets.uploadAt(this.#workspaceId, fold) !== null
    );
  }

  #claimedRoute(relPath: string): FileRoute | undefined {
    if (this.#inputsClosed()) return undefined;
    if (this.#isAssetClaimed(pathFold(relPath))) return 'file';
    return this.#custody.findMappingByPath(this.#workspaceId, relPath) === null &&
      !this.#conflictHoldsPath(relPath)
      ? undefined
      : 'page';
  }

  #conflictHoldsPath(relPath: string): boolean {
    return this.#stuck
      .all()
      .some(
        (entry) =>
          entry.reason === 'conflict' &&
          cloudEquivalent(entry.relPath, relPath) &&
          (pathFold(entry.relPath) === pathFold(relPath) ||
            this.#oneFileOnDisk(entry.relPath, relPath)),
      );
  }

  #oneFileOnDisk(a: string, b: string): boolean {
    const [first, second] = [a, b].map((path) =>
      lstatSync(join(this.#boundFolder, path), { bigint: true, throwIfNoEntry: false }),
    );
    return (
      first !== undefined &&
      second !== undefined &&
      first.dev === second.dev &&
      first.ino === second.ino
    );
  }

  #pageExists(pagePath: string): boolean {
    if (this.#inputsClosed()) return false;
    const textPath = textSiblingOfPage(pagePath);
    if (textPath !== undefined && this.#serverDocPaths.has(textPath)) return false;
    if (this.#custody.findMappingByPath(this.#workspaceId, pagePath) !== null)
      return holdsRegularFile(this.#boundFolder, pagePath, this.#folderDiagnostics);
    if (this.#serverDocPaths.has(pagePath)) return true;
    return (
      (textPath === undefined ||
        this.#custody.findMappingByPath(this.#workspaceId, textPath) === null) &&
      holdsRegularFile(this.#boundFolder, pagePath, this.#folderDiagnostics) &&
      this.#laneRouter.route(pagePath).lane === 'document'
    );
  }

  #admissionRoutingFor(
    claimed: ReadonlySet<PathFold>,
    adopting?: PathFold,
  ): DocumentAdmissionRouting {
    return this.#documentRouting(
      (relPath) => {
        const fold = pathFold(relPath);
        if (fold === adopting) return 'page';
        if (claimed.has(fold)) return 'file';
        return this.#custody.findMappingByPath(this.#workspaceId, relPath) === null
          ? undefined
          : 'page';
      },
      (pagePath) => this.#pageExists(pagePath),
    );
  }

  #routingMovingTo(pagePath: string): DocumentAdmissionRouting {
    return this.#documentRouting(
      (relPath) => this.#claimedRoute(relPath),
      (candidate) => candidate !== pagePath && this.#pageExists(candidate),
    );
  }

  #documentRouting(
    claimedRoute: (relPath: string) => FileRoute | undefined,
    pageExists: (pagePath: string) => boolean,
  ): DocumentAdmissionRouting {
    const mode = this.#config.mode ?? 'two-way';
    return {
      unread: createLaneRouter({
        scope: {
          refusal: () => undefined,
          isSkillFolderFile: (relPath) => this.#scope.isSkillFolderFile(relPath),
          claimedRoute,
          pageExists,
        },
        mode,
        textDocuments: this.#holdsTextDocuments,
      }),
      read: createFolderRouter(this.#boundFolder, this.#scope, {
        claimedRoute,
        pageExists,
        mode,
        utf8Cache: this.#utf8Verdicts,
        admitsRead: (relPath) => this.#admitsContentRead(relPath),
        textDocuments: this.#holdsTextDocuments,
      }),
    };
  }

  #routesThrough(unread: LaneRouter, relPath: RelPath, admission: RoutedAdmission): boolean {
    switch (admission.kind) {
      case 'admitted':
        return this.#laneRouter.route(relPath).lane === 'asset';
      case 'unavailable':
        return unread.route(relPath).lane === 'asset';
    }
  }

  async #clearOffLaneStuck(): Promise<void> {
    for (const entry of this.#stuck.all()) {
      if (!isDocStuckSubject(entry.docId)) continue;
      try {
        await this.#admitStuckEntry(entry);
      } catch (error) {
        this.#failOp(entry, error, 'recover-bind');
      }
    }
  }

  #clearBrainStateFloorRows(): void {
    for (const entry of this.#stuck.all()) {
      if (entry.reason === 'inbound-floor' && isReservedBrainStatePath(entry.relPath))
        this.#stuck.clear(entry.docId, 'local');
    }
  }

  #contentIssuePaths(): Set<PathFold> {
    return new Set(
      this.#stuck
        .all()
        .filter(
          (entry) => !isLocalSkipSubject(entry.docId) && !isInboundRefusalSubject(entry.docId),
        )
        .map((entry) => pathFold(entry.relPath)),
    );
  }

  #projectLocalSkips(walk: FolderWalk, scope: FolderScope): void {
    if (this.#inputsClosed()) return;
    const live = new Set<string>();
    const listedElsewhere = this.#contentIssuePaths();
    const refusedLinks: { relPath: string; reason: LinkRefusal['reason'] }[] = [];
    const unread = walk.unlisted.flatMap(({ dir, err }) =>
      isMissingEntry(err) ? [] : [toPosix(relative(this.#boundFolder, dir))],
    );
    const unreadEntries = new Set(
      walk.entryFailures
        .filter(({ err }) => !isMissingEntry(err))
        .map(({ relPath }) => pathFold(relPath)),
    );
    const linkUnread = (fold: PathFold) =>
      unreadEntries.has(fold) ||
      unread.some((dir) => {
        const parent = pathFold(dir);
        return parent === '' || parent === fold || fold.startsWith(`${parent}/`);
      });
    const listedLinks = new Map(walk.links.map((relPath) => [pathFold(relPath), relPath]));
    for (const [fold, refusal] of this.#refusedLinks) {
      const relPath = listedLinks.get(fold);
      if (relPath === undefined) {
        if (
          refusal.reason === 'lost-access' &&
          !linkUnread(fold) &&
          !scope.isIgnoredByRules(fold, 'file')
        ) {
          this.#refusedLinks.delete(fold);
        }
        continue;
      }
      if (refusal.reason === 'lost-access') {
        const entry = classifyDiskEntry(this.#boundFolder, relPath);
        if (entry.kind === 'unreadable') {
          unreadEntries.add(fold);
          continue;
        }
        if (!this.#isCurrentLinkAccessRefusal(relPath, entry, refusal)) {
          this.#clearLinkAccessRefusal(relPath);
          continue;
        }
      }
      refusedLinks.push({ relPath, reason: refusal.reason });
    }
    for (const skipped of [...walk.skipped, ...refusedLinks]) {
      if (skipped.reason === 'symlink' && this.#ownsDiskLink(skipped.relPath)) continue;
      if (skipped.reason !== 'lost-access') {
        const outcome = LOCAL_SKIP_OUTCOME[skipped.reason];
        if (outcome !== null) this.#routeTally.skipped(skipped.relPath, outcome);
      }
      if (listedElsewhere.has(pathFold(skipped.relPath))) continue;
      this.#yieldInboundRefusalAt(skipped.relPath);
      const docId = localSkipSubject(skipped.relPath);
      live.add(docId);
      this.#stuck.mark({ docId, relPath: skipped.relPath, reason: skipped.reason, owner: 'user' });
    }
    for (const entry of this.#stuck.all()) {
      if (!isLocalSkipSubject(entry.docId) || live.has(entry.docId)) continue;
      if (entry.reason === 'lost-access') {
        const fold = pathFold(entry.relPath);
        if (linkUnread(fold)) continue;
        const relPath = listedLinks.get(fold);
        if (relPath !== undefined && !listedElsewhere.has(fold)) {
          const disk = classifyDiskEntry(this.#boundFolder, relPath);
          if (disk.kind === 'unreadable' || this.#linkUnsettled(relPath, disk)) continue;
        }
      }
      if (unread.some((dir) => dir === '' || entry.relPath.startsWith(`${dir}/`))) continue;
      this.#stuck.clear(entry.docId, 'local');
    }
  }

  #projectInboundRefusals(floor: readonly string[], unsupportedNames: readonly string[]): void {
    if (this.#inputsClosed()) return;
    const live = new Set<string>();
    const listedElsewhere = new Set(
      this.#stuck
        .all()
        .filter((entry) => !isInboundRefusalSubject(entry.docId))
        .map((entry) => pathFold(entry.relPath)),
    );
    const refusals = [
      ...floor
        .filter((relPath) => !isReservedBrainStatePath(relPath))
        .map((relPath) => ({
          relPath,
          docId: inboundFloorSubject(relPath),
          reason: 'inbound-floor' as const,
        })),
      ...unsupportedNames.map((relPath) => ({
        relPath,
        docId: unsupportedNameSubject(relPath),
        reason: 'name-unsupported-here' as const,
      })),
    ];
    for (const { relPath, docId, reason } of refusals) {
      if (listedElsewhere.has(pathFold(relPath))) continue;
      live.add(docId);
      this.#stuck.mark({ docId, relPath, reason, owner: 'user' });
    }
    for (const entry of this.#stuck.all()) {
      if (isInboundRefusalSubject(entry.docId) && !live.has(entry.docId)) {
        this.#stuck.clear(entry.docId, 'local');
      }
    }
  }

  async #admitStuckEntry(entry: StuckEntry): Promise<StuckAdmission> {
    if (!isDocStuckSubject(entry.docId)) return { kind: 'inactive' };
    const admission = await this.#admitDocument(entry.relPath);
    if (admission.kind === 'admitted') {
      this.#stuck.setRetryEnabled(entry.docId, true);
      return { kind: 'admitted', entry: { ...entry, relPath: admission.path } };
    }
    const key: DocKey = { workspaceId: this.#workspaceId, docId: entry.docId };
    if (admission.kind === 'outside-document-lane') {
      if (this.#custody.readConflicts(key).length > 0 || this.#custody.readQuarantine(key) !== null)
        return { kind: 'inactive' };
      const opened = await openContainedFile(this.#boundFolder, entry.relPath, this.#docReadFs);
      if (opened.kind === 'undetermined') return { kind: 'unreadable', cause: opened.cause };
      if (opened.kind === 'refused') throw new ReadEscapeError(entry.relPath, opened.refusal);
      if (opened.kind === 'opened') await opened.handle.close();
      this.#stuck.clear(entry.docId, 'local');
      return { kind: 'inactive' };
    }
    return { kind: this.#suspendExcludedIncident(entry) };
  }

  #suspendExcludedIncident(entry: StuckEntry): 'inactive' | 'excluded' {
    const key = { workspaceId: this.#workspaceId, docId: entry.docId };
    if (!this.#custody.hasRetainedDocumentArtifacts(key)) {
      this.#stuck.clear(entry.docId, 'local');
      return 'inactive';
    }
    this.#stuck.setRetryEnabled(entry.docId, false);
    return 'excluded';
  }

  #projectAssetHolds(holds: readonly AssetHold[], limits: UploadLimits): void {
    const live = new Set<string>();
    for (const hold of holds) {
      if (this.#localOnly.covers(hold)) continue;
      const docId = assetStuckSubject(hold.subject);
      live.add(docId);
      if (hold.subject.kind === 'path') this.#routeTally.held(hold.relPath, hold.reason);
      this.#yieldLocalSkipAt(hold.relPath);
      this.#stuck.mark({
        docId,
        relPath: hold.relPath,
        reason: hold.reason,
        owner: 'user',
        detail: assetHoldDetail(hold),
        ...(hold.reason === 'too-large' ? { limitBytes: limits.maxSize } : {}),
        ...heldStuckFacts(hold.fingerprint),
        ...(hold.fingerprint.kind === 'churn' ? { attempts: hold.fingerprint.attempts } : {}),
      });
    }
    for (const entry of this.#stuck.all()) {
      if (isAssetStuckSubject(entry.docId) && !live.has(entry.docId)) {
        this.#stuck.clear(entry.docId, 'local');
      }
    }
  }

  #emit(event: DaemonEvent): void {
    if (event.kind === 'renamed' && event.direction === 'remote') {
      for (
        let slash = event.from.lastIndexOf('/');
        slash > 0;
        slash = event.from.lastIndexOf('/', slash - 1)
      )
        this.#renamedFromDirectories.add(event.from.slice(0, slash));
    }
    if (event.kind === 'upload-settled') {
      this.#stuck.settledAt(event.relPath);
      this.#routeTally.reachedCloud(event.finalPath);
    }
    if (event.kind === 'doc-unstuck') this.#followStuckChange();
    this.#deliver(event);
    if (event.kind === 'doc-stuck') this.#followStuckChange();
  }

  #deliver(event: DaemonEvent): void {
    const listener = this.#onEvent;
    if (listener === null) return;
    try {
      listener(event);
    } catch (err) {
      this.#log.warn(
        { eventKind: event.kind, err: asError(err) },
        'daemon event listener threw; the event was dropped',
      );
    }
  }

  #route(relPath: string, router: LaneRouter = this.#laneRouter): RoutedPath {
    const routed = router.route(relPath);
    this.#routeTally.routed(routed);
    if (routed.lane === 'out-of-scope') {
      this.#log.debug(
        routed.reason === 'secret' ? { reason: routed.reason } : { relPath, reason: routed.reason },
        'a path outside every sync lane was left alone',
      );
    }
    return routed;
  }

  #admitsContentRead(relPath: string): boolean {
    try {
      return mayReadFile(this.#scope, relPath);
    } catch (error) {
      this.#folderDiagnostics('policy', error);
      return false;
    }
  }

  #discovery() {
    const scope = this.#scope.createDiscoverySnapshot();
    const router = createFolderRouter(this.#boundFolder, scope, {
      claimedRoute: (relPath) => this.#claimedRoute(relPath),
      pageExists: (pagePath) => this.#pageExists(pagePath),
      mode: this.#config.mode ?? 'two-way',
      utf8Cache: this.#utf8Verdicts,
      admitsRead: (relPath) => this.#admitsContentRead(relPath),
      textDocuments: this.#holdsTextDocuments,
    });
    return { scope, router: scopedRouter({ route: (path) => this.#route(path, router) }, scope) };
  }

  #unreadDocumentAdmission(
    relPath: string,
    router: LaneRouter = this.#unreadLaneRouterAssumingText,
  ): 'eligible' | 'excluded' | 'outside-document-lane' {
    try {
      const routed = router.route(relPath);
      if (routed.lane !== 'document') return 'outside-document-lane';
      const admission = this.#scope.documentAdmission(relPath);
      if (admission.kind === 'unavailable') throw admission.error;
      return admission.kind === 'admitted' ? 'eligible' : 'excluded';
    } catch (error) {
      throw spellingFailure(relPath, error);
    }
  }

  async #admittedMove(
    from: BoundCloudDocument,
    toCloudPath: string,
  ): Promise<AdmittedDocumentPath | null> {
    if ((await this.#admitDocument(from.relPath)).kind !== 'admitted') return null;
    const destination = await this.#admitDocument(toCloudPath);
    return destination.kind === 'admitted' ? destination.path : null;
  }

  async #admitDocument(
    relPath: string,
    routing: DocumentAdmissionRouting = {
      unread: this.#unreadLaneRouterAssumingText,
      read: this.#router,
    },
  ): Promise<DocumentAdmission> {
    const requested = this.#unreadDocumentAdmission(relPath, routing.unread);
    if (requested !== 'eligible') return { kind: requested };
    const location = await locateDocTarget(this.#boundFolder, relPath, this.#docReadFs);
    if (location.kind === 'refused') throw new ReadEscapeError(relPath, location.refusal);
    if (location.kind === 'undetermined') throw location.cause;
    const diskPath = location.kind === 'found' ? location.diskRelPath : relPath;
    const stored = this.#unreadDocumentAdmission(diskPath, routing.unread);
    if (stored !== 'eligible') return { kind: stored };
    if (location.kind === 'found' && routing.read.route(diskPath).lane !== 'document')
      return { kind: 'outside-document-lane' };
    return {
      kind: 'admitted',
      path: relPath as AdmittedDocumentPath,
      diskPath: diskPath as AdmittedDocumentPath,
    };
  }

  #refusesCopyAt(admission: DocumentAdmission, relPath: string): boolean {
    if (admission.kind === 'excluded') return true;
    if (admission.kind === 'admitted') return false;
    return this.#scope.refusal(toPosix(relPath), 'file') !== undefined;
  }

  async #admitTarget<T extends { readonly relPath: string }>(
    target: T,
    routing?: DocumentAdmissionRouting,
  ): Promise<(Omit<T, 'relPath'> & { readonly relPath: AdmittedDocumentPath }) | null> {
    const admission = await this.#admitDocument(target.relPath, routing);
    return admission.kind === 'admitted' ? { ...target, relPath: admission.path } : null;
  }

  #publicationPaths(key: DocKey): string[] {
    const mapping = this.#custody.readMapping(key);
    const publication = this.#custody.readPublication(key);
    const absence = this.#custody.readPublicationAbsence(key);
    return [
      mapping?.relPath,
      publication?.relPath,
      publication?.sourceRemoval?.relPath,
      absence?.relPath,
    ].filter((path) => path !== undefined);
  }

  async #publicationAdmitted(
    key: DocKey,
    routing?: DocumentAdmissionRouting,
    planningAdmittedPath?: AdmittedDocumentPath,
  ): Promise<boolean> {
    for (const path of new Set(this.#publicationPaths(key))) {
      if (path === planningAdmittedPath) continue;
      if ((await this.#admitDocument(path, routing)).kind !== 'admitted') return false;
    }
    return true;
  }

  #onAssetPaths(
    source: 'watcher' | 'walk',
    relPaths: readonly RelPath[],
    unlinked: readonly RelPath[] = [],
    signals?: AssetTouchSignals,
  ): void {
    if (signals !== undefined) this.#resolveAssetSignals(unlinked, signals);
    if (this.#holdDefers('asset-observation')) return;
    for (const relPath of unlinked) {
      this.#stuck.unlinkedAt(relPath);
      this.#routeTally.unlinked(relPath);
    }
    if (source === 'walk') this.#assets.observeWalk(relPaths);
    else this.#assets.touch(relPaths, unlinked);
  }

  #emitError(message: string, documentPath: string | null): void {
    this.#emit({ kind: 'error', message, documentPath });
  }

  get folder(): string {
    return this.#boundFolder;
  }

  get workspaceId(): string {
    return this.#workspaceId;
  }

  get serverUrl(): string {
    return this.#serverUrl;
  }

  get lockPath(): string {
    return this.#running?.lockPath ?? '';
  }

  get reachable(): boolean {
    return this.#reachable;
  }

  get residentBindingCount(): number {
    return this.#bindings.size;
  }

  stuckDocs(): readonly CloudFolderStuckDoc[] {
    return this.#stuck.snapshot();
  }

  history(): readonly CloudFolderHistoryRow[] {
    return this.#stuck.history();
  }

  async conflictContent(documentPath: string): Promise<CloudFolderConflictContent | null> {
    const entry = this.#stuck.byPath(documentPath);
    if (entry === null || entry.reason !== 'conflict') return null;
    const key: DocKey = { workspaceId: this.#workspaceId, docId: entry.docId };
    let admitted: AdmittedStuckEntry | null = null;
    let refused: ReadEscapeError | null = null;
    for (const path of new Set([entry.relPath, ...this.#publicationPaths(key)])) {
      try {
        const admission = await this.#admitDocument(path);
        if (admission.kind !== 'admitted') return null;
        if (path === entry.relPath) admitted = { ...entry, relPath: admission.path };
      } catch (err) {
        if (!(err instanceof ReadEscapeError)) throw err;
        refused = err;
      }
    }
    const latest = this.#custody.readConflicts(key).at(-1);
    if (latest === undefined) return null;
    let snapshot = storedConflictSnapshot(entry, latest);
    if (refused !== null) {
      this.#log.warn(
        { documentPath: entry.documentPath, relPath: refused.relPath, refusal: refused.refusal },
        'the conflict view shows the stored sides because the local file was refused',
      );
    }
    if (admitted !== null && refused === null) {
      const local = await this.#readLocalTarget(admitted.relPath);
      if (local.kind === 'undetermined') throw local.cause;
      if (local.kind === 'refused') {
        this.#log.warn(
          { documentPath: entry.documentPath, relPath: entry.relPath, refusal: local.refusal },
          'the conflict view shows the stored sides because the local file was refused',
        );
      }
      if (local.kind === 'unadmitted') {
        this.#log.warn(
          { documentPath: entry.documentPath, relPath: entry.relPath, size: local.size },
          'the conflict view shows the stored sides because the local file is over the page limit',
        );
      }
      const cloud = await this.#readCloud(entry.documentPath, entry.relPath);
      snapshot =
        cloud.kind === 'failed' || local.kind === 'refused' || local.kind === 'unadmitted'
          ? snapshot
          : conflictSnapshot(
              entry,
              latest,
              this.#retainedLocal(key, local.kind === 'found' ? local : null),
              cloud,
            );
      await this.#persistConflictSnapshot(admitted, key, snapshot);
    }
    return {
      documentPath: entry.documentPath,
      relPath: entry.relPath,
      base: snapshot.row.base,
      ours: snapshot.ours,
      theirs: snapshot.theirs,
      reason: snapshot.row.reason,
      shape: snapshot.shape,
      revision: conflictRevision(entry, snapshot),
      stagedChoice:
        this.#heldConflicts?.stagedChoice(entry.documentPath, conflictRevision(entry, snapshot)) ??
        null,
    };
  }

  get safety(): BindingSafetyGate {
    return this.#gate;
  }

  get folderSync(): FolderSyncSession {
    return this.#folderSync.session;
  }

  get approvedBatches(): ApprovedBatchRunner {
    return this.#folderSync.runner;
  }

  #protocolAssets(base: AssetBaseHttp): AssetHttp {
    return this.#folderSync.assetHttp(base);
  }

  #outcomeFields(): SafetyOutcomeFields {
    const folderSync = this.#folderSync.status();
    return { pendingOutcomeCount: folderSync.pendingOutcomeCount, outcomes: folderSync.outcomes };
  }

  safetyStatus(): SafetyStatus {
    return this.#gate.status;
  }

  reconnectRoot(expect: RootCommandExpectation): RootCommandResult {
    if (this.#stopRequested()) return this.#gateStopped();
    return this.#gate.reconnectRoot(expect);
  }

  confirmRootReplacement(expect: RootCommandExpectation): RootCommandResult {
    if (this.#stopRequested()) return this.#gateStopped();
    return this.#gate.confirmRootReplacement(expect);
  }

  disableBinding(cause: string): BindingCommandResult {
    if (this.#stopRequested()) return this.#gateStopped();
    const before = this.#gate.causes('binding-disabled');
    this.#gate.disable(cause);
    this.#pendingDisable =
      this.#gate.causes('binding-disabled').find((hold) => !before.includes(hold)) ?? null;
    return { ok: true, status: this.#gate.status };
  }

  reenableBinding(expect: RootCommandExpectation): BindingCommandResult {
    if (this.#stopRequested()) return this.#gateStopped();
    return this.#gate.reenable(expect);
  }

  async gitCoverage(): Promise<GitCoverageResult> {
    if (this.#stopRequested()) return this.#gitStopped();
    return this.#git.report();
  }

  safetySettled(onWait: (wait: SafetyWait) => void = () => {}): Promise<void> {
    return this.#waitForSafetySettled(onWait);
  }

  async #waitForSafetySettled(onWait: (wait: SafetyWait) => void): Promise<void> {
    for (;;) {
      const release = this.#releaseRescan;
      onWait('release-rescan');
      await release;
      onWait('git-coverage');
      await this.#git.settled();
      onWait('binding-settling');
      await this.#settling.whenSettled();
      const phase = this.#gate.status.phase;
      if (phase === 'ready' || phase === 'paused') {
        if (release === this.#releaseRescan) return;
        continue;
      }
      onWait('safety-change');
      await new Promise<void>((resolve) => {
        let unsubscribeChange = (): void => {};
        let unsubscribeRelease = (): void => {};
        const wake = (): void => {
          unsubscribeChange();
          unsubscribeRelease();
          resolve();
        };
        unsubscribeChange = this.#gate.onChange(wake);
        unsubscribeRelease = this.#gate.onRelease(wake);
        const next = this.#gate.status.phase;
        if ((next === 'ready' || next === 'paused') && release === this.#releaseRescan) wake();
      });
    }
  }

  async confirmGitCoverage(request: ConfirmGitCoverageRequest): Promise<ConfirmGitCoverageResult> {
    if (this.#stopRequested()) return this.#gitStopped();
    return this.#git.confirm(request);
  }

  #gitStopped() {
    return {
      ok: false,
      reason: 'stopping',
      message: 'folder sync is stopping',
      status: this.#gate.status,
    } as const;
  }

  #gateStopped(): RootCommandResult {
    return {
      ok: false,
      reason: 'stopping',
      message: 'folder sync is stopping',
      status: this.#gate.status,
    };
  }

  #heldResult(): CloudFolderCommandResult {
    const holds = this.#gate.holds();
    return {
      ok: false,
      reason: 'error',
      message:
        holds.length > 0
          ? `Folder sync is paused (${holds.join(', ')}), so nothing was changed.`
          : this.#settlingOnly()
            ? 'Folder sync is waiting for local changes to finish, so nothing was changed.'
            : 'Folder sync is still checking this folder, so nothing was changed.',
    };
  }

  async recheckUpload(
    relPath: string,
  ): Promise<UploadRecheckResult | Extract<CloudFolderCommandResult, { ok: false }>> {
    try {
      return await this.#enqueue<
        UploadRecheckResult | Extract<CloudFolderCommandResult, { ok: false }>
      >(async () => {
        const [entry, other] = this.#stuck.all().filter((held) => held.relPath === relPath);
        if (entry === undefined) return 'not-stopped';
        if (other !== undefined) return 'compare';
        const { lifecycle } = entry.recovery;
        if (
          lifecycle === 'completed' ||
          !cloudFolderStuckStopped({ owner: entry.owner, recovery: { lifecycle } })
        )
          return 'not-stopped';
        if (!isDocStuckSubject(entry.docId) || relPath !== relPath.normalize('NFC'))
          return 'compare';
        if (
          this.#gate
            .causes('protocol-upgrade-required')
            .some(
              ({ detail }) => detail.source === 'folder-sync' && detail.cause === 'client-outdated',
            )
        )
          return {
            ok: false,
            reason: 'error',
            message:
              'Folder sync is paused until OpenKnowledge is updated, so nothing was changed.',
          };
        if (
          this.#inputsClosed() ||
          this.#effectsClosed() ||
          !this.#reachable ||
          this.#diskFull.held
        )
          return 'wait';
        const target = await this.#admitTarget(entry);
        return target === null ? 'compare' : this.#recheckStoppedPage(target);
      });
    } catch (error) {
      this.#log.warn({ err: asError(error), relPath }, 'the stopped upload could not be checked');
      const cause = error instanceof RecordedOriginalFailure ? error.cause : error;
      if (cause instanceof FolderSyncUnknownRefusalError)
        return {
          ok: false,
          reason: 'error',
          message:
            'The cloud refused this upload for a reason this version does not know, so folder sync stays paused until OpenKnowledge is updated.',
        };
      if (classifyFailure(cause, 'command').owner !== 'user') return 'wait';
      const failure =
        cause instanceof PageTooLargeError || cause instanceof CloudDocumentTooLargeError
          ? oversizeRefusal(relPath, cause, 'it cannot be uploaded until the file is smaller.')
          : commandFailure(cause, 'command');
      return failure.ok ? 'wait' : failure;
    }
  }

  async #recheckStoppedPage(entry: AdmittedStuckEntry): Promise<UploadRecheckResult> {
    const { docId, relPath, recovery } = entry;
    const key = { workspaceId: this.#workspaceId, docId };
    const { session, documents } = this.#folderSync;
    const receipt = this.#custody.recoveryOperationsNewestFirst(entry.incidentId)[0];
    if (
      recovery.origin !== 'original' ||
      recovery.accountId === null ||
      recovery.accountId !== this.#accountId() ||
      recovery.bindingId !== this.#config.stateDir ||
      receipt?.outcome !== 'failed' ||
      entry.documentPath !== relPath ||
      this.#unacked.isUnfenced(docId) ||
      this.#custody.readQuarantine(key) !== null ||
      !this.#incomingMayLand(key, relPath)
    )
      return 'compare';
    const uncertain = recovery.outcome === 'identity-uncertain';
    const creation = this.#custody.originalCreationPath(receipt.operationId);
    if (uncertain && creation !== relPath) return 'compare';
    const identity = await session.ready();
    const { entries } = await session.api.snapshot(identity, [{ kind: 'path', path: relPath }]);
    const [remote] = entries;
    if (remote === undefined || remote.kind === 'unavailable') return 'wait';
    if ((remote.kind !== 'document' && remote.kind !== 'absent') || remote.path !== relPath)
      return 'compare';
    const local = await this.#readPage(relPath);
    if (
      local === null ||
      local.diskRelPath !== relPath ||
      containsConflictBlock(local.text) ||
      contentHash(local.text) !== digestOf(recovery.evidence.local) ||
      this.#stuck.get(docId)?.incidentId !== entry.incidentId
    )
      return 'compare';
    if (
      this.#inputsClosed() ||
      this.#effectsClosed() ||
      this.#accountId() !== recovery.accountId ||
      session.identity !== identity
    )
      return 'wait';
    const saved = this.#savedCloudIdentity(key);
    const mapping = this.#mappingAt(relPath);
    if (mapping !== null && mapping.docId !== docId) return 'compare';
    let operation: RecoveryOperation | null = null;
    let created: string | null = null;
    if (remote.kind === 'absent') {
      if (
        saved !== null ||
        mapping !== null ||
        this.#custody.readMapping(key) !== null ||
        this.#custody.readReplica(key) !== null ||
        this.#bindings.has(docId) ||
        (creation !== relPath && receipt.origin !== 'local-create')
      )
        return 'compare';
      assertCloudDocumentSize(local.text);
      assertPageGrowth('', local.text);
      if (!this.#recoveryStartAllowed(this.#clock.now())) return 'wait';
      if (
        uncertain &&
        !this.#custody.confirmInterruptedCreation(receipt.operationId, relPath, null)
      )
        return 'compare';
      this.#stuck.resetForManualRetry(docId);
      const read: EvidenceRead = { startedAtNs: sampleWallClockNs() };
      try {
        operation = await this.#admitOriginal(entry, 'local-create', undefined, read);
      } catch (error) {
        this.#stopRecheck(entry);
        throw error;
      }
      if (operation === null) {
        this.#stopRecheck(entry);
        return 'wait';
      }
      if (read.found === undefined) {
        this.#stopRecheck(entry);
        return 'wait';
      }
      if (
        read.found.text !== local.text ||
        read.found.file.fileIdentity !== local.file.fileIdentity
      ) {
        this.#stopRecheck(entry);
        return 'compare';
      }
      try {
        this.#custody.prepareOriginalCreation(operation.operationId, relPath, local.bytes);
      } catch (error) {
        this.#stopRecheck(entry);
        throw error;
      }
      let result: ConditionalCreateOutcome;
      try {
        result = await documents.create(relPath, local.text, () => false);
      } catch (error) {
        const notCreated = creationNotCommitted(error);
        if (notCreated)
          this.#custody.recordOriginalCreationResult(operation.operationId, {
            kind: 'not-created',
          });
        this.#stopRecheck(entry);
        if (notCreated && !(error instanceof TextSiblingSettlingError)) throw error;
        this.#log.warn({ err: asError(error), relPath }, 'the rechecked upload was not confirmed');
        return 'compare';
      }
      if (result === 'exists' || result.itemId === null) {
        if (result === 'exists')
          this.#custody.recordOriginalCreationResult(operation.operationId, {
            kind: 'not-created',
          });
        this.#stopRecheck(entry);
        return 'compare';
      }
      created = result.itemId;
      this.#noteCloudPath(relPath);
    } else {
      if (remote.content.source !== local.text) return 'compare';
      if (saved !== null && saved !== remote.item.itemId) return 'compare';
      const bound = this.#custody.readMapping(key);
      if (bound !== null && (bound.relPath !== relPath || saved === null)) return 'compare';
      if (uncertain) {
        const previous = session.journal.automaticCreation(relPath);
        if (
          previous === 'unknown' ||
          (previous !== 'not-applied' && previous.itemId !== remote.item.itemId)
        )
          return 'compare';
      }
    }
    const cloud = await this.#evidenceReader.fetchServerDoc(relPath, relPath);
    const cloudId = cloud === null ? null : this.#cloudIdentity(cloud.replicaUpdate);
    if (
      cloud === null ||
      cloudId === null ||
      cloudId !== (remote.kind === 'document' ? remote.item.itemId : created) ||
      cloud.content !== local.text ||
      (await this.#readPage(relPath))?.text !== local.text ||
      this.#accountId() !== recovery.accountId ||
      this.#stuck.get(docId)?.incidentId !== entry.incidentId ||
      this.#inputsClosed() ||
      session.identity !== identity
    ) {
      if (operation !== null) this.#stopRecheck(entry);
      return 'compare';
    }
    this.#recordCloudDoc(key, entry, cloud);
    if (operation !== null)
      this.#custody.recordOriginalCreationResult(operation.operationId, {
        kind: 'bound',
        cloudIdentity: cloudId,
      });
    else if (uncertain)
      this.#custody.confirmInterruptedCreation(receipt.operationId, relPath, cloudId);
    this.#stuck.clear(docId, 'retry');
    return 'synced';
  }

  #stopRecheck(entry: AdmittedStuckEntry): void {
    this.#markStuck({ ...remarkOf(entry, 'command'), stopped: entry });
    this.#stuck.holdStopped(entry.docId, entry);
  }

  async retryDoc(documentPath: string): Promise<CloudFolderCommandResult> {
    const deadline = Date.now() + SETTLING_COMMAND_WAIT_MS;
    const stuckAtStart = this.#stuck.byPath(documentPath) !== null;
    for (;;) {
      if (this.#stopRequested()) return stoppingResult();
      const result = await this.#retryDocOnce(documentPath, deadline, stuckAtStart);
      if (result !== 'settling') return result;
      if (Date.now() >= deadline) return this.#heldResult();
    }
  }

  async #retryDocOnce(
    documentPath: string,
    deadline: number,
    stuckAtStart: boolean,
  ): Promise<CloudFolderCommandResult | 'settling'> {
    const pending = this.#stuck.byPath(documentPath);
    if (pending === null || !isAssetStuckSubject(pending.docId)) {
      await this.#awaitSettlingUntil(deadline);
      if (this.#effectsClosed()) return this.#settlingOnly() ? 'settling' : this.#heldResult();
    } else if (this.#holdClosed()) return this.#heldResult();
    const entry = this.#stuck.byPath(documentPath);
    if (entry === null) return stuckAtStart ? { ok: true } : notBoundResult(documentPath);
    if (isLocalSkipSubject(entry.docId)) {
      if (entry.reason !== 'lost-access') return this.#recheckLocalSkips();
      return this.#enqueue(async () => {
        if (this.#effectsClosed()) return this.#heldResult();
        if (!this.#reachable) return offlineResult();
        const walk = await this.#walk();
        const recheckAt = (this.#config.refusalClock ?? Date.now)();
        for (const relPath of walk.links) {
          if (relPath !== entry.documentPath) continue;
          const fold = pathFold(relPath);
          const refusal = this.#refusedLinks.get(fold);
          if (refusal?.reason === 'lost-access') {
            this.#refusedLinks.set(fold, { ...refusal, recheckAt });
          }
        }
        await this.#doReconcile();
        return this.#listingCommandResult();
      });
    }
    if (isInboundRefusalSubject(entry.docId)) return this.#recheckListing();
    if (isAssetStuckSubject(entry.docId)) {
      return this.#enqueue(async () => {
        if (this.#holdClosed()) return this.#heldResult();
        this.#stuck.reattempt(entry.docId);
        await this.#assets.retry(entry.docId);
        return { ok: true };
      });
    }
    const result = await this.#enqueue(() => this.#runRetryCommand(entry.docId));
    if (result !== 'settling' && result.ok) await this.#awaitSettlingFor(SETTLING_COMMAND_WAIT_MS);
    return result;
  }

  async repairDoc(documentPath: string): Promise<CloudFolderCommandResult> {
    await this.#awaitSettlingFor(SETTLING_COMMAND_WAIT_MS);
    if (this.#effectsClosed()) return this.#heldResult();
    if (!this.#reachable) return offlineResult();
    const entry = this.#stuck.byPath(documentPath);
    if (entry !== null && isLocalSkipSubject(entry.docId)) return this.#recheckLocalSkips();
    if (entry !== null && isInboundRefusalSubject(entry.docId)) return this.#recheckListing();
    if (entry !== null && isAssetStuckSubject(entry.docId)) {
      return this.#enqueue(async () => {
        this.#stuck.reattempt(entry.docId);
        await this.#assets.repair(entry.docId);
        return { ok: true };
      });
    }
    return this.#enqueue(() => this.#runFileRepair(documentPath));
  }

  #recheckLocalSkips(): Promise<CloudFolderCommandResult> {
    return this.#enqueue(async () => {
      await this.#walk();
      return { ok: true };
    });
  }

  #recheckListing(): Promise<CloudFolderCommandResult> {
    return this.#enqueue(async () => {
      await this.#doReconcile();
      return this.#listingCommandResult();
    });
  }

  async repairFolder(): Promise<CloudFolderCommandResult> {
    await this.#awaitSettlingFor(SETTLING_COMMAND_WAIT_MS);
    if (this.#effectsClosed()) return this.#heldResult();
    if (!this.#reachable) return offlineResult();
    const inventoried = await this.#enqueue(() => this.#folderRepairInventory());
    if (inventoried !== null) return inventoried;
    await this.#awaitSettlingFor(SETTLING_COMMAND_WAIT_MS);
    if (this.#effectsClosed()) return this.#heldResult();
    return this.#enqueue(() => this.#runFolderRepair());
  }

  async resolveDoc(
    documentPath: string,
    resolution: CloudFolderResolution,
    revision?: string,
  ): Promise<ResolveDocResult> {
    if (this.#gate.holds().length > 0) return this.#heldResolutionResult(resolution);
    await this.#awaitSettlingFor(SETTLING_COMMAND_WAIT_MS);
    if (this.#gate.holds().length > 0) return this.#heldResolutionResult(resolution);
    if (this.#effectsClosed()) return this.#heldResult();
    return this.#enqueue((): Promise<ResolveDocResult> => {
      if (this.#gate.holds().length > 0)
        return Promise.resolve(this.#heldResolutionResult(resolution));
      return this.#effectsClosed()
        ? Promise.resolve(this.#heldResult())
        : this.#runResolve(documentPath, resolution, revision);
    });
  }

  #heldResolutionResult(resolution: CloudFolderResolution): ResolveDocResult {
    if (resolution.strategy === 'file') return this.#heldResult();
    return { ok: false, reason: 'held-stage-instead', message: HELD_STAGE_INSTEAD };
  }

  async stageConflictChoice(request: StageRequest): Promise<StageResult> {
    const held = this.#heldConflicts;
    if (held === null)
      return {
        ok: false,
        reason: 'busy',
        message: 'conflict choices can be staged only once folder sync operations are available',
        status: this.#gate.status,
      };
    const result = await this.#enqueue(() => held.stage(request));
    if (result.ok) this.#settling.stagingChanged();
    return result;
  }

  async unstageConflictChoice(request: UnstageRequest): Promise<UnstageResult> {
    const held = this.#heldConflicts;
    if (held === null)
      return {
        ok: false,
        reason: 'not-found',
        message: 'no choice is staged for that conflict',
        status: this.#gate.status,
      };
    const result = await this.#enqueue(async () => held.unstage(request));
    if (result.ok) this.#settling.stagingChanged();
    return result;
  }

  reviewItemContent(request: ReviewItemRequest): Promise<ReviewItemResult> {
    return this.#settling.reviewItemContent(request);
  }

  uploadNow(handoff: UploadNowHandoff): UploadNowResult {
    if (this.#stopRequested()) return { kind: 'refused', reason: 'stopping' };
    const registering = this.#awaitingRegistration();
    if (this.#holdClosed() && !registering) return { kind: 'refused', reason: 'held' };
    const nudge = parseUploadNudge(handoff, this.#hostNames);
    if (nudge === null) return { kind: 'refused', reason: 'invalid-handoff' };
    if (!this.#assets.routesToAsset(nudge.relPath)) {
      return { kind: 'refused', reason: 'outside-asset-lane' };
    }
    if (registering) {
      this.#recordDropLink(handoff, nudge);
      this.#assets.awaitConnection(nudge);
      return { kind: 'accepted' };
    }
    if (this.#settlingOnly()) {
      if (!this.#holdWhileSettling(() => this.#nudgeAfterSettling(nudge))) {
        return { kind: 'refused', reason: 'held' };
      }
      this.#recordDropLink(handoff, nudge);
      return { kind: 'accepted' };
    }
    if (this.#effectsClosed()) return { kind: 'refused', reason: 'held' };
    this.#recordDropLink(handoff, nudge);
    this.#assets.uploadNow(nudge, 'immediate');
    return { kind: 'accepted' };
  }

  #nudgeAfterSettling(nudge: UploadNudge): void {
    if (this.#stopRequested() || this.#effectsClosed()) return;
    this.#assets.uploadNow(nudge, 'queued');
  }

  #recordDropLink(handoff: UploadNowHandoff, nudge: UploadNudge): void {
    if (handoff.pagePath === null) return;
    const settled = this.#custody.assets.byFold(this.#workspaceId, pathFold(nudge.relPath));
    if (sameStatHints(settled?.hints ?? null, nudge.hints)) return;
    this.#custody.assets.recordLink(this.#workspaceId, {
      relPath: nudge.relPath,
      documentPath: handoff.pagePath,
      createdMs: Date.now(),
      sha256: nudge.sha256,
      localHints: nudge.hints,
      ...(handoff.pageId === undefined ? {} : { pageId: handoff.pageId }),
    });
  }

  inheritStatuses(inheritance: StatusInheritance): InheritStatusesResult {
    if (this.#stopRequested()) return { kind: 'refused', reason: 'stopping' };
    if (this.#holdClosed()) return { kind: 'refused', reason: 'held' };
    const { relPaths } = inheritance;
    if (!Array.isArray(relPaths)) return { kind: 'refused', reason: 'invalid-inheritance' };
    const inherited: RelPath[] = [];
    for (const relPath of relPaths as readonly unknown[]) {
      if (typeof relPath !== 'string' || !isFolderRelPath(relPath, this.#hostNames)) continue;
      const routed = this.#laneRouter.route(relPath as RelPath);
      if (routed.lane === 'asset' && this.#scope.admits(routed)) inherited.push(relPath as RelPath);
    }
    if (this.#settlingOnly()) {
      return this.#holdWhileSettling(() => this.#assets.inheritStatuses(inherited))
        ? { kind: 'accepted', inherited: inherited.length }
        : { kind: 'refused', reason: 'held' };
    }
    if (this.#effectsClosed()) return { kind: 'refused', reason: 'held' };
    this.#assets.inheritStatuses(inherited);
    return { kind: 'accepted', inherited: inherited.length };
  }

  removeLinks(removal: LinkRemoval): RemoveLinksResult {
    if (this.#stopRequested()) return { kind: 'refused', reason: 'stopping' };
    const registering = this.#awaitingRegistration();
    if (this.#holdClosed() && !registering) return { kind: 'refused', reason: 'held' };
    const { relPath } = removal;
    const sha256 = typeof removal.sha256 === 'string' ? parseSha256Hex(removal.sha256) : null;
    if (
      typeof relPath !== 'string' ||
      !isFolderRelPath(relPath, this.#hostNames) ||
      sha256 === null
    ) {
      return { kind: 'refused', reason: 'invalid-removal' };
    }
    if (!registering && !this.#settlingOnly() && this.#effectsClosed())
      return { kind: 'refused', reason: 'held' };
    return { kind: 'accepted', links: this.#assets.removeLinks(relPath as RelPath, sha256) };
  }

  leaseLinks(lease: LinkLease): LinkLeaseResult {
    return this.#onLease(lease, (relPath, documentPath) =>
      this.#assets.leaseLinks(relPath, documentPath),
    );
  }

  releaseLinks(lease: LinkLease): LinkLeaseResult {
    if (!this.#stopRequested() && this.#holdClosed()) return { kind: 'refused', reason: 'held' };
    if (!this.#stopRequested() && this.#settlingOnly()) {
      return this.#onLease(lease, (relPath, documentPath) => {
        if (!this.#holdWhileSettling(() => this.#assets.releaseLinks(relPath, documentPath)))
          throw new Error('too many commands are waiting for local changes to settle');
      });
    }
    return this.#onLease(lease, (relPath, documentPath) =>
      this.#assets.releaseLinks(relPath, documentPath),
    );
  }

  #onLease(
    lease: LinkLease,
    apply: (relPath: RelPath, documentPath: string) => void,
  ): LinkLeaseResult {
    if (this.#stopRequested()) return { kind: 'refused', reason: 'stopping' };
    const { relPath, documentPath } = lease;
    if (
      typeof relPath !== 'string' ||
      !isFolderRelPath(relPath, this.#hostNames) ||
      typeof documentPath !== 'string' ||
      documentPath.trim() === ''
    ) {
      return { kind: 'refused', reason: 'invalid-lease' };
    }
    apply(relPath as RelPath, documentPath);
    return { kind: 'accepted' };
  }

  async reconcileNow(): Promise<void> {
    if (!this.#stopRequested()) this.#folderSync.session.reconnected();
    if (this.#stopRequested() || this.#holdClosed()) return;
    this.#recoverySignalled();
    void this.#refreshUploadLimits();
    if (this.#settlingOnly()) this.#assetsReconnectOwed = true;
    else this.#assets.reconnected();
    await this.#enqueue(() => this.#doReconcile());
  }

  async startNow(): Promise<StartNowResult> {
    if (this.#stopRequested()) return { kind: 'refused', reason: 'stopping' };
    if (this.#holdClosed()) return { kind: 'refused', reason: 'held' };
    await this.reconcileNow();
    return { kind: 'accepted' };
  }

  async endUploads(mode: unknown): Promise<EndUploadsResult> {
    if (this.#stopRequested()) return { kind: 'refused', reason: 'stopping' };
    await this.#awaitSettlingFor(SETTLING_COMMAND_WAIT_MS);
    if (this.#effectsClosed()) return { kind: 'refused', reason: 'held' };
    if (!UPLOAD_END_MODES.includes(mode as UploadEndMode)) {
      return { kind: 'refused', reason: 'invalid-mode' };
    }
    return { kind: 'ended', ...(await this.#assets.endUploads(mode as UploadEndMode)) };
  }

  async oweEnds(): Promise<OweEndsResult> {
    if (this.#stopRequested()) return { kind: 'refused', reason: 'stopping' };
    return { kind: 'owed', owed: await this.#assets.oweEnds() };
  }

  localCopy(relPath: unknown): LocalCopyResult {
    if (this.#stopRequested()) return { kind: 'refused', reason: 'stopping' };
    if (typeof relPath !== 'string' || !isFolderRelPath(relPath, this.#hostNames)) {
      return { kind: 'refused', reason: 'invalid-path' };
    }
    return { kind: 'copy', copy: this.#assets.localCopy(relPath as RelPath) };
  }

  localCopies(): LocalCopiesResult {
    if (this.#stopRequested()) return { kind: 'refused', reason: 'stopping' };
    return { kind: 'copies', copies: this.#assets.localCopies() };
  }

  async syncedLocation(raw: unknown): Promise<SyncedLocationResult> {
    try {
      return await this.#syncedLocationOf(raw);
    } catch (err) {
      this.#log.warn(
        { err: asError(err), code: failureErrnoCode(err) ?? 'unknown' },
        'the synced location query failed',
      );
      throw err;
    }
  }

  async #syncedLocationOf(raw: unknown): Promise<SyncedLocationResult> {
    if (this.#stopRequested()) return { kind: 'refused', reason: 'stopping' };
    const item = parseSyncedItem(raw);
    if (item === null) return { kind: 'refused', reason: 'invalid-item' };
    if (this.#gate.checkRoot() !== 'intact') return { kind: 'folder-missing' };
    switch (item.kind) {
      case 'root':
        return { kind: 'located', relPath: '', entry: 'folder' };
      case 'document':
        return await this.#locatedFile('document', this.#syncedDocumentPath(item.documentPath));
      case 'asset':
        return await this.#locatedFile('asset', this.#assets.syncedPath(item.relPath as RelPath));
      case 'folder':
        return await this.#locatedFolder(item.relPath);
    }
  }

  #syncedDocumentPath(documentPath: string): string | null {
    if (!this.#syncsDocuments) return null;
    const fold = pathFold(documentPath);
    const named = this.#custody
      .allMappings(this.#workspaceId)
      .filter((mapping) => pathFold(mapping.relPath) === fold);
    const mapping = named.length === 1 ? named[0] : undefined;
    if (mapping === undefined) return null;
    const key: DocKey = { workspaceId: this.#workspaceId, docId: mapping.docId };
    const settled =
      this.#custody.hasBase(key) &&
      this.#custody.readPublication(key) === null &&
      !this.#custody.hasPublicationAbsence(key);
    return settled ? mapping.relPath : null;
  }

  async #locatedFile(
    lane: 'document' | 'asset',
    relPath: string | null,
  ): Promise<SyncedLocationResult> {
    if (relPath === null) return { kind: 'not-in-folder' };
    const spelled = await this.#spelledEntry(relPath);
    if (spelled.kind !== 'found') return spelled;
    const admitted = [relPath, spelled.relPath].every(
      (path) =>
        (lane === 'document'
          ? this.#scope.documentAdmission(path)
          : this.#scope.assetAdmission(path as RelPath)
        ).kind === 'admitted',
    );
    return spelled.stats.isFile() && admitted
      ? { kind: 'located', relPath: spelled.relPath, entry: 'file' }
      : { kind: 'not-in-folder' };
  }

  async #locatedFolder(relPath: string): Promise<SyncedLocationResult> {
    const spelled = await this.#spelledEntry(relPath);
    if (spelled.kind !== 'found') return spelled;
    return spelled.stats.isDirectory() &&
      this.#scope.dirAdmission(spelled.relPath).kind === 'admitted'
      ? { kind: 'located', relPath: spelled.relPath, entry: 'folder' }
      : { kind: 'not-in-folder' };
  }

  async #spelledEntry(
    relPath: string,
  ): Promise<
    | { readonly kind: 'found'; readonly relPath: string; readonly stats: Stats }
    | { readonly kind: 'not-in-folder' }
    | { readonly kind: 'disk-error' }
  > {
    const spelling = await resolveDiskSpelling(this.#boundFolder, relPath);
    if (spelling.kind === 'undetermined') return this.#syncedLocationDiskError(spelling.cause);
    if (spelling.kind === 'absent') return { kind: 'not-in-folder' };
    try {
      return {
        kind: 'found',
        relPath: spelling.relPath,
        stats: await lstat(join(this.#boundFolder, spelling.relPath)),
      };
    } catch (err) {
      if (isMissingEntry(err)) return { kind: 'not-in-folder' };
      return this.#syncedLocationDiskError(err);
    }
  }

  #syncedLocationDiskError(err: unknown): { readonly kind: 'disk-error' } {
    this.#log.warn(
      { code: failureErrnoCode(err) ?? 'unknown' },
      'the synced location could not be read from the folder',
    );
    return { kind: 'disk-error' };
  }

  async assetWorkStatus(): Promise<'settled' | 'pending' | 'blocked'> {
    if (this.#stopRequested()) return 'blocked';
    return this.#enqueue(async () => this.#assets.workStatus());
  }

  async drainCheck(): Promise<DrainCheckResult> {
    if (this.#stopRequested()) return { kind: 'refused', reason: 'stopping' };
    return (await this.#assets.drained()) ? { kind: 'drained' } : { kind: 'pending' };
  }

  async rescan(): Promise<void> {
    await this.#running?.refreshWatching();
    if (this.#holdClosed()) return;
    this.#lastInventoryMs = 0;
    await this.#enqueue(() => this.#doReconcile());
  }

  static async start(config: SyncCoordinatorConfig): Promise<SyncCoordinator> {
    mkdirSync(config.stateDir, { recursive: true, mode: cloudStateDirectoryMode(config.stateDir) });
    const stateDir = realpathSync(config.stateDir);
    const { folder, workspaceId: brainId, backupsRoot, logger } = config;
    if (backupsRoot === undefined) return await SyncCoordinator.startWith(config, stateDir);
    const source = {
      folder,
      stateDir,
      brainId,
      backupsRoot,
      whenUnusable: unusableRecordsPolicy(config),
      ...(logger === undefined ? {} : { logger }),
    };
    try {
      await recheckDamagedCustody(source);
      return await SyncCoordinator.startWith(config, stateDir);
    } catch (error) {
      const outcome = await preserveAfterStartFailure(error, source);
      if (outcome.kind === 'refused') throw outcome.error;
      return await SyncCoordinator.startWith(config, stateDir);
    }
  }

  private static async startWith(
    config: SyncCoordinatorConfig,
    stateDir: string,
  ): Promise<SyncCoordinator> {
    const custody = CustodyStore.open(join(stateDir, 'custody.db'));
    let gate: BindingSafetyGate;
    let coordinator: SyncCoordinator;
    try {
      custody.claimRecovery(config.workspaceId, stateDir);
      gate = BindingSafetyGate.load({
        store: custody.safetyFor(config.workspaceId),
        folder: config.folder,
        identity: {
          serverUrl: config.serverUrl,
          workspaceId: config.workspaceId,
          principalId: config.principal?.() ?? null,
        },
        logger: config.logger ?? createDaemonLogger('binding-safety'),
      });
      coordinator = new SyncCoordinator({ ...config, stateDir }, gate.rootPath, custody, gate);
    } catch (err) {
      try {
        custody.close();
      } catch (closeError) {
        createFolderFailureReporter(config.logger ?? createDaemonLogger('sync-coordinator'))(
          'cleanup-custody',
          closeError,
        );
      }
      throw err;
    }
    try {
      coordinator.#unsubscribeAuthFailure =
        config.transport?.onAuthFailure?.((err) => {
          coordinator.#emit({ kind: 'auth-error', message: err.message });
        }) ?? null;
      const session = coordinator.#folderSync.session;
      coordinator.#unsubscribeFolderSyncRefused =
        config.transport?.onFolderSyncRefused?.((notice) => session.folderSyncRefused(notice)) ??
        null;
      coordinator.#unsubscribeClientOutdated =
        config.transport?.onClientOutdated?.(() =>
          session.cloudRefused({ kind: 'client-outdated' }),
        ) ?? null;
      coordinator.#announceSafety();
      if (gate.holds().length > 0) coordinator.#fenceUnackedReplicas();
      const discovery = coordinator.#discoverLiveness({ provider: false }).then(
        () => null,
        (err: unknown) => err,
      );
      await coordinator.#git.start();
      if (!gate.rootHeld()) await coordinator.#startWatching();
      const discoveryError = await discovery;
      if (discoveryError !== null) throw discoveryError;
      coordinator.#stuck.hydrate();
      coordinator.#clearBrainStateFloorRows();
      if (!coordinator.#scopeUnavailable) await coordinator.#clearOffLaneStuck();
      await coordinator.#folderSync.session.start();
      await coordinator.#recoverLocalEffects();
      gate.finishChecking();
      if (gate.has('outcome-checking')) coordinator.#folderSync.session.reconnected();
      if (!coordinator.#holdClosed()) await coordinator.#activate();
      else coordinator.#holdAtStart();
      return coordinator;
    } catch (err) {
      await coordinator.stop().catch((stopErr: unknown) => {
        coordinator.#log.warn(
          { err: asError(stopErr) },
          'cleanup after a failed start also failed',
        );
      });
      throw err;
    }
  }

  async #startWatching(): Promise<void> {
    if (this.#stopRequested() || (this.#running !== null && !this.#watcherStale)) return;
    const previous = this.#running;
    this.#running = null;
    await previous?.stop();
    if (this.#stopRequested()) return;
    this.#watcherStale = false;
    this.#running = await runDaemon({
      folder: this.#boundFolder,
      serverUrl: this.#serverUrl,
      workspaceId: this.#workspaceId,
      stateDir: this.#config.stateDir,
      router: scopedRouter(this.#router, this.#scope),
      onBatch: (batch) => this.handleBatch(batch),
      readDocument: async (relPath) => {
        const admission = await this.#admitDocument(relPath);
        if (admission.kind !== 'admitted')
          return { target: { kind: 'undetermined', cause: new DocumentAdmissionRefused() } };
        return this.#readObserved(admission.path);
      },
      onAssetTouch: (relPaths, unlinked, signals) =>
        this.#onAssetPaths('watcher', relPaths, unlinked, signals),
      intake: {
        signal: (kind, relPath) => this.#watchSignal(kind, relPath),
        settle: (signals, verdict) => this.#settling.resolve(signals, verdict),
        overflow: () => this.#recoverLostWatcherEvents(),
      },
      onError: (err, context) => {
        const error = asError(err);
        this.#log.error({ context, err: error }, 'folder watch error absorbed');
        this.#emitError(error.message, null);
      },
      onFolderGone: () => this.#onFolderGone(),
      createDiscoveryRouter: () => this.#discovery().router,
      onEntryError: (error) => this.#folderDiagnostics('entry', error),
      createIgnored: () => {
        const snapshot = this.#scope.createDiscoverySnapshot();
        return (relPath, _absPath, isDirectory) => {
          if (posix.basename(relPath).toLowerCase() === '.git') this.#git.noteGitEntry(relPath);
          return (
            this.#scope.watcherExcluded(relPath) ||
            (isDirectory === true && snapshot.isDirExcluded(relPath))
          );
        };
      },
      onRescan: () => this.rescan(),
      ...(this.#config.holdbackMs !== undefined && { holdbackMs: this.#config.holdbackMs }),
      ...(this.#config.watchFolder === false && { watch: false }),
    });
  }

  #recoverLostWatcherEvents(): void {
    this.#settling.signal({ scope: 'binding' }, 'relevant');
    if (this.#lostEventsWalkQueued) return;
    this.#lostEventsWalkQueued = true;
    void this.#enqueue(async () => {
      this.#lostEventsWalkQueued = false;
      if (this.#stopRequested() || this.#holdClosed()) return;
      await this.#walk();
      if (this.#stopRequested()) return;
      this.#settling.signal({ scope: 'binding' }, 'relevant');
    }).catch((error: unknown) => {
      this.#log.error(
        { err: asError(error) },
        'walking the folder after the watcher lost events failed',
      );
    });
  }

  #onFolderGone(): void {
    this.#watcherStale = true;
    if (this.#stopRequested() || this.#gate.checkRoot() !== 'intact') return;
    this.#releaseRescan = this.#releaseRescan
      .then(() => this.#watchAgainIfRootIntact())
      .catch((err: unknown) => {
        const error = asError(err);
        this.#log.error({ err: error }, 'the folder watch could not start again');
        this.#emitError(error.message, null);
      });
  }

  async #watchAgainIfRootIntact(): Promise<void> {
    if (this.#stopRequested() || this.#gate.checkRoot() !== 'intact') return;
    await this.#startWatching();
  }

  #stepLifecycle(event: CoordinatorLifecycleEvent): CoordinatorLifecycleStep {
    const from = this.#lifecycle;
    const { step, next } = stepCoordinatorLifecycle(from, event);
    if (step.kind === 'refuse') this.#lifecycleLog.refused(event.kind, from.kind, step.refusal);
    if (step.kind !== 'move') return step;
    this.#lifecycle = next;
    this.#lifecycleLog.moved(event.kind, from.kind, next.kind);
    return step;
  }

  #stopRequested(): boolean {
    return coordinatorStopRequested(this.#lifecycle);
  }

  #inputsClosed(): boolean {
    return coordinatorInputsClosed(this.#lifecycle);
  }

  #activated(): boolean {
    return coordinatorActivated(this.#lifecycle);
  }

  async #activate(): Promise<void> {
    if (this.#activated() || this.#stopRequested() || this.#holdClosed()) return;
    const current = this.#lifecycle;
    if (current.kind === 'activating' || current.kind === 'activating-held') {
      await current.activation;
      return;
    }
    const { promise: activation, resolve, reject } = Promise.withResolvers<void>();
    this.#stepLifecycle({ kind: 'activation-started', activation });
    this.#activateOnce()
      .finally(() => this.#stepLifecycle({ kind: 'activation-ended' }))
      .then(resolve, reject);
    await activation;
  }

  async #activateOnce(): Promise<void> {
    if (this.#scopeUnavailable) {
      this.#scope = this.#buildScope();
    }
    await this.#clearOffLaneStuck();
    await this.#startWatching();
    await this.#staging.recoverLeftBehind();
    await Promise.all([
      this.#refreshUploadLimits(
        AbortSignal.timeout(this.#config.transport?.apiTimeoutMs ?? STARTUP_LIMITS_TIMEOUT_MS),
        STARTUP_LIMITS_TIMEOUT_MS,
      ),
      this.#discoverProvider(),
    ]);
    if (this.#documentRecoveryProvider.kind === 'supported')
      this.#stuck.rearmForBuild(this.#buildIdentity);
    await this.#refreshCloudListing(true);
    await this.#enqueue(() => this.#recover('before-inventory'));
    if (this.#stopRequested() || this.#holdClosed()) return;
    this.#settling.signal({ scope: 'binding' }, 'relevant');
    this.#announceStuck();
    this.#openChangeFeed();
    this.#initialScanDone = this.#settling
      .whenSettled()
      .then(() => this.#gate.markRescanned())
      .catch((err) => {
        if (isSafetyRefusal(err)) return;
        const error = asError(err);
        this.#log.error(
          { boundFolder: this.#boundFolder, err: error },
          'initial folder scan failed',
        );
        this.#emitError(error.message, null);
      })
      .finally(() => {
        this.#startServerSchedule();
      });
    this.#stepLifecycle({ kind: 'activated' });
  }

  #holdAtStart(): void {
    this.#log.warn(
      { holds: this.#gate.holds() },
      'folder sync started paused; nothing syncs until every hold is resolved',
    );
    this.#announceStuck();
    if (this.#stepLifecycle({ kind: 'held' }).kind === 'move') this.#runServerSchedule();
  }

  #announceStuck(): void {
    if (this.#stuckAnnounced) return;
    this.#stuckAnnounced = true;
    this.#stuck.announce();
  }

  #wireHeldConflicts(session: FolderSyncSession): void {
    const halt = this.#config.localEffectHaltAfter;
    const held = new HeldConflicts(
      {
        custody: this.#custody,
        workspaceId: this.#workspaceId,
        boundFolder: this.#boundFolder,
        gate: this.#gate,
        logger: this.#log,
        conflictSides: (conflictId) => this.#conflictSides(conflictId),
        conflictOpen: (conflictId) => this.#stuck.byPath(conflictId)?.reason === 'conflict',
        reviewCommandRunning: () => this.#settling.reviewCommandRunning(),
        readCloudDoc: (documentPath, relPath) => this.#reader.fetchServerDoc(documentPath, relPath),
        freeCopyPath: async (relPath) => {
          const candidate = await this.#collision.freeSuffixedRelPath(relPath);
          const admission = await this.#admitDocument(candidate);
          return admission.kind === 'admitted' ? admission.path : null;
        },
        preserveDisplaced: async (key, relPath, bytes) => {
          this.#custody.captureFile(key, relPath, bytes, 'conflict-choice');
          await this.#trash.preserveBytes(
            relPath,
            `resolve/${trashStamp()}/${crypto.randomUUID()}`,
            bytes,
          );
        },
        retirePublication: (record, grant) => this.#retireReviewedPublication(record, grant),
        noteOwnLanding: (relPath) => this.#noteOwnLanding(relPath),
        noteOwnRemoval: (relPath) => this.#noteOwnRemoval(relPath),
        noteOwnDirectory: (absDir) => this.#noteOwnDirectory(absDir),
        dropBinding: (docId) => {
          this.#dropBinding(docId);
        },
        nextSeq: (key) => this.#nextSeq(key),
        retireOutgoing: (key) => {
          this.#cancelPublicationAbsence(key);
          this.#unacked.acknowledge(key.docId);
        },
        resolved: (docId) => {
          this.#custody.clearConflicts({ workspaceId: this.#workspaceId, docId });
          this.#markedThisTurn.delete(docId);
          this.#clearIfSettled(docId, 'resolve');
        },
        cloudMovedSince: (documentPath, sinceMs) =>
          (this.#cloudMoves.get(pathFold(documentPath)) ?? 0) > sinceMs,
        remoteApplied: (reviewId, kind, path) =>
          session.journal
            .batches()
            .some(
              (batch) =>
                batch.origin === 'approved' &&
                batch.reviewId === reviewId &&
                batch.operations.some(
                  (op) =>
                    op.kind === kind &&
                    op.remote === 'applied' &&
                    targetPath(op.operation) === path,
                ),
            ),
        remoteWrote: (reviewId, path, digest) => {
          const writes = session.journal
            .batches()
            .filter((batch) => batch.origin === 'approved' && batch.reviewId === reviewId)
            .flatMap((batch) => batch.operations)
            .filter(
              (op) =>
                'content' in op.operation &&
                op.operation.content.digest === `sha256:${digest}` &&
                targetPath(op.operation) === path,
            );
          if (writes.some((op) => op.remote === 'applied')) return true;
          if (writes.some((op) => op.remote === 'sent')) throw new FolderSyncOutcomeUnknownError();
          return false;
        },
        ...(halt === undefined ? {} : { haltAfter: halt }),
      },
      session,
    );
    this.#heldConflicts = held;
    this.#itemReader = new ReviewItemReader({
      session,
      boundFolder: this.#boundFolder,
      assertAdmitted: (relPath) => this.#assertFolderPathAdmitted(relPath),
      sources: (snapshot) => held.sources(snapshot),
      manualFor: (conflictId) => held.manualFor(conflictId),
    });
  }

  async #conflictSides(
    conflictId: string,
  ): Promise<
    | (ConflictSides & { accountedDisk: FoundDoc | null; retainedLocal: string | null })
    | 'failed'
    | null
  > {
    const entry = this.#stuck.byPath(conflictId);
    if (entry === null || entry.reason !== 'conflict') return null;
    const admission = await this.#admitDocument(entry.relPath);
    if (admission.kind !== 'admitted') return null;
    const key: DocKey = { workspaceId: this.#workspaceId, docId: entry.docId };
    const latest = this.#custody.readConflicts(key).at(-1);
    if (latest === undefined) return null;
    const accountedDisk = await this.#readLocal(admission.path);
    const retainedLocal = this.#retainedLocal(key, accountedDisk);
    const cloud = await this.#readCloud(entry.documentPath, entry.relPath);
    if (cloud.kind === 'failed') return 'failed';
    const snapshot = conflictSnapshot(entry, latest, retainedLocal, cloud);
    return {
      docId: entry.docId,
      documentPath: entry.documentPath,
      relPath: entry.relPath,
      revision: conflictRevision(entry, snapshot),
      ours: snapshot.ours,
      oursPresent: retainedLocal !== null,
      theirs: snapshot.theirs,
      theirsPresent: cloud.kind === 'text',
      accountedDisk,
      retainedLocal,
    };
  }

  async #retireReviewedPublication(
    record: StagedChoiceRecord,
    grant: SafetyGrant,
  ): Promise<ReviewStaleness | null> {
    const key = { workspaceId: this.#workspaceId, docId: record.docId };
    const publication = this.#custody.readPublication(key);
    if (publication === null) return null;
    const subject = record.relPath;
    if (publication.relPath !== subject) return { code: 'staged-choice-changed', subject };
    const sides = await this.#conflictSides(record.conflictId).catch((error: unknown) => {
      if (error instanceof ReadEscapeError) return 'refused' as const;
      throw error;
    });
    if (sides === 'refused') return { code: 'local-path-refused', subject };
    if (sides === 'failed') return { code: 'cloud-unobserved', subject };
    if (sides === null || sides.docId !== record.docId || sides.relPath !== subject)
      return { code: 'staged-choice-changed', subject };
    const { accountedDisk } = sides;
    if (
      record.local.kind === 'present'
        ? accountedDisk === null || sha256Bytes(accountedDisk.bytes) !== record.local.digest
        : accountedDisk !== null
    )
      return { code: 'local-changed', subject };
    const cloudDigest = sides.theirsPresent ? sha256Bytes(encoder.encode(sides.theirs)) : null;
    if (cloudDigest !== record.cloudDigest) return { code: 'cloud-version-changed', subject };
    if (sides.revision !== record.conflictRevision)
      return { code: 'staged-choice-changed', subject };
    let held: HeldPublication | null;
    try {
      held = await this.#preserveResolutionVersions({
        key,
        relPath: subject,
        strategy: record.strategy,
        publication,
        sides,
        accountedDisk,
        retainedLocal: sides.retainedLocal,
        grant,
      });
    } catch (error) {
      if (
        error instanceof WriteEscapeError ||
        error instanceof ReadEscapeError ||
        error instanceof SymlinkCycleError ||
        (error instanceof PublicationFileError && error.kind === 'not-regular-file')
      )
        return { code: 'local-path-refused', subject };
      throw error;
    }
    return held === null ? null : { code: 'local-changed', subject };
  }

  async #reviewPresence(relPath: string): Promise<LocalPresence | null> {
    const admission = await this.#admitDocument(relPath);
    if (admission.kind !== 'admitted') return null;
    const local = await resolveDocTarget(this.#boundFolder, admission.path, undefined, () =>
      this.#assertDocumentAdmitted(admission.path),
    );
    if (local.kind === 'found') return { kind: 'present', digest: sha256Bytes(local.bytes) };
    absentOrThrow(admission.path, local);
    return { kind: 'absent' };
  }

  async #recoverLocalEffects(): Promise<void> {
    const held = this.#heldConflicts;
    if (held === null) return;
    try {
      const { interrupted, deferred } = await held.recover();
      const pending = deferred[0];
      if (pending !== undefined) {
        const detail = { cause: pending.cause, reviewId: pending.reviewId, path: pending.path };
        if (this.#gate.has('batch-interrupted')) this.#gate.reviseHold('batch-interrupted', detail);
        else this.#gate.raise('batch-interrupted', detail);
      } else if (
        this.#gate
          .causes('batch-interrupted')
          .some((hold) => cloudFolderRecoveryCause(hold) !== null)
      )
        this.#gate.reviseHold('batch-interrupted', { cause: 'local-effects' });
      for (const reviewId of interrupted) {
        this.#log.warn(
          { reviewId },
          'a reviewed local change did not finish before folder sync stopped; the review must be refreshed',
        );
        if (!this.#gate.has('batch-interrupted'))
          this.#gate.raise('batch-interrupted', { cause: 'local-effects' });
      }
    } catch (error) {
      this.#log.error({ err: asError(error) }, 'reviewed local changes could not be recovered');
      return;
    }
    this.#completeRecoveredReview(this.#settling.currentReview?.reviewId ?? null);
  }

  #completeRecoveredReview(reviewId: string | null): void {
    const current = this.#settling.currentReview;
    if (current === null || reviewId === null || current.reviewId !== reviewId) return;
    const steps = this.#heldConflicts?.stepsFor(reviewId) ?? [];
    const batches = this.#folderSync.session.journal
      .batches()
      .filter((batch) => batch.origin === 'approved' && batch.reviewId === reviewId);
    if (steps.length === 0 && batches.length === 0) return;
    if (steps.some((step) => step.phase !== 'done')) return;
    if (
      batches.some(
        (batch) =>
          batch.state !== 'acknowledged' ||
          batch.operations.some((op) => op.remote !== 'applied' || op.localPhase === 'pending'),
      )
    )
      return;
    this.#settling.completeApplied(reviewId);
  }

  #emitSafety(status: SafetyStatus = this.#gate.status): void {
    this.#emit({
      kind: 'safety',
      clientOutdated: this.#folderSync.session.clientOutdated,
      ...safetyStatusWith(status, this.#settling),
      ...this.#outcomeFields(),
    });
  }

  #announceSafety(): void {
    this.#emitSafety();
    if (this.#gate.rootHeld()) this.#reportFolderGone();
  }

  #reportFolderGone(): void {
    this.#log.error(
      { boundFolder: this.#boundFolder },
      'bound folder is gone or replaced; dropping filesystem work instead of propagating it',
    );
    this.#emitError(FOLDER_MISSING, null);
  }

  #onSafetyChange(status: SafetyStatus, previous: SafetyStatus): void {
    recordHoldTransitions(previous.holds, status.holds);
    this.#emitSafety(status);
    this.#settling.notifyIdle();
    const before = new Set(previous.holds.map((hold) => hold.kind));
    const appeared = status.holds.filter((hold) => !before.has(hold.kind));
    if (appeared.length === 0) return;
    this.#awaitingMoves = { folders: this.#awaitingMoves.folders, movesOut: new Map() };
    this.#fenceUnackedReplicas();
    const rootWasHeld = previous.holds.some((hold) => ROOT_HOLD_KINDS.has(hold.kind));
    if (!rootWasHeld && appeared.some((hold) => ROOT_HOLD_KINDS.has(hold.kind))) {
      this.#watcherStale = true;
      this.#reportFolderGone();
    }
    this.#cancelHeldTransport();
  }

  #cancelHeldTransport(): void {
    this.#assets.cancelForHold();
    for (const binding of this.#bindings.values()) {
      if (binding.conn.hasUnsyncedChanges) this.#dropBinding(binding.docId);
    }
    this.#dropServerChanges();
  }

  #onSafetyRelease(): void {
    if (this.#stopRequested()) return;
    this.#settling.signal({ scope: 'binding' }, 'relevant');
    this.#releaseRescan = this.#releaseRescan
      .then(() => context.with(ROOT_CONTEXT, () => this.#rescanAfterRelease()))
      .catch((err: unknown) => {
        if (isSafetyRefusal(err)) return;
        const error = asError(err);
        this.#log.error({ err: error }, 'the rescan after folder sync resumed failed');
        this.#emitError(error.message, null);
      });
  }

  async #rescanAfterRelease(): Promise<void> {
    if (this.#stopRequested() || this.#holdClosed()) return;
    await this.#git.revalidate();
    if (this.#stopRequested() || this.#holdClosed()) return;
    if (!this.#activated()) {
      await this.#activate();
      await this.#initialScanDone;
    } else {
      if (this.#scopeUnavailable) this.#scope = this.#buildScope();
      await this.#startWatching();
      this.#settling.signal({ scope: 'binding' }, 'relevant');
      await this.#enqueue(() => this.#recover());
      void this.#refreshUploadLimits();
      await this.#settling.whenSettled();
    }
    this.#lastInventoryMs = 0;
    await this.#enqueue(() => this.#doReconcile());
    this.#gate.markRescanned();
  }

  get releaseSettled(): Promise<void> {
    return this.#releaseRescan;
  }

  get initialScanSettled(): Promise<void> {
    return this.#initialScanDone;
  }

  get documentRecoveryProvider(): DocumentRecoveryProvider {
    return this.#documentRecoveryProvider;
  }

  async bindExisting(documentPath: string, relPath: string): Promise<void> {
    return this.#enqueue(() => this.#bindExisting(documentPath, relPath));
  }

  handleBatch(batch: readonly FolderEvent[]): Promise<void> {
    if (this.#inputsClosed()) return Promise.resolve();
    for (const event of batch) {
      if (event.kind === 'unlink') this.#routeTally.unlinked(event.relPath);
      if (event.kind === 'unlinkDir') this.#routeTally.unlinkedDir(event.relPath);
    }
    const synthetic = new Map<FolderEvent, WatcherSignal>();
    for (const event of batch) {
      if (
        event.signals !== undefined &&
        (event.kind === 'add' || event.kind === 'change') &&
        event.observation?.accounted === true &&
        event.observation.local.text === event.content
      )
        this.#settling.resolve(event.signals, 'echo', event.relPath);
      if (event.signals !== undefined) continue;
      synthetic.set(event, this.#watchSignal(event.kind, event.relPath));
    }
    const intake = this.#enqueue(() => this.#intakeBatch(batch, synthetic));
    return synthetic.size === 0 ? intake : intake.then(() => this.#settling.whenSettled());
  }

  get settled(): Promise<void> {
    return this.#settling.whenSettled();
  }

  settlingDetail(): SettlingDetail {
    return this.#settling.detail();
  }

  reviewStatus(expect: ReviewExpectation): Promise<ReviewStatusResult> {
    return this.#settling.reviewStatus(expect);
  }

  reviewPage(request: ReviewPageRequest): ReviewPageResult {
    return this.#settling.reviewPage(request);
  }

  reviewRefresh(expect: ReviewExpectation): Promise<ReviewCommandResult> {
    return this.#settling.reviewRefresh(expect);
  }

  reviewKeepPaused(expect: ReviewExpectation): ReviewKeepPausedResult {
    return this.#settling.reviewKeepPaused(expect);
  }

  reviewResume(expect: ReviewRevisionExpectation): Promise<ReviewCommandResult> {
    return this.#settling.reviewResume(expect);
  }

  reviewApprove(expect: ReviewRevisionExpectation): Promise<ReviewCommandResult> {
    return this.#settling.reviewApprove(expect);
  }

  reviewReject(expect: ReviewRevisionExpectation): Promise<ReviewCommandResult> {
    return this.#settling.reviewReject(expect);
  }

  reconcileServerIndex(): Promise<void> {
    return this.#enqueue(async () => {
      if (
        !this.#stopRequested() &&
        this.#gate.has('batch-interrupted') &&
        this.#gate.checkRoot() === 'intact'
      )
        await this.#settling.recoverReviewedChanges(() => this.#recoverLocalEffects());
      await this.#doReconcile();
    });
  }

  get hasPendingAdmissionRetention(): boolean {
    for (const { conn } of this.#bindings.values()) {
      if (conn.admissionRefusal !== null && !this.#retainedAdmissionReplicas.has(conn)) return true;
    }
    return false;
  }

  stop(): Promise<void> {
    const current = this.#lifecycle;
    if (current.kind === 'stopping' || current.kind === 'draining') return current.done;
    if (current.kind === 'stopped') return Promise.resolve();
    const { promise: done, resolve, reject } = Promise.withResolvers<void>();
    this.#stepLifecycle({ kind: 'stop-requested', done });
    this.#stop().then(
      () => {
        try {
          this.#stepLifecycle({ kind: 'stop-finished' });
        } catch (bookkeeping) {
          reject(bookkeeping);
          return;
        }
        resolve();
      },
      (error: unknown) => {
        reject(error);
        try {
          this.#stopFailed(error);
        } catch (bookkeeping) {
          this.#reportStopBookkeepingFailure(bookkeeping);
        }
      },
    );
    return done;
  }

  #reportStopBookkeepingFailure(bookkeeping: unknown): void {
    try {
      this.#log.error(
        { err: asError(bookkeeping) },
        'folder sync could not record why its stop failed',
      );
    } catch {
      return;
    }
  }

  #stopFailed(error: unknown): void {
    if (error instanceof AdmissionReplicaRetentionError) {
      const pending = this.#pendingDisable;
      this.#pendingDisable = null;
      if (pending !== null && this.#gate.causes('binding-disabled').includes(pending)) {
        try {
          if (!this.#gate.clearCause('binding-disabled', pending.detail))
            this.#folderDiagnostics(
              'retention-status',
              new Error('the pending turn-off hold could not be rolled back'),
            );
        } catch (rollbackError) {
          this.#folderDiagnostics('retention-status', rollbackError);
        }
      }
    }
    this.#stepLifecycle({
      kind: error instanceof AdmissionReplicaRetentionError ? 'stop-refused' : 'stop-failed',
    });
  }

  async #stop(): Promise<void> {
    const failures: unknown[] = [];
    const finish = async (step: FolderCleanupStep, operation: () => unknown): Promise<void> => {
      try {
        await operation();
      } catch (error) {
        failures.push(error);
        this.#folderDiagnostics(`cleanup-${step}`, error);
      }
    };
    this.#unregisterSafetyTelemetry?.();
    this.#unregisterSafetyTelemetry = null;
    this.#settling.dispose();
    this.#git.stop();
    if (this.hasPendingAdmissionRetention) this.#notifyAdmissionRetentionPending();
    this.#clearReconcileTimer();
    this.#clearMaintenanceTimer();
    if (this.#fenceRetryTimer !== null) clearTimeout(this.#fenceRetryTimer);
    this.#fenceRetryTimer = null;
    for (const timer of this.#replaceRechecks) this.#replaceTimers.clear(timer);
    this.#replaceRechecks.clear();
    await finish('change-feed', () => this.#changeFeed?.stop());
    this.#changeFeed = null;
    await finish('liveness', () => this.#unsubscribeLiveness?.());
    this.#unsubscribeLiveness = null;
    await finish('auth', () => this.#unsubscribeAuthFailure?.());
    this.#unsubscribeAuthFailure = null;
    this.#unsubscribeFolderSyncRefused?.();
    this.#unsubscribeFolderSyncRefused = null;
    this.#unsubscribeClientOutdated?.();
    this.#unsubscribeClientOutdated = null;
    const watcherClosed = finish('watcher', () => this.#running?.stopWatching());
    this.#folderSync.session.endWaits();
    this.#dropServerChanges();
    this.#stepLifecycle({ kind: 'inputs-closed' });
    const rejoinHeld = this.#config.transport?.releaseHeld?.();
    await finish('scan', () => this.#initialScanDone);
    await finish('release-rescan', () => this.#releaseRescan);
    await finish('assets', () => this.#assets.stop());
    await watcherClosed;
    await finish('queue', () => this.#tail);
    await finish('folder-sync-session', () => this.#folderSync.session.stop());
    this.#retainFencedReplicasForShutdown();
    await finish('bindings', () => this.#teardownBindings());
    await finish('gate', () => this.#gate.dispose());
    await finish('custody', () => this.#custody.close());
    await finish('daemon', () => this.#running?.stop());
    rejoinHeld?.();
    if (failures.length === 1) throw failures[0];
    if (failures.length > 1) throw new AggregateError(failures, 'Folder sync cleanup failed');
  }

  #openChangeFeed(): void {
    if (!this.#changeDriven || !this.#syncsDocuments || this.#changeFeed !== null) return;
    this.#changeFeed = openServerChangeFeed({
      liveness: this.#liveness,
      serverUrl: this.#serverUrl,
      ...(this.#config.transport === undefined ? {} : { transport: this.#config.transport }),
      onChange: (reason, docs) => {
        if (reason === 'server-restarted') {
          this.#recoverySignalled();
          if (!this.#stopRequested()) this.#folderSync.session.reconnected();
        }
        if (reason === 'server-restarted' || !this.#livenessSettled) this.#rediscoverLiveness();
        if (reason === 'server-restarted' || reason === 'subscribed')
          void this.#refreshUploadLimits();
        if (reason === 'content-changed' && docs !== undefined) {
          const bound = new Set<string>();
          for (const binding of this.#bindings.values()) bound.add(binding.documentPath);
          const unbound = docs.filter((name) => !bound.has(name));
          if (unbound.length === 0) return;
          for (const name of unbound) this.#signalledDocs.add(name);
        }
        this.#log.debug({ reason }, 'the cloud signalled a change; reconciling');
        this.#requestReconcile();
      },
      onLiveChange: (live) => {
        this.#log.debug({ live }, 'the cloud change feed went live or dropped');
        if (!live) this.#tightenSafetyPoll('feed-down');
      },
    });
    this.#unsubscribeLiveness = this.#liveness.onEnabledChange(() => {
      const enabled = this.#liveness.enabled;
      this.#log.debug({ enabled }, 'collaboration ping liveness changed');
      if (!enabled) this.#tightenSafetyPoll('ping-off');
    });
  }

  #discoverLiveness({ provider = true } = {}): Promise<void> {
    if (this.#livenessDiscovery !== null) return this.#livenessDiscovery;
    if (!this.#serverBackoff.admit()) return Promise.resolve();
    this.#livenessDiscovery = Promise.all([
      discoverDaemonLiveness(this.#liveness, this.#serverUrl, this.#config.transport),
      provider ? this.#discoverProvider() : undefined,
    ])
      .then(([settled]) => {
        this.#livenessSettled = settled;
      })
      .finally(() => {
        this.#livenessDiscovery = null;
      });
    return this.#livenessDiscovery;
  }

  async #discoverProvider(): Promise<void> {
    let provider: DocumentRecoveryProvider;
    try {
      provider = await discoverDocumentRecoveryProvider(this.#serverUrl, this.#config.transport);
    } catch (error) {
      this.#serverBackoff.failed();
      throw error;
    }
    if (provider.kind === 'unknown') this.#serverBackoff.failed();
    else {
      this.#serverBackoff.succeeded();
      if (this.#limitsRefreshOwed) void this.#refreshUploadLimits();
    }
    const regained =
      this.#activated() &&
      this.#announcedRecoveryCapability === 'unknown' &&
      provider.kind !== 'unknown';
    this.#documentRecoveryProvider = provider;
    if (regained) {
      this.#inventoryCarried.clear();
      this.#lastInventoryMs = 0;
      this.#requestReconcile();
    }
    if (provider.kind !== this.#announcedRecoveryCapability) {
      this.#announcedRecoveryCapability = provider.kind;
      this.#emit({ kind: 'recovery-capability', capability: provider.kind });
      if (provider.kind === 'unknown') {
        this.#log.warn(
          { reason: provider.reason },
          'the server document identity capability is unknown',
        );
        this.#emitError(
          'Folder sync is holding new changes until it can check the Cloud server again.',
          null,
        );
      }
    }
  }

  #recoverySignalled(): void {
    this.#listingBackoff.recoverySignalled();
    if (this.#serverBackoff.recoverySignalled()) this.#rediscoverLiveness();
  }

  #rediscoverLiveness(): void {
    if (this.#stopRequested()) return;
    this.#documentRecoveryProvider = { kind: 'unknown', reason: 'unavailable' };
    this.#discoverLiveness().catch((err: unknown) => {
      this.#log.debug({ err: asError(err) }, 'collaboration liveness rediscovery failed');
    });
  }

  #refreshUploadLimits(deadline?: AbortSignal, sendTimeoutMs?: number): Promise<void> {
    if (this.#stopRequested() || this.#holdClosed()) return Promise.resolve();
    if (this.#serverBackoff.remainingMs > 0 || this.#listingBackoff.remainingMs > 0) {
      this.#limitsRefreshOwed = true;
      return Promise.resolve();
    }
    this.#limitsRefreshOwed = false;
    return this.#assets
      .refreshLimits(
        deadline,
        (answer) => {
          if (answer === 'answered') {
            this.#serverBackoff.succeeded();
            return;
          }
          this.#limitsRefreshOwed = true;
          this.#serverBackoff.failedUnadmitted();
        },
        sendTimeoutMs,
      )
      .catch((err: unknown) => {
        this.#limitsRefreshOwed = true;
        this.#log.error({ err: asError(err) }, 'upload limits refresh failed');
      });
  }

  #startServerSchedule(): void {
    if (this.#stepLifecycle({ kind: 'schedule-started' }).kind !== 'move') return;
    this.#runServerSchedule();
  }

  #runServerSchedule(): void {
    this.#scheduleMaintenance();
    if (!this.#changeDriven) {
      this.#scheduleReconcile();
      return;
    }
    this.#scheduleReconcile(0);
  }

  #requestReconcile(): void {
    if (this.#stopRequested()) return;
    const now = Date.now();
    this.#signalSince ??= now;
    this.#reconcileWanted = true;
    if (!this.#reconcileArmed || this.#reconcileRunning) return;
    const due = Math.min(
      now + SERVER_SIGNAL_SETTLE_MS,
      this.#signalSince + SERVER_SIGNAL_MAX_WAIT_MS,
    );
    this.#scheduleReconcile(Math.max(0, due - now));
  }

  #safetyPollState() {
    return {
      baseMs: this.#reconcileIntervalMs,
      liveMs: this.#liveReconcileIntervalMs,
      feedLive: this.#changeFeed?.live ?? false,
      pingLiveness: this.#liveness.enabled,
      listFailures: this.#listingBackoff.failures,
      ladder: DEFAULT_RETRY_BACKOFF_MS,
    };
  }

  #nextReconcileDelay(): number {
    if (this.#reconcileWanted) return SERVER_SIGNAL_SETTLE_MS;
    if (!this.#changeDriven) return this.#reconcileIntervalMs;
    const state = this.#safetyPollState();
    const baseMs = safetyPollBase(state);
    if (baseMs !== this.#safetyPollBaseMs) {
      this.#safetyPollBaseMs = baseMs;
      const { feedLive, pingLiveness, listFailures } = state;
      this.#log.debug(
        { baseMs, feedLive, pingLiveness, listFailures },
        'the safety reconcile cadence changed',
      );
    }
    return jittered(baseMs);
  }

  #tightenSafetyPoll(cause: 'feed-down' | 'ping-off'): void {
    if (!this.#changeDriven || this.#stopRequested() || this.#reconcileRunning) return;
    if (this.#reconcileDueAt === null) return;
    const delayMs = jittered(this.#reconcileIntervalMs);
    if (this.#reconcileDueAt - Date.now() <= delayMs) return;
    this.#log.debug({ cause, delayMs }, 'pulled the safety reconcile forward');
    this.#scheduleReconcile(delayMs);
  }

  #scheduleReconcile(delayMs: number = this.#nextReconcileDelay()): void {
    if (this.#stopRequested()) return;
    this.#reconcileArmed = true;
    this.#clearReconcileTimer();
    this.#reconcileDueAt = Date.now() + delayMs;
    this.#reconcileTimer = setTimeout(() => {
      this.#reconcileTimer = null;
      this.#reconcileDueAt = null;
      this.#reconcileWanted = false;
      this.#signalSince = null;
      this.#reconcileRunning = true;
      void context
        .with(ROOT_CONTEXT, () => this.reconcileServerIndex())
        .catch((err) => {
          if (isSafetyRefusal(err)) return;
          const error = asError(err);
          this.#log.error({ err: error }, 'periodic server reconcile failed');
          this.#emitError(error.message, null);
        })
        .finally(() => {
          this.#reconcileRunning = false;
          this.#scheduleReconcile();
        });
    }, delayMs);
  }

  #clearReconcileTimer(): void {
    this.#reconcileDueAt = null;
    if (this.#reconcileTimer !== null) {
      clearTimeout(this.#reconcileTimer);
      this.#reconcileTimer = null;
    }
  }

  #scheduleMaintenance(): void {
    if (this.#stopRequested() || this.#maintenanceTimer !== null) return;
    const pendingRetention = this.hasPendingAdmissionRetention;
    if (
      !pendingRetention &&
      !this.#pendingPolicyRescan &&
      this.#pendingPolicyPaths.size === 0 &&
      !this.#stuck.hasScheduledRetry() &&
      (!this.#changeDriven || this.#reconcileIntervalMs <= DEFAULT_MAINTENANCE_INTERVAL_MS)
    )
      return;
    this.#maintenanceTimer = setTimeout(() => {
      this.#maintenanceTimer = null;
      void context
        .with(ROOT_CONTEXT, () => this.#enqueue(() => this.#maintenance()))
        .catch((err) => {
          this.#log.error({ err: asError(err) }, 'the sync maintenance tick failed');
        })
        .finally(() => this.#scheduleMaintenance());
    }, DEFAULT_MAINTENANCE_INTERVAL_MS);
  }

  #scheduleReplaceRecheck(absPath: string): void {
    if (this.#stopRequested()) return;
    const timer = this.#replaceTimers.set(() => {
      this.#replaceRechecks.delete(timer);
      void context
        .with(ROOT_CONTEXT, () => this.#enqueue(() => this.#recheckReplaced(absPath)))
        .catch((err) => {
          this.#log.error({ err: asError(err) }, 'rechecking a replaced file failed');
        });
    }, REPLACE_WATCH_GAP_MS);
    this.#replaceRechecks.add(timer);
  }

  async #recheckReplaced(absPath: string): Promise<void> {
    const relPath = toPosix(relative(this.#boundFolder, absPath));
    if (this.#reviewedDocumentUnchanged(relPath, 'replacement-recheck')) return;
    const admission = await this.#admitDocument(relPath);
    if (admission.kind !== 'admitted') return;
    const token = this.#intakeSignal('change', relPath);
    const signals = token === null ? [] : [token];
    const { target: local, observation } = await this.#readObserved(admission.path);
    if (local.kind !== 'found') {
      this.#settling.resolve(signals, 'relevant', relPath);
      return;
    }
    await this.#intakeBatch(
      [
        {
          kind: 'change',
          relPath,
          absPath: local.absPath,
          content: local.text,
          ...(observation === undefined ? {} : { observation }),
          signals,
        },
      ],
      new Map(),
    );
  }

  #clearMaintenanceTimer(): void {
    if (this.#maintenanceTimer !== null) {
      clearTimeout(this.#maintenanceTimer);
      this.#maintenanceTimer = null;
    }
  }

  async #recover(pass: RecoveryPass = 'all'): Promise<void> {
    if (
      this.#stopRequested() ||
      this.#deferWhileHeld(pass === 'publications' ? 'publication-recovery' : 'recovery')
    )
      return;
    await this.#settleFencedReplicas();
    for (const { key, record } of this.#custody.listPublications(this.#workspaceId)) {
      this.#markedThisTurn.clear();
      try {
        await this.#settlePendingPublication(key);
      } catch (err) {
        await this.#recordOriginalFailure(
          { docId: key.docId, documentPath: record.relPath, relPath: record.relPath },
          err,
          'recover-bind',
        );
      }
    }
    const unfinishedOriginals = new Set(
      this.#custody
        .unsettledRecoveryOperations(this.#workspaceId)
        .filter((receipt) => receipt.completedAtMs === null)
        .map((receipt) => receipt.docId),
    );
    for (const key of this.#custody.listPublicationAbsenceKeys(this.#workspaceId)) {
      if (!unfinishedOriginals.has(key.docId)) continue;
      try {
        if (this.#custody.readPublication(key) !== null) continue;
        const absence = this.#custody.readPublicationAbsence(key);
        if (absence !== null) await this.#finishPublicationOriginal(key, absence.publicationId);
      } catch (error) {
        await this.#recordOriginalFailure(this.#targetForDocId(key.docId), error, 'recover-bind');
      }
    }
    for (const receipt of this.#custody.unsettledRecoveryOperations(this.#workspaceId)) {
      if (receipt.completedAtMs === null && this.#custody.readPublication(receipt) !== null)
        continue;
      if (this.#originalOperations.get(receipt.docId)?.receipt.operationId === receipt.operationId)
        continue;
      const target = this.#targetForDocId(receipt.docId);
      const creationPath = this.#custody.originalCreationPath(receipt.operationId);
      const episode = this.#custody.readRecoveryEpisodeById(receipt.incidentId);
      let uncertain = episode?.outcome === 'identity-uncertain';
      const identity = this.#savedCloudIdentity(receipt);
      if (
        uncertain &&
        identity !== null &&
        receipt.completedAtMs === null &&
        this.#custody.readConflicts(receipt).length === 0 &&
        this.#custody.readMapping(receipt) !== null
      ) {
        try {
          if (
            (await this.#remoteCloudIdentity(
              this.#serverPathOf(target.documentPath, target.relPath),
            )) === identity
          ) {
            this.#custody.recordOriginalCreationResult(receipt.operationId, {
              kind: 'bound',
              cloudIdentity: identity,
            });
            uncertain = false;
          }
        } catch (error) {
          this.#log.warn(
            { err: asError(error), documentPath: target.documentPath },
            'interrupted creation identity remains unconfirmed',
          );
        }
      }
      const incident = this.#stuck.get(receipt.docId);
      if (!uncertain && incident !== null && retriesUntilResolved(incident)) {
        this.#markStuck({
          ...remarkOf(incident, receipt.origin),
          originalOperationId: receipt.operationId,
        });
        continue;
      }
      this.#stuck.mark({
        docId: receipt.docId,
        relPath: creationPath ?? target.relPath,
        reason: 'internal',
        owner: 'system',
        detail: uncertain
          ? 'Cloud creation was interrupted before its identity could be confirmed. Local work is retained for comparison.'
          : 'The previous sync operation was interrupted.',
        originalOperationId: receipt.operationId,
        trigger: receipt.origin,
      });
    }
    await this.#servicePublicationAbsences((key) => !this.#stuck.hasEntryNotDue(key.docId));
    if (pass !== 'all') {
      if (pass === 'before-inventory') this.#recoveryOwed = true;
      return;
    }
    const unsent = new Set(this.#unacked.unfenced());
    const mappings: (DocMapping & { docId: string; relPath: AdmittedDocumentPath })[] = [];
    for (const mapping of this.#custody.allMappings(this.#workspaceId)) {
      if (!this.#hasRecoveryWork(mapping, unsent)) continue;
      try {
        const admitted = await this.#admitTarget(mapping);
        if (
          admitted !== null &&
          (await this.#publicationAdmitted({
            workspaceId: this.#workspaceId,
            docId: mapping.docId,
          }))
        )
          mappings.push(admitted);
      } catch (error) {
        this.#failOp(
          {
            docId: mapping.docId,
            documentPath: mapping.relPath,
            relPath: mapping.relPath,
          },
          error,
          'recover-bind',
        );
      }
    }
    if (mappings.length === 0) return;
    countRecoveryReplay();
    const pushing = mappings.filter(({ docId }) => unsent.has(docId));
    const replay = [
      ...pushing,
      ...mappings
        .filter(({ docId }) => !unsent.has(docId))
        .slice(0, Math.max(0, this.#maxResidentBindings - pushing.length)),
    ];
    return this.#recoverInBatches(replay, 0);
  }

  async #recoverInBatches(
    replay: readonly (DocMapping & { docId: string; relPath: AdmittedDocumentPath })[],
    offset: number,
  ): Promise<void> {
    if (this.#inputsClosed()) return;
    const batch = replay
      .slice(offset, offset + this.#maxResidentBindings)
      .filter(
        (mapping) =>
          offset === 0 ||
          (!this.#bindings.has(mapping.docId) &&
            this.#custody.readMapping({ workspaceId: this.#workspaceId, docId: mapping.docId })
              ?.relPath === mapping.relPath),
      );
    const next = offset + this.#maxResidentBindings;
    const last = next >= replay.length;
    const finished = await withSpan(
      'daemon.recover',
      { attributes: { 'recover.mappings': replay.length } },
      () => this.#recoverMappings(batch, { offset, total: replay.length, last }),
    );
    if (!finished || last) return;
    void this.#enqueue(() => this.#recoverInBatches(replay, next)).catch((error: unknown) => {
      this.#log.error({ err: asError(error) }, 'a later batch of startup recovery failed');
    });
  }

  #hasRecoveryWork(mapping: DocMappingWithId, unsent: ReadonlySet<string>): boolean {
    if (this.#bindings.has(mapping.docId)) return false;
    return (
      unsent.has(mapping.docId) ||
      this.#stuck.get(mapping.docId) !== null ||
      !hintsMatch(mapping, this.#hints(mapping.relPath))
    );
  }

  #fenceUnackedReplicas(): void {
    if (this.#fencing || this.#stopRequested()) return;
    this.#fencing = true;
    try {
      const fenced = fenceUnackedReplicas(
        this.#workspaceId,
        this.#custody,
        this.#unacked,
        this.#gate,
        this.#log,
      );
      if (fenced) {
        this.#fenceRetryMs = 1_000;
        if (this.#fenceRetryTimer !== null) clearTimeout(this.#fenceRetryTimer);
        this.#fenceRetryTimer = null;
      } else if (this.#fenceRetryTimer === null) {
        this.#fenceRetryTimer = setTimeout(() => {
          this.#fenceRetryTimer = null;
          this.#fenceUnackedReplicas();
        }, this.#fenceRetryMs);
        this.#fenceRetryTimer.unref?.();
        this.#fenceRetryMs = Math.min(60_000, this.#fenceRetryMs * 2);
      }
    } finally {
      this.#fencing = false;
    }
  }

  async #settleFencedReplicas(): Promise<void> {
    for (const docId of this.#unacked.fenced()) {
      if (this.#stopRequested() || this.#holdClosed()) return;
      const key: DocKey = { workspaceId: this.#workspaceId, docId };
      const mapping = this.#custody.readMapping(key);
      const replica = this.#custody.readReplica(key);
      if (mapping === null || replica === null) {
        this.#unacked.acknowledge(docId);
        continue;
      }
      const rawTarget: OpTarget = {
        docId,
        documentPath: mapping.relPath,
        relPath: mapping.relPath,
      };
      this.#markedThisTurn.clear();
      try {
        const target = await this.#admitTarget(rawTarget);
        if (target === null) continue;
        const cloud = await this.#reader.fetchServerDoc(target.documentPath, target.relPath);
        if (cloud !== null)
          await this.#settleFencedReplica(key, target, replica.updateBytes, cloud);
        this.#unacked.acknowledge(docId);
      } catch (error) {
        this.#failOp(rawTarget, error, 'recover-bind');
      }
    }
  }

  async #settleFencedReplica(
    key: DocKey,
    target: AdmittedTarget,
    saved: Uint8Array,
    cloud: ServerDocSnapshot,
  ): Promise<void> {
    const savedText = replicaSource(saved);
    const merged = new Y.Doc();
    let mergedText: string;
    try {
      Y.applyUpdate(merged, cloud.replicaUpdate);
      if (savedText !== null) Y.applyUpdate(merged, saved);
      mergedText = merged.getText('source').toString();
    } finally {
      merged.destroy();
    }
    if (mergedText === cloud.content) return;
    const base = this.#custody.readBase(key);
    const seq = this.#nextSeq(key);
    if (mergedText === savedText) {
      this.#advanceBaseline(target, () =>
        this.#custody.commit({
          key,
          seq,
          replicaUpdate: cloud.replicaUpdate,
          baseBytes: encoder.encode(cloud.content),
          mapping: {
            relPath: target.relPath,
            contentHash: contentHash(cloud.content),
            fileIdentity: null,
            inode: null,
            size: null,
            mtimeMs: null,
          },
        }),
      );
    } else {
      this.#advanceBaseline(target, () =>
        this.#custody.commitReplicaPhase({
          key,
          seq,
          replicaUpdate: cloud.replicaUpdate,
          baseBytes: base?.baseBytes ?? new Uint8Array(),
        }),
      );
      const baseText = base === null ? null : decoder.decode(base.baseBytes);
      const local = await this.#readLocal(target.relPath);
      if (local !== null && local.text === baseText && local.text !== cloud.content) {
        this.#custody.recordConflict(
          key,
          { reason: 'block-conflict', base: baseText, ours: local.text, theirs: cloud.content },
          this.#nextSeq(key),
        );
        this.#markConflict(target.docId, target.relPath, 'block-conflict', 'both-modified');
      }
    }
    this.#log.info(
      { documentPath: target.documentPath },
      'an edit the cloud never acknowledged before folder sync paused was set aside; the file on disk decides what syncs',
    );
    this.#carry([target.relPath]);
  }

  async #servicePublicationAbsences(admit: (key: DocKey) => boolean = () => true): Promise<void> {
    for (const key of this.#custody.listPublicationAbsenceKeys(this.#workspaceId)) {
      if (admit(key)) await this.#servicePublicationAbsence(key);
    }
  }

  #queuePublicationAbsence(key: DocKey): void {
    void this.#enqueue(() => this.#servicePublicationAbsence(key)).catch((error) => {
      this.#log.error(
        { docId: key.docId, err: asError(error) },
        'publication absence service failed',
      );
    });
  }

  async #servicePublicationAbsence(key: DocKey): Promise<void> {
    if (
      this.#stopRequested() ||
      this.#deferWhileHeld('publication-absence', { docId: key.docId }) ||
      this.#diskFull.held
    )
      return;
    try {
      const pending = this.#custody.readPublicationAbsence(key);
      if (pending === null || this.#custody.readPublication(key) !== null) return;
      const admission = await this.#admitDocument(pending.relPath);
      if (admission.kind !== 'admitted' || !(await this.#publicationAdmitted(key))) return;
      await this.#finishPublicationOriginal(key, pending.publicationId);
      const mapping = this.#custody.readMapping(key);
      if (mapping === null || pathFold(mapping.relPath) !== pathFold(pending.relPath)) {
        this.#custody.clearPublicationAbsence(key, pending.publicationId);
        this.#clearIfSettled(key.docId, 'local');
        return;
      }
      const { target: local } = await this.#readObserved(admission.path);
      switch (local.kind) {
        case 'found':
          this.#custody.captureFile(
            key,
            pending.relPath,
            local.bytes,
            'publication-absence-recreated',
          );
          await this.#admitPublicationDescendant(
            this.#targetForDocId(key.docId),
            'publication-recreated',
          );
          this.#custody.clearPublicationAbsence(key, pending.publicationId);
          await this.#processBatch([
            {
              kind: 'change',
              relPath: local.diskRelPath,
              absPath: local.absPath,
              content: local.text,
            },
          ]);
          break;
        case 'absent':
          this.#carry([pending.relPath]);
          break;
        case 'refused':
          throw new ReadEscapeError(pending.relPath, local.refusal);
        case 'undetermined':
          throw local.cause;
      }
      const current = this.#custody.readMapping(key);
      if (current === null || pathFold(current.relPath) !== pathFold(pending.relPath))
        this.#custody.clearPublicationAbsence(key, pending.publicationId);
      this.#clearIfSettled(key.docId, 'local');
    } catch (error) {
      this.#markedThisTurn.clear();
      await this.#recordOriginalFailure(this.#targetForDocId(key.docId), error, 'batch-op');
    }
  }

  #cancelPublicationAbsence(key: DocKey): void {
    const pending = this.#custody.readPublicationAbsence(key);
    if (pending !== null) this.#custody.clearPublicationAbsence(key, pending.publicationId);
  }

  async #recoverMappings(
    mappings: readonly (DocMapping & { docId: string; relPath: AdmittedDocumentPath })[],
    progress: { readonly offset: number; readonly total: number; readonly last: boolean } = {
      offset: 0,
      total: mappings.length,
      last: true,
    },
  ): Promise<boolean> {
    const { offset, total, last } = progress;
    let needsFolderSettle = false;
    for (const [index, mapping] of mappings.entries()) {
      if (this.#deferWhileHeld('recovery')) return false;
      this.#emit({ kind: 'recovering', done: offset + index, total });
      const documentPath = mapping.relPath;
      const target: OpTarget = { docId: mapping.docId, documentPath, relPath: mapping.relPath };
      const key: DocKey = { workspaceId: this.#workspaceId, docId: mapping.docId };
      this.#markedThisTurn.clear();
      let onDisk: FoundLocation | null;
      try {
        onDisk = await this.#probeLocal(mapping.relPath);
      } catch (err) {
        if (this.#inputsClosed()) return false;
        await this.#recordOriginalFailure(target, err, 'recover-bind');
        continue;
      }
      if (this.#inputsClosed()) return false;
      const relPath = (onDisk?.diskRelPath ?? mapping.relPath) as AdmittedDocumentPath;
      this.#noteCaseAlias(mapping.docId, mapping.relPath, relPath);
      let receipt: RecoveryOperation | null = null;
      const finishProbe = () => {
        const admitted = this.#originalOperations.get(key.docId);
        if (
          admitted?.receipt.origin === 'startup-mapping' &&
          admitted.receipt === receipt &&
          admitted.phase.kind === 'metadata-probe'
        )
          admitted.phase = { kind: 'ordinary' };
      };
      try {
        if (onDisk === null && this.#custody.hasBase(key)) {
          const incident = this.#stuck.get(key.docId);
          const localChangeOrigin =
            incident === null ? null : this.#localChangePending(incident.recovery);
          if (localChangeOrigin !== null && incident !== null) {
            this.#log.debug(
              {
                documentPath,
                incidentId: incident.recovery.incidentId,
                origin: localChangeOrigin,
              },
              'startup recovery deferred a refused local change',
            );
            needsFolderSettle = true;
            continue;
          }
        }
        const evidenceRead: EvidenceRead = { startedAtNs: sampleWallClockNs() };
        const incident = this.#stuck.get(key.docId);
        receipt = await this.#admitOriginal(
          target,
          'startup-mapping',
          undefined,
          evidenceRead,
          incident !== null && retriesUntilResolved(incident) ? 'ordinary' : null,
        );
        this.#injectFailure('recover-bind', target);
        const conn = await this.#bindReplica(key, documentPath, relPath, finishProbe);
        let settled: boolean;
        if (conn === null) {
          settled = await this.#rebindReplacedDoc({ ...target, relPath }, onDisk !== null, null);
        } else {
          const binding = this.#register(key.docId, documentPath, relPath, conn);
          this.#adoptRecoveredPush(binding);
          settled = await this.#reconcileDoc(key, binding, onDisk !== null, null, evidenceRead);
        }
        if (settled) this.#clearIfSettled(mapping.docId, 'server');
      } catch (err) {
        if (isMovedAwayRefusal(err)) {
          finishProbe();
          await this.#recordRecoveredDelete(key, target, relPath, onDisk !== null);
          continue;
        }
        await this.#recordOriginalFailure(target, err, 'recover-bind');
      }
    }
    if (total > 0 && last) this.#emit({ kind: 'recovering', done: total, total });
    if (needsFolderSettle && !this.#inputsClosed())
      this.#settling.signal({ scope: 'binding' }, 'relevant');
    return true;
  }

  #localChangePending(episode: RecoveryEpisode): string | null {
    const operations = this.#custody.recoveryOperationsNewestFirst(episode.incidentId);
    const [latest] = operations;
    if (
      latest?.outcome === 'failed' &&
      (latest.origin === LOCAL_DELETE_ORIGIN || latest.origin === LOCAL_RENAME_ORIGIN)
    )
      return latest.origin;
    return raisedLocally(episode, operations);
  }

  async #recordRecoveredDelete(
    key: DocKey,
    target: OpTarget,
    relPath: AdmittedDocumentPath,
    seenOnDisk: boolean,
  ): Promise<void> {
    let local: FoundDoc | UnadmittedDoc<PageSizeRefusal> | null;
    try {
      const recovered = await this.#reconcileMissingCloudDocument(key, relPath, seenOnDisk);
      if (recovered.kind === 'present') {
        if (await this.#reconcileDoc(key, recovered.binding, seenOnDisk))
          this.#clearIfSettled(key.docId, 'server');
        return;
      }
      if (recovered.kind !== 'missing') return;
      local = await this.#readLocalWithin(relPath);
      if (local?.kind === 'unadmitted') {
        const outcome = await this.#deleteSync.applyRemoteDelete({
          key,
          relPath,
          seq: this.#nextSeq(key),
          keepLocalAsFile: true,
        });
        if (outcome.kind === 'unbound') this.#releaseToFileLane(key.docId, relPath);
        return;
      }
    } catch (err) {
      await this.#recordOriginalFailure(target, err, 'recover-bind');
      return;
    }
    const base = this.#readBaseText(key) ?? '';
    if (local !== null && local.text !== base) {
      this.#recordModifyDelete(key, local.diskRelPath, local.text);
    }
  }

  #releaseToFileLane(docId: string, relPath: string): void {
    this.#stuck.clear(docId, 'server');
    this.#lastInventoryMs = 0;
    this.#log.info(
      { docId, relPath },
      'the cloud page was deleted while its local file is over the page limit; the file now syncs as a read-only file',
    );
  }

  async #bindExisting(documentPath: string, relPath: string): Promise<void> {
    const admission = await this.#admitDocument(relPath);
    if (admission.kind !== 'admitted') return;
    const docId = this.#localTargetFor(documentPath).docId;
    const key: DocKey = { workspaceId: this.#workspaceId, docId };
    if (!(await this.#publicationAdmitted(key))) return;
    const admittedPath = admission.path;
    if (this.#bindings.has(docId)) return;
    const target = { docId, documentPath, relPath: admittedPath };
    try {
      await this.#admitOriginal(target, 'bind-existing');
    } catch (error) {
      if (!(error instanceof OriginalAdmissionRefused)) throw error;
      this.#failOp(target, error, 'recover-bind');
      return;
    }
    const conn = await this.#bind(documentPath, admittedPath);
    this.#register(docId, documentPath, admittedPath, conn);
    await this.#materializeIfNeeded(key, documentPath, relPath, {
      kind: 'connection',
      replicaUpdate: conn.snapshot(),
      text: conn.readSource(),
    });
  }

  #excludedDownloadAllowed(key: DocKey, relPath: string): boolean {
    if (this.#inputsClosed() || this.#effectsClosed() || this.#diskFull.held) return false;
    if (this.#custody.readPublication(key) !== null || this.#custody.hasPublicationAbsence(key))
      return false;
    const mapping = this.#custody.findMappingByPath(this.#workspaceId, relPath);
    return mapping === null || mapping.docId === key.docId;
  }

  #excludedDownloadIncident(target: OpTarget): ExcludedDownloadIncident | undefined {
    const entry = this.#stuck.get(target.docId);
    if (
      entry?.origin !== 'excluded-download' ||
      entry.documentPath !== target.documentPath ||
      entry.relPath !== target.relPath
    )
      return undefined;
    return {
      docId: target.docId,
      documentPath: target.documentPath,
      relPath: target.relPath,
      incidentId: entry.incidentId,
    };
  }

  #retireMissingExcludedDownload(incident: ExcludedDownloadIncident | undefined): void {
    if (incident === undefined) return;
    const current = this.#stuck.get(incident.docId);
    if (
      current === null ||
      current.documentPath !== incident.documentPath ||
      current.relPath !== incident.relPath
    )
      return;
    const key: DocKey = { workspaceId: this.#workspaceId, docId: incident.docId };
    const mapping = this.#custody.readMapping(key);
    if (mapping !== null && mapping.relPath !== incident.relPath) return;
    if (
      this.#unreadDocumentAdmission(incident.relPath) !== 'excluded' ||
      !this.#excludedDownloadAllowed(key, incident.relPath)
    )
      return;
    this.#stuck.clearExcludedDownload(incident.docId, incident.incidentId);
  }

  async #readServerText(target: OpTarget, move?: IncomingCloudMove): Promise<string | null> {
    return (await this.#readServerDocument(target, move))?.content ?? null;
  }

  async #readServerDocument(
    target: OpTarget,
    move?: IncomingCloudMove,
  ): Promise<ServerDocument | null> {
    const incident = this.#excludedDownloadIncident(target);
    const read = await readServerDocument(
      this.#serverUrl,
      this.#serverPathOf(target.documentPath, target.relPath),
      this.#config.transport,
    ).catch((error: unknown) => {
      if (move !== undefined && error instanceof Error) move.readFailure = error;
      throw error;
    });
    if (read === null) this.#retireMissingExcludedDownload(incident);
    return read;
  }

  async #excludedDownloadDestination(
    key: DocKey,
    documentPath: string,
    relPath: string,
    routing?: DocumentAdmissionRouting,
  ): Promise<
    | { kind: 'inactive' | 'occupied' }
    | { kind: 'available'; destination: string; incidentId: string | undefined }
  > {
    const incidentId = this.#stuck.get(key.docId)?.incidentId;
    if ((await this.#admitDocument(relPath, routing)).kind !== 'excluded')
      return { kind: 'inactive' };
    if (!this.#excludedDownloadAllowed(key, relPath)) return { kind: 'inactive' };
    const diskPath = await this.#diskSpelling(relPath);
    const destination = this.#resolveWriteTarget(diskPath, documentPath);
    if (destination === null) return { kind: 'inactive' };
    let occupied = false;
    try {
      await lstat(destination);
      occupied = true;
    } catch (error) {
      if (!isErrno(error, 'ENOENT')) throw error;
    }
    if ((await this.#admitDocument(relPath, routing)).kind !== 'excluded')
      return { kind: 'inactive' };
    if (!this.#excludedDownloadAllowed(key, relPath)) return { kind: 'inactive' };
    const freshDestination = this.#resolveWriteTarget(diskPath, documentPath);
    if (freshDestination !== destination) return { kind: 'inactive' };
    if (occupied) {
      this.#stuck.clearExcludedDownload(key.docId, incidentId);
      return { kind: 'occupied' };
    }
    return { kind: 'available', destination: freshDestination, incidentId };
  }

  #noteExcludedRevisit(docId: string): void {
    this.#excludedRevisitPass?.add(docId);
    if (this.#excludedRevisits.has(docId)) return;
    this.#stuck.republishingRecheck(docId, () => this.#excludedRevisits.add(docId));
  }

  #endExcludedRevisitPass(pass: Set<string>): void {
    if (this.#excludedRevisitPass !== pass) return;
    this.#excludedRevisitPass = null;
    for (const docId of this.#excludedRevisits) {
      if (!pass.has(docId))
        this.#stuck.republishingRecheck(docId, () => this.#excludedRevisits.delete(docId));
    }
  }

  async #downloadExcluded(
    key: DocKey,
    documentPath: string,
    relPath: string,
    cloud: string,
    remoteRevision?: string,
  ): Promise<void> {
    const destination = await this.#excludedDownloadDestination(key, documentPath, relPath);
    if (destination.kind !== 'available') return;
    const bytes = encoder.encode(cloud);
    const permit = this.#gate.require('local-landing', { docId: key.docId, documentPath, relPath });
    this.#noteOwnDirectory(dirname(destination.destination));
    const result = await downloadDocument(
      destination.destination,
      bytes,
      this.#staging,
      this.#boundFolder,
      permit,
    );
    if ((await this.#admitDocument(relPath)).kind !== 'excluded') return;
    if (!this.#excludedDownloadAllowed(key, relPath)) return;
    if (result.kind === 'occupied') {
      this.#stuck.clearExcludedDownload(key.docId, destination.incidentId);
      return;
    }
    const mapping = this.#custody.findMappingByPath(this.#workspaceId, relPath);
    const retained = this.#custody.checkCustody(key);
    const seq = (retained.replicaSeq ?? 0) + 1;
    this.#advanceBaseline({ docId: key.docId, documentPath, relPath }, () => {
      if (mapping === null && this.#custody.readMapping(key) === null) {
        this.#custody.commitMapping(key, seq, {
          relPath,
          contentHash: null,
          ...(remoteRevision !== undefined && { remoteRevision }),
        });
      }
      if (result.file !== null && retained.replicaSeq === null && retained.baseSeq === null) {
        this.#custody.commit({
          key,
          seq,
          replicaUpdate: EMPTY_REPLICA_UPDATE,
          baseBytes: bytes,
          observedFile: result.file,
        });
      }
    });
    this.#stuck.clearExcludedDownload(key.docId, destination.incidentId);
    this.#emit({
      kind: 'materialized',
      documentPath,
      relPath,
      initial: this.#initialMaterialization,
    });
  }

  async #materializeIfNeeded(
    key: DocKey,
    documentPath: string,
    relPath: string,
    source:
      | { readonly kind: 'connection'; readonly replicaUpdate: Uint8Array; readonly text: string }
      | {
          readonly kind: 'cloud';
          readonly text: string;
          readonly remoteRevision: string | undefined;
        },
  ): Promise<FileMappedElsewhere | undefined> {
    let replicaUpdate = source.kind === 'connection' ? source.replicaUpdate : EMPTY_REPLICA_UPDATE;
    let server = source.text;
    const remoteRevision = source.kind === 'cloud' ? source.remoteRevision : undefined;
    const admission = await this.#admitDocument(relPath);
    if (admission.kind === 'excluded') {
      try {
        if (
          (await this.#excludedDownloadDestination(key, documentPath, relPath)).kind !== 'available'
        )
          return;
        this.#noteExcludedRevisit(key.docId);
        const cloud =
          source.kind === 'cloud'
            ? source.text
            : await this.#readServerText({ docId: key.docId, documentPath, relPath });
        if (cloud !== null)
          await this.#downloadExcluded(key, documentPath, relPath, cloud, remoteRevision);
      } catch (error) {
        this.#failOp({ docId: key.docId, documentPath, relPath }, error, 'reconcile-doc', {
          origin: 'excluded-download',
        });
      }
      return;
    }
    if (admission.kind !== 'admitted') return;
    const admittedPath = admission.path;
    const textPath = textSiblingOfPage(admittedPath);
    if (textPath !== undefined && this.#pendingTextSiblingConversion(textPath, admittedPath))
      return;
    const hadPublication = this.#custody.readPublication(key) !== null;
    if (!(await this.#settlePendingPublication(key))) return;
    if (hadPublication) {
      const binding = this.#bindings.get(key.docId);
      if (binding !== undefined) {
        replicaUpdate = binding.conn.snapshot();
        server = binding.conn.readSource();
      }
    }
    if (this.#quarantineBlocks(key, relPath, server)) return;
    const local = await this.#readLocal(admittedPath);
    const cleanIncoming = local === null && this.#incomingMayLand(key, relPath);
    if (this.#settlingOnly() && !cleanIncoming && !(local !== null && local.text === server)) {
      this.#deferWhileHeld('landing', { docId: key.docId, documentPath, relPath });
      return;
    }
    if (local !== null && local.text === server) {
      const holder =
        source.kind === 'cloud'
          ? this.#otherDocumentMapping(
              [key.docId],
              relPath,
              this.#observedHints(local.diskRelPath, local.file),
            )
          : undefined;
      if (holder !== undefined) return { kind: 'file-mapped-elsewhere', holder };
      const seq = this.#nextSeq(key);
      this.#advanceBaseline({ documentPath, relPath }, () =>
        this.#custody.commit({
          key,
          seq,
          replicaUpdate,
          baseBytes: encoder.encode(server),
          observedFile: local.file,
          mapping: {
            relPath,
            contentHash: contentHash(server),
            ...(remoteRevision !== undefined && { remoteRevision }),
            ...this.#hints(local.diskRelPath),
          },
        }),
      );
      this.#acknowledgeObservations(relPath, local.file, local.bytes);
      return;
    }
    await this.#materialize(
      key,
      documentPath,
      admittedPath,
      replicaUpdate,
      server,
      undefined,
      remoteRevision,
      cleanIncoming,
    );
  }

  #otherDocumentMapping(
    docIds: readonly string[],
    relPath: string,
    file: { readonly inode: FileId | null; readonly fileBirth: string | null },
  ): DocMappingWithId | undefined {
    const { inode } = file;
    if (inode === null) return undefined;
    return this.#custody
      .findMappingsByInode(this.#workspaceId, inode)
      .find(
        (mapping) =>
          !docIds.includes(mapping.docId) &&
          fullCaseFold(mapping.relPath) === fullCaseFold(relPath) &&
          birthsAgree(file.fileBirth, mapping.fileBirth),
      );
  }

  #incomingMayLand(key: DocKey, relPath: string): boolean {
    if (this.#settling.covers(relPath) || this.#unacked.isFenced(key.docId)) return false;
    if (this.#custody.readPublication(key) !== null || this.#custody.hasPublicationAbsence(key))
      return false;
    if (this.#custody.readConflicts(key).length > 0 || this.#conflictOpen(key.docId)) return false;
    if (this.#outstandingPush.has(key.docId)) return false;
    const documentPath = relPath;
    return !this.#custody.assets
      .pendingLinkFixes(this.#workspaceId)
      .some((link) => link.documentPath === documentPath);
  }

  #effectsClosed(): boolean {
    this.#gate.checkRoot();
    return !this.#gate.isOpen();
  }

  #awaitingRegistration(): boolean {
    const { holds } = this.#gate.status;
    return holds.length > 0 && holds.every(isFolderSyncUnregisteredHold);
  }

  #holdClosed(): boolean {
    this.#gate.checkRoot();
    const { phase } = this.#gate;
    return this.#gate.holds().length > 0 || (phase !== 'ready' && phase !== 'settling');
  }

  #settlingOnly(): boolean {
    return this.#gate.phase === 'settling' && this.#gate.holds().length === 0;
  }

  #holdDefers(deferred: string, scope: SafetyScope = {}): boolean {
    return this.#holdClosed() && this.#deferWhileHeld(deferred, scope);
  }

  #noteSettlingDeferral(deferred: string, scope: SafetyScope): void {
    switch (deferred) {
      case 'local-change':
      case 'asset-observation':
        return;
      case 'recovery':
        this.#recoveryOwed = true;
        return;
      case 'publication-recovery':
        this.#publicationRecoveryOwed = true;
        return;
      case 'lineage-refusal':
        if (scope.docId !== undefined) this.#deferredLineage.add(scope.docId);
        return;
      default:
        if (scope.docId !== undefined) this.#deferredIncoming.add(scope.docId);
        this.#reconcileOwed = true;
    }
  }

  #noteOwnEffect(relPath: string, effect: OwnEffect): void {
    const now = Date.now();
    for (const [fold, prior] of this.#ownEffects) {
      if (prior.untilMs <= now) this.#ownEffects.delete(fold);
    }
    if (this.#ownEffects.size >= INITIAL_SCAN_CHUNK * 40) {
      const oldest = this.#ownEffects.keys().next();
      if (!oldest.done) this.#ownEffects.delete(oldest.value);
    }
    this.#ownEffects.set(pathFold(relPath), effect);
  }

  #noteOwnLanding(
    relPath: string,
    file?: FileObservation,
    capturePath?: string,
  ): (() => void) | undefined {
    const observed = file ?? observeFileSync(join(this.#boundFolder, relPath));
    if (observed === null) return;
    const displaced =
      capturePath === undefined ? null : observeFileSync(join(this.#boundFolder, relPath));
    const effect: OwnEffect = {
      kind: 'landed',
      file: observed,
      ...(capturePath !== undefined &&
        displaced !== null && { capture: { path: capturePath, file: displaced } }),
      untilMs: Date.now() + OWN_EFFECT_WINDOW_MS,
    };
    this.#noteOwnEffect(relPath, effect);
    if (effect.capture === undefined) return;
    return () => {
      const fold = pathFold(relPath);
      if (this.#ownEffects.get(fold) !== effect) return;
      this.#ownEffects.set(fold, {
        kind: 'landed',
        file: effect.file,
        untilMs: effect.untilMs,
      });
    };
  }

  readonly #ownAssetEffects: OwnAssetEffects = {
    landing: (target, source) => {
      const relPath = this.#rootRelative(target);
      const file = relPath === null ? null : observeFileSync(source);
      if (relPath === null || file === null) return;
      const prior = this.#ownEffects.get(pathFold(relPath));
      const reservation =
        prior !== undefined &&
        prior.untilMs > Date.now() &&
        (prior.kind === 'reserved' || prior.kind === 'landed')
          ? prior.reservation
          : undefined;
      this.#noteOwnEffect(relPath, {
        kind: 'landed',
        file,
        untilMs: Date.now() + OWN_EFFECT_WINDOW_MS,
        ...(reservation?.active && reservation.untilMs > Date.now() && { reservation }),
      });
    },
    reservation: (absPath) => {
      const relPath = this.#rootRelative(absPath);
      if (relPath === null) return;
      const fold = pathFold(relPath);
      const prior = this.#ownEffects.get(fold);
      const reservation: OwnReservation = {
        active: true,
        untilMs: Date.now() + OWN_EFFECT_WINDOW_MS,
      };
      const effect: OwnEffect = {
        kind: 'reserved',
        reservation,
        untilMs: reservation.untilMs,
      };
      this.#noteOwnEffect(relPath, effect);
      return () => {
        reservation.active = false;
        const current = this.#ownEffects.get(fold);
        if (current === effect) {
          if (prior !== undefined && prior.untilMs > Date.now()) this.#ownEffects.set(fold, prior);
          else this.#ownEffects.delete(fold);
        } else if (current?.kind === 'landed' && current.reservation === reservation) {
          this.#ownEffects.set(fold, {
            kind: 'landed',
            file: current.file,
            untilMs: current.untilMs,
            ...(current.capture !== undefined && { capture: current.capture }),
          });
        }
      };
    },
    removal: (absPath) => {
      const relPath = this.#rootRelative(absPath);
      if (relPath !== null) this.#noteOwnRemoval(relPath);
    },
    directory: (absDir) => this.#noteOwnDirectory(absDir),
  };

  #noteOwnDirectory(absDir: string): void {
    let current = absDir;
    for (;;) {
      const relPath = this.#rootRelative(current);
      if (relPath === null || existsSync(current)) return;
      this.#noteOwnEffect(relPath, {
        kind: 'directory',
        untilMs: Date.now() + OWN_EFFECT_WINDOW_MS,
      });
      current = dirname(current);
    }
  }

  #rootRelative(absPath: string, root = this.#boundFolder): string | null {
    const fromRoot = relative(root, absPath);
    if (fromRoot === '' || fromRoot === '..' || fromRoot.startsWith(`..${sep}`)) return null;
    return isAbsolute(fromRoot) ? null : toPosix(fromRoot);
  }

  #noteOwnRemoval(relPath: string): void {
    this.#noteOwnEffect(relPath, { kind: 'removed', untilMs: Date.now() + OWN_EFFECT_WINDOW_MS });
  }

  #verifiedOwnEffect(relPath: string): boolean {
    const own = this.#ownEffects.get(pathFold(relPath));
    if (own === undefined) return false;
    if (own.untilMs <= Date.now()) {
      this.#ownEffects.delete(pathFold(relPath));
      return false;
    }
    if (own.kind === 'directory') return false;
    const current = observeFileSync(join(this.#boundFolder, relPath));
    if (own.kind === 'reserved')
      return own.reservation.active && own.reservation.untilMs > Date.now() && current?.size === 0;
    if (
      own.kind === 'landed' &&
      own.reservation?.active &&
      own.reservation.untilMs > Date.now() &&
      current?.size === 0
    )
      return true;
    if (own.kind === 'removed')
      return current === null
        ? absenceConfirmed(() => lstatSync(join(this.#boundFolder, relPath)))
        : unlistedInParentSync(join(this.#boundFolder, relPath));
    let expected = own.file;
    let observed = current;
    if (
      current === null &&
      own.capture !== undefined &&
      absenceConfirmed(() => lstatSync(join(this.#boundFolder, relPath)))
    ) {
      expected = own.capture.file;
      observed = observeFileSync(own.capture.path);
    }
    return (
      observed !== null &&
      observed.fileIdentity === expected.fileIdentity &&
      observed.size === expected.size &&
      observed.mtimeNs === expected.mtimeNs
    );
  }

  #handedOverDrop(relPath: string): boolean {
    const handedOver = this.#assets.handOverHints(relPath);
    if (handedOver === null) return false;
    try {
      const st = lstatSync(join(this.#boundFolder, relPath), { bigint: true });
      return (
        st.isFile() &&
        sameStatHints(handedOver, {
          ino: fileIdOf(st),
          size: Number(st.size),
          mtimeMs: statMtimeMs(st),
        })
      );
    } catch {
      return false;
    }
  }

  #verifiedOwnDirectory(relPath: string): boolean {
    const own = this.#ownEffects.get(pathFold(relPath));
    if (own?.kind !== 'directory') return false;
    this.#ownEffects.delete(pathFold(relPath));
    if (own.untilMs <= Date.now()) return false;
    try {
      return lstatSync(join(this.#boundFolder, relPath)).isDirectory();
    } catch {
      return false;
    }
  }

  #reviewedDocumentUnchanged(
    relPath: string,
    site: 'raw-unlink' | 'queued-unlink' | 'replacement-recheck',
  ): boolean {
    const observed = this.#reviewDocumentObservations;
    if (observed === null || observed.review !== this.#settling.currentReview) return false;
    const { review } = observed;
    const kind = site === 'replacement-recheck' ? 'change' : 'unlink';
    const witness = observed.files.get(relPath);
    if (
      witness === undefined ||
      this.#stopRequested() ||
      this.#gate.bindingId !== review.bindingId ||
      this.#gate.generation !== review.safetyGeneration ||
      String(this.#gate.coverageRevision()) !== review.coveragePolicyRevision ||
      this.#gate.rootHeld()
    )
      return false;
    const absPath = join(this.#boundFolder, relPath);
    const currentFile = (): FileObservation | null => {
      const root = probeFsIdentity(this.#gate.rootPath);
      if (
        root.kind !== 'present' ||
        !root.isDirectory ||
        !sameEncodedFsIdentity(encodeFsIdentity(root.identity), review.rootIdentity) ||
        this.#rootRelative(absPath) !== relPath ||
        this.#unreadDocumentAdmission(relPath) !== 'eligible' ||
        classifyDiskEntry(this.#boundFolder, relPath).kind !== 'not-link'
      )
        return null;
      this.#assertFolderPathAdmitted(relPath);
      let parent = this.#boundFolder;
      for (const segment of relPath.split('/')) {
        if (!readdirSync(parent).includes(segment)) return null;
        parent = join(parent, segment);
      }
      return observeFileSync(absPath);
    };
    try {
      const before = currentFile();
      if (before === null || !sameFileObservation(before, witness.file)) return false;
      const fd = openSync(absPath, docReadFlags(process.platform, fsConstants));
      try {
        const openedMatches = (): boolean => {
          const stats = fstatSync(fd, { bigint: true });
          return (
            stats.isFile() &&
            sameFileObservation(witness.file, {
              fileIdentity: `${stats.dev}:${stats.ino}`,
              size: Number(stats.size),
              mtimeNs: stats.mtimeNs.toString(),
              ctimeNs: stats.ctimeNs.toString(),
            })
          );
        };
        if (!openedMatches()) return false;
        const bytes = Buffer.alloc(witness.file.size + 1);
        let length = 0;
        while (length < bytes.byteLength) {
          const read = readSync(fd, bytes, length, bytes.byteLength - length, length);
          if (read === 0) break;
          length += read;
        }
        if (
          length !== witness.file.size ||
          sha256Bytes(bytes.subarray(0, length)) !== witness.digest ||
          !openedMatches()
        )
          return false;
        const after = currentFile();
        if (after === null || !sameFileObservation(after, witness.file)) return false;
        this.#log.debug(
          { relPath, kind, site, reviewId: review.reviewId },
          'ignored an unchanged reviewed document observation',
        );
        return true;
      } finally {
        closeSync(fd);
      }
    } catch (error) {
      this.#log.debug(
        { err: asError(error), relPath, kind, site, reviewId: review.reviewId },
        'could not verify a reviewed document observation',
      );
      return false;
    }
  }

  #watchSignal(kind: RawEventKind, relPath: string): WatcherSignal {
    if (kind === 'unlink' && this.#reviewedDocumentUnchanged(relPath, 'raw-unlink'))
      return REVIEWED_UNLINK;
    return this.#intakeSignal(kind, relPath);
  }

  #intakeSignal(kind: RawEventKind, relPath: string): RelevanceToken | null {
    if (relPath === '' || relPath.startsWith('..') || isTransientName(relPath)) return null;
    if (kind !== 'addDir' && kind !== 'unlinkDir' && this.#verifiedOwnEffect(relPath)) return null;
    if ((kind === 'add' || kind === 'change') && this.#handedOverDrop(relPath)) return null;
    if (this.#ownsDiskLink(relPath)) return null;
    if (this.#managedCopies.covers(relPath)) {
      this.#requestReconcile();
      return null;
    }
    if (kind !== 'addDir' && this.#noteDiskLinkEvent(relPath)) return null;
    if (kind === 'addDir' && this.#verifiedOwnDirectory(relPath)) return null;
    const hint: DirtyHint =
      kind === 'addDir' || kind === 'unlinkDir'
        ? { scope: 'subtree', relPath }
        : { scope: 'path', relPath };
    return this.#settling.signal(hint);
  }

  #carry(relPaths: readonly string[]): void {
    for (const relPath of new Set(relPaths)) {
      if (relPath === '') continue;
      this.#settling.signal({ scope: 'path', relPath }, 'relevant');
    }
  }

  #carryOps(ops: readonly DetectedOp[]): void {
    this.#carry(ops.flatMap(opPaths));
  }

  async #intakeBatch(
    batch: readonly FolderEvent[],
    synthetic: ReadonlyMap<FolderEvent, WatcherSignal>,
  ): Promise<void> {
    const signalsOf = (event: FolderEvent): readonly RelevanceToken[] => {
      if (event.signals !== undefined) return event.signals;
      const signal = synthetic.get(event) ?? null;
      return signal === null || signal === REVIEWED_UNLINK ? [] : [signal];
    };
    batch = batch.flatMap((event) => {
      if (this.#inputsClosed() || event.kind !== 'unlink') return [event];
      if (event[REVIEWED_UNLINK] !== true && synthetic.get(event) !== REVIEWED_UNLINK)
        return [event];
      if (this.#reviewedDocumentUnchanged(event.relPath, 'queued-unlink')) return [];
      const signal = this.#intakeSignal('unlink', event.relPath);
      return [{ ...event, signals: signal === null ? [] : [signal] }];
    });
    if (this.#inputsClosed() || this.#holdDefers('local-change')) {
      for (const event of batch)
        this.#settling.resolve(signalsOf(event), 'relevant', event.relPath);
      this.#recordHeldSaveConflictSoon(batch);
      return;
    }
    await withSpan(
      'daemon.watch.intake',
      { attributes: { 'intake.events': batch.length } },
      async (span) => {
        const reads = new Map<string, AdmissionRead>();
        let echoes = 0;
        try {
          for (const event of batch) {
            let verdict: RelevanceVerdict = 'relevant';
            try {
              if (event.kind === 'add' || event.kind === 'change' || event.kind === 'unlink') {
                const admitted = await this.#admitObservation(event, reads);
                if (admitted === 'echo' || (await this.#unlinkEcho(event))) verdict = 'echo';
              }
            } catch (error) {
              this.#failOp(this.#localTargetFor(event.relPath), error, 'batch-op');
            } finally {
              if (verdict === 'echo') echoes++;
              this.#log.debug(
                { relPath: event.relPath, kind: event.kind, verdict },
                'classified a local observation for settling',
              );
              this.#settling.resolve(signalsOf(event), verdict, event.relPath);
            }
          }
        } finally {
          this.#releaseObservations(batch);
          countEchoHits(echoes);
          span.setAttributes({ 'intake.echoes': echoes });
        }
      },
    );
  }

  async #unlinkEcho(event: FolderEvent): Promise<boolean> {
    if (event.kind !== 'unlink') return false;
    const mapping = this.#custody.findMappingByPath(this.#workspaceId, event.relPath);
    if (mapping === null) return false;
    const key: DocKey = { workspaceId: this.#workspaceId, docId: mapping.docId };
    if (this.#custody.readPublication(key) !== null) return true;
    const admission = await this.#admitDocument(mapping.relPath);
    if (admission.kind !== 'admitted') return false;
    const local = await this.#readLocal(admission.path);
    return local !== null && this.#daemonWroteFile(key, local);
  }

  #resolveAssetSignals(unlinked: readonly RelPath[], signals: AssetTouchSignals): void {
    const gone = new Set<string>(unlinked);
    for (const [relPath, tokens] of signals) {
      const echo = !gone.has(relPath) && this.#assetUnchanged(relPath);
      this.#settling.resolve(tokens, echo ? 'echo' : 'relevant', relPath);
    }
  }

  #assetUnchanged(relPath: RelPath): boolean {
    if (this.#inputsClosed()) return false;
    const settled = this.#custody.assets.byFold(this.#workspaceId, pathFold(relPath));
    if (settled === null || settled.hints === null) return false;
    try {
      const stats = lstatSync(join(this.#boundFolder, relPath), { bigint: true });
      return (
        stats.isFile() &&
        sameStatHints(settled.hints, {
          ino: fileIdOf(stats),
          size: Number(stats.size),
          mtimeMs: statMtimeMs(stats),
        })
      );
    } catch {
      return false;
    }
  }

  #inventoryCount(): number {
    return (
      this.#custody.allMappings(this.#workspaceId).length +
      this.#custody.assets.settlements(this.#workspaceId).length
    );
  }

  #baselineEntities(inScope: (relPath: string) => boolean): ScopedBaseline {
    const entities: BaselineEntity[] = [];
    const excluded: string[] = [];
    for (const mapping of this.#custody.allMappings(this.#workspaceId)) {
      if (!inScope(mapping.relPath)) continue;
      if (!this.#scope.admits({ lane: 'document', relPath: mapping.relPath as RelPath })) {
        excluded.push(mapping.relPath);
        continue;
      }
      const key: DocKey = { workspaceId: this.#workspaceId, docId: mapping.docId };
      const documentPath = mapping.relPath;
      const base = this.#custody.readBase(key);
      if (
        base === null ||
        this.#custody.readPublication(key) !== null ||
        this.#custody.hasPublicationAbsence(key) ||
        this.#custody.readConflicts(key).length > 0 ||
        this.#conflictOpen(mapping.docId, documentPath)
      ) {
        excluded.push(mapping.relPath);
        continue;
      }
      const { inode, size, mtimeMs } = mapping;
      entities.push({
        lane: 'document',
        key: `doc:${mapping.docId}`,
        itemId: documentItemId(documentPath),
        relPath: mapping.relPath,
        digest: sha256Bytes(base.baseBytes),
        inode: inode ?? null,
        fileBirth: mapping.fileBirth ?? null,
        hints:
          inode == null || size == null || mtimeMs == null ? null : { ino: inode, size, mtimeMs },
      });
    }
    for (const settled of this.#custody.assets.settlements(this.#workspaceId)) {
      if (!inScope(settled.relPath)) continue;
      if (!this.#scope.admits({ lane: 'asset', relPath: settled.relPath as RelPath })) {
        excluded.push(settled.relPath);
        continue;
      }
      entities.push({
        lane: 'asset',
        key: `asset:${settled.assetId}`,
        itemId: assetItemId(settled.assetId),
        relPath: settled.relPath,
        digest: settled.sha256,
        inode: settled.hints?.ino ?? null,
        hints: settled.hints,
      });
    }
    return { entities, excluded };
  }

  async #observeSettled(dirty: DirtySet): Promise<SettledObservation> {
    const observation = await this.#observeFolder(dirty);
    if (!this.#gate.replacementRestorePending) return observation;
    const missing = observation.local.filter((entry) => entry.kind === 'absent');
    return {
      ...observation,
      local: observation.local.filter((entry) => entry.kind !== 'absent'),
      excluded: [...observation.excluded, ...missing.map((entry) => entry.relPath)],
      restore: missing,
    };
  }

  #prepareReplacementRestore(observation: SettledObservation): void {
    this.#pendingRestore = null;
    if (!this.#gate.replacementRestorePending) return;
    const documents: string[] = [];
    for (const entry of observation.restore ?? []) {
      if (entry.lane === 'document') {
        documents.push(entry.relPath);
        continue;
      }
      const settled = this.#custody.assets.byFold(this.#workspaceId, pathFold(entry.relPath));
      if (settled === null) continue;
      if (!absenceConfirmed(() => lstatSync(join(this.#boundFolder, settled.relPath)))) continue;
      try {
        this.#advanceBaseline({ relPath: settled.relPath }, () =>
          this.#custody.assets.forget(this.#workspaceId, settled.assetId),
        );
      } catch (error) {
        if (!isSafetyRefusal(error)) throw error;
        return;
      }
    }
    this.#pendingRestore = { documents, whole: observation.dirty.kind === 'rescan' };
  }

  async #finishReplacementRestore(): Promise<void> {
    const pending = this.#pendingRestore;
    this.#pendingRestore = null;
    if (pending === null || !this.#gate.isOpen()) return;
    for (const relPath of pending.documents) await this.#restoreMissing(relPath);
    if (!this.#gate.isOpen()) return;
    if (pending.whole) this.#gate.finishReplacementRestore();
    else this.#settling.signal({ scope: 'binding' }, 'relevant');
  }

  #observeFolder(dirty: DirtySet): Promise<SettledObservation> {
    return withSpan(
      'daemon.settle.observe',
      { attributes: { 'observe.scope': dirty.kind } },
      async (span) => {
        const review = this.#settling.currentReview;
        const expected = new Map<string, string>();
        if (review !== null) {
          for (const op of review.operations)
            if (op.lane === 'document' && op.local?.presence.kind === 'present')
              expected.set(op.local.path, op.local.presence.digest);
          for (const choice of review.stagedChoices)
            if (choice.local.kind === 'present') expected.set(choice.path, choice.local.digest);
          for (const effect of review.localEffects)
            if (effect.expectedLocal.kind === 'present')
              expected.set(effect.fromPath ?? effect.path, effect.expectedLocal.digest);
        }
        const files = new Map<string, ReviewedDocumentObservation>();
        this.#reviewDocumentObservations = null;
        const observation = await observeSettled(
          {
            boundFolder: this.#boundFolder,
            onUnavailable: (error) =>
              this.#folderDiagnostics(
                error instanceof IgnorePolicyUnavailableError ? 'policy' : 'entry',
                error,
              ),
            assertAdmitted: (relPath) => this.#assertFolderPathAdmitted(relPath),
            baseline: (inScope) => this.#baselineEntities(inScope),
            lane: (relPath) => {
              const routed = this.#laneRouter.route(relPath);
              if (!this.#scope.admits(routed)) return null;
              return routed.lane === 'document' || routed.lane === 'asset' ? routed.lane : null;
            },
            walk: (from) =>
              walkFolder(this.#boundFolder, this.#router, this.#scope, undefined, from),
            readDocument: async (relPath) => {
              try {
                const admission = await this.#admitDocument(relPath);
                if (admission.kind !== 'admitted')
                  return { kind: 'undetermined', cause: new DocumentAdmissionRefused() };
                const target = await this.#readLocalTarget(admission.path);
                if (target.kind === 'found' && target.diskRelPath === relPath) {
                  const digest = expected.get(relPath);
                  if (digest !== undefined && digest === sha256Bytes(target.bytes))
                    files.set(relPath, { file: target.file, digest });
                }
                return target.kind === 'unadmitted'
                  ? { kind: 'undetermined', cause: target.refusal }
                  : target;
              } catch (error) {
                if (error instanceof ReadEscapeError)
                  return { kind: 'undetermined', cause: asError(error) };
                throw error;
              }
            },
          },
          dirty,
        );
        if (
          review !== null &&
          this.#settling.currentReview === review &&
          this.#gate.bindingId === review.bindingId &&
          this.#gate.generation === review.safetyGeneration &&
          String(this.#gate.coverageRevision()) === review.coveragePolicyRevision
        )
          this.#reviewDocumentObservations = { review, files };
        const unavailable = new Set(observation.unavailable ?? []);
        for (const entry of observation.local) {
          if (!unavailable.has(entry.relPath))
            this.#pendingPolicyPaths.delete(pathFold(entry.relPath));
        }
        for (const path of unavailable) this.#rememberUnavailablePolicy(path);
        const { stats } = observation;
        span.setAttributes({
          'observe.subtrees': stats.subtrees,
          'observe.files': stats.files,
          'observe.read': stats.read,
          'observe.trusted': stats.trusted,
          'observe.unreadable': stats.unreadable,
          'observe.entries': observation.local.length,
        });
        return observation;
      },
    );
  }

  #rememberUnavailablePolicy(relPath: string): void {
    const fold = pathFold(relPath);
    if (this.#pendingPolicyPaths.has(fold)) return;
    if (this.#pendingPolicyPaths.size >= DETECTOR_POLICY.maxDirtyPathHints)
      this.#pendingPolicyRescan = true;
    else this.#pendingPolicyPaths.set(fold, relPath);
    this.#scheduleMaintenance();
  }

  #recoverPolicyPaths(): void {
    const recovered: string[] = [];
    for (const [fold, path] of this.#pendingPolicyPaths) {
      let admitted = true;
      try {
        this.#scope.isSkillFolderFile(path);
        admitted = mayReadFile(this.#scope, path);
      } catch (error) {
        if (isObservationUnavailable(error)) {
          this.#folderDiagnostics(
            error instanceof IgnorePolicyUnavailableError ? 'policy' : 'entry',
            error,
          );
          continue;
        }
      }
      this.#pendingPolicyPaths.delete(fold);
      recovered.push(path);
      const docId =
        this.#custody.findMappingByPath(this.#workspaceId, path)?.docId ??
        this.#documentKeyFor(path);
      if (admitted) this.#stuck.rearm(docId, 'access-restored');
    }
    if (recovered.length === 0 && (this.#pendingPolicyPaths.size > 0 || !this.#pendingPolicyRescan))
      return;
    if (this.#pendingPolicyRescan) {
      this.#pendingPolicyRescan = false;
      this.#settling.signal({ scope: 'binding' }, 'relevant');
    } else this.#carry(recovered);
  }

  async #refreshCloudListing(onlyIfUnknown: boolean): Promise<void> {
    if (this.#stopRequested() || (onlyIfUnknown && this.#lastListing !== null)) return;
    await this.#listServer();
  }

  #publishSettled(observation: SettledObservation): Promise<boolean> {
    const rescan = observation.dirty.kind === 'rescan';
    if (rescan) this.#rememberRescannedAssets(observation);
    this.#prepareReplacementRestore(observation);
    const gone: FeedEntry[] = [];
    const read: FeedEntry[] = [];
    const assetPresent: RelPath[] = [];
    const assetGone: RelPath[] = [];
    for (const entry of observation.local) {
      if (entry.lane === 'asset') {
        (entry.kind === 'present' ? assetPresent : assetGone).push(entry.relPath as RelPath);
        continue;
      }
      if (entry.kind === 'absent') gone.push({ kind: 'gone', relPath: entry.relPath });
      else if (!rescan || !this.#alreadyCurrent(entry.relPath))
        read.push({ kind: 'read', relPath: entry.relPath });
    }
    const { promise, resolve } = Promise.withResolvers<boolean>();
    const touchAssets = (): void => {
      if (rescan) this.#assets.observeWalk(assetPresent);
      const touched = [...(rescan ? [] : assetPresent), ...assetGone];
      if (touched.length > 0) this.#assets.touch(touched, assetGone);
    };
    void this.#enqueue(() => this.#feedSettled([...gone, ...read], touchAssets, resolve)).catch(
      (error: unknown) => {
        this.#log.error({ err: asError(error) }, 'publishing settled local changes failed');
        resolve(false);
      },
    );
    return promise.then((completed) => {
      if (!completed && !this.#stopRequested()) this.#carry([...assetPresent, ...assetGone]);
      return completed;
    });
  }

  async #feedSettled(
    pending: readonly FeedEntry[],
    beforeFirst: (() => void) | null,
    done: (completed: boolean) => void,
  ): Promise<void> {
    if (this.#stopRequested()) {
      done(false);
      return;
    }
    if (!this.#gate.isOpen()) {
      this.#log.debug(
        { remaining: pending.length, phase: this.#gate.phase },
        'publishing settled changes paused for new activity; they wait for the next pass',
      );
      this.#carry(pending.map((entry) => entry.relPath));
      done(false);
      return;
    }
    beforeFirst?.();
    const size = this.#config.initialScanChunk ?? INITIAL_SCAN_CHUNK;
    const chunk = pending.slice(0, size);
    const rest = pending.slice(size);
    const events = await this.#readFeed(chunk);
    if (events.length > 0) await this.#processBatch(events);
    if (rest.length > 0) {
      void this.#enqueue(() => this.#feedSettled(rest, null, done)).catch((error: unknown) => {
        this.#log.error({ err: asError(error) }, 'publishing settled local changes failed');
        done(false);
      });
      return;
    }
    if (this.#recoveryOwed && this.#gate.isOpen()) {
      this.#recoveryOwed = false;
      await this.#recover();
    }
    await this.#finishReplacementRestore();
    done(!this.#stopRequested() && this.#gate.isOpen());
  }

  async #revertReview(snapshot: ReviewSnapshot, generation: number): Promise<ReviewRevertOutcome> {
    const plan = planReviewRevert(snapshot);
    const issued = this.#gate.issueGrant({
      bindingId: snapshot.bindingId,
      generation,
      batchKey: `reject:${snapshot.reviewId}`,
      paths: [
        ...plan.steps.flatMap((step) => [
          ...step.removals.map((removal) => removal.path),
          ...step.restores.map((restore) => restore.path),
        ]),
        ...plan.emptied,
      ],
    });
    if (issued.kind === 'refused')
      return {
        kind: 'refused',
        reason: issued.reason === 'held' ? 'held' : issued.reason === 'busy' ? 'busy' : 'stale',
        holds: issued.holds,
      };
    const { grant } = issued;
    let changed = false;
    try {
      for (const step of plan.steps) {
        const stop = await this.#revertStep(step, grant);
        if (stop !== null) {
          if (stop.error !== undefined)
            this.#log.warn(
              {
                err: stop.error,
                bindingId: snapshot.bindingId,
                reviewId: snapshot.reviewId,
                path: stop.path,
                earlierFilesMoved: changed,
                leftInTrash: stop.inTrash,
              },
              'a rejected review could not put a file back',
            );
          return {
            kind: 'stopped',
            reason: stop.reason,
            path: stop.path,
            changed: changed || stop.changed,
            inTrash: stop.inTrash,
          };
        }
        changed = true;
      }
      for (const dir of plan.emptied) await this.#pruneEmptied(dir, grant);
      return { kind: 'reverted' };
    } finally {
      this.#gate.releaseGrant(grant);
    }
  }

  async #revertStep(
    step: RevertStep,
    grant: SafetyGrant,
  ): Promise<{
    reason: ReviewRevertStop;
    path: string;
    changed: boolean;
    inTrash: readonly string[];
    error?: Error;
  } | null> {
    let path = step.removals[0]?.path ?? step.restores[0]?.path ?? '';
    let forgotten = 0;
    const inTrash: string[] = [];
    const stop = (reason: ReviewRevertStop, error?: Error) => ({
      reason,
      path,
      changed: forgotten > 0 || inTrash.length > 0,
      inTrash,
      error,
    });
    try {
      const removals: { removal: RevertRemoval; bytes: Uint8Array }[] = [];
      for (const removal of step.removals) {
        path = removal.path;
        const read = await this.#readRevertRemoval(removal);
        if (read === 'absent') continue;
        if (typeof read === 'string') return stop(read);
        removals.push({ removal, bytes: read });
      }
      const removed = new Set(removals.map(({ removal }) => pathFold(removal.path)));
      for (const restore of step.restores) {
        path = restore.path;
        if (
          !removed.has(pathFold(restore.path)) &&
          !absenceConfirmed(() => lstatSync(join(this.#boundFolder, restore.path)))
        )
          return stop('local-changed');
        if (this.#publicationPending(restore)) return stop('publication-pending');
      }
      const permits = [
        ...removals.map(({ removal }) =>
          this.#gate.require('local-landing', { relPath: removal.path }, { grant }),
        ),
        ...step.restores.map((restore) =>
          this.#gate.require('baseline-advance', { relPath: restore.path }, { grant }),
        ),
      ];
      await crossAll(permits, async () => {
        const moved: { relPath: string; trashed: string }[] = [];
        try {
          for (const { removal, bytes } of removals) {
            path = removal.path;
            this.#captureRejected(removal, bytes);
            const trashed = await this.#trash.recover(
              removal.path,
              join(this.#boundFolder, removal.path),
              this.#revertAdmission(removal),
            );
            moved.push({ relPath: removal.path, trashed });
            this.#noteOwnRemoval(removal.path);
          }
          for (const restore of step.restores) {
            path = restore.path;
            this.#forgetBaseline(restore);
            forgotten += 1;
          }
        } catch (error) {
          for (const { relPath, trashed } of moved.reverse())
            if (!(await this.#putBack(relPath, trashed))) inTrash.push(relPath);
          throw error;
        }
      });
      return null;
    } catch (error) {
      if (!isSafetyRefusal(error)) return stop('failed', asError(error));
      return stop(error.refusal.reason === 'held' ? 'held' : 'state-changed', error);
    }
  }

  #revertAdmission(removal: RevertRemoval): () => void {
    return () =>
      removal.lane === 'document'
        ? this.#assertDocumentAdmitted(removal.path)
        : this.#assertFolderPathAdmitted(removal.path);
  }

  async #readRevertRemoval(
    removal: RevertRemoval,
  ): Promise<Uint8Array | 'absent' | 'local-unreadable' | 'local-changed'> {
    const opened = await openContainedFile(
      this.#boundFolder,
      removal.path,
      nodeDocReadFs,
      this.#revertAdmission(removal),
    );
    if (opened.kind === 'absent') return 'absent';
    if (opened.kind !== 'opened') return 'local-unreadable';
    let bytes: Uint8Array;
    try {
      bytes = await opened.handle.readFile();
    } finally {
      await opened.handle.close();
    }
    return sha256Bytes(bytes) === removal.digest ? bytes : 'local-changed';
  }

  #publicationPending(restore: RevertRestore): boolean {
    if (restore.lane === 'asset') return false;
    const mapping = this.#custody.findMappingByPath(this.#workspaceId, restore.path);
    if (mapping === null) return false;
    const key: DocKey = { workspaceId: this.#workspaceId, docId: mapping.docId };
    return (
      this.#custody.readRecoveryEpisode(key)?.outcome === 'identity-uncertain' ||
      this.#custody.readPublicationAbsence(key) !== null
    );
  }

  #captureRejected(removal: RevertRemoval, bytes: Uint8Array): void {
    if (removal.lane !== 'document') return;
    const mapping = this.#custody.findMappingByPath(this.#workspaceId, removal.path);
    if (mapping !== null)
      this.#custody.captureFile(
        { workspaceId: this.#workspaceId, docId: mapping.docId },
        removal.path,
        bytes,
        'review-rejected',
      );
  }

  #forgetBaseline(restore: RevertRestore): void {
    if (restore.lane === 'asset') {
      const settled = this.#custody.assets.byFold(this.#workspaceId, pathFold(restore.path));
      if (settled !== null) this.#custody.assets.forget(this.#workspaceId, settled.assetId);
      return;
    }
    const mapping = this.#custody.findMappingByPath(this.#workspaceId, restore.path);
    if (mapping === null) return;
    this.#dropBinding(mapping.docId);
    this.#custody.purgeDoc({ workspaceId: this.#workspaceId, docId: mapping.docId });
    this.#unacked.acknowledge(mapping.docId);
  }

  async #putBack(relPath: string, trashed: string): Promise<boolean> {
    try {
      if (!absenceConfirmed(() => lstatSync(join(this.#boundFolder, relPath))))
        throw new Error('the path is occupied');
      await this.#trash.restore(relPath, trashed);
      return true;
    } catch (error) {
      this.#log.error(
        { err: asError(error), path: relPath, trashed },
        'a file a rejected review moved to the sync trash could not be put back',
      );
      return false;
    }
  }

  async #pruneEmptied(dir: string, grant: SafetyGrant): Promise<void> {
    try {
      await this.#gate
        .require('local-landing', { relPath: dir }, { grant })
        .cross(() => rmdir(join(this.#boundFolder, dir)));
    } catch (error) {
      if (!isErrno(error, 'ENOTEMPTY') && !isErrno(error, 'EEXIST') && !isMissingEntry(error))
        this.#log.debug({ err: asError(error) }, 'an emptied folder was left in place');
    }
  }

  async #restoreMissing(relPath: string): Promise<void> {
    const mapping = this.#custody.findMappingByPath(this.#workspaceId, relPath);
    if (mapping === null || this.#stopRequested()) return;
    const target: OpTarget = {
      docId: mapping.docId,
      documentPath: mapping.relPath,
      relPath: mapping.relPath,
    };
    try {
      const admission = await this.#admitDocument(mapping.relPath);
      if (admission.kind !== 'admitted') return;
      const binding = await this.#ensureBinding(mapping.docId, admission.path);
      if (binding === null || (await this.#readLocal(admission.path)) !== null) return;
      await this.#materialize(
        { workspaceId: this.#workspaceId, docId: mapping.docId },
        binding.documentPath,
        admission.path,
        binding.conn.snapshot(),
        binding.conn.readSource(),
        null,
      );
    } catch (error) {
      this.#markedThisTurn.clear();
      this.#failOp(target, error, 'reconcile-doc');
    }
  }

  async #readFeed(entries: readonly FeedEntry[]): Promise<FolderEvent[]> {
    const events: FolderEvent[] = [];
    for (const entry of entries) {
      let admission: DocumentAdmission;
      try {
        admission = await this.#admitDocument(entry.relPath);
      } catch (error) {
        if (!isObservationUnavailable(error) && !(error instanceof ReadEscapeError)) throw error;
        if (error instanceof IgnorePolicyUnavailableError)
          this.#rememberUnavailablePolicy(entry.relPath);
        const mapping = this.#custody.findMappingByPath(this.#workspaceId, entry.relPath);
        this.#markedThisTurn.clear();
        this.#failOp(
          {
            docId: mapping?.docId ?? this.#documentKeyFor(entry.relPath),
            documentPath: entry.relPath,
            relPath: entry.relPath,
          },
          error,
          'initial-scan',
        );
        continue;
      }
      if (admission.kind !== 'admitted') continue;
      const requestedMapping = this.#custody.findMappingByPath(this.#workspaceId, admission.path);
      const relPath =
        entry.kind === 'read' &&
        requestedMapping === null &&
        pathFold(admission.diskPath) !== pathFold(admission.path)
          ? admission.diskPath
          : admission.path;
      const mapping =
        relPath === admission.path
          ? requestedMapping
          : this.#custody.findMappingByPath(this.#workspaceId, relPath);
      const absPath = join(this.#boundFolder, relPath);
      if (entry.kind === 'gone') {
        if (mapping !== null) events.push({ kind: 'unlink', relPath: mapping.relPath, absPath });
        continue;
      }
      const { target, observation } = await this.#readObserved(relPath);
      switch (target.kind) {
        case 'found':
          events.push({
            kind: mapping === null ? 'add' : 'change',
            relPath,
            absPath: target.absPath,
            content: target.text,
            ...(observation === undefined ? {} : { observation }),
          });
          break;
        case 'absent':
          if (mapping !== null) events.push({ kind: 'unlink', relPath: mapping.relPath, absPath });
          break;
        case 'refused':
          this.#markedThisTurn.clear();
          this.#failOp(
            {
              docId: mapping?.docId ?? this.#documentKeyFor(relPath),
              documentPath: relPath,
              relPath,
            },
            new ReadEscapeError(relPath, target.refusal),
            'initial-scan',
          );
          break;
        case 'undetermined':
          this.#log.warn(
            { relPath, err: target.cause },
            'a settled change could not be read; the inventory pass reads it again',
          );
          break;
      }
    }
    return events;
  }

  #afterSettled(): void {
    if (this.#stopRequested() || !this.#gate.isOpen()) return;
    const incoming = [...this.#deferredIncoming];
    this.#deferredIncoming.clear();
    for (const docId of incoming) this.#runServerChange(docId);
    const refused = [...this.#deferredLineage];
    this.#deferredLineage.clear();
    for (const docId of refused) {
      const conn = this.#lineageRefusedConn(docId);
      if (conn !== undefined) this.#onLineageRefused(docId, conn);
    }
    for (const command of this.#heldCommands.splice(0)) {
      try {
        command();
      } catch (error) {
        this.#log.warn({ err: asError(error) }, 'a command held while changes settled failed');
      }
    }
    if (this.#assetsReconnectOwed) {
      this.#assetsReconnectOwed = false;
      this.#assets.reconnected();
    }
    this.#assets.resume();
    if ([...this.#diskLinkPaths].some((relPath) => this.#linkUnsettled(relPath)))
      this.#requestReconcile();
    if ((this.#recoveryOwed || this.#publicationRecoveryOwed) && this.#activated()) {
      const pass = this.#recoveryOwed ? 'all' : 'publications';
      this.#recoveryOwed = false;
      this.#publicationRecoveryOwed = false;
      void this.#enqueue(() => this.#recover(pass)).catch((error: unknown) => {
        if (isSafetyRefusal(error)) return;
        this.#log.error({ err: asError(error) }, 'recovery after local changes settled failed');
      });
    }
    if (this.#reconcileOwed) {
      this.#reconcileOwed = false;
      void this.#enqueue(() => this.#doReconcile()).catch((error: unknown) => {
        if (isSafetyRefusal(error)) return;
        this.#log.error(
          { err: asError(error) },
          'the reconcile after local changes settled failed',
        );
      });
    }
  }

  // STOP: a held command is dropped when the daemon stops, and folder-bindings.ts forgets its copy once the daemon answers accepted, so record anything that must outlive the settle before answering and hold only the effect.
  #holdWhileSettling(command: () => void): boolean {
    if (!this.#settlingOnly()) return false;
    if (this.#heldCommands.length >= HELD_COMMAND_LIMIT) return false;
    this.#heldCommands.push(command);
    return true;
  }

  #awaitSettlingFor(ms: number): Promise<void> {
    return this.#awaitSettlingUntil(Date.now() + ms);
  }

  async #awaitSettlingUntil(deadline: number): Promise<void> {
    while (this.#settlingOnly() && !this.#stopRequested()) {
      const remaining = deadline - Date.now();
      if (remaining <= 0) return;
      let timer: ReturnType<typeof setTimeout> | undefined;
      await Promise.race([
        this.#settling.whenSettled(),
        new Promise<void>((resolve) => {
          timer = setTimeout(resolve, remaining);
          timer.unref();
        }),
      ]);
      clearTimeout(timer);
    }
  }

  #deferWhileHeld(deferred: string, scope: SafetyScope = {}): boolean {
    if (!this.#effectsClosed()) return false;
    if (this.#settlingOnly()) {
      this.#noteSettlingDeferral(deferred, scope);
      this.#log.debug({ deferred, ...scope }, 'sync work waits until local changes settle');
      return true;
    }
    this.#gate.deferUntilRelease();
    this.#log.debug(
      { deferred, ...scope, holds: this.#gate.holds() },
      'sync work waits until folder sync resumes',
    );
    return true;
  }

  #advanceBaseline<T>(scope: SafetyScope, advance: () => T): T {
    return this.#gate.require('baseline-advance', scope).cross(advance);
  }

  async #processBatch(observed: readonly FolderEvent[], continuation = false): Promise<void> {
    let batch = observed;
    try {
      if (this.#deferWhileHeld('local-change')) {
        if (this.#settlingOnly()) this.#carry(observed.map((event) => event.relPath));
        else this.#recordHeldSaveConflictSoon(observed);
        return;
      }
      if (!(this.#inputsClosed() || this.#diskFull.held))
        batch = await this.#withNewDirectoryContents(observed);
      await this.#processObservedBatch(batch, observed.length, continuation);
      await this.#finishOriginals();
    } finally {
      this.#releaseObservations(batch);
    }
  }

  #releaseObservations(events: readonly FolderEvent[]): void {
    for (const event of events) {
      if ((event.kind === 'add' || event.kind === 'change') && event.observation !== undefined)
        this.#observations.delete(event.observation);
    }
  }

  async #admitObservation(
    event: FolderEvent,
    reads: Map<string, AdmissionRead>,
  ): Promise<FolderEvent | 'echo' | null> {
    if (event.kind !== 'add' && event.kind !== 'change' && event.kind !== 'unlink') return event;
    const eventAdmission = await this.#admitDocument(event.relPath);
    if (eventAdmission.kind !== 'admitted') return null;
    const storedMapping = this.#custody.findMappingByPath(this.#workspaceId, event.relPath);
    const mapping = storedMapping === null ? null : await this.#admitTarget(storedMapping);
    if (
      storedMapping !== null &&
      (mapping === null ||
        !(await this.#publicationAdmitted({
          workspaceId: this.#workspaceId,
          docId: storedMapping.docId,
        })))
    )
      return null;
    if (mapping === null) {
      if (event.kind === 'unlink' || event.observation?.accounted !== true) return event;
      const local = await this.#readLocal(eventAdmission.path);
      return local === null ? null : { ...event, content: local.text };
    }
    this.#stuck.setRetryEnabled(mapping.docId, true);
    const key = { workspaceId: this.#workspaceId, docId: mapping.docId };
    if (event.kind === 'unlink') {
      const local = await this.#probeLocal(mapping.relPath);
      return local !== null || this.#custody.readPublication(key) !== null ? null : event;
    }
    let read = reads.get(mapping.docId);
    if (read === undefined) {
      read = { ...(await this.#readOrdered(mapping.relPath)), dispatched: false };
      reads.set(mapping.docId, read);
    }
    const { local } = read;
    await this.#rearmStoppedOnChange({
      docId: mapping.docId,
      documentPath: mapping.relPath,
      relPath: mapping.relPath,
    });
    const base = this.#custody.readBase(key);
    const dispatchesLive =
      local !== null &&
      !this.#conflictOpen(mapping.docId, mapping.relPath) &&
      !(base !== null && equalPublicationBytes(base.baseBytes, local.bytes));
    const captured = event.observation;
    const unaccounted =
      captured?.accounted !== true &&
      event.content !== local?.text &&
      event.content !== (base === null ? null : decoder.decode(base.baseBytes));
    const superseded =
      dispatchesLive ||
      (captured !== undefined && this.#observations.get(captured)?.superseded === true);
    if (unaccounted && superseded) {
      this.#custody.captureFile(
        key,
        event.relPath,
        encoder.encode(event.content),
        'delayed-observation',
      );
    } else if (unaccounted) {
      const conflicts = this.#custody.readConflicts(key);
      if (!conflicts.some((row) => row.ours === event.content)) {
        this.#custody.captureFile(
          key,
          event.relPath,
          encoder.encode(event.content),
          'delayed-observation',
        );
        await this.#admitOriginal(this.#targetForDocId(mapping.docId), 'observation');
        let binding = await this.#ensureBinding(mapping.docId, mapping.relPath);
        if (binding === null) {
          if (
            this.#holdWhileSettling(() => {
              void this.#enqueue(() => this.#processBatch([event])).catch((error: unknown) => {
                this.#failOp(this.#targetForDocId(mapping.docId), error, 'batch-op');
              });
            })
          )
            return null;
          const recovered = await this.#reconcileMissingCloudDocument(key, mapping.relPath);
          if (recovered.kind === 'missing') {
            this.#recordModifyDelete(key, mapping.relPath, event.content);
            return null;
          }
          binding =
            recovered.kind === 'present'
              ? recovered.binding
              : (this.#bindings.get(mapping.docId) ?? null);
          if (binding === null) return null;
        }
        if (!this.#outsideSaveRestoredBase(key, captured, local, binding.conn.readSource())) {
          this.#custody.recordConflict(
            key,
            {
              reason: 'block-conflict',
              base: captured?.baseText ?? (base === null ? '' : decoder.decode(base.baseBytes)),
              ours: event.content,
              theirs: binding.conn.readSource(),
            },
            this.#nextSeq(key),
          );
          this.#markConflict(mapping.docId, binding.relPath, 'block-conflict', 'both-modified');
        }
      }
    }
    if (dispatchesLive && !read.dispatched) {
      read.dispatched = true;
      return { ...event, content: local.text };
    }
    return local !== null && event.content === local.text && this.#daemonWroteFile(key, local)
      ? 'echo'
      : null;
  }

  async #processObservedBatch(
    batch: readonly FolderEvent[],
    observedCount: number,
    continuation: boolean,
  ): Promise<void> {
    if (this.#inputsClosed() || this.#diskFull.held) return;
    if (this.#deferWhileHeld('local-change')) {
      if (this.#settlingOnly()) this.#carry(batch.map((event) => event.relPath));
      return;
    }
    const nonEcho: FolderEvent[] = [];
    let echoes = 0;
    const reads = new Map<string, AdmissionRead>();
    for (const event of batch) {
      try {
        const admitted = await this.#admitObservation(event, reads);
        if (admitted === 'echo') echoes++;
        else if (admitted !== null) nonEcho.push(admitted);
      } catch (error) {
        await this.#recordOriginalFailure(this.#localTargetFor(event.relPath), error, 'batch-op');
      }
    }
    countEchoHits(echoes);
    if (nonEcho.length === 0) return;

    return withSpan(
      'daemon.watch.batch',
      {
        attributes: {
          'batch.events': observedCount,
          'batch.rescanned': batch.length - observedCount,
          'batch.echoes': echoes,
          ...(continuation && { 'batch.rescan_continuation': true }),
        },
      },
      async (span) => {
        const ops = await this.#classify(nonEcho);
        span.setAttributes({ 'batch.ops': ops.length });
        const pending = new Map<string, InitialPage>();
        for (const [index, op] of ops.entries()) {
          if (
            pending.size > 0 &&
            (pending.size >= INITIAL_CREATE_GROUP ||
              op.kind !== 'create' ||
              pending.has(cloudNameFold(op.toPath)) ||
              textSiblingOfPage(op.toPath) !== undefined)
          )
            await this.#publishInitialPages(pending);
          if (this.#stopRequested()) break;
          if (this.#deferWhileHeld('local-change')) {
            this.#carryOps(ops.slice(index));
            break;
          }
          let target = opTarget(op, (documentPath) => this.#documentKeyFor(documentPath));
          const localSavePath =
            op.kind === 'create' || op.kind === 'edit' ? pathFold(target.relPath) : undefined;
          let diskPath = target.relPath;
          let opContent: string | null = null;
          this.#markedThisTurn.clear();
          try {
            const admission = await this.#admitDocument(target.relPath);
            if (admission.kind !== 'admitted') continue;
            diskPath = admission.diskPath;
            if (
              op.kind === 'create' &&
              !(await this.#publicationAdmitted({
                workspaceId: this.#workspaceId,
                docId: target.docId,
              }))
            )
              continue;
            if (
              op.kind === 'rename' &&
              (await this.#admitDocument(op.fromPath)).kind !== 'admitted'
            )
              continue;
            if (op.kind === 'create') target = await this.#createTarget(op.toPath, op.content);
            opContent = contentForOp(op);
            if (
              opContent !== null &&
              this.#refusedContentHashes.get(target.relPath) === contentHash(opContent)
            ) {
              if (localSavePath !== undefined) this.#pathsAwaitingAccount.delete(localSavePath);
              continue;
            }
            this.#injectFailure('batch-op', target);
            const page = await withSpan(
              'daemon.op',
              { attributes: { 'op.kind': op.kind, 'doc.name': target.documentPath } },
              () =>
                this.#dispatchOp(
                  op,
                  target,
                  op.kind === 'edit' ? (reads.get(op.docId)?.readOrder ?? null) : null,
                ),
            );
            if (page !== undefined) {
              pending.set(cloudNameFold(page.relPath), page);
              continue;
            }
            this.#refusedContentHashes.delete(target.relPath);
            this.#clearIfSettled(target.docId, 'local');
          } catch (err) {
            if (
              (op.kind === 'edit' || op.kind === 'create' || op.kind === 'rename') &&
              err instanceof LocalAccountAdmissionRefused
            )
              await this.#rememberAccountWait(op, diskPath, err.accountId);
            if (isRefusedContent(err) && opContent !== null) {
              this.#refusedContentHashes.set(target.relPath, contentHash(opContent));
            }
            await this.#recordOriginalFailure(target, err, 'batch-op', { content: opContent });
          }
        }
        if (pending.size > 0) await this.#publishInitialPages(pending);
      },
    );
  }

  async #publishInitialPages(pending: Map<string, InitialPage>): Promise<void> {
    const pages = [...pending.values()];
    pending.clear();
    if (this.#stopRequested()) return;
    const prepared = new Map<string, RecoveryOperation | null>();
    const results =
      pages.length > 1
        ? await this.#folderSync.documents.createInitial(
            pages.map(({ docId, relPath, content, permit }) => ({
              relPath,
              permit,
              prepare: async () => {
                if (this.#stopRequested())
                  throw new FolderSyncNotReadyError('stopping', { beforeSend: true });
                prepared.set(
                  relPath,
                  await this.#prepareMint({ docId, documentPath: relPath, relPath }, content),
                );
              },
              saveIdentity: (itemId) =>
                this.#saveCreatedPage(
                  { workspaceId: this.#workspaceId, docId },
                  relPath,
                  prepared.get(relPath) ?? null,
                  itemId,
                ),
            })),
          )
        : null;
    for (const page of pages) {
      const { relPath, content, docId } = page;
      const operation = prepared.get(relPath);
      if (operation === undefined && this.#stopRequested()) continue;
      this.#markedThisTurn.clear();
      try {
        const result = results === null ? undefined : results.get(relPath);
        if (results !== null && result === undefined) throw new FolderSyncOutcomeUnknownError();
        if (result?.kind === 'failed' && operation === undefined) throw result.error;
        if (result?.kind === 'retry' && (await this.#admitDocument(relPath)).kind !== 'admitted')
          continue;
        await this.#mint(relPath, content, docId, {
          initialCreate: page,
          ...(result !== undefined &&
            result.kind !== 'retry' && { grouped: { operation, result } }),
        });
        this.#refusedContentHashes.delete(relPath);
        this.#clearIfSettled(docId, 'local');
      } catch (error) {
        if (isRefusedContent(error)) this.#refusedContentHashes.set(relPath, contentHash(content));
        await this.#recordOriginalFailure(
          { docId, documentPath: relPath, relPath },
          error,
          'batch-op',
          {
            content,
          },
        );
      }
    }
  }

  async #classify(batch: readonly FolderEvent[]): Promise<DetectedOp[]> {
    const vacated = mappingVacated(
      this.#custody,
      this.#workspaceId,
      this.#boundFolder,
      (source, cause) =>
        this.#log.warn(
          { docId: source.docId, relPath: source.relPath, err: cause },
          "a rename pairing check could not tell whether a document's file is gone; the new file syncs as a new document",
        ),
    );
    const detect = (events: readonly FolderEvent[]): Promise<DetectedOp[]> =>
      detectRenames({
        batch: events,
        lookup: aliasAwareLookup(custodyLookup(this.#custody, this.#workspaceId), (relPath) =>
          this.#mappingAt(relPath),
        ),
        identityOf: fileIdentityHint,
        vacated,
      });
    const ops = await detect(batch);
    const search = await this.#movedDestinations(batch, ops);
    if (search === null) return ops;
    const found = new Set(search.destinations.map((event) => pathFold(event.relPath)));
    const classified =
      search.destinations.length === 0
        ? ops
        : (await detect([...batch, ...search.destinations])).flatMap((op): DetectedOp[] => {
            if (op.kind === 'create' && found.has(pathFold(op.toPath))) return [];
            if (op.kind === 'rename' && found.has(pathFold(op.toPath))) {
              return [{ ...op, origin: 'moved-destination' }];
            }
            return [op];
          });
    setActiveSpanAttributes({
      'batch.search_files': search.files,
      'batch.search_read': search.destinations.length,
      'batch.search_unreadable': search.unreadable,
      'batch.search_paired': classified.filter(
        (op) => op.kind === 'rename' && op.origin === 'moved-destination',
      ).length,
    });
    return classified;
  }

  async #movedDestinations(
    batch: readonly FolderEvent[],
    ops: readonly DetectedOp[],
  ): Promise<{ destinations: FolderEvent[]; files: number; unreadable: number } | null> {
    const inodes = new Set<FileId>();
    const sizes = new Set<number>();
    for (const op of ops) {
      if (op.kind !== 'delete') continue;
      const key: DocKey = { workspaceId: this.#workspaceId, docId: op.docId };
      const inode = this.#custody.readMapping(key)?.inode;
      if (inode != null) inodes.add(inode);
      const base = this.#custody.readBase(key);
      if (base !== null) sizes.add(base.baseBytes.byteLength);
    }
    if (inodes.size === 0 && sizes.size === 0) return null;
    const inBatch = new Set(batch.map((event) => pathFold(event.relPath)));
    const discovery = this.#discovery();
    const walk = await walkFolder(this.#boundFolder, discovery.router, discovery.scope);
    this.#reportWalkFailures(walk);
    const destinations: FolderEvent[] = [];
    let unreadable = 0;
    for (const relPath of walk.document) {
      if (this.#inputsClosed()) break;
      if (inBatch.has(pathFold(relPath))) continue;
      if (this.#custody.findMappingByPath(this.#workspaceId, relPath) !== null) continue;
      const admission = await this.#admitDocument(relPath);
      if (admission.kind !== 'admitted') continue;
      const candidate = await readIdentityCandidate(
        this.#boundFolder,
        admission.path,
        inodes,
        sizes,
        this.#docReadFs,
        () => this.#assertDocumentAdmitted(admission.path),
      );
      if (candidate.kind === 'read') {
        destinations.push({
          kind: 'add',
          relPath,
          absPath: candidate.absPath,
          content: candidate.content,
        });
      } else if (candidate.kind === 'unreadable') {
        unreadable++;
        this.#log.warn(
          { relPath, err: candidate.err },
          'a moved-file search could not read a file; if it is the moved document, it syncs as a delete and a create',
        );
      }
    }
    return { destinations, files: walk.document.length, unreadable };
  }

  async #withNewDirectoryContents(batch: readonly FolderEvent[]): Promise<readonly FolderEvent[]> {
    const newDirs = batch.flatMap((event) =>
      event.kind === 'addDir' && !this.#scope.isDirExcluded(event.relPath) ? [event.relPath] : [],
    );
    const roots = newDirs.filter((dir) => !newDirs.some((other) => dir.startsWith(`${other}/`)));
    if (roots.length === 0) return batch;
    return withSpan(
      'daemon.watch.rescan',
      { attributes: { 'rescan.dirs': roots.length } },
      async (span) => {
        const seen = new Set(
          batch.flatMap((event) =>
            event.kind === 'add' || event.kind === 'change' ? [pathFold(event.relPath)] : [],
          ),
        );
        const stale: string[] = [];
        for (const dir of roots) {
          for (const relPath of (await this.#walk(join(this.#boundFolder, dir))).document) {
            const fold = pathFold(relPath);
            if (seen.has(fold) || this.#rescanPending.has(fold)) continue;
            seen.add(fold);
            if (!this.#alreadyCurrent(relPath)) stale.push(relPath);
          }
        }
        const chunk = this.#config.initialScanChunk ?? INITIAL_SCAN_CHUNK;
        if (stale.length > chunk) this.#queueRescan(stale.slice(chunk));
        const { events, refused, unreadable } = await this.#readAdds(stale.slice(0, chunk));
        this.#logRescanRefusals(refused);
        span.setAttributes({
          'rescan.files': stale.length,
          'rescan.read': events.length,
          'rescan.refused': refused.length,
          'rescan.unreadable': unreadable,
          'rescan.deferred': Math.max(0, stale.length - chunk),
        });
        return events.length === 0 ? batch : [...batch, ...events];
      },
    );
  }

  #queueRescan(relPaths: readonly string[]): void {
    for (const relPath of relPaths) this.#rescanPending.add(pathFold(relPath));
    context.with(ROOT_CONTEXT, () => {
      void this.#enqueue(() => this.#ingestRescanned(relPaths)).catch((err) => {
        this.#log.warn(
          { chunkSize: relPaths.length, err: asError(err) },
          'a new directory rescan chunk failed; the inventory pass reads its files',
        );
      });
    });
  }

  async #ingestRescanned(relPaths: readonly string[]): Promise<void> {
    const chunk = this.#config.initialScanChunk ?? INITIAL_SCAN_CHUNK;
    const now = relPaths.slice(0, chunk);
    const later = relPaths.slice(chunk);
    for (const relPath of now) this.#rescanPending.delete(pathFold(relPath));
    if (this.#inputsClosed()) {
      for (const relPath of later) this.#rescanPending.delete(pathFold(relPath));
      return;
    }
    try {
      const { events, refused } = await this.#readAdds(
        now.filter((relPath) => !this.#alreadyCurrent(relPath)),
      );
      this.#logRescanRefusals(refused);
      if (events.length > 0) await this.#processBatch(events, true);
    } finally {
      if (later.length > 0) this.#queueRescan(later);
    }
  }

  #alreadyCurrent(relPath: string): boolean {
    const mapping = this.#custody.findMappingByPath(this.#workspaceId, relPath);
    return mapping !== null && hintsMatch(mapping, this.#hints(relPath));
  }

  async #readAdds(relPaths: readonly string[]): Promise<{
    readonly events: FolderEvent[];
    readonly refused: readonly ReadEscapeError[];
    readonly unreadable: number;
  }> {
    const events: FolderEvent[] = [];
    const refused: ReadEscapeError[] = [];
    let unreadable = 0;
    try {
      for (const relPath of relPaths) {
        let admission: DocumentAdmission;
        try {
          admission = await this.#admitDocument(relPath);
        } catch (error) {
          if (error instanceof ReadEscapeError) refused.push(error);
          else {
            unreadable++;
            this.#log.warn(
              { relPath, err: error },
              'a folder scan could not read a file; the inventory pass reads it once it is readable',
            );
          }
          continue;
        }
        if (admission.kind !== 'admitted') continue;
        const { target: local, observation } = await this.#readObserved(admission.path);
        switch (local.kind) {
          case 'found':
            events.push({
              kind: 'add',
              relPath,
              absPath: local.absPath,
              content: local.text,
              observation,
            });
            break;
          case 'refused':
            refused.push(new ReadEscapeError(relPath, local.refusal));
            break;
          case 'undetermined':
            unreadable++;
            this.#log.warn(
              { relPath, err: local.cause },
              'a folder scan could not read a file; the inventory pass reads it once it is readable',
            );
            break;
          case 'absent':
          case 'unadmitted':
            break;
        }
      }
    } catch (error) {
      this.#releaseObservations(events);
      throw error;
    }
    return { events, refused, unreadable };
  }

  #logRescanRefusals(refused: readonly ReadEscapeError[]): void {
    for (const refusal of refused) {
      this.#log.warn(
        { relPath: refusal.relPath, refusal: refusal.refusal },
        'a new directory rescan refused to read a file; it syncs once it is a regular file inside the folder',
      );
    }
  }

  async #dispatchOp(
    op: DetectedOp,
    target: OpTarget,
    readOrder: number | null,
  ): Promise<InitialPage | undefined> {
    const destination =
      op.kind === 'edit' ? op.relPath : op.kind === 'delete' ? op.fromPath : op.toPath;
    const admission = await this.#admitDocument(destination);
    if (admission.kind !== 'admitted') return;
    const from = op.kind === 'rename' ? await this.#admitDocument(op.fromPath) : admission;
    if (from.kind !== 'admitted') return;
    switch (op.kind) {
      case 'edit':
        await this.#handleEdit(op.docId, admission.path, op.content, readOrder);
        return;
      case 'create':
        return this.#handleCreate(admission.path, op.content, op.toInode, target.docId, 'group');
      case 'rename':
        setActiveSpanAttributes({ 'rename.match': op.pairedBy, 'rename.origin': op.origin });
        await this.#handleRename(op.docId, from.path, admission.path, op.content, op.toInode);
        return;
      case 'delete':
        await this.#handleDelete(op.docId, admission.path);
        return;
    }
  }

  async #admitLocalSave(target: OpTarget, origin: LocalSaveOrigin): Promise<void> {
    const path = pathFold(target.relPath);
    try {
      await this.#admitOriginal(target, origin);
    } catch (error) {
      if (
        !(
          error instanceof LocalAccountAdmissionRefused ||
          error instanceof OriginalAdmissionGated ||
          isSafetyRefusal(error)
        )
      )
        this.#pathsAwaitingAccount.delete(path);
      throw error;
    }
    this.#pathsAwaitingAccount.delete(path);
  }

  async #handleEdit(
    docId: string,
    relPath: AdmittedDocumentPath,
    content: string,
    readOrder: number | null,
  ): Promise<void> {
    const key: DocKey = { workspaceId: this.#workspaceId, docId };
    if (!(await this.#settlePendingPublication(key))) {
      if (this.#custody.hasPublicationAbsence(key)) this.#queuePublicationAbsence(key);
      return;
    }
    if (this.#custody.readConflicts(key).length > 0) return;
    await this.#admitLocalSave({ docId, documentPath: relPath, relPath }, 'local-edit');
    let binding = await this.#ensureBinding(docId, relPath);
    if (binding === null) {
      const recovered = await this.#reconcileMissingCloudDocument(key, relPath);
      if (recovered.kind === 'present') {
        binding = recovered.binding;
      } else {
        if (recovered.kind === 'missing') this.#recordModifyDelete(key, relPath, content);
        this.#markConsumed(relPath, encoder.encode(content), readOrder);
        return;
      }
    }
    if (!binding.conn.isSynced && mergesTextLines(relPath)) {
      throw new CollaborationUnavailableError(binding.documentPath);
    }

    const baseText = this.#agreedBase(key, binding);
    const server = binding.conn.readSource();
    if (baseText === null || server === baseText) {
      const decision = decideLocalPush(baseText ?? server, content);
      setActiveSpanAttributes({
        'edit.path': decision.kind === 'push' ? 'push' : 'emptying-conflict',
      });
      if (decision.kind === 'push') {
        if (server !== content) this.#pushSource(binding, relPath, content);
        this.#markConsumed(relPath, encoder.encode(content), readOrder);
        await this.#settleAfterPush(key, binding, relPath, content);
      } else {
        this.#custody.recordConflict(key, decision.record, this.#nextSeq(key));
        this.#markConsumed(relPath, encoder.encode(content), readOrder);
        await this.#materialize(
          key,
          binding.documentPath,
          relPath,
          binding.conn.snapshot(),
          server,
          encoder.encode(content),
        );
        this.#markConflict(docId, relPath, decision.record.reason, 'both-modified');
      }
      return;
    }
    setActiveSpanAttributes({ 'edit.path': 'merge' });
    await this.#merge(key, binding, relPath, baseText, content, server, readOrder);
  }

  async #discoverMissingCloudDocument(
    key: DocKey,
    relPath: string,
  ): Promise<CloudDocumentDiscovery> {
    const documentPath = relPath;
    try {
      if (this.#cloudDiscovery === null && !this.#listingBackoff.admit())
        return { kind: 'inconclusive', error: new CollaborationUnavailableError(documentPath) };
      this.#cloudDiscovery ??= this.#readCountedListing((raw) =>
        parseServerListingWithCompleteness(raw, this.#listingRouter(), this.#hostNames),
      ).then((parsed) => {
        this.#learnCloudNames(parsed.listing);
        return { ...parsed, identities: new Map<string, Promise<string | null>>() };
      });
      const discovery = await this.#cloudDiscovery;
      const { listing, identities } = discovery;
      const spelling = this.#spellAsCloud(documentPath);
      const present = listing.documents.find((document) => document.relPath === spelling);
      if (present !== undefined)
        return {
          kind: pathFold(present.relPath) === pathFold(relPath) ? 'present' : 'renamed',
          document: present,
        };
      if (listing.skippedPaths.some((path) => pathFold(path) === pathFold(documentPath)))
        return { kind: 'inconclusive', error: new CollaborationUnavailableError(documentPath) };
      const boundNames = new Set(
        this.#custody
          .allMappings(this.#workspaceId)
          .map((mapping) =>
            pathFold(this.#bindings.get(mapping.docId)?.documentPath ?? mapping.relPath),
          ),
      );
      const candidates = listing.documents.filter(
        (document) =>
          !boundNames.has(pathFold(document.relPath)) && this.#docFilter(document.relPath),
      );
      const discovered = await mapWithConcurrency(
        candidates,
        RECONCILE_FETCH_CONCURRENCY,
        async (document) => {
          try {
            let identity = identities.get(document.relPath);
            if (identity === undefined) {
              identity =
                document.docId === null
                  ? this.#remoteCloudIdentity(document.relPath)
                  : Promise.resolve(document.docId);
              identities.set(document.relPath, identity);
            }
            return { document, identity: await identity };
          } catch (error) {
            return asError(error);
          }
        },
      );
      const savedIdentity = this.#savedCloudIdentity(key);
      const matches = discovered.flatMap((result) =>
        !(result instanceof Error) && savedIdentity !== null && result.identity === savedIdentity
          ? [result.document]
          : [],
      );
      const [match] = matches;
      if (match !== undefined && matches.length === 1) return { kind: 'renamed', document: match };
      const probeError = discovered.find((result) => result instanceof Error);
      if (probeError !== undefined) return { kind: 'inconclusive', error: probeError };
      const uncertainty = !discovery.documentRowsComplete
        ? 'the listing contains incomplete document rows'
        : matches.length > 1
          ? 'multiple documents match the saved identity'
          : discovered.some((result) => !(result instanceof Error) && result.identity === null)
            ? 'candidate metadata is missing'
            : null;
      if (uncertainty !== null)
        return {
          kind: 'inconclusive',
          error: new CollaborationUnavailableError(
            documentPath,
            `Cannot locate '${documentPath}' because ${uncertainty}; it will be retried.`,
          ),
        };
      return { kind: 'missing' };
    } catch (error) {
      return { kind: 'inconclusive', error: asError(error) };
    }
  }

  async #reconcileMissingCloudDocument(
    key: DocKey,
    relPath: AdmittedDocumentPath,
    seenOnDisk = true,
  ): Promise<MissingCloudDocumentRecovery> {
    const discovery = await this.#discoverMissingCloudDocument(key, relPath);
    if (this.#holdClosed()) throw new OriginalAdmissionGated();
    switch (discovery.kind) {
      case 'present': {
        const documentPath = discovery.document.relPath;
        this.#noteCloudPath(documentPath);
        const conn = await this.#bindReplica(key, documentPath, relPath);
        if (conn === null) {
          if (
            await this.#rebindReplacedDoc(
              { docId: key.docId, documentPath, relPath },
              seenOnDisk,
              null,
            )
          )
            this.#clearIfSettled(key.docId, 'server');
          return { kind: 'replaced' };
        }
        const binding = this.#register(key.docId, documentPath, relPath, conn);
        this.#adoptRecoveredPush(binding);
        return { kind: 'present', binding };
      }
      case 'renamed': {
        const mapping = this.#custody.readMapping(key);
        if (mapping === null) throw new CollaborationUnavailableError(relPath);
        this.#noteCloudPath(discovery.document.relPath);
        await this.#applyServerRename(
          {
            docId: key.docId,
            cloudPath: relPath,
            relPath,
            remoteRevision: mapping.remoteRevision,
          },
          discovery.document.relPath,
        );
        if (this.#custody.readMapping(key)?.relPath !== discovery.document.relPath)
          throw new CollaborationUnavailableError(discovery.document.relPath);
        return { kind: 'renamed' };
      }
      case 'missing':
        return { kind: 'missing' };
      case 'inconclusive':
        throw discovery.error;
      default: {
        const exhaustive: never = discovery;
        return exhaustive;
      }
    }
  }

  async #createTarget(relPath: string, content: string): Promise<OpTarget> {
    const documentPath = relPath;
    const local = await this.#readAdmittedLocal(relPath);
    if (local === null || local.text !== content)
      throw new OriginalAdmissionRefused('Local creation changed before admission');
    const accountId = this.#accountId();
    if (accountId === null)
      throw new LocalAccountAdmissionRefused('Local creation has no current account', {
        accountId: null,
        deferred: false,
      });
    const owner = this.#custody.recoverySubjectForFile({
      workspaceId: this.#workspaceId,
      accountId,
      bindingId: this.#config.stateDir,
      fileIdentity: local.file.fileIdentity,
      fileBirth: this.#observedBirth(relPath, local.file),
    });
    if (owner !== null) this.#stuck.relocate(owner.docId, relPath);
    return {
      docId:
        owner?.docId ??
        (await this.#conflictFiledAt(relPath)) ??
        this.#documentKeyFor(documentPath),
      documentPath,
      relPath,
    };
  }

  async #conflictFiledAt(relPath: string): Promise<string | null> {
    const fold = cloudNameFold(relPath);
    for (const entry of this.#stuck.all()) {
      if (
        !isDocStuckSubject(entry.docId) ||
        entry.reason !== 'conflict' ||
        entry.relPath === relPath ||
        cloudNameFold(entry.relPath) !== fold
      )
        continue;
      const spelling = await resolveDiskSpelling(this.#boundFolder, entry.relPath);
      if (spelling.kind === 'found' && spelling.relPath === relPath) return entry.docId;
    }
    return null;
  }

  async #handleCreate(
    relPath: AdmittedDocumentPath,
    content: string,
    inode: FileId | null,
    docId: string,
    mode: 'group' | 'single',
  ): Promise<InitialPage | undefined> {
    const minted = this.#mappingAt(relPath);
    if (minted !== null) {
      setActiveSpanAttributes({ 'create.resolution': 'already-mapped' });
      if (minted.contentHash === contentHash(content)) return;
      const admitted = await this.#admitDocument(minted.relPath);
      if (admitted.kind !== 'admitted') throw new DocumentAdmissionRefused();
      await this.#handleEdit(minted.docId, admitted.path, content, null);
      return;
    }
    const textSibling = await this.#releaseTextSiblingOf(relPath);
    if (textSibling !== 'none') {
      setActiveSpanAttributes({ 'create.resolution': `text-sibling-${textSibling}` });
      if (textSibling === 'released') await this.#mint(relPath, content);
      return;
    }
    const documentPath = relPath;
    const key: DocKey = { workspaceId: this.#workspaceId, docId };
    await this.#admitLocalSave({ docId, documentPath, relPath }, 'local-create');
    const refused = pagePathRefusal(relPath);
    if (refused !== null) throw refused;
    const create = { ...(docId === documentPath ? {} : { docId }), relPath, content, inode };
    const unlisted =
      this.#lifecycle.kind === 'waiting-for-initial-scan' &&
      this.#listedCloud &&
      !this.#serverDocPaths.has(documentPath);
    const resolution = await this.#collision.resolve(
      create,
      this.#nextSeq(key),
      unlisted ? 'unlisted' : 'lookup',
    );
    setActiveSpanAttributes({ 'create.resolution': resolution.kind });
    switch (resolution.kind) {
      case 'no-collision':
        if (
          unlisted &&
          mode === 'group' &&
          docId === documentPath &&
          textSiblingOfPage(relPath) === undefined
        ) {
          const permit = this.#gate.require('remote-document-create', { relPath });
          return { docId, relPath, content, inode, permit };
        }
        await this.#mint(relPath, content, docId, unlisted ? { initialCreate: create } : {});
        return;
      case 'adopted': {
        const conn = await this.#bind(documentPath, relPath);
        this.#register(resolution.docId, documentPath, relPath, conn);
        return;
      }
      case 'conflict-copy':
      case 'refused':
        return;
    }
  }

  async #releaseTextSiblingOf(
    pagePath: AdmittedDocumentPath,
  ): Promise<'none' | 'released' | 'pending'> {
    const textPath = textSiblingOfPage(pagePath);
    if (textPath === undefined) return 'none';
    const sibling = this.#custody.findMappingByPath(this.#workspaceId, textPath);
    if (sibling === null) return 'none';
    const key: DocKey = { workspaceId: this.#workspaceId, docId: sibling.docId };
    if (this.#conflictOpen(sibling.docId) || this.#custody.readPublication(key) !== null)
      return 'pending';
    const admitted = await this.#admitDocument(textPath);
    if (admitted.kind !== 'admitted') return 'pending';
    const local = await this.#readLocal(admitted.path);
    if (local === null) return 'pending';
    if ((await this.#cloudTextOf(sibling.docId, textPath)) !== local.text) return 'pending';
    return 'released';
  }

  async #yieldTextDocumentsToCloudPages(
    records: readonly AssetRecord[],
    uploads: readonly ListedUpload[],
  ): Promise<void> {
    const pageOf = new Map<string, string>();
    for (const pagePath of this.#serverDocPaths) {
      const textPath = textSiblingOfPage(pagePath);
      if (textPath !== undefined) pageOf.set(textPath, pagePath);
    }
    const storedAt = new Map(records.map((record) => [pathFold(record.path), record]));
    const uploadedAt = new Set(uploads.map((upload) => pathFold(upload.path)));
    for (const mapping of this.#custody.allMappings(this.#workspaceId)) {
      if (this.#inputsClosed()) return;
      const pagePath = pageOf.get(mapping.relPath);
      if (pagePath === undefined) continue;
      if (this.#pendingTextSiblingConversion(mapping.relPath, pagePath)) continue;
      const fold = pathFold(mapping.relPath);
      const record = storedAt.get(fold);
      try {
        if (record === undefined && !uploadedAt.has(fold))
          await this.#followCloudMoveToPage(mapping, pagePath);
        else await this.#yieldTextDocument(mapping, record);
      } catch (error) {
        this.#failOp(
          {
            docId: mapping.docId,
            documentPath: mapping.relPath,
            relPath: mapping.relPath,
          },
          error,
          'reconcile-doc',
        );
      }
    }
  }

  #pendingTextSiblingConversion(textPath: string, pagePath: string): boolean {
    const batches = this.#folderSync.session.journal.unacknowledged();
    return batches.some(
      (batch) =>
        batch.origin === 'automatic' &&
        batch.operations.some(
          (entry) =>
            entry.remote === 'applied' &&
            entry.localPhase === 'pending' &&
            entry.operation.kind === 'document_create' &&
            entry.operation.path === pagePath &&
            entry.receipt?.item.kind === 'asset' &&
            entry.receipt.result.state === 'present' &&
            entry.receipt.result.path === textPath,
        ),
    );
  }

  async #yieldTextDocument(
    mapping: DocMappingWithId,
    record: AssetRecord | undefined,
  ): Promise<void> {
    const key: DocKey = { workspaceId: this.#workspaceId, docId: mapping.docId };
    if (this.#custody.readPublication(key) !== null) return;
    const base = this.#readBaseText(key);
    const local = await readStableFileDigest(join(this.#boundFolder, mapping.relPath));
    this.#dropBinding(mapping.docId);
    this.#advanceBaseline(
      { docId: mapping.docId, documentPath: mapping.relPath, relPath: mapping.relPath },
      () => {
        this.#custody.purgeDoc(key);
        this.#stuck.clear(mapping.docId, 'local');
        if (record === undefined || base === null || local === null) return;
        if (local.sha256 !== contentHash(base)) return;
        this.#assets.settleYieldedDocument(record, mapping.relPath as RelPath, local);
      },
    );
  }

  async #followCloudMoveToPage(mapping: DocMappingWithId, pagePath: string): Promise<void> {
    const key: DocKey = { workspaceId: this.#workspaceId, docId: mapping.docId };
    if (this.#custody.readPublication(key) !== null) return;
    const routing = this.#routingMovingTo(pagePath);
    const source = await this.#admitDocument(mapping.relPath, routing);
    const destination = await this.#admitDocument(pagePath);
    if (source.kind !== 'admitted' || destination.kind !== 'admitted') return;
    await this.#moveToCloudPath(key, source.path, mapping.relPath, {
      relPath: destination.path,
      documentPath: pagePath,
      base: this.#readBaseText(key),
      routing,
    });
  }

  async #followCloudMovesToText(): Promise<void> {
    for (const mapping of this.#custody.allMappings(this.#workspaceId)) {
      if (this.#inputsClosed()) return;
      const textPath = textSiblingOfPage(mapping.relPath);
      const documentPath = mapping.relPath;
      if (textPath === undefined || !this.#serverDocPaths.has(textPath)) continue;
      const key: DocKey = { workspaceId: this.#workspaceId, docId: mapping.docId };
      try {
        if (this.#custody.readPublication(key) !== null) continue;
        const source = await this.#admitDocument(mapping.relPath);
        const destination = await this.#admitDocument(textPath);
        if (source.kind !== 'admitted' || destination.kind !== 'admitted') continue;
        await this.#moveToCloudPath(key, source.path, documentPath, {
          relPath: destination.path,
          documentPath: textPath,
          base: this.#readBaseText(key),
        });
      } catch (error) {
        this.#failOp(
          { docId: mapping.docId, documentPath, relPath: mapping.relPath },
          error,
          'reconcile-doc',
        );
      }
    }
  }

  async #cloudTextOf(docId: string, relPath: string): Promise<string | null> {
    const binding = this.#bindings.get(docId);
    if (binding !== undefined) return binding.conn.readSource();
    return (await this.#reader.fetchServerDoc(relPath, relPath))?.content ?? null;
  }

  async #handleRename(
    docId: string,
    fromPath: AdmittedDocumentPath,
    toPath: AdmittedDocumentPath,
    content: string,
    inode: FileId | null,
  ): Promise<void> {
    assertCloudDocumentSize(content);
    const key: DocKey = { workspaceId: this.#workspaceId, docId };
    if (this.#custody.readPublication(key) !== null && !(await this.#settlePendingPublication(key)))
      return;
    await this.#admitOriginal(
      { docId, documentPath: fromPath, relPath: fromPath },
      LOCAL_RENAME_ORIGIN,
    );
    if (replacedAcrossKinds(fromPath, toPath))
      return this.#replaceAcrossKinds(docId, fromPath, toPath, content, inode);
    await this.#renameSync.propagateDiskRename(
      { docId, fromPath, toPath, contentHash: contentHash(content) },
      this.#nextSeq(key),
    );
    this.#cancelPublicationAbsence(key);
    this.#stuck.relocate(docId, toPath);
    this.#emit({ kind: 'renamed', from: fromPath, to: toPath, direction: 'local' });
    this.#reannounceOutstanding(docId, { documentPath: toPath, relPath: toPath });
    this.#dropBinding(docId);
    if (textSiblings(fromPath, toPath)) this.#noteCloudPath(toPath, fromPath);
    const conn = await this.#bind(toPath, toPath);
    this.#register(docId, toPath, toPath, conn);

    if (conn.readSource() !== content) await this.#handleEdit(docId, toPath, content, null);
  }

  #noteCloudPath(relPath: string, replaces?: string): void {
    const paths = new Set(this.#serverDocPaths).add(relPath);
    if (replaces !== undefined) paths.delete(replaces);
    this.#serverDocPaths = paths;
  }

  async #replaceAcrossKinds(
    docId: string,
    fromPath: AdmittedDocumentPath,
    toPath: AdmittedDocumentPath,
    content: string,
    inode: FileId | null,
  ): Promise<void> {
    const key: DocKey = { workspaceId: this.#workspaceId, docId };
    if (this.#conflictOpen(docId, fromPath) || this.#custody.readConflicts(key).length > 0) return;
    await this.#handleCreate(
      toPath,
      content,
      inode,
      (await this.#createTarget(toPath, content)).docId,
      'single',
    );
    if (!(await this.#cloudHoldsAt(toPath, content, docId))) return;
    try {
      await this.#handleDelete(docId, fromPath);
    } catch (err) {
      this.#failOp({ docId, documentPath: fromPath, relPath: fromPath }, err, 'batch-op');
      return;
    }
    this.#clearIfSettled(docId, 'local');
  }

  async #cloudHoldsAt(relPath: string, content: string, otherThan: string): Promise<boolean> {
    const mapping = this.#mappingAt(relPath);
    if (
      mapping === null ||
      mapping.docId === otherThan ||
      mapping.contentHash !== contentHash(content) ||
      this.#conflictOpen(mapping.docId, relPath) ||
      this.#custody.readConflicts({ workspaceId: this.#workspaceId, docId: mapping.docId }).length >
        0
    )
      return false;
    const binding = this.#bindings.get(mapping.docId);
    if (binding === undefined) return false;
    await binding.conn.waitForIdle(this.#config.syncTimeoutMs ?? 10_000);
    return binding.conn.readSource() === content;
  }

  async #handleDelete(docId: string, fromPath: AdmittedDocumentPath): Promise<void> {
    const key: DocKey = { workspaceId: this.#workspaceId, docId };
    if (this.#conflictOpen(docId, fromPath) || this.#custody.readPublication(key) !== null) return;
    await this.#admitOriginal(
      { docId, documentPath: fromPath, relPath: fromPath },
      LOCAL_DELETE_ORIGIN,
    );
    this.#custody.readPublicationAbsence(key);
    const outstanding = this.#outstandingPush.get(docId);
    const retainedText =
      outstanding?.kind === 'pending' || outstanding?.kind === 'rebased'
        ? outstanding.content
        : outstanding?.kind === 'unidentified'
          ? this.#replicaText(key)
          : null;
    const dropped = this.#dropBinding(docId, 'by-caller');
    const droppedPush = dropped !== null && dropped.kind !== 'landed';
    const fenceDropped = (phase: 'before' | 'after'): void => {
      if (!droppedPush) return;
      try {
        this.#unacked.fence(docId);
      } catch (err) {
        this.#log.error(
          { docId, relPath: fromPath, err: asError(err) },
          phase === 'before'
            ? 'could not fence a dropped push before reporting it'
            : 'could not re-fence a dropped push after reporting it',
        );
      }
    };
    const preserveDropped = async (): Promise<void> => {
      if (!droppedPush) return;
      const stamp = `delete/${trashStamp()}`;
      let custodyRetained = false;
      let trashRetained = false;
      if (retainedText !== null) {
        try {
          this.#custody.captureFile(
            key,
            fromPath,
            encoder.encode(retainedText),
            `delete-unsent:${stamp}`,
          );
          custodyRetained = true;
        } catch (err) {
          this.#log.warn(
            { docId, relPath: fromPath, store: 'custody', err: asError(err) },
            'could not capture a dropped push in custody before reporting it',
          );
        }
        try {
          await this.#trash.preserveText(`${fromPath}.unsent`, stamp, retainedText);
          trashRetained = true;
        } catch (err) {
          this.#log.warn(
            { docId, relPath: fromPath, store: 'trash', err: asError(err) },
            'could not preserve a dropped push in trash before reporting it',
          );
        }
      }
      if (!custodyRetained && !trashRetained)
        this.#log.error(
          { docId, relPath: fromPath },
          'dropped push could not be retained before reporting it',
        );
    };
    let outcome: LocalDeleteOutcome;
    try {
      outcome = await this.#deleteSync.resolveLocalDelete(
        { docId, relPath: fromPath },
        this.#nextSeq(key),
      );
    } catch (err) {
      if (droppedPush) {
        await preserveDropped();
        fenceDropped('before');
      }
      if (dropped !== null) this.#emitPushDropped(dropped);
      throw err;
    }
    setActiveSpanAttributes({ 'delete.outcome': outcome.kind });
    if (outcome.kind === 'propagated') {
      this.#emit({ kind: 'deleted', relPath: fromPath, direction: 'local', trashedPath: null });
    } else if (outcome.kind !== 'kept' && dropped !== null) this.#emitPushDropped(dropped);
    if (outcome.kind === 'kept') {
      this.#cancelPublicationAbsence(key);
      if (droppedPush) {
        await preserveDropped();
        fenceDropped('before');
      }
      if (dropped !== null) this.#emitPushDropped(dropped);
      const documentPath = fromPath;
      try {
        const conn = await this.#bind(documentPath, fromPath);
        this.#register(docId, documentPath, fromPath, conn);
        const materialized = await this.#materialize(
          key,
          documentPath,
          fromPath,
          conn.snapshot(),
          conn.readSource(),
          null,
        );
        if (materialized === 'written') {
          try {
            this.#unacked.acknowledge(docId);
          } catch (err) {
            this.#log.error(
              { docId, relPath: fromPath, err: asError(err) },
              'could not settle a dropped push after Cloud rematerialization',
            );
          }
        } else if (droppedPush) fenceDropped('after');
      } catch (err) {
        fenceDropped('after');
        throw err;
      }
    }
  }

  async #merge(
    key: DocKey,
    binding: Binding,
    relPath: AdmittedDocumentPath,
    base: string,
    ours: string,
    theirs: string,
    readOrder: number | null,
  ): Promise<void> {
    const input: ReconcileInput = { documentPath: binding.documentPath, base, ours, theirs };
    return withSpan(
      'daemon.merge',
      { attributes: { 'doc.name': binding.documentPath } },
      async (span) => {
        this.#injectFailure('merge', {
          documentPath: binding.documentPath,
          relPath,
        });
        const outcome = evaluateMerge(input, documentReconciler(relPath));
        const decision = decideApply(input, outcome);
        countMergeOutcome(outcome.kind);
        span.setAttributes({
          'merge.outcome': outcome.kind,
          'merge.decision': decision.kind,
          ...(outcome.kind === 'refused' && { 'merge.refuse_reason': outcome.reason }),
        });
        if (decision.kind === 'conflict' || decision.kind === 'quarantine') {
          span.setStatus({ code: SpanStatusCode.ERROR, message: `merge ${decision.kind}` });
        }
        await this.#applyMergeDecision(
          key,
          binding,
          relPath,
          decision,
          encoder.encode(ours),
          readOrder,
        );
      },
    );
  }

  async #applyMergeDecision(
    key: DocKey,
    binding: Binding,
    relPath: AdmittedDocumentPath,
    decision: ReturnType<typeof decideApply>,
    accounted: Uint8Array,
    readOrder: number | null,
  ): Promise<void> {
    switch (decision.kind) {
      case 'apply': {
        if (binding.conn.readSource() !== decision.newContent) {
          this.#pushBeforeLanding(binding, relPath, decision.newContent);
        }
        this.#markConsumed(relPath, accounted, readOrder);
        await this.#materialize(
          key,
          binding.documentPath,
          relPath,
          binding.conn.snapshot(),
          decision.newContent,
          accounted,
        );
        return;
      }
      case 'conflict':
        this.#custody.recordConflict(key, decision.record, this.#nextSeq(key));
        this.#markConsumed(relPath, accounted, readOrder);
        this.#markConflict(key.docId, relPath, decision.record.reason, 'both-modified');
        return;
      case 'quarantine':
        this.#custody.recordQuarantine(key, decision.status);
        this.#markStuck({
          docId: key.docId,
          relPath,
          reason: 'cloud-conflict-markers',
          owner: 'user',
          detail: decision.status.reason,
        });
        return;
      case 'noop':
        return;
    }
  }

  #scheduleServerChange(docId: string): void {
    const moved = this.#bindings.get(docId)?.documentPath;
    if (moved !== undefined) this.#cloudMoves.set(pathFold(moved), Date.now());
    if (this.#stopRequested() || this.#serverChangeTimers.has(docId)) return;
    this.#serverChangeTimers.set(
      docId,
      setTimeout(() => {
        this.#serverChangeTimers.delete(docId);
        this.#runServerChange(docId);
      }, SERVER_CHANGE_COALESCE_MS),
    );
  }

  #runServerChange(docId: string): void {
    context.with(ROOT_CONTEXT, () => {
      void this.#enqueue(async () => {
        if (this.#bindings.has(docId)) return this.#onServerChange(docId);
        this.#oweServerChange(docId);
        return false;
      }).catch((err) => {
        this.#failOp(this.#targetForDocId(docId), err, 'server-change');
      });
    });
  }

  #oweServerChange(docId: string): void {
    this.#custody.updateRemoteRevision({ workspaceId: this.#workspaceId, docId }, null);
    this.#signalledDocs.add(this.#targetForDocId(docId).documentPath);
    this.#requestReconcile();
  }

  #clearServerChangeTimer(docId: string): boolean {
    const timer = this.#serverChangeTimers.get(docId);
    if (timer === undefined) return false;
    clearTimeout(timer);
    this.#serverChangeTimers.delete(docId);
    return true;
  }

  #dropServerChanges(): void {
    for (const timer of this.#serverChangeTimers.values()) clearTimeout(timer);
    this.#serverChangeTimers.clear();
  }

  async #onServerChange(docId: string, confirmingNamespace = false): Promise<boolean> {
    const binding = this.#bindings.get(docId);
    if (binding === undefined || this.#inputsClosed()) return false;
    const admission = await this.#admitDocument(binding.relPath);
    if (admission.kind !== 'admitted') return false;
    const relPath = admission.path;
    binding.lastUsed = ++this.#bindingClock;
    if (this.#originalOperations.get(docId)?.phase.kind === 'namespace-refresh') return false;
    if (
      this.#holdDefers('incoming-change', { docId, documentPath: binding.documentPath }) ||
      this.#diskFull.held
    )
      return false;
    if (this.#conflictOpen(docId, binding.documentPath)) return false;
    const key: DocKey = { workspaceId: this.#workspaceId, docId };
    if (this.#settlingOnly() && !this.#incomingMayLand(key, binding.relPath)) {
      this.#deferWhileHeld('incoming-change', { docId, documentPath: binding.documentPath });
      return false;
    }
    this.#markedThisTurn.clear();
    if (!(await this.#settlePendingPublication(key))) return false;
    this.#ackOutstanding(docId, binding.documentPath, relPath, binding.conn);
    const server = binding.conn.readSource();
    if (this.#quarantineBlocks(key, binding.relPath, server)) return false;
    const base = this.#agreedBase(key, binding) ?? '';
    if (server === base) return true;
    const incident = this.#stuck.get(docId);
    const retryingUntilResolved = incident !== null && retriesUntilResolved(incident);
    if (confirmingNamespace && retryingUntilResolved && !this.#originalOperations.has(docId)) {
      this.#requestReconcile();
      return false;
    }
    if (retryingUntilResolved)
      await this.#admitOriginal(
        this.#targetForDocId(docId),
        'server-change',
        undefined,
        undefined,
        'server-change',
      );
    const currentIdentity = await this.#remoteCloudIdentity(
      this.#serverPathOf(binding.documentPath, binding.relPath),
    );
    const admitted = this.#originalOperations.get(docId);
    if (admitted?.phase.kind === 'metadata-probe') admitted.phase = { kind: 'server-change' };
    const savedIdentity = this.#savedCloudIdentity(key);
    if (currentIdentity === null || (savedIdentity !== null && currentIdentity !== savedIdentity)) {
      if (retryingUntilResolved && admitted !== undefined) {
        admitted.phase = { kind: 'namespace-refresh' };
      } else if (currentIdentity === null) {
        this.#requestReconcile();
      } else {
        this.#onLineageRefused(docId, binding.conn);
      }
      return false;
    }
    if (!retryingUntilResolved)
      await this.#admitOriginal(this.#targetForDocId(docId), 'server-change');

    return withSpan(
      'daemon.server_change',
      { attributes: { 'doc.name': binding.documentPath } },
      async (span) => {
        this.#injectFailure('server-change', this.#targetForDocId(docId));
        const { local, readOrder } = await this.#readOrdered(relPath);
        const server = binding.conn.readSource();
        if (this.#quarantineBlocks(key, binding.relPath, server)) return false;
        if (local?.text === server && this.#outstandingPush.has(docId)) return true;
        const cleanIncoming =
          local !== null &&
          local.text === base &&
          this.#incomingMayLand(key, binding.relPath) &&
          this.#gate.checkRoot() === 'intact';
        if (this.#settlingOnly() && !cleanIncoming) {
          span.setAttributes({ 'server_change.action': 'deferred' });
          this.#deferWhileHeld('incoming-change', { docId, documentPath: binding.documentPath });
          return false;
        }
        if (local === null || local.text === base) {
          span.setAttributes({ 'server_change.action': 'materialize' });
          await this.#materialize(
            key,
            binding.documentPath,
            relPath,
            binding.conn.snapshot(),
            server,
            local?.bytes ?? null,
            undefined,
            cleanIncoming,
          );
        } else {
          span.setAttributes({ 'server_change.action': 'merge' });
          await this.#merge(key, binding, relPath, base, local.text, server, readOrder);
        }
        this.#clearIfSettled(docId, 'server');
        return !this.#custody.hasPublicationAbsence(key);
      },
    );
  }

  async #doReconcile(confirmingNamespace = false): Promise<void> {
    if (this.#inputsClosed()) return;
    if (this.#holdClosed()) {
      await this.#clearStuckOfPagesGoneEverywhere();
      await this.#recordHeldSaveConflictsDuringReview();
      return;
    }
    const excludedDownloads = this.#stuck
      .all()
      .map((entry) => this.#excludedDownloadIncident(entry))
      .filter((entry) => entry !== undefined);
    const listed = await this.#listServer();
    if (listed === null) {
      if (!this.#effectsClosed()) await this.#assets.tick(null);
      return;
    }
    if (this.#documentRecoveryProvider.kind === 'unknown') await this.#discoverLiveness();
    const { listing, claimed, canRetireMissingDownloads, readEpoch } = listed;
    this.#projectInboundRefusals(listing.inboundFloor, listing.unsupportedNames);
    const cloudPaths = [
      ...listing.assets.map((asset) => asset.path),
      ...listing.uploads.map((upload) => upload.path),
      ...listing.folders,
      ...listing.documents.map((document) => document.relPath),
    ];
    this.#cloudNames = cloudNameFolds(cloudPaths);
    const serverNames = new Set(listing.documents.map(({ relPath }) => relPath));
    const listedSkillFiles = listing.documents
      .map((document) => document.relPath)
      .filter((relPath) => relPath.endsWith('/SKILL.md'));
    if (listedSkillFiles.join('\n') !== this.#listedSkillFiles.join('\n')) {
      this.#listedSkillFiles = listedSkillFiles;
      this.#scope.refreshInPlaceSkillDirs();
    }
    const skippedFolds = new Set(listing.skippedPaths.map(pathFold));
    const indexTotal = [...serverNames].filter((name) => this.#docFilter(name)).length;
    const wasInitial = this.#initialMaterialization;
    try {
      await this.#yieldTextDocumentsToCloudPages(listing.assets, listing.uploads);
      await this.#followCloudMovesToText();
      const excludedRevisitPass = new Set<string>();
      this.#excludedRevisitPass = excludedRevisitPass;
      await this.#reconcileAgainst(
        serverNames,
        skippedFolds,
        indexTotal,
        claimed,
        canRetireMissingDownloads ? excludedDownloads : [],
        { confirmingNamespace, completeListing: canRetireMissingDownloads },
      );
      if (this.#namespaceRefreshNeeded()) return;
      await this.#reconcileModes(serverNames);
      this.#endExcludedRevisitPass(excludedRevisitPass);
      if (wasInitial) this.#emit({ kind: 'scan', done: indexTotal, total: indexTotal });
      this.#initialMaterialization = false;
      if (!this.#holdClosed())
        await this.#tickAssets(
          listing.assets,
          readEpoch,
          listing.uploads,
          [...listing.folders, ...listing.documents.map((document) => document.relPath)],
          [...listing.documents, ...listing.outsideLaneDocuments].map(({ relPath }) => relPath),
        );
      await this.#projectLinks(listing.symlinks, listing.folders, canRetireMissingDownloads);
      if (canRetireMissingDownloads && !this.#holdClosed())
        await this.#pruneRenamedFolders(cloudPaths);
    } finally {
      this.#emit({ kind: 'server-index', total: indexTotal });
      await this.#maintenance();
    }
  }

  #ownsDiskLink(relPath: string): boolean {
    return ownsDiskLink(this.#boundFolder, this.#workspaceId, this.#custody.symlinks, relPath);
  }

  #landLink<T>(relPath: string, effect: () => T): T | undefined {
    const cleanIncoming = !this.#settling.covers(relPath);
    if (!cleanIncoming && this.#settlingOnly()) return undefined;
    return this.#gate.require('local-landing', { relPath, cleanIncoming }).cross(effect);
  }

  #noteDiskLinks(links: readonly string[], whole: boolean): void {
    if (whole) this.#diskLinkPaths = new Set(links);
    else for (const relPath of links) this.#diskLinkPaths.add(relPath);
    if (links.some((relPath) => this.#linkUnsettled(relPath))) this.#requestReconcile();
  }

  #noteDiskLinkEvent(relPath: string): boolean {
    const entry = classifyDiskEntry(this.#boundFolder, relPath);
    if (entry.kind === 'link') {
      if (syncedDiskLink(this.#scope, relPath) !== 'synced') return true;
      this.#diskLinkPaths.add(relPath);
      if (this.#linkUnsettled(relPath)) this.#requestReconcile();
      return true;
    }
    if (entry.kind === 'absent' && this.#custody.symlinks.read(this.#workspaceId, relPath) !== null)
      this.#requestReconcile();
    return false;
  }

  #isCurrentLinkAccessRefusal(
    relPath: string,
    entry: DiskEntry,
    refusal: Extract<LinkRefusal, { reason: 'lost-access' }>,
  ): boolean {
    return (
      entry.kind === 'link' &&
      entry.diskTarget === refusal.diskTarget &&
      this.#custody.symlinks.read(this.#workspaceId, relPath)?.diskTarget !== entry.diskTarget &&
      refusal.principal === (this.#config.principal?.() ?? null)
    );
  }

  #recordLinkAccessRefusal(relPath: string, diskTarget: string, principal: string | null): void {
    const fold = pathFold(relPath);
    const previous = this.#refusedLinks.get(fold);
    const recheckMs = nextRefusalRecheckMs(
      previous?.reason === 'lost-access' ? previous.recheckMs : undefined,
    );
    const recheckAt =
      (this.#config.refusalClock ?? Date.now)() +
      jitterBackoff(recheckMs, this.#config.refusalRandom ?? Math.random);
    this.#refusedLinks.set(fold, {
      reason: 'lost-access',
      diskTarget,
      principal,
      recheckMs,
      recheckAt,
    });
    this.#log.warn(
      { path: relPath, reason: 'lost-access', recheckAt: new Date(recheckAt).toISOString() },
      'the cloud refused a link change made on disk because this account lacks edit access; it stays on disk only and is sent again at recheckAt, after a jittered pause whose base starts at one minute and doubles up to an hour and is not kept across a restart, or once the signed-in account changes',
    );
    if (this.#contentIssuePaths().has(fold)) return;
    this.#yieldInboundRefusalAt(relPath);
    this.#stuck.mark({
      docId: localSkipSubject(relPath),
      relPath,
      reason: 'lost-access',
      owner: 'user',
    });
  }

  #clearLinkAccessRefusal(relPath: string): void {
    const fold = pathFold(relPath);
    if (this.#refusedLinks.get(fold)?.reason === 'lost-access') this.#refusedLinks.delete(fold);
    const subject = localSkipSubject(relPath);
    if (this.#stuck.get(subject)?.reason === 'lost-access') this.#stuck.clear(subject, 'local');
  }

  #linkUnsettled(relPath: string, entry = classifyDiskEntry(this.#boundFolder, relPath)): boolean {
    if (entry.kind !== 'link') return false;
    const refusal = this.#refusedLinks.get(pathFold(relPath));
    if (refusal?.diskTarget === entry.diskTarget) {
      if (refusal.reason === 'symlink') return false;
      if (
        refusal.principal === (this.#config.principal?.() ?? null) &&
        (this.#config.refusalClock ?? Date.now)() < refusal.recheckAt
      )
        return false;
    }
    return this.#custody.symlinks.read(this.#workspaceId, relPath)?.diskTarget !== entry.diskTarget;
  }

  #holdsNothingUnder(relPath: string): boolean {
    const under = (path: string) => path.startsWith(`${relPath}/`);
    return (
      !this.#custody.allMappings(this.#workspaceId).some((mapping) => under(mapping.relPath)) &&
      !this.#custody.assets.settlements(this.#workspaceId).some((asset) => under(asset.relPath))
    );
  }

  async #importDiskLinks(
    rows: readonly LinkRow[],
    cloudFolders: readonly string[],
    rowsComplete: boolean,
  ): Promise<LinkRow[]> {
    const links = this.#folderSync.links;
    const current = new Map(rows.map((row) => [pathFold(row.path), row]));
    const custody = trackManagedCopies(this.#custody.symlinks, this.#managedCopies);
    const candidates = new Map<PathFold, string>();
    for (const relPath of [
      ...this.#diskLinkPaths,
      ...custody.list(this.#workspaceId).map((held) => held.relPath),
    ])
      candidates.set(pathFold(relPath), relPath);
    for (const [fold, relPath] of [...candidates].sort(([a], [b]) => (a < b ? -1 : 1))) {
      if (this.#inputsClosed() || this.#holdClosed()) break;
      const entry = classifyDiskEntry(this.#boundFolder, relPath);
      if (entry.kind === 'unreadable') {
        this.#folderDiagnostics('entry', entry.error);
        continue;
      }
      const held = custody.read(this.#workspaceId, relPath);
      const refusal = this.#refusedLinks.get(fold);
      const listed = current.get(fold);
      if (
        refusal?.reason === 'lost-access' &&
        (!this.#isCurrentLinkAccessRefusal(relPath, entry, refusal) ||
          ((rowsComplete || listed !== undefined) && listed?.target !== held?.target))
      )
        this.#clearLinkAccessRefusal(relPath);
      if (entry.kind === 'outside' || entry.kind === 'loop' || standsInForLink(held, entry))
        continue;
      if (entry.kind !== 'link' && held === null) {
        this.#diskLinkPaths.delete(relPath);
        continue;
      }
      if (entry.kind === 'link' && !this.#linkUnsettled(relPath, entry)) continue;
      if (
        entry.kind === 'link' &&
        ((held === null ? listed?.target : held.target) === entry.target ||
          (refusal?.reason === 'lost-access' && listed?.target === entry.target))
      ) {
        this.#clearLinkAccessRefusal(relPath);
        recordDiskLink(custody, this.#workspaceId, relPath, entry);
        continue;
      }
      const to = entry.kind === 'link' ? entry.target : null;
      this.#restoredLinkNotices.delete(relPath);
      let replaceFolders: string[] = [];
      const principal = this.#config.principal?.() ?? null;
      let outcome: LinkSyncOutcome;
      try {
        if (held !== null && to !== null) {
          outcome = await links.sync({
            path: relPath,
            from: held.target,
            to: null,
            replaceFolders: [],
          });
          if (outcome.kind === 'applied') {
            custody.forget(this.#workspaceId, relPath);
            current.delete(fold);
            outcome = await links.sync({ path: relPath, from: null, to, replaceFolders: [] });
          }
        } else {
          replaceFolders =
            held === null && to !== null && this.#holdsNothingUnder(relPath)
              ? cloudFolders
                  .filter((path) => path === relPath || path.startsWith(`${relPath}/`))
                  .sort((a, b) => b.length - a.length)
              : [];
          outcome = await links.sync({
            path: relPath,
            from: held?.target ?? null,
            to,
            replaceFolders,
          });
        }
      } catch (error) {
        if (error instanceof FolderSyncOperationFailedError && error.stop.kind === 'forbidden') {
          if (entry.kind === 'absent' && held !== null)
            this.#linkDeleteRefused(
              custody,
              relPath,
              held.diskForm,
              error.stop.onlyWorkspaceReadOnly ? 'workspace-read-only' : 'forbidden',
            );
          else if (
            entry.kind === 'link' &&
            error.beforeSend &&
            error.stop.requiresEditAccess &&
            replaceFolders.length === 0
          ) {
            this.#recordLinkAccessRefusal(relPath, entry.diskTarget, principal);
          } else {
            this.#clearLinkAccessRefusal(relPath);
            this.#log.warn(
              { path: relPath },
              'the cloud refused a link change made on disk; it stays on disk only',
            );
          }
          continue;
        }
        if (!isSafetyRefusal(error))
          this.#log.warn(
            { err: asError(error), path: relPath },
            'a link change on disk did not reach the cloud',
          );
        break;
      }
      if (outcome.kind !== 'waiting') this.#clearLinkAccessRefusal(relPath);
      if (outcome.kind !== 'folder-not-empty') this.#cloudFolderNotEmpty.delete(relPath);
      if (outcome.kind === 'applied') {
        this.#refusedLinks.delete(fold);
        if (entry.kind === 'link') {
          recordDiskLink(custody, this.#workspaceId, relPath, entry);
          countDiskLink('imported', held?.diskForm ?? 'symlink');
          current.set(fold, { path: relPath, target: entry.target });
        } else {
          custody.forget(this.#workspaceId, relPath);
          current.delete(fold);
        }
      } else if (outcome.kind === 'cloud-differs') {
        if (entry.kind === 'link')
          await this.#landLink(relPath, async () => {
            const trashedTo = await this.#trash.recover(relPath, join(this.#boundFolder, relPath));
            this.#log.info(
              { path: relPath, trashedTo },
              'moved a disk link the cloud changed to the sync trash',
            );
            this.#noteOwnRemoval(relPath);
          });
        custody.forget(this.#workspaceId, relPath);
        if (outcome.target === null) current.delete(fold);
        else {
          current.set(fold, { path: relPath, target: outcome.target });
          if (entry.kind === 'absent')
            this.#restoredLinkNotices.set(relPath, 'link-delete-lost-to-change');
        }
      } else if (outcome.kind === 'folder-not-empty') {
        if (!this.#cloudFolderNotEmpty.has(relPath)) {
          this.#cloudFolderNotEmpty.add(relPath);
          this.#log.warn(
            { path: relPath },
            'a folder replaced by a link on disk still holds content in the cloud',
          );
          this.#settling.signal({ scope: 'binding' }, 'relevant');
        }
      } else if (outcome.kind === 'refused' && entry.kind === 'absent' && held !== null) {
        this.#linkDeleteRefused(custody, relPath, held.diskForm, outcome.reason);
      } else if (outcome.kind === 'refused' && entry.kind === 'link') {
        this.#refusedLinks.set(fold, { reason: 'symlink', diskTarget: entry.diskTarget });
        countDiskLink('refused', 'symlink');
        this.#log.warn(
          { path: relPath, reason: outcome.reason },
          'the cloud refused a link made on disk',
        );
        this.#stuck.mark({
          docId: localSkipSubject(relPath),
          relPath,
          reason: 'symlink',
          owner: 'user',
        });
      }
    }
    return [...current.values()];
  }

  #settleFolderSyncDiskLink(relPath: string, target: string | null): void {
    const custody = trackManagedCopies(this.#custody.symlinks, this.#managedCopies);
    if (target === null) {
      custody.forget(this.#workspaceId, relPath);
      return;
    }
    const entry = classifyDiskEntry(this.#boundFolder, relPath);
    if (entry.kind === 'link' && entry.target === target) {
      recordDiskLink(custody, this.#workspaceId, relPath, entry);
      return;
    }
    custody.record(this.#workspaceId, {
      relPath,
      target,
      diskTarget: target,
      diskForm: 'symlink',
      diskType: null,
      fileId: null,
      seq: (custody.read(this.#workspaceId, relPath)?.seq ?? 0) + 1,
    });
  }

  #linkDeleteRefused(
    custody: LinkCustody,
    relPath: string,
    form: SymlinkDiskForm,
    reason: string,
  ): void {
    custody.forget(this.#workspaceId, relPath);
    this.#diskLinkPaths.delete(relPath);
    countDiskLink('delete-refused', form);
    this.#log.warn(
      { path: relPath, reason },
      'the cloud refused a link delete made on disk; the cloud link comes back',
    );
    this.#restoredLinkNotices.set(
      relPath,
      reason === 'workspace-read-only' ? 'link-delete-workspace-read-only' : 'link-delete-refused',
    );
  }

  #announceRestoredLinks(rows: readonly LinkRow[]): void {
    for (const [relPath, reason] of this.#restoredLinkNotices) {
      if (!rows.some((row) => row.path === relPath)) continue;
      const held = this.#custody.symlinks.read(this.#workspaceId, relPath);
      const entry = classifyDiskEntry(this.#boundFolder, relPath);
      if (held === null || (entry.kind !== 'link' && !standsInForLink(held, entry))) continue;
      this.#restoredLinkNotices.delete(relPath);
      this.#notices.record({
        workspaceId: this.#workspaceId,
        actor: 'openknowledge-service',
        reason,
        doc: relPath,
      });
    }
  }

  async #projectLinks(
    listed: readonly LinkRow[],
    cloudFolders: readonly string[],
    rowsComplete: boolean,
  ): Promise<void> {
    if (this.#inputsClosed() || this.#holdClosed()) return;
    if (rowsComplete) {
      const present = new Set(listed.map((row) => row.path));
      for (const relPath of this.#restoredLinkNotices.keys())
        if (!present.has(relPath)) this.#restoredLinkNotices.delete(relPath);
    }
    const heldFolders = new Map<string, readonly string[]>();
    const awaitingMove = new Map<string, readonly string[]>();
    const movesOut = new Map(this.#deferredMovesOut);
    try {
      const rows = await this.#importDiskLinks(listed, cloudFolders, rowsComplete);
      await projectLinkRows(
        {
          ...this.#folderContentDeps(),
          custody: trackManagedCopies(this.#custody.symlinks, this.#managedCopies),
          land: (relPath, effect) => this.#landLink(relPath, effect),
          removed: (relPath) => this.#noteOwnRemoval(relPath),
          failed: (relPath, error) =>
            isLocalReadUnavailable(error)
              ? this.#folderDiagnostics('entry', error)
              : this.#log.warn(
                  { err: asError(error), path: relPath },
                  'a link was not written to disk',
                ),
          trash: (relPath) => this.#trashBackedUp(relPath),
          held: (relPath, unbacked) => {
            if (unbacked.every((path) => this.#movesOutOf(movesOut, relPath, path)))
              awaitingMove.set(relPath, unbacked);
            else heldFolders.set(relPath, unbacked);
          },
        },
        rows,
        rowsComplete,
      );
      this.#announceRestoredLinks(rows);
    } catch (error) {
      if (!isSafetyRefusal(error)) throw error;
      return;
    } finally {
      this.#managedCopies.replace(this.#custody.symlinks.list(this.#workspaceId));
    }
    const newlyHeld = [...heldFolders.keys()].some((path) => !this.#heldLinkFolders.has(path));
    for (const [path, pages] of awaitingMove)
      if (!this.#awaitingMoves.folders.has(path))
        this.#log.info(
          { path, pages },
          'a link waits for pages folder sync is moving out of the folder it replaces',
        );
    this.#heldLinkFolders = heldFolders;
    this.#awaitingMoves = { folders: new Set(awaitingMove.keys()), movesOut };
    if (!newlyHeld) return;
    for (const [path, unbacked] of heldFolders)
      this.#log.warn(
        { path, unbacked },
        'a link was not written over a folder holding content the cloud does not have',
      );
    this.#settling.signal({ scope: 'binding' }, 'relevant');
  }

  #folderContentDeps(): FolderContentDeps {
    return {
      root: this.#boundFolder,
      workspaceId: this.#workspaceId,
      custody: this.#custody.symlinks,
      backedUp: (relPath, bytes) => this.#cloudHoldsBytes(relPath, bytes),
      ...(this.#diskLinkFs !== undefined && { fs: this.#diskLinkFs }),
    };
  }

  #holdsMoreThanMovesOut(folder: string): boolean {
    const { movesOut } = this.#awaitingMoves;
    const unbacked = unbackedInFolder(this.#folderContentDeps(), folder).filter(
      (path) => !this.#movesOutOf(movesOut, folder, path),
    );
    if (unbacked.length === 0) return false;
    this.#log.warn(
      { path: folder, unbacked },
      'a link waiting for pages to move out was not written over a folder holding content the cloud does not have',
    );
    return true;
  }

  #movesOutOf(
    movesOut: ReadonlyMap<string, AdmittedDocumentPath>,
    folder: string,
    relPath: string,
  ): boolean {
    const mapping = this.#custody.findMappingByPath(this.#workspaceId, relPath);
    const destination = mapping === null ? undefined : movesOut.get(mapping.docId);
    return (
      destination !== undefined && destination !== folder && !destination.startsWith(`${folder}/`)
    );
  }

  #cloudHoldsBytes(relPath: string, bytes: Uint8Array): boolean {
    const mapping = this.#custody.findMappingByPath(this.#workspaceId, relPath);
    const base =
      mapping === null
        ? null
        : this.#custody.readBase({ workspaceId: this.#workspaceId, docId: mapping.docId });
    if (base !== null && equalPublicationBytes(base.baseBytes, bytes)) return true;
    return (
      this.#custody.assets.byFold(this.#workspaceId, pathFold(relPath))?.sha256 ===
      sha256Bytes(bytes)
    );
  }

  async #trashBackedUp(relPath: string): Promise<void> {
    const lane =
      this.#custody.findMappingByPath(this.#workspaceId, relPath) === null ? 'asset' : 'document';
    const trashedTo = await this.#trash.recover(relPath, join(this.#boundFolder, relPath));
    this.#log.info({ path: relPath, trashedTo }, 'moved content a link replaced to the sync trash');
    this.#noteOwnRemoval(relPath);
    this.#forgetBaseline({ lane, path: relPath });
  }

  async #pruneRenamedFolders(cloudPaths: readonly string[]): Promise<void> {
    if (this.#renamedFromDirectories.size === 0) return;
    const cloudDirectories = new Map<string, Set<string>>();
    for (const path of cloudPaths) {
      for (let slash = path.length; slash > 0; slash = path.lastIndexOf('/', slash - 1)) {
        const dir = path.slice(0, slash);
        const fold = cloudNameFold(dir);
        const spellings = cloudDirectories.get(fold) ?? new Set<string>();
        spellings.add(dir);
        cloudDirectories.set(fold, spellings);
      }
    }
    const directories = [...this.#renamedFromDirectories].sort((a, b) => b.length - a.length);
    for (const dir of directories) {
      try {
        const permit = this.#gate.require('local-landing', { relPath: dir });
        await permit.cross(async () => {
          if (this.#scope.isDirExcluded(dir)) return;
          const absPath = join(this.#boundFolder, dir);
          const canonical = realpathSync(absPath);
          if (canonical !== absPath) return;
          for (const cloudDir of cloudDirectories.get(cloudNameFold(dir)) ?? []) {
            if (pathFold(cloudDir) === pathFold(dir)) return;
            try {
              if (realpathSync(join(this.#boundFolder, cloudDir)) === canonical) return;
            } catch (error) {
              if (!isMissingEntry(error)) throw error;
            }
          }
          await rmdir(absPath);
        });
        this.#renamedFromDirectories.delete(dir);
      } catch (error) {
        if (isMissingEntry(error) || isErrno(error, 'ENOTEMPTY') || isErrno(error, 'EEXIST'))
          this.#renamedFromDirectories.delete(dir);
        else if (isSafetyRefusal(error)) return;
        else this.#log.debug({ err: asError(error) }, 'a moved-from folder was left in place');
      }
    }
  }

  async #tickAssets(
    records: readonly AssetRecord[],
    readEpoch: number,
    uploads: readonly ListedUpload[],
    otherCloudPaths: readonly string[],
    cloudDocumentPaths: readonly string[],
  ): Promise<void> {
    this.#diskFull.relist(records);
    try {
      await this.#assets.tick(records, readEpoch, uploads, otherCloudPaths, cloudDocumentPaths);
    } catch (err) {
      if (isSafetyRefusal(err)) return;
      const error = asError(err);
      this.#log.error({ err: error }, 'the asset tick failed; the next listing retries it');
      if (!this.#absorbFolderWide(error, null, null)) this.#emitError(error.message, null);
    }
  }

  async #listServer(): Promise<AppliedListing | null> {
    this.#listingPassFailure = null;
    if (!this.#listingBackoff.admit()) {
      await this.#maintenance();
      return null;
    }
    const readEpoch = this.#assets.cloudEpoch;
    let rawListing: unknown;
    try {
      this.#injectFailure('reconcile-list', { documentPath: null, relPath: null });
      rawListing = await this.#readListing();
    } catch (err) {
      const error = asError(err);
      if (error instanceof ListingKeptMovingError) {
        this.#movingListingSkips++;
        const fields = { err: error, consecutiveSkips: this.#movingListingSkips };
        if (this.#movingListingSkips >= MOVING_LISTING_SKIP_WARN_AT)
          this.#log.warn(fields, 'skipped a reconcile pass over a moving cloud listing');
        else this.#log.info(fields, 'skipped a reconcile pass over a moving cloud listing');
        await this.#maintenance();
        return null;
      }
      this.#log.warn({ err: error }, 'could not list the cloud documents');
      this.#noteUnreachable(error);
      await this.#maintenance();
      return null;
    }
    try {
      return await this.#applyListing(rawListing, readEpoch);
    } catch (err) {
      const error = asError(err);
      if (error instanceof ListingRefusedError) {
        this.#log.warn({ err: error }, 'could not list the cloud documents');
        this.#noteUnreachable(error);
      } else {
        this.#noteLocalListingFailure(error);
      }
      await this.#maintenance();
      return null;
    }
  }

  #noteListingAnswered(): void {
    this.#noteReachable();
    this.#movingListingSkips = 0;
  }

  #noteLocalListingFailure(error: Error): void {
    this.#noteListingAnswered();
    if (isSafetyRefusal(error)) return;
    const message = `Folder sync is retrying after a problem on this computer: ${error.message}`;
    this.#listingPassFailure = message;
    if (message === this.#localListingFailure) {
      this.#log.debug({ err: error }, 'applying the cloud listing still fails locally');
      return;
    }
    this.#localListingFailure = message;
    this.#log.error(
      { err: error },
      'the cloud answered the listing, but applying it failed locally',
    );
    if (!this.#absorbFolderWide(error, null, null)) this.#emitError(message, null);
  }

  #listingCommandResult(): CloudFolderCommandResult {
    const message = this.#listingPassFailure;
    return message === null ? { ok: true } : { ok: false, reason: 'error', message };
  }

  async #applyListing(rawListing: unknown, readEpoch: number): Promise<AppliedListing> {
    const settlements = this.#custody.assets.settlements(this.#workspaceId);
    const uploadFolds = new Set(
      this.#custody.assets.uploads(this.#workspaceId).map((row) => row.relPathFold),
    );
    let claimed = claimedFolds(settlements, uploadFolds);
    let parsed = parseServerListingWithCompleteness(
      rawListing,
      this.#listingRouter(claimed),
      this.#hostNames,
    );
    if (await this.#handOffStoredFiles(parsed.listing, settlements, uploadFolds, claimed)) {
      claimed = claimedFolds(this.#custody.assets.settlements(this.#workspaceId), uploadFolds);
      parsed = parseServerListingWithCompleteness(
        rawListing,
        this.#listingRouter(claimed),
        this.#hostNames,
      );
    }
    const { listing, documentRowsComplete } = parsed;
    this.#lastListing = listing;
    this.#assets.setListing(
      listing.assets,
      readEpoch,
      listing.uploads,
      [...listing.folders, ...listing.documents.map((document) => document.relPath)],
      [...listing.documents, ...listing.outsideLaneDocuments].map(({ relPath }) => relPath),
    );
    this.#serverDocIdentity = new Map(
      listing.documents.flatMap(({ relPath, docId }) => (docId === null ? [] : [[relPath, docId]])),
    );
    this.#serverDocPaths = new Set(listing.documents.map(({ relPath }) => relPath));
    this.#learnCloudNames(listing);
    for (const [documentPath, revision] of listing.revisions) {
      const previous = this.#serverDocRevision.get(documentPath);
      if (previous !== undefined && previous !== revision) this.#signalledDocs.add(documentPath);
    }
    this.#serverDocRevision = new Map(listing.revisions);
    this.#serverExecutables = listing.executables;
    this.#listedCloud = true;
    if (listing.assets.length > 0 || listing.skippedPaths.length > 0) {
      this.#log.debug(
        {
          assetRecords: listing.assets.length,
          skippedDocuments: listing.skippedPaths.length,
        },
        'the cloud listing carried rows outside the document lane',
      );
    }
    this.#noteListingAnswered();
    this.#localListingFailure = null;
    return { listing, claimed, canRetireMissingDownloads: documentRowsComplete, readEpoch };
  }

  async #handOffStoredFiles(
    listing: ServerListing,
    settlements: readonly AssetSettlement[],
    uploadFolds: ReadonlySet<PathFold>,
    claimed: ReadonlySet<PathFold>,
  ): Promise<boolean> {
    const handoffs = storedFilesReplacedByDocuments(settlements, uploadFolds, {
      assets: listing.assets,
      uploads: listing.uploads,
      documents: [...listing.documents, ...listing.outsideLaneDocuments],
    });
    let handedOff = false;
    for (const handoff of handoffs) {
      if (this.#inputsClosed()) break;
      this.#markedThisTurn.clear();
      try {
        if (await this.#handOffStoredFile(handoff, listing, claimed)) handedOff = true;
      } catch (error) {
        this.#failOp(
          {
            docId: this.#localTargetFor(handoff.documentPath).docId,
            documentPath: handoff.documentPath,
            relPath: handoff.relPath,
          },
          error,
          'reconcile-doc',
        );
      }
    }
    return handedOff;
  }

  async #handOffStoredFile(
    { settlement, documentPath, relPath }: StoredFileHandoff,
    listing: ServerListing,
    claimed: ReadonlySet<PathFold>,
  ): Promise<boolean> {
    const docId = this.#localTargetFor(documentPath).docId;
    const key: DocKey = { workspaceId: this.#workspaceId, docId };
    if (
      this.#custody.readMapping(key) !== null ||
      this.#custody.findMappingByPath(this.#workspaceId, relPath) !== null
    )
      return false;
    const routing = this.#admissionRoutingFor(claimed, settlement.relPathFold);
    const admission = await this.#admitDocument(relPath, routing);
    if (admission.kind !== 'admitted') return false;
    const target = await resolveDocTarget(
      this.#boundFolder,
      admission.path,
      this.#docReadFs,
      () => {
        if (this.#unreadDocumentAdmission(relPath, routing.unread) !== 'eligible')
          throw new DocumentAdmissionRefused();
      },
    );
    const local = target.kind === 'found' ? target : absentOrThrow(relPath, target);
    if (local === null) {
      this.#advanceBaseline({ docId, documentPath, relPath }, () =>
        this.#custody.assets.forget(this.#workspaceId, settlement.assetId),
      );
      return true;
    }
    const read = await this.#readServerDocument({ docId, documentPath, relPath });
    if (read === null) return false;
    const cloud = read.content;
    const base = await handoffBase(
      settlement.sha256,
      local,
      cloud,
      documentVersionTexts(
        this.#serverUrl,
        { id: read.docId, path: relPath },
        this.#config.transport,
      ),
    );
    const baseText = base.kind === 'base' ? base.text : cloud;
    const revision = listing.revisions.get(documentPath);
    this.#advanceBaseline({ docId, documentPath, relPath }, () =>
      this.#custody.adoptStoredFile(
        settlement.assetId,
        {
          key,
          seq: this.#nextSeq(key),
          replicaUpdate: EMPTY_REPLICA_UPDATE,
          baseBytes: encoder.encode(baseText),
          ...(local.text === baseText && { observedFile: local.file }),
          mapping: {
            relPath,
            contentHash: contentHash(baseText),
            ...(base.kind === 'same' && revision !== undefined && { remoteRevision: revision }),
            ...this.#hints(local.diskRelPath),
          },
        },
        base.kind === 'unknown'
          ? { reason: 'block-conflict', base: '', ours: local.text, theirs: cloud }
          : undefined,
      ),
    );
    if (base.kind === 'unknown') {
      this.#markConflict(docId, relPath, 'block-conflict', 'both-modified');
      return true;
    }
    if (local.text === baseText) this.#acknowledgeObservations(relPath, local.file, local.bytes);
    this.#clearIfSettled(docId, 'retry');
    return true;
  }

  async #reconcileAgainst(
    serverNames: ReadonlySet<string>,
    skippedFolds: ReadonlySet<PathFold>,
    indexTotal: number,
    claimed: ReadonlySet<PathFold>,
    excludedDownloads: readonly ExcludedDownloadIncident[],
    {
      confirmingNamespace,
      completeListing,
    }: { confirmingNamespace: boolean; completeListing: boolean },
  ): Promise<void> {
    this.#deferredMovesOut.clear();
    const routing = this.#admissionRoutingFor(claimed);
    const initial = this.#initialMaterialization;
    const serverByFold = new Map<PathFold, string>();
    for (const name of serverNames) {
      const fold = pathFold(name);
      if (!serverByFold.has(fold)) serverByFold.set(fold, name);
    }
    for (const incident of excludedDownloads) {
      const fold = pathFold(incident.documentPath);
      if (serverByFold.has(fold) || skippedFolds.has(fold)) continue;
      try {
        this.#retireMissingExcludedDownload(incident);
      } catch (error) {
        const current = this.#stuck.get(incident.docId);
        const policy = error instanceof IgnorePolicyUnavailableError;
        const stopsPass =
          (!isObservationUnavailable(error) && !(error instanceof ReadEscapeError)) ||
          current === null ||
          isBestEffortDownload(current);
        if (
          stopsPass &&
          !(confirmingNamespace && policy && !this.#originalOperations.has(incident.docId))
        )
          throw error;
        if (policy) this.#rememberUnavailablePolicy(incident.relPath);
        this.#folderDiagnostics(policy ? 'policy' : 'entry', error);
        if (stopsPass) return;
      }
    }
    const bound: BoundCloudDocument[] = [];
    const boundFolds = new Set<PathFold>();
    const excludedCandidates: BoundCloudDocument[] = [];
    for (const mapping of this.#custody.allMappings(this.#workspaceId)) {
      const localName = this.#bindings.get(mapping.docId)?.documentPath ?? mapping.relPath;
      const fold = pathFold(localName);
      const name = serverNames.has(localName) ? localName : (serverByFold.get(fold) ?? localName);
      const operation = this.#originalOperations.get(mapping.docId);
      if (
        confirmingNamespace &&
        completeListing &&
        operation?.phase.kind === 'namespace-refresh' &&
        !serverByFold.has(fold) &&
        !skippedFolds.has(fold)
      )
        operation.confirmedAbsentPath = mapping.relPath;
      let needsExcludedDownload = false;
      let excludedDownload = false;
      try {
        const admission = await this.#admitDocument(mapping.relPath, routing);
        if (admission.kind === 'excluded' && serverNames.has(name)) {
          excludedDownload = true;
          needsExcludedDownload =
            (
              await this.#excludedDownloadDestination(
                { workspaceId: this.#workspaceId, docId: mapping.docId },
                name,
                mapping.relPath,
                routing,
              )
            ).kind === 'available';
          if (needsExcludedDownload) this.#noteExcludedRevisit(mapping.docId);
        }
      } catch (error) {
        this.#failOp(
          {
            docId: mapping.docId,
            documentPath: mapping.relPath,
            relPath: mapping.relPath,
          },
          error,
          'reconcile-doc',
          { origin: excludedDownload ? 'excluded-download' : undefined },
        );
      }
      boundFolds.add(fold);
      const entry: BoundCloudDocument = {
        docId: mapping.docId,
        cloudPath: name,
        relPath: mapping.relPath,
        remoteRevision: mapping.remoteRevision,
      };
      bound.push(entry);
      if (needsExcludedDownload) excludedCandidates.push(entry);
    }
    const excludedSnapshots = await mapWithConcurrency(
      excludedCandidates,
      RECONCILE_FETCH_CONCURRENCY,
      async (entry) => {
        try {
          return await this.#readServerText(boundTarget(entry));
        } catch (error) {
          return asError(error);
        }
      },
    );
    for (const [index, entry] of excludedCandidates.entries()) {
      if (this.#inputsClosed()) return;
      const cloud = excludedSnapshots[index];
      try {
        if (cloud instanceof Error) throw cloud;
        if (cloud !== null)
          await this.#downloadExcluded(
            { workspaceId: this.#workspaceId, docId: entry.docId },
            entry.cloudPath,
            entry.relPath,
            cloud,
          );
      } catch (error) {
        this.#failOp(boundTarget(entry), error, 'reconcile-doc', { origin: 'excluded-download' });
      }
    }
    await this.#healStrandedDocs(bound, serverNames, routing);
    const residentDocIds = [...this.#bindings.keys()];
    for (const docId of residentDocIds) {
      if (this.#inputsClosed()) return;
      try {
        const operation = this.#originalOperations.get(docId);
        const previous = this.#bindings.get(docId);
        if (operation?.phase.kind === 'namespace-refresh' && previous !== undefined) {
          operation.phase = { kind: 'server-change' };
          if (!serverNames.has(previous.documentPath)) continue;
          const identity = this.#serverDocIdentity.get(previous.documentPath);
          const saved = this.#savedCloudIdentity({ workspaceId: this.#workspaceId, docId });
          if (identity != null && saved !== null && identity !== saved) {
            this.#clearServerChangeTimer(docId);
            await this.#recoverRefusedBinding(docId, previous.conn, identity);
            continue;
          }
        }
        const syncedBeforeJudgement = previous?.conn.isSynced === true;
        const converged = await this.#onServerChange(docId, confirmingNamespace);
        if (this.#originalOperations.get(docId)?.phase.kind === 'namespace-refresh') return;
        const binding = this.#bindings.get(docId);
        const revision =
          binding !== undefined &&
          binding === previous &&
          syncedBeforeJudgement &&
          binding.conn.isSynced
            ? this.#serverDocRevision.get(binding.documentPath)
            : undefined;
        if (converged && revision !== undefined) {
          this.#advanceBaseline({ docId }, () =>
            this.#custody.updateRemoteRevision({ workspaceId: this.#workspaceId, docId }, revision),
          );
        }
      } catch (err) {
        await this.#recordOriginalFailure(this.#targetForDocId(docId), err, 'reconcile-doc');
      }
    }

    const vanished = bound.filter(
      (entry) => !serverNames.has(entry.cloudPath) && !skippedFolds.has(pathFold(entry.cloudPath)),
    );
    const appearedNames = [...serverByFold]
      .filter(([fold, name]) => !boundFolds.has(fold) && this.#docFilter(name))
      .map(([, name]) => name);
    if (vanished.length === 0 && appearedNames.length === 0) {
      this.#movedDiscoveryFollowUps = 0;
      this.#incoming = null;
      this.#reportIncoming();
      return;
    }

    return withSpan(
      'daemon.reconcile',
      {
        attributes: {
          'reconcile.server_docs': serverNames.size,
          'reconcile.vanished': vanished.length,
          'reconcile.appeared': appearedNames.length,
        },
      },
      async (span) => {
        const fetches: { readonly name: string; readonly appeared: OpTarget }[] = [];
        const unread = new Map<string, Error>();
        const excludedAppeared = new Set<string>();
        const appearedTargets = new Map<string, OpTarget>();
        const claimedKeys = new Set<string>();
        for (const name of appearedNames) {
          try {
            const appeared = this.#localTargetFor(name, claimedKeys);
            appearedTargets.set(name, appeared);
            claimedKeys.add(appeared.docId);
            const relPath = name;
            if (
              vanished.length === 0 &&
              this.#unreadDocumentAdmission(relPath, routing.unread) === 'excluded'
            ) {
              excludedAppeared.add(name);
              if (
                (
                  await this.#excludedDownloadDestination(
                    { workspaceId: this.#workspaceId, docId: appeared.docId },
                    name,
                    relPath,
                    routing,
                  )
                ).kind !== 'available'
              )
                continue;
            } else if (
              vanished.length > 0 &&
              this.#excludedDownloadIncident(appeared) !== undefined
            )
              excludedAppeared.add(name);
            fetches.push({ name, appeared });
          } catch (error) {
            if (vanished.length > 0) throw error;
            unread.set(name, asError(error));
          }
        }
        const incoming = new IncomingChanges(
          this.#incomingCustody(),
          Math.max(vanished.length, fetches.length + unread.size),
        );
        this.#incoming = incoming;
        this.#incomingCountedByPass = true;
        this.#reportIncoming();
        const fetchNames = fetches.map((fetch) => fetch.name);
        const revisions = fetchNames.map((name) => this.#serverDocRevision.get(name));
        const identities = new Map<string, BoundCloudDocument[]>();
        for (const entry of vanished) {
          const identity = this.#savedCloudIdentity({
            workspaceId: this.#workspaceId,
            docId: entry.docId,
          });
          if (identity === null) continue;
          const entries = identities.get(identity) ?? [];
          entries.push(entry);
          identities.set(identity, entries);
        }
        const aliases = new Map<string, BoundCloudDocument>();
        const admittedMoves = new Map<string, IncomingCloudMove>();
        const fetched = await mapWithConcurrency(
          fetches,
          RECONCILE_FETCH_CONCURRENCY,
          async ({ name, appeared }) => {
            try {
              const identity =
                this.#serverDocIdentity.get(name) ?? (await this.#remoteCloudIdentity(name));
              if (identity === null) return new DocNotFoundError(name, this.#serverUrl);
              const matches = identities.get(identity);
              const from = matches?.length === 1 ? matches[0] : undefined;
              if (from !== undefined) aliases.set(name, from);
              if (vanished.length > 0 && excludedAppeared.has(name)) {
                if (
                  from !== undefined ||
                  this.#unreadDocumentAdmission(appeared.relPath, routing.unread) !== 'excluded'
                )
                  excludedAppeared.delete(name);
                else if (
                  (
                    await this.#excludedDownloadDestination(
                      { workspaceId: this.#workspaceId, docId: appeared.docId },
                      name,
                      appeared.relPath,
                      routing,
                    )
                  ).kind !== 'available'
                )
                  return null;
              }
              const moveName = from !== undefined ? name : undefined;
              const receipt = await this.#admitOriginal(
                from === undefined ? appeared : boundTarget(from),
                'cloud-appearance',
                { cloudIdentity: identity, moveName },
              );
              const move =
                moveName !== undefined && receipt !== null
                  ? {
                      documentPath: moveName,
                      cloudIdentity: identity,
                      operationId: receipt.operationId,
                    }
                  : undefined;
              if (move !== undefined) admittedMoves.set(name, move);
              const read = await this.#readServerDocument(
                {
                  docId: appeared.docId,
                  documentPath: name,
                  relPath: name,
                },
                move,
              );
              if (read === null) return new DocNotFoundError(name, this.#serverUrl);
              if (read.docId !== identity) {
                if (move !== undefined)
                  throw new CollaborationUnavailableError(
                    name,
                    'The Cloud identity changed during document discovery; discovery must be retried.',
                  );
                throw new Error('Cloud identity changed during document discovery');
              }
              return read.content;
            } catch (err) {
              return asError(err);
            }
          },
        );
        const appearedDocs = new Map<string, { content: string; revision: string | undefined }>();
        let movedDuringDiscovery = false;
        for (const [index, name] of fetchNames.entries()) {
          const content = fetched[index];
          if (content instanceof Error) {
            unread.set(name, content);
            if (content instanceof DocNotFoundError) movedDuringDiscovery = true;
          } else if (content !== null) {
            appearedDocs.set(name, {
              content,
              revision: revisions[index],
            });
          }
        }

        const associated = new Set([...aliases.values()].map((entry) => entry.docId));
        const delta = {
          creates: [...appearedDocs.keys()]
            .filter((name) => !aliases.has(name))
            .map((cloudPath) => ({ cloudPath })),
          renames: [...aliases]
            .filter(([name]) => appearedDocs.has(name))
            .map(([toCloudPath, from]) => ({ from, toCloudPath })),
          deletes: unread.size > 0 ? [] : vanished.filter((entry) => !associated.has(entry.docId)),
        };
        span.setAttributes({
          'reconcile.creates': delta.creates.length,
          'reconcile.renames': delta.renames.length,
          'reconcile.deletes': delta.deletes.length,
        });

        const createNames = [...delta.creates.map((create) => create.cloudPath), ...unread.keys()];
        const incomingRef = (documentPath: string): IncomingRef => {
          const alias = aliases.get(documentPath);
          return alias === undefined ? { documentPath } : { docId: alias.docId };
        };
        const heldBy = [...unread.keys()].map(incomingRef);
        incoming.track([
          ...[...aliases.values()].map((from) => ({
            kind: 'move' as const,
            docId: from.docId,
            from: from.relPath,
          })),
          ...createNames
            .filter((name) => !aliases.has(name))
            .map((name) => ({
              kind: 'arrive' as const,
              documentPath: name,
              at: name,
            })),
          ...vanished
            .filter((entry) => !associated.has(entry.docId))
            .map((entry) => ({
              kind: 'leave' as const,
              docId: entry.docId,
              from: entry.relPath,
              heldBy,
            })),
        ]);
        this.#reportIncoming();
        const settleCreate = (documentPath: string) => {
          incoming.settle(incomingRef(documentPath));
          this.#reportIncoming();
        };
        const settleDoc = (docId: string) => {
          incoming.settle({ docId });
          this.#reportIncoming();
        };
        const dropDoc = (docId: string) => {
          incoming.drop({ docId });
          this.#reportIncoming();
        };
        const reportScan = initial && createNames.length > 0;
        let done = Math.max(0, indexTotal - createNames.length);
        if (reportScan) this.#emit({ kind: 'scan', done, total: indexTotal });
        const goneFromListing = new Set(vanished.map((entry) => entry.docId));
        const createFromCloud = async (
          documentPath: string,
        ): Promise<FileMappedElsewhere | undefined> => {
          const relPath = documentPath;
          const alias = aliases.get(documentPath);
          const appeared = appearedTargets.get(documentPath);
          let target: OpTarget;
          if (alias !== undefined) target = boundTarget(alias);
          else if (appeared !== undefined)
            target = { docId: appeared.docId, documentPath, relPath };
          else throw unread.get(documentPath);
          this.#markedThisTurn.clear();
          try {
            this.#injectFailure('reconcile-doc', target);
            const failure = unread.get(documentPath);
            if (failure !== undefined) throw failure;
            const doc = appearedDocs.get(documentPath);
            if (
              doc !== undefined &&
              !this.#bindings.has(target.docId) &&
              !this.#conflictOpen(target.docId, target.documentPath)
            ) {
              const landing = await this.#materializeIfNeeded(
                { workspaceId: this.#workspaceId, docId: target.docId },
                documentPath,
                relPath,
                { kind: 'cloud', text: doc.content, remoteRevision: doc.revision },
              );
              if (landing !== undefined) {
                if (goneFromListing.has(landing.holder.docId)) return landing;
                throw new CloudNameClashError(relPath, landing.holder.relPath);
              }
              if ((await this.#admitDocument(relPath)).kind === 'admitted')
                this.#clearIfSettled(target.docId, 'server');
            }
          } catch (err) {
            if (!(err instanceof DocNotFoundError)) {
              const move = admittedMoves.get(documentPath);
              await this.#recordOriginalFailure(target, err, 'reconcile-doc', {
                origin: excludedAppeared.has(documentPath) ? 'excluded-download' : undefined,
                failedCloudMove:
                  err instanceof Error && move?.readFailure === err ? move : undefined,
              });
            }
          }
          return undefined;
        };
        const heldCreates: string[] = [];
        for (const documentPath of createNames) {
          if ((await createFromCloud(documentPath)) !== undefined) {
            heldCreates.push(documentPath);
            continue;
          }
          settleCreate(documentPath);
          done++;
          if (reportScan) this.#emit({ kind: 'scan', done, total: indexTotal });
        }
        for (const rename of delta.renames) {
          this.#markedThisTurn.clear();
          try {
            if ((await this.#admittedMove(rename.from, rename.toCloudPath)) === null) {
              dropDoc(rename.from.docId);
              continue;
            }
            if (await this.#applyServerRename(rename.from, rename.toCloudPath)) {
              this.#clearIfSettled(rename.from.docId, 'server');
              if (
                this.#custody.readMapping({
                  workspaceId: this.#workspaceId,
                  docId: rename.toCloudPath,
                }) === null
              )
                this.#clearIfSettled(rename.toCloudPath, 'server');
            }
          } catch (err) {
            await this.#recordOriginalFailure(
              this.#targetForDocId(rename.from.docId),
              err,
              'reconcile-doc',
              {
                failedCloudMove:
                  err instanceof DocNotFoundError && err.documentPath === rename.toCloudPath
                    ? admittedMoves.get(rename.toCloudPath)
                    : undefined,
              },
            );
          }
          settleDoc(rename.from.docId);
        }
        for (const del of delta.deletes) {
          if (this.#conflictOpen(del.docId, del.cloudPath)) {
            dropDoc(del.docId);
            continue;
          }
          this.#markedThisTurn.clear();
          try {
            if ((await this.#admitDocument(del.relPath)).kind !== 'admitted') {
              dropDoc(del.docId);
              continue;
            }
            if (await this.#applyServerDelete(del)) {
              this.#clearIfSettled(del.docId, 'server');
              dropDoc(del.docId);
            }
          } catch (err) {
            await this.#recordOriginalFailure(boundTarget(del), err, 'reconcile-doc');
          }
          settleDoc(del.docId);
        }
        for (const documentPath of heldCreates) {
          const stillHeld = await createFromCloud(documentPath);
          if (stillHeld !== undefined)
            this.#log.debug(
              { documentPath, relPath: documentPath, holder: stillHeld.holder.relPath },
              'cloud page waits until the page holding its file is deleted or renamed',
            );
          else settleCreate(documentPath);
          done++;
          if (reportScan) this.#emit({ kind: 'scan', done, total: indexTotal });
        }
        for (const [name, from] of aliases) {
          if (!this.#deferredIncoming.has(from.docId)) continue;
          const destination = await this.#admittedMove(from, name).catch(() => null);
          if (destination !== null) this.#deferredMovesOut.set(from.docId, destination);
        }
        if (movedDuringDiscovery) this.#followMovedDiscovery();
        else this.#movedDiscoveryFollowUps = 0;
      },
    ).finally(() => {
      this.#incomingCountedByPass = false;
      this.#recheckIncoming();
    });
  }

  #followStuckChange(): void {
    if (!this.#incomingCountedByPass) this.#recheckIncoming();
  }

  #recheckIncoming(): void {
    this.#incoming?.settleAll();
    this.#reportIncoming();
  }

  #incomingCustody(): IncomingCustody {
    return {
      localPath: (docId) =>
        this.#custody.readMapping({ workspaceId: this.#workspaceId, docId })?.relPath ?? null,
      heldAt: (relPath) => this.#custody.findMappingByPath(this.#workspaceId, relPath) !== null,
      stuck: (docId) => this.#stuck.get(docId) !== null,
      stuckName: (documentPath) => this.#stuck.byPath(documentPath) !== null,
    };
  }

  #reportIncoming(): void {
    const remaining = this.#incoming?.remaining ?? 0;
    if (remaining === this.#incomingRemaining) return;
    this.#incomingRemaining = remaining;
    this.#emit({ kind: 'incoming', remaining });
  }

  #followMovedDiscovery(): void {
    this.#movedDiscoveryFollowUps++;
    const fields = { consecutivePasses: this.#movedDiscoveryFollowUps };
    if (this.#movedDiscoveryFollowUps > MOVED_DISCOVERY_FOLLOW_UPS) {
      this.#log.warn(
        fields,
        'cloud pages kept moving while they were read; the next scheduled pass reads them again',
      );
      return;
    }
    this.#log.info(fields, 'cloud pages moved while they were read; reading them again');
    this.#requestReconcile();
  }

  async #applyServerRename(from: BoundCloudDocument, toCloudPath: string): Promise<boolean> {
    if (this.#deferWhileHeld('incoming-rename', { docId: from.docId })) return false;
    const source = await this.#admitTarget(from);
    const destination = await this.#admitDocument(toCloudPath);
    if (source === null || destination.kind !== 'admitted') return false;
    await this.#admitOriginal(boundTarget(from), 'cloud-rename');
    const key = { workspaceId: this.#workspaceId, docId: from.docId };
    const operation = this.#originalOperations.get(from.docId);
    const moved = await this.#moveToCloudPath(key, source.relPath, from.cloudPath, {
      relPath: destination.path,
      documentPath: toCloudPath,
      base: this.#readBaseText(key),
      ...(operation !== undefined && {
        recoveryCloudRevision: this.#serverDocRevision.get(toCloudPath),
      }),
    });
    if (!moved) return false;
    if (operation?.phase.kind === 'namespace-refresh') operation.phase = { kind: 'server-change' };
    return this.#onServerChange(from.docId);
  }

  async #moveToCloudPath(
    key: DocKey,
    fromRelPath: AdmittedDocumentPath,
    fromDocumentPath: string,
    to: {
      readonly relPath: AdmittedDocumentPath;
      readonly documentPath: string;
      readonly base?: string | null;
      readonly recoveryCloudRevision?: string | undefined;
      readonly routing?: DocumentAdmissionRouting;
    },
  ): Promise<boolean> {
    if (this.#gate.checkRoot() !== 'intact') return false;
    if (!(await this.#settlePublicationBeforeReset(key, 'resume', to.routing))) return false;
    const fromAbsPath = this.#resolveWriteTarget(fromRelPath, fromDocumentPath);
    if (fromAbsPath === null) return false;
    const toAbsPath = this.#resolveWriteTarget(to.relPath, to.documentPath);
    if (toAbsPath === null) return false;
    const routing = to.routing;
    const savedIdentity = this.#savedCloudIdentity(key);
    const conn = await this.#bind(to.documentPath, to.relPath);
    let transferred = false;
    try {
      const replicaUpdate = conn.snapshot();
      if (savedIdentity !== null && this.#cloudIdentity(replicaUpdate) !== savedIdentity)
        throw new CollaborationUnavailableError(
          to.documentPath,
          'The Cloud identity changed before applying the rename; discovery must be retried.',
        );
      const intent = {
        key,
        fromRelPath,
        toRelPath: to.relPath,
        fromAbsPath,
        toAbsPath,
        content: to.base ?? conn.readSource(),
        replicaUpdate,
        generation: this.#nextSeq(key),
        ...(routing !== undefined && {
          assertAdmitted: (relPath: string) =>
            this.#assertDocumentAdmitted(relPath, routing.unread),
        }),
      } satisfies ServerRename;
      let outcome = await this.#renameSync.applyServerRename(intent);
      if (
        outcome === 'occupied' &&
        (await this.#collision.keepAside(to.relPath)).kind === 'conflict-copy'
      )
        outcome = await this.#renameSync.applyServerRename(intent);
      if (outcome !== 'applied') return false;
      this.#stuck.relocate(key.docId, to.relPath, to.recoveryCloudRevision);
      this.#dropBinding(key.docId);
      this.#register(key.docId, to.documentPath, to.relPath, conn);
      transferred = true;
      this.#noteOwnRemoval(fromRelPath);
      this.#noteOwnLanding(to.relPath);
      this.#emit({ kind: 'renamed', from: fromRelPath, to: to.relPath, direction: 'remote' });
      return true;
    } finally {
      if (!transferred) conn.destroy();
    }
  }

  async #applyServerDelete(entry: BoundCloudDocument): Promise<boolean> {
    if (this.#deferWhileHeld('incoming-delete', { docId: entry.docId })) return false;
    const admission = await this.#admitDocument(entry.relPath);
    if (admission.kind !== 'admitted') return false;
    if (this.#gate.checkRoot() !== 'intact') return false;
    const key: DocKey = { workspaceId: this.#workspaceId, docId: entry.docId };
    if (!(await this.#settlePublicationBeforeReset(key, 'hold'))) return false;
    await this.#admitOriginal(boundTarget(entry), 'cloud-delete');
    const keepLocalAsFile = (await this.#oversizeOnDisk(admission.path)) !== undefined;
    this.#dropBinding(entry.docId);
    const outcome = await this.#deleteSync.applyRemoteDelete({
      key,
      relPath: entry.relPath,
      seq: this.#nextSeq(key),
      keepLocalAsFile,
    });
    if (outcome.kind === 'unbound') this.#releaseToFileLane(key.docId, entry.relPath);
    if (outcome.kind === 'propagated') {
      this.#noteOwnRemoval(entry.relPath);
      this.#emit({
        kind: 'deleted',
        relPath: entry.relPath,
        direction: 'remote',
        trashedPath: outcome.trashedPath,
      });
    }
    if (outcome.kind === 'kept') {
      const operation = this.#originalOperations.get(entry.docId);
      if (operation !== undefined) operation.unconverged = true;
    }
    return outcome.kind === 'propagated' || outcome.kind === 'unbound';
  }

  async #prepareMint(target: AdmittedTarget, content: string): Promise<RecoveryOperation | null> {
    assertCloudDocumentSize(content);
    assertPageGrowth('', content);
    const operation = await this.#admitOriginal(target, 'create');
    if (operation !== null) {
      this.#pathsAwaitingAccount.delete(pathFold(target.relPath));
      this.#custody.prepareOriginalCreation(
        operation.operationId,
        target.relPath,
        encoder.encode(content),
      );
      await this.#config.operationCheckpoint?.('before-creation', operation);
    }
    return operation;
  }

  async #mint(
    relPath: AdmittedDocumentPath,
    content: string,
    docId: string = this.#documentKeyFor(relPath),
    {
      onCreated,
      initialCreate,
      grouped,
    }: {
      onCreated?: () => void;
      initialCreate?: LocalCreate;
      grouped?: {
        operation: RecoveryOperation | null | undefined;
        result: Exclude<InitialCreateResult, { kind: 'retry' }>;
      };
    } = {},
  ): Promise<MintOutcome> {
    const documentPath = relPath;
    return withSpan(
      'daemon.mint',
      { attributes: { 'doc.name': documentPath } },
      async (): Promise<MintOutcome> => {
        const key: DocKey = { workspaceId: this.#workspaceId, docId };
        const target: AdmittedTarget = { docId, documentPath, relPath };
        const operation =
          grouped?.operation === undefined
            ? await this.#prepareMint(target, content)
            : grouped.operation;
        let created = await this.#createOriginalPage(relPath, operation, grouped?.result);
        if (operation !== null)
          await this.#config.operationCheckpoint?.('after-creation', operation);
        let boundName: string = documentPath;
        if (created === 'exists') {
          if (operation !== null)
            this.#custody.recordOriginalCreationResult(operation.operationId, {
              kind: 'not-created',
            });
          const clashesWith = await this.#cloudLetterCaseTwinOf(documentPath);
          if (clashesWith !== null) {
            const aliased = await this.#caseAliasOf(relPath, clashesWith);
            if (aliased === null) throw new CloudNameClashError(relPath, clashesWith);
            const mapped = this.#custody.findMappingByPath(this.#workspaceId, clashesWith);
            if (mapped !== null) {
              const admitted = await this.#admitDocument(mapped.relPath);
              if (admitted.kind !== 'admitted') throw new DocumentAdmissionRefused();
              this.#noteCaseAlias(mapped.docId, mapped.relPath, relPath);
              await this.#handleEdit(mapped.docId, admitted.path, content, null);
              return 'adopted';
            }
            const cloudSpelling = await this.#admitDocument(clashesWith);
            if (cloudSpelling.kind !== 'admitted') throw new DocumentAdmissionRefused();
            const cloud = await this.#reader.fetchServerDoc(aliased, cloudSpelling.path);
            if (cloud === null) throw new CloudNameClashError(relPath, clashesWith);
            this.#noteCaseAlias(docId, clashesWith, relPath);
            return this.#settleMintCollision(
              key,
              { ...target, documentPath: aliased, relPath: cloudSpelling.path },
              cloud,
              content,
            );
          }
          let cloudName = await this.#cloudSpellingOf(documentPath);
          if ((await this.#admitDocument(cloudName)).kind !== 'admitted')
            throw new DocumentAdmissionRefused();
          let cloud = await this.#reader.fetchServerDoc(cloudName, relPath);
          if (cloud === null && cloudName === documentPath && (await this.#refreshCloudNames())) {
            cloudName = this.#spellAsCloud(documentPath);
            if ((await this.#admitDocument(cloudName)).kind !== 'admitted')
              throw new DocumentAdmissionRefused();
            cloud = await this.#reader.fetchServerDoc(cloudName, relPath);
          }
          if (cloud === null && cloudName !== documentPath) {
            const destination = await this.#admitDocument(cloudName);
            if (destination.kind !== 'admitted') throw new DocumentAdmissionRefused();
            if (operation !== null)
              this.#custody.prepareOriginalCreation(
                operation.operationId,
                relPath,
                encoder.encode(content),
              );
            created = await this.#createOriginalPage(destination.path, operation);
            if (operation !== null && created === 'exists')
              this.#custody.recordOriginalCreationResult(operation.operationId, {
                kind: 'not-created',
              });
            if (created === 'exists' && (await this.#refreshCloudNames())) {
              cloudName = this.#spellAsCloud(documentPath);
              if ((await this.#admitDocument(cloudName)).kind !== 'admitted')
                throw new DocumentAdmissionRefused();
              cloud = await this.#reader.fetchServerDoc(cloudName, relPath);
            }
          }
          if (
            cloud !== null &&
            initialCreate &&
            cloudName === documentPath &&
            cloud.content !== content
          ) {
            await this.#collision.keepAside(initialCreate);
            return 'conflict';
          }
          if (cloud !== null)
            return this.#settleMintCollision(
              key,
              { ...target, documentPath: cloudName },
              cloud,
              content,
            );
          if (created === 'exists' && this.#cloudHoldsOtherExtension(relPath)) {
            await this.#collision.keepAside(relPath);
            return 'conflict';
          }
          boundName = cloudName;
        }
        if (createdPage(created)) {
          const converted = typeof created === 'object' ? created.convertedSibling : undefined;
          if (converted === undefined) {
            if (grouped?.result.kind !== 'created')
              this.#saveCreatedPage(key, relPath, operation, null);
          } else {
            const assetId = parseAssetId(converted.assetId);
            const sha256 = parseSha256Hex(converted.sha256);
            const asset =
              assetId === null ? null : this.#custody.assets.byAssetId(this.#workspaceId, assetId);
            const page = this.#custody.readMapping(key);
            if (
              assetId === null ||
              sha256 === null ||
              asset?.relPath !== converted.path ||
              asset.sha256 !== sha256 ||
              asset.byteLength !== converted.byteLength ||
              page?.relPath !== relPath
            )
              throw new Error('the converted text sibling has no local custody transition');
            if (operation !== null)
              this.#custody.recordOriginalCreationResult(operation.operationId, {
                kind: 'bound',
                cloudIdentity: null,
              });
            return 'created';
          }
          onCreated?.();
        }
        const conn = await this.#bind(
          boundName,
          relPath,
          initialCreate && createdPage(created) ? 'created' : undefined,
        );
        if (operation !== null)
          this.#custody.recordOriginalCreationResult(operation.operationId, {
            kind: 'bound',
            cloudIdentity: this.#cloudIdentity(conn.snapshot()),
          });
        const occupied = conn.readSource();
        if (occupied !== '') {
          const cloud: ServerDocSnapshot = { content: occupied, replicaUpdate: conn.snapshot() };
          conn.destroy();
          return this.#settleMintCollision(
            key,
            { ...target, documentPath: boundName },
            cloud,
            content,
          );
        }
        const binding = this.#register(docId, boundName, relPath, conn);
        this.#emit({ kind: 'created', documentPath: boundName, relPath });
        this.#pushSource(binding, relPath, content);
        await this.#settleAfterPush(key, binding, relPath, content);
        return 'created';
      },
    );
  }

  async #createOriginalPage(
    relPath: AdmittedDocumentPath,
    operation: RecoveryOperation | null,
    result?: Exclude<InitialCreateResult, { kind: 'retry' }>,
  ): Promise<CreatePageOutcome> {
    try {
      if (result?.kind === 'failed') throw result.error;
      if (result?.kind === 'exists') return 'exists';
      const outcome = result?.kind === 'created' ? result : await this.#sendCreatePage(relPath);
      if (createdPage(outcome)) this.#noteCloudPath(relPath);
      return outcome;
    } catch (error) {
      if (operation !== null && creationNotCommitted(error))
        this.#custody.recordOriginalCreationResult(operation.operationId, {
          kind: 'not-created',
        });
      throw error;
    }
  }

  async #settleMintCollision(
    key: DocKey,
    target: AdmittedTarget,
    cloud: ServerDocSnapshot,
    content: string,
  ): Promise<MintOutcome> {
    const collision = cloud.content === content ? 'adopted' : 'conflict';
    setActiveSpanAttributes({ 'mint.collision': collision });
    if (collision === 'adopted') {
      await this.#adoptCloudDoc(key, target, cloud);
      return 'adopted';
    }
    this.#raiseCloudDivergence(key, target, cloud, content, null, CREATE_DIVERGENCE);
    return 'conflict';
  }

  #saveCreatedPage(
    key: DocKey,
    relPath: string,
    operation: RecoveryOperation | null,
    cloudIdentity: string | null,
  ): void {
    this.#commitCreatedPage(key, relPath);
    if (operation !== null)
      this.#custody.recordOriginalCreationResult(operation.operationId, {
        kind: 'bound',
        cloudIdentity,
      });
  }

  #commitCreatedPage(key: DocKey, relPath: string): void {
    const { inode, fileBirth } = this.#hints(relPath);
    this.#custody.commit({
      key,
      seq: this.#nextSeq(key),
      replicaUpdate: EMPTY_REPLICA_UPDATE,
      baseBytes: encoder.encode(''),
      mapping: { relPath, inode, fileBirth },
    });
  }

  async #settleFolderSyncCreatedPage(
    relPath: string,
    cloudIdentity: string,
  ): Promise<CreatedPageSettlement> {
    const admitted = await this.#admitDocument(relPath);
    if (admitted.kind !== 'admitted') throw new DocumentAdmissionRefused();
    const documentPath = admitted.path;
    if ((await this.#remoteCloudIdentity(admitted.path)) !== cloudIdentity)
      return 'identity-unconfirmed';
    const key = { workspaceId: this.#workspaceId, docId: this.#documentKeyFor(documentPath) };
    this.#commitCreatedPage(key, admitted.path);
    this.#creationProven(key, admitted.path, cloudIdentity);
    return 'settled';
  }

  #creationProven(key: DocKey, relPath: string, cloudIdentity: string): void {
    const episode = this.#custody.readRecoveryEpisode(key);
    if (episode?.outcome !== 'identity-uncertain') return;
    const receipt = this.#custody
      .recoveryOperationsNewestFirst(episode.incidentId)
      .find((operation) => this.#custody.originalCreationPath(operation.operationId) === relPath);
    if (receipt === undefined) return;
    if (this.#originalOperations.get(key.docId)?.receipt.operationId === receipt.operationId)
      this.#originalOperations.delete(key.docId);
    if (receipt.completedAtMs === null) {
      this.#custody.completeBoundCreation(receipt.operationId, cloudIdentity, Date.now());
      return;
    }
    this.#custody.confirmInterruptedCreation(receipt.operationId, relPath, cloudIdentity);
    this.#markedThisTurn.delete(key.docId);
    this.#clearIfSettled(key.docId, settledHow(receipt.origin));
  }

  async #completeFolderSyncPageCreate(
    key: DocKey,
    relPath: string,
    committedSource: string,
    localSource: string,
  ): Promise<void> {
    const admitted = await this.#admitDocument(relPath);
    if (admitted.kind !== 'admitted') throw new DocumentAdmissionRefused();
    const local = await this.#readLocalWithin(admitted.path);
    if (local?.kind !== 'found' || local.text !== localSource)
      throw new Error('the created page no longer has its registered local source');
    const documentPath = admitted.path;
    const conn = await this.#bind(documentPath, admitted.path);
    const current = conn.readSource();
    if (current !== committedSource && current !== localSource) {
      conn.destroy();
      throw new Error('the created page changed before its local content settled');
    }
    const binding = this.#register(key.docId, documentPath, admitted.path, conn);
    if (current !== localSource) this.#pushSource(binding, admitted.path, localSource);
    await this.#settleAfterPush(key, binding, admitted.path, localSource);
  }

  async #adoptCloudDoc(
    key: DocKey,
    target: AdmittedTarget,
    cloud: ServerDocSnapshot,
  ): Promise<void> {
    this.#recordCloudDoc(key, target, cloud);
    const conn = await this.#bind(target.documentPath, target.relPath);
    this.#register(key.docId, target.documentPath, target.relPath, conn);
  }

  #recordCloudDoc(key: DocKey, target: AdmittedTarget, cloud: ServerDocSnapshot): void {
    this.#advanceBaseline(target, () =>
      this.#custody.commit({
        key,
        seq: this.#nextSeq(key),
        replicaUpdate: cloud.replicaUpdate,
        baseBytes: encoder.encode(cloud.content),
        mapping: {
          relPath: target.relPath,
          contentHash: contentHash(cloud.content),
          ...this.#hints(target.relPath),
        },
      }),
    );
  }

  #raiseCloudDivergence(
    key: DocKey,
    target: AdmittedTarget,
    cloud: ServerDocSnapshot,
    ours: string,
    base: string | null,
    reason: string,
  ): void {
    this.#custody.commit({
      key,
      seq: this.#nextSeq(key),
      replicaUpdate: cloud.replicaUpdate,
      baseBytes: encoder.encode(base ?? ''),
      mapping: {
        relPath: target.relPath,
        contentHash: contentHash(ours),
        ...this.#hints(target.relPath),
      },
    });
    this.#custody.recordConflict(
      key,
      { reason, base: base ?? '', ours, theirs: cloud.content },
      this.#nextSeq(key),
    );
    this.#markConflict(key.docId, target.relPath, reason, 'both-modified');
  }

  #readLocalTarget(relPath: string): Promise<DocTarget | UnadmittedDoc<PageSizeRefusal>> {
    const mapping = this.#mappingAt(relPath);
    const assertAdmitted = () => this.#assertDocumentAdmitted(relPath);
    return resolveDocTargetWithin<PageSizeRefusal>(
      this.#boundFolder,
      relPath,
      { atSize: this.#pageSizeGate(mapping?.docId) },
      this.#docReadFs,
      assertAdmitted,
    );
  }

  async #readLocalWithin(
    relPath: AdmittedDocumentPath,
  ): Promise<FoundDoc | UnadmittedDoc<PageSizeRefusal> | null> {
    const local = await this.#readLocalTarget(relPath);
    if (local.kind === 'unadmitted') return local;
    if (local.kind !== 'found') return absentOrThrow(relPath, local);
    this.#endPathRefusal(relPath);
    return local;
  }

  async #readLocal(relPath: AdmittedDocumentPath): Promise<FoundDoc | null> {
    const local = await this.#readLocalWithin(relPath);
    if (local?.kind === 'unadmitted') throw local.refusal;
    return local;
  }

  async #readAdmittedLocal(relPath: string): Promise<FoundDoc | null> {
    const admission = await this.#admitDocument(relPath);
    return admission.kind === 'admitted' ? this.#readLocal(admission.path) : null;
  }

  async #readPage(relPath: string): Promise<FoundDoc | null> {
    const local = await this.#readPageTarget(relPath, this.#mappingAt(relPath));
    if (local.kind === 'unadmitted') throw local.refusal;
    if (local.kind !== 'found') return absentOrThrow(relPath, local);
    this.#endPathRefusal(relPath);
    return local;
  }

  #readPageTarget(
    relPath: string,
    mapping: DocMappingWithId | null,
  ): Promise<DocTarget | UnadmittedDoc<PageRefusal>> {
    const assertAdmitted = () => this.#assertDocumentAdmitted(relPath);
    return resolveDocTargetWithin<PageRefusal>(
      this.#boundFolder,
      relPath,
      { atSize: this.#pageSizeGate(mapping?.docId), ofBytes: pageEncodingRefusal },
      this.#docReadFs,
      assertAdmitted,
    );
  }

  async #oversizeOnDisk(relPath: AdmittedDocumentPath): Promise<PageSizeRefusal | undefined> {
    const mapping = this.#mappingAt(relPath);
    if (mapping === null) return undefined;
    const sized = await sizeDocTarget(this.#boundFolder, relPath, this.#docReadFs);
    if (sized.kind !== 'sized') return undefined;
    return this.#pageSizeGate(mapping.docId)(sized.size);
  }

  #pageSizeGate(docId: string | undefined): (size: number) => PageSizeRefusal | undefined {
    const cloudBytes = docId === undefined ? 0 : this.#cloudBytesOf(docId);
    return (size) => pageSizeRefusal(size, cloudBytes);
  }

  #cloudBytesOf(docId: string): number {
    const binding = this.#bindings.get(docId);
    if (binding !== undefined) return documentSourceBytes(binding.conn.readSource());
    const base = this.#custody.readBase({ workspaceId: this.#workspaceId, docId });
    return base?.baseBytes.byteLength ?? 0;
  }

  #refusePage(mapping: DocMappingWithId, refusal: PageRefusal): void {
    const target = {
      docId: mapping.docId,
      documentPath: mapping.relPath,
      relPath: mapping.relPath,
    };
    void this.#enqueue(async () => {
      if (this.#stopRequested()) return;
      const current = this.#custody.readMapping({
        workspaceId: this.#workspaceId,
        docId: mapping.docId,
      });
      if (current === null || current.relPath !== mapping.relPath) return;
      this.#markedThisTurn.clear();
      this.#failOp(target, refusal, 'batch-op');
    }).catch((err) => {
      this.#log.warn(
        { docId: mapping.docId, err: asError(err) },
        'could not record a page refusal',
      );
    });
  }

  async #probeLocal(relPath: string): Promise<FoundLocation | null> {
    const location = await locateDocTarget(this.#boundFolder, relPath, this.#docReadFs);
    if (location.kind !== 'found') return absentOrThrow(relPath, location);
    this.#endPathRefusal(relPath);
    return location;
  }

  #endPathRefusal(relPath: string): void {
    const fold = pathFold(relPath);
    for (const entry of this.#stuck.all()) {
      if (entry.reason === 'path-refused' && pathFold(entry.relPath) === fold) {
        this.#stuck.clear(entry.docId, 'local');
      }
    }
  }

  async #diskSpelling(relPath: string): Promise<string> {
    const spelling = await resolveDiskSpelling(this.#boundFolder, relPath);
    if (spelling.kind === 'undetermined') throw spellingFailure(relPath, spelling.cause);
    return spelling.kind === 'found' ? spelling.relPath : relPath;
  }

  #resolveWriteTarget(relPath: string, documentPath: string): string | null {
    const seen = `${documentPath}\u0000${relPath}`;
    try {
      const absPath = resolveWriteTargetWithinFolder(relPath, this.#boundFolder, this.#hostNames);
      this.#refusalsNoticed.delete(seen);
      return absPath;
    } catch (err) {
      const refused = err instanceof WriteEscapeError ? err : null;
      if (refused === null) {
        this.#log.warn(
          { documentPath, relPath, err: asError(err) },
          'skipped a write to an unresolvable path; the document stays unsynced',
        );
      }
      const cause = refused?.refusal ?? 'unresolvable';
      if (this.#refusalsNoticed.get(seen) !== cause) {
        this.#refusalsNoticed.set(seen, cause);
        this.#notices.record({
          workspaceId: this.#workspaceId,
          actor: 'openknowledge-service',
          reason: WRITE_TARGET_REFUSED,
          doc: documentPath,
          detail:
            refused === null
              ? `'${relPath}' could not be resolved; left untouched`
              : `'${relPath}' would leave the bound folder (${refused.refusal}); left untouched`,
        });
      }
      return null;
    }
  }

  async #materialize(
    key: DocKey,
    documentPath: string,
    relPath: AdmittedDocumentPath,
    replicaUpdate: Uint8Array,
    server: string,
    accountedBytes: Uint8Array | null = this.#custody.readBase(key)?.baseBytes ?? null,
    remoteRevision?: string,
    cleanIncoming = false,
  ): Promise<MaterializeOutcome> {
    if (!(await this.#publicationAdmitted(key))) return 'held';
    if (this.#custody.hasPublicationAbsence(key) && this.#custody.readPublication(key) === null)
      return 'held';
    const seq = this.#nextSeq(key);
    return withSpan(
      'daemon.materialize',
      { attributes: { 'doc.name': documentPath, 'doc.seq': seq } },
      async (): Promise<MaterializeOutcome> => {
        this.#injectFailure('materialize', { documentPath, relPath });
        if (this.#markersBlock(key, relPath, server)) return 'quarantined';
        const admission = await this.#admitDocument(relPath);
        if (admission.kind !== 'admitted') return 'held';
        const diskRelPath = admission.diskPath;
        this.#noteCaseAlias(key.docId, relPath, diskRelPath);
        const absPath = this.#resolveWriteTarget(diskRelPath, documentPath);
        if (absPath === null) return 'path-refused';
        const landing = { docId: key.docId, documentPath, relPath };
        if (
          cleanIncoming
            ? this.#holdDefers('landing', landing)
            : this.#deferWhileHeld('landing', landing)
        )
          return 'safety-held';
        if (this.#diskFull.held) return 'disk-full';
        assertAdmitted(
          this.#gate.require('local-landing', {
            documentPath,
            relPath,
            ...(cleanIncoming && { cleanIncoming: true }),
          }),
        );
        const recovery = await this.#materializer.recover(key);
        if (recovery?.kind === 'held') {
          const held = await this.#resumeHeldPublication(key, recovery);
          if (held === null) return this.#custody.hasPublicationAbsence(key) ? 'held' : 'written';
          this.#holdPublication(key, held);
          return 'held';
        }
        if (recovery !== null) {
          if (!(await this.#finishRecoveredPublication(key, recovery))) return 'held';
          if (recovery.state === 'published') accountedBytes = recovery.incoming;
        }
        if (this.#custody.readMapping(key) === null) {
          this.#custody.commitMapping(key, seq, {
            relPath,
            contentHash:
              accountedBytes === null ? null : contentHash(decoder.decode(accountedBytes)),
          });
        }
        const pendingPushEvidence = await this.#pendingPushEvidence(key, documentPath, relPath);
        const result = await this.#materializer.materialize({
          key,
          relPath: diskRelPath,
          absPath,
          content: server,
          replicaUpdate,
          seq,
          accountedBytes,
          executable: this.#serverExecutables.has(documentPath),
          ...(cleanIncoming && { cleanIncoming: true }),
        });
        if (accountedBytes !== null) this.#markDisplaced(diskRelPath, accountedBytes);
        if (result.kind === 'held') {
          const held = await this.#resumeHeldPublication(key, result);
          if (held === null) {
            if (this.#custody.hasPublicationAbsence(key)) return 'held';
            this.#landedDuringPush(key, pendingPushEvidence);
            this.#emit({
              kind: 'materialized',
              documentPath,
              relPath,
              initial: this.#initialMaterialization,
            });
            return 'written';
          }
          this.#holdPublication(key, held);
          return 'held';
        }
        if (result.kind === 'recovered')
          throw new Error('Publication ownership changed during materialization');
        this.#custody.commitMapping(key, seq, {
          relPath,
          contentHash: contentHash(server),
          fileIdentity: result.file.fileIdentity,
          ...(remoteRevision !== undefined && { remoteRevision }),
          ...(result.executable !== undefined && { executable: result.executable }),
          ...this.#hints(diskRelPath),
        });
        this.#acknowledgeObservations(diskRelPath, result.file, result.file.bytes);
        this.#noteOwnLanding(diskRelPath, result.file);
        this.#landedDuringPush(key, pendingPushEvidence);
        this.#emit({
          kind: 'materialized',
          documentPath,
          relPath,
          initial: this.#initialMaterialization,
        });
        return 'written';
      },
    );
  }

  #holdPublication(key: DocKey, held: HeldPublication): void {
    const record = {
      reason: 'block-conflict',
      base: held.base === null ? '' : decoder.decode(held.base),
      ours: held.local === null ? '' : decoder.decode(held.local),
      theirs: decoder.decode(held.incoming),
    };
    if (this.#custody.readConflicts(key).at(-1)?.reason !== record.reason) {
      this.#custody.recordConflict(key, record, this.#nextSeq(key));
      this.#log.warn(
        { docId: key.docId, holdReason: held.reason },
        'document publication remains held',
      );
    }
    setActiveSpanAttributes({ 'publication.hold_reason': held.reason });
    this.#markConflict(
      key.docId,
      held.relPath,
      record.reason,
      held.local === null ? 'delete-modify' : 'both-modified',
    );
  }

  async #settlePendingPublication(key: DocKey): Promise<boolean> {
    if (!(await this.#publicationAdmitted(key))) return false;
    if (this.#custody.readPublication(key) === null)
      return !this.#custody.hasPublicationAbsence(key);
    const recovered = await this.#materializer.recover(key);
    if (recovered === null) return !this.#custody.hasPublicationAbsence(key);
    if (recovered.kind === 'held') {
      const held = await this.#resumeHeldPublication(key, recovered);
      if (held === null) return !this.#custody.hasPublicationAbsence(key);
      this.#holdPublication(key, held);
      return false;
    }
    const finished = await this.#finishRecoveredPublication(key, recovered);
    if (
      finished &&
      !this.#custody.hasPublicationAbsence(key) &&
      !this.#originalOperations.has(key.docId) &&
      this.#stuck.get(key.docId) === null
    ) {
      for (const receipt of this.#custody.unsettledRecoveryOperations(this.#workspaceId)) {
        if (
          receipt.docId === key.docId &&
          receipt.completedAtMs === null &&
          this.#custody.readRecoveryEpisodeById(receipt.incidentId)?.outcome !==
            'identity-uncertain'
        )
          this.#custody.completeOriginalOperation(receipt.operationId, 'succeeded', Date.now());
      }
    }
    return finished && !this.#custody.hasPublicationAbsence(key);
  }

  async #resumeHeldPublication(
    key: DocKey,
    held: HeldPublication,
  ): Promise<HeldPublication | null> {
    const admission = await this.#admitDocument(held.relPath);
    if (admission.kind !== 'admitted' || !(await this.#publicationAdmitted(key))) return held;
    const relPath = admission.path;
    const publication = this.#custody.readPublication(key);
    const replica = this.#custody.readReplica(key);
    const mapping = this.#custody.readMapping(key);
    if (
      publication === null ||
      publication.id !== held.publicationId ||
      !publication.publicationSucceeded ||
      publication.stagedIdentity === null ||
      publication.sourceRemoval !== null ||
      (held.reason !== 'destination-recreated' && held.reason !== 'recovery-required') ||
      !equalPublicationBytes(publication.displacedBytes, publication.accountedBytes) ||
      replica === null ||
      replica.seq < publication.seq ||
      mapping === null ||
      this.#custody.readConflicts(key).length > 0 ||
      this.#conflictOpen(key.docId, mapping.relPath)
    )
      return held;
    const local = await this.#readLocal(relPath);
    if (held.local === null) {
      if (
        local !== null ||
        this.#holdClosed() ||
        !this.#custody.accountPublicationAbsence(key, publication.id)
      )
        return held;
      const changed = await this.#materializer.retirePublication(
        key,
        {
          publicationId: publication.id,
          versions: [held.base, held.incoming, null],
          destination: null,
        },
        { cleanIncoming: true },
      );
      if (changed !== null) return changed;
      await this.#finishPublicationOriginal(key, publication.id);
      this.#queuePublicationAbsence(key);
      return null;
    }
    const base = this.#custody.readBase(key);
    let binding = this.#bindings.get(key.docId);
    if (base !== null && base.seq > publication.seq) {
      if (replica.seq < base.seq) return held;
      return this.#retireAcceptedPublication(key, held, relPath, base.baseBytes, local, binding);
    }
    if (local === null) return held;
    const laterSave = !equalPublicationBytes(local.bytes, held.local);
    const documentPath = mapping.relPath;
    this.#custody.captureFile(key, held.relPath, local.bytes, 'publication-save');
    await this.#finishPublicationOriginal(key, publication.id);
    await this.#admitPublicationDescendant(
      { docId: key.docId, documentPath, relPath: mapping.relPath },
      'publication-save',
    );
    if (laterSave) {
      const theirs = await this.#cloudChangeSince(key, documentPath, mapping.relPath, held.local);
      if (theirs !== null)
        return { ...held, base: held.local, local: local.bytes, incoming: theirs };
    }
    if (binding === undefined) {
      const saved = this.#hydrateReplica(key);
      if (saved === undefined) return held;
      let conn: GuardedDocConnection;
      try {
        conn = await this.#bind(documentPath, relPath, saved);
      } catch (error) {
        if (!saved.isDestroyed) saved.destroy();
        if (isMovedAwayRefusal(error))
          return { ...held, base: held.local, local: local.bytes, incoming: new Uint8Array() };
        throw error;
      }
      binding = this.#register(key.docId, documentPath, relPath, conn);
      this.#adoptRecoveredPush(binding);
    }
    const ancestor = decoder.decode(laterSave ? held.local : publication.incomingBytes);
    const theirs = binding.conn.readSource();
    if (laterSave && theirs !== ancestor) throw new CollaborationUnavailableError(documentPath);
    let content: string;
    if (theirs === ancestor) {
      const decision = decideLocalPush(ancestor, local.text);
      if (decision.kind !== 'push') return held;
      content = decision.content;
    } else {
      const input = {
        documentPath: binding.documentPath,
        base: ancestor,
        ours: local.text,
        theirs,
      };
      const decision = decideApply(input, evaluateMerge(input, documentReconciler(relPath)));
      if (decision.kind !== 'apply') return held;
      content = decision.newContent;
    }
    if (this.#custody.readPublication(key)?.id !== publication.id)
      throw new Error('Publication ownership changed before accepting a folder save');
    if (binding.conn.readSource() !== content) this.#pushBeforeLanding(binding, relPath, content);
    const seq = this.#nextSeq(key);
    this.#custody.commit({
      key,
      seq,
      replicaUpdate: binding.conn.snapshot(),
      baseBytes: local.bytes,
      observedFile: local.file,
      mapping: {
        relPath: mapping.relPath,
        ...this.#observedHints(local.diskRelPath, local.file),
        contentHash: contentHash(local.text),
      },
    });
    const accepted = this.#custody.readBase(key);
    if (
      accepted?.seq !== seq ||
      !equalPublicationBytes(accepted.baseBytes, local.bytes) ||
      this.#custody.readReplica(key)?.seq !== seq
    )
      throw new Error('Accepted publication custody was not retained');
    this.#landedAfterAcceptance(key);
    return this.#retireAcceptedPublication(key, held, relPath, local.bytes, local, binding);
  }

  async #cloudChangeSince(
    key: DocKey,
    documentPath: string,
    relPath: string,
    save: Uint8Array,
  ): Promise<Uint8Array | null> {
    const cloud = await this.#readCloudDoc(documentPath, relPath);
    if (cloud === null) return new Uint8Array();
    const content = encoder.encode(cloud.content);
    const identity = this.#savedCloudIdentity(key);
    if (identity !== null && this.#cloudIdentity(cloud.replicaUpdate) !== identity) return content;
    return equalPublicationBytes(content, save) ? null : content;
  }

  async #readCloudDoc(documentPath: string, relPath: string): Promise<ServerDocSnapshot | null> {
    try {
      return await this.#evidenceReader.fetchServerDoc(documentPath, relPath);
    } catch (error) {
      if (isMovedAwayRefusal(error)) return null;
      throw error;
    }
  }

  async #heldForRepair(key: DocKey, held: HeldPublication): Promise<HeldPublication> {
    const mapping = this.#custody.readMapping(key);
    if (held.local === null || mapping === null) return held;
    const admission = await this.#admitDocument(held.relPath);
    if (admission.kind !== 'admitted') return held;
    const local = await this.#readLocal(admission.path);
    if (local === null || (await this.#readCloudDoc(mapping.relPath, mapping.relPath)) !== null)
      return held;
    return { ...held, base: held.local, local: local.bytes, incoming: new Uint8Array() };
  }

  async #retireAcceptedPublication(
    key: DocKey,
    held: HeldPublication,
    relPath: AdmittedDocumentPath,
    accepted: Uint8Array,
    local: FoundDoc | null,
    binding: Binding | undefined,
  ): Promise<HeldPublication | null> {
    if (local !== null && equalPublicationBytes(local.bytes, accepted))
      this.#acknowledgeObservations(
        this.#custody.readMapping(key)?.relPath ?? relPath,
        local.file,
        local.bytes,
      );
    const changed = await this.#materializer.retirePublication(
      key,
      {
        publicationId: held.publicationId,
        versions: [
          held.base,
          held.incoming,
          held.local,
          accepted,
          ...(local === null ? [] : [local.bytes]),
        ],
        destination: local === null ? null : { ...local.file, bytes: local.bytes },
      },
      { confirmedSave: true },
    );
    if (changed !== null) return changed;
    if (this.#custody.hasPublicationAbsence(key)) this.#queuePublicationAbsence(key);
    this.#scheduleReplaceRecheck(local?.absPath ?? join(this.#boundFolder, relPath));
    if (binding !== undefined && binding.conn.readSource() !== decoder.decode(accepted))
      this.#scheduleServerChange(key.docId);
    return null;
  }

  async #settlePublicationBeforeReset(
    key: DocKey,
    heldPublication: 'resume' | 'hold' | 'repair',
    routing?: DocumentAdmissionRouting,
  ): Promise<boolean> {
    if (!(await this.#publicationAdmitted(key, routing))) return false;
    this.#custody.readPublicationAbsence(key);
    const recovered = await this.#materializer.recover(key);
    if (recovered === null) return true;
    if (recovered.kind === 'held') {
      const held =
        heldPublication === 'resume'
          ? await this.#resumeHeldPublication(key, recovered)
          : heldPublication === 'repair'
            ? await this.#heldForRepair(key, recovered)
            : recovered;
      if (held !== null) this.#holdPublication(key, held);
      return false;
    }
    return this.#finishRecoveredPublication(key, recovered);
  }

  async #finishRecoveredPublication(
    key: DocKey,
    recovered: RecoveredPublication,
  ): Promise<boolean> {
    if (
      !(await this.#publicationAdmitted(key)) ||
      (await this.#admitDocument(recovered.relPath)).kind !== 'admitted'
    )
      return false;
    if (recovered.state === 'published') {
      if (this.#custody.commitBase(key, recovered.seq, recovered.incoming, recovered.file)) {
        this.#custody.commitMapping(key, recovered.seq, {
          relPath: recovered.relPath,
          contentHash: contentHash(decoder.decode(recovered.incoming)),
          fileIdentity: recovered.file.fileIdentity,
          ...(recovered.executable !== undefined && { executable: recovered.executable }),
          ...this.#hints(recovered.relPath),
        });
        this.#acknowledgeObservations(recovered.relPath, recovered.file, recovered.file.bytes);
      }
    }
    const changed = await this.#materializer.retirePublication(key, {
      publicationId: recovered.publicationId,
      versions: [recovered.base, recovered.incoming],
      destination: recovered.file,
    });
    if (changed === null) return !this.#custody.hasPublicationAbsence(key);
    const held = await this.#resumeHeldPublication(key, changed);
    if (held === null) return !this.#custody.hasPublicationAbsence(key);
    this.#holdPublication(key, held);
    return false;
  }

  #reportWalkFailures(walk: FolderWalk): void {
    for (const { err } of walk.unlisted) {
      if (!isMissingEntry(err)) this.#folderDiagnostics('directory', err);
    }
    for (const { err } of walk.entryFailures) {
      if (!isMissingEntry(err)) this.#folderDiagnostics('entry', err);
    }
  }

  async #walk(from?: string, notifyAssets = true): Promise<FolderWalk> {
    const discovery = this.#discovery();
    const walk = await walkFolder(
      this.#boundFolder,
      discovery.router,
      discovery.scope,
      (absDir) => {
        this.#injectFailure('enumerate', {
          documentPath: null,
          relPath: toPosix(relative(this.#boundFolder, absDir)),
        });
        return readdir(absDir, { withFileTypes: true });
      },
      from,
    );
    if (notifyAssets && walk.asset.length > 0) {
      this.#onAssetPaths(from === undefined ? 'walk' : 'watcher', walk.asset);
    }
    this.#noteDiskLinks(walk.links, from === undefined);
    if (from === undefined) this.#projectLocalSkips(walk, discovery.scope);
    this.#reportWalkFailures(walk);
    return walk;
  }

  async #healStrandedDocs(
    bound: readonly BoundCloudDocument[],
    serverNames: ReadonlySet<string>,
    routing: DocumentAdmissionRouting,
  ): Promise<void> {
    if (this.#settlingOnly()) {
      this.#reconcileOwed = true;
      return;
    }
    const entries = bound.toSorted((a, b) => a.cloudPath.localeCompare(b.cloudPath));
    const { order, signalledCount } = healVisitOrder(
      entries,
      this.#healCursor,
      this.#signalledDocs,
    );
    this.#signalledDocs.clear();
    const candidates: (BoundCloudDocument & { relPath: AdmittedDocumentPath })[] = [];
    let step = 0;
    for (
      ;
      step < order.length && step < HEAL_SCAN_MAX_PER_TICK && candidates.length < HEAL_MAX_PER_TICK;
      step++
    ) {
      if (this.#inputsClosed()) return;
      const entry = order[step];
      if (step >= signalledCount) this.#healCursor = entry.cloudPath;
      if (this.#capacityRetryDue(entry.docId, this.#clock.now())) continue;
      try {
        const admission = await this.#admitDocument(entry.relPath, routing);
        if (admission.kind !== 'admitted') continue;
        if (
          !(await this.#publicationAdmitted(
            { workspaceId: this.#workspaceId, docId: entry.docId },
            routing,
            admission.path,
          ))
        )
          continue;
      } catch (error) {
        this.#failOp(boundTarget(entry), error, 'reconcile-doc');
        continue;
      }
      if (this.#conflictOpen(entry.docId, entry.cloudPath)) continue;
      const alreadyBound = this.#bindings.has(entry.docId);
      const serverKnowsDoc = serverNames.has(entry.cloudPath);
      let diskRelPath: string | null = null;
      if (!alreadyBound && serverKnowsDoc) {
        const spelling = await resolveDiskSpelling(this.#boundFolder, entry.relPath);
        if (this.#inputsClosed()) return;
        if (spelling.kind === 'undetermined') {
          this.#failOp(
            boundTarget(entry),
            spellingFailure(entry.relPath, spelling.cause),
            'reconcile-doc',
          );
          continue;
        }
        diskRelPath = spelling.kind === 'found' ? spelling.relPath : null;
      }
      const qualifies = shouldHealStrandedDoc({
        alreadyBound,
        serverKnowsDoc,
        localFileExists: diskRelPath !== null,
      });
      if (!qualifies || diskRelPath === null) continue;
      const revision = this.#serverDocRevision.get(entry.cloudPath);
      if (revision !== undefined && entry.remoteRevision === revision) continue;
      let local: FoundLocation | null;
      try {
        local = await this.#probeLocal(diskRelPath);
      } catch (err) {
        if (this.#inputsClosed()) return;
        this.#failOp(boundTarget(entry), err, 'reconcile-doc');
        continue;
      }
      if (this.#inputsClosed()) return;
      if (local !== null) {
        const admitted = await this.#admitTarget({ ...entry, relPath: local.diskRelPath });
        if (admitted !== null) candidates.push(admitted);
      }
    }
    if (step < signalledCount) {
      for (const entry of order.slice(step, signalledCount))
        this.#signalledDocs.add(entry.cloudPath);
      this.#requestReconcile();
    }

    const snapshots = await mapWithConcurrency(
      candidates,
      RECONCILE_FETCH_CONCURRENCY,
      async (entry) => {
        try {
          await this.#admitOriginal(boundTarget(entry), 'stranded-reconcile');
          const text = await this.#readServerText(boundTarget(entry));
          return { entry, text, error: null };
        } catch (err) {
          return { entry, text: null, error: asError(err) };
        }
      },
    );
    for (const { entry, text, error } of snapshots) {
      if (this.#inputsClosed()) return;
      if (error !== null) {
        await this.#recordOriginalFailure(boundTarget(entry), error, 'reconcile-doc');
        if (!(error instanceof OriginalAdmissionRefused && error.deferred))
          this.#log.warn(
            { documentPath: entry.cloudPath, err: error },
            'stranded doc revision probe failed; retrying next reconcile',
          );
        continue;
      }
      const revision = this.#serverDocRevision.get(entry.cloudPath);
      let registered = false;
      const key: DocKey = { workspaceId: this.#workspaceId, docId: entry.docId };
      try {
        const base = this.#readBaseText(key);
        const local = await this.#readPage(entry.relPath);
        if (text !== null && text === base && local !== null && local.text === base) {
          if (revision !== undefined)
            this.#advanceBaseline(boundTarget(entry), () =>
              this.#custody.updateRemoteRevision(key, revision),
            );
          if (this.#stuck.get(entry.docId)?.owner === 'system') {
            this.#stuck.clear(entry.docId, 'retry');
          }
          continue;
        }
        const conn = await this.#bindReplica(key, entry.cloudPath, entry.relPath);
        registered = true;
        let converged: boolean;
        if (conn === null) {
          converged = await this.#rebindReplacedDoc(boundTarget(entry), true, null);
        } else {
          const binding = this.#register(entry.docId, entry.cloudPath, entry.relPath, conn);
          this.#adoptRecoveredPush(binding);
          converged = await this.#reconcileDoc(key, binding, true);
        }
        if (converged && revision !== undefined)
          this.#advanceBaseline(boundTarget(entry), () =>
            this.#custody.updateRemoteRevision(key, revision),
          );
        if (
          converged &&
          this.#originalOperations.get(entry.docId)?.phase.kind === 'namespace-refresh'
        ) {
          const settled = await this.#readPage(entry.relPath);
          if (settled !== null && this.#matchesCurrentBase(entry.docId, settled.text))
            this.#clearIfSettled(entry.docId, 'server');
        }
      } catch (err) {
        await this.#recordOriginalFailure(boundTarget(entry), err, 'reconcile-doc');
        if (registered) this.#dropBinding(entry.docId);
        if (isSafetyRefusal(err)) {
          const { reason, effect, phase, holds } = err.refusal;
          if (
            reason === 'phase' &&
            effect === 'local-landing' &&
            phase === 'settling' &&
            holds.length === 0
          )
            this.#publicationRecoveryOwed = true;
          else this.#recoveryOwed = true;
          this.#reconcileOwed = true;
          if (this.#gate.isOpen()) this.#afterSettled();
          else if (!this.#settlingOnly()) this.#gate.deferUntilRelease();
          return;
        }
        if (err instanceof ReadEscapeError) {
          continue;
        }
        if (isPageRefusal(err)) {
          this.#failOp(boundTarget(entry), err, 'reconcile-doc');
          continue;
        }
        this.#log.warn(
          {
            documentPath: entry.cloudPath,
            err: asError(err),
          },
          'stranded doc re-bind failed; retrying next reconcile',
        );
      }
    }
  }

  #capacityRetryDue(docId: string, now: number): boolean {
    const incident = this.#stuck.get(docId);
    return (
      incident !== null &&
      isLiveEditRefusal(incident) &&
      isResidentLimitRefusal(incident) &&
      !this.#stuck.hasEntryNotDue(docId, now)
    );
  }

  async #reconcileDoc(
    key: DocKey,
    binding: Binding,
    seenOnDisk: boolean,
    settledBase: string | null = null,
    earlierRead?: EvidenceRead,
  ): Promise<boolean> {
    if (this.#deferWhileHeld('reconcile', { docId: key.docId, documentPath: binding.documentPath }))
      return false;
    const { conn } = binding;
    const admission = await this.#admitDocument(binding.relPath);
    if (admission.kind !== 'admitted') return false;
    const relPath = admission.path;
    if (this.#conflictOpen(key.docId, binding.documentPath)) return false;
    if (!(await this.#settlePendingPublication(key))) return false;
    const base = settledBase ?? this.#agreedBase(key, binding) ?? '';
    const { local: onDisk, readOrder } =
      this.#unchangedSinceRead(earlierRead, relPath) ?? (await this.#readOrdered(relPath));
    const server = conn.readSource();
    if (this.#quarantineBlocks(key, relPath, server)) return false;
    const local = onDisk?.text ?? null;
    if (local === null && seenOnDisk) return false;
    if (local === null || local === base) {
      if (server !== local) {
        await this.#materialize(
          key,
          key.docId,
          relPath,
          conn.snapshot(),
          server,
          onDisk?.bytes ?? null,
        );
      }
      return !this.#custody.hasPublicationAbsence(key);
    }
    if (local === server && this.#outstandingPush.has(key.docId))
      return !this.#custody.hasPublicationAbsence(key);
    if (server === base) {
      const decision = decideLocalPush(base, local);
      if (decision.kind === 'push') {
        this.#pushSource(binding, relPath, local);
        this.#markConsumed(relPath, encoder.encode(local), readOrder);
        await this.#settleAfterPush(key, binding, relPath, local);
      } else {
        this.#custody.recordConflict(key, decision.record, this.#nextSeq(key));
        this.#markConsumed(relPath, encoder.encode(local), readOrder);
        await this.#materialize(
          key,
          key.docId,
          relPath,
          conn.snapshot(),
          server,
          onDisk?.bytes ?? null,
        );
        this.#markConflict(key.docId, relPath, decision.record.reason, 'both-modified');
      }
      return !this.#custody.hasPublicationAbsence(key);
    }
    await this.#merge(key, binding, relPath, base, local, server, readOrder);
    return !this.#custody.hasPublicationAbsence(key);
  }

  #assertFolderPathAdmitted(relPath: string): void {
    if (!mayReadFile(this.#scope, relPath)) throw new DocumentAdmissionRefused();
  }

  #assertDocumentAdmitted(
    relPath: string,
    router: LaneRouter = this.#unreadLaneRouterAssumingText,
  ): void {
    const mapping = this.#custody.findMappingByPath(this.#workspaceId, relPath);
    const paths =
      mapping === null
        ? [relPath]
        : [
            relPath,
            ...this.#publicationPaths({
              workspaceId: this.#workspaceId,
              docId: mapping.docId,
            }),
          ];
    for (const path of new Set(paths)) {
      if (this.#unreadDocumentAdmission(path, router) !== 'eligible')
        throw new DocumentAdmissionRefused();
    }
  }

  #pushSource(
    binding: Binding,
    relPath: AdmittedDocumentPath,
    content: string,
    push: 'pushed' | 'landing-pushed' = 'pushed',
  ): void {
    this.#assertDocumentAdmitted(relPath);
    const held = this.#heldLiveRefusal(binding, content);
    if (held !== null) throw held;
    const { conn, docId, documentPath } = binding;
    const refusal = pageSizeRefusal(
      documentSourceBytes(content),
      documentSourceBytes(conn.readSource()),
    );
    if (refusal !== undefined) throw refusal;
    const permit = this.#gate.require('remote-document-send', { docId, documentPath, relPath });
    if (conn.readSource() === content) return;
    binding.lastActiveAt = Date.now();
    this.#unacked.note(docId);
    permit.cross(() =>
      conn.transactSource((source) => applyFastDiff(source, source.toString(), content)),
    );
    this.#emit({ kind: 'pushed', documentPath, relPath });
    this.#announcePush(
      docId,
      push === 'pushed' ? { kind: 'pushed', content } : { kind: 'landing-pushed' },
      { documentPath, relPath },
    );
    this.#ackOutstanding(docId, documentPath, relPath, conn);
  }

  #adoptRecoveredPush(binding: Binding): void {
    const { conn, docId, documentPath, relPath } = binding;
    if (!conn.hasUnsyncedChanges || this.#outstandingPush.has(docId)) return;
    if (!this.#unacked.isUnfenced(docId)) return;
    this.#emit({ kind: 'pushed', documentPath, relPath });
    const recovered = this.#recoveredPublication(
      { workspaceId: this.#workspaceId, docId },
      binding,
    );
    this.#announcePush(
      docId,
      recovered === null
        ? { kind: 'recovered-unidentified' }
        : { kind: 'recovered', content: recovered },
      { documentPath, relPath },
    );
  }

  #pushBeforeLanding(binding: Binding, relPath: AdmittedDocumentPath, content: string): void {
    this.#pushSource(binding, relPath, content, 'landing-pushed');
  }

  #agreedBase(key: DocKey, binding: Binding): string | null {
    const base = this.#readBaseText(key);
    const outstanding = this.#outstandingPush.get(key.docId);
    if (outstanding !== undefined)
      return outstanding.kind === 'pending' ? outstanding.content : base;
    if (!binding.conn.hasUnsyncedChanges) return base;
    return this.#recoveredPublication(key, binding) ?? base;
  }

  #recoveredPublication(key: DocKey, binding: Binding): string | null {
    const replica = this.#custody.readReplica(key);
    const mapping = this.#custody.readMapping(key);
    if (replica === null || mapping === null || mapping.relPath !== binding.relPath) return null;
    const published = replicaSource(replica.updateBytes);
    return published !== null &&
      mapping.contentHash === contentHash(published) &&
      binding.conn.readSource() === published
      ? published
      : null;
  }

  async #pendingPushEvidence(
    key: DocKey,
    documentPath: string,
    relPath: string,
  ): Promise<PendingPushEvidence> {
    const outstanding = this.#outstandingPush.get(key.docId);
    if (outstanding?.kind !== 'pending') return 'unknown';
    let replica: ReturnType<CustodyStore['readReplica']>;
    try {
      replica = this.#custody.readReplica(key);
      if (replica === null || replicaSource(replica.updateBytes) !== outstanding.content)
        return 'unknown';
    } catch (err) {
      this.#log.warn(
        { documentPath, err: asError(err) },
        'could not read custody evidence for pending push',
      );
      return 'unknown';
    }
    try {
      const server = await this.#evidenceReader.fetchServerDoc(documentPath, relPath);
      if (server === null) {
        this.#log.warn(
          { documentPath },
          'server evidence read returned no document for pending push',
        );
        return 'unknown';
      }
      const serverDoc = new Y.Doc();
      try {
        Y.applyUpdate(serverDoc, server.replicaUpdate);
        return Y.snapshotContainsUpdate(Y.snapshot(serverDoc), replica.updateBytes)
          ? 'included'
          : 'excluded';
      } finally {
        serverDoc.destroy();
      }
    } catch (err) {
      this.#log.warn(
        { documentPath, err: asError(err) },
        'could not fetch or decode server evidence for pending push',
      );
      return 'unknown';
    }
  }

  #landedDuringPush(key: DocKey, pendingPushEvidence: PendingPushEvidence): void {
    const outstanding = this.#outstandingPush.get(key.docId);
    if (outstanding === undefined) return;
    if (outstanding.kind === 'pending') {
      if (pendingPushEvidence === 'included') {
        this.#advancePush(key.docId, { kind: 'included' });
      } else if (pendingPushEvidence === 'excluded') {
        this.#advancePush(key.docId, { kind: 'excluded' });
      } else {
        const replicaText = this.#replicaText(key);
        if (replicaText !== null)
          this.#advancePush(key.docId, { kind: 'replica-read', content: replicaText });
      }
    }
    try {
      this.#acknowledgeOutstanding(key);
    } catch (err) {
      const binding = this.#bindings.get(key.docId);
      this.#log.warn(
        { documentPath: binding?.documentPath ?? key.docId, err: asError(err) },
        'a confirmed push could not advance its local baseline; it stays outstanding',
      );
    }
  }

  #landedAfterAcceptance(key: DocKey): void {
    if (!this.#outstandingPush.has(key.docId)) return;
    this.#advancePush(key.docId, { kind: 'accepted' });
    this.#acknowledgeOutstanding(key);
  }

  #acknowledgeOutstanding(key: DocKey): void {
    const binding = this.#bindings.get(key.docId);
    if (binding !== undefined)
      this.#ackOutstanding(key.docId, binding.documentPath, binding.relPath, binding.conn);
  }

  #ackOutstanding(
    docId: string,
    documentPath: string,
    relPath: string,
    conn: GuardedDocConnection,
    observedFile?: FileObservation,
  ): void {
    if (
      conn.admissionRefusal !== null ||
      conn.liveEditRefusal !== null ||
      !conn.isSynced ||
      conn.hasUnsyncedChanges
    )
      return;
    const key = { workspaceId: this.#workspaceId, docId };
    const outstanding = this.#outstandingPush.get(docId);
    if (outstanding === undefined) {
      this.#clearDeliveredRecord(key, documentPath, relPath, conn, observedFile);
      return;
    }
    if (
      !this.#advanceConfirmedPush(key, documentPath, relPath, conn, observedFile) &&
      !this.#advanceAcknowledgedPush(key, documentPath, relPath, outstanding, observedFile)
    )
      return;
    this.#advancePush(docId, { kind: 'acked' });
    this.#unacked.acknowledge(docId);
    this.#emit({ kind: 'acked', documentPath, relPath });
    this.#clearLandedRefusal(docId, conn);
    this.#resumePageAwaitingTextSibling(docId);
  }

  #clearDeliveredRecord(
    key: DocKey,
    documentPath: string,
    relPath: string,
    conn: GuardedDocConnection,
    observedFile?: FileObservation,
  ): void {
    if (!this.#unacked.isUnfenced(key.docId)) return;
    const replica = this.#custody.readReplica(key);
    if (replica === null || !holdsSavedReplica(conn, replica.updateBytes)) return;
    const advanced = this.#advanceConfirmedPush(key, documentPath, relPath, conn, observedFile);
    this.#unacked.acknowledge(key.docId);
    if (advanced) this.#resumePageAwaitingTextSibling(key.docId);
  }

  #advanceConfirmedPush(
    key: DocKey,
    documentPath: string,
    relPath: string,
    conn: GuardedDocConnection,
    observedFile?: FileObservation,
  ): boolean {
    const confirmed = conn.confirmedSource;
    if (confirmed === null) return false;
    const replica = this.#custody.readReplica(key);
    const mapping = this.#custody.readMapping(key);
    const replicaText = replica === null ? null : replicaSource(replica.updateBytes);
    if (
      replica === null ||
      mapping === null ||
      mapping.relPath !== relPath ||
      mapping.contentHash !== contentHash(confirmed) ||
      replicaText !== confirmed
    )
      return false;
    return this.#commitAgreedBase(key, documentPath, relPath, replica.seq, confirmed, observedFile);
  }

  #advanceAcknowledgedPush(
    key: DocKey,
    documentPath: string,
    relPath: string,
    outstanding: OutstandingPush,
    observedFile?: FileObservation,
  ): boolean {
    if (outstanding.kind !== 'pending' || outstanding.settledSeq === undefined) return false;
    const mapping = this.#custody.readMapping(key);
    if (
      this.#custody.readReplicaSeq(key) !== outstanding.settledSeq ||
      mapping === null ||
      mapping.relPath !== relPath ||
      mapping.contentHash !== contentHash(outstanding.content)
    )
      return false;
    return this.#commitAgreedBase(
      key,
      documentPath,
      relPath,
      outstanding.settledSeq,
      outstanding.content,
      observedFile,
    );
  }

  #commitAgreedBase(
    key: DocKey,
    documentPath: string,
    relPath: string,
    seq: number,
    agreed: string,
    observedFile?: FileObservation,
  ): boolean {
    const admission = this.#gate.admit('baseline-advance', {
      docId: key.docId,
      documentPath,
      relPath,
    });
    if (admission.kind === 'refused') return false;
    const agreedBytes = encoder.encode(agreed);
    const advanced = admission.permit.cross(() =>
      this.#custody.commitBase(key, seq, agreedBytes, observedFile),
    );
    if (advanced) {
      const acknowledgedFile = observedFile ?? this.#custody.readAcknowledgedFile(key);
      if (acknowledgedFile !== null)
        this.#acknowledgeObservations(relPath, acknowledgedFile, agreedBytes);
    }
    return advanced;
  }

  #clearLandedRefusal(docId: string, conn: GuardedDocConnection): void {
    const stuck = this.#stuck.get(docId);
    if (stuck === null || !isLiveEditRefusal(stuck)) return;
    const mapping = this.#custody.readMapping({ workspaceId: this.#workspaceId, docId });
    if (mapping?.contentHash !== contentHash(conn.readSource())) return;
    this.#stuck.clear(docId, 'retry');
  }

  async #settleAfterPush(
    key: DocKey,
    binding: Binding,
    relPath: AdmittedDocumentPath,
    content: string,
  ): Promise<void> {
    const live = () =>
      binding.conn.admissionRefusal === null && binding.conn.liveEditRefusal === null;
    if (live()) this.#recordPushedReplica(key, binding, content);
    const read = await this.#readLocalWithin(relPath);
    if (!live()) return;
    const local = read?.kind === 'found' ? read : null;
    const observedFile = local?.text === content ? local.file : undefined;
    const priorMapping = local === null ? this.#custody.readMapping(key) : null;
    const mapping: DocMapping = {
      relPath: binding.relPath,
      contentHash: contentHash(content),
      ...(local === null
        ? {
            fileIdentity: priorMapping?.fileIdentity ?? null,
            inode: priorMapping?.inode ?? null,
            fileBirth: priorMapping?.fileBirth ?? null,
            size: null,
            mtimeMs: null,
          }
        : observedFile === undefined
          ? { ...this.#observedHints(local.diskRelPath, local.file), size: null, mtimeMs: null }
          : this.#observedHints(local.diskRelPath, observedFile)),
    };
    const previousBase = this.#custody.readBase(key);
    const seq = this.#nextSeq(key);
    this.#custody.commitReplicaPhase({
      key,
      seq,
      replicaUpdate: binding.conn.snapshot(),
      baseBytes: previousBase?.baseBytes ?? new Uint8Array(),
      ...(observedFile === undefined ? {} : { observedFile }),
      mapping,
    });
    const outstanding = this.#outstandingPush.get(key.docId);
    if (outstanding?.kind === 'pending' && outstanding.content === content)
      this.#advancePush(key.docId, { kind: 'baseline-settled', seq });
    if (this.#outstandingPush.has(key.docId))
      this.#ackOutstanding(
        key.docId,
        binding.documentPath,
        binding.relPath,
        binding.conn,
        observedFile,
      );
    else if (
      this.#advanceConfirmedPush(
        key,
        binding.documentPath,
        binding.relPath,
        binding.conn,
        observedFile,
      )
    )
      this.#resumePageAwaitingTextSibling(key.docId);
  }

  #recordPushedReplica(key: DocKey, binding: Binding, content: string): void {
    const prior = this.#custody.readMapping(key);
    this.#custody.commitReplicaPhase({
      key,
      seq: this.#nextSeq(key),
      replicaUpdate: binding.conn.snapshot(),
      baseBytes: this.#custody.readBase(key)?.baseBytes ?? new Uint8Array(),
      mapping: {
        relPath: binding.relPath,
        contentHash: contentHash(content),
        fileIdentity: prior?.fileIdentity ?? null,
        inode: prior?.inode ?? null,
        fileBirth: prior?.fileBirth ?? null,
        size: null,
        mtimeMs: null,
      },
    });
  }

  async #ensureBinding(docId: string, relPath: AdmittedDocumentPath): Promise<Binding | null> {
    const existing = this.#bindings.get(docId);
    if (existing !== undefined) {
      existing.lastUsed = ++this.#bindingClock;
      existing.lastActiveAt = Date.now();
      return existing;
    }
    const documentPath = relPath;
    try {
      this.#injectFailure('ensure-binding-missing-doc', { documentPath, relPath });
      const conn = await this.#bind(documentPath, relPath);
      return this.#register(docId, documentPath, relPath, conn);
    } catch (err) {
      if (isMovedAwayRefusal(err)) return null;
      throw err;
    }
  }

  #register(
    docId: string,
    documentPath: string,
    relPath: AdmittedDocumentPath,
    conn: GuardedDocConnection,
  ): Binding {
    this.#dropBinding(docId);
    this.#evictedLineage.delete(docId);
    const unobserveSource = conn.observeServerSourceChange(() => {
      this.#markBindingActive(docId);
      this.#scheduleServerChange(docId);
    });
    const ackFromConnection = () => {
      try {
        this.#ackOutstanding(docId, documentPath, relPath, conn);
      } catch (err) {
        this.#log.warn(
          { documentPath, err: asError(err) },
          'a settled page could not advance its local baseline or clear its unconfirmed-push record; both stay as they were',
        );
      }
    };
    const unobserveUnsynced = conn.onUnsyncedChanges(ackFromConnection);
    const unobserveSynced = conn.onSynced(ackFromConnection);
    const unobserveRefusal = conn.onLiveEditRefused((error) =>
      this.#onLiveEditRefused(docId, conn, error),
    );
    const unobserveAdmission = conn.onAdmissionRefused(() => this.#onAdmissionRefused(docId, conn));
    const unobserveLineage = conn.onLineageRefused(() => this.#onLineageRefused(docId, conn));
    const binding: Binding = {
      docId,
      documentPath,
      relPath,
      conn,
      unobserve: () => {
        unobserveSource();
        unobserveUnsynced();
        unobserveSynced();
        unobserveLineage();
        unobserveRefusal();
        unobserveAdmission();
      },
      lastUsed: ++this.#bindingClock,
      lastActiveAt: Date.now(),
    };
    this.#bindings.set(docId, binding);
    return binding;
  }

  #markBindingActive(docId: string): void {
    const binding = this.#bindings.get(docId);
    if (binding !== undefined) binding.lastActiveAt = Date.now();
  }

  #releaseIdleBindings(): void {
    const idleBefore = Date.now() - this.#bindingIdleMs;
    let released = 0;
    for (const binding of this.#bindings.values()) {
      if (binding.lastActiveAt > idleBefore || !this.#bindingQuiescent(binding)) continue;
      this.#releaseForOtherDocuments(binding.docId);
      released++;
    }
    if (released > 0) {
      this.#log.debug(
        { released, resident: this.#bindings.size },
        'released document bindings with no recent edits',
      );
    }
  }

  #releaseIdleBindingsBeside(refusedDocId: string): void {
    let released = 0;
    for (const binding of this.#bindings.values()) {
      if (binding.docId === refusedDocId || !this.#bindingQuiescent(binding)) continue;
      this.#releaseForOtherDocuments(binding.docId);
      released++;
    }
    if (released > 0) {
      this.#log.info(
        { docId: refusedDocId, released, resident: this.#bindings.size },
        'released idle document bindings so a capacity-refused change can retry',
      );
    }
  }

  #releaseForOtherDocuments(docId: string): void {
    this.#dropBinding(docId);
    this.#capacityReleaseCount++;
  }

  #releaseLeastRecentIdleBinding(refused: OpTarget): void {
    let oldest: Binding | undefined;
    for (const binding of this.#bindings.values()) {
      if (binding.docId === refused.docId || !this.#bindingQuiescent(binding)) continue;
      if (oldest === undefined || binding.lastUsed < oldest.lastUsed) oldest = binding;
    }
    if (oldest === undefined) return;
    this.#releaseForOtherDocuments(oldest.docId);
    this.#log.info(
      {
        documentPath: refused.documentPath,
        evictedPath: oldest.documentPath,
        resident: this.#bindings.size,
      },
      'released the least recently used idle document binding to free a resident slot',
    );
  }

  #bindingQuiescent({ docId, documentPath, conn }: Binding): boolean {
    return (
      !conn.hasUnsyncedChanges &&
      !this.#outstandingPush.has(docId) &&
      !this.#serverChangeTimers.has(docId) &&
      this.#stuck.get(docId) === null &&
      this.#stuck.byPath(documentPath) === null
    );
  }

  #pushLog(docId: string): PushTransitionLog {
    return createMachineTransitionLog({
      machine: 'folder-sync.push',
      transitions: OUTSTANDING_PUSH_TRANSITIONS,
      logger: {
        info: (fields, message) => this.#log.debug({ ...fields, docId }, message ?? ''),
        warn: (fields, message) => this.#log.warn({ ...fields, docId }, message ?? ''),
      },
    });
  }

  #announcePush(docId: string, event: OutstandingPushEvent, announced: AnnouncedPush): void {
    const current = this.#outstandingPush.get(docId);
    this.#applyPush(
      docId,
      current ?? OUTSTANDING_PUSH_NONE,
      event,
      announced,
      current?.log ?? this.#pushLog(docId),
    );
    this.#reannounceOutstanding(docId, announced);
  }

  #advancePush(docId: string, event: OutstandingPushEvent): void {
    const current = this.#outstandingPush.get(docId);
    if (current !== undefined)
      this.#applyPush(docId, current, event, current.announced, current.log);
  }

  #applyPush(
    docId: string,
    from: OutstandingPushState,
    event: OutstandingPushEvent,
    announced: AnnouncedPush,
    log: PushTransitionLog,
  ): void {
    const { step, next } = stepOutstandingPush(from, event);
    if (step.kind !== 'move') return;
    log.moved(event.kind, from.kind, next.kind);
    if (next.kind === 'none') this.#outstandingPush.delete(docId);
    else this.#outstandingPush.set(docId, { ...next, announced, log });
  }

  #reannounceOutstanding(docId: string, announced: AnnouncedPush): void {
    const current = this.#outstandingPush.get(docId);
    if (current !== undefined && current.announced !== announced)
      this.#outstandingPush.set(docId, { ...current, announced });
  }

  #dropBinding(docId: string, report: PushDropReport = 'now'): OutstandingPush | null {
    const current = this.#bindings.get(docId);
    if (current !== undefined && current.conn.admissionRefusal !== null) {
      const failure = this.#retainAdmissionReplica(current);
      if (failure !== null) throw failure;
    }
    if (this.#serverChangeTimers.has(docId)) this.#oweServerChange(docId);
    else if (current?.conn.admissionRefusal === null && !current.conn.isSynced) {
      this.#log.debug(
        { documentPath: current.documentPath },
        'released a page binding before its connection re-synced; the next reconcile reads the page',
      );
      this.#oweServerChange(docId);
    }
    const outstanding = this.#outstandingPush.get(docId) ?? null;
    this.#advancePush(docId, { kind: 'dropped' });
    if (outstanding !== null && report === 'now') this.#emitPushDropped(outstanding);
    this.#clearServerChangeTimer(docId);
    const binding = this.#bindings.get(docId);
    if (binding !== undefined) {
      binding.unobserve();
      binding.conn.destroy();
      this.#bindings.delete(docId);
    }
    return outstanding;
  }

  #emitPushDropped(push: OutstandingPush): void {
    this.#emit({
      kind: 'push-dropped',
      documentPath: push.announced.documentPath,
      relPath: push.announced.relPath,
    });
  }

  #retainFencedReplicasForShutdown(): void {
    const failures: Error[] = [];
    for (const binding of this.#bindings.values()) {
      if (binding.conn.admissionRefusal === null) continue;
      const failure = this.#retainAdmissionReplica(binding);
      if (failure !== null) failures.push(failure);
    }
    const first = failures[0];
    if (first !== undefined) throw new AdmissionReplicaRetentionError(first);
  }

  #teardownBindings(): void {
    this.#evictedLineage.clear();
    for (const [docId, push] of this.#outstandingPush) {
      this.#advancePush(docId, { kind: 'dropped' });
      this.#emitPushDropped(push);
    }
    for (const binding of this.#bindings.values()) {
      binding.unobserve();
      binding.conn.destroy();
    }
    this.#bindings.clear();
    for (const timer of this.#serverChangeTimers.values()) clearTimeout(timer);
    this.#serverChangeTimers.clear();
  }

  async #bind(
    documentPath: string,
    relPath: string,
    source?: Y.Doc | 'created',
    onMetadataConfirmed?: () => void,
  ): Promise<GuardedDocConnection> {
    await this.#reserveBindingSlot();
    const doc = source === 'created' ? undefined : source;
    return bindGuardedDoc({
      assertAdmitted: () => this.#assertDocumentAdmitted(relPath),
      liveness: this.#liveness,
      serverUrl: this.#serverUrl,
      documentPath,
      path: this.#serverPathOf(documentPath, relPath),
      ...(source === 'created' && { creationConfirmed: true }),
      ...(doc !== undefined && { doc, ownsDoc: true }),
      beforeConnect: () => {
        onMetadataConfirmed?.();
        if (doc !== undefined)
          assertAdmitted(this.#gate.require('remote-document-send', { documentPath }));
      },
      ...(this.#config.transport && { transport: this.#config.transport }),
      ...this.#bindTimeouts(documentPath),
    });
  }

  #bindTimeouts(documentPath: string): { syncTimeoutMs?: number; existenceTimeoutMs?: number } {
    const configured = this.#config.syncTimeoutMs;
    if (!this.#recoveryBinds && this.#stuck.byPath(documentPath) === null)
      return configured === undefined ? {} : { syncTimeoutMs: configured };
    const bound = Math.min(configured ?? RECOVERY_BIND_TIMEOUT_MS, RECOVERY_BIND_TIMEOUT_MS);
    return { syncTimeoutMs: bound, existenceTimeoutMs: bound };
  }

  async #bindReplica(
    key: DocKey,
    documentPath: string,
    relPath: string,
    onMetadataConfirmed?: () => void,
  ): Promise<GuardedDocConnection | null> {
    try {
      const stuck = this.#stuck.get(key.docId);
      const refused =
        stuck !== null &&
        (stuck.reason === 'cloud-open-too-large' ||
          isLiveEditRefusal(stuck) ||
          isResidentLimitRefusal(stuck));
      const conn = await this.#bind(
        documentPath,
        relPath,
        refused ? undefined : this.#hydrateReplica(key),
        onMetadataConfirmed,
      );
      try {
        if (refused) this.#refreshRefusedReplica(key, conn.snapshot());
        return conn;
      } catch (error) {
        conn.destroy();
        throw error;
      }
    } catch (err) {
      if (err instanceof DocLineageMismatchError) return null;
      throw err;
    }
  }

  #heldLiveRefusal(binding: Binding, content: string): LiveEditRefusal | null {
    const key = { workspaceId: this.#workspaceId, docId: binding.docId };
    if (
      !this.#stuck.hasEntryNotDue(binding.docId) ||
      this.#custody.readMapping(key)?.contentHash !== contentHash(content)
    )
      return null;
    const stuck = this.#stuck.get(binding.docId);
    if (stuck === null || !isLiveEditRefusal(stuck)) return null;
    return isResidentLimitRefusal(stuck)
      ? new LiveResidentLimitError(binding.documentPath)
      : new LiveDocumentTooLargeError(binding.documentPath);
  }

  #refreshRefusedReplica(key: DocKey, replicaUpdate: Uint8Array): void {
    this.#advanceBaseline({ docId: key.docId }, () =>
      this.#custody.commitReplicaPhase({
        key,
        seq: this.#nextSeq(key),
        replicaUpdate,
        baseBytes: this.#custody.readBase(key)?.baseBytes ?? new Uint8Array(),
      }),
    );
  }

  #notifyAdmissionRetentionPending(): void {
    try {
      this.#config.onAdmissionRetentionPending?.();
    } catch (error) {
      this.#folderDiagnostics('retention-status', error);
    }
  }

  #retainAdmissionReplica(binding: Binding): Error | null {
    if (this.#retainedAdmissionReplicas.has(binding.conn)) return null;
    const hadPending = this.hasPendingAdmissionRetention;
    try {
      const key = { workspaceId: this.#workspaceId, docId: binding.docId };
      if (this.#gate.status.holds.length > 0) {
        this.#custody.captureFile(
          key,
          binding.relPath,
          encoder.encode(binding.conn.readSource()),
          'unsent-before-hold',
        );
        this.#unacked.note(binding.docId);
        this.#unacked.fence(binding.docId);
      }
      this.#custody.commitReplicaPhase({
        key,
        seq: this.#nextSeq(key),
        replicaUpdate: binding.conn.snapshot(),
        baseBytes: this.#custody.readBase(key)?.baseBytes ?? new Uint8Array(),
      });
      this.#retainedAdmissionReplicas.add(binding.conn);
      if (hadPending && !this.hasPendingAdmissionRetention) {
        try {
          this.#config.onAdmissionRetentionSettled?.();
        } catch (error) {
          this.#folderDiagnostics('retention-status', error);
        }
      }
      return null;
    } catch (error) {
      const cause = asError(error);
      this.#notifyAdmissionRetentionPending();
      this.#scheduleMaintenance();
      this.#folderDiagnostics('retention', cause);
      const classification = classifyFailure(cause, 'reconcile-doc');
      try {
        this.#markStuck({
          docId: binding.docId,
          relPath: binding.relPath,
          reason: classification.reason,
          owner: classification.owner,
          detail: classification.detail,
        });
      } catch (statusError) {
        this.#folderDiagnostics('retention-status', statusError);
      }
      return cause;
    }
  }

  #finishAdmissionRefusal(binding: Binding): Error | null {
    const { docId, conn } = binding;
    const error = conn.admissionRefusal;
    if (this.#bindings.get(docId)?.conn !== conn || error === null) return null;
    const retentionFailure = this.#retainAdmissionReplica(binding);
    if (retentionFailure !== null) return retentionFailure;
    try {
      const excluded = error instanceof DocumentAdmissionRefused;
      this.#log.info(
        { event: 'document.admission-suspended', reason: excluded ? 'excluded' : 'unavailable' },
        'a document connection was suspended after its admission changed',
      );
      if (excluded) {
        const existing = this.#stuck.get(docId);
        if (existing !== null) this.#suspendExcludedIncident(existing);
      } else {
        this.#failOp(
          { docId, documentPath: binding.documentPath, relPath: binding.relPath },
          error,
          'reconcile-doc',
        );
      }
    } finally {
      if (this.#bindings.get(docId)?.conn === conn) this.#dropBinding(docId);
    }
    return null;
  }

  #onAdmissionRefused(docId: string, conn: GuardedDocConnection): void {
    const binding = this.#bindings.get(docId);
    if (binding?.conn !== conn || this.#retainAdmissionReplica(binding) !== null) return;
    void this.#enqueue(async () => {
      this.#finishAdmissionRefusal(binding);
    }).catch((error) => {
      this.#log.error(
        { event: 'document.admission-suspension-failed', cause: policyFailureCause(error) },
        'could not suspend a sync connection after admission changed',
      );
    });
  }

  #onLiveEditRefused(docId: string, conn: GuardedDocConnection, error: LiveEditRefusal): void {
    const binding = this.#bindings.get(docId);
    if (this.#stopRequested() || binding?.conn !== conn) return;
    const target = { docId, documentPath: binding.documentPath, relPath: binding.relPath };
    const key = { workspaceId: this.#workspaceId, docId };
    const replicaUpdate = conn.snapshot();
    const baseBytes = encoder.encode(conn.confirmedSource ?? this.#readBaseText(key) ?? '');
    const mapping = {
      relPath: binding.relPath,
      contentHash: contentHash(conn.readSource()),
      ...this.#hints(binding.relPath),
    };
    let step = 'status';
    context.with(ROOT_CONTEXT, () => {
      void this.#enqueue(async () => {
        try {
          this.#failOp(target, error, 'reconcile-doc');
          assertAdmitted(this.#gate.require('baseline-advance', target));
          const previousReplica = this.#custody.readReplica(key);
          if (previousReplica !== null) {
            step = 'base';
            if (!this.#custody.commitBase(key, previousReplica.seq, baseBytes))
              throw new Error('Confirmed refusal base changed before it could be retained');
          }
          step = 'mapping';
          const seq = this.#nextSeq(key);
          if (!this.#custody.commitMapping(key, seq, mapping))
            throw new Error('Refused file mapping changed before it could be retained');
          step = 'custody';
          this.#custody.commitReplicaPhase({
            key,
            seq: this.#nextSeq(key),
            replicaUpdate,
            baseBytes,
            mapping,
          });
        } finally {
          if (this.#bindings.get(docId)?.conn === conn) this.#dropBinding(docId);
        }
        if (this.#inputsClosed()) return;
        step = 'refresh';
        const cloud = await this.#reader.fetchServerDoc(target.documentPath, target.relPath);
        if (cloud !== null) this.#refreshRefusedReplica(key, cloud.replicaUpdate);
      }).catch((cause: unknown) => {
        if (isSafetyRefusal(cause)) {
          this.#failOp(target, cause, 'reconcile-doc');
          return;
        }
        this.#log.warn(
          { documentPath: target.documentPath, step, err: asError(cause) },
          'could not complete live refusal recovery',
        );
        try {
          this.#absorbFolderWide(asError(cause), target.documentPath, null);
        } catch (statusError) {
          this.#log.error(
            { documentPath: target.documentPath, step: 'status', err: asError(statusError) },
            'could not record live refusal recovery failure',
          );
        }
      });
    });
  }

  #lineageRefusedConn(docId: string): GuardedDocConnection | undefined {
    return this.#bindings.get(docId)?.conn ?? this.#evictedLineage.get(docId)?.conn;
  }

  #onLineageRefused(docId: string, conn: GuardedDocConnection): void {
    if (this.#stopRequested() || this.#lineageRefusedConn(docId) !== conn) return;
    this.#clearServerChangeTimer(docId);
    context.with(ROOT_CONTEXT, () => {
      void this.#enqueue(() => this.#recoverRefusedBinding(docId, conn)).catch((err) => {
        this.#failOp(this.#targetForDocId(docId), err, 'reconcile-doc');
      });
    });
  }

  async #recoverRefusedBinding(
    docId: string,
    refused: GuardedDocConnection,
    observedIdentity?: string,
  ): Promise<void> {
    if ((await this.#admitDocument(this.#targetForDocId(docId).relPath)).kind !== 'admitted')
      return;
    const refusedOwner = this.#bindings.get(docId) ?? this.#evictedLineage.get(docId);
    if (this.#inputsClosed() || refusedOwner?.conn !== refused) return;
    if (this.#deferWhileHeld('lineage-refusal', { docId })) return;
    const gone =
      (observedIdentity ??
        (await this.#remoteCloudIdentity(
          this.#serverPathOf(refusedOwner.documentPath, refusedOwner.relPath),
        ))) === null;
    const binding = this.#bindings.get(docId);
    const owner = binding ?? this.#evictedLineage.get(docId);
    if (this.#inputsClosed() || owner?.conn !== refused) return;
    this.#evictedLineage.delete(docId);
    if (gone) {
      if (binding === undefined) this.#requestReconcile();
      else
        this.#evictUnsettled(binding, new DocNotFoundError(refused.documentPath, this.#serverUrl));
      return;
    }
    const settledBase =
      'settledBase' in owner
        ? owner.settledBase
        : this.#outstandingPush.has(docId)
          ? refused.confirmedSource
          : null;
    try {
      const settled = await this.#rebindReplacedDoc(
        { docId, documentPath: owner.documentPath, relPath: owner.relPath },
        true,
        settledBase,
      );
      if (settled) this.#clearIfSettled(docId, 'server');
    } catch (err) {
      if (isMovedAwayRefusal(err)) return;
      throw err;
    }
  }

  async #rebindReplacedDoc(
    rawTarget: OpTarget,
    seenOnDisk: boolean,
    settledBase: string | null,
  ): Promise<boolean> {
    const target = await this.#admitTarget(rawTarget);
    if (
      target === null ||
      !(await this.#publicationAdmitted({ workspaceId: this.#workspaceId, docId: target.docId }))
    )
      return false;
    const key: DocKey = { workspaceId: this.#workspaceId, docId: target.docId };
    const rebase = this.#gate.require('baseline-advance', target);
    const operation = await this.#admitOriginal(target, 'lineage-replacement');
    if (operation !== null) await this.#preserveBeforeReplacement(key, target, operation);
    this.#dropBinding(target.docId);
    const conn = await this.#bind(target.documentPath, target.relPath);
    const binding = this.#register(target.docId, target.documentPath, target.relPath, conn);
    const baseRec = this.#custody.readBase(key);
    rebase.cross(() => {
      this.#custody.commitReplicaPhase({
        key,
        seq: this.#nextSeq(key),
        replicaUpdate: conn.snapshot(),
        baseBytes: baseRec?.baseBytes ?? new Uint8Array(),
      });
      this.#custody.clearOutstandingMode(key);
    });
    const local = await this.#readLocalWithin(target.relPath);
    const keptInTrash = local?.kind === 'found' && local.text !== conn.readSource() ? local : null;
    if (keptInTrash !== null) {
      await this.#trash.preserveBytes(
        target.relPath,
        `replaced/${trashStamp()}`,
        keptInTrash.bytes,
      );
    }
    this.#log.warn(
      {
        documentPath: target.documentPath,
        relPath: target.relPath,
        keptInTrash: keptInTrash !== null,
      },
      'the cloud refused the saved copy because another document now holds its path; rebound to that document',
    );
    return this.#reconcileDoc(key, binding, seenOnDisk, settledBase);
  }

  async #preserveBeforeReplacement(
    key: DocKey,
    target: AdmittedTarget,
    operation: RecoveryOperation,
  ): Promise<void> {
    const versions: CheckpointVersion[] = [];
    const local = await this.#readLocalWithin(target.relPath);
    if (local?.kind === 'found') versions.push({ role: 'disk', bytes: local.bytes });
    const base = this.#custody.readBase(key);
    if (base !== null) versions.push({ role: 'base', bytes: base.baseBytes });
    const replica = this.#custody.readReplica(key);
    if (replica !== null) versions.push({ role: 'replica', bytes: replica.updateBytes });
    const live = this.#bindings.get(key.docId)?.conn;
    if (live !== undefined) versions.push({ role: 'live', bytes: live.snapshot() });
    for (const conflict of this.#custody.readConflicts(key)) {
      versions.push(
        { role: 'conflict-base', bytes: encoder.encode(conflict.base) },
        { role: 'conflict-ours', bytes: encoder.encode(conflict.ours) },
        { role: 'conflict-theirs', bytes: encoder.encode(conflict.theirs) },
      );
    }
    const episode = this.#custody.readRecoveryEpisodeById(operation.incidentId);
    this.#custody.captureRecoveryCheckpoint({
      key,
      incidentId: operation.incidentId,
      checkpointId: randomUUID(),
      replacementId: episode?.replacementId ?? randomUUID(),
      relPath: target.relPath,
      versions,
    });
    await this.#config.operationCheckpoint?.('after-preservation', operation);
  }

  async #reserveBindingSlot(): Promise<void> {
    while (this.#bindings.size >= this.#maxResidentBindings) {
      const byAge = [...this.#bindings.values()].sort((a, b) => a.lastUsed - b.lastUsed);
      const candidate =
        byAge.find(({ conn }) => conn.isSynced && !conn.hasUnsyncedChanges) ?? byAge[0];
      if (candidate === undefined) return;
      const { docId, conn } = candidate;
      if (!conn.isSynced || conn.hasUnsyncedChanges) {
        try {
          await conn.waitForIdle(this.#config.syncTimeoutMs ?? 10_000);
        } catch (error) {
          if (this.#bindings.get(docId)?.conn === conn) this.#evictUnsettled(candidate, error);
          continue;
        }
        if (this.#bindings.get(docId)?.conn !== conn) continue;
        this.#ackOutstanding(docId, candidate.documentPath, candidate.relPath, conn);
      }
      this.#dropBinding(docId);
    }
  }

  #evictUnsettled(binding: Binding, error: unknown): void {
    const { docId, documentPath, relPath, conn } = binding;
    try {
      this.#refreshRefusedReplica({ workspaceId: this.#workspaceId, docId }, conn.snapshot());
    } catch (retention) {
      this.#log.warn(
        { documentPath, relPath, err: asError(retention), cause: asError(error).message },
        'kept a document connection that could not settle because its state could not be saved',
      );
      throw retention;
    }
    const movedAway = isMovedAwayRefusal(error);
    if (conn.lineageRefused && !movedAway)
      this.#evictedLineage.set(docId, {
        conn,
        documentPath,
        relPath,
        settledBase: this.#outstandingPush.has(docId) ? conn.confirmedSource : null,
      });
    this.#dropBinding(docId);
    if (
      movedAway ||
      conn.admissionRefusal !== null ||
      conn.lineageRefused ||
      conn.liveEditRefusal !== null
    ) {
      this.#log.info(
        { documentPath, err: asError(error) },
        'released a refused document connection so other documents can connect',
      );
      if (movedAway) this.#requestReconcile();
      return;
    }
    this.#log.warn(
      { documentPath, err: asError(error), syncTimeoutMs: this.#config.syncTimeoutMs ?? 10_000 },
      'released a document connection that did not settle in time so other documents can connect',
    );
    this.#failOp({ docId, documentPath, relPath }, error, 'reconcile-doc');
  }

  #hydrateReplica(key: DocKey): Y.Doc | undefined {
    if (this.#unacked.isFenced(key.docId)) return undefined;
    const replica = this.#custody.readReplica(key);
    if (replica === null) return undefined;
    const doc = new Y.Doc();
    try {
      Y.applyUpdate(doc, replica.updateBytes);
    } catch (err) {
      doc.destroy();
      let keptAs = key.docId;
      try {
        keptAs = this.#custody.readMapping(key)?.relPath ?? key.docId;
        this.#custody.retainOpaqueReplica(key, keptAs, replica);
      } catch (cause) {
        throw new SavedReplicaRetentionError(keptAs, { cause });
      }
      this.#log.warn(
        { docId: key.docId, err: asError(err) },
        'saved replica could not be decoded; kept its bytes and rebinding from the server copy and the local file',
      );
      return undefined;
    }
    return doc;
  }

  async #readObserved(relPath: AdmittedDocumentPath): Promise<ObservedDocument> {
    if (this.#stopRequested()) return { target: { kind: 'absent' } };
    const mapping = this.#custody.findMappingByPath(this.#workspaceId, relPath);
    const key = {
      workspaceId: this.#workspaceId,
      docId: mapping?.docId ?? this.#documentKeyFor(relPath),
    };
    const base = this.#custody.readBase(key);
    const pageMapping = this.#mappingAt(relPath);
    const target = await this.#readPageTarget(relPath, pageMapping);
    if (target.kind === 'unadmitted') {
      if (pageMapping !== null) this.#refusePage(pageMapping, target.refusal);
      else this.#log.warn({ relPath, err: target.refusal }, 'folder sync refused an unmapped page');
      return { target };
    }
    if (target.kind !== 'found' || this.#stopRequested()) return { target };
    const observation: FileChangeObservation = {
      local: target,
      baseText: base === null ? null : decoder.decode(base.baseBytes),
      accounted: this.#daemonWroteFile(key, target),
    };
    this.#observations.set(observation, { readOrder: ++this.#lastReadOrder, superseded: false });
    return { target, observation };
  }

  #daemonWroteFile(key: DocKey, found: FoundDoc): boolean {
    const acknowledged = this.#custody.readAcknowledgedFile(key);
    const base = this.#custody.readBase(key);
    const publication = this.#custody.readPublication(key);
    return (
      (acknowledged !== null &&
        sameFileObservation(acknowledged, found.file) &&
        equalPublicationBytes(base?.baseBytes ?? null, found.bytes)) ||
      (publication !== null &&
        publication.stagedIdentity === found.file.fileIdentity &&
        equalPublicationBytes(publication.incomingBytes, found.bytes))
    );
  }

  #outsideSaveRestoredBase(
    key: DocKey,
    observation: FileChangeObservation | undefined,
    local: FoundDoc | null,
    cloud: string,
  ): boolean {
    const base = this.#custody.readBase(key);
    if (observation === undefined || local === null || base === null) return false;
    const baseText = decoder.decode(base.baseBytes);
    return (
      observation.baseText === baseText &&
      cloud === baseText &&
      equalPublicationBytes(base.baseBytes, local.bytes) &&
      !this.#daemonWroteFile(key, local)
    );
  }

  async #readOrdered(relPath: AdmittedDocumentPath): Promise<OrderedRead> {
    const local = await this.#readPage(relPath);
    return { local, readOrder: ++this.#lastReadOrder };
  }

  #unchangedSinceRead(
    earlier: EvidenceRead | undefined,
    relPath: AdmittedDocumentPath,
  ): OrderedRead | null {
    if (earlier?.found === undefined) return null;
    const found = earlier.found;
    const recorded = { mtimeNs: BigInt(found.file.mtimeNs), ctimeNs: BigInt(found.file.ctimeNs) };
    if (
      found.diskRelPath !== relPath ||
      isRacyStat(recorded, earlier.startedAtNs) ||
      pageEncodingRefusal(found.bytes) !== undefined ||
      this.#pageSizeGate(this.#mappingAt(relPath)?.docId)(found.bytes.byteLength) !== undefined
    )
      return null;
    const current = observeFileSync(found.absPath);
    if (current === null || !sameFileObservation(current, found.file)) return null;
    this.#assertDocumentAdmitted(relPath);
    return { local: found, readOrder: ++this.#lastReadOrder };
  }

  #acknowledgeObservations(relPath: string, file: FileObservation, bytes: Uint8Array): void {
    for (const observation of this.#observations.keys()) {
      if (
        pathFold(observation.local.diskRelPath) === pathFold(relPath) &&
        sameFileObservation(observation.local.file, file) &&
        equalPublicationBytes(observation.local.bytes, bytes)
      )
        observation.accounted = true;
    }
  }

  #markConsumed(relPath: string, bytes: Uint8Array, readOrder: number | null): void {
    if (readOrder === null) return;
    for (const [observation, provenance] of this.#observations) {
      if (pathFold(observation.local.diskRelPath) !== pathFold(relPath)) continue;
      if (equalPublicationBytes(observation.local.bytes, bytes)) observation.accounted = true;
      else if (provenance.readOrder < readOrder) provenance.superseded = true;
    }
  }

  #markDisplaced(relPath: string, bytes: Uint8Array): void {
    for (const observation of this.#observations.keys()) {
      if (
        pathFold(observation.local.diskRelPath) === pathFold(relPath) &&
        equalPublicationBytes(observation.local.bytes, bytes)
      )
        observation.accounted = true;
    }
  }

  #nextSeq(key: DocKey): number {
    return (this.#custody.readReplica(key)?.seq ?? 0) + 1;
  }

  #readBaseText(key: DocKey): string | null {
    const baseRec = this.#custody.readBase(key);
    return baseRec === null ? null : decoder.decode(baseRec.baseBytes);
  }

  #watchTextSibling(pagePath: string): {
    readonly settledAt: (digest: string) => boolean;
    readonly release: () => void;
  } {
    const textPath = textSiblingOfPage(pagePath);
    const watched =
      textPath === undefined
        ? null
        : (this.#custody.findMappingByPath(this.#workspaceId, textPath)?.docId ?? null);
    if (watched !== null) this.#textSiblingSettledSinceCheck.set(watched, false);
    let waitingOn: string | null = null;
    return {
      settledAt: (digest) => {
        if (textPath === undefined) return true;
        const mapping = this.#custody.findMappingByPath(this.#workspaceId, textPath);
        if (mapping === null) return true;
        const agreed = this.#agreedTextHash(mapping.docId);
        if (agreed !== null && digest === `sha256:${agreed}`) return true;
        if (mapping.docId !== watched) this.#textSiblingSettledSinceCheck.set(mapping.docId, true);
        waitingOn = mapping.docId;
        return false;
      },
      release: () => {
        if (watched !== null && watched !== waitingOn)
          this.#textSiblingSettledSinceCheck.delete(watched);
      },
    };
  }

  #agreedTextHash(docId: string): string | null {
    if (
      this.#outstandingPush.has(docId) ||
      this.#bindings.get(docId)?.conn.hasUnsyncedChanges === true
    )
      return null;
    const key = { workspaceId: this.#workspaceId, docId };
    const mapping = this.#custody.readMapping(key);
    const base = this.#readBaseText(key);
    if (mapping === null || base === null) return null;
    const agreed = contentHash(base);
    return mapping.contentHash === agreed ? agreed : null;
  }

  #resumePageAwaitingTextSibling(docId: string): void {
    if (this.#textSiblingSettledSinceCheck.has(docId))
      this.#textSiblingSettledSinceCheck.set(docId, true);
    const pagePath = this.#pagesAwaitingTextSibling.get(docId);
    if (pagePath === undefined) return;
    const sibling = this.#custody.readMapping({ workspaceId: this.#workspaceId, docId });
    if (sibling?.relPath === textSiblingOfPage(pagePath) && this.#agreedTextHash(docId) === null)
      return;
    this.#pagesAwaitingTextSibling.delete(docId);
    this.#carry([pagePath]);
  }

  #hints(relPath: string): {
    inode: FileId | null;
    fileBirth: string | null;
    size: number | null;
    mtimeMs: number | null;
  } {
    const { inode, fileBirth, size, mtimeMs } = this.#statOf(relPath);
    return { inode, fileBirth, size, mtimeMs };
  }

  #statOf(relPath: string): {
    inode: FileId | null;
    fileBirth: string | null;
    size: number | null;
    mtimeMs: number | null;
    mode: number | null;
  } {
    try {
      return fileStatHints(join(this.#boundFolder, relPath));
    } catch {
      return { inode: null, fileBirth: null, size: null, mtimeMs: null, mode: null };
    }
  }

  #observedHints(
    relPath: string,
    file: FileObservation,
  ): ReturnType<typeof observationHints> & { fileBirth: string | null } {
    return { ...observationHints(file), fileBirth: this.#observedBirth(relPath, file) };
  }

  #observedBirth(relPath: string, file: FileObservation): string | null {
    const absPath = join(this.#boundFolder, relPath);
    try {
      const info = statSync(absPath, { bigint: true });
      return `${info.dev}:${info.ino}` === file.fileIdentity ? fileBirthFrom(absPath, info) : null;
    } catch {
      return null;
    }
  }

  #noteOwedBirth(
    owed: OwedBirth[],
    mapping: DocMappingWithId,
    relPath: string,
    hints: {
      inode: FileId | null;
      fileBirth: string | null;
      size: number | null;
      mtimeMs: number | null;
    },
  ): void {
    if (
      (mapping.fileBirth ?? null) === null &&
      hints.inode !== null &&
      hints.fileBirth !== null &&
      hintsMatch(mapping, hints)
    )
      owed.push({ docId: mapping.docId, relPath, inode: hints.inode, fileBirth: hints.fileBirth });
  }

  #recordBirths(owed: readonly OwedBirth[]): void {
    if (owed.length === 0) return;
    try {
      for (const { relPath } of owed)
        this.#injectFailure('inventory', { documentPath: relPath, relPath });
      this.#custody.recordMappingBirths(this.#workspaceId, owed);
    } catch (err) {
      this.#log.warn(
        {
          event: 'file-birth.unrecorded',
          documents: owed.length,
          docId: owed[0]?.docId,
          err: asError(err),
        },
        'birth times for unchanged documents were not recorded; the next inventory pass retries',
      );
    }
  }

  #noteLocalMode(mapping: DocMapping, mode: number | null): void {
    if (!this.#syncsModes || mode === null) return;
    const local = executableBitOf(mode, process.platform);
    if (
      local !== undefined &&
      local !== (mapping.executable === true) &&
      !this.#modeChangesRefused()
    )
      this.#requestReconcile();
  }

  #modeChangesRefused(): boolean {
    const refusal = this.#modeChangeRefusal;
    if (refusal === null) return false;
    if (refusal.principal !== (this.#config.principal?.() ?? null)) {
      this.#modeChangeRefusal = null;
      return false;
    }
    return (this.#config.refusalClock ?? Date.now)() < refusal.recheckAt;
  }

  async #fetchServerListing(): Promise<ServerListing> {
    return parseServerListing(await this.#readListing(), this.#listingRouter(), this.#hostNames);
  }

  async #readCountedListing<T>(parse: (raw: unknown) => T): Promise<T> {
    let raw: unknown;
    try {
      raw = await this.#readListing();
    } catch (error) {
      if (!(error instanceof ListingKeptMovingError)) this.#noteUnreachable(error);
      throw error;
    }
    let parsed: T;
    try {
      parsed = parse(raw);
    } catch (error) {
      if (error instanceof ListingRefusedError) this.#noteUnreachable(error);
      else this.#noteReachable();
      throw error;
    }
    this.#noteReachable();
    return parsed;
  }

  async #cloudAnswers(): Promise<boolean> {
    try {
      await this.#readListing();
      return true;
    } catch (err) {
      if (err instanceof ListingKeptMovingError) return true;
      this.#log.info({ err: asError(err) }, 'the cloud did not answer the document listing');
      return false;
    }
  }

  async #readListing(): Promise<unknown> {
    const api = daemonPublicApi(this.#serverUrl, this.#config.transport);
    const known = this.#rememberedListing;
    for (let attempt = 1; ; attempt += 1) {
      const pass = await listingPass(api, known);
      if (pass.kind === 'moved') {
        if (attempt < LISTING_DRIFT_ATTEMPTS) continue;
        throw new ListingKeptMovingError();
      }
      if (pass.kind === 'listed')
        this.#rememberedListing =
          pass.etag === undefined ? null : { etag: pass.etag, body: pass.body };
      return pass.body;
    }
  }

  #listingRouter(
    claimed: ReadonlySet<PathFold> = new Set(
      this.#custody.assets.settlements(this.#workspaceId).map((row) => row.relPathFold),
    ),
  ): LaneRouter {
    const router = createLaneRouter({
      scope: {
        ...NAME_ONLY_SCOPE,
        claimedRoute: (relPath) => (claimed.has(pathFold(relPath)) ? 'file' : undefined),
      },
      textDocuments: this.#holdsTextDocuments,
    });
    return {
      route: (relPath) => {
        const routed = router.route(relPath);
        if (routed.lane !== 'document') this.#routeTally.routed(routed, true);
        return routed;
      },
    };
  }

  #serverPathOf(documentPath: string, relPath: string): string {
    return this.#serverDocPaths.has(documentPath) ? documentPath : relPath;
  }

  #readAtServerPath(client: CollisionServerClient): CollisionServerClient {
    return {
      fetchServerDoc: (documentPath, relPath) =>
        client.fetchServerDoc(documentPath, this.#serverPathOf(documentPath, relPath)),
    };
  }

  async #cloudSpellingOf(documentPath: string): Promise<string> {
    if (this.#serverDocPaths.has(documentPath)) return documentPath;
    const known = this.#spellAsCloud(documentPath);
    if (known !== documentPath || !(await this.#refreshCloudNames())) return known;
    return this.#spellAsCloud(documentPath);
  }

  #spellAsCloud(documentPath: string): string {
    const segments = documentPath.split('/');
    const leaf = segments.pop() ?? documentPath;
    let parent = '';
    for (const segment of segments) {
      const path = parent === '' ? segment : `${parent}/${segment}`;
      parent = this.#cloudFolderByFold.get(pathFold(path)) ?? path;
    }
    const path = parent === '' ? leaf : `${parent}/${leaf}`;
    return this.#cloudDocByFold.get(pathFold(path)) ?? path;
  }

  #cloudHoldsOtherExtension(relPath: string): boolean {
    const stem = markdownStemFold(relPath);
    return (
      stem !== undefined &&
      [...this.#serverDocPaths].some((path) => path !== relPath && markdownStemFold(path) === stem)
    );
  }

  #learnCloudNames(listing: ServerListing): void {
    const folders = new Map<PathFold, string>();
    const docs = new Map<PathFold, string>();
    const addFolder = (path: string) => {
      for (let slash = path.indexOf('/'); slash >= 0; slash = path.indexOf('/', slash + 1)) {
        const ancestor = path.slice(0, slash);
        folders.set(pathFold(ancestor), ancestor);
      }
      folders.set(pathFold(path), path);
    };
    for (const folder of listing.folders) addFolder(folder);
    for (const { relPath } of listing.documents) {
      docs.set(pathFold(relPath), relPath);
      const slash = relPath.lastIndexOf('/');
      if (slash > 0) addFolder(relPath.slice(0, slash));
    }
    this.#cloudFolderByFold = folders;
    this.#cloudDocByFold = docs;
  }

  #refreshCloudNames(): Promise<boolean> {
    this.#cloudNamesInFlight ??= (async () => {
      try {
        const listing = await this.#fetchServerListing();
        this.#learnCloudNames(listing);
        this.#serverDocPaths = new Set([
          ...this.#serverDocPaths,
          ...listing.documents.map(({ relPath }) => relPath),
        ]);
        return true;
      } catch (err) {
        this.#log.debug(
          { err: asError(err) },
          'could not list the cloud names to match a spelling',
        );
        return false;
      } finally {
        this.#cloudNamesInFlight = null;
      }
    })();
    return this.#cloudNamesInFlight;
  }

  #noteCaseAlias(docId: string, mappedRelPath: string, diskRelPath: string): void {
    if (isCaseVariant(mappedRelPath, diskRelPath))
      this.#caseAliases.set(pathFold(diskRelPath), docId);
  }

  async #rememberAccountWait(
    op: Extract<DetectedOp, { kind: 'create' | 'edit' | 'rename' }>,
    diskPath: string,
    accountId: string | null,
  ): Promise<void> {
    const path = pathFold(
      op.kind === 'edit' ? op.relPath : op.kind === 'rename' ? op.fromPath : diskPath,
    );
    const wait: AccountWait = {
      accountId,
      docId: op.kind === 'create' ? null : op.docId,
      diskPath,
      unresolvedInode: null,
    };
    this.#pathsAwaitingAccount.set(path, wait);
    if (op.kind === 'create' && op.toInode !== null)
      await this.#resolveAccountWait(path, wait, op.toInode);
  }

  async #resolveAccountWait(path: PathFold, wait: AccountWait, inode: FileId): Promise<void> {
    let unresolvedInode: FileId | null = null;
    for (const mapping of this.#custody.findMappingsByInode(this.#workspaceId, inode)) {
      if (!isCaseVariant(mapping.relPath, wait.diskPath)) continue;
      const spelling = await resolveDiskSpelling(this.#boundFolder, mapping.relPath);
      if (spelling.kind !== 'found') {
        if (spelling.kind === 'undetermined') unresolvedInode = inode;
        continue;
      }
      const mappedSpelling = pathFold(spelling.relPath);
      if (mappedSpelling !== pathFold(wait.diskPath)) {
        const current = await resolveDiskSpelling(this.#boundFolder, wait.diskPath);
        if (current.kind !== 'found') {
          if (current.kind === 'undetermined') unresolvedInode = inode;
          continue;
        }
        if (pathFold(current.relPath) !== mappedSpelling) continue;
      }
      if (this.#pathsAwaitingAccount.get(path) !== wait) return;
      this.#pathsAwaitingAccount.delete(path);
      const mappedPath = pathFold(mapping.relPath);
      if (!this.#pathsAwaitingAccount.has(mappedPath))
        this.#pathsAwaitingAccount.set(mappedPath, {
          ...wait,
          docId: mapping.docId,
          unresolvedInode: null,
        });
      return;
    }
    if (this.#pathsAwaitingAccount.get(path) === wait && wait.unresolvedInode !== unresolvedInode)
      this.#pathsAwaitingAccount.set(path, { ...wait, unresolvedInode });
  }

  #accountWaitSpellings(): Map<PathFold, PathFold> {
    const spellings = new Map<PathFold, PathFold>();
    const mapped = new Map<string, PathFold>();
    for (const [path, wait] of this.#pathsAwaitingAccount) {
      spellings.set(pathFold(wait.diskPath), path);
      spellings.set(path, path);
      if (wait.docId !== null) mapped.set(wait.docId, path);
    }
    if (mapped.size > 0) {
      for (const [alias, docId] of this.#caseAliases) {
        const path = mapped.get(docId);
        if (path !== undefined && !spellings.has(alias)) spellings.set(alias, path);
      }
    }
    return spellings;
  }

  #mappingAt(relPath: string): DocMappingWithId | null {
    const exact = this.#custody.findMappingByPath(this.#workspaceId, relPath);
    if (exact !== null) return exact;
    const fold = pathFold(relPath);
    const docId = this.#caseAliases.get(fold);
    if (docId === undefined) return null;
    const mapping = this.#custody.readMapping({ workspaceId: this.#workspaceId, docId });
    if (mapping !== null && isCaseVariant(mapping.relPath, relPath)) return { docId, ...mapping };
    this.#caseAliases.delete(fold);
    return null;
  }

  async #cloudLetterCaseTwinOf(documentPath: string): Promise<string | null> {
    if (!(await this.#refreshCloudNames())) return null;
    const twin = [...this.#cloudDocByFold.values()].find((name) =>
      isCaseVariant(name, documentPath),
    );
    return twin ?? null;
  }

  async #caseAliasOf(relPath: string, clashesWith: string): Promise<string | null> {
    if (!isDocumentName(clashesWith)) return null;
    const [local, cloud] = await Promise.all(
      [relPath, clashesWith].map((path) =>
        lstat(join(this.#boundFolder, path), { bigint: true }).catch((err: unknown) => {
          if (isMissingEntry(err)) return null;
          throw err;
        }),
      ),
    );
    if (local === null || local === undefined || cloud === null || cloud === undefined) return null;
    return local.dev === cloud.dev && local.ino === cloud.ino ? clashesWith : null;
  }

  async #reconcileModes(serverNames: ReadonlySet<string>): Promise<void> {
    if (!this.#syncsModes || !this.#syncsDocuments) return;
    const serverByFold = new Map<PathFold, string>();
    for (const name of serverNames) {
      const fold = pathFold(name);
      if (!serverByFold.has(fold)) serverByFold.set(fold, name);
    }
    for (const mapping of this.#custody.allMappings(this.#workspaceId)) {
      if (this.#stopRequested()) return;
      const key: DocKey = { workspaceId: this.#workspaceId, docId: mapping.docId };
      const documentPath = serverByFold.get(pathFold(mapping.relPath));
      if (documentPath === undefined || this.#custody.readPublication(key) !== null) continue;
      try {
        const admission = await this.#admitDocument(mapping.relPath);
        if (admission.kind !== 'admitted') continue;
        const absPath = resolveWriteTargetWithinFolder(
          admission.diskPath,
          this.#boundFolder,
          this.#hostNames,
        );
        const mode = await regularFileMode(absPath);
        if (mode === null) continue;
        const local = executableBitOf(mode, process.platform);
        const outstanding = this.#custody.readOutstandingMode(key);
        const step = documentModeStep({
          local,
          base: mapping.executable === true,
          cloud: this.#serverExecutables.has(documentPath),
          ...(outstanding !== undefined && { outstanding }),
        });
        if (step.kind === 'none') continue;
        const target = { docId: mapping.docId, documentPath, relPath: mapping.relPath };
        if (step.kind === 'push' && this.#modeChangesRefused()) continue;
        if (step.kind === 'push') {
          const permit = this.#gate.require('remote-document-send', target);
          const send = {
            key,
            documentPath,
            relPath: mapping.relPath,
            executable: step.executable,
            outstanding,
          };
          await this.#sendExecutable(send, permit);
          this.#modeChangeRefusal = null;
        }
        if (step.kind === 'apply') {
          this.#assertDocumentAdmitted(admission.diskPath);
          const permit = this.#gate.require('local-landing', target);
          if (!(await permit.cross(() => setRegularFileExecutable(absPath, step.executable))))
            continue;
        }
        this.#advanceBaseline(target, () =>
          this.#custody.updateMappingExecutable(key, step.executable),
        );
      } catch (error) {
        if (error instanceof ModeChangeRefusedError) {
          const recheckMs = nextRefusalRecheckMs(this.#modeChangeRefusal?.recheckMs);
          this.#modeChangeRefusal = {
            principal: this.#config.principal?.() ?? null,
            reason: error.reason,
            recheckAt:
              (this.#config.refusalClock ?? Date.now)() +
              jitterBackoff(recheckMs, this.#config.refusalRandom ?? Math.random),
            recheckMs,
          };
          this.#log.warn(
            { err: asError(error.cause), documentPath, reason: error.reason, recheckMs },
            'the cloud refused to let this folder change whether a document is executable; executable changes made here are sent again after a pause that doubles up to an hour, or once the signed-in account changes',
          );
          continue;
        }
        if (policyFailureCause(error) !== 'unknown') this.#folderDiagnostics('policy', error);
        else
          this.#log.warn(
            { err: asError(error), documentPath },
            'could not sync whether a document is executable; the next reconcile retries it',
          );
      }
    }
  }

  async #sendExecutable(
    { key, documentPath, relPath, executable, outstanding }: ModeSend,
    permit: SafetyPermit,
  ): Promise<void> {
    const path = this.#serverPathOf(documentPath, relPath);
    let dispatched = false;
    const recordAtDispatch = (attempt: OperationAttempt): void => {
      if (dispatched) return;
      dispatched = true;
      if (outstanding !== undefined && executable !== outstanding)
        this.#log.info(
          { documentPath, executable },
          'whether a document is executable changed here while an earlier change had no answer from the cloud; this folder sends its current setting rather than taking the cloud’s',
        );
      this.#custody.recordModeAttempt(key, executable, attempt);
    };
    try {
      await this.#folderSync.documents.mode(path, executable, permit, recordAtDispatch);
    } catch (error) {
      const reason = unsendableModeChangeReason(error);
      throw reason === null ? error : new ModeChangeRefusedError(reason, error);
    }
  }

  async #sendCreatePage(relPath: AdmittedDocumentPath): Promise<CreatePageOutcome> {
    const permit = this.#gate.require('remote-document-create', { relPath });
    const sibling = this.#watchTextSibling(relPath);
    try {
      return await this.#folderSync.documents.create(relPath, '', sibling.settledAt, permit);
    } finally {
      sibling.release();
    }
  }

  #injectFailure(
    site: FailureSite,
    target: { documentPath: string | null; relPath: string | null },
  ): void {
    const injector = this.#inject;
    if (injector === null) return;
    const injected = injector(site, { documentPath: target.documentPath, relPath: target.relPath });
    if (injected !== null) throw injected;
  }

  #waitForGate(target: OpTarget, site: FailureSite, refusal: SafetyRefusal | null): void {
    if (
      refusal?.effect === 'remote-document-send' &&
      this.#originalOperations.has(target.docId) &&
      this.#bindings.get(target.docId)?.relPath === target.relPath
    ) {
      const key = { workspaceId: this.#workspaceId, docId: target.docId };
      const mapping = this.#custody.readMapping(key);
      if (
        mapping?.relPath === target.relPath &&
        mapping.contentHash === null &&
        this.#readBaseText(key) === '' &&
        this.#custody.readAcknowledgedFile(key) === null &&
        !this.#conflictOpen(target.docId, target.documentPath)
      )
        this.#markStuck({
          docId: target.docId,
          relPath: target.relPath,
          reason: 'internal',
          owner: 'system',
          detail: `The new page upload was interrupted while folder sync was ${refusal.phase} (${[refusal.reason, ...refusal.holds].join(', ')}).`,
          trigger: site,
        });
    }
    const fields = {
      site,
      documentPath: target.documentPath,
      phase: this.#gate.phase,
      ...(refusal === null ? {} : { refusal }),
    };
    if (site === 'recover-bind') this.#publicationRecoveryOwed = true;
    if (this.#holdClosed()) {
      this.#gate.deferUntilRelease();
      this.#log.debug(fields, 'a sync operation waits because folder sync is paused');
      return;
    }
    const local = site === 'batch-op' || site === 'retry' || site === 'command';
    if (local) this.#carry([target.relPath]);
    else this.#noteSettlingDeferral('incoming-change', { docId: target.docId });
    this.#log.debug(fields, 'a sync operation waits until local changes settle');
    if (!local && this.#gate.isOpen()) this.#afterSettled();
  }

  #failOp(target: OpTarget, err: unknown, site: FailureSite, options: FailureOptions = {}): void {
    if (
      err instanceof FolderSyncIdentityRefusedError &&
      err.notice.kind === FOLDER_SYNC_UPGRADE_REQUIRED &&
      this.#gate.has('protocol-upgrade-required')
    ) {
      this.#waitForGate(target, site, null);
      return;
    }
    if (err instanceof OriginalAdmissionGated) {
      this.#waitForGate(target, site, null);
      return;
    }
    if (err instanceof OriginalAdmissionRefused) {
      const fields = {
        site,
        documentPath: target.documentPath,
        refusal: err.message,
        ...(err.cause === undefined ? {} : { err: asError(err.cause) }),
      };
      if (err.deferred) this.#log.debug(fields, 'document work waits for its recovery turn');
      else this.#log.warn(fields, 'document work was not admitted');
      return;
    }
    if (err instanceof RecordedOriginalFailure) return;
    if (err instanceof TextSiblingSettlingError) {
      const sibling = this.#custody.findMappingByPath(this.#workspaceId, err.textPath);
      const settledSinceCheck =
        sibling !== null && this.#textSiblingSettledSinceCheck.get(sibling.docId) === true;
      if (sibling !== null) this.#textSiblingSettledSinceCheck.delete(sibling.docId);
      const agreed = sibling === null ? null : this.#agreedTextHash(sibling.docId);
      if (
        sibling === null ||
        settledSinceCheck ||
        (agreed !== null && `sha256:${agreed}` === err.cloudDigest)
      )
        this.#carry([target.relPath]);
      else this.#pagesAwaitingTextSibling.set(sibling.docId, target.relPath);
      this.#log.debug(
        { site, documentPath: target.documentPath, refusal: err.message },
        'a page waits for its text sibling to finish syncing',
      );
      return;
    }
    if (isSafetyRefusal(err)) {
      this.#waitForGate(target, site, err.refusal);
      return;
    }
    const error = asError(err);
    const existing = this.#stuck.get(target.docId);
    const evidence = {
      ...(options.evidence ?? { cloudRevision: this.#cloudRevisionEvidence(target.documentPath) }),
      prerequisiteGeneration: this.#capacityGeneration(),
    };
    if (error instanceof DocumentAdmissionRefused && existing !== null) {
      this.#suspendExcludedIncident(existing);
      return;
    }
    const classification = classifyFailure(error, site);
    const admitted = this.#originalOperations.get(target.docId);
    const authFailure = isAuthFailure(error);
    const yieldsToConflict = () =>
      options.conflictEnded !== true &&
      yieldsToOpenConflict(error) &&
      this.#conflictOpen(target.docId, target.documentPath);
    const scheduledBeforeProbe =
      authFailure && existing !== null && admitted?.phase.kind === 'metadata-probe'
        ? admitted.phase.scheduled
        : null;
    if (
      admitted !== undefined &&
      (scheduledBeforeProbe !== null ||
        (existing === null &&
          (authFailure || folderWideFailure(error) !== null) &&
          this.#custody.readRecoveryEpisodeById(admitted.receipt.incidentId)?.outcome !==
            'identity-uncertain'))
    ) {
      try {
        if (scheduledBeforeProbe !== null) {
          this.#stuck.restoreScheduledAfterProbe(
            admitted.receipt.operationId,
            scheduledBeforeProbe,
          );
          this.#scheduleMaintenance();
        } else this.#custody.closeOriginalOperation(admitted.receipt.operationId, Date.now());
      } catch (closeError) {
        this.#originalOperations.delete(target.docId);
        this.#unclosedReceipts.set(target.docId, {
          operationId: admitted.receipt.operationId,
          scheduled: scheduledBeforeProbe,
        });
        this.#log.warn(
          { documentPath: target.documentPath, err: asError(closeError) },
          'an admitted operation stays owed because its receipt could not be closed',
        );
      }
    } else if (
      authFailure &&
      admitted !== undefined &&
      admitted.phase.kind === 'server-change' &&
      existing !== null
    ) {
      this.#markStuck(remarkOf(existing, site));
    } else if (admitted !== undefined && !yieldsToConflict()) {
      this.#markStuck({
        docId: target.docId,
        relPath: target.relPath,
        ...classification,
        shape: options.shape ?? conflictShapeOf(error) ?? null,
        trigger: site,
        evidence,
        failedCloudMove: options.failedCloudMove,
        ...(options.origin === undefined ? {} : { origin: options.origin }),
      });
    }
    if (this.#refusalAlreadyRaised(target, classification)) return;
    if (error instanceof IgnorePolicyUnavailableError) {
      this.#rememberUnavailablePolicy(target.relPath);
      this.#folderDiagnostics('policy', error);
    } else
      this.#log.warn(
        { site, documentPath: target.documentPath, relPath: target.relPath, err: error },
        'a sync operation failed and was isolated to its document',
      );
    if (this.#absorbFolderWide(error, target.documentPath, null)) return;
    if (yieldsToConflict()) return;
    if (error instanceof ResidentLimitError && existing === null)
      this.#releaseLeastRecentIdleBinding(target);
    if (authFailure) {
      this.#emit({ kind: 'auth-error', message: error.message });
      return;
    }
    const { owner, ...failure } = classification;
    const mark: Omit<StuckMark, 'owner'> = {
      docId: target.docId,
      relPath: target.relPath,
      ...failure,
      shape:
        options.shape ??
        conflictShapeOf(error) ??
        (classification.reason === 'conflict' ? 'both-modified' : null),
      trigger: site,
      evidence,
    };
    this.#markStuck(
      options.origin === 'excluded-download'
        ? { ...mark, origin: options.origin }
        : { ...mark, owner },
    );
  }

  #refusalAlreadyRaised(target: OpTarget, classification: FailureClassification): boolean {
    const current = this.#stuck.get(target.docId);
    if (
      current?.owner !== 'user' ||
      isBestEffortDownload(current) ||
      current.relPath !== target.relPath
    )
      return false;
    const raised =
      (classification.reason === 'path-refused' &&
        current.reason === 'path-refused' &&
        current.detail === classification.detail) ||
      (classification.reason === 'page-too-large' &&
        current.reason === 'page-too-large' &&
        current.limitBytes === classification.limitBytes &&
        current.canKeepAsFile === this.#canKeepPageAsFile(target.relPath)) ||
      (classification.reason === 'page-not-utf8' && current.reason === 'page-not-utf8');
    if (!raised) return false;
    this.#markedThisTurn.add(target.docId);
    return true;
  }

  #absorbFolderWide(error: Error, documentPath: string | null, held: HeldDownload | null): boolean {
    const wide = folderWideFailure(error);
    if (wide === null) return false;
    if (wide.message === DISK_FULL) {
      const arming = !this.#diskFull.held;
      this.#diskFull.arm(held);
      this.#log.debug(
        { event: 'disk-full.armed', diskFullHeld: this.#diskFull.held },
        'sync is paused for disk space',
      );
      if (arming) countDiskFullHold('armed');
    }
    this.#emitError(wide.message, wide.keepsPath ? documentPath : null);
    return true;
  }

  #yieldLocalSkipAt(relPath: string): void {
    const docId = localSkipSubject(relPath);
    if (this.#stuck.get(docId) !== null) this.#stuck.clear(docId, 'local');
    this.#yieldInboundRefusalAt(relPath);
  }

  #yieldInboundRefusalAt(relPath: string): void {
    for (const docId of [inboundFloorSubject(relPath), unsupportedNameSubject(relPath)]) {
      if (this.#stuck.get(docId) !== null) this.#stuck.clear(docId, 'local');
    }
  }

  #markStuck(
    mark:
      | (StuckMark & { origin?: DownloadOrigin })
      | (Omit<StuckMark, 'owner'> & { owner?: never; origin: DownloadOrigin }),
  ): StuckEntry {
    this.#markedThisTurn.add(mark.docId);
    this.#yieldLocalSkipAt(mark.relPath);
    const operation = this.#originalOperations.get(mark.docId);
    const receipt =
      operation?.receipt ??
      this.#custody
        .unsettledRecoveryOperations(this.#workspaceId)
        .find((entry) => entry.docId === mark.docId && entry.completedAtMs === null);
    const uncertain =
      receipt !== undefined &&
      this.#custody.readRecoveryEpisodeById(receipt.incidentId)?.outcome === 'identity-uncertain';
    const original =
      receipt === undefined
        ? {}
        : {
            originalOperationId: receipt.operationId,
            ...(operation?.confirmedAbsentPath === mark.relPath && {
              confirmedCloudRevision: CLOUD_ABSENT,
            }),
          };
    const entry =
      mark.owner === undefined
        ? this.#stuck.markExcludedDownload({ ...mark, ...original })
        : this.#stuck.mark(
            {
              ...mark,
              ...original,
              ...(uncertain
                ? {
                    reason: 'internal',
                    owner: 'system',
                    detail:
                      'Cloud creation was interrupted before its identity could be confirmed. Local work is retained for comparison.',
                  }
                : {}),
            },
            uncertain ? undefined : mark.origin,
          );
    this.#scheduleMaintenance();
    return entry;
  }

  #markConflict(docId: string, relPath: string, detail: string, shape: ConflictShape): void {
    this.#markStuck({ docId, relPath, reason: 'conflict', owner: 'user', shape, detail });
  }

  #recordModifyDelete(key: DocKey, relPath: string, ours: string): void {
    const base = this.#readBaseText(key) ?? '';
    this.#custody.recordConflict(
      key,
      { reason: CLOUD_DELETED, base, ours, theirs: '' },
      this.#nextSeq(key),
    );
    this.#markConflict(
      key.docId,
      relPath,
      `'${relPath}' no longer exists in the cloud`,
      'modify-delete',
    );
  }

  #markPathRefused(documentPath: string | null, detail: string | null): void {
    if (documentPath === null) {
      this.#emitError(detail ?? WRITE_TARGET_REFUSED, null);
      return;
    }
    const target = this.#localTargetFor(documentPath);
    this.#markStuck({
      docId: target.docId,
      relPath: target.relPath,
      reason: 'path-refused',
      owner: 'user',
      detail,
    });
  }

  #clearIfSettled(docId: string, how: UnstuckHow): void {
    this.#resumePageAwaitingTextSibling(docId);
    const stuck = this.#stuck.get(docId);
    if (
      this.#bindings.get(docId)?.conn.admissionRefusal != null ||
      this.#markedThisTurn.has(docId) ||
      stuck === null
    )
      return;
    if (isLiveEditRefusal(stuck) && this.#outstandingPush.has(docId)) return;
    const key = { workspaceId: this.#workspaceId, docId };
    if (this.#custody.readRecoveryEpisode(key)?.outcome === 'identity-uncertain') return;
    if (
      this.#custody.readConflicts(key).length > 0 ||
      this.#custody.readPublication(key) !== null ||
      this.#custody.hasPublicationAbsence(key)
    )
      return;
    this.#stuck.clear(docId, how);
  }

  #conflictOpen(docId: string, documentPath?: string): boolean {
    if (this.#stuck.get(docId)?.reason === 'conflict') return true;
    if (documentPath === undefined) return false;
    return this.#stuck.byPath(documentPath)?.reason === 'conflict';
  }

  #targetForDocId(docId: string): OpTarget {
    const binding = this.#bindings.get(docId);
    if (binding !== undefined) {
      return { docId, documentPath: binding.documentPath, relPath: binding.relPath };
    }
    const entry = this.#stuck.get(docId);
    if (entry !== null) return { docId, documentPath: entry.documentPath, relPath: entry.relPath };
    const mapping = this.#custody.readMapping({ workspaceId: this.#workspaceId, docId });
    const relPath = mapping?.relPath ?? docId;
    return { docId, documentPath: relPath, relPath };
  }

  #localTargetFor(documentPath: string, claimedKeys: ReadonlySet<string> = new Set()): OpTarget {
    const entry = this.#stuck.byPath(documentPath);
    if (entry !== null) return { docId: entry.docId, documentPath, relPath: entry.relPath };
    for (const mapping of this.#custody.allMappings(this.#workspaceId)) {
      if (pathFold(mapping.relPath) === pathFold(documentPath)) {
        return { docId: mapping.docId, documentPath, relPath: mapping.relPath };
      }
    }
    return {
      docId: this.#documentKeyFor(documentPath, claimedKeys),
      documentPath,
      relPath: documentPath,
    };
  }

  #documentKeyFor(documentPath: string, claimedKeys: ReadonlySet<string> = new Set()): string {
    const recorded = this.#recordedKeyFor(documentPath);
    if (recorded !== null) return recorded;
    const fold = pathFold(documentPath);
    for (let copy = 1; ; copy++) {
      const docId = copy === 1 ? documentPath : `${documentPath}~${copy}`;
      if (!claimedKeys.has(docId) && !this.#keyHeldByAnotherDocument(docId, fold)) return docId;
    }
  }

  #recordedKeyFor(documentPath: string): string | null {
    const entry = this.#stuck.byPath(documentPath);
    if (entry !== null && isDocStuckSubject(entry.docId)) return entry.docId;
    const fold = pathFold(documentPath);
    for (const [docId, { target }] of this.#originalOperations) {
      if (pathFold(target.documentPath) === fold && !this.#keyHeldByAnotherDocument(docId, fold))
        return docId;
    }
    return null;
  }

  #keyHeldByAnotherDocument(docId: string, fold: PathFold): boolean {
    const key: DocKey = { workspaceId: this.#workspaceId, docId };
    const heldPaths = [
      this.#custody.readMapping(key)?.relPath,
      this.#custody.readPublication(key)?.relPath,
      this.#custody.readPublicationAbsence(key)?.relPath,
    ].flatMap((relPath) => (relPath === undefined ? [] : [relPath]));
    const heldNames = [
      this.#bindings.get(docId)?.documentPath,
      this.#stuck.get(docId)?.documentPath,
      this.#originalOperations.get(docId)?.target.documentPath,
      ...heldPaths,
    ];
    return heldNames.some((name) => name !== undefined && pathFold(name) !== fold);
  }

  async #resolveRepairTarget(target: AdmittedTarget): Promise<AdmittedTarget | null> {
    if (this.#stuck.byPath(target.documentPath) !== null) return target;
    const local = await locateDocTarget(this.#boundFolder, target.relPath, this.#docReadFs);
    if (local.kind !== 'absent') return target;
    if (this.#custody.findMappingByPath(this.#workspaceId, target.relPath) !== null) return target;
    const cloud = await this.#reader.fetchServerDoc(target.documentPath, target.relPath);
    return cloud === null ? null : target;
  }

  #markersBlock(key: DocKey, relPath: string, server: string): boolean {
    if (fileRouteOfName(relPath) !== 'page' || !containsConflictBlock(server)) return false;
    this.#custody.recordQuarantine(key, { reason: CONFLICT_MARKERS });
    this.#markStuck({
      docId: key.docId,
      relPath,
      reason: 'cloud-conflict-markers',
      owner: 'user',
      detail: CONFLICT_MARKERS,
    });
    return true;
  }

  #quarantineBlocks(key: DocKey, relPath: string, server: string): boolean {
    if (this.#markersBlock(key, relPath, server)) return true;
    if (this.#custody.readQuarantine(key) === null) return false;
    this.#custody.clearQuarantine(key);
    this.#stuck.clear(key.docId, 'server');
    return false;
  }

  #noteReachable(): void {
    this.#listingBackoff.succeeded();
    if (this.#limitsRefreshOwed) void this.#refreshUploadLimits();
    if (this.#reachable) return;
    this.#reachable = true;
    countReachabilityTransition('true');
    this.#emit({ kind: 'reachability', reachable: true, detail: null });
  }

  #noteUnreachable(err: unknown): void {
    this.#listingBackoff.failed();
    if (!this.#reachable || this.#listingBackoff.failures < REACHABILITY_FAILURE_THRESHOLD) return;
    this.#reachable = false;
    countReachabilityTransition('false');
    this.#emit({ kind: 'reachability', reachable: false, detail: failureDetail(err) });
  }

  async #maintenance(): Promise<void> {
    if (this.#inputsClosed()) return;
    try {
      this.#accountForPauses();
      await this.#finishOriginals();
      for (const binding of this.#bindings.values()) {
        if (binding.conn.admissionRefusal !== null) this.#finishAdmissionRefusal(binding);
      }
      if (this.#holdClosed()) return;
      this.#recoverPolicyPaths();
      this.#releaseIdleBindings();
      this.#stuck.sweepEscalations();
      this.#clearVanishedRefusals();
      if (!this.#reachable || this.#settlingOnly()) return;
      await this.#servicePublicationAbsences((key) => !this.#stuck.hasEntryNotDue(key.docId));
      await this.#finishOriginals();
      await this.#runDueRetries();
      await this.#finishOriginals();
      if (await this.#probeRestoredAccess()) {
        await this.#runDueRetries();
        await this.#finishOriginals();
      }
      const now = Date.now();
      if (now - this.#lastInventoryMs < this.#inventoryIntervalMs) return;
      this.#lastInventoryMs = now;
      await this.#inventoryPass();
    } catch (err) {
      if (isSafetyRefusal(err)) return;
      const error = asError(err);
      this.#log.error({ err: error }, 'the sync maintenance pass failed');
      if (!this.#absorbFolderWide(error, null, null)) this.#emitError(error.message, null);
    }
  }

  #accountForPauses(): void {
    const wallMs = this.#clock.now();
    const awakeMs = this.#clock.awake();
    const last = this.#lastClock;
    this.#lastClock = { wallMs, awakeMs };
    const paused = !this.#reachable || this.#diskFull.held;
    if (paused) {
      this.#pausedSinceMs ??= last?.wallMs ?? wallMs;
      return;
    }
    if (this.#pausedSinceMs !== null) {
      this.#stuck.shiftDeadlines(wallMs - this.#pausedSinceMs);
      this.#pausedSinceMs = null;
      return;
    }
    if (last === null) return;
    const suspendedMs = wallMs - last.wallMs - (awakeMs - last.awakeMs);
    if (suspendedMs >= SUSPENSION_THRESHOLD_MS) this.#stuck.shiftDeadlines(suspendedMs);
  }

  #recoveryStartAllowed(now: number): boolean {
    if (now - this.#recoveryStartWindow.openedAtMs >= DEFAULT_MAINTENANCE_INTERVAL_MS)
      this.#recoveryStartWindow = { openedAtMs: now, count: 0 };
    return this.#recoveryStartWindow.count < this.#retryMaxPerTick;
  }

  #slowRetryLaneOpen(now: number): boolean {
    const last = this.#slowRetryStartedAtMs;
    return last === null || now < last || now - last >= DEFAULT_MAINTENANCE_INTERVAL_MS;
  }

  #eligibleForAccessProbe(entry: StuckEntry): boolean {
    return (
      entry.reason === 'permission' &&
      entry.origin !== 'excluded-download' &&
      isDocStuckSubject(entry.docId) &&
      this.#stuck.rearmable(entry.docId) !== null
    );
  }

  async #probeRestoredAccess(): Promise<boolean> {
    if (this.#documentRecoveryProvider.kind !== 'supported') return false;
    const now = this.#clock.now();
    const probedAt = (docId: string) => this.#accessProbedAt.get(docId) ?? 0;
    const due = this.#stuck
      .all()
      .filter(
        (entry) =>
          this.#eligibleForAccessProbe(entry) &&
          now - probedAt(entry.docId) >= ACCESS_PROBE_INTERVAL_MS,
      )
      .sort((a, b) => probedAt(a.docId) - probedAt(b.docId))
      .slice(0, this.#retryMaxPerTick);
    let rearmed = false;
    for (const entry of due) {
      if (this.#inputsClosed() || this.#effectsClosed() || !this.#reachable) return rearmed;
      this.#accessProbedAt.set(entry.docId, now);
      let local: FoundDoc | null;
      try {
        local = await this.#readForAccessProbe(entry);
      } catch (error) {
        if (!(await this.#isEntryAccessDenial(entry.relPath, error))) throw error;
        this.#folderDiagnostics(
          error instanceof IgnorePolicyUnavailableError ? 'policy' : 'entry',
          error,
        );
        continue;
      }
      if (local === null || this.#stuck.rearm(entry.docId, 'access-restored') === null) continue;
      rearmed = true;
      this.#accessProbedAt.delete(entry.docId);
      this.#signalledDocs.add(entry.documentPath);
      this.#requestReconcile();
      await this.#processBatch([
        { kind: 'add', relPath: local.diskRelPath, absPath: local.absPath, content: local.text },
      ]);
    }
    return rearmed;
  }

  async #readForAccessProbe(entry: StuckEntry): Promise<FoundDoc | null> {
    const admission = await this.#admitStuckEntry(entry);
    if (admission.kind !== 'admitted') return null;
    const { relPath } = admission.entry;
    if (!(await accessRestored(join(this.#boundFolder, relPath)))) return null;
    return this.#readLocal(relPath);
  }

  async #isEntryAccessDenial(relPath: string, error: unknown): Promise<boolean> {
    if (
      !(error instanceof Error) ||
      !('code' in error) ||
      (error.code !== 'EACCES' && error.code !== 'EPERM') ||
      !('path' in error) ||
      typeof error.path !== 'string' ||
      !isAbsolute(error.path)
    ) {
      return false;
    }

    const rootIgnorePath = '.gitignore';
    try {
      const canonicalRoot = await this.#docReadFs.realpath(this.#boundFolder);
      const relativeToBinding = (path: string) =>
        this.#rootRelative(path) ?? this.#rootRelative(path, canonicalRoot);
      const deniedPath = relativeToBinding(error.path);
      if (deniedPath === null || deniedPath === rootIgnorePath) return false;

      await access(this.#boundFolder, fsConstants.R_OK | fsConstants.X_OK);
      const rules = this.#scope.createDiscoveryRouteScope();
      rules.isIgnoredByRules(rootIgnorePath, 'file');

      if (error instanceof IgnorePolicyUnavailableError) {
        try {
          rules.refusal(relPath, 'page');
        } catch (confirmation) {
          return (
            confirmation instanceof IgnorePolicyUnavailableError &&
            isErrno(confirmation, error.code) &&
            confirmation.path === error.path
          );
        }
        return false;
      }

      if (!('syscall' in error) || typeof error.syscall !== 'string') return false;
      const result =
        error.syscall === 'open'
          ? await openContainedFile(this.#boundFolder, relPath, this.#docReadFs)
          : await locateDocTarget(this.#boundFolder, relPath, this.#docReadFs);
      if (result.kind === 'opened') await result.handle.close();
      if (result.kind !== 'undetermined') return false;

      const { cause } = result;
      if (
        !isErrno(cause, error.code) ||
        !('path' in cause) ||
        typeof cause.path !== 'string' ||
        !('syscall' in cause)
      ) {
        return false;
      }
      if (cause.syscall === error.syscall && cause.path === error.path) return true;
      if (
        error.syscall !== 'open' ||
        (cause.syscall !== 'scandir' &&
          cause.syscall !== 'lstat' &&
          cause.syscall !== 'realpath' &&
          cause.syscall !== 'readlink' &&
          cause.syscall !== 'stat') ||
        !isAbsolute(cause.path)
      ) {
        return false;
      }
      const confirmationPath = relativeToBinding(cause.path);
      return (
        confirmationPath !== null &&
        confirmationPath !== rootIgnorePath &&
        (deniedPath === confirmationPath || deniedPath.startsWith(`${confirmationPath}/`))
      );
    } catch {
      return false;
    }
  }

  async #runDueRetries(): Promise<void> {
    let selected = 0;
    const startedAt = this.#clock.awake();
    for (const entry of this.#stuck.dueForRetry(this.#stuck.all().length)) {
      if (this.#inputsClosed() || this.#effectsClosed() || !this.#reachable) return;
      if (this.#clock.awake() - startedAt >= RETRY_PASS_BUDGET_MS) return;
      if (this.#stuck.retryingSlowly(entry.docId) && !this.#slowRetryLaneOpen(this.#clock.now()))
        continue;
      try {
        const admitted = await this.#admitStuckEntry(entry);
        if (admitted.kind !== 'admitted') continue;
        if (selected++ >= this.#retryMaxPerTick) break;
        this.#recoveryBinds = true;
        try {
          await this.#retryEntry(admitted.entry);
        } finally {
          this.#recoveryBinds = false;
        }
      } catch (err) {
        await this.#recordOriginalFailure(entry, err, 'retry');
      }
    }
  }

  async #retryEntry(entry: AdmittedStuckEntry): Promise<void> {
    return withSpan(
      'daemon.retry',
      { attributes: { 'doc.name': entry.documentPath, 'retry.attempts': entry.attempts } },
      async () => {
        const local = await this.#readPage(entry.relPath);
        const key = { workspaceId: this.#workspaceId, docId: entry.docId };
        const mapping = this.#custody.readMapping(key);
        if (
          local !== null &&
          mapping !== null &&
          !isLiveEditRefusal(entry) &&
          !this.#bindings.has(entry.docId) &&
          this.#custody.readReplica(key) !== null
        ) {
          await this.#recoverMappings([{ ...mapping, docId: entry.docId, relPath: entry.relPath }]);
          return;
        }
        if (local === null) {
          const { relPath } = entry;
          const mapping = this.#custody.findMappingByPath(this.#workspaceId, relPath);
          if (mapping === null) {
            this.#stuck.clear(entry.docId, 'retry');
            return;
          }
          if (!this.#custody.hasBase({ workspaceId: this.#workspaceId, docId: mapping.docId }))
            return;
          this.#carry([relPath]);
          return;
        }
        if (isLiveEditRefusal(entry)) {
          await this.#retryRefusedEdit(entry);
          return;
        }
        await this.#processBatch([
          {
            kind: 'change',
            relPath: local.diskRelPath,
            absPath: local.absPath,
            content: local.text,
          },
        ]);
        if (this.#bindings.get(entry.docId)?.conn.readSource() !== local.text)
          await this.#onServerChange(entry.docId);
        const settled = await this.#readPage(entry.relPath);
        if (settled !== null) this.#clearIfConverged(entry, settled.text);
      },
    );
  }

  async #retryRefusedEdit(entry: AdmittedStuckEntry): Promise<void> {
    const settled = await this.#reconcileRefusedEdit(entry);
    if (settled) this.#clearIfSettled(entry.docId, 'retry');
  }

  async #reconcileRefusedEdit(entry: AdmittedStuckEntry): Promise<boolean> {
    const key: DocKey = { workspaceId: this.#workspaceId, docId: entry.docId };
    const held = this.#bindings.get(entry.docId);
    if (held !== undefined && held.conn.liveEditRefusal !== null) return false;
    if (isResidentLimitRefusal(entry)) this.#releaseIdleBindingsBeside(entry.docId);
    if (held !== undefined) return this.#reconcileDoc(key, held, true);
    const conn = await this.#bindReplica(key, entry.documentPath, entry.relPath);
    if (conn === null) {
      const { docId, documentPath, relPath } = entry;
      return this.#rebindReplacedDoc({ docId, documentPath, relPath }, true, null);
    }
    const binding = this.#register(entry.docId, entry.documentPath, entry.relPath, conn);
    this.#adoptRecoveredPush(binding);
    return this.#reconcileDoc(key, binding, true);
  }

  #clearIfConverged(entry: StuckEntry, localContent: string): void {
    const current = this.#stuck.get(entry.docId);
    if (current?.owner === 'system' && this.#matchesCurrentBase(entry.docId, localContent))
      this.#stuck.clear(entry.docId, 'retry');
  }

  #matchesCurrentBase(docId: string, localContent: string): boolean {
    const binding = this.#bindings.get(docId);
    return (
      binding !== undefined &&
      binding.conn.admissionRefusal === null &&
      binding.conn.readSource() === localContent &&
      this.#readBaseText({ workspaceId: this.#workspaceId, docId }) === localContent
    );
  }

  async #runRetryCommand(docId: string): Promise<CloudFolderCommandResult | 'settling'> {
    this.#markedThisTurn.clear();
    const binding = this.#bindings.get(docId);
    if (binding?.conn.admissionRefusal != null) {
      const failure = this.#finishAdmissionRefusal(binding);
      if (failure !== null) return commandFailure(failure, 'command');
    }
    const prior = this.#stuck.get(docId);
    if (prior === null) return { ok: true };
    try {
      const admission = await this.#admitStuckEntry(prior);
      if (this.#effectsClosed()) return this.#settlingOnly() ? 'settling' : this.#heldResult();
      if (admission.kind === 'excluded')
        return commandFailure(new DocumentAdmissionRefused(), 'command');
      if (admission.kind === 'unreadable') return commandFailure(admission.cause, 'command');
      if (admission.kind === 'inactive') return { ok: true };
      const { entry } = admission;
      this.#closeUnclosedReceipt(entry);
      this.#stuck.resetForManualRetry(docId);
      this.#refusedContentHashes.delete(entry.relPath);
      this.#injectFailure('command', entry);
      const key: DocKey = { workspaceId: this.#workspaceId, docId };
      if (this.#custody.hasPublicationAbsence(key)) await this.#servicePublicationAbsence(key);
      if (!this.#custody.hasPublicationAbsence(key)) await this.#retryEntry(entry);
      this.#stuck.settleManualRetry(docId);
      return { ok: true };
    } catch (err) {
      this.#failOp(this.#targetForDocId(docId), err, 'command');
      if (err instanceof OriginalAdmissionGated || isSafetyRefusal(err))
        return this.#settlingOnly() ? 'settling' : this.#heldResult();
      return commandFailure(err, 'command');
    }
  }

  async #diskSpaceRecovered(): Promise<boolean> {
    this.#log.debug(
      { event: 'disk-full.release-start', diskFullHeld: this.#diskFull.held },
      'checking whether the disk space hold can be released',
    );
    const release = await this.#diskFull.release(measureVolume);
    this.#log.debug(
      {
        event: 'disk-full.release-result',
        kind: release.kind,
        diskFullHeld: this.#diskFull.held,
      },
      'the disk space release check completed',
    );
    switch (release.kind) {
      case 'released':
        this.#inventoryCarried.clear();
        this.#diskFullKeptCause = null;
        countDiskFullHold('released');
        this.#notices.record({
          workspaceId: this.#workspaceId,
          actor: SERVICE_ACTOR,
          reason: DISK_SPACE_AVAILABLE,
          detail: 'disk space is available again; syncing resumed',
        });
        return true;
      case 'not-held':
        return true;
      case 'room-short':
        this.#noteDiskFullKept(
          'room-short',
          { cause: release.kind, volumes: release.volumes },
          'sync stays paused for disk space: a volume has less room than the held downloads need',
        );
        return false;
      case 'unmeasurable':
        this.#noteDiskFullKept(
          `unmeasurable:${release.code}`,
          { cause: release.kind, code: release.code },
          'sync stays paused for disk space: the free space of a volume could not be read',
        );
        return false;
      default: {
        const unreachable: never = release;
        return unreachable;
      }
    }
  }

  #noteDiskFullKept(cause: string, attributes: object, message: string): void {
    if (cause === this.#diskFullKeptCause) return;
    this.#diskFullKeptCause = cause;
    this.#log.warn({ event: 'disk-full.kept', ...attributes }, message);
  }

  async #inventoryPass(): Promise<void> {
    if (this.#inputsClosed() || this.#effectsClosed()) return;
    this.#log.debug(
      { event: 'inventory.start', diskFullHeld: this.#diskFull.held },
      'starting an inventory pass',
    );
    if (!(await this.#git.revalidate())) return;
    if (this.#diskFull.held && !(await this.#diskSpaceRecovered())) return;
    return withSpan('daemon.inventory', {}, async (span) => {
      this.#injectFailure('inventory', { documentPath: null, relPath: null });
      this.#scope.refreshInPlaceSkillDirs();
      const walk = await this.#walk(undefined, false);
      const onDisk = new Set(walk.document.map(pathFold));
      const waitSpellings = this.#accountWaitSpellings();
      const waitsToCheck = new Map(this.#pathsAwaitingAccount);
      for (const [spelling, path] of waitSpellings) {
        if (onDisk.has(spelling) && waitsToCheck.get(path)?.unresolvedInode === null)
          waitsToCheck.delete(path);
      }
      const relPaths = waitsToCheck.size
        ? [...new Set([...walk.document, ...waitsToCheck.keys()])].sort()
        : walk.document;
      const spellingScope = waitsToCheck.size ? this.#scope.createDiscoverySnapshot() : null;
      const changed: InventoryChange[] = [];
      let reads = 0;
      let spellingChecks = 0;
      let undeterminedLookups = 0;
      let refused = 0;
      let unreadable = 0;
      let oversize = 0;
      let notUtf8 = 0;
      const owedBirths: OwedBirth[] = [];
      const start = inventoryStartIndex(relPaths, this.#inventoryCursor);
      for (let step = 0; step < relPaths.length; step++) {
        if (reads + spellingChecks >= INVENTORY_MAX_READS_PER_TICK) break;
        const relPath = relPaths[(start + step) % relPaths.length];
        this.#inventoryCursor = relPath;
        const diskPath = pathFold(relPath);
        const wait = waitsToCheck.get(diskPath);
        if (wait !== undefined) {
          if (this.#pathsAwaitingAccount.get(diskPath) !== wait) continue;
          if (spellingScope?.refusal(wait.diskPath, 'page') !== undefined) {
            this.#pathsAwaitingAccount.delete(diskPath);
            continue;
          }
          spellingChecks++;
          if (wait.unresolvedInode !== null) {
            await this.#resolveAccountWait(diskPath, wait, wait.unresolvedInode);
            const after = this.#pathsAwaitingAccount.get(diskPath);
            if (after !== undefined && after.unresolvedInode !== null) undeterminedLookups++;
          } else {
            const location = await locateDocTarget(
              this.#boundFolder,
              wait.diskPath,
              this.#docReadFs,
            );
            if (this.#pathsAwaitingAccount.get(diskPath) !== wait) continue;
            if (location.kind === 'absent' || location.kind === 'refused') {
              this.#pathsAwaitingAccount.delete(diskPath);
            } else if (location.kind === 'undetermined') {
              undeterminedLookups++;
            } else if (location.kind === 'found' && location.diskRelPath !== wait.diskPath) {
              const spelling = pathFold(location.diskRelPath);
              const key = wait.docId === null ? spelling : diskPath;
              this.#pathsAwaitingAccount.delete(diskPath);
              if (!this.#pathsAwaitingAccount.has(key))
                this.#pathsAwaitingAccount.set(key, { ...wait, diskPath: location.diskRelPath });
              waitSpellings.set(spelling, key);
            }
          }
          continue;
        }
        const mapping = this.#mappingAt(relPath);
        const fold =
          mapping === null ? (waitSpellings.get(diskPath) ?? diskPath) : pathFold(mapping.relPath);
        const waitingFor = this.#pathsAwaitingAccount.get(fold);
        if (waitingFor !== undefined) {
          const current = this.#accountId();
          if (
            current === null ||
            (waitingFor.accountId !== null && current !== waitingFor.accountId)
          )
            continue;
        }
        const { mode, ...hints } = this.#statOf(relPath);
        if (
          mapping !== null &&
          ((waitingFor === undefined &&
            hintsMatch(mapping, hints) &&
            this.#stuck.get(mapping.docId)?.reason !== 'path-refused') ||
            this.#conflictOpen(mapping.docId, relPath))
        ) {
          this.#noteLocalMode(mapping, mode);
          this.#noteOwedBirth(owedBirths, mapping, relPath, hints);
          continue;
        }
        reads++;
        let content: string | null;
        try {
          this.#injectFailure('inventory', { documentPath: relPath, relPath });
          const admission = await this.#admitDocument(relPath);
          if (admission.kind !== 'admitted') continue;
          content = (await this.#readPage(admission.path))?.text ?? null;
        } catch (err) {
          if (err instanceof ReadEscapeError) refused++;
          else if (isPageSizeRefusal(err)) oversize++;
          else if (isPageRefusal(err)) notUtf8++;
          else unreadable++;
          this.#markedThisTurn.clear();
          this.#failOp(
            {
              docId: mapping?.docId ?? this.#documentKeyFor(relPath),
              documentPath: relPath,
              relPath,
            },
            err,
            'inventory',
          );
          continue;
        }
        if (content === null) continue;
        if (mapping !== null && mapping.contentHash === contentHash(content)) {
          this.#pathsAwaitingAccount.delete(fold);
          const key: DocKey = { workspaceId: this.#workspaceId, docId: mapping.docId };
          this.#advanceBaseline({ docId: mapping.docId, relPath: mapping.relPath }, () =>
            this.#custody.commitMapping(key, this.#nextSeq(key), {
              relPath: mapping.relPath,
              contentHash: mapping.contentHash,
              ...hints,
            }),
          );
          continue;
        }
        if (waitingFor !== undefined) this.#inventoryCarried.delete(pathFold(relPath));
        changed.push({ relPath, fingerprint: `document:${contentHash(content)}` });
      }
      this.#recordBirths(owedBirths);
      this.#rearmUnblockedCreates();
      this.#clearVanishedRefusals();
      for (const mapping of this.#custody.allMappings(this.#workspaceId)) {
        if (onDisk.has(pathFold(mapping.relPath))) continue;
        try {
          if ((await this.#admitDocument(mapping.relPath)).kind !== 'admitted') continue;
        } catch (error) {
          unreadable++;
          this.#markedThisTurn.clear();
          this.#failOp(
            {
              docId: mapping.docId,
              documentPath: mapping.relPath,
              relPath: mapping.relPath,
            },
            error,
            'inventory',
          );
          continue;
        }
        const absPath = join(this.#boundFolder, mapping.relPath);
        if (!absenceConfirmed(() => statSync(absPath))) continue;
        if (!this.#custody.hasBase({ workspaceId: this.#workspaceId, docId: mapping.docId }))
          continue;
        changed.push({ relPath: mapping.relPath, fingerprint: 'absent' });
      }
      changed.push(...this.#changedAssets(walk.asset, waitSpellings));
      span.setAttributes({
        'inventory.files': walk.document.length,
        'inventory.reads': reads,
        'inventory.refused': refused,
        'inventory.unreadable': unreadable,
        'inventory.oversize': oversize,
        'inventory.not_utf8': notUtf8,
        'inventory.unlisted_dirs': walk.unlisted.length,
        'inventory.entry_failures': walk.entryFailures.length,
        'inventory.spelling_checks': spellingChecks,
        'inventory.undetermined_lookups': undeterminedLookups,
        'inventory.account_waits': this.#pathsAwaitingAccount.size,
      });
      span.setAttributes({ 'inventory.changed': changed.length });
      const carried = this.#newInventoryChanges(changed);
      this.#carry(carried);
      this.#log.debug(
        {
          event: 'inventory.complete',
          changed: changed.length,
          carried: carried.length,
          spellingChecks,
          undeterminedLookups,
          accountWaits: this.#pathsAwaitingAccount.size,
          diskFullHeld: this.#diskFull.held,
        },
        'the inventory pass completed',
      );
    });
  }

  #newInventoryChanges(changed: readonly InventoryChange[]): string[] {
    const previous = this.#inventoryCarried;
    this.#inventoryCarried = new Map(
      changed.map(({ relPath, fingerprint }) => [pathFold(relPath), fingerprint]),
    );
    return changed
      .filter(({ relPath, fingerprint }) => previous.get(pathFold(relPath)) !== fingerprint)
      .map(({ relPath }) => relPath);
  }

  #assetFingerprint(relPath: string): string {
    const file = observeFileSync(join(this.#boundFolder, relPath));
    return file === null ? 'unreadable' : `asset:${file.fileIdentity}:${file.size}:${file.mtimeNs}`;
  }

  #rememberRescannedAssets(observation: SettledObservation): void {
    const present = observation.local.flatMap((entry) =>
      entry.lane === 'asset' && entry.kind === 'present' ? [entry.relPath as RelPath] : [],
    );
    this.#inventoryCarried = new Map(
      this.#changedAssets(present).map(({ relPath, fingerprint }) => [
        pathFold(relPath),
        fingerprint,
      ]),
    );
  }

  #changedAssets(
    walked: readonly RelPath[],
    waitSpellings = this.#accountWaitSpellings(),
  ): InventoryChange[] {
    const changed: InventoryChange[] = [];
    for (const relPath of walked) {
      if (this.#assetUnchanged(relPath)) {
        const path = pathFold(relPath);
        this.#pathsAwaitingAccount.delete(waitSpellings.get(path) ?? path);
        continue;
      }
      if (this.#verifiedOwnEffect(relPath)) continue;
      changed.push({ relPath, fingerprint: this.#assetFingerprint(relPath) });
    }
    const present = new Set(walked.map((relPath) => pathFold(relPath)));
    for (const settled of this.#custody.assets.settlements(this.#workspaceId)) {
      if (present.has(settled.relPathFold) || this.#verifiedOwnEffect(settled.relPath)) continue;
      if (absenceConfirmed(() => statSync(join(this.#boundFolder, settled.relPath))))
        changed.push({ relPath: settled.relPath, fingerprint: 'absent' });
    }
    return changed;
  }

  #refusedLocalCreates(): StuckEntry[] {
    const entries: StuckEntry[] = [];
    for (const entry of this.#stuck.all()) {
      if (entry.owner !== 'user' || !REFUSED_CREATE_REASONS.has(entry.reason)) continue;
      if (isAssetStuckSubject(entry.docId)) continue;
      try {
        if (this.#unreadDocumentAdmission(entry.relPath) === 'excluded') continue;
      } catch (error) {
        this.#folderDiagnostics('policy', error);
        continue;
      }
      entries.push(entry);
    }
    return entries;
  }

  #rearmUnblockedCreates(): void {
    for (const entry of this.#refusedLocalCreates()) {
      const clashGone =
        entry.clashesWith !== null && !this.#cloudNames.has(cloudNameFold(entry.clashesWith));
      if (clashGone && this.#refusedContentHashes.delete(entry.relPath))
        this.#inventoryCarried.delete(pathFold(entry.relPath));
      if (clashGone && this.#listedCloud && this.#stuck.rearm(entry.docId, 'cloud-change') !== null)
        this.#inventoryCarried.delete(pathFold(entry.relPath));
    }
  }

  #clearVanishedRefusals(): void {
    for (const entry of this.#refusedLocalCreates()) {
      if (this.#custody.findMappingByPath(this.#workspaceId, entry.relPath) !== null) continue;
      if (!absenceConfirmed(() => statSync(join(this.#boundFolder, entry.relPath)))) continue;
      this.#refusedContentHashes.delete(entry.relPath);
      this.#stuck.clear(entry.docId, 'local');
    }
  }

  async #runFileRepair(documentPath: string): Promise<CloudFolderCommandResult> {
    const prior = this.#localTargetFor(documentPath);
    try {
      const admission = await this.#admitDocument(prior.relPath);
      if (admission.kind === 'excluded')
        return commandFailure(new DocumentAdmissionRefused(), 'repair');
      if (admission.kind === 'outside-document-lane') return notBoundResult(documentPath);
      const target = await this.#resolveRepairTarget({ ...prior, relPath: admission.path });
      if (target === null) return notBoundResult(documentPath);
      await this.#repairDoc(target);
      return { ok: true };
    } catch (err) {
      this.#failOp(prior, err, 'repair');
      if (err instanceof OriginalAdmissionGated || isSafetyRefusal(err)) return this.#heldResult();
      if (isPageSizeRefusal(err)) {
        const keepAsFile =
          this.#stuck.get(prior.docId)?.reason === 'page-too-large' &&
          this.#canKeepPageAsFile(prior.relPath);
        return oversizeRefusal(
          prior.relPath,
          err,
          keepAsFile
            ? "it can't be repaired; make it smaller or keep it as a read-only file first."
            : "it can't be repaired; make it smaller first.",
        );
      }
      return commandFailure(err, 'repair');
    }
  }

  async #repairDoc(target: AdmittedTarget): Promise<RepairOutcome> {
    return withSpan(
      'daemon.repair',
      { attributes: { 'doc.name': target.documentPath } },
      async () => {
        this.#injectFailure('repair', target);
        this.#markedThisTurn.clear();
        const outcome = await this.#rebuildDoc(target);
        if (outcome !== 'conflict') this.#clearIfSettled(target.docId, 'repair');
        countRepair('file', outcome);
        this.#emit({ kind: 'repair', scope: 'file', documentPath: target.documentPath, outcome });
        setActiveSpanAttributes({ 'repair.outcome': outcome });
        return outcome;
      },
    );
  }

  async #rebuildDoc(target: AdmittedTarget): Promise<RepairOutcome> {
    const priorKey: DocKey = { workspaceId: this.#workspaceId, docId: target.docId };
    if (this.#custody.readRecoveryEpisode(priorKey)?.outcome === 'identity-uncertain')
      return 'conflict';
    const nameKeyIsOurs = !this.#keyHeldByAnotherDocument(
      target.documentPath,
      pathFold(target.documentPath),
    );
    const key: DocKey = {
      workspaceId: this.#workspaceId,
      docId: nameKeyIsOurs ? target.documentPath : target.docId,
    };
    if (
      this.#custody.readPublicationAbsence(priorKey) !== null ||
      (priorKey.docId !== key.docId && this.#custody.readPublicationAbsence(key) !== null)
    )
      return 'conflict';
    if (!(await this.#settlePublicationBeforeReset(priorKey, 'repair'))) return 'conflict';
    if (priorKey.docId !== key.docId && !(await this.#settlePublicationBeforeReset(key, 'repair')))
      return 'conflict';

    const onDisk = await this.#readLocal(target.relPath);
    if (
      onDisk !== null &&
      this.#otherDocumentMapping(
        [priorKey.docId, key.docId],
        target.relPath,
        this.#observedHints(onDisk.diskRelPath, onDisk.file),
      ) !== undefined
    )
      return 'nothing';
    const local = onDisk?.text ?? null;
    const base = this.#readBaseText(priorKey);
    const replicaText = this.#replicaText(priorKey);
    const cloud = await this.#reader.fetchServerDoc(target.documentPath, target.relPath);
    const cloudText = cloud === null ? null : cloud.content;

    const stamp = `repair/${trashStamp()}`;
    if (onDisk !== null && (local !== base || local !== cloudText)) {
      await this.#trash.preserveBytes(target.relPath, stamp, onDisk.bytes);
    }
    if (replicaText !== null && replicaText !== local && replicaText !== cloudText) {
      await this.#trash.preserveText(`${target.relPath}.unsent`, stamp, replicaText);
    }
    await this.#preserveConflictSides(priorKey, target.relPath, stamp, local, cloudText);

    assertAdmitted(this.#gate.require('baseline-advance', target));
    this.#dropBinding(target.docId);
    if (priorKey.docId !== key.docId) this.#dropBinding(key.docId);
    this.#custody.purgeDoc(priorKey);
    if (priorKey.docId !== key.docId) this.#custody.purgeDoc(key);

    if (cloud !== null && this.#markersBlock(key, target.relPath, cloud.content)) {
      return 'conflict';
    }
    if (cloud === null) {
      if (onDisk === null) return 'nothing';
      if (!isWholeFileUtf8(onDisk.bytes)) {
        this.#lastInventoryMs = 0;
        return 'nothing';
      }
      return (await this.#mint(target.relPath, onDisk.text)) === 'conflict' ? 'conflict' : 'bound';
    }
    if (local === null) {
      const conn = await this.#bind(target.documentPath, target.relPath);
      this.#register(key.docId, target.documentPath, target.relPath, conn);
      const outcome = await this.#materialize(
        key,
        target.documentPath,
        target.relPath,
        conn.snapshot(),
        conn.readSource(),
      );
      return outcome === 'quarantined' ? 'conflict' : 'downloaded';
    }
    if (cloud.content === local) {
      await this.#adoptCloudDoc(key, target, cloud);
      return 'bound';
    }
    this.#raiseCloudDivergence(key, target, cloud, local, base, REPAIR_DIVERGENCE);
    if (priorKey.docId !== key.docId) this.#stuck.clear(priorKey.docId, 'repair');
    return 'conflict';
  }

  async #preserveConflictSides(
    key: DocKey,
    relPath: string,
    stamp: string,
    local: string | null,
    cloudText: string | null,
  ): Promise<void> {
    const rows = this.#custody.readConflicts(key);
    if (rows.length === 0) return;
    const seen = new Set<string>();
    if (local !== null) seen.add(contentHash(local));
    if (cloudText !== null) seen.add(contentHash(cloudText));
    const counts = { ours: 0, theirs: 0 };
    const preserve = async (side: 'ours' | 'theirs', text: string): Promise<void> => {
      if (text === '') return;
      const hash = contentHash(text);
      if (seen.has(hash)) return;
      seen.add(hash);
      counts[side] += 1;
      const ordinal = counts[side] === 1 ? '' : `.${counts[side]}`;
      await this.#trash.preserveText(`${relPath}.${side}${ordinal}`, stamp, text);
    };
    for (const row of rows) {
      await preserve('ours', row.ours);
      await preserve('theirs', row.theirs);
    }
  }

  #replicaText(key: DocKey): string | null {
    const replica = this.#custody.readReplica(key);
    return replica === null ? null : replicaSource(replica.updateBytes);
  }

  async #folderRepairInventory(): Promise<CloudFolderCommandResult | null> {
    try {
      await this.#waitForPendingAcks();
      this.#lastInventoryMs = Date.now();
      await this.#inventoryPass();
      return null;
    } catch (err) {
      const error = asError(err);
      this.#log.error({ err: error }, 'folder repair failed');
      return { ok: false, reason: 'error', message: error.message };
    }
  }

  async #runFolderRepair(): Promise<CloudFolderCommandResult> {
    if (this.#effectsClosed()) return this.#heldResult();
    try {
      let retriedCreate = false;
      for (const entry of this.#stuck.all()) {
        if (this.#effectsClosed()) return this.#heldResult();
        if (isAssetStuckSubject(entry.docId)) {
          this.#stuck.reattempt(entry.docId);
          await this.#assets.repair(entry.docId);
          continue;
        }
        if (
          !isDocStuckSubject(entry.docId) ||
          entry.reason !== 'internal' ||
          !this.#stuck.hasScheduledRetry(entry.docId) ||
          this.#custody.findMappingByPath(this.#workspaceId, entry.relPath) !== null
        )
          continue;
        const result = await this.#runRetryCommand(entry.docId);
        if (result === 'settling') return this.#heldResult();
        if (!result.ok) {
          this.#log.warn(
            { documentPath: entry.documentPath, reason: result.reason },
            'Folder repair could not retry a new page',
          );
          continue;
        }
        retriedCreate ||=
          this.#stuck.byPath(entry.documentPath) === null &&
          this.#custody.findMappingByPath(this.#workspaceId, entry.relPath) !== null;
      }
      const targets = await this.#folderRepairTargets();
      let done = 0;
      const total = targets.length;
      this.#emit({ kind: 'scan', done, total });
      const outcomes = await mapWithConcurrency(
        targets,
        FOLDER_REPAIR_CONCURRENCY,
        async (target) => {
          const outcome = await this.#repairDocSafely(target);
          done++;
          this.#emit({ kind: 'scan', done, total });
          return outcome;
        },
      );
      await this.#doReconcile();
      const listed = this.#listingCommandResult();
      if (!listed.ok) return listed;
      const outcome = foldRepairOutcomes(retriedCreate ? [...outcomes, 'bound'] : outcomes);
      countRepair('folder', outcome);
      this.#emit({ kind: 'repair', scope: 'folder', documentPath: null, outcome });
      return { ok: true };
    } catch (err) {
      const error = asError(err);
      this.#log.error({ err: error }, 'folder repair failed');
      return { ok: false, reason: 'error', message: error.message };
    }
  }

  async #repairDocSafely(target: AdmittedTarget): Promise<RepairOutcome> {
    try {
      return await this.#repairDoc(target);
    } catch (err) {
      this.#failOp(target, err, 'repair');
      return 'nothing';
    }
  }

  async #folderRepairTargets(): Promise<AdmittedTarget[]> {
    const targets = new Map<string, OpTarget>();
    for (const entry of this.#stuck.all()) {
      if (!isDocStuckSubject(entry.docId)) continue;
      targets.set(entry.documentPath, {
        docId: entry.docId,
        documentPath: entry.documentPath,
        relPath: entry.relPath,
      });
    }
    for (const relPath of (await this.#walk()).document) {
      if (this.#custody.findMappingByPath(this.#workspaceId, relPath) !== null) continue;
      const documentPath = relPath;
      if (targets.has(documentPath)) continue;
      targets.set(documentPath, {
        docId: this.#documentKeyFor(documentPath),
        documentPath,
        relPath,
      });
    }
    const admitted: AdmittedTarget[] = [];
    for (const target of targets.values()) {
      const result = await this.#admitTarget(target);
      if (result !== null) admitted.push(result);
    }
    return admitted;
  }

  async #waitForPendingAcks(): Promise<void> {
    const deadline = Date.now() + FOLDER_REPAIR_ACK_WAIT_MS;
    while (this.#outstandingPush.size > 0 && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, ACK_POLL_INTERVAL_MS));
    }
  }

  async #runResolve(
    documentPath: string,
    resolution: CloudFolderResolution,
    revision?: string,
  ): Promise<CloudFolderCommandResult> {
    const stored = this.#stuck.byPath(documentPath);
    if (stored === null) return notBoundResult(documentPath);
    try {
      const admission = await this.#admitDocument(stored.relPath);
      if (admission.kind === 'excluded')
        return commandFailure(new DocumentAdmissionRefused(), 'command');
      if (admission.kind === 'outside-document-lane') return notBoundResult(documentPath);
      const entry = { ...stored, relPath: admission.path };
      if (resolution.strategy === 'file') {
        if (entry.reason === 'page-too-large' || entry.reason === 'page-not-utf8')
          return await this.#keepPageAsFile(entry);
        return {
          ok: false,
          reason: 'not-stuck',
          message: `'${documentPath}' is not a page over the page limit or a page whose file is not UTF-8.`,
        };
      }
      if (entry.reason !== 'conflict') {
        return {
          ok: false,
          reason: 'not-stuck',
          message: `'${documentPath}' has no content conflict to resolve.`,
        };
      }
      if (resolution.strategy === 'content' && revision === undefined) {
        return {
          ok: false,
          reason: 'error',
          message: `'${entry.relPath}' can only take a merged version built from the versions on screen; reload them and try again.`,
        };
      }
      if (
        !(await this.#publicationAdmitted({ workspaceId: this.#workspaceId, docId: entry.docId }))
      )
        return notBoundResult(documentPath);
      this.#markedThisTurn.clear();
      this.#injectFailure('command', entry);
      const oversize = await this.#oversizeOnDisk(entry.relPath);
      if (oversize !== undefined)
        return oversizeRefusal(
          entry.relPath,
          oversize,
          "its conflict can't be resolved; make it smaller first, then resolve it.",
        );
      const checked = await this.#checkConflictFreshness(entry, revision);
      if (checked.kind === 'refused') return checked.result;
      const moved = await this.#refuseWhenDiskMoved(entry, checked.snapshot);
      if (moved !== null) return moved;
      const key = { workspaceId: this.#workspaceId, docId: entry.docId };
      this.#custody.readPublicationAbsence(key);
      const accountedDisk = await this.#readLocal(entry.relPath);
      const retainedLocal = this.#retainedLocal(key, accountedDisk);
      if (
        checked.snapshot !== null &&
        oursFromDisk(checked.snapshot.row, retainedLocal) !== checked.snapshot.ours
      )
        return this.#refuseWithCurrentSides(
          entry,
          `'${entry.relPath}' changed while the conflict was being resolved; reload the versions and try again.`,
        );
      const held = await this.#preserveResolutionVersions({
        key,
        relPath: entry.relPath,
        strategy: resolution.strategy,
        publication: this.#custody.readPublication(key),
        sides: checked.snapshot,
        accountedDisk,
        retainedLocal,
      });
      if (held !== null)
        return this.#refuseWithCurrentSides(
          entry,
          `'${entry.relPath}' changed while the conflict was being resolved; reload the versions and try again.`,
        );
      this.#cancelPublicationAbsence(key);
      const outcome = await this.#applyResolution(
        entry,
        resolution,
        checked.shape,
        retainedLocal,
        accountedDisk,
      );
      switch (outcome) {
        case 'stale':
          return await this.#refuseWithCurrentSides(
            entry,
            `'${entry.relPath}' changed in the cloud after those versions were shown; reload them and try again.`,
          );
        case 'held':
          return await this.#refuseWithCurrentSides(
            entry,
            `'${entry.relPath}' changed on disk while the conflict was being resolved; reload the versions and try again.`,
          );
        case 'self-conflict':
          return {
            ok: false,
            reason: 'busy',
            message: `'${entry.relPath}' changed in the cloud while it was being resolved; reload the versions and try again.`,
          };
        case 'chosen-markers':
          return {
            ok: false,
            reason: 'error',
            message: `'${entry.relPath}' was not resolved because the chosen text still contains a conflict block; remove the conflict markers and try again.`,
          };
        case 'path-refused':
          return {
            ok: false,
            reason: 'path-refused',
            message: `Refused a write to '${entry.relPath}' while the conflict was being resolved.`,
          };
        case 'safety-held':
          return {
            ok: false,
            reason: 'error',
            message: `'${entry.relPath}' was not written because folder sync is paused.`,
          };
        case 'disk-full':
          return {
            ok: false,
            reason: 'error',
            message: `'${entry.relPath}' was not written because the disk is full.`,
          };
        case 'applied':
          this.#custody.clearConflicts({ workspaceId: this.#workspaceId, docId: entry.docId });
          this.#clearIfSettled(entry.docId, 'resolve');
          return { ok: true };
      }
    } catch (err) {
      if (err instanceof UnsupportedResolutionError) {
        return { ok: false, reason: 'error', message: err.message };
      }
      this.#failOp(
        { docId: stored.docId, documentPath: stored.documentPath, relPath: stored.relPath },
        err,
        'command',
      );
      return commandFailure(err, 'command');
    }
  }

  async #preserveResolutionVersions({
    key,
    relPath,
    strategy,
    publication,
    sides,
    accountedDisk,
    retainedLocal,
    grant,
  }: {
    key: DocKey;
    relPath: string;
    strategy: StagedChoiceRecord['strategy'];
    publication: PublicationRecord | null;
    sides: Pick<ConflictSnapshot, 'ours' | 'theirs'> | null;
    accountedDisk: FoundDoc | null;
    retainedLocal: string | null;
    grant?: SafetyGrant;
  }): Promise<HeldPublication | null> {
    const publicationVersions = [
      publication?.displacedBytes ?? null,
      publication?.localBytes ?? null,
      publication?.incomingBytes ?? null,
    ];
    const shownOurs = sides === null ? null : encoder.encode(sides.ours);
    const shownTheirs = sides === null ? null : encoder.encode(sides.theirs);
    const liveBytes = accountedDisk?.bytes ?? null;
    const versions = [...publicationVersions, shownOurs, shownTheirs, liveBytes];
    for (const bytes of versions) {
      if (bytes === null) continue;
      this.#custody.captureFile(key, relPath, bytes, 'conflict-resolution');
    }
    const liveHoldsShownOurs = accountedDisk !== null && sides?.ours === accountedDisk.text;
    const mineKeepsLive = strategy === 'mine' && accountedDisk?.text === retainedLocal;
    const liveNeedsCopy =
      strategy === 'both' || (strategy !== 'cloud' && !liveHoldsShownOurs && !mineKeepsLive);
    const trashCandidates = [
      ...publicationVersions,
      liveHoldsShownOurs ? null : shownOurs,
      shownTheirs,
      liveNeedsCopy ? liveBytes : null,
    ];
    const applyKeepsLive = strategy === 'cloud' || grant !== undefined;
    const preserved = applyKeepsLive && liveBytes !== null ? [liveBytes] : [];
    const prefix = `resolve/${trashStamp()}/${crypto.randomUUID()}`;
    for (const [index, bytes] of trashCandidates.entries()) {
      if (bytes === null || bytes.length === 0) continue;
      if (preserved.some((copy) => equalPublicationBytes(copy, bytes))) continue;
      preserved.push(bytes);
      await this.#trash.preserveBytes(relPath, `${prefix}/${index}`, bytes);
    }
    if (publication === null) return null;
    const held = await this.#materializer.retirePublication(
      key,
      {
        publicationId: publication.id,
        versions,
        destination:
          accountedDisk === null ? null : { ...accountedDisk.file, bytes: accountedDisk.bytes },
      },
      grant === undefined ? undefined : { grant },
    );
    if (held !== null) this.#holdPublication(key, held);
    return held;
  }

  #retainedLocal(key: DocKey, local: FoundDoc | null): string | null {
    const publication = this.#custody.readPublication(key);
    if (
      publication?.phase === 'held' &&
      publication.localBytes !== null &&
      (local === null ||
        (local.file.fileIdentity === publication.stagedIdentity &&
          equalPublicationBytes(local.bytes, publication.incomingBytes)))
    )
      return decoder.decode(publication.localBytes);
    if (local !== null) {
      const acknowledged = this.#custody.readAcknowledgedFile(key);
      const base = this.#custody.readBase(key);
      if (
        acknowledged !== null &&
        sameFileObservation(acknowledged, local.file) &&
        equalPublicationBytes(base?.baseBytes ?? null, local.bytes)
      ) {
        return this.#custody.readConflicts(key).at(-1)?.ours ?? local.text;
      }
    }
    return local?.text ?? null;
  }

  async #checkConflictFreshness(
    entry: AdmittedStuckEntry,
    revision: string | undefined,
  ): Promise<FreshnessCheck> {
    const key: DocKey = { workspaceId: this.#workspaceId, docId: entry.docId };
    const latest = this.#custody.readConflicts(key).at(-1);
    if (latest === undefined) {
      return { kind: 'fresh', snapshot: null, shape: entry.shape ?? 'both-modified' };
    }
    const local = this.#retainedLocal(key, await this.#readLocal(entry.relPath));
    const cloud = await this.#readCloud(entry.documentPath, entry.relPath);
    if (cloud.kind === 'failed') {
      return {
        kind: 'refused',
        result: {
          ok: false,
          reason: 'error',
          message: `'${entry.relPath}' could not be checked against its cloud copy, so nothing was changed; try again once the cloud answers.`,
        },
      };
    }
    const snapshot = conflictSnapshot(entry, latest, local, cloud);
    const current = conflictRevision(entry, snapshot);
    const expected = revision ?? conflictRevision(entry, storedConflictSnapshot(entry, latest));
    if (current !== expected) {
      return {
        kind: 'refused',
        result: await this.#refuseStale(
          entry,
          key,
          snapshot,
          `'${entry.relPath}' changed after those versions were shown; reload them and try again.`,
        ),
      };
    }
    return { kind: 'fresh', snapshot, shape: snapshot.shape };
  }

  async #refuseWhenDiskMoved(
    entry: AdmittedStuckEntry,
    snapshot: ConflictSnapshot | null,
  ): Promise<CloudFolderCommandResult | null> {
    if (snapshot === null) return null;
    const key: DocKey = { workspaceId: this.#workspaceId, docId: entry.docId };
    const local = this.#retainedLocal(key, await this.#readLocal(entry.relPath));
    const ours = oursFromDisk(snapshot.row, local);
    if (ours === snapshot.ours) return null;
    return this.#refuseStale(
      entry,
      key,
      { ...snapshot, ours },
      `'${entry.relPath}' changed on disk while the conflict was being resolved; reload the versions and try again.`,
    );
  }

  async #refuseWithCurrentSides(
    entry: AdmittedStuckEntry,
    message: string,
  ): Promise<CloudFolderCommandResult> {
    const key: DocKey = { workspaceId: this.#workspaceId, docId: entry.docId };
    const latest = this.#custody.readConflicts(key).at(-1);
    if (latest === undefined) return { ok: false, reason: 'stale', message };
    const local = this.#retainedLocal(key, await this.#readLocal(entry.relPath));
    const cloud = await this.#readCloud(entry.documentPath, entry.relPath);
    const snapshot =
      cloud.kind === 'failed'
        ? storedConflictSnapshot(entry, latest)
        : conflictSnapshot(entry, latest, local, cloud);
    return this.#refuseStale(entry, key, snapshot, message);
  }

  async #refuseStale(
    entry: AdmittedStuckEntry,
    key: DocKey,
    snapshot: ConflictSnapshot,
    message: string,
  ): Promise<CloudFolderCommandResult> {
    await this.#persistConflictSnapshot(entry, key, snapshot);
    this.#stuck.reannounce(entry.docId);
    this.#log.warn(
      { documentPath: entry.documentPath, relPath: entry.relPath, shape: snapshot.shape },
      'the conflict versions moved after they were shown; the resolution was refused and the sides were refreshed',
    );
    return { ok: false, reason: 'stale', message };
  }

  async #persistConflictSnapshot(
    entry: AdmittedStuckEntry,
    key: DocKey,
    snapshot: ConflictSnapshot,
  ): Promise<void> {
    const oursMoved = snapshot.ours !== snapshot.row.ours;
    if (oursMoved) {
      await this.#trash.preserveText(entry.relPath, `resolve/${trashStamp()}`, snapshot.ours);
    }
    if (oursMoved || snapshot.theirs !== snapshot.row.theirs) {
      this.#custody.recordConflict(
        key,
        {
          reason: snapshot.row.reason,
          base: snapshot.row.base,
          ours: snapshot.ours,
          theirs: snapshot.theirs,
        },
        this.#nextSeq(key),
      );
    }
    this.#stuck.reshape(entry.docId, snapshot.shape);
  }

  async #readCloud(documentPath: string, relPath: string): Promise<CloudRead> {
    try {
      const cloud = await this.#reader.fetchServerDoc(documentPath, relPath);
      return cloud === null ? { kind: 'absent' } : { kind: 'text', text: cloud.content };
    } catch (err) {
      if (err instanceof DocNotFoundError) return { kind: 'absent' };
      this.#log.warn(
        { documentPath, err: asError(err) },
        'the cloud copy could not be read while checking the conflict versions; the command was refused',
      );
      return { kind: 'failed' };
    }
  }

  async #readsAsUtf8(relPath: AdmittedDocumentPath): Promise<boolean> {
    const local = await this.#readLocalWithin(relPath);
    if (local?.kind === 'unadmitted') return false;
    return local === null || isWholeFileUtf8(local.bytes);
  }

  #canKeepPageAsFile(relPath: string): boolean {
    return !this.#scope.isSkillFolderFile(relPath);
  }

  async #keepPageAsFile(entry: AdmittedStuckEntry): Promise<CloudFolderCommandResult> {
    if (!this.#canKeepPageAsFile(entry.relPath)) {
      return {
        ok: false,
        reason: 'error',
        message:
          entry.reason === 'page-not-utf8'
            ? `'${entry.relPath}' is in a skill folder, where Markdown files stay pages; save it again as UTF-8 instead.`
            : `'${entry.relPath}' is in a skill folder, where Markdown files stay pages; make it smaller instead.`,
      };
    }
    const key: DocKey = { workspaceId: this.#workspaceId, docId: entry.docId };
    try {
      const sized = await sizeDocTarget(this.#boundFolder, entry.relPath, this.#docReadFs);
      if (sized.kind !== 'sized') {
        absentOrThrow(entry.relPath, sized);
        return {
          ok: false,
          reason: 'error',
          message: `'${entry.relPath}' is no longer in the folder.`,
        };
      }
      const { size } = sized;
      if (size <= DOCUMENT_OPEN_BYTE_LIMIT && (await this.#readsAsUtf8(entry.relPath))) {
        return {
          ok: false,
          reason: 'not-stuck',
          message: `'${entry.relPath}' fits the page limit and reads as UTF-8 again, so it stays a page.`,
        };
      }
      const { maxSize } = this.#assets.uploadLimits;
      if (size > maxSize) {
        return {
          ok: false,
          reason: 'too-large',
          limitBytes: maxSize,
          message: `'${entry.relPath}' is larger than the ${formatFileSize(maxSize)} upload limit, so it can't be kept as a read-only file; make it smaller first.`,
        };
      }
      const cloud = this.#bindings.get(entry.docId)?.conn.readSource();
      const outcome = await this.#deleteSync.forceLocalDelete(
        { docId: entry.docId, relPath: entry.relPath },
        this.#nextSeq(key),
        cloud === undefined ? undefined : { theirs: cloud },
      );
      if (outcome.kind === 'stale') {
        return {
          ok: false,
          reason: 'stale',
          message: `The cloud page '${entry.relPath}' changed after this file was refused; try again.`,
        };
      }
      if (outcome.kind !== 'propagated') {
        return {
          ok: false,
          reason: 'error',
          message: `'${entry.relPath}' could not be kept as a file because it is no longer bound to its page.`,
        };
      }
      const demoted: string = entry.relPath;
      this.#assets.demotePage(demoted as RelPath);
      this.#dropBinding(entry.docId);
      this.#refusedContentHashes.delete(entry.relPath);
      this.#stuck.clear(entry.docId, 'resolve');
      this.#lastInventoryMs = 0;
      return { ok: true };
    } catch (err) {
      this.#failOp(
        { docId: entry.docId, documentPath: entry.documentPath, relPath: entry.relPath },
        err,
        'command',
      );
      return commandFailure(err, 'command');
    }
  }

  async #applyResolution(
    entry: AdmittedStuckEntry,
    resolution: Exclude<CloudFolderResolution, { readonly strategy: 'file' }>,
    shape: ConflictShape,
    selectedLocal: string | null,
    accountedDisk: FoundDoc | null,
  ): Promise<ResolutionOutcome> {
    const key: DocKey = { workspaceId: this.#workspaceId, docId: entry.docId };
    switch (resolution.strategy) {
      case 'mine':
        return this.#resolveWithMine(entry, key, shape, selectedLocal, accountedDisk);
      case 'cloud':
        return this.#resolveWithCloud(entry, key, shape, accountedDisk);
      case 'both':
        return this.#resolveWithBoth(entry, key, shape, selectedLocal, accountedDisk);
      case 'content':
        return this.#resolveWithContent(entry, key, resolution.content, accountedDisk);
    }
  }

  async #resolveWithMine(
    entry: AdmittedStuckEntry,
    key: DocKey,
    shape: ConflictShape,
    local: string | null,
    accountedDisk: FoundDoc | null,
  ): Promise<ResolutionOutcome> {
    if (shape === 'delete-modify') return this.#confirmLocalDeletion(entry, key);
    const onDisk = accountedDisk;
    if (local === null) {
      throw new UnsupportedResolutionError(
        `'${entry.relPath}' is no longer on disk, so there is no local version to keep.`,
      );
    }
    if (onDisk !== null && onDisk.text === local && !isWholeFileUtf8(onDisk.bytes)) {
      throw new UnsupportedResolutionError(
        `'${entry.relPath}' is not saved as UTF-8 text, so it can't replace the page; save it again as UTF-8, or keep both to store it as a read-only file.`,
      );
    }
    const binding =
      shape === 'modify-delete' ? null : await this.#ensureBinding(key.docId, entry.relPath);
    if (binding === null) {
      this.#stuck.resetForManualRetry(key.docId);
      return this.#createChosenPage(entry, key, local);
    }
    if (onDisk?.text !== local && containsConflictBlock(local)) return 'chosen-markers';
    if (onDisk?.text === local) this.#pushSource(binding, entry.relPath, local);
    else this.#pushBeforeLanding(binding, entry.relPath, local);
    if (onDisk?.text !== local) {
      const outcome = await this.#materialize(
        key,
        entry.documentPath,
        entry.relPath,
        binding.conn.snapshot(),
        local,
        onDisk?.bytes ?? null,
      );
      if (outcome === 'quarantined')
        throw new Error(
          'A chosen text that passed the conflict-block check was quarantined when written',
        );
      if (outcome !== 'written') return outcome;
    } else await this.#settleAfterPush(key, binding, entry.relPath, local);
    return 'applied';
  }

  async #confirmLocalDeletion(entry: AdmittedStuckEntry, key: DocKey): Promise<ResolutionOutcome> {
    const latest = this.#custody.readConflicts(key).at(-1);
    const outcome = await this.#deleteSync.forceLocalDelete(
      { docId: key.docId, relPath: entry.relPath },
      this.#nextSeq(key),
      latest === undefined ? undefined : { theirs: latest.theirs },
    );
    if (outcome.kind === 'stale') return 'stale';
    if (outcome.kind === 'skipped')
      throw new UnsupportedResolutionError(
        `'${entry.relPath}' now belongs to another page here, so the cloud page was not deleted.`,
      );
    const dropped = this.#dropBinding(key.docId, 'by-caller');
    if (outcome.kind === 'propagated') {
      this.#emit({
        kind: 'deleted',
        relPath: entry.relPath,
        direction: 'local',
        trashedPath: null,
      });
    } else if (dropped !== null) {
      this.#emitPushDropped(dropped);
    }
    return 'applied';
  }

  async #resolveWithCloud(
    entry: AdmittedStuckEntry,
    key: DocKey,
    shape: ConflictShape,
    accountedDisk: FoundDoc | null,
  ): Promise<ResolutionOutcome> {
    const cloud =
      shape === 'modify-delete'
        ? null
        : await this.#reader.fetchServerDoc(entry.documentPath, entry.relPath);
    const onDisk = accountedDisk;
    if (cloud === null) {
      const landing = this.#gate.require('local-landing', entry);
      this.#dropBinding(key.docId);
      const trashedPath =
        onDisk === null
          ? null
          : await landing.cross(() =>
              this.#trash.recover(entry.relPath, onDisk.absPath, () =>
                this.#assertDocumentAdmitted(entry.relPath),
              ),
            );
      this.#custody.purgeDoc(key);
      this.#emit({ kind: 'deleted', relPath: entry.relPath, direction: 'remote', trashedPath });
      return 'applied';
    }
    if (onDisk !== null) {
      await this.#trash.preserveBytes(entry.relPath, `resolve/${trashStamp()}`, onDisk.bytes);
    }
    this.#dropBinding(key.docId);
    const conn = await this.#bind(entry.documentPath, entry.relPath);
    this.#register(key.docId, entry.documentPath, entry.relPath, conn);
    const outcome = await this.#materialize(
      key,
      entry.documentPath,
      entry.relPath,
      conn.snapshot(),
      conn.readSource(),
      onDisk?.bytes ?? null,
    );
    if (outcome === 'quarantined') throw new CloudConflictMarkersError();
    return outcome === 'written' ? 'applied' : outcome;
  }

  async #resolveWithBoth(
    entry: AdmittedStuckEntry,
    key: DocKey,
    shape: ConflictShape,
    selectedLocal: string | null,
    accountedDisk: FoundDoc | null,
  ): Promise<ResolutionOutcome> {
    if (shape === 'modify-delete')
      return this.#resolveWithMine(entry, key, shape, selectedLocal, accountedDisk);
    const local = accountedDisk;
    const cloud = await this.#reader.fetchServerDoc(entry.documentPath, entry.relPath);
    if (cloud === null) return 'stale';
    if (selectedLocal === null) return this.#resolveWithCloud(entry, key, shape, accountedDisk);
    const copy = await this.#collision.freeConflictCopy(local?.diskRelPath ?? entry.relPath);
    const admission = await this.#admitDocument(copy);
    if (
      this.#refusesCopyAt(admission, copy) ||
      (admission.kind === 'admitted' &&
        !(await this.#publicationAdmitted({
          workspaceId: this.#workspaceId,
          docId: this.#documentKeyFor(copy),
        })))
    )
      return 'path-refused';
    const suffixed = copy;
    const suffixedAbs = resolveWriteTargetWithinFolder(suffixed, this.#boundFolder);
    const landing = this.#gate.require('local-landing', { relPath: suffixed });
    this.#noteOwnDirectory(dirname(suffixedAbs));
    await ensureDirectoryInRoot(landing, this.#boundFolder, dirname(suffixedAbs));
    await retainLocalText(
      suffixedAbs,
      local !== null && local.text === selectedLocal ? local.bytes : encoder.encode(selectedLocal),
      landing,
      (file) => this.#noteOwnLanding(suffixed, file),
      this.#staging,
      local === null ? undefined : keptMode(local.mode, process.platform),
    );

    this.#dropBinding(key.docId);
    const conn = await this.#bind(entry.documentPath, entry.relPath);
    this.#register(key.docId, entry.documentPath, entry.relPath, conn);
    const outcome = await this.#materialize(
      key,
      entry.documentPath,
      entry.relPath,
      conn.snapshot(),
      conn.readSource(),
      local?.bytes ?? null,
    );
    if (outcome === 'quarantined') throw new CloudConflictMarkersError();
    return outcome === 'written' ? 'applied' : outcome;
  }

  async #resolveWithContent(
    entry: AdmittedStuckEntry,
    key: DocKey,
    content: string,
    accountedDisk: FoundDoc | null,
  ): Promise<ResolutionOutcome> {
    const binding = await this.#ensureBinding(key.docId, entry.relPath);
    if (binding === null) {
      await this.#writeLocalText(entry.relPath, content);
      return this.#createChosenPage(entry, key, content);
    }
    if (containsConflictBlock(content)) return 'chosen-markers';
    const onDisk = accountedDisk;
    const result = await this.#materialize(
      key,
      entry.documentPath,
      entry.relPath,
      binding.conn.snapshot(),
      content,
      onDisk?.bytes ?? null,
    );
    if (result === 'quarantined')
      throw new Error(
        'A chosen text that passed the conflict-block check was quarantined when written',
      );
    if (result !== 'written') return result;
    this.#pushSource(binding, entry.relPath, content);
    await this.#settleAfterPush(key, binding, entry.relPath, content);
    return 'applied';
  }

  async #createChosenPage(
    entry: AdmittedStuckEntry,
    key: DocKey,
    content: string,
  ): Promise<ResolutionOutcome> {
    const choice = { inCloud: false };
    try {
      const outcome = await this.#mint(entry.relPath, content, key.docId, {
        onCreated: () => {
          choice.inCloud = true;
        },
      });
      return mintOutcome(entry, key.docId, outcome);
    } catch (err) {
      if (!choice.inCloud) throw err;
      this.#custody.clearConflicts(key);
      this.#failOp(
        { docId: entry.docId, documentPath: entry.documentPath, relPath: entry.relPath },
        err,
        'command',
        { conflictEnded: true },
      );
      return 'applied';
    }
  }

  async #writeLocalText(relPath: AdmittedDocumentPath, content: string): Promise<void> {
    const admission = await this.#admitDocument(relPath);
    if (admission.kind !== 'admitted') throw new DocumentAdmissionRefused();
    const absPath = resolveWriteTargetWithinFolder(admission.diskPath, this.#boundFolder);
    const landing = this.#gate.require('local-landing', { relPath });
    this.#noteOwnDirectory(dirname(absPath));
    await ensureDirectoryInRoot(landing, this.#boundFolder, dirname(absPath));
    await landing.cross(() => writeFile(absPath, content, 'utf-8'));
    this.#noteOwnLanding(admission.diskPath);
  }

  #enqueue<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.#tail.then(
      () => this.#runOriginalTurn(fn),
      () => this.#runOriginalTurn(fn),
    );
    this.#tail = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }

  async #admitOriginal(
    target: OpTarget,
    origin: string,
    discovery?: DiscoveredCloudPage,
    evidenceRead?: EvidenceRead,
    postProbePhase: 'ordinary' | 'server-change' | null = null,
  ): Promise<RecoveryOperation | null> {
    await this.#livenessDiscovery;
    if (this.#documentRecoveryProvider.kind === 'unknown')
      throw new OriginalAdmissionRefused('The provider identity capability is unknown', {
        deferred: true,
      });
    const existing = this.#originalOperations.get(target.docId);
    if (existing !== undefined) {
      await existing.ready;
      if (this.#custody.readRecoveryOperation(existing.receipt.operationId)?.outcome === 'failed')
        throw new OriginalAdmissionRefused('This logical operation has already failed', {
          deferred: true,
        });
      if (postProbePhase === 'server-change') existing.phase = { kind: 'server-change' };
      return existing.receipt;
    }
    const key = { workspaceId: this.#workspaceId, docId: target.docId };
    let active = this.#custody.readRecoveryEpisode(key);
    let now = this.#clock.now();
    const accountId = this.#accountId();
    const limits = {
      attempts: this.#stuck.attemptLimit(target.docId),
      ms: this.#stuck.escalation.ms,
    };
    const gated = () => (origin === 'observation' ? this.#holdClosed() : this.#effectsClosed());
    if (this.#stopRequested() || (active !== null && !this.#reachable) || this.#diskFull.held)
      throw new OriginalAdmissionRefused('Document operation prerequisites are unavailable', {
        deferred: true,
      });
    if (gated()) throw new OriginalAdmissionGated();
    if (accountId === null)
      throw accountAdmissionRefusal(
        origin,
        accountId,
        'Document operation prerequisites are unavailable',
      );
    if (this.#closeUnclosedReceipt(target)) active = this.#custody.readRecoveryEpisode(key);
    const publication = active?.lifecycle === 'running' ? this.#custody.readPublication(key) : null;
    if (publication !== null) {
      const owner = this.#custody.originalOperationForPublication(key, publication.id);
      if (owner !== null && owner.incidentId === active?.incidentId) {
        this.#originalOperations.set(target.docId, {
          receipt: owner,
          target,
          ready: Promise.resolve(),
          phase: { kind: postProbePhase ?? 'ordinary' },
        });
        return owner;
      }
    }
    if (origin === 'stranded-reconcile' && this.#capacityRetryDue(target.docId, now))
      throw new OriginalAdmissionRefused('A due capacity retry belongs to the retry pass', {
        deferred: true,
      });
    if (
      active !== null &&
      (active.lifecycle !== 'scheduled' ||
        active.nextDueAtMs === null ||
        active.nextDueAtMs > now ||
        active.attempts >= limits.attempts ||
        now >= active.deadlineAtMs ||
        active.origin === 'legacy-unknown' ||
        active.outcome === 'identity-uncertain')
    ) {
      const cause = await this.#rearmCause(target, active, discovery, now);
      if (cause === null || this.#stuck.rearm(target.docId, cause, now) === null)
        throw new OriginalAdmissionRefused('The existing episode cannot admit fresh work', {
          deferred: true,
        });
      active = this.#custody.readRecoveryEpisode(key);
      if (active?.lifecycle !== 'scheduled')
        throw new OriginalAdmissionRefused('The rearmed episode did not reopen');
      now = Math.max(now, active.nextDueAtMs ?? now);
    }
    if (active !== null && !this.#recoveryStartAllowed(now))
      throw new OriginalAdmissionRefused('This tick has admitted its recovery starts', {
        deferred: true,
      });
    const slow = active !== null && this.#stuck.retryingSlowly(target.docId);
    if (slow && !this.#slowRetryLaneOpen(now))
      throw new OriginalAdmissionRefused('This tick has admitted its slow recovery start', {
        deferred: true,
      });
    const startWindow = active === null ? null : this.#recoveryStartWindow;
    if (startWindow !== null) startWindow.count++;
    const slowLaneBefore = this.#slowRetryStartedAtMs;
    if (slow) this.#slowRetryStartedAtMs = now;
    let receipt: RecoveryOperation | undefined;
    let scheduledBeforeProbe: RecoveryEpisode | null = null;
    try {
      const local = await this.#observeLocal(target.relPath, evidenceRead);
      if (this.#stopRequested() || (active !== null && !this.#reachable) || this.#diskFull.held)
        throw new OriginalAdmissionRefused(
          'Document operation prerequisites changed before admission',
          { deferred: true },
        );
      if (gated()) throw new OriginalAdmissionGated();
      if (this.#config.principal !== undefined && this.#config.principal() !== accountId)
        throw accountAdmissionRefusal(
          origin,
          accountId,
          'Document operation prerequisites changed before admission',
        );
      const concurrent = this.#originalOperations.get(target.docId);
      if (concurrent !== undefined) {
        await concurrent.ready;
        if (postProbePhase === 'server-change') concurrent.phase = { kind: 'server-change' };
        return concurrent.receipt;
      }
      try {
        if (postProbePhase !== null) scheduledBeforeProbe = this.#custody.readRecoveryEpisode(key);
        ({ receipt } = this.#custody.startOriginalOperation({
          ...key,
          accountId,
          bindingId: this.#config.stateDir,
          operationId: randomUUID(),
          incidentId: active?.incidentId ?? randomUUID(),
          origin,
          evidence: {
            ...unknownRecoveryEvidence(),
            local,
            cloudIdentity: discovery?.cloudIdentity ?? this.#savedCloudIdentity(key),
            cloudRevision: this.#cloudRevisionEvidence(target.documentPath),
            prerequisiteGeneration: this.#capacityGeneration(),
            build: this.#buildIdentity,
          },
          startedAtMs: now,
          deadlineAtMs: active?.deadlineAtMs ?? now + limits.ms,
          maxAttempts: limits.attempts,
        }));
      } catch (cause) {
        if (!this.#absorbFolderWide(asError(cause), target.documentPath, null))
          this.#emitError(
            "Folder sync couldn't record a change to this file on this computer, so it isn't synced yet.",
            target.documentPath,
          );
        throw new OriginalAdmissionRefused('Original admission could not commit', { cause });
      }
    } finally {
      if (receipt === undefined && startWindow !== null) startWindow.count--;
      if (receipt === undefined && slow) this.#slowRetryStartedAtMs = slowLaneBefore;
    }
    countRecoveryStart(active === null ? 'original' : 'recovery');
    const ready =
      this.#config.operationCheckpoint?.('after-admission', receipt) ?? Promise.resolve();
    this.#originalOperations.set(target.docId, {
      receipt,
      target,
      ready,
      phase: { kind: postProbePhase ?? 'ordinary' },
    });
    await ready;
    const admitted = this.#originalOperations.get(target.docId);
    if (
      scheduledBeforeProbe?.lifecycle === 'scheduled' &&
      admitted?.receipt.operationId === receipt.operationId
    )
      admitted.phase = { kind: 'metadata-probe', scheduled: scheduledBeforeProbe };
    return receipt;
  }

  #closeUnclosedReceipt(target: OpTarget): boolean {
    const unclosed = this.#unclosedReceipts.get(target.docId);
    if (unclosed === undefined) return false;
    const { operationId, scheduled } = unclosed;
    try {
      const receipt = this.#custody.readRecoveryOperation(operationId);
      if (scheduled !== null && receipt?.completedAtMs == null) {
        this.#stuck.restoreScheduledAfterProbe(operationId, scheduled);
        this.#scheduleMaintenance();
      } else if (receipt !== null && receipt.completedAtMs === null) {
        if (this.#stuck.get(target.docId) === null)
          this.#custody.closeOriginalOperation(operationId, Date.now());
        else this.#custody.completeOriginalOperation(operationId, 'failed', Date.now());
      }
    } catch (cause) {
      this.#absorbFolderWide(asError(cause), target.documentPath, null);
      throw new OriginalAdmissionRefused('A previous operation on this file could not be closed', {
        cause,
      });
    }
    this.#unclosedReceipts.delete(target.docId);
    return true;
  }

  #accountId(): string | null {
    return this.#config.principal === undefined ? 'local-anonymous' : this.#config.principal();
  }

  async #rearmStoppedOnChange(target: OpTarget): Promise<void> {
    if (this.#stuck.get(target.docId) === null) return;
    const active = this.#custody.readRecoveryEpisode({
      workspaceId: this.#workspaceId,
      docId: target.docId,
    });
    if (active === null) return;
    const cause = await this.#rearmCause(target, active);
    if (cause !== null) this.#stuck.rearm(target.docId, cause);
  }

  async #rearmCause(
    target: OpTarget,
    active: RecoveryEpisode,
    discovery?: DiscoveredCloudPage,
    now?: number,
  ): Promise<CloudFolderRecoveryRearmCause | null> {
    if (
      this.#stuck.rearmable(target.docId, 'capacity-restored') !== null &&
      active.evidence.prerequisiteGeneration !== this.#capacityGeneration()
    )
      return 'capacity-restored';
    if (this.#stuck.rearmable(target.docId, 'capacity-round', now) !== null)
      return 'capacity-round';
    const entry = this.#stuck.rearmable(target.docId);
    if (entry === null) return null;
    if (entry.reason === 'name-refused' && decomposedPathSegment(target.relPath) === undefined)
      return 'local-change';
    const { local, changedAtMs } = await this.#observeLocalChange(target.relPath);
    const recorded = active.evidence.local;
    if (recorded.kind === 'unknown' && local.kind !== 'unknown') {
      if (
        READ_REFUSALS.has(entry.reason) ||
        (changedAtMs !== null && changedAtMs > active.startedAtMs)
      )
        return 'local-change';
      this.#stuck.learnEvidence(target.docId, { local });
    }
    if (
      local.kind !== 'unknown' &&
      recorded.kind !== 'unknown' &&
      (local.kind === 'present'
        ? local.digest !== digestOf(recorded)
        : local.kind !== recorded.kind)
    )
      return 'local-change';
    if (recorded.kind === 'absent' && local.kind === 'present')
      this.#stuck.learnEvidence(target.docId, { local });
    const failedName = active.evidence.failedCloudMoveName;
    if (
      discovery?.moveName !== undefined &&
      failedName !== undefined &&
      active.evidence.cloudIdentity === discovery.cloudIdentity &&
      pathFold(failedName) !== pathFold(discovery.moveName) &&
      active.lifecycle === 'exhausted' &&
      active.origin === 'original' &&
      entry.owner === 'system' &&
      local.kind === 'present' &&
      active.accountId === this.#accountId() &&
      active.bindingId === this.#config.stateDir
    )
      return 'cloud-change';
    const revision = this.#cloudRevisionEvidence(target.documentPath);
    const recordedRevision = active.evidence.cloudRevision;
    if (revision !== null && recordedRevision === null)
      this.#stuck.learnEvidence(target.docId, { cloudRevision: revision });
    if (revision !== null && recordedRevision !== null && revision !== recordedRevision)
      return 'cloud-change';
    if (this.#stuck.retryingSlowly(target.docId)) return null;
    const binding = this.#bindings.get(target.docId);
    if (binding === undefined || local.kind !== 'present') return null;
    const server = binding.conn.readSource();
    const base = this.#readBaseText({ workspaceId: this.#workspaceId, docId: target.docId });
    if (base !== null && server !== base && contentHash(server) !== local.digest)
      return 'cloud-change';
    return null;
  }

  #capacityGeneration(): string {
    return `${this.#capacityEpoch}:${this.#capacityReleaseCount}`;
  }

  #cloudRevisionEvidence(documentPath: string): string | null {
    return this.#serverDocRevision.get(documentPath) ?? (this.#listedCloud ? CLOUD_ABSENT : null);
  }

  async #observeLocalChange(relPath: string): Promise<{
    readonly local: RecoveryEvidence['local'];
    readonly changedAtMs: number | null;
  }> {
    try {
      const admission = await this.#admitDocument(relPath);
      if (admission.kind !== 'admitted') return { local: { kind: 'unknown' }, changedAtMs: null };
      const found = await this.#readLocal(admission.path);
      if (found === null) return { local: { kind: 'absent' }, changedAtMs: null };
      return {
        local: {
          kind: 'present',
          digest: contentHash(found.text),
          identity: found.file.fileIdentity,
          birth: this.#observedBirth(relPath, found.file),
        },
        changedAtMs: Number(BigInt(found.file.mtimeNs) / 1_000_000n),
      };
    } catch (error) {
      this.#log.debug({ relPath, err: asError(error) }, 'a stopped file could not be re-read');
      return { local: { kind: 'unknown' }, changedAtMs: null };
    }
  }

  async #observeLocal(
    relPath: string,
    evidenceRead?: EvidenceRead,
  ): Promise<RecoveryEvidence['local']> {
    try {
      const admission = await this.#admitDocument(relPath);
      if (admission.kind !== 'admitted') return { kind: 'unknown' };
      const local = await this.#readLocal(admission.path);
      if (evidenceRead !== undefined && local !== null) evidenceRead.found = local;
      return local === null
        ? { kind: 'absent' }
        : {
            kind: 'present',
            digest: contentHash(local.text),
            identity: local.file.fileIdentity,
            birth: this.#observedBirth(relPath, local.file),
          };
    } catch (error) {
      this.#log.debug({ relPath, err: asError(error) }, 'a stopped file could not be re-read');
      return { kind: 'unknown' };
    }
  }

  async #admitPublicationDescendant(
    target: OpTarget,
    origin: 'publication-save' | 'publication-recreated',
  ): Promise<void> {
    const operation = await this.#admitOriginal(target, origin);
    if (operation !== null) this.#markedThisTurn.delete(target.docId);
  }

  #namespaceRefreshNeeded(): boolean {
    return [...this.#originalOperations.values()].some(
      ({ phase }) => phase.kind === 'namespace-refresh',
    );
  }

  async #runOriginalTurn<T>(fn: () => Promise<T>): Promise<T> {
    this.#originalOperations = new Map();
    this.#cloudDiscovery = null;
    try {
      const result = await fn();
      if (this.#namespaceRefreshNeeded()) await this.#doReconcile(true);
      await this.#finishOriginals(true);
      return result;
    } catch (error) {
      const admitted = [...this.#originalOperations.values()];
      if (admitted.length === 0) throw error;
      for (const { target: original, phase } of admitted) {
        const target = phase.kind === 'ordinary' ? original : this.#targetForDocId(original.docId);
        await this.#checkpointFailure(target);
        this.#failOp(target, error, 'reconcile-doc');
      }
      throw new RecordedOriginalFailure(asError(error).message, { cause: error });
    } finally {
      this.#originalOperations = new Map();
      this.#cloudDiscovery = null;
    }
  }

  async #checkpointFailure(target: OpTarget): Promise<void> {
    const operation = this.#originalOperations.get(target.docId);
    if (
      operation !== undefined &&
      this.#custody.readRecoveryOperation(operation.receipt.operationId)?.completedAtMs === null
    )
      await this.#config.operationCheckpoint?.('after-effect-failure', operation.receipt);
  }

  async #recordOriginalFailure(
    target: OpTarget,
    error: unknown,
    site: FailureSite,
    options: FailureOptions = {},
  ): Promise<void> {
    await this.#checkpointFailure(target);
    const { content, ...rest } = options;
    this.#failOp(target, error, site, {
      ...rest,
      evidence: {
        cloudRevision: this.#cloudRevisionEvidence(target.documentPath),
        ...(content == null
          ? {}
          : { local: { kind: 'present', digest: contentHash(content), identity: null } }),
      },
    });
  }

  async #finishOriginals(final = false): Promise<void> {
    for (const [docId, { receipt, ready, phase, unconverged }] of this.#originalOperations) {
      if (this.#custody.readRecoveryOperation(receipt.operationId)?.completedAtMs != null) {
        this.#originalOperations.delete(docId);
        continue;
      }
      await ready;
      const current = this.#custody.readRecoveryOperation(receipt.operationId);
      if (current === null) throw new Error('Admitted operation lost its receipt');
      if (current.completedAtMs === null && !this.#ownsPendingPublication(receipt)) {
        let incident = this.#stuck.get(docId);
        if (incident !== null && final && phase.kind === 'ordinary' && unconverged !== true) {
          this.#clearIfSettled(docId, settledHow(receipt.origin));
          incident = this.#stuck.get(docId);
        }
        if (incident !== null) {
          if (!final) continue;
          await this.#config.operationCheckpoint?.('after-effect-failure', receipt);
          this.#markStuck(remarkOf(incident, receipt.origin));
          this.#originalOperations.delete(docId);
          continue;
        }
        await this.#config.operationCheckpoint?.('before-completion', receipt);
        this.#custody.completeOriginalOperation(receipt.operationId, 'succeeded', Date.now());
      }
      this.#originalOperations.delete(docId);
    }
  }

  #ownsPendingPublication(receipt: RecoveryOperation): boolean {
    const publicationId =
      this.#custody.readPublication(receipt)?.id ??
      this.#custody.readPublicationAbsence(receipt)?.publicationId;
    return (
      publicationId !== undefined &&
      this.#custody.originalOperationForPublication(receipt, publicationId)?.operationId ===
        receipt.operationId
    );
  }

  async #finishPublicationOriginal(key: DocKey, publicationId: string): Promise<void> {
    const receipt = this.#custody.originalOperationForPublication(key, publicationId);
    if (receipt === null) return;
    await this.#originalOperations.get(key.docId)?.ready;
    const incident = this.#stuck.get(key.docId);
    if (incident === null) {
      await this.#config.operationCheckpoint?.('before-completion', receipt);
      this.#custody.completeOriginalOperation(receipt.operationId, 'succeeded', Date.now());
    } else {
      await this.#config.operationCheckpoint?.('after-effect-failure', receipt);
      this.#markStuck({
        ...remarkOf(incident, receipt.origin),
        originalOperationId: receipt.operationId,
      });
    }
    if (this.#originalOperations.get(key.docId)?.receipt.operationId === receipt.operationId)
      this.#originalOperations.delete(key.docId);
  }

  #cloudIdentity(update: Uint8Array): string | null {
    const doc = new Y.Doc();
    try {
      Y.applyUpdate(doc, update);
      const identity: unknown = doc.getMap(LIFECYCLE_ROOT).get(LINEAGE_DOC_ID_KEY);
      return typeof identity === 'string' && identity.length > 0 ? identity : null;
    } catch (error) {
      this.#log.warn({ err: asError(error) }, 'saved Cloud identity could not be decoded');
      return null;
    } finally {
      doc.destroy();
    }
  }

  async #retireDeletionsDoneInCloud(operations: readonly ReviewOperation[]): Promise<boolean> {
    const port = this.#folderSync.reviewCloud;
    const deleted = new Map<string, string>();
    for (const op of operations) {
      if (op.kind !== 'delete' || op.lane !== 'document' || op.derived || op.sourcePath === null)
        continue;
      const pageId = this.#reviewDocumentIdentity(op.sourcePath);
      if (pageId !== null) deleted.set(op.sourcePath, pageId);
    }
    if (deleted.size === 0) return false;
    let missing: ReadonlySet<string>;
    try {
      missing = await port.missingDocuments([...deleted.values()]);
    } catch (error) {
      this.#log.warn(
        { err: asError(error) },
        'the cloud could not say which of the deleted files it already deleted; they stay in the review',
      );
      return false;
    }
    const gone = [...deleted].filter(([, pageId]) => missing.has(pageId));
    const retired: { relPath: string; pageId: string }[] = [];
    for (const [index, [relPath, pageId]] of gone.entries()) {
      let docId: string | null;
      try {
        docId = this.#retireGoneRecord(relPath);
      } catch (error) {
        if (isSafetyRefusal(error)) {
          this.#log.warn(
            { left: gone.length - index, err: asError(error) },
            'the sync records of deleted files whose pages the cloud already deleted could not be retired now; they are kept and left out of any review until a later pass retires them',
          );
          break;
        }
        this.#log.warn(
          { relPath, err: asError(error) },
          'the sync record of a deleted file whose page the cloud already deleted could not be retired and is kept',
        );
        continue;
      }
      if (docId === null) continue;
      retired.push({ relPath, pageId });
      this.#clearStuckOfGonePage(docId);
    }
    if (retired.length > 0)
      this.#log.info(
        { retired: retired.length, pages: retired.slice(0, LOGGED_GONE_PAGES) },
        'retired the sync records of deleted files whose pages the cloud already deleted',
      );
    return retired.length > 0;
  }

  #retireGoneRecord(relPath: string): string | null {
    const mapping = this.#custody.findMappingByPath(this.#workspaceId, relPath);
    if (mapping === null) return null;
    const key: DocKey = { workspaceId: this.#workspaceId, docId: mapping.docId };
    if (this.#custody.readPublication(key) !== null || this.#custody.readConflicts(key).length > 0)
      return null;
    if (!absenceConfirmed(() => lstatSync(join(this.#boundFolder, relPath)))) return null;
    const baseText = this.#readBaseText(key) ?? '';
    this.#advanceBaseline({ docId: mapping.docId, relPath }, () => {
      this.#dropBinding(mapping.docId);
      this.#custody.commitDeletion(
        key,
        { relPath, contentHash: contentHash(baseText) },
        this.#nextSeq(key),
      );
    });
    return mapping.docId;
  }

  #clearStuckOfGonePage(docId: string): void {
    this.#markedThisTurn.delete(docId);
    this.#clearIfSettled(docId, 'server');
  }

  #reviewIsTheOnlyPause(): boolean {
    const holds = this.#gate.holds();
    return (
      !this.#inputsClosed() &&
      !this.#diskFull.held &&
      this.#gate.phase !== 'applying' &&
      !this.#gate.rechecking &&
      holds.length > 0 &&
      holds.every((kind) => kind === 'bulk-review-required')
    );
  }

  #reviewStillTheOnlyPause(generation: number): boolean {
    return this.#gate.generation === generation && this.#reviewIsTheOnlyPause();
  }

  #recordHeldSaveConflictSoon(events: readonly FolderEvent[]): void {
    if (this.#reviewIsTheOnlyPause() && events.some((event) => this.#holdsSave(event.relPath)))
      this.#requestReconcile();
  }

  #holdsSave(relPath: string): boolean {
    const mapping = this.#custody.findMappingByPath(this.#workspaceId, relPath);
    return (
      mapping !== null &&
      this.#custody.readPublication({ workspaceId: this.#workspaceId, docId: mapping.docId })
        ?.phase === 'held'
    );
  }

  async #recordHeldSaveConflictsDuringReview(): Promise<void> {
    if (!this.#reviewIsTheOnlyPause()) return;
    const generation = this.#gate.generation;
    for (const { key, record } of this.#custody.listPublications(this.#workspaceId)) {
      if (!this.#reviewStillTheOnlyPause(generation)) return;
      try {
        await this.#recordHeldSaveConflict(key, record, generation);
      } catch (error) {
        this.#log.warn(
          { err: asError(error), docId: key.docId },
          'a held save could not record its conflict while the folder waits for review; the next pass tries again',
        );
      }
    }
  }

  async #recordHeldSaveConflict(
    key: DocKey,
    record: PublicationRecord,
    generation: number,
  ): Promise<void> {
    if (
      record.phase !== 'held' ||
      (record.holdReason !== 'destination-recreated' &&
        record.holdReason !== 'recovery-required') ||
      !record.publicationSucceeded ||
      record.localBytes === null ||
      this.#custody.readConflicts(key).length > 0
    )
      return;
    const mapping = this.#custody.readMapping(key);
    if (mapping === null) return;
    const accepted = this.#custody.readBase(key);
    if (accepted !== null && accepted.seq > record.seq) return;
    const documentPath = mapping.relPath;
    if (this.#conflictOpen(key.docId, documentPath)) return;
    const admission = await this.#admitDocument(record.relPath);
    if (admission.kind !== 'admitted') return;
    const local = await this.#readLocal(admission.path);
    if (local === null || equalPublicationBytes(local.bytes, record.localBytes)) return;
    const theirs = await this.#cloudChangeSince(
      key,
      documentPath,
      mapping.relPath,
      record.localBytes,
    );
    if (theirs === null || !this.#reviewStillTheOnlyPause(generation)) return;
    const active = this.#custody.readRecoveryEpisode(key);
    if (active?.lifecycle === 'exhausted') {
      const cause = await this.#rearmCause(
        { docId: key.docId, documentPath, relPath: mapping.relPath },
        active,
      );
      if (
        cause === null ||
        !this.#reviewStillTheOnlyPause(generation) ||
        this.#stuck.rearm(key.docId, cause) === null
      )
        return;
    }
    if (!this.#reviewStillTheOnlyPause(generation)) return;
    this.#holdPublication(key, {
      kind: 'held',
      publicationId: record.id,
      seq: record.seq,
      relPath: record.relPath,
      reason: record.holdReason,
      base: record.localBytes,
      local: local.bytes,
      incoming: theirs,
      retainedPath: null,
      publishedFile: null,
    });
  }

  async #clearStuckOfPagesGoneEverywhere(): Promise<void> {
    const port = this.#folderSync.reviewCloud;
    const holds = this.#gate.holds();
    if (
      this.#gate.phase === 'applying' ||
      holds.length === 0 ||
      holds.some((kind) => kind !== 'bulk-review-required')
    )
      return;
    const absent = (entry: StuckEntry): boolean =>
      absenceConfirmed(() => lstatSync(join(this.#boundFolder, entry.relPath)));
    const candidates = new Map<string, StuckEntry>();
    for (const entry of this.#stuck.all()) {
      if (!isDocStuckSubject(entry.docId) || !absent(entry)) continue;
      const pageId = this.#savedCloudIdentity({
        workspaceId: this.#workspaceId,
        docId: entry.docId,
      });
      if (pageId !== null) candidates.set(pageId, entry);
    }
    if (candidates.size === 0) return;
    let missing: ReadonlySet<string>;
    try {
      missing = await port.missingDocuments([...candidates.keys()]);
    } catch (error) {
      this.#log.warn(
        { err: asError(error) },
        'the cloud could not say whether the pages of stuck files still exist; they stay listed',
      );
      return;
    }
    const cleared: { relPath: string; pageId: string }[] = [];
    for (const [pageId, entry] of candidates) {
      if (!missing.has(pageId) || this.#stuck.get(entry.docId)?.incidentId !== entry.incidentId)
        continue;
      if (!absent(entry)) continue;
      this.#clearStuckOfGonePage(entry.docId);
      if (this.#stuck.get(entry.docId) === null) cleared.push({ relPath: entry.relPath, pageId });
    }
    if (cleared.length > 0)
      this.#log.info(
        { cleared: cleared.length, pages: cleared.slice(0, LOGGED_GONE_PAGES) },
        'cleared the stuck rows of files gone from the folder whose pages the cloud reports deleted',
      );
  }

  #reviewDocumentIdentity(relPath: string): string | null {
    const mapping = this.#custody.findMappingByPath(this.#workspaceId, relPath);
    return mapping === null
      ? null
      : this.#savedCloudIdentity({ workspaceId: this.#workspaceId, docId: mapping.docId });
  }

  #savedCloudIdentity(key: DocKey): string | null {
    const replica = this.#custody.readReplica(key);
    if (replica !== null) {
      const retained = this.#cloudIdentity(replica.updateBytes);
      if (retained !== null) return retained;
    }
    const episodeIdentity = this.#custody.latestRecoveryEpisode(key)?.evidence.cloudIdentity;
    return episodeIdentity ?? null;
  }

  async #remoteCloudIdentity(path: string): Promise<string | null> {
    const {
      client,
      projectId: brainId,
      requestId,
    } = daemonPublicApi(this.#serverUrl, this.#config.transport);
    try {
      return DocumentSchema.parse(await client.brains.documents.lookup({ brainId, path })).id;
    } catch (error) {
      if (isMissingDocument(error)) return null;
      throw publicApiFailure(error, 'Cloud identity probe', requestId);
    }
  }
}

function asError(err: unknown): Error {
  return err instanceof Error ? err : new Error(String(err));
}

function isPageSizeRefusal(err: unknown): err is PageSizeRefusal {
  return err instanceof PageTooLargeError || err instanceof CloudDocumentTooLargeError;
}

function isPageRefusal(err: unknown): err is PageRefusal {
  return isPageSizeRefusal(err) || err instanceof PageNotUtf8Error;
}

function yieldsToOpenConflict(err: unknown): boolean {
  return isPageRefusal(err) || err instanceof DocumentOpenFailedError;
}

function isRefusedContent(err: unknown): boolean {
  return isPageRefusal(err) || err instanceof CloudNameClashError;
}

function markdownStemFold(path: string): PathFold | undefined {
  const suffix = /\.mdx?$/i.exec(path)?.[0];
  return suffix === undefined ? undefined : pathFold(path.slice(0, -suffix.length));
}

function textSiblings(a: string, b: string): boolean {
  return textSiblingOfPage(a) === b || textSiblingOfPage(b) === a;
}

function replacedAcrossKinds(fromPath: string, toPath: string): boolean {
  return renameChangesKind(fromPath, toPath) && !textSiblings(fromPath, toPath);
}

function createTarget(relPath: string, documentKeyFor: (documentPath: string) => string): OpTarget {
  const documentPath = relPath;
  return { docId: documentKeyFor(documentPath), documentPath, relPath };
}

function opTarget(op: DetectedOp, documentKeyFor: (documentPath: string) => string): OpTarget {
  switch (op.kind) {
    case 'edit':
      return { docId: op.docId, documentPath: op.relPath, relPath: op.relPath };
    case 'create':
      return createTarget(op.toPath, documentKeyFor);
    case 'rename':
      return replacedAcrossKinds(op.fromPath, op.toPath)
        ? createTarget(op.toPath, documentKeyFor)
        : { docId: op.docId, documentPath: op.toPath, relPath: op.toPath };
    case 'delete':
      return { docId: op.docId, documentPath: op.fromPath, relPath: op.fromPath };
  }
}

function contentForOp(op: DetectedOp): string | null {
  switch (op.kind) {
    case 'edit':
    case 'create':
    case 'rename':
      return op.content;
    case 'delete':
      return null;
  }
}

function mintOutcome(
  entry: StuckEntry,
  mintedDocId: string,
  outcome: MintOutcome,
): ResolutionOutcome {
  if (outcome !== 'conflict') return 'applied';
  return mintedDocId === entry.docId ? 'self-conflict' : 'applied';
}

function shapeFromSides(
  stored: ConflictShape,
  cloudPresent: boolean,
  localPresent: boolean,
): ConflictShape {
  if (cloudPresent) return stored === 'modify-delete' ? 'both-modified' : stored;
  return localPresent ? 'modify-delete' : stored;
}

function oursFromDisk(row: ConflictRow, local: string | null): string {
  return local === null || (row.base !== '' && local === row.base) ? row.ours : local;
}

function conflictSnapshot(
  entry: StuckEntry,
  row: ConflictRow,
  local: string | null,
  cloud: PresentCloudRead,
): ConflictSnapshot {
  return {
    row,
    ours: oursFromDisk(row, local),
    theirs: cloud.kind === 'absent' ? '' : cloud.text,
    shape: shapeFromSides(entry.shape ?? 'both-modified', cloud.kind === 'text', local !== null),
  };
}

function storedConflictSnapshot(entry: StuckEntry, row: ConflictRow): ConflictSnapshot {
  return { row, ours: row.ours, theirs: row.theirs, shape: entry.shape ?? 'both-modified' };
}

function conflictRevision(entry: StuckEntry, snapshot: ConflictSnapshot): string {
  return contentHash(
    [
      entry.incidentId,
      snapshot.row.reason,
      snapshot.row.base,
      snapshot.ours,
      snapshot.theirs,
      snapshot.shape,
    ].join('\u0000'),
  );
}

function boundTarget(entry: BoundCloudDocument): OpTarget {
  return { docId: entry.docId, documentPath: entry.cloudPath, relPath: entry.relPath };
}

function commandFailure(err: unknown, site: FailureSite): CloudFolderCommandResult {
  const error = asError(err);
  const refused = classifyFailure(error, site).reason === 'path-refused';
  return { ok: false, reason: refused ? 'path-refused' : 'error', message: error.message };
}

function oversizeRefusal(
  relPath: string,
  refusal: PageSizeRefusal,
  consequence: string,
): CloudFolderCommandResult {
  const [limitBytes, limitName] =
    refusal instanceof PageTooLargeError
      ? [refusal.line, 'page limit']
      : [refusal.maxBytes, 'cloud document limit'];
  return {
    ok: false,
    reason: 'too-large',
    limitBytes,
    message: `'${relPath}' is larger than the ${formatFileSize(limitBytes)} ${limitName}, so ${consequence}`,
  };
}

function notBoundResult(documentPath: string): CloudFolderCommandResult {
  return {
    ok: false,
    reason: 'not-bound',
    message: `'${documentPath}' is not part of this folder.`,
  };
}

function stoppingResult(): CloudFolderCommandResult {
  return {
    ok: false,
    reason: 'error',
    message: 'Folder sync is stopping, so nothing was changed.',
  };
}

function offlineResult(): CloudFolderCommandResult {
  return {
    ok: false,
    reason: 'offline',
    message: 'The cloud is unreachable right now; try again once you are back online.',
  };
}

function observationHints(file: FileObservation): {
  fileIdentity: string;
  inode: FileId | null;
  size: number;
  mtimeMs: number;
} {
  return {
    fileIdentity: file.fileIdentity,
    inode: fileIdOfIdentity(file.fileIdentity),
    size: file.size,
    mtimeMs: statMtimeMs({ mtimeNs: BigInt(file.mtimeNs) }),
  };
}

function hintsMatch(
  mapping: DocMapping,
  hints: {
    inode: FileId | null;
    fileBirth: string | null;
    size: number | null;
    mtimeMs: number | null;
  },
): boolean {
  if (hints.inode === null || hints.size === null || hints.mtimeMs === null) return false;
  return (
    mapping.inode === hints.inode &&
    birthsAgree(hints.fileBirth, mapping.fileBirth) &&
    mapping.size === hints.size &&
    mapping.mtimeMs === hints.mtimeMs
  );
}

function foldRepairOutcomes(outcomes: readonly RepairOutcome[]): RepairOutcome {
  if (outcomes.includes('conflict')) return 'conflict';
  if (outcomes.includes('bound')) return 'bound';
  if (outcomes.includes('downloaded')) return 'downloaded';
  return 'nothing';
}

function spellingFailure(relPath: string, cause: unknown): unknown {
  return isErrno(cause, 'ELOOP') ? new ReadEscapeError(relPath, 'symlink-cycle') : cause;
}

function absentOrThrow(
  relPath: string,
  target: Exclude<DocLocation, { readonly kind: 'found' }>,
): null {
  switch (target.kind) {
    case 'absent':
      return null;
    case 'refused':
      throw new ReadEscapeError(relPath, target.refusal);
    case 'undetermined':
      throw target.cause;
  }
}

type IdentityCandidate =
  | { readonly kind: 'skip' }
  | { readonly kind: 'read'; readonly absPath: string; readonly content: string }
  | { readonly kind: 'unreadable'; readonly err: Error };

async function readIdentityCandidate(
  boundFolder: string,
  relPath: AdmittedDocumentPath,
  inodes: ReadonlySet<FileId>,
  sizes: ReadonlySet<number>,
  fs: DocReadFs,
  assertAdmitted: () => void,
): Promise<IdentityCandidate> {
  try {
    const info = await lstat(join(boundFolder, relPath), { bigint: true });
    if (!inodes.has(fileIdOf(info)) && !sizes.has(Number(info.size))) return { kind: 'skip' };
  } catch (err) {
    if (isMissingEntry(err)) return { kind: 'skip' };
    return { kind: 'unreadable', err: asError(err) };
  }
  const local = await resolveDocTarget(boundFolder, relPath, fs, assertAdmitted);
  switch (local.kind) {
    case 'found':
      return { kind: 'read', absPath: local.absPath, content: local.text };
    case 'absent':
      return { kind: 'skip' };
    case 'refused':
      return { kind: 'unreadable', err: new ReadEscapeError(relPath, local.refusal) };
    case 'undetermined':
      return { kind: 'unreadable', err: local.cause };
  }
}

function fileIdentityHint(absPath: string): FileIdentityHint {
  try {
    const { inode, fileBirth } = fileStatHints(absPath);
    return { inode, fileBirth };
  } catch {
    return { inode: null, fileBirth: null };
  }
}

function holdsSavedReplica(conn: GuardedDocConnection, replica: Uint8Array): boolean {
  try {
    return conn.containsUpdate(replica);
  } catch {
    return false;
  }
}

function replicaSource(update: Uint8Array): string | null {
  const doc = new Y.Doc();
  try {
    Y.applyUpdate(doc, update);
    return doc.getText('source').toString();
  } catch {
    return null;
  } finally {
    doc.destroy();
  }
}

function observeFileSync(absPath: string): FileObservation | null {
  try {
    const stats = lstatSync(absPath, { bigint: true });
    if (!stats.isFile()) return null;
    return {
      fileIdentity: `${stats.dev}:${stats.ino}`,
      size: Number(stats.size),
      mtimeNs: stats.mtimeNs.toString(),
      ctimeNs: stats.ctimeNs.toString(),
    };
  } catch {
    return null;
  }
}

function unlistedInParentSync(absPath: string): boolean {
  const leaf = pathFold(basename(absPath));
  try {
    return !readdirSync(dirname(absPath)).some((name) => pathFold(name) === leaf);
  } catch {
    return false;
  }
}

function sameFileObservation(left: FileObservation, right: FileObservation): boolean {
  return (
    left.fileIdentity === right.fileIdentity &&
    left.size === right.size &&
    left.mtimeNs === right.mtimeNs &&
    left.ctimeNs === right.ctimeNs
  );
}

async function accessRestored(absPath: string): Promise<boolean> {
  try {
    await access(absPath, fsConstants.R_OK | fsConstants.W_OK);
    await access(dirname(absPath), fsConstants.W_OK);
    return true;
  } catch {
    return false;
  }
}

function remarkOf(
  incident: StuckEntry,
  trigger: string,
): StuckMark & { readonly origin?: DownloadOrigin } {
  return {
    docId: incident.docId,
    relPath: incident.relPath,
    reason: incident.reason,
    owner: incident.owner,
    shape: incident.shape,
    detail: incident.detail,
    trigger,
    ...(incident.limitBytes === null ? {} : { limitBytes: incident.limitBytes }),
    ...(incident.clashesWith === null ? {} : { clashesWith: incident.clashesWith }),
    ...(incident.lastSyncedAt === undefined ? {} : { lastSyncedAt: incident.lastSyncedAt }),
    ...(incident.failedCheck === undefined ? {} : { failedCheck: incident.failedCheck }),
    ...(incident.origin === undefined ? {} : { origin: incident.origin }),
  };
}

function settledHow(origin: string): UnstuckHow {
  if (origin.startsWith('local-') || origin === 'observation') return 'local';
  if (origin.startsWith('cloud-') || origin === 'server-change' || origin === 'stranded-reconcile')
    return 'server';
  return 'retry';
}

function raisedLocally(
  episode: RecoveryEpisode,
  operationsNewestFirst: readonly RecoveryOperation[],
): string | null {
  const initiatedBy =
    episode.evidence.initiatedBy ??
    (episode.origin === 'original' ? operationsNewestFirst.at(-1)?.origin : undefined);
  if (initiatedBy === undefined) return null;
  return initiatedBy === 'batch-op' || settledHow(initiatedBy) === 'local' ? initiatedBy : null;
}

function digestOf(local: RecoveryEvidence['local']): string | null {
  if (local.kind === 'present') return local.digest;
  return local.kind === 'absent' ? (local.lastDigest ?? null) : null;
}

function isDocStuckSubject(docId: string): boolean {
  return (
    !isAssetStuckSubject(docId) && !isLocalSkipSubject(docId) && !isInboundRefusalSubject(docId)
  );
}
