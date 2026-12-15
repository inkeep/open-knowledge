export {
  type ApplyDecision,
  type ConflictReason,
  type ConflictRecord,
  decideApply,
  decideLocalPush,
  droppedOursLines,
  isSuspectEmptying,
  isSuspectLocalEmptying,
  type LocalPushDecision,
  type QuarantineStatus,
} from './apply-decision.ts';
export {
  type ApprovedBatch,
  type ApprovedBatchCapabilities,
  type ApprovedBatchOutcome,
  type ApprovedBatchRunner,
  OPERATION_VARIANTS,
  type OperationVariant,
  requiredVariants,
} from './approved-batch.ts';
export {
  type LocalCopy,
  pathFold,
  SYNC_MODES,
  type SyncMode,
  UPLOAD_END_MODES,
  type UploadEndMode,
} from './asset-model.ts';
export {
  type BindingCommandRefusalReason,
  type BindingCommandResult,
  BindingSafetyGate,
  type RootCommandExpectation,
  type RootCommandRefusalReason,
  type RootCommandResult,
} from './binding-safety/binding-safety-gate.ts';
export type {
  ConfirmGitCoverageRefusalReason,
  ConfirmGitCoverageRequest,
  ConfirmGitCoverageResult,
  GitAssociationEligibility,
  GitCoverageReport,
  GitCoverageResult,
} from './binding-safety/git-coverage-guard.ts';
export {
  type DisabledBindingCustody,
  type DisabledBindingOutcome,
  persistBindingDisabled,
  persistBindingReenabled,
  type ReenabledBindingCustody,
  type ReenabledBindingOutcome,
} from './binding-safety/retired-custody.ts';
export {
  type EffectGate,
  isSafetyRefusal,
  SAFETY_HOLD_KINDS,
  type SafetyEffectKind,
  type SafetyGrant,
  type SafetyHold,
  type SafetyHoldKind,
  type SafetyPermit,
  type SafetyPhase,
  type SafetyRefusal,
  SafetyRefusedError,
  type SafetyStatus,
} from './binding-safety/safety-model.ts';
export {
  type CliResult,
  type DaemonCliArgs,
  DaemonUsageError,
  parseDaemonArgs,
  type RunCliDeps,
  runCli,
} from './cli.ts';
export { contentHash } from './content-hash.ts';
export {
  type CollisionFsAdapter,
  type CollisionResolution,
  type CollisionServerClient,
  type CreateCollisionConfig,
  CreateCollisionResolver,
  connectionCollisionClient,
  type LocalCreate,
  type ServerDocSnapshot,
} from './create-collision.ts';
export { CustodyTooNewError } from './custody-errors.ts';
export type {
  BaseRecord,
  CommitOptions,
  ConflictRow,
  CustodyInvariantState,
  DocKey,
  DocMapping,
  DocMappingWithId,
  DocStatusRow,
  IncidentInput,
  IncidentRow,
  NoticeInput,
  NoticeRow,
  OrderedCommitStep,
  PendingOp,
  QuarantineRow,
  ReplicaRecord,
  Settlement,
  TombstoneRecord,
} from './custody-store.ts';
export {
  CustodyStore,
  type CustodyTransaction,
  syncCustodyMappingFolds,
} from './custody-store.ts';
export {
  type DeleteServerClient,
  DeleteSync,
  type DeleteSyncConfig,
  type DeleteVsEdit,
  type LocalDeleteInput,
  type LocalDeleteOutcome,
  type RemoteDeleteIntent,
  type RemoteDeleteOutcome,
  resolveDeleteVsEdit,
  serverDeleteClient,
} from './delete-sync.ts';
export {
  createDesktopAuthHeaders,
  createDesktopTransport,
  type DesktopAuthDeps,
} from './desktop-auth.ts';
export {
  classifyDiskEntry,
  type DiskEntry,
  type DiskLinkFs,
  type DiskLinkRemoval,
  type DiskLinkTargetKind,
  removeDiskLink,
  type WrittenDiskLink,
  writeDiskLink,
} from './disk-links.ts';
export {
  type BindConfig,
  bindGuardedDoc,
  DocNotFoundError,
  GuardedDocConnection,
  RESIDENT_LIMIT_REASON,
  ResidentLimitError,
} from './doc-connection.ts';
export { type ContainedFile, type ContainedOpen, openContainedFile } from './doc-target.ts';
export type {
  ConflictShape,
  DaemonEvent,
  DaemonEventListener,
  RepairOutcome,
  StuckOwner,
  StuckReason,
  UnstuckHow,
  UploadFileStatus,
  UploadPauseCause,
} from './events.ts';
export {
  CloudConflictMarkersError,
  classifyFailure,
  DEFAULT_OWNER,
  DISK_FULL,
  DocConflictError,
  FAILURE_FIXTURES,
  FAILURE_SITES,
  type FailureClassification,
  type FailureContext,
  type FailureInjector,
  type FailureSite,
  FOLDER_WIDE_FIXTURES,
  folderWideFailure,
  isAuthFailure,
  RESIDENT_LIMIT,
  STUCK_REASONS,
} from './failure-classes.ts';
export type { FileId } from './file-id.ts';
export {
  type FolderResolution,
  resolveWithinFolder,
  resolveWriteTargetWithinFolder,
  SymlinkCycleError,
  toPosix,
  WriteEscapeError,
  type WriteRefusal,
} from './folder-escape.ts';
export {
  type BrainLockHold,
  canonicalFolderLockPath,
  FolderLock,
  type FolderLockConfig,
  FolderLockedError,
  type FolderLockHolder,
  folderLockPath,
  foldersWithRecordedLocks,
  readFolderLockHolder,
} from './folder-lock.ts';
export {
  NO_REPLACE_PUBLICATION_UNSUPPORTED,
  probeContentFolderPublication,
  refusesNoReplacePublication,
  UnsupportedBrainFilesystemError,
} from './folder-publication.ts';
export {
  createFolderRouter,
  createFolderScope,
  type FolderRouterOptions,
} from './folder-scope.ts';
export { FolderSyncIdentitySlot } from './folder-sync/identity.ts';
export { prepareFolderSyncReplacement } from './folder-sync/replacement.ts';
export { createRetiredBindingRecovery } from './folder-sync/retired-recovery.ts';
export type { FolderSyncProtocolConfig } from './folder-sync/wiring.ts';
export { type FolderWalk, toolRootLinks, walkFolder } from './folder-walk.ts';
export {
  type FolderEvent,
  type FolderWatcherConfig,
  type FolderWatcherHandle,
  startFolderWatcher,
} from './folder-watcher.ts';
export {
  birthsAgree,
  bornTogether,
  fsIdentityOf,
  knownBirth,
  statKeepsBirthTimesNow,
} from './fs-identity.ts';
export {
  type BlockConflict,
  type EngineLessFileType,
  evaluateMerge,
  type KeepBothOutcome,
  mergeKeepingBoth,
  type ReconcileInput,
  type ReconcileOutcome,
} from './guarded-merge.ts';
export { createLaneRouter, type LaneRouter, nameRouter } from './lane.ts';
export {
  type BufferedLinkCustody,
  bufferedLinkCustody,
  type LinkCustody,
  type LinkProjectionDeps,
  type LinkRow,
  ownsDiskLink,
  projectLinkRows,
  recordDiskLink,
  retireUnlistedLinks,
  standsInForLink,
  trackManagedCopies,
} from './link-projection.ts';
export { createDaemonLogger, type DaemonLogger, getDaemonLogger } from './logger.ts';
export { ManagedCopyPaths } from './managed-copies.ts';
export {
  daemonFsAdapter,
  type HeldPublication,
  type MaterializationCustody,
  type MaterializeInput,
  type MaterializeResult,
  Materializer,
  type MaterializerConfig,
  type OwnedPublicationLink,
  type PublicationExchange,
  type PublicationExchangePurpose,
  type PublicationFsAdapter,
  type PublicationLinkReplace,
  type RecoveredPublication,
} from './materializer.ts';
export { type NoticeEvent, type NoticeListener, NoticeRecorder } from './notices.ts';
export {
  encodePublication,
  equalPublicationBytes,
  equalPublishedFiles,
  type FileObservation,
  PUBLICATION_OP_ID,
  PublicationFileError,
  type PublicationRecord,
  type PublishedFile,
  publicationArtifactPath,
  readPublicationFile,
} from './publication.ts';
export {
  createNativeExchange,
  type NativeExchangeAddon,
  type NativeExchangeOptions,
  type PublicationExchangeFallback,
} from './publication-exchange.ts';
export {
  createLinkReplace,
  type LinkReplaceOptions,
  type PublicationLinkFallback,
} from './publication-link-replace.ts';
export {
  type DetectConfig,
  type DetectedOp,
  detectRenames,
  type IdentityLookup,
  type PathIdentity,
} from './rename-detect.ts';
export {
  custodyLookup,
  type DiskRename,
  httpRenameClient,
  type RenamedDoc,
  type RenameFsAdapter,
  RenameGuardError,
  type RenamePathResponse,
  type RenameServerClient,
  RenameSync,
  type RenameSyncConfig,
  type ServerRename,
  serverDocName,
} from './rename-sync.ts';
export type {
  ReviewCommandRefusal,
  ReviewCommandResult,
  ReviewEventSummary,
  ReviewExpectation,
  ReviewFreshness,
  ReviewKeepPausedResult,
  ReviewPageRequest,
  ReviewPageResult,
  ReviewRefusalReason,
  ReviewRevisionExpectation,
  ReviewStaleness,
  ReviewStatusResult,
  ReviewSummary,
  SettlingDetail,
} from './review-commands.ts';
export {
  type RunDaemonConfig,
  type RunningDaemon,
  runDaemon,
} from './run-daemon.ts';
export {
  IMPORT_STAMP_FILE,
  type ImportedAssetSeed,
  type ImportedDocumentSeed,
  type ImportStamp,
  parseImportStamp,
  readImportStamp,
  type SeedImportedBindingInput,
  type SeedImportedBindingResult,
  type SeedLaneReport,
  type SeedSkip,
  type SeedSkipReason,
  type StrandedFileSeed,
  seedImportedBinding,
} from './seed-imported-binding.ts';
export type { CloudSnapshotSource } from './settled-plan.ts';
export { guardDocMutations, SourceOnlyViolationError } from './source-only-guard.ts';
export { bindingStateDir, defaultDaemonStateRoot } from './state-dir.ts';
export {
  DEFAULT_RETRY_BACKOFF_MS,
  RETRY_ESCALATION_ATTEMPTS,
  RETRY_ESCALATION_MS,
  RETRY_MAX_PER_TICK,
  type RetryEscalation,
  type StuckEntry,
  type StuckMark,
  StuckRegistry,
  type StuckRegistryConfig,
} from './stuck-registry.ts';
export type {
  SymlinkCustody,
  SymlinkCustodyRecord,
  SymlinkDiskForm,
  SymlinkDiskType,
} from './symlink-custody.ts';
export {
  DEFAULT_INVENTORY_INTERVAL_MS,
  DEFAULT_LIVE_RECONCILE_INTERVAL_MS,
  DEFAULT_RECONCILE_INTERVAL_MS,
  type DrainCheckResult,
  type EndUploadsResult,
  FOLDER_MISSING,
  INVENTORY_MAX_READS_PER_TICK,
  type InheritStatusesResult,
  type LinkLease,
  type LinkLeaseResult,
  type LinkRemoval,
  type LocalCopiesResult,
  type LocalCopyResult,
  type OweEndsResult,
  type RemoveLinksResult,
  type ServerDeltaBoundEntry,
  type StartNowResult,
  type StatusInheritance,
  SyncCoordinator,
  type SyncCoordinatorConfig,
  type UploadNowHandoff,
  type UploadNowResult,
} from './sync-coordinator.ts';
export { initDaemonTelemetry, shutdownDaemonTelemetry } from './telemetry.ts';
export {
  createAuthenticatedTransport,
  DaemonAuthenticationError,
  type DaemonTransport,
  type ReadAuthHeaders,
} from './transport.ts';
export { Trash, type TrashConfig, type TrashFsAdapter, trashStamp } from './trash.ts';
export {
  BACKUP_DIRECTORY_NAME,
  BackupRefusedError,
  fileDigest,
  keepVerifiedBackup,
} from './verified-backup.ts';
