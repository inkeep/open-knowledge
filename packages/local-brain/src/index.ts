export { FolderLockedError } from '@inkeep/openknowledge-daemon';
export { diskBackedCatalogAssetStore } from './asset-store.ts';
export {
  type BrainDirectoryComparison,
  type BrainDirectoryIdentity,
  compareBrainDirectories,
  readBrainDirectoryIdentity,
} from './brain-directory-identity.ts';
export { assertOpenKnowledgeBrain } from './brain-marker.ts';
export {
  aliasBase,
  aliasClaimOwner,
  type ChangeLocalAliasOptions,
  changeLocalAlias,
  type ImportedBrainMetadata,
  LOCAL_BRAIN_SCOPE,
  type LocalAliasChange,
  LocalAliasesBusyError,
  readImportedMetadata,
  recordImportedBrain,
} from './brain-metadata.ts';
export type {
  LocalBrainRemovalFailurePiece,
  LocalBrainRemovalPiece,
  RetainedBrainState,
} from './brain-removal-inventory.ts';
export {
  type CloudImportPlan,
  type DocumentPreflight,
  liveDocuments,
  NO_CLOUD_EXCLUSIONS,
  planCloudImport,
  preflightDocuments,
  type ReplayedDocument,
} from './cloud-database.ts';
export {
  type CloudConversionExport,
  type CloudExportSeed,
  type ExportLocalBrainOptions,
  exportLocalBrainForCloud,
} from './cloud-export.ts';
export {
  type CloudConversionCounts,
  type CloudConversionInventory,
  type InventoryLocalBrainOptions,
  inventoryLocalBrainForCloud,
  LocalBrainHeldByOpenError,
  NotLocalBrainError,
} from './cloud-inventory.ts';
export {
  type OwnerLocalIds,
  principalFileClaimable,
  readOwnerLocalIdsForCloud,
} from './cloud-owner.ts';
export {
  type CloudConversionSettings,
  type CloudExportAttachment,
  chosenBrainSettings,
  type FolderScan,
  pathSample,
  scanFolderForCloud,
  staysLocalItem,
} from './cloud-scan.ts';
export { notConnectedBySeed } from './cloud-waiting.ts';
export { ConvergedBrainUnreadableError } from './converge.ts';
export {
  type BrainConversion,
  type BrainConversionDatabaseAccess,
  type BrainConversionLocation,
  type BrainConversionRecord,
  type BrainConversionState,
  type BrainConversionStatus,
  type BrainConversionTarget,
  BrainConvertedError,
  clearBrainConversion,
  conversionRecordPath,
  isConversionOf,
  type MarkBrainConversionOptions,
  markBrainConverted,
  markBrainConverting,
  readBrainConversion,
} from './conversion.ts';
export { recordedBrainConversion } from './conversion-read.ts';
export {
  type BackfillLocalBrainsOptions,
  type BackfillLocalBrainsResult,
  backfillLocalBrainMetadata,
  type CheckedImport,
  type CheckedLocalBrain,
  checkLocalBrainFolder,
  type DiscoverLocalBrainsOptions,
  discoverLocalBrains,
  type FolderOwnerLookup,
  folderHostServing,
  type ImportedLocalBrain,
  type ListLocalBrainRecordsOptions,
  type LocalBrainEntry,
  type LocalBrainEntryOptions,
  type LocalBrainFolderCheck,
  type LocalBrainLookup,
  type LocalBrainNameCandidate,
  type LocalBrainRecord,
  listLocalBrainRecords,
  localBrainCheck,
  localBrainEntry,
  localBrainNameCandidates,
  localBrainsRoot,
  lookupFolderOwner,
  lookupLocalBrain,
  type RecordedLocalBrain,
  type UnavailableLocalBrain,
} from './discovery.ts';
export {
  DOCUMENT_NOTICE_ACTOR,
  documentNoticeWorkspace,
  HOST_DOCUMENT_NOTICE_REASON,
  type HostDocumentEvent,
  type HostDocumentTarget,
  KEPT_VERSION_NOTICE_REASON,
  type KeptVersionNoticeState,
  recordHostDocumentNotice,
  resolveHostDocumentNotice,
  resolveKeptVersionNotice,
  settleKeptVersionNotice,
} from './document-notices.ts';
export {
  type LocalEmbeds,
  type LocalFileDecision,
  type LocalFileProposal,
  reconcileLocalFile,
} from './file-intake.ts';
export {
  LocalFileSync,
  LocalFileSyncClosedError,
  type LocalFileSyncOptions,
  type LocalFileSyncPass,
  type LocalFileSyncStartOptions,
  type LocalNamespaceChange,
  passHolds,
  replacedFolderPaths,
  unwrittenPaths,
} from './file-sync.ts';
export {
  type DatabaseInspectionFailure,
  type FolderDatabase,
  type FolderDatabases,
  findFolderDatabases,
  type UninspectableDatabase,
} from './folder-databases.ts';
export type { FolderHold } from './folder-projector.ts';
export {
  type BranchLockState,
  type BranchSwitchExpectation,
  type BranchSwitchResult,
  describeGitFence,
  gitFenceClearsByItself,
} from './git-fence.ts';
export {
  BrainFolderCopyError,
  BrainOpenElsewhereError,
  ImportCheckError,
  type ImportCheckFailure,
  LocalBrainImport,
  type LocalImportOptions,
  type LocalImportPhase,
  type LocalImportProgress,
  type LocalImportProgressListener,
} from './import.ts';
export { createImportProgressFile, type ImportProgressFile } from './import-progress-file.ts';
export {
  type BrainFolderGone,
  BrainFolderGoneError,
  fileSignature,
} from './inventory.ts';
export { ignoreLocalStateDir } from './local-dir-ignore.ts';
export { NewerBrainLocatorError, UnsafeBrainMetadataError } from './locator.ts';
export {
  BrainDatabaseMissingError,
  type OpenLocalBrain,
  type OpenLocalBrainOptions,
  openLocalBrain,
} from './open.ts';
export {
  type OsTrash,
  type OsTrashOutcome,
  osTrashUsing,
  PLATFORM_OS_TRASH,
  systemOsTrash,
} from './os-trash.ts';
export { LocalProjector, type LocalProjectorOptions, type ProjectionPass } from './projector.ts';
export {
  LOCAL_BRAIN_CONTRACT,
  type LocalRuntimeProbeOptions,
  probeLocalRuntime,
} from './readiness.ts';
export {
  type LocalBrainRemoval,
  type RemoveLocalBrainOptions,
  removeLocalBrain,
} from './remove-local-brain.ts';
export {
  type LocalBrainRuntime,
  type LocalBrainRuntimeOptions,
  type LocalBranchSwitch,
  openLocalBrainRuntime,
} from './runtime.ts';
export { folderStateRoot } from './state-root.ts';
export { type LocalBrainsFolderMove, moveLocalBrainsFolder } from './store-folder.ts';
export { refreshBrainSummary } from './write-brain-summary.ts';
