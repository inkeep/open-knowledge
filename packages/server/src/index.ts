export { getRequestListener as fetchRequestListener } from '@hono/node-server';
export type { Principal } from '@inkeep/openknowledge-core';
export { TEST_LOOP_CORE_MARKER } from '@inkeep/openknowledge-core';
export type { BrainPublicApiFamily } from '@inkeep/openknowledge-core/public-api/brain-routes';
export {
  GitDirAccessError,
  MalformedGitPointerError,
} from '@inkeep/openknowledge-core/shadow-repo-layout';
export {
  type AgentHostServer,
  type AgentHostServerOptions,
  startAgentHostServer,
} from './acp/agent-host-server.ts';
export { acpCatalogBody, acpModelsBody } from './acp/catalog-response.ts';
export { acpWriter, writeDocumentThroughEdit } from './acp/document-write.ts';
export { type StreamedChunk, streamedChunkOf } from './acp/event-log-bounds.ts';
export { createAcpHarnessAvailabilityProbe } from './acp/harness-availability.ts';
export {
  describeRuntime,
  ensureManagedRuntime,
  findManagedRuntime,
  RuntimeInstallError,
  runtimeDownloadSupported,
} from './acp/managed-runtime.ts';
export {
  type CodexMcpServer,
  codexTerminalSessionArgs,
} from './acp/model-discovery/codex-context.ts';
export { sandboxEscalatingAgent } from './acp/permissions.ts';
export {
  AcpRegistry,
  createBrainAcpRegistry,
  FEATURED_AGENT_IDS,
  registryPlatformKey,
  testAgentsFileFromEnv,
} from './acp/registry.ts';
export { type InstallLog, stagedInstall } from './acp/staged-install.ts';
export {
  AcpThreadManager,
  type AcpThreadManagerOptions,
  type AgentBrainCli,
  type AgentCliSandboxAccess,
  buildOpenKnowledgeMcpStdioCommand,
  type HarnessManagedMcpEntryHit,
  MAX_ACP_THREADS,
} from './acp/thread-manager.ts';
export {
  acpThreadStoreRoots,
  acpThreadsDir,
  isMintedThreadId,
  ThreadPersistenceStore,
} from './acp/thread-persistence.ts';
export { attachAcpThreadSocket } from './acp/thread-socket.ts';
export { captureEffect, type EffectValue, MAX_EFFECT_DELTA_CHARS } from './activity-log.ts';
export { AGENT_ID_MAX_LEN, AGENT_ID_RE, toBroadcasterKey, validateAgentId } from './agent-id.ts';
export { AgentPresenceBroadcaster, BROADCASTER_EVICTION_MS } from './agent-presence.ts';
export {
  type ObserveReadinessInput,
  observeReadiness,
  type ReadinessObservationLogger,
} from './agent-registry-gate.ts';
export {
  collectServerHostSnapshot,
  createServerProbeResolver,
  type ServerProbeOptions,
} from './agent-registry-probes.ts';
export {
  AGENT_WRITE_ORIGIN,
  type AgentDirectConnection,
  AgentSessionCapacityError,
  type AgentSessionIdentity,
  AgentSessionManager,
  applyAgentMarkdownWrite,
  CONCURRENT_REPLACE_WINDOW_MS,
  colorFromSeed,
  iconFromClientName,
  MAX_AGENT_SESSIONS,
  MIN_EVICTABLE_IDLE_MS,
} from './agent-sessions.ts';
export {
  APP_SHELL_ORIGIN,
  admitDevPageOrigin,
  isAllowedApiOrigin,
  isOpaqueOrigin,
} from './api-origin.ts';
export {
  type AssetByteSource,
  createStoreServeMiddleware,
  serveAssetBytes,
} from './asset-serve-layer.ts';
export {
  type AssetServeFilter,
  createAssetServeMiddleware,
  type SirvLikeMiddleware,
} from './asset-serve-middleware.ts';
export {
  type AssetServeHeaders,
  type AssetServePlan,
  type AssetServePlanInput,
  decideRangeRequest,
  planAssetServe,
  type RangeDecision,
  type RangeRequestInput,
} from './asset-serve-plan.ts';
export { type AssetStreamSource, serveAssetResponse } from './asset-serve-web.ts';
export {
  formatAuthRejectionWire,
  HOCUSPOCUS_AUTH_REJECTION_REASONS,
  HocuspocusAuthRejection,
  type HocuspocusAuthRejectionReason,
  type HocuspocusAuthToken,
  HocuspocusAuthTokenSchema,
  isHocuspocusAuthRejectionReason,
  LINEAGE_EPOCH_KEY,
  parseAuthRejectionWire,
  parseHocuspocusAuthToken,
} from './auth-token-schema.ts';
export { AutoStartDisabledError } from './autostart.ts';
export {
  type BacklinkEntry,
  BacklinkIndex,
  type ExtractedWikiLink,
  extractWikiLinksFromMarkdown,
  type HubEntry,
  isOrphanMode,
  ORPHAN_MODES,
  type OrphanMode,
} from './backlink-index.ts';
export {
  SERVER_TELEMETRY_SHUTDOWN_STEPS,
  type ServerBootTelemetry,
  startServerBootTelemetry,
} from './boot-telemetry.ts';
export {
  type BrainAssetInventory,
  createBrainAssetInventory,
} from './brain-asset-inventory.ts';
export { NestedBrainScopeError } from './brain-content-scope.ts';
export {
  brainShuttingDownResponse,
  brainStillOpeningResponse,
} from './brain-held-request-answer.ts';
export { ROLLBACK_ORIGIN } from './brain-history.ts';
export {
  prepareBrainLogsDir,
  prepareSpawnBrainLogsDir,
} from './brain-logs-retention.ts';
export {
  BRAIN_OPEN_FAILED_TYPE,
  BrainOpenRefusal,
} from './brain-open-refusal.ts';
export { RETIRING_BRAIN_ROUTES } from './brain-retiring-routes.ts';
export {
  type BrainSettingsFileStore,
  brainSettingsFileStore,
  type SettingsFileStore,
  settingsFileStore,
  type ThisComputersSettingsFileStore,
} from './brain-settings-file-store.ts';
export type { PrecomputedParse } from './bridge-intake.ts';
export {
  type BundleId,
  type ResolveBundledSkillDirOptions,
  resolveBundledSkillDir,
} from './build-skill-zip.ts';
export {
  CC1_CONTRACT_VERSION,
  CC1_DEBOUNCE_MS,
  CC1Broadcaster,
  isLinkIndexExcludedDoc,
  isManagedArtifactDoc,
  isReservedForUserTree,
  isSystemDoc,
  SYSTEM_DOC_NAME,
} from './cc1-broadcast.ts';
export {
  type HiddenWindowsConsoleOptions,
  withHiddenWindowsConsole,
} from './child-process-windows-hide.ts';
export {
  COLLAB_UPGRADE_ROUTES,
  type CollaborationHost,
  type CollaborationHostOptions,
  createCollaborationHost,
  KEEPALIVE_PRESENCE_REFRESH_MS,
  parseKeepaliveConnectionId,
} from './collaboration-host.ts';
export type { PersistedCommentsOptions } from './comments/repository.ts';
export {
  applyCommittedPublication,
  type CommittedPublicationEmbeds,
  pairedStagedWritePublisher,
} from './committed-publication.ts';
export {
  brainDirOfLockDir,
  getLocalDir,
  resolveLockDir,
} from './config/paths.ts';
export { MCP_SERVER_NAME } from './constants.ts';
export {
  AmbiguousIgnoreDirectoryError,
  type ContentDiscoveryFilter,
  type ContentDiscoverySnapshot,
  type ContentFilter,
  type ContentFilterOptions,
  createContentFilter,
  createContentFilterAsync,
  GIT_EXCLUDE_PROBES_ALLOWANCE_MS,
  IGNORE_POLICY_UNAVAILABLE_ERRNOS,
  IgnorePolicyUnavailableError,
  isAlwaysSkipFile,
  isLocalOnlyViewPath,
  isNeverSyncedInboundFolder,
  isNeverSyncedInboundPath,
  isOpenKnowledgeSidecarPath,
  isPathAlwaysWithheld,
  isPathWithheldFromReads,
  isSkillBundlePathWithheld,
  type LiveContentFilter,
  NonRegularIgnoreFileError,
  pathHasBuiltinSkipSegment,
  type RebuildResult as ContentFilterRebuildResult,
  readGitCommonDirAsync,
  secretFileHeadAt,
} from './content-filter.ts';
export { safeContentPath } from './content-path.ts';
export {
  contributorCount,
  formatContributorsFrom,
  recordContributor,
  restoreContributors,
  swapContributors,
} from './contributor-tracker.ts';
export {
  CURSOR_BUNDLE_PATHS_BY_PLATFORM,
  isPathWithinDir,
  resolveCursorBinaryDefault,
  resolveCursorSpawnInvocation,
} from './cursor-launch.ts';
export { FILE_WATCHER_ORIGIN } from './disk-content-intake.ts';
export { isSupportedAssetFile, isSupportedDocFile } from './doc-extensions.ts';
export type { MergeNoticeRecorder } from './doc-notices.ts';
// oxlint-disable-next-line typescript/no-deprecated -- Preserve the pre-existing public package export for compatibility.
export { encodedMarkdownDocumentBytes } from './document-size.ts';
export { seedEmptyFragment } from './empty-fragment-seed.ts';
export {
  reportOlderCopyKeptOut,
  reportReconcileBothKept,
  reportReconcileCheckFailed,
  reportReconcileKeptLive,
} from './external-change.ts';
export {
  createFileIntakeDeriveLossObserver,
  type FileIntakeDeriveLossObserver,
} from './file-intake-derive-loss.ts';
export { createFileLogger, flushFileLogger, getLogFilePath, getLogsDir } from './file-logger.ts';
export {
  type AsyncSubscription,
  assertNeverDiskEvent,
  classifyEvents,
  contentHash,
  type DiskEvent,
  evictStaleTrackerEntries,
  type FileIndexEntry,
  isSelfWrite,
  lastKnownHash,
  pathToDocumentPath,
  registerWrite,
  removeLastKnownHash,
  startWatcher,
  updateLastKnownHash,
  type WatcherHandle,
  writeTracker,
} from './file-watcher.ts';
export {
  type DiscoverBrainOptions,
  type DiscoverBrainResult,
  discoverBrain,
  type FolderLocationProbes,
  type FolderPickValidation,
  folderState,
  isSystemDirectory,
  REJECTION_REASON_COPY,
  type RejectionReason,
  type SensitivePathWarning,
  unsafeFolderLocation,
  type ValidateFolderPickOptions,
  validateFolderPick,
} from './folder-admission.ts';
export {
  createFolderRouteScope,
  type FolderDiscoveryRouteScope,
  type FolderEntryKind,
  type FolderRouteScope,
  type FolderRouteScopeOptions,
  fileRefusal,
  folderFileAt,
  type Utf8VerdictCache,
} from './folder-route-scope.ts';
export {
  assertFolderWritable,
  type FolderBranchCheck,
  type FolderSyncHold,
  FolderSyncPausedError,
} from './folder-sync-pause.ts';
export {
  classifyTrashError,
  extractTrashDetail,
  refuseUnsafeTrashLocation,
  type TrashItemRefusal,
} from './folder-trash-refusal.ts';
export {
  BRAIN_POLICY_ROOT_FAILURE_MESSAGES,
  BrainPolicyRootError,
  type FindEnclosingBrainRootResult,
  findEnclosingBrainRoot,
  isProjectRoot,
  resolveBrainPolicyRoot,
} from './fs/find-brain-root.ts';
export { isRelativePathOutsideRoot } from './fs/path-containment.ts';
export { isClientPathErrno } from './fs-safety.ts';
export {
  classifyFsPath,
  normalizeFsPath,
  tracedAppendFileSync,
  tracedAtomicFs,
  tracedCopyFile,
  tracedCp,
  tracedCreateWriteStream,
  tracedExchange,
  tracedFlush,
  tracedLink,
  tracedLinkSync,
  tracedMkdir,
  tracedMkdirSync,
  tracedMkdtemp,
  tracedRename,
  tracedRenameSync,
  tracedRm,
  tracedRmdir,
  tracedRmdirSync,
  tracedRmSync,
  tracedSymlinkSync,
  tracedUnlinkSync,
  tracedWriteFile,
  tracedWriteFileSync,
} from './fs-traced.ts';
export {
  compareSemver,
  type DeveloperToolShim,
  detectGit,
  developerToolGitShim,
  fallbackPaths,
  type GitDetected,
  type GitDetection,
  gitExecutable,
  isGitShimWithoutDeveloperTools,
  MIN_GIT_VERSION,
  parseGitVersion,
} from './git-preflight.ts';
export {
  createOsProbe,
  type ExecFileLike,
  INSTALLED_AGENTS_SCHEMES,
  type InstalledAgentScheme,
} from './handoff-api.ts';
export { waitForHeadBatchIdle } from './head-batch-idle.ts';
export {
  assertSafeBrainRoot,
  canonicalizeForCompare,
  FilesystemRootBrainError,
  HomeBrainRootError,
  inspectBrainForCleanup,
  isFilesystemRoot,
  isHomeDir,
  isVolumeRoot,
  type VolumeRootProbe,
} from './home-brain-root.ts';
export { type HostDocumentLocation, resolveHostDocumentFile } from './host-document-file.ts';
export { respondForbidden } from './http/api-boundary.ts';
export {
  API_CORS_ALLOW_HEADERS,
  API_CORS_ALLOW_METHODS,
  PUBLIC_API_CORS_ALLOW_METHODS,
  PUBLIC_API_CORS_EXPOSE_HEADERS,
} from './http/api-cors.ts';
export {
  answerUndispatchedPublicApi,
  brainPublicApiBoundary,
} from './http/brain-http-boundary.ts';
export {
  type ConfigApiNodeHandlerOptions,
  createConfigApiNodeHandler,
} from './http/config-api-node.ts';
export { SHELL_BUNDLE_PREFIXES } from './http/content-dispatch.ts';
export {
  type ApiProblemRecordOptions,
  errorResponse,
  type HttpErrorStatus,
  recordApiProblem,
} from './http/error-response.ts';
export { jsonResponseHeaders, problemResponse } from './http/fetch-response.ts';
export {
  admitRequestSurface,
  HEALTH_PROBE_PATH,
  type SurfaceAdmissionCaller,
  writeHealthResponse,
} from './http/http-app.ts';
export { problem } from './http/problem.ts';
export {
  createBrainPublicApiNodeHandler,
  createPublicApiFetch,
  createPublicApiNodeHandler,
  type LocalPublicApi,
  type PublicApiNodeHandlerOptions,
  recordRefusedPublicApiAccess,
} from './http/public-api-node.ts';
export { rememberRequestId, resolveRequestId, stampedRequestId } from './http/request-id.ts';
export { createShellServeMiddleware } from './http/shell-serve.ts';
export {
  type OidcIssuerResolverOptions,
  oidcIssuerResolver,
} from './identity/oidc-issuer-resolver.ts';
export {
  type ConnectionPrincipal,
  directoryResolver,
  type IdentityEvidence,
  LOCAL_PIN_PRINCIPAL_SOURCE,
  localPinResolver,
  type PrincipalResolution,
  type PrincipalResolver,
  principalDisplayName,
  type RequestPrincipalBindings,
  type ResolvedClient,
  type ResolvedPrincipal,
  type ResolvedPrincipalResolution,
} from './identity/principal-resolver.ts';
export {
  type ActorRequest,
  folderSyncActor,
  personActor,
  resolveActor,
  SYSTEM_ACTOR,
  type WriterActor,
} from './identity/resolve-actor.ts';
export type { RunClientInfo } from './identity/run-binding.ts';
export {
  type AttachIdleShutdownOptions,
  attachCollabClientCounter,
  attachIdleShutdown,
  type CollabClientCounter,
  type IdleShutdownHandle,
} from './idle-shutdown.ts';
export { scanInPlaceSkillDirs, skillRootPathsFor } from './in-place-skills.ts';
export {
  type AdmitPageOrigin,
  admitRequestOrigin,
  brainMcpOriginRefusal,
  getIngressContext,
  HOST_NOT_ADMITTED_REMEDIATION,
  hasForwardingHeaders,
  type IngressRequestContext,
  isBrainMcpOriginAdmitted,
  isHostAdmitted,
  isHttpOrigin,
  isOriginAdmitted,
  isPeerAdmitted,
  type OriginAdmission,
  SCHEME_NOT_ADMITTED_REMEDIATION,
  tripsForwardedHeaderTripwire,
} from './ingress-policy.ts';
export {
  type InitContentResult,
  initContent,
} from './init-brain.ts';
export {
  createLocalAssets,
  type LocalAssetRoute,
  type LocalAssets,
  type LocalAssetsOptions,
  localAssetRouteOf,
} from './local-assets.ts';
export {
  admitLocalRetireRequest,
  createLocalRetireEndpoint,
  type LocalRetireEndpoint,
  publishRetireSecret,
  RETIRE_SECRET_FILE,
  readRetireSecret,
  readShutdownReceipt,
  removeRetireSecret,
  retireSecretMatches,
  retireSecretPath,
  SHUTDOWN_RECEIPT_FILE,
  type ShutdownReceipt,
  shutdownReceiptPath,
  writeShutdownReceipt,
} from './local-retire.ts';
export {
  type RetireDeps,
  type RetireOutcome,
  type RetireRefusal,
  retireLocalServer,
} from './local-retire-client.ts';
export {
  createLocalMachineServices,
  type LocalMachineServices,
  type LocalMachineServicesOptions,
} from './local-server-api/machine-services.ts';
export { createLocalServerApi, type LocalServerApiOptions } from './local-server-api.ts';
export type { LocalUploads } from './local-uploads.ts';
export { createLocalWriteTargets } from './local-write-targets.ts';
export {
  createTestLogger,
  getLogger,
  installTestLoggers,
  type LoggerFactoryConfig,
  loggerFactory,
  PinoLogger,
  type PinoLoggerConfig,
} from './logger.ts';
export { isAllowedWorkspaceHostHeader, isLoopbackAddress } from './loopback.ts';
export {
  LossCaptureRing,
  lossCaptureCurrentPath,
  lossCapturePreviousPath,
} from './loss-capture.ts';
export { getMachineId, machineIdFilePath } from './machine-id.ts';
export {
  type RenameRewriteResult,
  rewriteMarkdownLinksForDocumentRename,
  rewriteWikiLinksForDocumentRename,
} from './managed-rename-rewrite.ts';
export type { MarkdownParseEmbedResolver } from './markdown-parse.ts';
export {
  type AgentIdentity,
  MCP_SESSION_ID_HEADER,
  MCP_SESSION_NAME_HEADER,
  sanitizeClientName,
} from './mcp/agent-identity.ts';
export { LOCAL_BRAIN_SCOPE } from './mcp/brain/shared/brain.ts';
export {
  getMetrics,
  handleCollabSocketError,
  incrementCatalogMutationFenceRejected,
  incrementCollabSocketFilteredError,
  incrementDbBusyRetry,
  incrementHeadMirrorGuardRejection,
  incrementHeadMirrorProjectionError,
  incrementHeadMirrorReclaimError,
  incrementHeadMirrorSweepError,
  incrementKeyframeWriteError,
  incrementLedgerAppendDiscarded,
  incrementLedgerAppendError,
  incrementLedgerAppendRedundantSkip,
  incrementLedgerAppendRefusal,
  incrementLedgerAppendRetry,
  incrementLedgerRedundancyCheckError,
  incrementReplayGapDetected,
  incrementReplayGapPhantoms,
  incrementServerObserverFire,
  incrementWriterLeaseLost,
  type ReconciliationMetrics,
  recordHeadMirrorSweepDurationMs,
  recordLedgerAppendLagMs,
  resetMetrics,
} from './metrics.ts';
export {
  MissingOpenKnowledgeConfigError,
  type MissingOpenKnowledgeConfigKind,
  missingOpenKnowledgeConfigMessage,
} from './missing-openknowledge-config-error.ts';
export {
  createMutationGate,
  type MutationGate,
  type WriteAdmission,
  type WriteAdmissionCall,
  type WriteWaitBudget,
} from './mutation-gate.ts';
export {
  type NativeFolderEvent,
  type NativeFolderSubscribeOptions,
  type NativeFolderSubscription,
  subscribeNativeFolderChanges,
} from './native-folder-changes.ts';
export { precomputeParse } from './parse-pool.ts';
export {
  type LocalPrincipal,
  LocalPrincipalNotReplacedError,
  type LocalPrincipalNotReplacedStage,
  LocalPrincipalUnreadableError,
  loadPrincipal,
} from './principal.ts';
export { isProcessAlive, isValidLockPid } from './process-alive.ts';
export {
  assessLockHolder,
  classifyLockHolder,
  isLockFromThisMachine,
  type LockHolderAssessment,
  type LockHolderIdentity,
  type LockHolderVerdict,
  type LockOwnerFields,
  type ProcessStart,
  type ProcessStartCause,
  type ProcessStartReader,
  type ProcessStartToken,
  parseProcessStartToken,
  processStartToken,
  readBootStartedAtMs,
  readProcessStart,
  recordsLockOwner,
  registerNativeProcessStartReader,
  TOKEN_TOLERANCE_MS,
  type UnverifiedLockHolderCause,
  verdictHoldsLock,
} from './process-identity.ts';
export {
  acquireProcessLock,
  isTransientLockFileError,
  LOCK_FILE_ACCESS_REMEDY,
  type LockName,
  type LockRemoval,
  lockBaseUrl,
  lockFilePath,
  lockKindFromEnv,
  markProcessLockDraining,
  ProcessLockCollisionError,
  ProcessLockFileError,
  type ProcessLockHandle,
  type ProcessLockMetadata,
  type ReadProcessLockResult,
  readProcessLock,
  readProcessLockDetailed,
  releaseProcessLock,
  removeLockIfUnchanged,
  toProcessLockMetadata,
  updateProcessLockPort,
} from './process-lock.ts';
export {
  createProbeFailureReporter,
  discoverLockDirs,
  isDefunctProcess,
  isLockProcessRunning,
  type LockProcessScan,
  type ProcessProbeFailure,
  type ProcessProbeOptions,
  type ProcessState,
  type ProcessTableRow,
  type ProcessUsage,
  parseProcessTableLine,
  processCommand,
  processUsage,
  readProcessState,
  readProcessTable,
  scanLockProcesses,
} from './process-scan.ts';
export type {
  BrainSettingsFamilyContext,
  BrainSettingsHost,
  BrainSettingsService,
} from './public-api/brain-settings.ts';
export {
  type PublicApiServedProcedures,
  publicApiRouteNotFound,
  READ_TIMEOUT_MS,
  ServerShuttingDownError,
} from './public-api/handler.ts';
export {
  brainPublicApiFamilyOf,
  composePublicApiHosts,
  type PublicApiFetch,
  type PublicApiHost,
  type PublicApiRouteLabels,
} from './public-api/host.ts';
export type {
  LocalBrainDetails,
  LocalBrainDetailsChange,
  LocalBrainIdentity,
} from './public-api/local-brain.ts';
export {
  assertServedWritesGated,
  type LocalCallSemantics,
  type LocalCallSemanticsOptions,
} from './public-api/local-call-semantics.ts';
export { localEndpointStateAnswer } from './public-api/local-endpoint-answer.ts';
export {
  assertLocalHostComposition,
  brainCallSemantics,
  localOpenedBrainsCallSemantics,
  localSkillRegistryCallSemantics,
} from './public-api/local-host-composition.ts';
export { type UploadedItemSource, uploadedItemReads } from './public-api/local-uploads.ts';
export { localV1Service } from './public-api/local-v1-routes.ts';
export { createLocalOpenedBrainsApi } from './public-api/opened-brains.ts';
export { createPublicApiDocs, PUBLIC_API_DOC_PATHS } from './public-api-docs.ts';
export { createReadOnlyWhileExtension } from './read-only-while-extension.ts';
export { RecentlyRemovedDocs, type RemovalEntry } from './recently-removed-docs.ts';
export {
  CONFLICT_MARKER_RE,
  containsConflictMarkers,
  countKeptBlocks,
  type KeptBlockCounts,
  type KeptBlockPair,
  MAX_LCS_CELLS,
  type ReconcileInput,
  type ReconcileOutcome,
  reconcile,
  splitMarkdownBlocks,
} from './reconciliation.ts';
export { loadRemovedDocsJournal, saveRemovedDocsJournal } from './removed-docs-journal.ts';
export type { RenamedAssetMapping, RenamedFolderMapping } from './rename-mappings.ts';
export {
  createResidentRetirementOwner,
  describeResidentRetirementBlocks,
  isRecognizedResidentRetirement,
  type RenameTarget,
  type ResidentRetirementBlock,
  ResidentRetirementError,
  type ResidentRetirementOwner,
  type ResidentRetirementReport,
  renamedDestinationNames,
} from './resident-retirement.ts';
export { resolvePackageVersion } from './resolve-package-version.ts';
export { documentPathOfRoom } from './room-name.ts';
export { isSafeDocName } from './safe-doc-name.ts';
export {
  type SavedThemeAnswer,
  type SavedThemeChange,
  type SavedThemeList,
  type SavedThemeRefusal,
  type SavedThemeRefusalCode,
  type SavedThemeRemoval,
  type SavedThemeRow,
  type SavedThemesInFolder,
  savedThemesInFolder,
} from './saved-themes-answers.ts';
export { serializeError } from './serialize-error.ts';
export {
  acquireServerAuthority,
  type ContentScope,
  ServerAuthorityCollisionError,
  ServerAuthorityRegistryError,
  withServerAuthorityBrainDirs,
} from './server-authority.ts';
export {
  assertServerContentPath,
  canonicalContentPath,
  contentPathAdmission,
  ServerMutationShuttingDownError,
  snapshotServerContentScope,
} from './server-content-policy.ts';
export { createServerDiagnosticsEndpoint } from './server-diagnostics.ts';
export { sendServerDiagnostics } from './server-diagnostics-client.ts';
export { ATTACH_PROBE_ROUTE } from './server-discovery.ts';
export {
  DESTROY_STEP_TIMEOUT_MS,
  type ServerExitDetail,
  type ServerExitReason,
} from './server-exit.ts';
export {
  acquireServerLock,
  liveServerLockFromText,
  lockAdvertisesUi,
  lockServesV1BrainFamilies,
  markServerLockDraining,
  readServerLock,
  releaseServerLock,
  retainServerLock,
  ServerLockCollisionError,
  type ServerLockMetadata,
  serverLockClaimed,
  stopProcessCommand,
  updateServerLockPort,
  V1_BRAIN_FAMILIES_CAPABILITY,
  waitForServerLockDrain,
} from './server-lock.ts';
export {
  type BridgeAttachment,
  createServerObserverExtension,
  readBridgeAttachment,
  type ServerObserverExtensionOptions,
} from './server-observer-extension.ts';
export {
  isPairedWriteOrigin,
  OBSERVER_SYNC_ORIGIN,
  type ObservedBridgeState,
  type ObserverDispatchKind,
  type PairedWriteOrigin,
  readObservedBridgeState,
  type SetupServerObserversOpts,
  setupServerObservers,
} from './server-observers.ts';
export {
  AttachmentPutBackError,
  type ContentTrashKind,
  ContentTrashPutError,
  ContentTrashStillMovingError,
  ContentTrashUnsettledError,
  type ContentTrashUnsettledReason,
  isAttachmentPutBackError,
  isContentTrashPutError,
} from './services/content-trash.ts';
export {
  rewriteStoreRenameReferences,
  storeRenameReferenceDeps,
} from './services/store-rename-references.ts';
export {
  scopedDeleteSource,
  scopedDeleteSourceAtMove,
  scopedRestoreTarget,
} from './services/trash-guards.ts';
export {
  __getShowAllWalkStatsForTesting,
  __resetShowAllWalkStatsForTesting,
  safeSubdir,
} from './show-all-walk.ts';
export {
  createEphemeralBrainDir,
  EPHEMERAL_BRAIN_DIR_PREFIX,
  type PrepareSingleFileOpenOptions,
  prepareSingleFileOpen,
  SingleFileBrainOverrideError,
  SingleFileNotAFileError,
  SingleFileNotFoundError,
  SingleFileNotMarkdownError,
  type SingleFileOpenPlan,
  seedEphemeralBrainDir,
} from './single-file-open.ts';
export {
  recordSingleFileSessionSettled,
  SINGLE_FILE_SETTLE_BUDGET_MS,
  settleSingleFileSession,
  singleFileSessionKeepReason,
} from './single-file-session.ts';
export {
  BUNDLE_IDS,
  BUNDLE_SKILL_NAME,
  bundleSkillMdPath,
  ONBOARDING_BUNDLE_IDS,
  USER_GLOBAL_BUNDLE_IDS,
} from './skill-bundles.ts';
export {
  type DetectedSkillHost,
  detectUserSkillHosts,
  type ResolvedSkillHost,
  resolveBuiltinSkillHosts,
} from './skill-install.ts';
export {
  recordSkillInstallEvent,
  SKILL_INSTALL_EVENTS_FILENAME,
  type SkillInstallEvent,
  type SkillInstallEventOutcome,
  type SkillInstallEventSurface,
} from './skill-install-events.ts';
export {
  readBundleDecision,
  readServerPackageVersion,
  readTargetVersion,
  resolveBundleEnabled,
  SKILL_STATE_TARGETS,
  type SkillStateLogger,
  type SkillStateTarget,
  writeBundleDecision,
  writeTargetVersion,
} from './skill-state.ts';
export { createLocalSkillImports } from './skills-marketplace/local-sources.ts';
export {
  createSkillBaselineRecorder,
  readSkillBaseline,
  skillManifestMatches,
} from './skills-served/skill-baselines.ts';
export { type SpawnDetachedOutcome, spawnDetached } from './spawn-detached.ts';
export { enrichedSpawnEnv } from './spawn-path.ts';
export { stageFileContent, stageFileContentInto } from './staged-file-content.ts';
export {
  assertCompatibleStateManifest,
  type BrainShape,
  detectBrainShape,
  type ReadStateManifestResult,
  readStateManifest,
  STATE_MANIFEST_FILENAME,
  StateManifestError,
  type StateManifestRecord,
  type StateManifestWriter,
  writeStateManifest,
} from './state-manifest.ts';
export {
  BRAIN_CAPACITY_STATES,
  BRAIN_STORAGE_FULL_REASON,
  type BrainCapacitySnapshot,
  type BrainCapacityState,
  type BrainGrowthKind,
  BrainStorageFullError,
  isBrainStorageFullError,
} from './storage/brain-capacity.ts';
export { type DocId, docIdToString, parseDocId } from './storage/doc-id.ts';
export { LocalAssetStore, type LocalAssetStoreOptions } from './storage/local-asset-store.ts';
export { LocalLease, withLocalDiscoveryLease } from './storage/local-lease.ts';
export { NotImplementedError } from './storage/not-implemented-error.ts';
export type {
  AgentDirectWrite,
  AgentWriteAttribution,
  AgentWriteRefusalReason,
  AssetDocumentSwapRefusal,
  AssetDocumentSwapRequest,
  AssetDocumentSwapResult,
  AssetStore,
  CappedStoredHeads,
  CatalogSnapshotEntry,
  ChangeListener,
  ChangeSignal,
  CheckpointHistoryStore,
  CollaborationPersistence,
  DocCreateRefusal,
  DocCreateResult,
  DocDeleteEntry,
  DocDeleteRefusal,
  DocDeleteRequest,
  DocDeleteResult,
  DocExecutableRequest,
  DocExecutableResult,
  DocFolderCreateRefusal,
  DocFolderCreateRequest,
  DocFolderCreateResult,
  DocMutationAttribution,
  DocMutationScope,
  DocRegistry,
  DocRegistryCapabilities,
  DocRenameMapping,
  DocRenameRefusal,
  DocRenameRequest,
  DocRenameResult,
  DocResolveRefusal,
  DocRestoreRefusal,
  DocRestoreRequest,
  DocRestoreResult,
  DocRestoreState,
  DocTombstone,
  FolderNode,
  HistoryCapability,
  HistoryDocTarget,
  HistoryListing,
  HistoryListRequest,
  HistoryStore,
  Lease,
  LeaseHandle,
  ResidentRemoval,
  ResolvePathResult,
  SeedStrategy,
  StagedWritesCommit,
  StagedWritesOutcome,
  StorageProviders,
  StoredHeadEntry,
  StoredHeadResult,
  StoredHeadsCap,
  StoredHeadsMentionOptions,
  UndoDirectWrite,
  VersionContentRequest,
  VersionContentResult,
  WorkspaceUpdateActorMetadata,
} from './storage/providers.ts';
export {
  AgentWriteRefusedError,
  SEGMENT_REFUSED_ERROR_NAME,
  WRITE_LEASE_LOST_ERROR_NAME,
} from './storage/providers.ts';
export { makeUnimplementedProviderBundle } from './storage/unimplemented-provider-bundle.ts';
export { sourceRendersAsBaseline, storeKeepsBaseline } from './store-baseline.ts';
export { symlinkFinder } from './symlink-finder.ts';
export type { SymlinkFinder } from './symlinked-path-refusal.ts';
export type { TagSummaryEntry } from './tag-catalog.ts';
export {
  getMeter,
  getTracer,
  initTelemetry,
  onTelemetryShutdown,
  setActiveSpanAttributes,
  shutdownTelemetry,
  withSpan,
  withSpanSync,
} from './telemetry.ts';
export {
  logsCurrentPath,
  logsPreviousPath,
  spansCurrentPath,
  spansPreviousPath,
} from './telemetry-file-sink.ts';
export { createOtelLogStream } from './telemetry-logs.ts';
export { TEST_LOOP_SERVER_MARKER } from './test-loop-marker.ts';
export { recordHistoryRead } from './timeline-telemetry.ts';
export {
  initToleranceTelemetryWriter,
  isToleranceTelemetryEnabled,
  type ToleranceFireLine,
  teardownToleranceTelemetryWriter,
} from './tolerance-telemetry-writer.ts';
export { trustSystemCertificates } from './trust-system-ca.ts';
export { resolveUiInfo } from './ui-info.ts';
export { reclaimRecordedPublishCopies } from './upload-staging.ts';
export { cleanupOrphanUploadTempfiles } from './upload-streaming.ts';
export { PROTOCOL_VERSION, RUNTIME_VERSION, STATE_SCHEMA_VERSION } from './version-constants.ts';
export { type WatcherClock, type WatcherTimer, watcherClock } from './watcher-clock.ts';
export {
  createResubscriber,
  nextFreshnessDelayMs,
  timedPassCoverage,
} from './watcher-freshness.ts';
export { registryLinkTargetKeys } from './write-advisory-links.ts';
export { FILE_SYSTEM_WRITER, SERVICE_WRITER, type WriterIdentity } from './writer-identity.ts';
