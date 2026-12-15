import { type Document, IncomingMessage, MessageType } from '@hocuspocus/server';
import {
  CLIENT_RUNTIME_VERSION_FALLBACK,
  type DerivedViewChannel,
  DOCUMENT_OPEN_BYTE_LIMIT,
  documentSourceBytes,
  isDocumentOverOpenByteLimit,
  type ServerInfoBrainCapabilities,
} from '@inkeep/openknowledge-core';
import { CONNECTION_TYPE_HEADER } from '@inkeep/openknowledge-core/client-version';
import {
  CLOUD_AUTH_ERROR,
  COLLABORATION_REJECTION,
  declaredCloudAppVersion,
} from '@inkeep/openknowledge-core/cloud-request-headers';
import type { CollabLivenessMode } from '@inkeep/openknowledge-core/collaboration-liveness';
import {
  FRAGMENT_FORMAT_VERSION,
  fragmentFormatNotice,
} from '@inkeep/openknowledge-core/protocol-version';
import { LOCAL_BRAIN_ALIAS } from '@inkeep/openknowledge-core/public-api-values';
import { isSameResourceId } from '@inkeep/openknowledge-core/resource-ids';
import type { BrainOpenPhase, KnownFolderSync } from '@inkeep/openknowledge-core/schemas/cc1';
import type * as Y from 'yjs';
import { AgentPresenceBroadcaster } from './agent-presence.ts';
import { AgentSessionManager } from './agent-sessions.ts';
import type { AgentWriteDisk } from './agent-write-disk.ts';
import {
  HocuspocusAuthCancellation,
  HocuspocusAuthRejection,
  parseHocuspocusAuthToken,
} from './auth-token-schema.ts';
import { createAwarenessOwnershipExtension } from './awareness-ownership.ts';
import { createAwarenessUpkeep } from './awareness-upkeep.ts';
import {
  EXEC_QUEUE_BOUND,
  EXEC_QUEUE_MAX_WAIT_MS,
  type ExecCallDeps,
  type ExecCallRequest,
  ExecQueue,
  type RemoteShell,
  runExecCall,
} from './bash/exec-call.ts';
import { type BrainPermissionAccess, withBrainActionScope } from './brain-action-authority.ts';
import { documentNameKeys } from './brain-admission.ts';
import { type BrainApplication, createBrainApplication } from './brain-application.ts';
import type { BrainAssetInventory } from './brain-asset-inventory.ts';
import {
  type BrainCollaborationOptions,
  createBrainCollaboration,
  DocumentOpenFailedError,
} from './brain-collaboration.ts';
import { linkedPath, storedDocName } from './brain-document-name.ts';
import { createBrainHttp, servedApiRoutes } from './brain-http.ts';
import {
  brainResidentUnload,
  closeBrainDocuments,
  closeUnboundResidents,
  type ResidentClosing,
} from './brain-lifecycle.ts';
import { BrainOpenRefusal } from './brain-open-refusal.ts';
import type { ImportedFileUpload, ImportedRequestAnswer } from './brain-pages/index.ts';
import { type BrainLocalTrash, restoreLinkRefusal } from './brain-trash.ts';
import {
  BrainWorkBudget,
  type BrainWorkBudgetOptions,
  DEFAULT_BRAIN_WORK_BUDGET,
} from './brain-work-budget.ts';
import { createDeriveLossReporter } from './bridge-loss-detector.ts';
import {
  type CatalogLocalTargetsSource,
  createCatalogLocalTargets,
} from './catalog-local-targets.ts';
import { catalogTrashRetentionDays } from './catalog-trash.ts';
import {
  CC1Broadcaster,
  directoryScopeOf,
  isReservedForUserTree,
  isStoredFileSessionDoc,
  isSystemDoc,
  SYSTEM_DOC_NAME,
} from './cc1-broadcast.ts';
import { runAppVersionFloorGuard, runClientFormatGuard } from './client-format-guard.ts';
import {
  admitDeferredFrameBeforeLocks,
  type FrameSegmentRefusalCause,
} from './collaboration-admission.ts';
import { createCollaborationSizeGuard } from './collaboration-size-guard.ts';
import {
  type ConditionalDocumentsRequest,
  type ConditionalDocumentsResult,
  type OwnedConditionalDocuments,
  withConditionalDocuments,
} from './conditional-documents.ts';
import { createDocLineageFrameGuard, runDocLineageGuard } from './doc-lineage-guard.ts';
import {
  type AdmissionOwner,
  type BridgeSettlementState,
  DocumentAdmission,
  type DocumentAdmissionOptions,
  RebuildBusyError,
  StaleDocumentLoadError,
} from './document-admission.ts';
import { runDocumentIdClaimGuard } from './document-id-claim-guard.ts';
import {
  createDocumentItemReader,
  createDocumentItemsByIdReader,
  type DocumentItemReaderOptions,
  pageExistsIn,
} from './document-listing.ts';
import { createDocumentSaveNotices } from './document-save-notices.ts';
import { type PageOverTextSibling, placePageOverTextSibling } from './document-to-stored-file.ts';
import {
  createListingRevisionReader,
  type FileItemOptions,
  type ReadListingRevision,
} from './file-listing.ts';
import {
  createFolderSyncAdmission,
  type FolderSyncConnectionEvidence,
  type FolderSyncEnforcement,
  observeFolderSyncRevocations,
} from './folder-sync/admission.ts';
import { type FolderSyncExecution, NO_FOLDER_SYNC_EXECUTION } from './folder-sync/execution.ts';
import type { FolderSyncAssetUploads } from './folder-sync/operations.ts';
import { createRuntimeFolderSyncService } from './folder-sync/runtime-host.ts';
import { createFolderSyncSocketAdmission } from './folder-sync/socket-admission.ts';
import { forceUnloadCurrentDocument, isForcedUnload } from './forced-unload.ts';
import {
  type HostOwnedDocuments,
  ownedByHost,
  routeHostOwnedDocuments,
} from './host-owned-documents.ts';
import { answerUndispatchedPublicApi, brainPublicApiBoundary } from './http/brain-http-boundary.ts';
import {
  type ConnectionPrincipal,
  type PrincipalResolver,
  principalDisplayName,
  type RequestPrincipalBindings,
  type ResolvedPrincipalResolution,
  serverStampsPresence,
} from './identity/principal-resolver.ts';
import { resolveActor, SYSTEM_ACTOR, type WriterActor } from './identity/resolve-actor.ts';
import type { AdmitPageOrigin } from './ingress-policy.ts';
import { LINK_VIEW_CHANNELS } from './link-graph-reads.ts';
import { refusingLinkedLoads } from './linked-load-refusal.ts';
import type { LossCaptureSink } from './loss-capture-model.ts';
import type { ForwardedCreator } from './mcp/brain/generated/binding/types.ts';
import { brainRuntimeExecDeps } from './mcp/brain/handler.ts';
import { mdManager, schema } from './md-manager.ts';
import {
  incrementAuthDocDeleted,
  incrementAuthLinkRedirect,
  incrementAuthRenameRedirect,
} from './metrics.ts';
import type { WriteAdmission } from './mutation-gate.ts';
import { pageOpenLimitProtocol } from './page-open-limit-protocol.ts';
import type { ParseEquivalenceMemo } from './parse-equivalence-memo.ts';
import {
  type AuthenticatedAwarenessIdentity,
  stampHumanAwarenessStates,
} from './presence-awareness.ts';
import type {
  BrainAccessDecisionRead,
  BrainAuthorizationOptions,
  BrainPublicAuthorizer,
} from './public-api/brain-authorization.ts';
import {
  type BrainFamiliesHost,
  type BrainFamiliesSource,
  createBrainPublicApiFamilies,
} from './public-api/brain-families.ts';
import type { BrainIdOptions } from './public-api/brain-id.ts';
import { brainServerOf } from './public-api/brain-server.ts';
import type { BrainSettingsFamilyContext, BrainSettingsHost } from './public-api/brain-settings.ts';
import type { BrainCallSemanticsOptions, BrainFamilyOptions } from './public-api/family.ts';
import { publicApiRouteNotFound } from './public-api/handler.ts';
import {
  type BrainPublicApiFamilies,
  brainPublicApiFamilies,
  brainPublicApiFamilyOf,
} from './public-api/host.ts';
import { publicBrainActions } from './public-brain-actions.ts';
import { type ReleaseHeldEdits, settleReceivedEditsOf } from './received-edits.ts';
import { RecentlyRemovedDocs } from './recently-removed-docs.ts';
import {
  createReleasedDocumentGrace,
  type ReleasedDocumentGraceOptions,
} from './released-document-grace.ts';
import { runRemovalRedirectGuard } from './removal-redirect-guard.ts';
import {
  bindResidentDocuments,
  refusingStaleResidentFrames,
  residentAdmission,
  settlingRefusedDirectLoads,
} from './resident-binding.ts';
import { createResidentEmbedRefresh } from './resident-embed-refresh.ts';
import {
  createResidentHeapMeter,
  grownResidentHeapBytes,
  loadingHeapBytes,
  UNLOADED_RESIDENT_HEAP_BYTES,
} from './resident-heap-estimate.ts';
import {
  residentHolderIdentity,
  residentHolderRole,
  residentHolderSnapshot,
} from './resident-holder-diagnostics.ts';
import {
  QuarantinedPageOpenError,
  ResidentLimitError,
  ResidentPageSizeLimitError,
  ResidentSlots,
} from './resident-limit.ts';
import { createResidentRetirementOwner, recordResidentUnloadCause } from './resident-retirement.ts';
import { getLogger } from './runtime-logger.ts';
import {
  bridgeConverges,
  createServerObserverExtension,
  readBridgeAttachment,
  reattachBridgeObservers,
} from './server-observer-extension.ts';
import { clearObservedBridgeFailure, readObservedBridgeState } from './server-observers.ts';
import type { SearchService } from './services/search.ts';
import type { RenameCandidateBudget } from './services/store-rename-references.ts';
import type { WebsiteSkillTransport } from './skills-marketplace/acquire.ts';
import {
  convertRecordedSkillCopies,
  createSkillCopySync,
  type RecordedSkillCopy,
  type SkillCopyConversionDeps,
  type SkillCopySync,
} from './skills-served/copy-sync.ts';
import type { LocalSkillImports } from './skills-served/local-skill-sources.ts';
import { createSkillBaselineRecorder, readSkillBaseline } from './skills-served/skill-baselines.ts';
import { storedSkillProvenanceHost } from './skills-served/stored-skill-provenance.ts';
import type { StudioSkillProvenanceHost } from './skills-served/studio-provenance.ts';
import {
  type LocalSkillHost,
  type StudioSkillHost,
  studioSkillStores,
} from './skills-served/studio-store.ts';
import { isAdmissibleDocumentName } from './storage/admit-doc-name.ts';
import { parseDocId } from './storage/doc-id.ts';
import {
  createPagesOnFirstEdit,
  type FirstEdit,
  type FirstEditCreateResult,
  firstEditViewContext,
  isPageDocumentName,
  reservedPageNameRefusal,
} from './storage/first-edit-pages.ts';
import {
  type CatalogTrash,
  type CollaborationPersistence,
  type DocDeleteEntry,
  type DocLifetime,
  markResidentRemoved,
  QuarantinedDocumentError,
  type RebuildRefusalReason,
  type RenameCandidateReader,
  type ResidentRemoval,
  type StorageProviders,
} from './storage/providers.ts';
import { type StoredFileCaller, type StoredFileWrite, writeStoredFile } from './stored-files.ts';
import { createStoredLinkGraph, type StoredLinkSource } from './stored-link-graph.ts';
import { setActiveSpanAttributes } from './telemetry-api.ts';
import { createWriteAdvisoryGate } from './write-advisory-gate.ts';

// STOP: the re-exports below are the Cloudflare Worker's import surface, alongside `storage-runtime.ts`. A re-export whose module graph reaches `node:fs`, `child_process` or `worker_threads` breaks the Worker bundle, and its build guard fails on it.
export type {
  AgentWriteDisk,
  AgentWriteIntake,
  AgentWriteSettle,
  AgentWriteTakeIn,
} from './agent-write-disk.ts';
export { normalizeSummary } from './agent-write-summary.ts';
export { decideRangeRequest, planAssetServe } from './asset-serve-plan.ts';
export { serveAssetResponse } from './asset-serve-web.ts';
export { HocuspocusAuthRejection } from './auth-token-schema.ts';
export { problem } from './brain-http.ts';
export {
  brainNotInSync,
  FolderHeldByGitError,
  operationProblem,
} from './brain-operation-error.ts';
export {
  existingPage,
  type ImportedFileUpload,
  importUploadedDocument,
} from './brain-pages/import.ts';
export { caseClashTitle } from './case-clash-refusal.ts';
export { directoryScopeOf } from './cc1-broadcast.ts';
export { pairedStagedWritePublisher } from './committed-publication.ts';
export { createDocExtensions, type DocExtensions } from './doc-extensions.ts';
export {
  boundFolderEvidence,
  type FolderSyncAdmission,
  type FolderSyncAdmittedEvidence,
  type FolderSyncConnectionEvidence,
  type FolderSyncConnectionRecord,
  type FolderSyncCredential,
  type FolderSyncEnforcement,
  type FolderSyncRestoration,
  isFolderSyncConnectionRecord,
  parseFolderSyncEnforcement,
} from './folder-sync/admission.ts';
export {
  ALL_FOLDER_SYNC_EXECUTION,
  CATALOG_FOLDER_SYNC_EXECUTION,
  DOCUMENT_FOLDER_SYNC_EXECUTION,
} from './folder-sync/execution.ts';
export type {
  FolderSyncAssetPublication,
  FolderSyncAssetPublished,
  FolderSyncAssetUploads,
  FolderSyncStagedObject,
  FolderSyncStagedUpload,
  FolderSyncUploadReference,
} from './folder-sync/operations.ts';
export { folderSyncRefusalError, folderSyncRefusalProblem } from './folder-sync/refusal.ts';
export {
  type FolderSyncUploadStagingRefusal,
  type FolderSyncUploadStagingRequest,
  type FolderSyncUploadStagingTarget,
  resolveFolderSyncUploadTarget,
} from './folder-sync/upload-association.ts';
export { STORED_TEXT_FILE_MIGRATION_SESSION } from './own-entry-sessions.ts';
export {
  createParseEquivalenceMemo,
  PARSE_EQUIVALENCE_VERDICT_KEY_PREFIX,
  type ParseEquivalenceMemo,
  type ParseEquivalenceVerdictStore,
} from './parse-equivalence-memo.ts';
export {
  createResidentHeapMeter,
  loadingHeapBytes,
  type ResidentHeapEstimate,
  UNLOADED_RESIDENT_HEAP_BYTES,
} from './resident-heap-estimate.ts';
export { RESIDENT_LIMIT_REJECTION_REASON, ResidentLimitError } from './resident-limit.ts';
export {
  type BridgeAttachCheck,
  type BridgeParseEquivalence,
  readBridgeAttachCheck,
  readBridgeParseEquivalence,
} from './server-observer-extension.ts';
export {
  type AssetDisposition,
  assetContentTypeForPath,
  classifyAssetDisposition,
} from './services/asset-classification.ts';
export { pageInScope } from './storage/first-edit-pages.ts';
export {
  failedStoredTextFileMigrationAssetIds,
  type HeldStoredFileConflictCopy,
  type HeldStoredFileEdit,
  type HeldStoredFileEdits,
  InvalidStoredTextFileMigrationMarkerError,
  type MigrationMarkers,
  migrateStoredSkillTextFilesToDocuments,
  migrateStoredTextFilesToDocuments,
  STORED_SKILL_TEXT_FILE_MIGRATION_FAILURES,
  STORED_SKILL_TEXT_FILE_MIGRATION_MARKER,
  STORED_TEXT_FILE_MIGRATION_FAILURES,
  STORED_TEXT_FILE_MIGRATION_MARKER,
  type StoredTextFileMigrationCounts,
  type StoredTextFileMigrationRun,
} from './stored-text-file-migration.ts';

import type { UploadLimits } from '@inkeep/openknowledge-core/uploads';
import type { DocExtensions } from './doc-extensions.ts';
import type { DocumentEditIdempotency } from './public-api/document-edits.ts';
import { createKeyedChanges, type KeyedChangeLedger } from './public-api/keyed-changes.ts';
import type { ContentPathAdmission } from './server-content-policy.ts';
import { HOSTED_READ_ONLY_SKILL_NAMES, INTERNAL_BUNDLE_SKILL_NAMES } from './skill-bundles.ts';
import type { SymlinkFinder } from './symlinked-path-refusal.ts';
import type { LocalWriteTargets } from './write-advisory-links.ts';

export type { HostOwnedDocuments } from './host-owned-documents.ts';
export type { SearchService } from './services/search.ts';
export type { RecordedSkillCopy, SkillCopySync } from './skills-served/copy-sync.ts';

export const BRAIN_AGENT_SESSION_IDLE_RELEASE_MS = 120_000;
export const BRAIN_DOCUMENT_DRAIN_TIMEOUT_MS = 5_000;
export const BRAIN_SHUTDOWN_TIMEOUT_MS = 8_000;

interface LoadAttempt {
  admitted: boolean;
  loadingBytes: number | undefined;
}

const CONNECTION_PRINCIPAL = Symbol('connection-principal');

export function connectionAuthenticatedCaller(context: unknown): ConnectionPrincipal['caller'] {
  return (context as ConnectionContext | undefined)?.[CONNECTION_PRINCIPAL]?.caller;
}

export function fileConnectionAdmission(context: unknown): (() => Promise<boolean>) | undefined {
  const principal = (context as ConnectionContext | undefined)?.[CONNECTION_PRINCIPAL];
  return principal?.documentId === undefined ? undefined : () => principal.admit();
}

const CONNECTION_LIFECYCLE = Symbol('connection-lifecycle');

class SupersededResidentUnload extends Error {
  constructor() {
    super('');
    this.name = 'SupersededResidentUnload';
  }
}

class DeferredResidentUnload extends Error {
  constructor() {
    super('');
    this.name = 'DeferredResidentUnload';
  }
}

function bridgeSettlementOf(document: Y.Doc): BridgeSettlementState {
  const attachment = readBridgeAttachment(document);
  if (attachment === 'not-applicable') return 'not-applicable';
  if (attachment !== 'attached') return 'attaching';
  return readObservedBridgeState(document) ?? 'attaching';
}

type ResidentPressureState = ReturnType<ResidentSlots['snapshot']> & {
  loaded_documents: number;
  loading_documents: number;
  total_connections: number;
  websocket_documents: number;
  grace_documents: number;
  agent_sessions: number;
  protected_agent_sessions: number;
  persisting_documents: number;
  folder_sync_only_documents: number;
  folder_sync_only_heap_bytes: number;
};

export interface ResidentPressure {
  operation: 'document-load' | 'agent-write' | 'version-restore' | 'live-growth';
  outcome: 'admitted' | 'refused' | 'error';
  phase: 'none' | 'grace' | 'idle-agents';
  duration_ms: number;
  before: ResidentPressureState;
  after: ResidentPressureState;
  request?: ReturnType<typeof residentHolderIdentity>;
  holders?: ReturnType<typeof residentHolderSnapshot>;
}

export interface BrainConnectionOptions {
  readonly hibernatable?: boolean;
  readonly folderSync?: FolderSyncConnectionEvidence;
}

const LINK_VIEW_CHANNEL_SET: ReadonlySet<DerivedViewChannel> = new Set(LINK_VIEW_CHANNELS);

const PRESENCE_STAMP = Symbol('presence-stamp');

interface ConnectionContext {
  readonly [CONNECTION_PRINCIPAL]?: ConnectionPrincipal;
  readonly [CONNECTION_LIFECYCLE]?: BrainConnectionOptions;
  readonly [PRESENCE_STAMP]?: AuthenticatedAwarenessIdentity;
}

function connectionLifecycle(context: unknown): BrainConnectionOptions {
  return (context as ConnectionContext | undefined)?.[CONNECTION_LIFECYCLE] ?? {};
}

export interface BrainConnection {
  handleMessage(data: Uint8Array): void;
  handleClose(): void;
}

export interface BrainRuntimeOptions {
  readonly docExtensions: DocExtensions;
  readonly projectId?: string;
  readonly acceptLocalAlias?: boolean;
  readonly searchService?: SearchService;
  readonly brainSettings?: BrainSettingsHost<BrainSettingsFamilyContext>;
  readonly storage: Omit<StorageProviders, 'assetStore'>;
  readonly assetStore?: StorageProviders['assetStore'];
  readonly writeSkillAsset?: StudioSkillHost['writeSkillAsset'];
  readonly settleProjection?: StudioSkillHost['settleProjection'];
  readonly skillAssetReads?: Pick<StorageProviders['assetStore'], 'get'>;
  readonly recordSkillBaseline?: StudioSkillHost['recordSkillBaseline'];
  readonly storesFiles?: boolean;
  readonly failedStoredTextFileConversions?: () => ReadonlySet<string>;
  readonly uploadFile?: ImportedFileUpload;
  readonly answerUploadRequest?: ImportedRequestAnswer;
  readonly principalResolver: PrincipalResolver;
  readonly keyedChangeLedger?: KeyedChangeLedger;
  readonly documentEditIdempotency?: DocumentEditIdempotency;
  readonly serverInstanceId: string;
  readonly listingEpoch?: string;
  readonly assetDownloadLinks?: FileItemOptions['downloadLinks'];
  readonly origin?: string;
  readonly isOriginAllowed?: (origin: string, host: string | undefined) => boolean;
  readonly admitApiOrigin?: AdmitPageOrigin;
  readonly maxResidentDocuments: number;
  readonly shutdownTimeoutMs?: number;
  readonly collaborationTiming?: Pick<BrainCollaborationOptions, 'debounce' | 'maxDebounce'>;
  readonly maxResidentHeapBytes?: number;
  readonly localPageEditingLine?: boolean;
  readonly renamedOnDiskTo?: (name: string) => string | undefined;
  readonly onResidentPressure?: (event: ResidentPressure) => void;
  readonly onLinkedLoadRefused?: () => void;
  readonly releasedDocumentGrace?: Pick<ReleasedDocumentGraceOptions, 'graceMs' | 'maxHeld'>;
  readonly maxDocBytes?: number;
  readonly linkCandidateCap?: number;
  readonly renameCandidateBudget?: RenameCandidateBudget;
  readonly renameCandidateReader?: RenameCandidateReader;
  readonly agentSessionOptions?: ConstructorParameters<typeof AgentSessionManager>[1];
  readonly runtimeVersion?: string;
  readonly versionFloor?: string | null;
  readonly fragmentFormat?: number;
  readonly collabClients?: () => number;
  readonly currentBranch?: () => string | undefined;
  readonly projectOpen?: () => BrainOpenPhase | undefined;
  readonly folderSyncState?: () => KnownFolderSync | undefined;
  readonly legacyConflictRecords?: boolean;
  readonly unmatchedApi?: (method: string, path: string) => Response | undefined;
  readonly rebuildBackup?: string;
  readonly setAsideBrainDatabase?: string;
  readonly earlierBrainDatabases?: readonly string[];
  readonly brainCapabilities?: ServerInfoBrainCapabilities;
  readonly publicApiSemantics?: BrainCallSemanticsOptions['semantics'];
  readonly onAbandonedPublicApiWork?: BrainFamilyOptions['onAbandoned'];
  readonly assetSurface?: {
    readonly upload: boolean;
    readonly uploadLimits?: UploadLimits;
  };
  readonly execQueueBound?: number;
  readonly writeAdmission?: WriteAdmission;
  readonly readsAwaitOpen?: ExecCallDeps['readsAwaitOpen'];
  readonly remoteShell?: RemoteShell;
  readonly agentWorkBudget?: BrainWorkBudgetOptions;
  readonly fetch?: typeof fetch;
  readonly websiteTransport: WebsiteSkillTransport;
  readonly localSkillImports?: LocalSkillImports;
  readonly storageWriteSequence?: () => number;
  readonly awarenessUpkeep?: 'interval' | 'on-demand';
  readonly agentPresenceEvictionMs?: number;
  readonly onDocumentsDeleted?: (deleted: readonly DocDeleteEntry[]) => Promise<void>;
  readonly writeTargets?: LocalWriteTargets;
  readonly findSymlink?: SymlinkFinder;
  readonly admitContentPath?: ContentPathAdmission;
  readonly assetInventory?: BrainAssetInventory;
  readonly storedLinkSource?: StoredLinkSource;
  readonly recordAgentEffects?: boolean;
  readonly servesUnstampedBuiltinSkill?: boolean;
  readonly agentThreads?: boolean;
  readonly servesComments?: boolean;
  readonly serverSkillMoves?: boolean;
  readonly singleFilePreview?: boolean;
  readonly collaborationKeepAlive?: CollabLivenessMode;
  readonly localTrash?: BrainLocalTrash;
  readonly folderSyncExecution?: FolderSyncExecution;
  readonly folderSyncAssets?: FolderSyncAssetUploads;
  readonly folderSyncEnforcement?: FolderSyncEnforcement;
  readonly folderSyncClients?: ReadonlySet<string>;
  readonly admitFromDisk?: (name: string) => Promise<void>;
  readonly agentWriteDisk?: AgentWriteDisk;
  readonly firstEditPages?: {
    readonly admits: (name: string) => boolean;
  };
  readonly notTextFiles?: {
    readonly holds: (name: string) => boolean;
  };
  readonly releaseTextSibling?: (pagePath: string) => Promise<boolean>;
  readonly releaseHeldEdits?: ReleaseHeldEdits;
  readonly hostDocuments?: HostOwnedDocuments;
  readonly skillCopies?: SkillCopySync;
  readonly localSkills?: LocalSkillHost;
  readonly skillProvenance?: StudioSkillProvenanceHost;
  readonly removedDocs?: RecentlyRemovedDocs | 'by-document-id';
  readonly restoreDiskAck?: (documentName: string) => Promise<Uint8Array | undefined>;
  readonly pageIdentityFallback?: DocumentItemReaderOptions['pageIdentityFallback'];
  readonly maintenanceAfter?: Promise<void>;
  readonly lossRing?: LossCaptureSink;
  readonly parseEquivalenceMemo?: ParseEquivalenceMemo;
  readonly bridgeGuards?: {
    readonly deferGuardEnabled?: boolean;
    readonly lossDetectorEnabled?: boolean;
    readonly fixedPointBackstopEnabled?: boolean;
    readonly preDrainEnabled?: boolean;
    readonly onDeriveTimingDefer?: (documentName: string) => void;
  };
  readonly documentAdmission?: Pick<
    DocumentAdmissionOptions,
    'timers' | 'exclusiveDeadlineMs' | 'recoveryDelaysMs'
  >;
}

function listingRevisionOf(
  epoch: string,
  writeSequence: () => number,
  changeSignal: Pick<StorageProviders['changeSignal'], 'getGeneration'>,
): ReadListingRevision {
  return createListingRevisionReader(
    () => `${epoch}.${writeSequence()}.${changeSignal.getGeneration()}`,
  );
}

function requireStoredLocalTargetCapabilities(
  capabilities: Partial<CatalogLocalTargetsSource> & Pick<CatalogLocalTargetsSource, 'folderGraph'>,
): CatalogLocalTargetsSource {
  const { catalogSnapshot, folderGraph, onChange, readMirroredHead } = capabilities;
  if (!catalogSnapshot || !onChange || !readMirroredHead)
    throw new Error(
      'Stored link tables need a catalog snapshot, catalog change events and mirrored heads to assess local targets.',
    );
  return { catalogSnapshot, folderGraph, onChange, readMirroredHead };
}

async function stopMaintenance(maintenance: Promise<void>, timeoutMs: number): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<'timeout'>((resolve) => {
    timer = setTimeout(() => resolve('timeout'), timeoutMs);
  });
  try {
    if ((await Promise.race([maintenance, deadline])) === 'timeout')
      throw new Error(
        `Stored head reconciliation did not stop within ${timeoutMs}ms of shutdown; the rest of shutdown went ahead without it`,
      );
  } finally {
    clearTimeout(timer);
  }
}

function markdownDocNames(
  registry: Pick<StorageProviders['docRegistry'], 'catalogSnapshot' | 'list'>,
): readonly string[] {
  const catalog = registry.catalogSnapshot?.();
  if (catalog === undefined) return registry.list();
  return catalog.filter((entry) => entry.suffix !== '').map((entry) => entry.name);
}

function decoratedCatalogTrash(
  catalogTrash: CatalogTrash | undefined,
  localTrash: BrainLocalTrash | undefined,
  application: BrainApplication,
): CatalogTrash | undefined {
  const journal = localTrash?.byteJournal;
  if (catalogTrash === undefined || journal === undefined) return catalogTrash;
  return journal.decorate(catalogTrash, restoreLinkRefusal(application));
}

export async function createBrainRuntime(options: BrainRuntimeOptions) {
  const { docExtensions, storage, serverInstanceId } = options;
  const fragmentFormat = options.fragmentFormat ?? FRAGMENT_FORMAT_VERSION;
  if (!Number.isSafeInteger(options.maxResidentDocuments) || options.maxResidentDocuments < 1)
    throw new Error('maxResidentDocuments must be a positive safe integer.');
  const shutdownTimeoutMs = options.shutdownTimeoutMs ?? BRAIN_SHUTDOWN_TIMEOUT_MS;
  if (!Number.isSafeInteger(shutdownTimeoutMs) || shutdownTimeoutMs < 1)
    throw new Error('shutdownTimeoutMs must be a positive safe integer.');
  let shutdownDeadline: number | undefined;
  let closing = false;
  const drainOptions = (stop: boolean) =>
    shutdownDeadline === undefined
      ? { stop }
      : { stop, cacheTimeoutMs: Math.max(0, shutdownDeadline - Date.now()) };
  const lease = await storage.lease.acquire();
  const startupCleanup: Array<() => unknown> = [];
  try {
    for (const name of markdownDocNames(storage.docRegistry))
      docExtensions.registerDocExtension(name, '.md');
    const stopTrackingTextNames = docExtensions.trackCatalogTextDocumentNames(storage.docRegistry);
    startupCleanup.push(stopTrackingTextNames);
    const documentExists = (name: string): boolean =>
      storage.docRegistry.idForName(name) !== undefined;
    const hostDocuments = options.hostDocuments;
    const isHostOwned = (name: string) => ownedByHost(hostDocuments, name);
    const firstEditPages = options.firstEditPages;
    let createFirstEditPage: ((edit: FirstEdit) => Promise<FirstEditCreateResult>) | undefined;
    let runtimeExec: (() => ExecCallDeps) | undefined;
    const startedExec = () => {
      if (runtimeExec === undefined)
        throw new Error('the project runtime has not started its exec queue');
      return runtimeExec();
    };
    const admitsFirstEditPage = (name: string) =>
      firstEditPages !== undefined &&
      createFirstEditPage !== undefined &&
      isAdmissibleDocumentName(name) &&
      isPageDocumentName(docExtensions, name) &&
      reservedPageNameRefusal(`${name}.md`, name) === undefined &&
      !isHostOwned(name) &&
      storage.docRegistry.resolveDocSpelling?.(name) === undefined &&
      firstEditPages.admits(name);
    const contentPersistence = storage.collaborationPersistence.extension;
    const { residentLifetimes } = storage.collaborationPersistence;
    const pagePersistence: Pick<CollaborationPersistence, 'extension'> =
      firstEditPages === undefined
        ? storage.collaborationPersistence
        : {
            extension: {
              ...contentPersistence,
              beforeSync: createPagesOnFirstEdit(
                (payload) => contentPersistence.beforeSync?.call(contentPersistence, payload),
                (edit) =>
                  createFirstEditPage?.(edit) ??
                  Promise.resolve({ ok: false, reason: 'unavailable' } as const),
                getLogger('brain'),
              ),
            },
          };
    const documentPersistence = refusingLinkedLoads(
      residentLifetimes === undefined
        ? pagePersistence
        : refusingStaleResidentFrames(pagePersistence),
      storage.docRegistry,
      options.onLinkedLoadRefused,
    );
    let embedResolvers:
      | Pick<NonNullable<Parameters<typeof bridgeConverges>[2]>, 'resolveEmbed' | 'resolveSize'>
      | undefined;
    const admission = new DocumentAdmission({
      ...options.documentAdmission,
      registry: storage.docRegistry,
      persistence: storage.collaborationPersistence,
      bridge: {
        state: bridgeSettlementOf,
        clearFailure: (document) =>
          readBridgeAttachment(document) === 'attach-failed'
            ? reattachBridgeObservers(document)
            : clearObservedBridgeFailure(document, () =>
                bridgeConverges(document, (document as { name?: string }).name ?? '', {
                  mdManager,
                  schema,
                  ...embedResolvers,
                }),
              ),
      },
    });
    startupCleanup.push(() => admission.destroy());
    const detachSettlement = storage.collaborationPersistence.attachSettlement?.(admission);
    startupCleanup.push(() => detachSettlement?.());
    const frameSegmentRefusalCause: FrameSegmentRefusalCause = (document) => {
      const lineage = admission.residentLineage(document);
      return lineage === undefined
        ? undefined
        : storage.collaborationPersistence.segmentRefusalCause?.(lineage);
    };
    const hocuspocus = createBrainCollaboration({
      admission,
      segmentRefusalCause: frameSegmentRefusalCause,
      persistence: routeHostOwnedDocuments(documentPersistence, hostDocuments),
      canonicalizeName: docExtensions.canonicalDocName,
      quiet: true,
      ...options.collaborationTiming,
    });
    const settleReceivedEdits = settleReceivedEditsOf(hocuspocus, options.releaseHeldEdits);
    const bindsResident =
      residentLifetimes === undefined
        ? undefined
        : bindResidentDocuments(
            hocuspocus,
            residentLifetimes,
            isHostOwned,
            (name) => storage.docRegistry.published?.(name) !== false,
          );
    const folderSyncAdmission = createFolderSyncAdmission({
      ...(options.folderSyncEnforcement === undefined
        ? {}
        : { enforcement: options.folderSyncEnforcement }),
      ...(storage.folderSync === undefined ? {} : { bindings: storage.folderSync }),
      ...(options.folderSyncClients === undefined
        ? {}
        : { syncClients: options.folderSyncClients }),
    });
    const folderSyncSocket = createFolderSyncSocketAdmission({
      admission: folderSyncAdmission,
      provided: (context) => connectionLifecycle(context).folderSync,
    });
    startupCleanup.push(async () => {
      closing = true;
      hocuspocus.closeConnections();
      await Promise.all(
        [...hocuspocus.documents.values()].map((document) => hocuspocus.unloadDocument(document)),
      );
    });
    hocuspocus.configuration.extensions.unshift(folderSyncSocket.guard);
    hocuspocus.configuration.extensions.unshift(
      ...(options.maxResidentHeapBytes === undefined
        ? []
        : [
            createCollaborationSizeGuard(
              docExtensions,
              () => residentSlots,
              admitDeferredFrameBeforeLocks(
                hocuspocus,
                admission,
                storage.collaborationPersistence.admitSync,
                frameSegmentRefusalCause,
              ),
              (satisfied, name) =>
                reclaimResidentDocuments(satisfied, name, 'live-growth', undefined),
            ),
          ]),
      createDocLineageFrameGuard({
        lineageOf: (name) => {
          const epoch = storage.docRegistry.currentEpochForName?.(name);
          return epoch === undefined
            ? undefined
            : { epoch, docId: storage.docRegistry.idForName(name) };
        },
      }),
    );
    hocuspocus.configuration.extensions.push(createAwarenessOwnershipExtension());
    const saveNotices = createDocumentSaveNotices({
      hocuspocus,
      admission,
      registry: storage.docRegistry,
      persistence: storage.collaborationPersistence,
    });
    startupCleanup.push(() => saveNotices.destroy());
    hocuspocus.configuration.extensions.push(saveNotices.extension);
    const awarenessUpkeep =
      options.awarenessUpkeep === 'on-demand' ? createAwarenessUpkeep() : undefined;
    if (awarenessUpkeep) {
      hocuspocus.configuration.extensions.unshift(awarenessUpkeep.extension);
      startupCleanup.push(() => awarenessUpkeep.destroy());
    }
    const deriveLossReporter =
      options.lossRing === undefined || options.bridgeGuards?.lossDetectorEnabled === false
        ? undefined
        : createDeriveLossReporter(options.lossRing);
    const sessionManager = new AgentSessionManager(hocuspocus, {
      idleReleaseMs: BRAIN_AGENT_SESSION_IDLE_RELEASE_MS,
      ...(deriveLossReporter === undefined ? {} : { bridgeLossReporter: deriveLossReporter }),
      ...options.agentSessionOptions,
      ...(residentLifetimes === undefined
        ? {}
        : { admitsDocument: residentAdmission(hocuspocus, residentLifetimes, isHostOwned) }),
    });
    startupCleanup.push(() => sessionManager.closeAll());
    const residentClosing: ResidentClosing | undefined =
      residentLifetimes === undefined
        ? undefined
        : {
            lifetimes: residentLifetimes,
            retirement: createResidentRetirementOwner({
              host: hocuspocus,
              sessions: sessionManager,
            }),
          };
    const staleRetirements = new WeakMap<Y.Doc, Promise<void>>();
    const retireStaleResident = async (name: string, document: Document): Promise<void> => {
      const existing = staleRetirements.get(document);
      if (existing) return existing;
      const retirement = (async () => {
        const lineage = admission.residentLineage(document);
        if (hocuspocus.documents.get(name) === document) {
          hocuspocus.closeConnections(name);
          await forceUnloadCurrentDocument(hocuspocus, document);
        }
        await sessionManager.retireDetachedForDoc(name);
        getLogger('brain').info(
          {
            documentName: name,
            docId: lineage?.id,
            epoch: lineage?.epoch,
            stillPublished: hocuspocus.documents.get(name) === document,
          },
          'Retired a resident from an earlier page lifetime',
        );
      })();
      staleRetirements.set(document, retirement);
      try {
        await retirement;
      } finally {
        staleRetirements.delete(document);
      }
    };
    const broadcaster = new CC1Broadcaster(hocuspocus);
    const emitServerInfo = (): void =>
      broadcaster.emitServerInfo(serverInstanceId, {
        currentBranch: options.currentBranch?.(),
        projectOpen: options.projectOpen?.(),
        folderSync: options.folderSyncState?.(),
      });
    startupCleanup.push(() => broadcaster.destroy());
    const agentPresence = new AgentPresenceBroadcaster(hocuspocus, {
      expiry: awarenessUpkeep ? 'while-watched' : 'always',
      ...(options.agentPresenceEvictionMs === undefined
        ? {}
        : { evictionMs: options.agentPresenceEvictionMs }),
    });
    startupCleanup.push(() => agentPresence.destroy());
    const releasedGrace =
      options.releasedDocumentGrace === undefined
        ? undefined
        : createReleasedDocumentGrace(hocuspocus, {
            ...options.releasedDocumentGrace,
            retains: (name) => !isReservedForUserTree(name),
            onUnloadFailed: (documentName, error) =>
              getLogger('brain').error(
                { err: error, documentName },
                'Released document unload failed',
              ),
          });
    if (releasedGrace) {
      hocuspocus.configuration.extensions.push(releasedGrace.extension);
      startupCleanup.push(() => releasedGrace.destroy());
    }
    const recentlyRemovedDocs =
      options.removedDocs === 'by-document-id'
        ? undefined
        : (options.removedDocs ?? new RecentlyRemovedDocs());
    const localPageEditingLine = options.localPageEditingLine === true;
    if (localPageEditingLine && options.maxResidentHeapBytes !== undefined)
      throw new Error(
        'A local page editing line closes a page after it grows past the line, so it cannot compose with the resident heap budget, which refuses that growth',
      );
    const editorOpenByteLimit =
      localPageEditingLine || options.maxResidentHeapBytes !== undefined
        ? DOCUMENT_OPEN_BYTE_LIMIT
        : null;
    const assertStoredPageSize = async (name: string): Promise<void> => {
      if (editorOpenByteLimit === null) return;
      if (localPageEditingLine && !isPageDocumentName(docExtensions, name)) return;
      const head = await storage.collaborationPersistence.readStoredHead(name);
      if (!head.ok) return;
      const size = documentSourceBytes(head.content);
      if (size > editorOpenByteLimit) {
        const error = new ResidentPageSizeLimitError(name, size, true);
        getLogger('brain').warn(
          { err: error, documentName: name, size, limit: error.limit },
          'Document exceeds the page-open size limit',
        );
        throw error;
      }
    };
    const loadAttempts = new Map<string, LoadAttempt>();
    const createDocument = hocuspocus.createDocument.bind(hocuspocus);
    const guardOpen = storage.collaborationPersistence.guardOpen;
    const openRefusal = (name: string, reason: RebuildRefusalReason): Error => {
      if (reason === 'busy') return new RebuildBusyError(name);
      return residentSlots.isReserved(name)
        ? new QuarantinedDocumentError()
        : new QuarantinedPageOpenError(name);
    };
    const attemptLoad = async (
      args: Parameters<typeof createDocument>,
      run: <T>(body: () => Promise<T>) => Promise<T>,
    ): Promise<Document> => {
      const [name] = args;
      const attempt: LoadAttempt = { admitted: false, loadingBytes: undefined };
      loadAttempts.set(name, attempt);
      try {
        return await run(() => createDocument(...args));
      } finally {
        if (loadAttempts.get(name) === attempt) loadAttempts.delete(name);
      }
    };
    hocuspocus.createDocument = async (...args) => {
      const [name] = args;
      if (
        name === SYSTEM_DOC_NAME ||
        hocuspocus.documents.has(name) ||
        hocuspocus.loadingDocuments.has(name)
      )
        return createDocument(...args);
      if (guardOpen === undefined) return attemptLoad(args, (body) => body());
      const guarded = await guardOpen(name);
      if (guarded.kind === 'refused') throw openRefusal(name, guarded.reason);
      return attemptLoad(args, guarded.run);
    };
    const loadDocument = hocuspocus.createDocument.bind(hocuspocus);
    const refusedBeforeLoad =
      residentLifetimes === undefined ? undefined : settlingRefusedDirectLoads(hocuspocus);
    const checkedLoads = new Map<string, Promise<Document>>();
    const checkedLoad = async (...args: Parameters<typeof loadDocument>): Promise<Document> => {
      const [name] = args;
      let loading = false;
      const document = await admission
        .run(admission.keysForName(name), 'load', () => {
          loading = true;
          return loadDocument(...args);
        })
        .catch((error: unknown) => {
          if (!loading) refusedBeforeLoad?.(error);
          throw error;
        });
      if (
        hocuspocus.documents.get(name) !== document ||
        !admission.residentMatchesName(document, name)
      ) {
        if (bindsResident?.(document, name) === false) return document;
        await retireStaleResident(name, document);
        throw new StaleDocumentLoadError();
      }
      return document;
    };
    hocuspocus.createDocument = async (...args) => {
      const [name] = args;
      const checking = checkedLoads.get(name);
      if (checking) return checking;
      if (name === SYSTEM_DOC_NAME || hocuspocus.loadingDocuments.has(name))
        return loadDocument(...args);
      const resident = hocuspocus.documents.get(name);
      if (resident) {
        if (admission.residentMatchesName(resident, name)) return loadDocument(...args);
        await retireStaleResident(name, resident);
        throw new StaleDocumentLoadError();
      }
      const load = checkedLoad(...args);
      checkedLoads.set(name, load);
      try {
        return await load;
      } finally {
        if (checkedLoads.get(name) === load) checkedLoads.delete(name);
      }
    };
    const loadingCharge = async (name: string): Promise<number | undefined> => {
      if (options.maxResidentHeapBytes === undefined) return undefined;
      const size = await storage.collaborationPersistence.readStoredStateSize?.(name);
      return size === undefined ? undefined : loadingHeapBytes(size.storedBytes);
    };
    const residentHeapOf = createResidentHeapMeter();
    const loadedHeapEstimate = (name: string) => {
      const document = hocuspocus.documents.get(name);
      return document === undefined ? undefined : residentHeapOf(document);
    };
    function* residentContentDocuments(): IterableIterator<Document> {
      for (const document of hocuspocus.documents.values()) {
        if (!isSystemDoc(document.name)) yield document;
      }
    }
    const residentSlots = new ResidentSlots(
      options.maxResidentDocuments,
      function* () {
        for (const document of residentContentDocuments()) yield document.name;
        for (const [name, attempt] of loadAttempts) if (attempt.admitted) yield name;
      },
      options.maxResidentHeapBytes === undefined
        ? undefined
        : {
            bytes: options.maxResidentHeapBytes,
            unloadedBytes: UNLOADED_RESIDENT_HEAP_BYTES,
            sizeOf: (name) => loadedHeapEstimate(name)?.heapBytes,
            loadingSizeOf: (name) => loadAttempts.get(name)?.loadingBytes,
            grownSizeOf: (name, sourceBytes) => {
              const current = loadedHeapEstimate(name);
              return current === undefined
                ? undefined
                : grownResidentHeapBytes(current, sourceBytes);
            },
          },
    );
    const keepResidentDocument = (name: string): boolean =>
      residentSlots.isReserved(name) ||
      loadAttempts.get(name)?.admitted === true ||
      hocuspocus.documents.get(name)?.saveMutex.isLocked() === true;
    const residentPressureState = (
      name: string,
      operation: ResidentPressure['operation'],
      loadingBytes: number | undefined,
    ): ResidentPressureState => {
      const state = {
        ...residentSlots.snapshot(
          name,
          operation === 'agent-write' || operation === 'version-restore',
          loadingBytes,
        ),
        loaded_documents: 0,
        loading_documents: [...loadAttempts.values()].filter(({ admitted }) => admitted).length,
        total_connections: 0,
        websocket_documents: 0,
        grace_documents: releasedGrace?.heldDocuments().length ?? 0,
        agent_sessions: sessionManager.liveSessionCount,
        protected_agent_sessions: sessionManager.protectedSessionCount,
        persisting_documents: 0,
        folder_sync_only_documents: 0,
        folder_sync_only_heap_bytes: 0,
      };
      for (const document of residentContentDocuments()) {
        state.loaded_documents++;
        if (document.saveMutex.isLocked()) state.persisting_documents++;
        const count = document.getConnectionsCount();
        state.total_connections += count;
        const connections = document.getConnections();
        if (connections.length === 0) continue;
        state.websocket_documents++;
        if (
          count === connections.length &&
          connections.every(({ context }) => residentHolderRole(context) === 'folder_sync')
        ) {
          state.folder_sync_only_documents++;
          state.folder_sync_only_heap_bytes += residentHeapOf(document).heapBytes;
        }
      }
      return state;
    };
    const reportResidentPressure = (event: Omit<ResidentPressure, 'holders'>): void => {
      try {
        options.onResidentPressure?.({
          ...event,
          holders: residentHolderSnapshot(residentContentDocuments()),
        });
      } catch (err) {
        try {
          getLogger('brain').warn(
            {
              err,
              event: 'resident.admission.telemetry_failed',
              operation: event.operation,
              outcome: event.outcome,
              phase: event.phase,
            },
            'Resident admission telemetry failed',
          );
        } catch {}
      }
    };
    const reclaimResidentDocuments = async (
      satisfied: () => boolean,
      name: string,
      operation: ResidentPressure['operation'],
      loadingBytes: number | undefined,
      request?: ReturnType<typeof residentHolderIdentity>,
    ): Promise<boolean> => {
      if (satisfied()) return true;
      const snapshot = () => residentPressureState(name, operation, loadingBytes);
      const before = options.onResidentPressure ? snapshot() : undefined;
      const started = Date.now();
      let phase: ResidentPressure['phase'] = 'grace';
      let outcome: ResidentPressure['outcome'] = 'error';
      try {
        if (
          releasedGrace &&
          (await releasedGrace.releaseUntil(
            satisfied,
            keepResidentDocument,
            operation === 'document-load'
              ? (error) => new DocumentOpenFailedError(error)
              : undefined,
          ))
        ) {
          outcome = 'admitted';
          return true;
        }
        phase = 'idle-agents';
        const admitted = await sessionManager.unloadIdleDocumentsUntil(
          satisfied,
          keepResidentDocument,
        );
        outcome = admitted ? 'admitted' : 'refused';
        return admitted;
      } finally {
        if (before)
          reportResidentPressure({
            operation,
            outcome,
            phase,
            duration_ms: Math.max(0, Date.now() - started),
            before,
            after: snapshot(),
            request,
          });
      }
    };
    const refuseVersionRestore = (name: string, loadingBytes: number | undefined): void => {
      if (!options.onResidentPressure) return;
      const state = residentPressureState(name, 'version-restore', loadingBytes);
      reportResidentPressure({
        operation: 'version-restore',
        outcome: 'refused',
        phase: 'none',
        duration_ms: 0,
        before: state,
        after: state,
      });
    };
    const registry = storage.docRegistry;
    const persistence = storage.collaborationPersistence;
    const catalogSnapshot = registry.catalogSnapshot?.bind(registry);
    const onCatalogChange = registry.onChange?.bind(registry);
    const onAppended = persistence.onAppended;
    const assetInventory = options.assetInventory;
    const embeds = assetInventory && {
      resolveEmbed: assetInventory.resolveEmbed,
      resolveSize: assetInventory.resolveSize,
    };
    embedResolvers = embeds;
    const storedLocalTargets =
      options.storedLinkSource &&
      createCatalogLocalTargets(
        requireStoredLocalTargetCapabilities({
          catalogSnapshot,
          folderGraph: () => storage.docRegistry.folderGraph(),
          onChange: onCatalogChange,
          readMirroredHead: persistence.readMirroredHead,
        }),
        options.writeTargets,
      );
    if (storedLocalTargets) startupCleanup.push(() => storedLocalTargets.close());
    const links =
      options.storedLinkSource &&
      createStoredLinkGraph(options.storedLinkSource, storedLocalTargets);
    const readForWriteAdvice = options.storedLinkSource?.readForWriteAdvice;
    const writeAdviceLinks =
      options.storedLinkSource && readForWriteAdvice !== undefined
        ? createStoredLinkGraph(
            { read: readForWriteAdvice, pause: options.storedLinkSource.pause },
            storedLocalTargets,
          )
        : links;
    const stopStoredLinkSignals = options.storedLinkSource?.onChange(() => {
      for (const channel of LINK_VIEW_CHANNELS) broadcaster.signal(channel);
    });
    if (stopStoredLinkSignals) startupCleanup.push(stopStoredLinkSignals);
    const embedRefresh =
      assetInventory &&
      onCatalogChange &&
      createResidentEmbedRefresh(docExtensions, {
        onChange: onCatalogChange,
        assetPaths: assetInventory.fileTargets,
        residentDocuments: () => hocuspocus.documents,
        resolveEmbed: assetInventory.resolveEmbed,
        resolveSize: assetInventory.resolveSize,
      });
    if (embedRefresh) startupCleanup.push(() => embedRefresh.close());
    const application = createBrainApplication({
      docExtensions,
      readOnlySkillNames:
        options.localSkills === undefined
          ? HOSTED_READ_ONLY_SKILL_NAMES
          : INTERNAL_BUNDLE_SKILL_NAMES,
      ...(options.admitFromDisk === undefined ? {} : { admitFromDisk: options.admitFromDisk }),
      ...(options.assetStore !== undefined
        ? { assetStore: options.assetStore }
        : options.skillAssetReads !== undefined
          ? { assetStore: options.skillAssetReads }
          : {}),
      ...(options.agentWriteDisk === undefined ? {} : { agentWriteDisk: options.agentWriteDisk }),
      workBudget: new BrainWorkBudget(options.agentWorkBudget ?? DEFAULT_BRAIN_WORK_BUDGET),
      residentCapacity: {
        loadingCharge,
        reserve: (name, loadingBytes) => residentSlots.reserve(name, loadingBytes),
        reclaimUntil: (satisfied, name, loadingBytes) =>
          reclaimResidentDocuments(satisfied, name, 'agent-write', loadingBytes),
        refuseVersionRestore,
      },
      hocuspocus,
      sessionManager,
      retireStaleResident,
      admission,
      docRegistry: storage.docRegistry,
      persistence: storage.collaborationPersistence,
      historyStore: storage.historyStore,
      recentlyRemovedDocs,
      signal: (channel, scope) => {
        if (!LINK_VIEW_CHANNEL_SET.has(channel)) broadcaster.signal(channel, undefined, scope);
      },
      searchService: options.searchService,
      onDocumentsDeleted: options.onDocumentsDeleted,
      ...(embeds === undefined ? {} : { resolveEmbed: embeds.resolveEmbed }),
      ...(assetInventory === undefined ? {} : { assetResolvers: assetInventory }),
      ...(options.writeTargets === undefined ? {} : { writeTargets: options.writeTargets }),
      ...(options.findSymlink === undefined ? {} : { findSymlink: options.findSymlink }),
      ...(options.admitContentPath === undefined
        ? {}
        : { admitContentPath: options.admitContentPath }),
      ...(options.maxDocBytes === undefined ? {} : { maxDocBytes: options.maxDocBytes }),
      ...(options.linkCandidateCap === undefined
        ? {}
        : { linkCandidateCap: options.linkCandidateCap }),
      ...(options.renameCandidateBudget === undefined
        ? {}
        : { renameCandidateBudget: options.renameCandidateBudget }),
      ...(options.uploadFile === undefined ? {} : { uploadFile: options.uploadFile }),
      ...(options.releaseTextSibling === undefined
        ? {}
        : { releaseTextSibling: options.releaseTextSibling }),
      ...(options.storesFiles === true && options.assetStore !== undefined
        ? {
            placePageOverTextSibling: (page: PageOverTextSibling, caller: StoredFileCaller) =>
              placePageOverTextSibling(
                {
                  docRegistry: storage.docRegistry,
                  persistence: storage.collaborationPersistence,
                  exec: startedExec,
                  settleReceivedEdits,
                },
                page,
                caller,
              ),
            writeStoredFile: (write: StoredFileWrite, caller: StoredFileCaller) =>
              writeStoredFile(
                { docRegistry: storage.docRegistry, exec: startedExec },
                write,
                caller,
              ),
          }
        : {}),
      ...(options.recordAgentEffects === true ? { recordAgentEffects: true } : {}),
      ...(options.servesUnstampedBuiltinSkill === true
        ? { servesUnstampedBuiltinSkill: true }
        : {}),
      ...(residentLifetimes === undefined
        ? {}
        : { admitsWrite: residentAdmission(hocuspocus, residentLifetimes, isHostOwned) }),
      segmentRefusalCause: frameSegmentRefusalCause,
      ...(options.renamedOnDiskTo === undefined
        ? {}
        : { renamedOnDiskTo: options.renamedOnDiskTo }),
      ...(residentClosing === undefined ? {} : { residentClosing }),
      ...(options.renameCandidateReader === undefined
        ? {}
        : { renameCandidateReader: options.renameCandidateReader }),
    });
    const catalogTrash = decoratedCatalogTrash(
      registry.catalogTrash?.(),
      options.localTrash,
      application,
    );
    const createPage = application.createDocument;
    if (createPage !== undefined)
      createFirstEditPage = async ({ documentName, writer, connection, authority }) => {
        if (!admitsFirstEditPage(documentName)) return { ok: false, reason: 'outside-scope' };
        const frameOwner = connection === undefined ? undefined : admission.frameOwner(connection);
        if (
          frameOwner !== undefined &&
          !documentNameKeys(docExtensions, admission, documentName).every((key) =>
            frameOwner.covers(key),
          )
        )
          return { ok: false, reason: 'unavailable' };
        const created = await createPage(
          documentName,
          '.md',
          { ...writer, summary: undefined },
          authority,
          frameOwner,
        );
        return created.ok || created.reason === 'duplicate'
          ? { ok: true }
          : { ok: false, reason: created.reason };
      };
    hocuspocus.configuration.extensions.push(
      {
        async onCreateDocument({ documentName, context, socketId }) {
          if (
            documentName !== SYSTEM_DOC_NAME &&
            (isReservedForUserTree(documentName) || isStoredFileSessionDoc(documentName)) &&
            !isHostOwned(documentName)
          )
            throw new Error('Reserved document name.');
          if (documentName === SYSTEM_DOC_NAME) return;
          const attempt = loadAttempts.get(documentName);
          if (attempt === undefined) throw new Error('Document load has no admission attempt.');
          if (residentSlots.isReserved(documentName)) {
            attempt.admitted = true;
            return;
          }
          attempt.loadingBytes = await loadingCharge(documentName);
          await assertStoredPageSize(documentName);
          const admitted = (): boolean => {
            if (attempt.admitted) return true;
            if (residentSlots.loadWouldExceed(documentName)) return false;
            attempt.admitted = true;
            return true;
          };
          if (
            !(await reclaimResidentDocuments(
              admitted,
              documentName,
              'document-load',
              undefined,
              residentHolderIdentity(context, socketId),
            ))
          )
            throw new ResidentLimitError();
        },
        async afterLoadDocument({ documentName }) {
          if (isSystemDoc(documentName) || options.restoreDiskAck === undefined) return;
          try {
            const stateVector = await options.restoreDiskAck(documentName);
            if (stateVector !== undefined) broadcaster.restoreDiskAck(documentName, stateVector);
          } catch (error) {
            getLogger('brain').warn(
              { err: error, documentName },
              'A loaded document kept no disk acknowledgement because restoring it failed',
            );
          }
        },
        async beforeUnloadDocument({ documentName, document }) {
          if (documentName === SYSTEM_DOC_NAME) return;
          const current = hocuspocus.documents.get(documentName);
          if (current !== undefined && current !== document) {
            recordResidentUnloadCause(document, 'superseded');
            throw new SupersededResidentUnload();
          }
          const deferUnloadUntil = (
            ready: Promise<void>,
            failure: string,
          ): DeferredResidentUnload => {
            recordResidentUnloadCause(document, 'deferred');
            void ready
              .then(() => {
                if (
                  hocuspocus.documents.get(documentName) === document &&
                  hocuspocus.shouldUnloadDocument(document)
                )
                  return hocuspocus.unloadDocument(document);
              })
              .catch((error: unknown) =>
                getLogger('brain').warn({ err: error, documentName }, failure),
              );
            return new DeferredResidentUnload();
          };
          let owner: AdmissionOwner | undefined;
          if (!admission.ownedUnloadOf(document)) {
            const keys = admission.keysForResident(document, documentName);
            const admitted = admission.admitUnload(keys);
            if (admitted === undefined)
              throw deferUnloadUntil(
                admission.whenUnheld(keys),
                'A document unload deferred behind a conditional command failed',
              );
            owner = await admitted;
          }
          try {
            const settled = await admission.settleResident(
              document,
              BRAIN_DOCUMENT_DRAIN_TIMEOUT_MS,
              drainOptions(false),
            );
            const lineage = admission.residentLineage(document);
            if (
              owner !== undefined &&
              !closing &&
              !isForcedUnload(hocuspocus, document) &&
              lineage !== undefined &&
              admission.isRecovering(lineage.id) &&
              frameSegmentRefusalCause(document) === 'capacity'
            ) {
              getLogger('brain').warn(
                { documentName, docId: lineage.id },
                'Document stays loaded until recovery lands the writes a full disk turned away',
              );
              throw deferUnloadUntil(
                admission.whenRecovered(lineage.id),
                'A document unload deferred until the document recovered failed',
              );
            }
            if (!settled)
              getLogger('brain').warn(
                { documentName },
                'Document unload did not settle its accepted writes within the bound; retained writes keep retrying',
              );
          } finally {
            await owner?.finish();
          }
        },
        async afterUnloadDocument({ documentName }) {
          if (documentName === SYSTEM_DOC_NAME) return;
          for (const document of admission.residentsNamed(documentName))
            if (hocuspocus.documents.get(documentName) !== document)
              admission.forgetResident(document);
          sessionManager.documentUnloaded(documentName);
        },
        async connected({ connection, documentName }) {
          if (!isSystemDoc(documentName)) {
            connection.sendStateless(fragmentFormatNotice(fragmentFormat));
            return;
          }
          if (documentName !== SYSTEM_DOC_NAME) return;
          agentPresence.reviewExpiry();
          emitServerInfo();
        },
        async onDisconnect({ documentName }) {
          if (documentName === SYSTEM_DOC_NAME) agentPresence.reviewExpiry();
        },
        async onAuthenticate(payload) {
          const parsed = parseHocuspocusAuthToken(payload.token);
          if (
            parsed?.expectedBrainId &&
            options.projectId !== undefined &&
            !isSameResourceId('brain', parsed.expectedBrainId, options.projectId)
          ) {
            getLogger('brain').warn(
              {
                reason: 'brain-mismatch',
                docName: payload.documentName,
                claimedBrain: parsed.expectedBrainId,
                servedBrain: options.projectId,
              },
              '[auth-rejection] brain-mismatch',
            );
            throw new HocuspocusAuthRejection('brain-mismatch', 'Brain identity mismatch.');
          }
          if (
            parsed?.expectedServerInstanceId &&
            parsed.expectedServerInstanceId !== serverInstanceId
          )
            throw new HocuspocusAuthRejection(
              'server-instance-mismatch',
              'Project instance mismatch.',
            );
          const headers = Object.fromEntries(payload.requestHeaders);
          const credential = parsed?.credential;
          const boundConnection = (payload.context as ConnectionContext)[CONNECTION_PRINCIPAL];
          const connection =
            boundConnection?.caller !== undefined ||
            boundConnection?.documentId !== undefined ||
            typeof credential !== 'string'
              ? boundConnection
              : undefined;
          const resolution = connection
            ? (await connection.admit())
              ? connection.resolution
              : undefined
            : await options.principalResolver.resolve({
                transport: 'ws',
                headers,
                ...(typeof credential === 'string' ? { tokenCredential: credential } : {}),
              });
          if (payload.connectionConfig.isCancelled?.()) throw new HocuspocusAuthCancellation();
          if (resolution?.outcome !== 'resolved') throw new Error('Authentication required.');
          if (parsed?.principalId !== undefined && parsed.principalId !== resolution.principal.id)
            throw new HocuspocusAuthRejection(
              CLOUD_AUTH_ERROR.principalMismatch,
              'The signed-in account does not match this editor.',
            );
          const name = payload.documentName;
          const fileConnection = boundConnection;
          if (fileConnection?.documentId === undefined) {
            runAppVersionFloorGuard(
              name,
              declaredCloudAppVersion((name) => headers[name]) ?? parsed?.clientRuntimeVersion,
              options.versionFloor,
            );
            if (recentlyRemovedDocs === undefined)
              runDocumentIdClaimGuard(name, parsed?.expectedDocumentId, storage.docRegistry);
          } else {
            if (isReservedForUserTree(name)) throw new Error('File access denied.');
            if (storage.docRegistry.idForName(name) !== fileConnection.documentId) {
              const target = storage.docRegistry.nameForId(parseDocId(fileConnection.documentId));
              if (target !== undefined) {
                incrementAuthRenameRedirect();
                setActiveSpanAttributes({ 'auth.reason': 'rename-redirect' });
                throw new HocuspocusAuthRejection(
                  'rename-redirect',
                  'Shared file renamed.',
                  target,
                );
              }
              throw new Error('File access denied.');
            }
            payload.connectionConfig.readOnly = true;
          }
          if (
            name !== SYSTEM_DOC_NAME &&
            !documentExists(name) &&
            linkedPath(storage.docRegistry, name) !== name
          ) {
            incrementAuthLinkRedirect();
            setActiveSpanAttributes({ 'auth.reason': 'link-redirect' });
            throw new HocuspocusAuthRejection(
              'rename-redirect',
              'Opened through a link.',
              storedDocName(storage.docRegistry, name),
            );
          }
          const hostOwned = isHostOwned(name);
          if (name !== SYSTEM_DOC_NAME && isReservedForUserTree(name) && !hostOwned)
            throw new Error('Reserved document name.');
          const writer = resolveActor({
            principalId: resolution.principal.id,
            client: resolution.client,
            headers: { [CONNECTION_TYPE_HEADER]: parsed?.clientConnectionType, ...headers },
          });
          if (writer.kind === 'refused') {
            setActiveSpanAttributes({ 'auth.reason': 'client-outdated' });
            throw new HocuspocusAuthRejection('client-outdated', writer.detail);
          }
          if (
            name !== SYSTEM_DOC_NAME &&
            !hostOwned &&
            options.admitFromDisk &&
            !documentExists(name)
          ) {
            await options.admitFromDisk(name).catch((error: unknown) => {
              if (!(error instanceof BrainOpenRefusal)) throw error;
              const reason = error.opening
                ? COLLABORATION_REJECTION.temporarilyUnavailable
                : COLLABORATION_REJECTION.projectOpenFailed;
              setActiveSpanAttributes({ 'auth.reason': reason });
              throw new HocuspocusAuthRejection(reason, error.data.detail ?? error.message);
            });
            if (payload.connectionConfig.isCancelled?.()) throw new HocuspocusAuthCancellation();
          }
          if (recentlyRemovedDocs !== undefined)
            await runRemovalRedirectGuard(name, {
              recentlyRemovedDocs,
              resolveFilePath: (name) => name,
              fileExists: documentExists,
            });
          if (payload.connectionConfig.isCancelled?.()) throw new HocuspocusAuthCancellation();
          const firstEditView = name !== SYSTEM_DOC_NAME && !hostOwned && !documentExists(name);
          if (firstEditView && !admitsFirstEditPage(name)) {
            if (options.notTextFiles?.holds(name) === true) {
              setActiveSpanAttributes({ 'auth.reason': COLLABORATION_REJECTION.documentNotText });
              throw new HocuspocusAuthRejection(
                COLLABORATION_REJECTION.documentNotText,
                `text document ${name} holds bytes that are not text`,
              );
            }
            incrementAuthDocDeleted();
            setActiveSpanAttributes({ 'auth.reason': 'doc-deleted' });
            throw new HocuspocusAuthRejection('doc-deleted', 'Document not found.');
          }
          runClientFormatGuard(name, parsed, fragmentFormat);
          runDocLineageGuard(name, parsed?.expectedDocLineageEpoch, {
            getLoadedDoc: (name) => hocuspocus.documents.get(name),
            getDurableEpoch: (name) => storage.docRegistry.currentEpochForName?.(name),
          });
          const tabSessionId = parsed?.tabSessionId;
          const runId = resolution.principal.sessionId
            ? `web-${resolution.principal.sessionId}`
            : tabSessionId
              ? `tab-${tabSessionId}`
              : `ws-${payload.socketId}`;
          const connectionIdentity = {
            runId,
            principalId: resolution.principal.id,
            writer: writer.actor,
            kind: 'human',
            tabSessionId,
            collaborationRoleHint: parsed?.collaborationRoleHint,
            socketId: payload.socketId,
            ...(serverStampsPresence(resolution.principal)
              ? {
                  [PRESENCE_STAMP]: {
                    principalId: resolution.principal.id,
                    displayName: principalDisplayName(resolution.principal),
                    ...(resolution.principal.displayImage === undefined
                      ? {}
                      : { image: resolution.principal.displayImage }),
                    tabSessionId: tabSessionId ?? payload.socketId,
                  } satisfies AuthenticatedAwarenessIdentity,
                }
              : {}),
          };
          Object.assign(payload.context, connectionIdentity);
          return firstEditView
            ? { ...connectionIdentity, ...firstEditViewContext() }
            : connectionIdentity;
        },
        async beforeHandleAwareness(payload) {
          const stamp = (payload.context as ConnectionContext | undefined)?.[PRESENCE_STAMP];
          if (stamp === undefined) return;
          stampHumanAwarenessStates(payload.states, stamp);
        },
        async beforeHandleMessage(payload) {
          if (
            payload.documentName !== SYSTEM_DOC_NAME &&
            fileConnectionAdmission(payload.context) === undefined
          )
            return;
          const message = new IncomingMessage(payload.update);
          message.readVarString();
          if (message.readVarUint() === MessageType.BroadcastStateless)
            throw new Error('The system channel is server-owned.');
        },
      },
      createServerObserverExtension({
        docExtensions,
        mdManager,
        schema,
        ...embeds,
        ...options.bridgeGuards,
        ...(options.lossRing === undefined ? {} : { lossRing: options.lossRing }),
        ...(options.parseEquivalenceMemo === undefined
          ? {}
          : { parseEquivalenceMemo: options.parseEquivalenceMemo }),
        admitAttachRetry: (documentName, document) =>
          admission.admit(admission.keysForResident(document, documentName), 'mutation'),
        attachExhausted: (_documentName, document) => admission.bridgeFailed(document),
      }),
    );
    hocuspocus.configuration.extensions.push(folderSyncSocket.authenticate);
    const systemConnection = await hocuspocus.openDirectConnection(SYSTEM_DOC_NAME);
    startupCleanup.push(() => systemConnection.disconnect());
    emitServerInfo();
    const execQueue = new ExecQueue(
      options.execQueueBound ?? EXEC_QUEUE_BOUND,
      EXEC_QUEUE_MAX_WAIT_MS,
      () => sessionManager.reviewIdleRelease(),
    );
    const refuseAssets = () => Promise.reject(new Error('Studio skill writes carry no assets.'));
    const exactUnload =
      residentClosing === undefined
        ? undefined
        : brainResidentUnload(hocuspocus, sessionManager, residentClosing);
    const unloadResident = async (
      name: string,
      removal?: ResidentRemoval,
      removed?: DocLifetime,
    ): Promise<void> => {
      const document = hocuspocus.documents.get(name);
      if (document === undefined || removal === undefined)
        return exactUnload === undefined
          ? closeBrainDocuments(hocuspocus, sessionManager, [name])
          : exactUnload(name, removal, removed);
      await admission.run(admission.keysForResident(document, name), 'unload', async () => {
        if (exactUnload !== undefined) return exactUnload(name, removal, removed);
        if (hocuspocus.documents.get(name) === document) markResidentRemoved(document, removal);
        await closeBrainDocuments(hocuspocus, sessionManager, [name]);
      });
    };
    const unloadUnboundResident = async (name: string): Promise<void> => {
      const document = hocuspocus.documents.get(name);
      if (document === undefined) return;
      await admission.run(admission.keysForResident(document, name), 'unload', async () => {
        await closeUnboundResidents(hocuspocus, sessionManager, residentClosing, [name]);
      });
    };
    const stopPageLineCrossings = localPageEditingLine
      ? storage.changeSignal.subscribeMarkdownBytes?.(
          (name, bytes, previousBytes, replacedOversizedListing) => {
            if (isReservedForUserTree(name) || !isPageDocumentName(docExtensions, name)) return;
            const over = isDocumentOverOpenByteLimit(bytes);
            if (
              over !== isDocumentOverOpenByteLimit(previousBytes) ||
              (!over && replacedOversizedListing)
            )
              broadcaster.signal('files', undefined, directoryScopeOf([name]));
            if (!over || !hocuspocus.documents.has(name)) return;
            void unloadResident(name).catch((error: unknown) =>
              getLogger('brain').warn(
                { err: error, documentName: name },
                'A page grown past the editing line was not closed',
              ),
            );
          },
        )
      : undefined;
    if (stopPageLineCrossings) startupCleanup.push(stopPageLineCrossings);
    let skillExec: ExecCallDeps | undefined;
    const execDeps = (): ExecCallDeps =>
      (skillExec ??= brainRuntimeExecDeps(
        {
          application,
          hocuspocus,
          unloadResident,
          settleReceivedEdits,
          execQueue,
          admission,
          ...(options.writeAdmission === undefined
            ? {}
            : { writeAdmission: options.writeAdmission }),
          linkGraph: links,
        },
        {
          storage,
          assetStore: options.assetStore ?? {
            put: refuseAssets,
            head: refuseAssets,
            delete: refuseAssets,
            get: refuseAssets,
          },
          maxDocBytes: options.maxDocBytes ?? Number.POSITIVE_INFINITY,
          ...(options.storesFiles === true ? { storesFiles: true } : {}),
        },
      ));
    runtimeExec = execDeps;
    const runSkillCommand = (request: ExecCallRequest) => runExecCall(execDeps(), request);
    const stopContentSignal = onAppended?.((docId) => {
      const name = registry.nameForId(docId);
      if (name !== undefined) broadcaster.noteContentChanged(name);
    });
    if (stopContentSignal) startupCleanup.push(stopContentSignal);
    const skillCopyConversion: SkillCopyConversionDeps | undefined = catalogSnapshot && {
      catalogSnapshot,
      folderGraph: () => registry.folderGraph(),
      readStoredHead: (name) => persistence.readStoredHead(name),
      run: (command, summary, expectedHeads, expectedFolders) =>
        runSkillCommand({
          command,
          session: 'skill-copy-sync',
          attribution: { actor: 'openknowledge-service', summary, writer: SYSTEM_ACTOR },
          expectedHeads,
          expectedFolders,
          deletes: 'none',
        }),
    };
    const ownedSkillCopySync =
      options.skillCopies === undefined &&
      skillCopyConversion &&
      onCatalogChange &&
      onAppended &&
      storage.skillCopyPlacements
        ? createSkillCopySync({
            ...skillCopyConversion,
            nameForId: (id) => registry.nameForId(id),
            onAppended,
            onCatalogChange,
            placements: storage.skillCopyPlacements,
          })
        : undefined;
    if (ownedSkillCopySync) startupCleanup.push(() => ownedSkillCopySync.close());
    const skillCopySync = options.skillCopies ?? ownedSkillCopySync;
    const skillProvenance =
      options.skillProvenance ??
      (storage.skillImports === undefined
        ? undefined
        : storedSkillProvenanceHost({
            records: storage.skillImports,
            ...(storage.skillBaselines === undefined ? {} : { baselines: storage.skillBaselines }),
          }));
    const recordSkillBaseline =
      options.recordSkillBaseline ??
      (storage.skillBaselines === undefined
        ? undefined
        : createSkillBaselineRecorder({ store: storage.skillBaselines, settle: async () => true }));
    const baselines = storage.skillBaselines;
    const readStoredSkillBaseline =
      baselines === undefined
        ? undefined
        : (request: { readonly baselineRef: string }) => readSkillBaseline(baselines, request);
    const skillStores = studioSkillStores(application, {
      runSkillCommand,
      ...(options.writeSkillAsset === undefined
        ? {}
        : { writeSkillAsset: options.writeSkillAsset }),
      ...(options.settleProjection === undefined
        ? {}
        : { settleProjection: options.settleProjection }),
      ...(recordSkillBaseline === undefined ? {} : { recordSkillBaseline }),
      ...(readStoredSkillBaseline === undefined
        ? {}
        : { readSkillBaseline: readStoredSkillBaseline }),
      readStoredHead: (name) => persistence.readStoredHead(name),
      exclusiveSkillWrite: (write) => execQueue.enter(write),
      ...(skillCopySync === undefined ? {} : { skillCopies: skillCopySync }),
      ...(options.localSkills === undefined ? {} : { localSkills: options.localSkills }),
      ...(skillProvenance === undefined ? {} : { skillProvenance }),
      ...(options.localSkillImports === undefined
        ? {}
        : { localSkillImports: options.localSkillImports }),
    });
    const listingRevision =
      options.storageWriteSequence === undefined
        ? undefined
        : listingRevisionOf(
            options.listingEpoch ?? serverInstanceId,
            options.storageWriteSequence,
            storage.changeSignal,
          );
    const fileItems: FileItemOptions = {
      stats: application.documentCorpusReadService,
      pageExists: pageExistsIn(application.docRegistry),
      ...(localPageEditingLine && {
        resolveLaggingPageIdentity: (facts, version, identity) => {
          if (
            isReservedForUserTree(facts.docName) ||
            !isPageDocumentName(docExtensions, facts.docName)
          )
            return identity;
          const epoch = application.docRegistry.currentEpochForName?.(facts.docName);
          if (
            application.docRegistry.idForName(facts.docName) !== facts.id ||
            (epoch !== undefined && epoch !== version.epoch)
          )
            return undefined;
          if (!isDocumentOverOpenByteLimit(identity.size)) return identity;
          const projectedBytes = storage.changeSignal.projectedMarkdownBytesCovering?.(
            facts.id,
            version,
          );
          if (projectedBytes !== undefined) {
            if (identity.isCurrent === undefined) return { ...identity, size: projectedBytes };
            if (!isDocumentOverOpenByteLimit(projectedBytes) && !identity.isCurrent())
              return 'refresh';
          }
          return {
            ...identity,
            markListed: () =>
              storage.changeSignal.observeOversizedMarkdownListing?.(facts.id, version),
          };
        },
      }),
      ...(options.failedStoredTextFileConversions === undefined
        ? {}
        : { failedConversionAssetIds: options.failedStoredTextFileConversions }),
      ...(options.pageIdentityFallback === undefined
        ? {}
        : { pageIdentityFallback: options.pageIdentityFallback }),
      ...(options.assetDownloadLinks === undefined
        ? {}
        : { downloadLinks: options.assetDownloadLinks }),
    };
    const documentItemOptions = {
      registry: application.docRegistry,
      ...fileItems,
    };
    const documentItem = createDocumentItemReader(documentItemOptions);
    const documentItemsById = createDocumentItemsByIdReader(documentItemOptions);
    const keyedChanges = createKeyedChanges(
      options.keyedChangeLedger === undefined ? {} : { ledger: options.keyedChangeLedger },
    );
    const httpApi = createBrainHttp(application, {
      keyedChanges,
      ...(options.writeAdmission === undefined ? {} : { writeAdmission: options.writeAdmission }),
      editorOpenByteLimit,
      ...(options.uploadFile === undefined ? {} : { uploadFile: options.uploadFile }),
      resolver: options.principalResolver,
      origin: options.origin,
      isOriginAllowed: options.isOriginAllowed,
      ...(options.admitApiOrigin === undefined ? {} : { admitOrigin: options.admitApiOrigin }),
      serverInstanceId,
      ...(options.assetSurface === undefined ? {} : { assetSurface: options.assetSurface }),
      ...(options.runtimeVersion === undefined ? {} : { runtimeVersion: options.runtimeVersion }),
      ...(options.collabClients === undefined ? {} : { collabClients: options.collabClients }),
      currentDiskAckSVs: () => broadcaster.getLatestDiskAckSVsAsBase64(),
      ...(options.currentBranch === undefined ? {} : { currentBranch: options.currentBranch }),
      ...(options.folderSyncState === undefined
        ? {}
        : { folderSyncState: options.folderSyncState }),
      ...(options.legacyConflictRecords === undefined
        ? {}
        : { legacyConflictRecords: options.legacyConflictRecords }),
      ...(options.unmatchedApi === undefined ? {} : { unmatchedApi: options.unmatchedApi }),
      ...(options.rebuildBackup === undefined ? {} : { rebuildBackup: options.rebuildBackup }),
      ...(options.setAsideBrainDatabase === undefined
        ? {}
        : { setAsideBrainDatabase: options.setAsideBrainDatabase }),
      ...(options.earlierBrainDatabases === undefined
        ? {}
        : { earlierBrainDatabases: options.earlierBrainDatabases }),
      ...(options.brainCapabilities === undefined
        ? {}
        : { brainCapabilities: options.brainCapabilities }),
      folderSync: folderSyncAdmission,
      linkGraph: links !== undefined,
      agentThreads: options.agentThreads === true,
      ...(options.localTrash === undefined || catalogTrash === undefined
        ? {}
        : { contentTrashRetentionDays: catalogTrashRetentionDays(catalogTrash) }),
      admission: {
        async admit(_request, resolution) {
          return resolution.outcome === 'resolved';
        },
      },
    });
    const authorizePublicApi =
      (
        principal?: ResolvedPrincipalResolution,
        {
          actionAccess,
          writer,
          creator,
          getAuthorization,
        }: {
          readonly actionAccess?: BrainPermissionAccess | undefined;
          readonly writer?: WriterActor | undefined;
          readonly creator?: ForwardedCreator | undefined;
          readonly getAuthorization?: BrainAccessDecisionRead | undefined;
        } = {},
      ): BrainPublicAuthorizer =>
      async (request) => {
        const resolution =
          principal ??
          (await options.principalResolver.resolve({
            transport: 'http',
            headers: Object.fromEntries(request.headers),
          }));
        if (resolution.outcome !== 'resolved') return resolution;
        return {
          outcome: 'resolved',
          context: {
            workspaceId: options.projectId ?? LOCAL_BRAIN_ALIAS,
            ...(actionAccess === undefined ? {} : { actionAccess }),
            actor: { kind: 'principal', id: resolution.principal.id },
          },
          principal: resolution.principal,
          ...(resolution.client === undefined ? {} : { client: resolution.client }),
          ...(writer === undefined ? {} : { writer }),
          ...(creator === undefined ? {} : { creator }),
          ...(getAuthorization === undefined ? {} : { getAuthorization }),
        };
      };
    const publicApiBrain: BrainIdOptions &
      BrainAuthorizationOptions &
      BrainCallSemanticsOptions &
      Pick<BrainFamilyOptions, 'onAbandoned'> = {
      projectId: options.projectId ?? LOCAL_BRAIN_ALIAS,
      acceptLocalAlias: options.acceptLocalAlias ?? false,
      authorize: authorizePublicApi(),
      ...(options.publicApiSemantics === undefined
        ? {}
        : { semantics: options.publicApiSemantics }),
      ...(options.onAbandonedPublicApiWork === undefined
        ? {}
        : { onAbandoned: options.onAbandonedPublicApiWork }),
    };
    const trashRetentionDays =
      catalogTrash === undefined ? undefined : catalogTrashRetentionDays(catalogTrash);
    const managesBrainFiles = options.singleFilePreview !== true;
    const familySource: BrainFamiliesSource = {
      application,
      keyedChanges,
      ...(options.documentEditIdempotency === undefined
        ? {}
        : { documentEditIdempotency: options.documentEditIdempotency }),
      server: brainServerOf({
        serverInstanceId,
        runtimeVersion: options.runtimeVersion ?? CLIENT_RUNTIME_VERSION_FALLBACK,
        comments: options.servesComments === true,
        search: application.searchService !== undefined,
        uploads: managesBrainFiles && options.assetSurface?.upload === true,
        uploadLimits: managesBrainFiles ? options.assetSurface?.uploadLimits : undefined,
        trashRetentionDays: managesBrainFiles ? trashRetentionDays : undefined,
        deleteUndo: managesBrainFiles && catalogTrash !== undefined,
        linkGraph: links !== undefined,
        agentThreads: options.agentThreads === true,
        skillMoves:
          managesBrainFiles && options.serverSkillMoves === true && skillStores !== undefined,
        collaborationKeepAlive: options.collaborationKeepAlive,
        editorOpenByteLimit,
      }),
      websiteTransport: options.websiteTransport,
      fileItems,
      ...(listingRevision === undefined ? {} : { listingRevision }),
      documentItem,
      agentPresence,
      ...(storage.namespaceRepository === undefined
        ? {}
        : { namespace: storage.namespaceRepository }),
      ...(storage.capacity === undefined ? {} : { capacity: storage.capacity }),
      ...(storage.spaceReader === undefined ? {} : { spaceReader: storage.spaceReader }),
      ...(skillStores === undefined ? {} : { skillStores }),
      ...(options.localSkills === undefined ? {} : { localSkills: options.localSkills }),
      ...(skillProvenance === undefined ? {} : { skillProvenance }),
      ...(options.brainSettings === undefined ? {} : { settings: options.brainSettings }),
      ...(links === undefined ? {} : { links }),
      ...(writeAdviceLinks === undefined
        ? {}
        : { orphanHints: { links: writeAdviceLinks, gate: createWriteAdvisoryGate() } }),
      ...(catalogTrash === undefined ? {} : { catalogTrash }),
      ...(options.localTrash === undefined ? {} : { localTrash: options.localTrash }),
      folderSyncAdmission,
      ...(storage.folderSync === undefined
        ? {}
        : {
            folderSync: {
              store: observeFolderSyncRevocations(storage.folderSync, folderSyncAdmission),
              execution: options.folderSyncExecution ?? NO_FOLDER_SYNC_EXECUTION,
              service: createRuntimeFolderSyncService({
                docExtensions,
                projectId: options.projectId ?? LOCAL_BRAIN_ALIAS,
                store: storage.folderSync,
                execution: options.folderSyncExecution ?? NO_FOLDER_SYNC_EXECUTION,
                registry,
                persistence,
                admission,
                hocuspocus,
                sessionManager,
                settleReceivedEdits,
                ...(exactUnload === undefined ? {} : { unloadExactResident: exactUnload }),
                ...(application.settleExecCommit === undefined
                  ? {}
                  : { settle: application.settleExecCommit }),
                corpus: application.documentCorpusReadService,
                renameCandidateBudget: application.renameCandidateBudget,
                ...(options.maxDocBytes === undefined ? {} : { maxDocBytes: options.maxDocBytes }),
                ...(options.renameCandidateReader === undefined
                  ? {}
                  : { renameCandidateReader: options.renameCandidateReader }),
                ...(options.folderSyncAssets === undefined
                  ? {}
                  : { assets: options.folderSyncAssets }),
                ...(options.assetStore === undefined
                  ? {}
                  : {
                      storeFile: async (file) => {
                        const storeFile = startedExec().commit.storeFile;
                        if (storeFile === undefined)
                          throw new Error('folder sync cannot store attachment bytes');
                        await storeFile(file);
                      },
                    }),
              }),
            },
          }),
      ...(options.fetch === undefined ? {} : { fetch: options.fetch }),
      ...(options.uploadFile === undefined ? {} : { uploadFile: options.uploadFile }),
      ...(options.answerUploadRequest === undefined
        ? {}
        : { answerUploadRequest: options.answerUploadRequest }),
    };
    const createPublicApiFamilies = (
      family: Partial<BrainFamilyOptions> = {},
      host: BrainFamiliesHost = {},
    ): BrainPublicApiFamilies =>
      createBrainPublicApiFamilies(familySource, { ...publicApiBrain, ...family }, host);
    const publicApiFamilies = createPublicApiFamilies();
    const routePublicApi =
      (families: BrainPublicApiFamilies) =>
      (
        request: Request,
        principal?: ResolvedPrincipalResolution,
        actions?: Omit<RequestPrincipalBindings, 'principal'> & {
          readonly writer?: WriterActor;
          readonly creator?: ForwardedCreator;
          readonly getAuthorization?: BrainAccessDecisionRead;
        },
      ) => {
        sessionManager.reviewIdleRelease();
        const path = new URL(request.url).pathname;
        const family = brainPublicApiFamilyOf(path);
        if (family !== undefined) {
          const served = families[family];
          if (served === undefined)
            return answerUndispatchedPublicApi(request, () => publicApiRouteNotFound());
          const actionAccess =
            actions?.actionAccess === undefined
              ? undefined
              : publicBrainActions(actions.actionAccess);
          const authorize =
            principal === undefined
              ? undefined
              : authorizePublicApi(principal, {
                  actionAccess,
                  writer: actions?.writer,
                  creator: actions?.creator,
                  getAuthorization: actions?.getAuthorization,
                });
          return withBrainActionScope(actionAccess, () =>
            brainPublicApiBoundary(request, served, authorize),
          );
        }
        const {
          getAuthorization: _decisionForPublicApi,
          writer: _writerForPublicApi,
          creator: _creatorForPublicApi,
          ...bindings
        } = actions ?? {};
        return httpApi.fetch(request, { principal, ...bindings });
      };
    const abort = new AbortController();
    const reconcileStoredHeads = () =>
      storage.collaborationPersistence.reconcileStoredHeads?.(abort.signal);
    const maintenanceAfter = options.maintenanceAfter;
    const maintenance = (
      maintenanceAfter === undefined
        ? Promise.resolve(reconcileStoredHeads())
        : Promise.race([
            maintenanceAfter,
            new Promise<void>((resolve) =>
              abort.signal.addEventListener('abort', () => resolve(), { once: true }),
            ),
          ]).then(() => (abort.signal.aborted ? undefined : reconcileStoredHeads()))
    ).catch((error) =>
      getLogger('brain').error({ err: error }, 'Stored head reconciliation failed'),
    );
    let destroyPromise: Promise<void> | undefined;
    return {
      maintenance,
      deriveLossReporter,
      destroy() {
        destroyPromise ??= (async () => {
          shutdownDeadline = Date.now() + shutdownTimeoutMs;
          closing = true;
          abort.abort();
          const errors: unknown[] = [];
          const steps = [
            () => lease.markDraining(),
            () => stopMaintenance(maintenance, Math.max(1, Math.floor(shutdownTimeoutMs / 4))),
            () => stopStoredLinkSignals?.(),
            () => storedLocalTargets?.close(),
            () => ownedSkillCopySync?.close(),
            () => stopPageLineCrossings?.(),
            () => stopContentSignal?.(),
            () => embedRefresh?.close(),
            () => broadcaster.destroy(),
            () => agentPresence.destroy(),
            () => sessionManager.closeAll(),
            () => releasedGrace?.destroy(),
            () => systemConnection.disconnect(),
            () => hocuspocus.closeConnections(),
            () =>
              storage.collaborationPersistence.drain?.(
                BRAIN_DOCUMENT_DRAIN_TIMEOUT_MS,
                drainOptions(true),
              ),
            async () => {
              const unloaded = await Promise.allSettled(
                [...hocuspocus.documents.values()].map((document) =>
                  hocuspocus.unloadDocument(document),
                ),
              );
              for (const result of unloaded)
                if (result.status === 'rejected') errors.push(result.reason);
            },
            () => awarenessUpkeep?.destroy(),
            () => detachSettlement?.(),
            () => admission.destroy(),
            () => stopTrackingTextNames(),
            () => lease.release(),
          ];
          for (const step of steps) {
            try {
              await step();
            } catch (error) {
              errors.push(error);
            }
          }
          if (errors.length > 0) throw new AggregateError(errors, 'Project shutdown failed');
        })();
        return destroyPromise;
      },
      hocuspocus,
      residentContentDocuments,
      admission,
      withConditionalDocuments: <T>(
        request: ConditionalDocumentsRequest,
        work: (owned: OwnedConditionalDocuments) => Promise<T>,
      ): Promise<ConditionalDocumentsResult<T>> =>
        withConditionalDocuments(
          {
            admission,
            hocuspocus,
            closeSessions: (name) => sessionManager.closeAllForDoc(name),
          },
          request,
          work,
        ),
      cc1Broadcaster: broadcaster,
      emitServerInfo,
      agentPresence,
      application,
      fileItems,
      documentItem,
      documentItemsById,
      execQueue,
      ...(options.writeAdmission === undefined ? {} : { writeAdmission: options.writeAdmission }),
      ...(options.readsAwaitOpen === undefined ? {} : { readsAwaitOpen: options.readsAwaitOpen }),
      ...(options.remoteShell === undefined ? {} : { remoteShell: options.remoteShell }),
      skillCopySync,
      ...(skillCopyConversion === undefined
        ? {}
        : {
            convertSkillCopies: (rows: readonly RecordedSkillCopy[], finish: () => Promise<void>) =>
              convertRecordedSkillCopies(skillCopyConversion, rows, finish),
          }),
      skillStores,
      linkGraph: links,
      localFilesChanged: (relPaths: readonly string[]) => {
        broadcaster.signal('files', undefined, directoryScopeOf(relPaths));
        broadcaster.signal('local-targets');
      },
      resolveEmbed: embeds?.resolveEmbed,
      handleConnection: (
        socket: Parameters<typeof hocuspocus.handleConnection>[0],
        request: Parameters<typeof hocuspocus.handleConnection>[1],
        principal: ConnectionPrincipal,
        lifecycle: BrainConnectionOptions = {},
      ): BrainConnection => {
        const negotiation = pageOpenLimitProtocol(socket, principal.documentId !== undefined);
        const connection = hocuspocus.handleConnection(negotiation.socket, request, {
          [CONNECTION_PRINCIPAL]: principal,
          [CONNECTION_LIFECYCLE]: lifecycle,
        } satisfies ConnectionContext);
        // UPSTREAM(@hocuspocus/server@4.6.0): ClientConnection arms its idle check in its constructor and offers no option to build one without it.
        if (lifecycle.hibernatable) clearInterval(connection.pingInterval);
        return {
          handleMessage(data) {
            negotiation.receive(data);
            connection.handleMessage(data);
          },
          handleClose() {
            negotiation.clear();
            connection.handleClose();
          },
        };
      },
      createPublicApiFamilies,
      folderSyncAdmission,
      servedPublicApi: brainPublicApiFamilies(publicApiFamilies),
      unloadResident,
      unloadUnboundResident,
      settleReceivedEdits,
      ...(residentClosing === undefined
        ? {}
        : {
            retirePendingResidents: () => residentClosing.retirement.drain(),
            pendingResidentRetirements: () => residentClosing.retirement.report(),
          }),
      httpApi: routePublicApi(publicApiFamilies),
      withHostFamilies: (hosted: BrainPublicApiFamilies) => {
        const families = { ...publicApiFamilies, ...hosted };
        return {
          httpApi: routePublicApi(families),
          servedPublicApi: brainPublicApiFamilies(families),
        };
      },
      servedApiRoutes: servedApiRoutes(httpApi),
    };
  } catch (error) {
    const errors: unknown[] = [error];
    for (const cleanup of [...startupCleanup.reverse(), () => lease.release()]) {
      try {
        await cleanup();
      } catch (cleanupError) {
        errors.push(cleanupError);
      }
    }
    if (errors.length > 1)
      throw new AggregateError(errors, 'Project initialization and cleanup failed');
    throw error;
  }
}

export type BrainRuntime = Awaited<ReturnType<typeof createBrainRuntime>>;
