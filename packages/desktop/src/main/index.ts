import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import {
  closeSync,
  existsSync,
  promises as fsPromises,
  mkdirSync,
  readFileSync,
  realpathSync,
  statfsSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { homedir as osHomedir, release as osRelease } from 'node:os';
import { basename, dirname, join } from 'node:path';
import {
  ALL_EDITOR_IDS,
  classifyExistingMcpEntry,
  createCliProbeResolver,
  defaultBugReportZipPath,
  detectInstalledEditors,
  EDITOR_TARGETS,
  editorConfigPathDisplay,
  editorEntryLocator,
  findJetsamKillSync,
  findLinuxJournalKillSync,
  isCloudUserSkillHostPresent,
  isEntryUpToDate,
  isOwnManagedEntry,
  type McpInstallOptions,
  okBugReportsDir,
  type PathInstallConsent,
  readExistingMcpEntry,
  registerWindowsProcessStartReader,
  removeOwnMcpEntry,
  removeUserGlobalSkillBundle,
  removeUserSkill,
  userMcpTarget,
  userSkillPresentAnywhere,
  writeEditorMcpConfig,
  writeUserMcpConfigs,
  writeUserSkill,
} from '@inkeep/openknowledge';
import {
  APP_SHELL_SCHEME,
  DESKTOP_NOTIFICATION_TEXT,
  DESKTOP_PRODUCTS,
  estimateSkillCost,
  findSetRetiredEnvVars,
  hasUninstallFeedbackContent,
  MENU_LABELS,
  RETIRED_DESKTOP_ENV_VARS,
  retiredEnvVarMessage,
  TERMINAL_CLIS,
  type TerminalCli,
  type UninstallFeedbackAnswers,
  type UninstallIntent,
  type UninstallScreenSpec,
} from '@inkeep/openknowledge-core';
import { brainLockDir } from '@inkeep/openknowledge-core/brain-discovery';
import { DESKTOP_WINDOW_DEFAULT_SIZE } from '@inkeep/openknowledge-core/constants/chrome';
import { NATIVE_MENU_LABELS } from '@inkeep/openknowledge-core/constants/native-menu-labels';
import { cloudStateDirectoryMode } from '@inkeep/openknowledge-core/constants/openknowledge-user-home';
import {
  type BackgroundHostStatus,
  backgroundStateOf,
  type OkAgentHostAnswer,
  type OkAgentHostEndpoint,
  type OkServerRestartOutcome,
  type OkTerminalDockStateWriteResult,
  type SlidevPluginStatus,
} from '@inkeep/openknowledge-core/desktop-bridge';
import { type DocumentPath, DocumentPathSchema } from '@inkeep/openknowledge-core/document-path';
import type { StartAtLoginChoice } from '@inkeep/openknowledge-core/local-api';
import {
  type BrainIdentity,
  brainKey,
  identityOf,
  parseCloudServer,
  placeKey,
} from '@inkeep/openknowledge-core/names';
import {
  backgroundHostPaths,
  brainSpawnErrorLogPath,
  GATEWAY_CONFLICT,
  openKnowledgeUserHomeDir,
  openSpawnErrorLog,
  otherInstallSyncing,
  readFederatedMcpPointer,
} from '@inkeep/openknowledge-core/server';
import type {
  LoneFileSessionResult,
  WindowTarget,
  WindowView,
} from '@inkeep/openknowledge-core/shell-bridge';
import { parseSkillDir } from '@inkeep/openknowledge-core/skills-catalog';
import {
  createRemoteFolderBindingManager,
  createStagingRoots,
  type FolderBindingManager,
  probeCloudOrigin,
  STAGING_ROOTS_DIR,
} from '@inkeep/openknowledge-daemon/bindings';
import {
  createEphemeralBrainDir,
  describeRuntime,
  discoverLockDirs,
  ensureManagedRuntime,
  findEnclosingBrainRoot,
  findManagedRuntime,
  folderState,
  ONBOARDING_BUNDLE_IDS,
  prepareSpawnBrainLogsDir,
  type ResolvedSkillHost,
  readBootStartedAtMs,
  readBundleDecision,
  readServerLock,
  readServerPackageVersion,
  recordSkillInstallEvent,
  resolveBuiltinSkillHosts,
  resolveBundledSkillDir,
  runtimeDownloadSupported,
  SingleFileNotFoundError,
  trustSystemCertificates,
  USER_GLOBAL_BUNDLE_IDS,
  withSpan,
  writeBundleDecision,
  writeTargetVersion,
} from '@inkeep/openknowledge-server';
import type {
  BrowserWindowConstructorOptions,
  IpcMainInvokeEvent,
  MessageBoxOptions,
  NativeImage,
  WebContents,
} from 'electron';
import {
  app,
  BrowserWindow,
  ClipboardItem,
  clipboard,
  crashReporter,
  dialog,
  autoUpdater as electronAutoUpdater,
  ipcMain,
  Menu,
  Notification,
  nativeImage,
  nativeTheme,
  net,
  powerMonitor,
  screen,
  session,
  shell,
  systemPreferences,
  utilityProcess,
  webContents,
} from 'electron';
import {
  type AgentBrain,
  type AgentCliSession,
  agentCliSignInResource,
  cloudAgentBrainId,
  isHomeAgentBrain,
} from '../shared/agent-host.ts';
import {
  BOOT_HEARTBEAT_EVENTS,
  BOOT_HEARTBEAT_MAX_BEATS,
  DESKTOP_BOOT_EVENT,
  startupMarkLine,
} from '../shared/boot-narration.ts';
import type {
  ClaudeReadiness,
  CliReadiness,
  OkChromeColors,
  OkMenuAction,
  OkMenuActionOrigin,
} from '../shared/bridge-contract.ts';
import { cloudServerArg } from '../shared/cloud-server-arg.ts';
import {
  DESKTOP_VARIANT,
  UPDATE_ELIGIBILITY,
  usesLegacyBetaInstallers,
} from '../shared/desktop-variant.ts';
import { homeDirectoryArg } from '../shared/home-directory-arg.ts';
import type {
  CliReachability,
  EditorActiveTargetSnapshot,
  MenuDispatchCommand,
} from '../shared/ipc-channels.ts';
import type { EventChannels } from '../shared/ipc-events.ts';
import { createHandler } from '../shared/ipc-handler.ts';
import { deliverMenuAction, sendToRenderer } from '../shared/ipc-send.ts';
import { legacyBetaInstallersArg } from '../shared/legacy-beta-installers-arg.ts';
import { createPtyPhaseTrace } from '../shared/pty-phase-trace.ts';
import { manualDownloadUrl } from '../shared/release-links.ts';
import { UNINSTALL_PRELOAD_ARG } from '../shared/uninstall-preload-arg.ts';
import { getWindowsEnvValue } from '../shared/windows-env.ts';
import { terminalSignInPrefix } from '../utility/agent-host/thread-sign-in.ts';
import { resolveShell } from '../utility/pty-host.ts';
import { buildAboutPanelOptions } from './about-panel.ts';
import {
  accessibilityPostureFacts,
  resolveAccessibilityFeatures,
} from './accessibility-posture.ts';
import {
  documentPathFromActiveTarget,
  EditorActiveTargetRegistry,
} from './active-target-registry.ts';
import { createAgentCliSessions } from './agent-cli-sessions.ts';
import {
  createAgentIntegrationsApplyDelegate,
  type GlobalWriterSurface,
  type ProjectWriterSurface,
} from './agent-registry-apply.ts';
import { collectDesktopHostSnapshot, withoutProjectScope } from './agent-registry-probes.ts';
import { agentRemovals, createAgentStatusChangeLog } from './agent-status-change-log.ts';
import {
  type AgentBrainIdentity,
  type AgentWindowBrain,
  agentBrainFor,
  agentCloudResources,
  agentLaunchFailureStateFile,
  terminalCommandFolders,
} from './agents/agent-brain.ts';
import {
  type AgentHostChild,
  createAgentHost,
  forwardAgentHostOutput,
} from './agents/agent-host.ts';
import { brainWindowAgentOwner, homeAgentWindowBrain } from './agents/home-agent-brain.ts';
import { localAgentBrainIdentity } from './agents/local-agent-brain.ts';
import {
  cloudAgentWindowBrain,
  type ShownBrain,
  terminalAgentWindowBrain,
} from './agents/window-agent-brain.ts';
import {
  type AppBadge,
  createAppBadge,
  UNREAD_OVERLAY_SIZE,
  unreadOverlayBitmap,
} from './app-badge.ts';
import { createAppSchemeHandler } from './app-scheme.ts';
import {
  APP_SESSION_PARTITION,
  type AppWindowOptions,
  type AppWindows,
  installAppWindows,
} from './app-windows/app-windows.ts';
import { type AppAddressHandler, createDevServerForwarder } from './app-windows/dev-server.ts';
import { createOpenFolderRequests } from './app-windows/open-folder-request.ts';
import type { AppWindow, AppWindowId } from './app-windows/registry.ts';
import { resolveRendererDevUrl } from './app-windows/renderer-dev-url.ts';
import { restartShownServer } from './app-windows/restart-shown-server.ts';
import type { LocalServerShown } from './app-windows/window-rule-listeners.ts';
import { registerAppImageDeepLinks } from './appimage-integration.ts';
import {
  type DeviceBrainFolder,
  deviceBrainFolder,
  openAssetForWindow,
  openAssetOrReveal,
  openAssetSafely,
  openFileLinkSafely,
  revealAssetSafely,
} from './asset-allowlist.ts';
import { revealMenuLabel, showAssetMenu } from './asset-menu.ts';
import { resolveEffectiveInstanceName } from './auto-instance.ts';
import {
  bootAutoUpdater,
  cliUpdateNotReadyMessage,
  installWasInFlightDuring,
  proxyFeedForVariant,
  type StartAutoUpdaterHandle,
} from './auto-updater.ts';
import {
  appHostLaunchFor,
  type CloudBackgroundHost,
  hostEnvWithCloudOrigin,
  reopenBackgroundUiOnAppFocus,
  startCloudBackgroundHost,
} from './background/client/app-host.ts';
import {
  type IconQuitDeps,
  type IconQuitGuard,
  iconAskedToQuit,
  iconQuitClick,
  receiveIconQuits,
  tellIconTheQuitAnswer,
} from './background/client/icon-quit.ts';
import { BackgroundHostDrainError } from './background/client/update-drain.ts';
import { startAtLoginArgument } from './background/login/start-at-login.ts';
import { resolveTrayIconDir } from './background/tray/icons/select.ts';
import { sessionTrayProbe, trayHostPresent } from './background/tray/tray-host-probe.ts';
import {
  isBackgroundTrayMode,
  runBackgroundTray,
  runStartAtLoginArgument,
} from './background/tray/tray-mode.ts';
import { applyBackgroundThrottle } from './background-throttle.ts';
import { type BootHeartbeatDeps, startBootHeartbeat } from './boot-heartbeat.ts';
import { describeDesktopLanguage, resolveDesktopLocaleForPushed } from './boot-locale.ts';
import { readBootSessionUuid } from './boot-session.ts';
import { runBootstrap } from './bootstrap.ts';
import { type BrainFolderTarget, createBrainFolders, type TerminalRoot } from './brain-folder.ts';
import {
  type BrainIntegrationsCliSurface,
  registerBrainIntegrationsSettings,
} from './brain-integrations-settings.ts';
import { createBrainDialogs } from './brain-opening/brain-dialogs.ts';
import type { DeviceBrainIdentity } from './brain-opening/brain-opener.ts';
import { createFolderQuestion } from './brain-opening/folder-question.ts';
import { createNewBrainFolders } from './brain-opening/new-brain-folder.ts';
import { revealFolderWith } from './brain-opening/reveal-folder.ts';
import { createBugReportSidecarStore } from './bug-report-sidecar.ts';
import { DESKTOP_BUILD_SHA } from './build-sha.ts';
import {
  appBundleRootFromExecutable,
  commandWrapperPathInBundle,
  wrapperPathInBundle,
} from './bundle-paths.ts';
import {
  type BundleReplaceWatcherHandle,
  startBundleReplaceWatcher,
} from './bundle-replace-detector.ts';
import { pinBundledSkillsDir } from './bundled-skills-dir.ts';
import { cascadePosition } from './cascade-position.ts';
import { registerChatAttachmentIpc } from './chat-attachment-ipc.ts';
import {
  type AttachmentSourceProcess,
  createProcessAttachmentSources,
  type ProcessAttachmentSources,
} from './chat-attachment-source-process.ts';
import { createChatAttachments } from './chat-attachments.ts';
import { showCheckNowResultDialog } from './check-now-dialog.ts';
import { checkTargetExists as checkTargetExistsImpl } from './check-target-exists.ts';
import { classifyClaudeMcpScopes } from './claude-mcp-scopes.ts';
import {
  probePlatformCliOnPath,
  resolveClaudeReadiness,
  resolveCliOnPath,
  resolvePlatformCliInstalledMap,
  runLoginShellProbe,
  runWindowsPathProbe,
} from './claude-readiness.ts';
import { withCliCommandNameArg } from './cli-command-name-arg.ts';
import {
  cliRouteEvidence,
  probeCliReachability,
  shareCliReachability,
} from './cli-reachability.ts';
import {
  type AgentSignIn,
  createAgentSignIn,
  hostedCloudRelease,
  configuredCloudOrigin as launchCloudOrigin,
  launcherAccountOrigin,
} from './cloud/agent-sign-in.ts';
import { assetRemoveGate, createAssetDropRegistry } from './cloud/asset-drops.ts';
import { createAssetFileActions } from './cloud/asset-file-actions.ts';
import { createAssetLinkLeases } from './cloud/asset-link-leases.ts';
import { createAssetPublisher } from './cloud/asset-publish.ts';
import { type AssetStatusWindow, createAssetStatusRelay } from './cloud/asset-status-relay.ts';
import { createAssetWriter, uploadNowHandoff } from './cloud/asset-write.ts';
import { createAttachmentFolderSetting } from './cloud/attachment-folder-setting.ts';
import { createFolderBranchRequests } from './cloud/branch-requests.ts';
import {
  type CloudCloseGuard,
  installCloudCloseGuard,
  pageHoldsUnload,
} from './cloud/close-guard.ts';
import type { CloudConvertCoordinator } from './cloud/convert/coordinator.ts';
import { createDesktopConvertCoordinator } from './cloud/convert/desktop-convert.ts';
import { forkConvertHost } from './cloud/convert/fork-convert-host.ts';
import { createMoveWindows, type MoveWindows } from './cloud/convert/move-windows.ts';
import { federatedEntryInstalled } from './cloud/federated-entry.ts';
import { createCloudFolderDialogs, dialogParentFor } from './cloud/folder-dialogs.ts';
import { followFolderState } from './cloud/folder-state-follower.ts';
import type { FrontDoorAuth } from './cloud/front-door-auth.ts';
import {
  createHostedNotificationMarkFile,
  createHostedNotificationPoll,
} from './cloud/hosted-notification-poll.ts';
import { createCloudRuntime } from './cloud/index.ts';
import {
  broadcastCloudFolderState,
  type CloudAccountDeps,
  registerCloudIpc,
  senderIsMainFrame,
} from './cloud/ipc.ts';
import { createLauncherAccount } from './cloud/launcher-account.ts';
import { installLocalAssetScheme } from './cloud/local-asset-scheme.ts';
import { createLocalOnlyFiles } from './cloud/local-only-files.ts';
import { createLocalAssetGrants } from './cloud/local-render.ts';
import { accountForSlideSource, LocalCloudSlides } from './cloud/local-slides.ts';
import { createLocalSlidevStarter } from './cloud/local-slidev-starter.ts';
import { createDownloadQuarantine } from './cloud/quarantine.ts';
import { createShownCloudWindows } from './cloud/shown-cloud-windows.ts';
import { createSignOutUploads, type SignOutUploads } from './cloud/sign-out-uploads.ts';
import {
  createSimulatedOfflineSwitch,
  type SimulatedOfflineSwitch,
  simulateOfflineAvailable,
} from './cloud/simulated-offline.ts';
import { CloudSlidesCoordinator } from './cloud/slides.ts';
import { createCloudSlidesDispatch } from './cloud/slides-dispatch.ts';
import { createSlidevPlugin, installForSender } from './cloud/slidev-plugin.ts';
import { slidevPluginFiles, slidevPluginToolchain } from './cloud/slidev-toolchain.ts';
import { createSyncedFileActions } from './cloud/synced-file-actions.ts';
import {
  createSyncedFolderCondition,
  type SyncedFolderCondition,
} from './cloud/synced-folder-condition.ts';
import { createSyncedItemResolver, type SyncedItemResolver } from './cloud/synced-item-resolver.ts';
import type { CloudRuntime } from './cloud/types.ts';
import { createWriteToLinkTimer } from './cloud/write-to-link.ts';
import { acceptSecondInstance } from './cloud-server-at-start.ts';
import { copyImageToClipboard } from './copy-image-clipboard.ts';
import {
  type CrashDetection,
  createCrashDetection,
  isProcessCrashReason,
  readInstalledAppChangeSync,
  SENTINEL_HEARTBEAT_INTERVAL_MS,
  startLocalCrashReporter,
} from './crash-detection.ts';
import { resolveDefaultBrainsRoot } from './default-brains-root.ts';
import {
  desktopLogDirectory,
  flushDesktopLogger,
  getLogger,
  getRootDesktopLogger,
} from './desktop-logger.ts';
import {
  createDesktopNotifications,
  type DesktopNotifications,
  type DesktopNotificationTarget,
  dispatchShellWindowNotification,
  landingTargetOf,
  type ShellNotificationSource,
} from './desktop-notifications.ts';
import { createDesktopPersonalSettings } from './desktop-personal-settings.ts';
import {
  createDesktopProcessObservability,
  type DesktopProcessObservability,
  readRendererPid,
} from './desktop-process-observability.ts';
import {
  collectDesktopUninstallBrainCandidates,
  confirmDesktopUninstall,
  type DesktopUninstallBrainCandidate,
  type DesktopUninstallFlowPreviewMode,
  type DesktopUninstallNoticeSpec,
  type DesktopUninstallUiPreviewMode,
  defaultDesktopUninstallLogPath,
  desktopUninstallConfirmNotice,
  desktopUninstallFailureNotice,
  isSupportedApplicationsBundle,
  normalizeDesktopUninstallFeedbackAnswers,
  readDesktopUninstallLogForDisplay,
  resolveAppBundleFromExecPath,
  resolveDesktopUninstallUiPreviewMode,
  runDesktopUninstallFeedbackStep,
  selectDesktopUninstallBrainsByIndex,
} from './desktop-uninstall.ts';
import {
  launchDesktopUninstallHandoff,
  runDesktopUninstallHandoffStep,
  showDesktopUninstallResult,
} from './desktop-uninstall-handoff.ts';
import { desktopUninstallResultCommand } from './desktop-uninstall-result.ts';
import { desktopChannel, desktopProtocolScheme } from './dev-channel.ts';
import { promptForExistingFolder, promptForExistingMarkdownFile } from './dialog-helpers.ts';
import {
  type DriverUtilityLike,
  isDriverBootSmokeMode,
  runDriverBootSmoke,
} from './driver-boot-smoke.ts';
import {
  type AccountRead,
  accountIdFor,
  createAccountRead,
  type SignedInAccount,
} from './endpoint-client/account-read.ts';
import {
  createMainEndpointClient,
  createMainSettingsClient,
  mainEndpointFetch,
} from './endpoint-client/main-endpoint-client.ts';
import { showErrorDialog } from './error-dialog.ts';
import { agentConnectionsAvailability, isSupportedInstallShape } from './install-shape.ts';
import {
  formatInstanceAppName,
  resolveInstanceLabel,
  resolveWindowInstanceLabels,
} from './instance-identity.ts';
import { deriveInstanceUserDataDir, updaterFeedOverrideUserDataDir } from './instance-isolation.ts';
import { registerIntegrationsSettings, testPinnedSchemeHandlers } from './integrations-settings.ts';
import { handleAssetUpload } from './ipc/asset-upload.ts';
import {
  type BugReportScreenshotEntry,
  createBugReportMediaHold,
  followReportRecording,
  handleBugReportCaptureScreenshot,
  handleBugReportCrashAck,
  handleBugReportCrashDumpAvailability,
  handleBugReportCreate,
  handleBugReportSend,
  resolveBugReportIntakeUrl,
} from './ipc/bug-report.ts';
import {
  createEditorPresenceProbe,
  detectProtocol as detectProtocolImpl,
  getMacApplicationInfoForProtocol,
  recordHandoff as recordHandoffImpl,
  revealAllowedRoots,
  showItemInFolder as showItemInFolderImpl,
  trashBoundFolder,
  trashBrainFolder,
} from './ipc-handlers.ts';
import { logIpcError, withIpcErrorLogging } from './ipc-log.ts';
import {
  createDesktopKeepaliveFactory,
  startLockedServerKeepalive,
  toKeepaliveLogger,
} from './keepalive.ts';
import { type LoneFileOpening, planLoneFile } from './landing/app-links.ts';
import {
  type BrainFileJudgeProcess,
  createProcessBrainFileJudge,
} from './landing/brain-file-judge-process.ts';
import {
  type ClickedLink,
  type HandedLink,
  installLanding,
  type Landing,
} from './landing/install.ts';
import type { SavedLoneFile } from './landing/landing.ts';
import { decideRelaunch, followWindowlessApp } from './last-window-policy.ts';
import { getBootAmbientCapsFacts, logAmbientCapsPosture } from './linux-ambient-caps.ts';
import { describeLinuxDisplaySession } from './linux-display-session.ts';
import {
  detectGraphicalAuthCommand,
  runManualInstallFallbackDialog,
} from './linux-install-fallback.ts';
import { applyDevShmPosture } from './linux-shm-posture.ts';
import { checkoutCliEntry, localDesktopIsolation } from './local-dev.ts';
import { loneFileLinkOpener } from './lone-file-links/open-link.ts';
import { createMenuTranslator, resolveMenuCatalogDir } from './main-i18n.ts';
import { createMainThreadWatchdog } from './main-thread-watchdog.ts';
import { withMcpServerNameArg } from './mcp-server-name-arg.ts';
import {
  type McpWiringCliSurface,
  type McpWiringDispatchTarget,
  type RunMcpWiringHandle,
  runMcpWiringOnFirstLaunch,
} from './mcp-wiring.ts';
import { buildDockMenuTemplate, buildWindowsTaskbarTasks, installApplicationMenu } from './menu.ts';
import {
  LAUNCHER_FREE_ORIGIN,
  originForMenuDispatch,
  resolveMenuActionTarget,
  routeEditHistory,
} from './menu-action-target.ts';
import { dispatchMenuCommand, offeredRecentFiles } from './menu-dispatch-command.ts';
import { menuDispatchHelpLinkUrl } from './menu-dispatch-help-link.ts';
import { applyMenuDispatchRole } from './menu-dispatch-role.ts';
import type { MenuTranslator } from './menu-translator.ts';
import { createNativeUpdateRisk } from './native-update-risk.ts';
import {
  installNoteWindows,
  type NoteWindowOpenRequest,
  type NoteWindows,
  noteWindowNativeChromeOptions,
  noteWindowTitle,
  parseNoteWindowEntryPoint,
  resolveWindowBrainScope,
} from './note-window.ts';
import type { NoteWindowEntryPoint } from './note-window-registry.ts';
import { recordCreateNewBannerShown, recordOnboardingFlow } from './onboarding-telemetry.ts';
import { logOpenExternalFailure } from './open-external-log.ts';
import {
  computePathInstallDescriptor,
  computePathInstallStatus,
  ensureCliOnPath,
  pathInstallOutcome,
  removePathShimFromRcFiles,
} from './path-install.ts';
import { realProbeSpawn, realProbeTimers } from './probe-spawn.ts';
import { installStdioBrokenPipeGuard } from './process-safety-net.ts';
import { observePtyFork } from './pty-phase-observation.ts';
import {
  applyReducedTransparency,
  type BrowserWindowVibrancyTarget,
  type ReducedTransparencyDeps,
  setPreferredWindowVibrancy,
  type VibrancyMaterial,
} from './reduced-transparency-handler.ts';
import { exportOwnReleaseAtStart } from './release-at-start.ts';
import { attachRendererConsoleCapture } from './renderer-console-capture.ts';
import { createRendererReadySink, type RendererReadySink } from './renderer-ready-sink.ts';
import { createRendererRecovery, type RendererRecovery } from './renderer-recovery.ts';
import {
  resolveDetachedNodeExecutable,
  resolveDetachedSpawnArgs,
  resolveDetachedSqliteNativeRoot,
} from './resolve-detached-spawn-args.ts';
import {
  recordUpdateRelaunch,
  shouldRevealInactiveNow,
  takeUpdateRelaunch,
} from './restore-focus.ts';
import { handleRevealExternal } from './reveal-external.ts';
import { createCloudFileLinks, createFileSaver } from './save-file.ts';
import { EditorServerCapabilitiesRegistry } from './server-capabilities-registry.ts';
import { attachServerExitObserver } from './server-exit-observer.ts';
import { createServerExitRecorder, type ServerExitRecorder } from './server-exit-record.ts';
import { serverProcessProbes } from './server-process-probes.ts';
import { handleShellOpenExternal } from './shell-allowlist.ts';
import { applyHarvestedAuthSock, harvestShellAuthSock } from './shell-env.ts';
import { createShowGateRegistry } from './show-gate.ts';
import { createShutdownLatches, type QuitCancelSource } from './shutdown-latches.ts';
import { installSignalCleanQuit } from './signal-clean-quit.ts';
import {
  cloudUserBundleDisclosure,
  reconcileUserGlobalSkillBundles,
  userSkillInstallOutcome,
} from './skill-reclaim.ts';
import {
  createProcessDeckAdmission,
  type SlideAdmissionProcess,
} from './slides-preview/admission-host.ts';
import { slidesWindowChrome } from './slides-window.ts';
import { type SpawnedServerStop, singleFileParentStop } from './spawned-server-stop.ts';
import { attachSpellcheckContextMenu } from './spellcheck-context-menu.ts';
import { applySpelling, querySpellingLanguages } from './spellcheck-languages.ts';
import { popSpellcheckMenu } from './spellcheck-menu.ts';
import { dispatchStartupToastAcrossLoads } from './startup-toast-dispatch.ts';
import { beginRoot, childSpan, endRoot, injectTraceparent } from './startup-trace.ts';
import { type RendererMarks, StartupWaterfall } from './startup-waterfall.ts';
import {
  type AppState,
  addRecentFile,
  backupV0RecentProjects,
  cloudAttachmentFolderOf,
  emptyState,
  evaluateSchemaCompatibility,
  getTerminalDockState,
  MAX_SUPPORTED_SCHEMA_VERSION,
  normalizeTerminalRestartLaunch,
  normalizeTerminalRestartSnapshot,
  type PersistedTerminalDockState,
  type PersistedWindowBounds,
  parseAppState,
  type SchemaIncompatibilityDiagnostic,
  saveAppStateToDir,
  setCloudAttachmentFolder,
  setLastUsedBrainParent,
  setNoteWindowBounds,
  setSavedWindows,
} from './state-store.ts';
import { createMacMemoryPressureProbe, readSystemMemorySample } from './system-memory-sample.ts';
import { isTerminalAvailable, withTerminalCapabilityArg } from './terminal-capability.ts';
import {
  createDockMemories,
  type DockShown,
  persistedDockKeyFor,
  type TerminalScope,
  windowDockKeyFor,
} from './terminal-dock-memory.ts';
import {
  commitTerminalDockState,
  commitTerminalLayout,
  commitTerminalShutdownState,
  parseTerminalLayoutWrite,
  rememberAgentsOrder,
  resolveRestoredAgentPanelVisible,
  resolveRestoredAgentsOrder,
  shutdownStateByStateKey,
} from './terminal-dock-persistence.ts';
import { observeTerminalLaunch } from './terminal-gate-observation.ts';
import { type TerminalReaper, wireWindowTerminalReap } from './terminal-lifecycle.ts';
import type { AppShutdownCause } from './terminal-manager.ts';
import {
  clampPtyDimension,
  createTerminalManager,
  DEFAULT_PTY_COLS,
  DEFAULT_PTY_ROWS,
  type PtyUtilityLike,
  type TerminalShutdownSession,
} from './terminal-manager.ts';
import { createTerminalQuitDrain } from './terminal-quit-drain.ts';
import { resolveTerminalSpawnCwd } from './terminal-spawn-cwd.ts';
import {
  agentSessionScratchNote,
  resolveTerminalStart,
  type TerminalPlaceRequest,
} from './terminal-start.ts';
import {
  recordConcurrentSessions,
  recordShellExit,
  recordTerminalSession,
  recordTerminalWindowOpened,
} from './terminal-telemetry.ts';
import {
  brainWindowTerminalContext,
  resolveTerminalWindowBrain,
  terminalRootOfBrain,
  terminalWindowTitle,
  trackTerminalWindow,
} from './terminal-window.ts';
import {
  getTerminalWindowContext,
  type TerminalWindowContext,
  terminalWindowBrainFolder,
} from './terminal-window-registry.ts';
import { applyThemeApplied } from './theme-applied-handler.ts';
import { applyThemeSource, emitThemeSourceRecord } from './theme-handler.ts';
import { readUninstallAccountEmail } from './uninstall-account-email.ts';
import { createUninstallScreenRegistry } from './uninstall-ipc.ts';
import {
  noticeCloseIsConfirm,
  resolveUninstallWindowTheme,
  uninstallPageUrl,
} from './uninstall-window.ts';
import {
  deliverUpdateNoticesToLoadedWindows,
  replayUpdateNoticesOnEveryLoad,
} from './update-notice-replay.ts';
import { createUpdatePreparation } from './update-preparation.ts';
import {
  applyResetIncompatible,
  applyStateQuery,
  type UpdateStateHandlerDeps,
} from './update-state-handlers.ts';
import { reclaimPendingUpdateCache } from './updater-cache.ts';
import { registerProtocolHandler } from './url-scheme.ts';
import { migrateLegacyUserDataDir } from './userdata-migration.ts';
import { buildUtilityForkEnv } from './utility-fork-env.ts';
import { buildViewMenuStateDeps, EditorViewMenuStateRegistry } from './view-menu-state.ts';
import { handleViewMenuStateChange } from './view-menu-state-change.ts';
import { viewMenuWindowFor } from './view-menu-window.ts';
import {
  applyThemeToWindow,
  buildNonDarwinChromeOpts,
  rememberWindowChromeKind,
  SINGLE_FILE_WINDOW_CHROME_KIND,
  TRAFFIC_LIGHT_POSITION,
  type WindowChromeKind,
  windowChromeOptsForKind,
} from './window-chrome.ts';
import {
  type BrowserWindowLike,
  bringWindowToFront,
  heldChildServer,
  setWindowInstanceLabels,
  WindowManager,
  type WindowManagerDeps,
} from './window-manager.ts';
import { editorWindowMinSize, WINDOW_MIN_SIZE } from './window-min-size.ts';
import { resolveRestoredPlacement } from './window-placement.ts';
import { installShellWindowMain, type ShellWindowMain } from './window-states/install.ts';
import { listWindowsTerminalShellsOnThisComputer } from './windows-terminal-shells.ts';
import {
  sweepWindowsUpdateSurvivors,
  type WindowsUpdateSurvivorSweepResult,
} from './windows-update-survivor-sweep.ts';

exportOwnReleaseAtStart();

const systemTrash = {
  platform: process.platform,
  realpath: (path: string) => realpathSync(path),
  trashItem: (path: string) => shell.trashItem(path),
};

const localDesktop = localDesktopIsolation(process.env);
const vendorUpdates = UPDATE_ELIGIBILITY === 'vendor';
const DESKTOP_MANUAL_DOWNLOAD_URL =
  vendorUpdates && DESKTOP_VARIANT.feedChannel !== null
    ? manualDownloadUrl(DESKTOP_VARIANT, process.platform)
    : null;
const launchOverride = process.env.OK_CLOUD_ORIGIN?.trim();
let activeService: ReturnType<CloudBackgroundHost['activeService']>;
function configuredCloudOrigin() {
  if (activeService === undefined) return launchCloudOrigin();
  return activeService.kind === 'configured' ? activeService.server : undefined;
}
const secondInstanceListeners = new Set<(event: unknown, argv: readonly string[]) => void>();
const serviceReady = Promise.withResolvers<void>();
function listenForSecondInstances() {
  app.on('second-instance', async (event, argv, _cwd, data) => {
    if (DESKTOP_VARIANT.name === 'oss') {
      await serviceReady.promise;
      if (!acceptSecondInstance(activeService, data)) {
        revealWindowForRelaunch();
        await showErrorDialog(
          dialog,
          dialogParentWindow(),
          DESKTOP_VARIANT.productName,
          currentMenuTranslator()(NATIVE_MENU_LABELS.ossConflict),
        );
        return;
      }
    }
    for (const listener of secondInstanceListeners) listener(event, argv);
  });
}

const BUNDLE_SKILL_NAME = {
  discovery: DESKTOP_PRODUCTS[DESKTOP_VARIANT.name].discoverySkillDirName,
};
const VIBRANCY_DEFAULT: VibrancyMaterial = 'sidebar';

function builtinSkillInstalled(home: string, name: string): boolean {
  return cloudUserBundleDisclosure(home, name).installed;
}

function computeBuiltinSkillDisclosure(home: string, id: (typeof USER_GLOBAL_BUNDLE_IDS)[number]) {
  const name = BUNDLE_SKILL_NAME[id];
  let sourceDir: string;
  try {
    sourceDir = resolveBundledSkillDir(id, { checkDesktop: false });
  } catch {
    sourceDir = '';
  }
  const parsed = sourceDir ? parseSkillDir(sourceDir) : null;
  const placement = cloudUserBundleDisclosure(home, name);
  return {
    name,
    description: parsed?.description ?? '',
    size: parsed ? estimateSkillCost(parsed) : undefined,
    installed: placement.installed,
    sourceDir,
    paths: placement.paths,
  };
}

function appRendererEntryPath(): string {
  return join(rendererRoot(), 'index.html');
}

let lastChromeColors: OkChromeColors | undefined;

function fanOutChromeColors(): void {
  if (process.platform === 'darwin') return;
  for (const win of BrowserWindow.getAllWindows()) {
    applyThemeToWindow(win, process.platform, nativeTheme.shouldUseDarkColors, lastChromeColors);
  }
}

function defaultWindowFrame(): AppWindowOptions {
  return {
    width: DESKTOP_WINDOW_DEFAULT_SIZE.width,
    height: DESKTOP_WINDOW_DEFAULT_SIZE.height,
    ...(process.platform === 'darwin'
      ? {
          titleBarStyle: 'hiddenInset',
          trafficLightPosition: TRAFFIC_LIGHT_POSITION,
          vibrancy: VIBRANCY_DEFAULT,
          visualEffectState: 'followWindow',
          transparent: true,
        }
      : buildNonDarwinChromeOpts(nativeTheme.shouldUseDarkColors)),
  };
}

const DEFAULT_WEB_PREFERENCES = {
  contextIsolation: true,
  nodeIntegration: false,
  sandbox: true,
} as const satisfies BrowserWindowConstructorOptions['webPreferences'];

function defaultWindowOptions(): BrowserWindowConstructorOptions {
  return {
    ...defaultWindowFrame(),
    show: false,
    webPreferences: DEFAULT_WEB_PREFERENCES,
  };
}

const cascadeOrder: BrowserWindow[] = [];

function pickCascadeAnchor(): BrowserWindow | null {
  const focused = BrowserWindow.getFocusedWindow();
  if (
    focused &&
    cascadeOrder.includes(focused) &&
    !focused.isDestroyed() &&
    !focused.isFullScreen()
  ) {
    return focused;
  }
  for (let i = cascadeOrder.length - 1; i >= 0; i--) {
    const win = cascadeOrder[i];
    if (win && !win.isDestroyed() && !win.isFullScreen()) return win;
  }
  return null;
}

function registerCascadeAnchor(win: BrowserWindow): void {
  cascadeOrder.push(win);
  win.on('closed', () => {
    const idx = cascadeOrder.indexOf(win);
    if (idx !== -1) cascadeOrder.splice(idx, 1);
  });
}

function applyCascadePosition(win: BrowserWindow): void {
  const anchor = pickCascadeAnchor();
  if (anchor) {
    const anchorBounds = anchor.getBounds();
    const { width, height } = win.getBounds();
    const pos = cascadePosition({
      anchor: { x: anchorBounds.x, y: anchorBounds.y },
      size: { width, height },
      workArea: screen.getDisplayMatching(anchorBounds).workArea,
    });
    if (pos) win.setPosition(pos.x, pos.y);
  }
  registerCascadeAnchor(win);
}

let brainFocusSeqCounter = 0;
const brainFocusSeq = new Map<string, number>();

function recordWindowFocusSeq(key: string): void {
  brainFocusSeqCounter += 1;
  brainFocusSeq.set(key, brainFocusSeqCounter);
}

/*
 * STOP: never write `lastOpenedProject` from an ephemeral window. Its
 * "projectPath" is the file's PARENT directory, which poisons the
 * single-project restore fallback and collides two loose files in one dir.
 */
function trackEphemeralWindowFocus(win: BrowserWindow, fileKey: string): void {
  win.on('focus', () => {
    if (shutdownLatches.latched()) return;
    editorViewMenuStates.select(win.id);
    recordWindowFocusSeq(fileKey);
  });
}

const shutdownLatches = createShutdownLatches({
  captureRestoreSnapshot: () => {
    landing?.saveWindows();
  },
  discardRestoreSnapshot: () => {
    appState = setSavedWindows(appState, null);
    saveAppState(appState);
  },
  focusTrackingResumed: () => refreshApplicationMenu(),
  logger: getLogger('lifecycle'),
});

function quarantineCorruptState(statePath: string, reason: string, err?: unknown): void {
  console.warn('[main] state.json corrupt — quarantining and starting fresh', {
    reason,
    ...(err ? { err: (err as Error).message } : {}),
    statePath,
  });
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  try {
    const corruptPath = `${statePath}.corrupt-${stamp}`;
    const buf = readFileSync(statePath);
    writeFileSync(corruptPath, buf);
    console.warn('[main] corrupt state.json backed up', { corruptPath });
  } catch (backupErr) {
    console.warn('[main] corrupt state.json backup failed', {
      err: (backupErr as Error).message,
    });
  }
}

function loadAppState(): AppState {
  const userDataDir = app.getPath('userData');
  const statePath = join(userDataDir, 'state.json');
  if (!existsSync(statePath)) return emptyState();
  let raw: unknown;
  try {
    raw = JSON.parse(readFileSync(statePath, 'utf-8'));
  } catch (err) {
    quarantineCorruptState(statePath, 'unparseable-json', err);
    return emptyState();
  }
  backupV0RecentProjects(userDataDir, raw);
  const parsed = parseAppState(raw);
  if (!parsed) {
    quarantineCorruptState(statePath, 'schema-invalid');
    return emptyState();
  }
  return parsed;
}

function saveAppState(state: AppState): boolean {
  const userDataDir = app.getPath('userData');
  const saved = saveAppStateToDir(userDataDir, state);
  if (process.env.OK_DESKTOP_E2E_SMOKE === '1') {
    getLogger('lifecycle').info(
      {
        event: 'desktop.window-restore.state-write',
        userDataDir,
        saved,
        savedWindows: state.savedWindows,
        caller: new Error().stack,
      },
      'recorded a desktop state write during smoke',
    );
  }
  return saved;
}

let appState: AppState = emptyState();

let pendingSchemaIncompatibility: SchemaIncompatibilityDiagnostic | null = null;
export function getPendingSchemaIncompatibility(): SchemaIncompatibilityDiagnostic | null {
  return pendingSchemaIncompatibility;
}
export function clearPendingSchemaIncompatibility(): void {
  pendingSchemaIncompatibility = null;
}

function spellingEnabled(): boolean {
  return personalSettings.read('spelling.checkWhileTyping').value;
}

async function changeSpellingFromMenu(win: BrowserWindow | null, enabled?: boolean): Promise<void> {
  const result = await personalSettings.setSpelling(enabled);
  if (result.status === 'applied') return;
  const target = win && !win.isDestroyed() ? win : BrowserWindow.getFocusedWindow();
  const kind = target && installedAppWindows().registry.byWebContents(target.webContents.id)?.kind;
  if (target && (kind === 'main' || kind === 'note' || kind === 'lone-file' || kind === 'terminal'))
    sendToRenderer(target.webContents, 'ok:spellcheck:problem', result.message);
  else
    await showErrorDialog(
      dialog,
      target,
      currentMenuTranslator()(MENU_LABELS.checkSpelling),
      result.message,
    );
}

function attachSpellcheckMenuToWindow(win: BrowserWindow): void {
  const openExternalSafely = handleShellOpenExternal({
    openExternal: (url) => shell.openExternal(url),
  });
  attachSpellcheckContextMenu(win.webContents, {
    isSpellCheckEnabled: spellingEnabled,
    canChangeSpellCheck: personalSettings.canChangeSpelling,
    canViewInSource: () => editorViewMenuStates.get(win.id).canViewInSource === true,
    setSpellCheckEnabled: (enabled) => void changeSpellingFromMenu(win, enabled),
    addToDictionary: (word) => {
      appSession().addWordToSpellCheckerDictionary(word);
    },
    openExternal: (url) => {
      void openExternalSafely(url).catch((err: unknown) => {
        getLogger('spellcheck-menu').warn({ err, url }, 'context-menu search openExternal failed');
      });
    },
    viewInSource: () => {
      if (win.isDestroyed()) return;
      sendToRenderer(win.webContents, 'ok:menu-action', {
        action: 'toggle-source',
        origin: { launcherBorne: false },
      });
    },
    popMenu: (input) => {
      popSpellcheckMenu({ Menu, window: win }, { ...input, translate: currentMenuTranslator() });
    },
  });
}
let lastFocusedWindow: BrowserWindow | null = null;
let wm: WindowManager;

let cloudRuntime: CloudRuntime | null = null;
let simulatedOffline: SimulatedOfflineSwitch | null = null;
let cloudFolderBindings: FolderBindingManager | null = null;
let syncedFolderCondition: SyncedFolderCondition | null = null;
let cloudCloseGuard: CloudCloseGuard | null = null;
const iconQuitGuard = Promise.withResolvers<IconQuitGuard>();
let cloudFrontDoor: FrontDoorAuth | undefined;
let cloudBackgroundHost: CloudBackgroundHost | undefined;
let cloudConvertCoordinator: CloudConvertCoordinator | null = null;
const cloudFolderDialogs = createCloudFolderDialogs({
  dialog,
  translate: () => currentMenuTranslator(),
  showWindowFor: dialogParentFor({
    showing: (brainUrl) => shownCloudWindows.showing(brainUrl),
    bringToFront: bringAppWindowToFront,
    windowOf: (id) => installedAppWindows().registry.window(id)?.window,
  }),
});
const folderBranchRequests = createFolderBranchRequests({
  windowFor: (brainUrl) => {
    const [shown] = shownCloudWindows.showing(brainUrl);
    const win =
      shown === undefined ? undefined : installedAppWindows().registry.window(shown)?.window;
    if (win === undefined || win.isDestroyed()) return null;
    const contents = win.webContents;
    return {
      id: contents.id,
      send: (request) => sendToRenderer(contents, 'ok:cloud:folder-branch-request', request),
      onGone: (listener) => {
        contents.once('destroyed', listener);
        return () => {
          contents.removeListener('destroyed', listener);
        };
      },
    };
  },
  randomUUID,
});
let agentSignIn: AgentSignIn | undefined;
let stopPersonalSettings: (() => Promise<void>) | null = null;
const DESKTOP_HAS_BACKGROUND_HOST = DESKTOP_PRODUCTS[DESKTOP_VARIANT.name].backgroundHost;

const agentHost = createAgentHost({
  fork: () => {
    const child = utilityProcess.fork(join(__dirname, 'utility/agent-host.js'), [], {
      stdio: 'pipe',
    });
    void forwardAgentHostOutput(child, getLogger('agent-host'));
    return child as unknown as AgentHostChild;
  },
  onThreadStarted: (key) => agentSignIn?.threadStarted(key),
  onChats: (chats) => cloudBackgroundHost?.reportChats(chats),
  log: getLogger('agent-host'),
});
pinBundledSkillsDir(process.resourcesPath, app.isPackaged);

let terminalReaper: TerminalReaper | null = null;
const agentCliSessions = createAgentCliSessions({
  platform: process.platform,
  stateDirOf: (brain) => agentBrainOf(brain).stateDir,
  resourceOf: (brain) => agentCliSignInResource(process.platform, agentHostBrainOf(brain)),
  mcpOf: (brain) => agentBrainOf(brain).mcp,
  signIn: { prefix: terminalSignInPrefix(openKnowledgeUserHomeDir()) },
  log: getLogger('terminal'),
});
let chatAttachmentSources: ProcessAttachmentSources | null = null;
let announcedShutdownCause: AppShutdownCause = 'quit';
const noteRestartPending = (): void => {
  announcedShutdownCause = 'relaunch';
};

function sweepConsoleHostsBeforeUpdate(): WindowsUpdateSurvivorSweepResult {
  const logger = getLogger('updater');
  return sweepWindowsUpdateSurvivors({
    installTree: process.resourcesPath,
    logger: {
      info: (event) => logger.info(event, 'Windows update console-host sweep complete'),
      warn: (event) => logger.warn(event, 'Windows update console-host sweep warning'),
    },
  });
}
const slidevPluginSources = slidevPluginFiles({
  isPackaged: app.isPackaged,
  resourcesPath: process.resourcesPath,
  mainDir: __dirname,
});
const slidevPlugin = createSlidevPlugin({
  manifest: slidevPluginSources.manifest,
  root: join(openKnowledgeUserHomeDir(), 'plugins', 'slidev'),
  verifier: {
    executable: resolveDetachedNodeExecutable(process.platform, app.isPackaged, process.execPath),
    script: slidevPluginSources.verifyScript,
  },
  runtimeSupported: () => runtimeDownloadSupported('node'),
  ensureRuntime: (signal) => ensureManagedRuntime('node', getLogger('managed-runtime'), { signal }),
  runtimeDownloadMB: async () =>
    (await findManagedRuntime('node')) === null ? describeRuntime('node').approxSizeMB : 0,
});
app.on('will-quit', () => slidevPlugin.stop());
const slideSourceAccount = (brainUrl: string) => accountForSlideSource(accountRead, brainUrl);
const deviceSlideOrigin = (brain: DeviceBrainIdentity) =>
  shellWindowMain?.localBrainServer(brain)?.origin ?? null;
const localCloudSlides = new LocalCloudSlides({
  workspaceRoot: () => join(app.getPath('userData'), 'cloud-slides'),
  account: slideSourceAccount,
  deviceOrigin: deviceSlideOrigin,
  deviceUnreachable: (brain) => shellWindowMain?.ensureLocalBrainServer(brain),
  endpoint: mainEndpointFetch(() => shellWindowMain?.mainEndpoint.current() ?? null),
  start: createLocalSlidevStarter({
    toolchain: slidevPluginToolchain({
      isPackaged: app.isPackaged,
      resourcesPath: process.resourcesPath,
      plugin: slidevPlugin,
    }),
    isPackaged: app.isPackaged,
    nodeExecutable: process.execPath,
  }),
  admission: createProcessDeckAdmission({
    fork: () =>
      utilityProcess.fork(join(__dirname, 'utility/slide-admission.js'), [], {
        env: buildUtilityForkEnv(process.env),
        serviceName: 'OpenKnowledge Slide Admission',
      } as unknown as Parameters<
        typeof utilityProcess.fork
      >[2]) as unknown as SlideAdmissionProcess,
  }),
});
const cloudSlides = new CloudSlidesCoordinator({
  preview: (deck, command, owner, refusals) =>
    localCloudSlides.request(deck, command, owner, { refusals }),
  deviceOrigin: deviceSlideOrigin,
  createWindow: (partition, title) =>
    new BrowserWindow({
      ...defaultWindowOptions(),
      ...slidesWindowChrome(),
      title,
      minWidth: WINDOW_MIN_SIZE.EDITOR.width,
      minHeight: WINDOW_MIN_SIZE.EDITOR.height,
      webPreferences: { contextIsolation: true, nodeIntegration: false, sandbox: true, partition },
    }),
});
const dockMemories = createDockMemories();

function terminalStateKey(win: BrowserWindow): string | null {
  return persistedDockKeyFor(dockShownOf(win));
}

function persistTerminalDockForWindow(
  win: BrowserWindow,
  update: Partial<PersistedTerminalDockState>,
): OkTerminalDockStateWriteResult {
  const stateKey = terminalStateKey(win);
  if (stateKey === null) return { ok: true };
  const committed = commitTerminalDockState({
    current: appState,
    stateKey,
    update,
    save: saveAppState,
  });
  appState = committed.state;
  return committed.result;
}

const terminalSnapshotWriters = new Set<string>();

function terminalSnapshotWriterKey(windowId: number, stateKey: string): string {
  return `${windowId}\n${stateKey}`;
}

function persistTerminalShutdownSessions(sessions: readonly TerminalShutdownSession[]): void {
  const byStateKey = shutdownStateByStateKey(sessions, (windowId, stateKey) =>
    terminalSnapshotWriters.has(terminalSnapshotWriterKey(windowId, stateKey)),
  );
  for (const [stateKey, byOrdinal] of byStateKey) {
    const committed = commitTerminalShutdownState({
      current: appState,
      stateKey,
      byOrdinal,
      save: saveAppState,
    });
    appState = committed.state;
    if (!committed.result.ok)
      getLogger('terminal').warn(
        { reason: committed.result.reason },
        'terminal tab state was not saved at shutdown',
      );
  }
}
const startupWaterfall = new StartupWaterfall({
  otelEnabled: false,
  onMark: ({ phase, elapsedMs }) => {
    getLogger('startup').info(startupMarkLine(phase, elapsedMs), `startup ${phase}`);
    flushDesktopLogger();
  },
});
const bootHeartbeatDeps: Required<BootHeartbeatDeps> = {
  log: getLogger('startup'),
  flushLog: flushDesktopLogger,
  setInterval: (cb, ms) => setInterval(cb, ms).unref(),
  clearInterval: (handle) => clearInterval(handle as ReturnType<typeof setInterval>),
};

const stopBootHeartbeat = startBootHeartbeat(
  bootHeartbeatDeps,
  BOOT_HEARTBEAT_EVENTS.boot,
  '[startup] boot in progress',
  () => ({ lastPhase: startupWaterfall.lastPhase ?? '(no phase marked yet)' }),
  { maxBeats: BOOT_HEARTBEAT_MAX_BEATS },
);
app.on('will-quit', stopBootHeartbeat);
app.on('will-quit', () => agentHost.stop());

let firstWindowShown = false;
let waterfallDeadlineTimer: ReturnType<typeof setTimeout> | undefined;

function emitStartupWaterfall(): void {
  if (waterfallDeadlineTimer !== undefined) {
    clearTimeout(waterfallDeadlineTimer);
    waterfallDeadlineTimer = undefined;
  }
  const payload = startupWaterfall.emit({
    info: (obj, msg) => getLogger('startup').info(obj, msg),
  });
  if (payload !== undefined) {
    if (startupWaterfall.otelEnabled) {
      for (const phase of startupWaterfall.mainPhaseIntervals()) {
        childSpan(phase.name, {}, phase.startMs, phase.endMs);
      }
    }
    endRoot();
  }
}

function onFirstWindowShown(): void {
  if (firstWindowShown) return;
  firstWindowShown = true;
  firstWindowVisible.resolve();
  stopBootHeartbeat();
  startupWaterfall.mark('windowShown');
  if (startupWaterfall.readyToEmit) {
    emitStartupWaterfall();
    return;
  }
  waterfallDeadlineTimer = setTimeout(() => {
    waterfallDeadlineTimer = undefined;
    emitStartupWaterfall();
  }, startupWaterfall.flushDeadlineMs);
  waterfallDeadlineTimer.unref?.();
}

function ingestRendererStartupMarks(marks: RendererMarks): void {
  startupWaterfall.ingestRendererMarks(marks);
  if (firstWindowShown && startupWaterfall.canEmit) emitStartupWaterfall();
}

let restoreRevealInactive = false;
const firstWindowVisible = Promise.withResolvers<void>();

let appIsActive = false;

let appHasEverBeenActive = false;

let updateRelaunchQuiet = false;

function endRestoreQuietReveal(): void {
  restoreRevealInactive = false;
}

const showGate = createShowGateRegistry({
  log: {
    warn: (obj, msg) => getLogger('show-gate').warn({ ...obj }, msg),
  },
  setTimeout: (cb, ms) => setTimeout(cb, ms),
  clearTimeout: (handle) => clearTimeout(handle as ReturnType<typeof setTimeout>),
  onShown: () => onFirstWindowShown(),
  shouldRevealInactive: () =>
    shouldRevealInactiveNow({
      restoreInProgress: restoreRevealInactive,
      appHasEverBeenActive,
      appIsActive,
      updateRelaunchQuiet,
    }),
});

const reducedTransparencyDeps: ReducedTransparencyDeps = {
  getAllWindows: () =>
    BrowserWindow.getAllWindows() as unknown as readonly BrowserWindowVibrancyTarget[],
  defaultVibrancy: VIBRANCY_DEFAULT,
  warn: (line) => {
    console.warn(line);
  },
};
let autoUpdaterHandle: StartAutoUpdaterHandle | null = null;
let nativeUpdateQuitPending = false;
let quitHandoffInFlight = false;
const nativeUpdateRisk = createNativeUpdateRisk(process.platform);
let quitWarningOpen = false;
const updatePreparation = createUpdatePreparation({
  selected: () =>
    nativeUpdateQuitPending ||
    nativeUpdateRisk.mayInstall() ||
    (autoUpdaterHandle?.installsOnQuit() ?? false),
  postponeQuit: (reason) => {
    if (nativeUpdateQuitPending || nativeUpdateRisk.mayInstall()) return false;
    autoUpdaterHandle?.suppressAutoInstallOnQuit(reason);
    return true;
  },
  unexpectedFailure: () =>
    getLogger('updater').error(
      { event: 'update.preparation-failed', cause: 'unexpected' },
      'an unexpected update preparation failure postponed installation',
    ),
  prepare: async () => {
    autoUpdaterHandle?.pauseRelaunchWatchdog();
    try {
      await cloudBackgroundHost?.drainForUpdate();
      return undefined;
    } catch (error) {
      if (!(error instanceof BackgroundHostDrainError))
        getLogger('updater').error(
          { event: 'update.preparation-failed', cause: 'unexpected' },
          'Cloud update preparation failed unexpectedly',
        );
      return error instanceof BackgroundHostDrainError && error.reason === 'recovery-held'
        ? 'cloud-recovery-held'
        : 'cloud-drain-incomplete';
    }
  },
  handOffBeforeQuit: async () => {
    quitHandoffInFlight = true;
    try {
      await autoUpdaterHandle?.handOffForQuit();
    } catch (err) {
      getLogger('updater').error(
        { event: 'update.quit-handoff-failed', cause: 'unexpected', err },
        'an unexpected quit handoff failure skipped install-on-quit',
      );
    } finally {
      quitHandoffInFlight = false;
    }
  },
  restore: () => cloudBackgroundHost?.resumeAfterUpdate(),
  blocked: (reason) => {
    getLogger('updater').warn(
      { reason },
      'Cloud sync postponed quitting while a native update may install',
    );
    if (quitWarningOpen) return;
    quitWarningOpen = true;
    const translate = currentMenuTranslator();
    void dialog
      .showMessageBox({
        type: 'warning',
        title: translate(NATIVE_MENU_LABELS.updateQuitPostponed),
        message: translate(
          reason === 'cloud-recovery-held'
            ? NATIVE_MENU_LABELS.updateQuitRecoveryHeld
            : NATIVE_MENU_LABELS.updateQuitDrainIncomplete,
        ),
        buttons: [
          translate(NATIVE_MENU_LABELS.updateRetryQuit),
          translate(NATIVE_MENU_LABELS.updateKeepOpen),
        ],
        defaultId: 1,
        cancelId: 1,
      })
      .then(
        ({ response }) => {
          quitWarningOpen = false;
          if (response === 0) app.quit();
          else handleQuitCancelled('update-quit-postponed');
        },
        () => {
          quitWarningOpen = false;
          handleQuitCancelled('update-quit-postponed');
          getLogger('updater').warn(
            { event: 'update.quit-warning-failed' },
            'the postponed quit dialog could not be displayed',
          );
        },
      );
  },
  defer: (callback) => setImmediate(callback),
  quit: () => app.quit(),
});

function handleQuitCancelled(source: QuitCancelSource): void {
  updatePreparation.cancel();
  terminalReaper?.withdrawAppShutdown();
  shutdownLatches.release(source);
}

const updateNoticeSource = (): StartAutoUpdaterHandle | null =>
  app.isPackaged || process.env.OK_UPDATER_FORCE_DEV === '1' ? autoUpdaterHandle : null;
let bundleReplaceWatcherHandle: BundleReplaceWatcherHandle | null = null;
let mcpWiringHandle: RunMcpWiringHandle | null = null;
let rendererReadySink: RendererReadySink | null = null;

let crashDetection: CrashDetection | null = null;
let rendererRecovery: RendererRecovery | null = null;
let desktopProcessObservability: DesktopProcessObservability | null = null;
let crashSentinelHeartbeat: NodeJS.Timeout | null = null;
let osShutdownNoted = false;
let sessionEnding = false;

let serverExitRecorder: ServerExitRecorder | null = null;
function getServerExitRecorder(): ServerExitRecorder {
  if (serverExitRecorder === null) {
    serverExitRecorder = createServerExitRecorder({
      now: () => new Date(),
      logger: getLogger('server-exit'),
    });
  }
  return serverExitRecorder;
}

const bugReportScreenshots = new Map<number, BugReportScreenshotEntry>();

const bugReportSendMedia = createBugReportMediaHold({
  onEvict: (reportId) => {
    getLogger('bug-report').info(
      { event: 'bug-report.media-evicted', reportId },
      "bug-report: dropped a held report's media to stay under the cap",
    );
  },
});

const bugReportSendMediaReapers = new Set<number>();

function reapHeldReportMediaWith(sender: Electron.WebContents): void {
  const composedBy = sender.id;
  if (bugReportSendMediaReapers.has(composedBy)) return;
  bugReportSendMediaReapers.add(composedBy);
  sender.once('destroyed', () => {
    bugReportSendMediaReapers.delete(composedBy);
    bugReportSendMedia.forgetOwner(composedBy);
  });
}

const BUG_REPORT_SCREENSHOT_PREVIEW_WIDTH = 720;

const bugReportSidecar = createBugReportSidecarStore({
  dir: okBugReportsDir(),
  logger: {
    warn: (data, message) => getLogger('bug-report').warn(data as Record<string, unknown>, message),
  },
});

const editorActiveTargets = new EditorActiveTargetRegistry();

function currentActiveTarget(): EditorActiveTargetSnapshot {
  return editorActiveTargets.current(BrowserWindow.getFocusedWindow()?.id ?? null);
}

const editorViewMenuStates = new EditorViewMenuStateRegistry();

const editorServerCapabilities = new EditorServerCapabilitiesRegistry();

const rendererDevUrl = resolveRendererDevUrl(app.isPackaged, process.env);

function runDriverBootSmokeInProduction(): void {
  runDriverBootSmoke({
    fork: (entry) =>
      utilityProcess.fork(entry, [], {
        serviceName: 'OpenKnowledge Driver Boot',
      }) as unknown as DriverUtilityLike,
    quit: () => {
      try {
        app.quit();
      } catch {}
    },
    setTimeout: (fn, ms) => {
      setTimeout(fn, ms);
    },
    utilityEntryPath: join(__dirname, 'utility/server-entry.js'),
  });
}

function withWindowRuntimeArgs(args: readonly string[]): string[] {
  const withServerName = withCliCommandNameArg(withMcpServerNameArg(args));
  const withLauncher = [...withServerName, `--ok-mcp-launcher=${DESKTOP_VARIANT.mcpLauncher}`];
  const cloudServer = parseCloudServer(configuredCloudOrigin() ?? '');
  const withAppFacts = [
    ...withLauncher,
    homeDirectoryArg(osHomedir()),
    legacyBetaInstallersArg(usesLegacyBetaInstallers(DESKTOP_VARIANT)),
  ];
  if (cloudServer === undefined && activeService?.kind !== 'device')
    throw new Error('No desktop service is ready.');
  const withCloudServer = [
    ...withAppFacts,
    cloudServer === undefined ? '--ok-cloud-device=1' : cloudServerArg(cloudServer),
    `--ok-update-eligibility=${UPDATE_ELIGIBILITY}`,
  ];
  const withTerminalCapability = withTerminalCapabilityArg(withCloudServer, isTerminalAvailable());
  const withSmoke =
    process.env.OK_DESKTOP_E2E_SMOKE === '1'
      ? [...withTerminalCapability, '--ok-e2e-smoke=1']
      : withTerminalCapability;
  return app.isAccessibilitySupportEnabled()
    ? [...withSmoke, '--ok-screen-reader-active=1']
    : withSmoke;
}

function readPositiveIntEnv(envVar: string): number | undefined {
  const raw = process.env[envVar];
  if (raw === undefined || raw.trim() === '') return undefined;
  const parsed = Number(raw);
  if (!Number.isSafeInteger(parsed) || parsed <= 0) {
    getLogger('lifecycle').warn(
      { event: 'desktop-env-override-rejected', envVar, raw },
      `[main] ignoring malformed ${envVar}; expected a positive integer count of milliseconds`,
    );
    return undefined;
  }
  return parsed;
}

function rendererRoot(): string {
  return app.isPackaged ? join(process.resourcesPath, 'app') : join(__dirname, '../renderer');
}

let appWindows: AppWindows<BrowserWindow> | null = null;

function installedAppWindows(): AppWindows<BrowserWindow> {
  if (appWindows === null) {
    throw new Error('an app window was asked for before the app session was installed at ready');
  }
  return appWindows;
}

function appSession(): Electron.Session {
  return session.fromPartition(APP_SESSION_PARTITION);
}

function appAddressHandler(): AppAddressHandler {
  const log = getLogger('app-address');
  if (rendererDevUrl !== null) {
    return createDevServerForwarder({
      devServerUrl: rendererDevUrl,
      fetch: (url, init) => net.fetch(url, init),
      log,
    });
  }
  return createAppSchemeHandler(rendererRoot());
}

function loneFileServerOrigin(port: number): string {
  return `http://127.0.0.1:${port}`;
}

function localServerShownBy(appWindow: AppWindow<BrowserWindow>): LocalServerShown | null {
  switch (appWindow.kind) {
    case 'lone-file': {
      const context = wm?.getContextForBrowserWindow(appWindow.window);
      return context?.ephemeral === undefined
        ? null
        : { origin: loneFileServerOrigin(context.port), folder: context.projectPath };
    }
    case 'main': {
      const shown = shellWindowMain?.shownBrainFolder(appWindow.id) ?? null;
      return shown === null
        ? null
        : (shellWindowMain?.localBrainServer(identityOf(shown.brain)) ?? null);
    }
    case 'note': {
      const brain = noteWindows?.brainOf(appWindow.id);
      return brain === undefined ? null : (shellWindowMain?.localBrainServer(brain) ?? null);
    }
    case 'terminal':
      return null;
  }
}

function loneFileSessionOf(appWindow: AppWindow<BrowserWindow>): LoneFileSessionResult {
  if (appWindow.kind !== 'lone-file') return null;
  const win = appWindow.window;
  const identity = wm?.getEphemeralIdentityForWindow(win);
  const context = wm?.getContextForBrowserWindow(win);
  if (identity === undefined || context?.ephemeral === undefined) return null;
  return {
    origin: loneFileServerOrigin(context.port),
    documentName: identity.documentPath,
    fileName: basename(identity.canonicalFilePath),
    path: identity.canonicalFilePath,
  };
}

function appWindowRuntimeArgs(): string[] {
  return withWindowRuntimeArgs([
    `--ok-app-version=${app.getVersion()}`,
    ...(windowInstanceLabels.renderer === null
      ? []
      : [`--ok-instance-label=${windowInstanceLabels.renderer}`]),
  ]);
}

const openExternalAddress = handleShellOpenExternal({
  openExternal: (url) => shell.openExternal(url),
});

async function openWindowRuleAddress(handed: HandedLink): Promise<void> {
  if (landing?.followWindowRuleLink(handed) !== true) await openExternalAddress(handed.url);
}

async function openClickedAddress(clicked: ClickedLink): Promise<void> {
  if (landing?.followCloudPageLink(clicked) !== true) await openExternalAddress(clicked.url);
}

function installAppSessionAtReady(): void {
  const appAddress = appAddressHandler();
  session.defaultSession.protocol.handle(APP_SHELL_SCHEME, appAddress);
  appWindows = installAppWindows({
    session: appSession(),
    appAddress,
    deliveredCertificate: () => shellWindowMain?.deliveredCertificate() ?? null,
    displayCapture: { ownsFrame: frameBelongsToOwnWindow, logger: getLogger('display-capture') },
    onWebContentsCreated: (listener) => {
      app.on('web-contents-created', (_event, contents) => listener(contents));
    },
    windowRule: {
      localServer: localServerShownBy,
      openFile: (folder, relPath) =>
        openAssetSafely(
          {
            projectPath: folder,
            platform: process.platform,
            openPath: (canonical) => shell.openPath(canonical),
          },
          relPath,
        ),
      handToSystem: (url, from) => openWindowRuleAddress({ url, ...from }),
      log: getLogger('window-rule'),
    },
    newWindow: (construction) => new BrowserWindow(construction),
    preload: join(__dirname, '../preload/index.js'),
    baseWebPreferences: DEFAULT_WEB_PREFERENCES,
    runtimeArguments: appWindowRuntimeArgs,
    showGate: {
      register: (window, opts) => showGate.register(window, opts),
    },
    logLoadFailure: (kind, err) =>
      getLogger('app-windows').warn({ kind, err }, 'an app window did not finish loading'),
  });
}

function prepareEditorWindow(
  win: BrowserWindow,
  opts: { chrome: WindowChromeKind; focusKey: string },
): void {
  rememberWindowChromeKind(win, opts.chrome);
  win.on('page-title-updated', (e) => {
    e.preventDefault();
  });
  applyCascadePosition(win);
  trackEphemeralWindowFocus(win, opts.focusKey);
  attachSpellcheckMenuToWindow(win);
  if (terminalReaper)
    wireWindowTerminalReap(win, terminalReaper, (windowId) => {
      dockMemories.forgetWindow(windowId);
    });
}

function placeAppWindow(
  win: BrowserWindow,
  bounds: PersistedWindowBounds | null,
  minSize: { readonly width: number; readonly height: number },
): void {
  const placement =
    bounds === null
      ? null
      : resolveRestoredPlacement({
          saved: bounds,
          workAreas: screen.getAllDisplays().map((display) => display.workArea),
          minSize,
        });
  if (placement === null) {
    applyCascadePosition(win);
    return;
  }
  win.setBounds(placement.bounds);
  if (placement.maximize || placement.fullscreen) {
    win.once('show', () => {
      if (win.isDestroyed()) return;
      if (placement.fullscreen) win.setFullScreen(true);
      else win.maximize();
    });
  }
  registerCascadeAnchor(win);
}

function mainWindowTitle(pageTitle: string): string {
  const title = pageTitle.trim() === '' ? app.getName() : pageTitle;
  return windowInstanceLabels.title === null ? title : `${title} (${windowInstanceLabels.title})`;
}

function openMainWindow(
  target: WindowTarget | null,
  opts: { readonly bounds: PersistedWindowBounds | null },
): AppWindowId {
  return installedAppWindows().createWindow({
    kind: 'main',
    ...(target === null ? {} : { target }),
    options: {
      ...defaultWindowFrame(),
      ...windowChromeOptsForKind('app-header', process.platform, nativeTheme.shouldUseDarkColors),
      minWidth: editorWindowMinSize(process.platform).width,
      minHeight: editorWindowMinSize(process.platform).height,
      title: mainWindowTitle(''),
    },
    prepare: (win) => {
      rememberWindowChromeKind(win, 'app-header');
      const publishFullscreen = () => {
        const id = mainWindowOf(win.webContents);
        if (id !== undefined) {
          installedAppWindows().registry.send(
            id,
            'ok:shell-window:native-fullscreen',
            win.isFullScreen(),
          );
        }
      };
      win.on('enter-full-screen', publishFullscreen);
      win.on('leave-full-screen', publishFullscreen);
      win.webContents.on('did-finish-load', publishFullscreen);
      win.on('page-title-updated', (event, title) => {
        event.preventDefault();
        win.setTitle(mainWindowTitle(title));
      });
      placeAppWindow(win, opts.bounds, editorWindowMinSize(process.platform));
      win.on('focus', () => {
        if (shutdownLatches.latched()) return;
        editorViewMenuStates.select(win.id);
      });
      attachSpellcheckMenuToWindow(win);
      if (terminalReaper)
        wireWindowTerminalReap(win, terminalReaper, (windowId) => {
          dockMemories.forgetWindow(windowId);
        });
    },
  }).id;
}

function appWindowBounds(id: AppWindowId): PersistedWindowBounds | null {
  const win = installedAppWindows().registry.window(id)?.window;
  if (win === undefined || win.isDestroyed()) return null;
  return {
    ...win.getNormalBounds(),
    isMaximized: win.isMaximized(),
    isFullScreen: win.isFullScreen(),
  };
}

function bringAppWindowToFront(id: AppWindowId): void {
  const win = installedAppWindows().registry.window(id)?.window;
  if (win === undefined) return;
  bringBrowserWindowToFront(win);
}

function bringBrowserWindowToFront(win: BrowserWindow): void {
  if (win.isDestroyed()) return;
  showGate.claimForeground(win);
  bringWindowToFront(win, activateAppForBringToFront);
}

let shellWindowMain: ShellWindowMain | null = null;
let noteWindows: NoteWindows | null = null;
let accountRead: AccountRead | null = null;
let landing: Landing<AppWindowId> | null = null;

function signedInAccountOn(brainUrl: string): string | null {
  return accountRead === null ? null : accountIdFor(accountRead.current(), brainUrl);
}

function installedShellWindowMain(): ShellWindowMain {
  if (shellWindowMain === null) {
    throw new Error('the shell windows were asked for before they were installed');
  }
  return shellWindowMain;
}

const shownCloudWindows = createShownCloudWindows({
  windowByContents: (webContentsId) => installedAppWindows().registry.byWebContents(webContentsId),
  view: (window) => shellWindowMain?.states.window(window)?.view,
  noteBrain: (window) => noteWindows?.brainOf(window),
  showing: (brain) => shellWindowMain?.states.showing(brain) ?? [],
});

function mainWindowOf(contents: Electron.WebContents | undefined): AppWindowId | undefined {
  const asker =
    contents === undefined ? undefined : installedAppWindows().registry.byWebContents(contents.id);
  return asker?.kind === 'main' ? asker.id : undefined;
}

const openFolderRequests = createOpenFolderRequests({
  reportedWindows: () =>
    installedShellWindowMain()
      .states.windows()
      .map((state) => state.window),
  onReport: (listener) => installedShellWindowMain().states.onChange(listener),
  openNewWindow: () => installedLanding().openNewWindow(),
  askToOpenFolder: (window) => {
    const target = installedAppWindows().registry.window(window)?.window;
    if (target !== undefined) sendMenuAction('open-folder', target.webContents);
  },
});

function focusedAppWindow() {
  const focused = BrowserWindow.getFocusedWindow();
  return focused === null
    ? undefined
    : installedAppWindows().registry.byWebContents(focused.webContents.id);
}

const brainFileJudge = createProcessBrainFileJudge({
  fork: (): BrainFileJudgeProcess =>
    utilityProcess.fork(join(__dirname, 'utility/brain-file-admission.js'), [], {
      env: buildUtilityForkEnv(process.env),
      serviceName: 'OpenKnowledge File Check',
    }),
  log: getLogger('landing'),
});

async function openLoneFile(
  path: string,
  placement: { readonly bounds: PersistedWindowBounds | null },
): Promise<LoneFileOpening> {
  ensureWindowManager();
  const planned = planLoneFile(path);
  if (planned.kind === 'inside-brain-folder') {
    getLogger('brain').warn(
      { file: path, folder: planned.folder },
      'a file handed over as a lone file is inside a brain folder; not opened as one',
    );
    return planned;
  }
  const { plan } = planned;
  await wm.createEphemeralWindow({
    canonicalFilePath: plan.canonicalFilePath,
    contentDir: plan.contentDir,
    documentPath: plan.path,
    bounds: placement.bounds,
  });
  appState = addRecentFile(appState, plan.canonicalFilePath, basename(plan.canonicalFilePath));
  saveAppState(appState);
  refreshApplicationMenu();
  return { kind: 'opened' };
}

function savedLoneFiles(): SavedLoneFile[] {
  return (wm?.getBrainContexts() ?? []).flatMap((context) => {
    const webContentsId = context.window.webContents.id;
    if (context.ephemeral === undefined || webContentsId === undefined) return [];
    const appWindow = installedAppWindows().registry.byWebContents(webContentsId);
    return appWindow === undefined
      ? []
      : [{ path: context.canonicalKey, bounds: appWindowBounds(appWindow.id) }];
  });
}

function placeNoteWindow(win: BrowserWindow, request: NoteWindowOpenRequest): void {
  switch (request.placement.kind) {
    case 'where-it-was':
      placeAppWindow(win, request.placement.bounds, WINDOW_MIN_SIZE.EDITOR);
      return;
    case 'brain-default':
      placeAppWindow(
        win,
        appState.noteWindowBounds[brainKey(request.brain)] ?? null,
        WINDOW_MIN_SIZE.EDITOR,
      );
      return;
    case 'beside-sibling':
      placeAppWindow(win, null, WINDOW_MIN_SIZE.EDITOR);
      return;
  }
}

function trackNoteWindowPlace(win: BrowserWindow, brain: BrainIdentity): void {
  const persist = () => {
    if (win.isDestroyed()) return;
    appState = setNoteWindowBounds(appState, brainKey(brain), {
      ...win.getNormalBounds(),
      isMaximized: win.isMaximized(),
      isFullScreen: win.isFullScreen(),
    });
    saveAppState(appState);
  };
  win.on('moved', persist);
  win.on('resized', persist);
  win.on('close', persist);
}

function openNoteWindowThroughOneWay(request: NoteWindowOpenRequest): {
  readonly id: AppWindowId;
  readonly window: BrowserWindow;
} {
  const nativeChrome = noteWindowNativeChromeOptions(process.platform);
  const made = installedAppWindows().createWindow({
    kind: 'note',
    target: {
      kind: 'brain',
      brain: request.brain,
      destination: { kind: 'doc', path: request.path },
    },
    options: {
      ...defaultWindowFrame(),
      ...nativeChrome,
      minWidth: WINDOW_MIN_SIZE.EDITOR.width,
      minHeight: WINDOW_MIN_SIZE.EDITOR.height,
      title: noteWindowTitle(request.path),
    },
    prepare: (win) => {
      win.on('page-title-updated', (event) => {
        event.preventDefault();
      });
      if (nativeChrome.vibrancy !== undefined) {
        setPreferredWindowVibrancy(win, nativeChrome.vibrancy);
      }
      attachSpellcheckMenuToWindow(win);
      placeNoteWindow(win, request);
      trackNoteWindowPlace(win, request.brain);
      win.on('focus', () => {
        if (shutdownLatches.latched()) return;
        editorViewMenuStates.select(win.id);
      });
    },
  });
  return { id: made.id, window: made.window };
}

function showCloudLinkRefused(server: string): void {
  if (activeService?.kind === 'device') {
    const translate = currentMenuTranslator();
    showErrorOnFocusedWindow(
      translate(NATIVE_MENU_LABELS.ossDeviceLabel),
      translate(NATIVE_MENU_LABELS.ossDevice),
    );
    return;
  }
  showErrorOnFocusedWindow(
    'Link not opened',
    `${server} is not the OpenKnowledge Cloud server this app signs in to, so the link was not opened and no sign-in was sent there.`,
  );
}

function installShellWindows(
  frontDoor: FrontDoorAuth | undefined,
  signOutUploads: Pick<SignOutUploads, 'pending' | 'settle'>,
  syncedItems: Pick<SyncedItemResolver, 'locate'>,
): void {
  const host = cloudBackgroundHost;
  if (host === undefined || frontDoor === undefined) return;
  const runtime = createCloudRuntime({
    logger: getLogger('cloud'),
    signOutAccount: (origin) => frontDoor.signOut(origin),
  });
  cloudRuntime = runtime;
  const registry = installedAppWindows().registry;
  const log = getLogger('brain-opening');
  const lookupFolderOwner = createFolderQuestion({
    env: process.env,
    onStateRootIgnored: (message) =>
      log.warn({ message }, 'the folder question looked in the user state folder'),
    onNativeBindingError: (message) =>
      log.warn({ message }, 'the folder question could not load its native binding'),
  });
  const shellMain = installShellWindowMain({
    ipc: ipcMain,
    registry,
    host,
    serverOptions: () => ({
      terminalAuthAvailable: isTerminalAvailable(),
      ...(rendererDevUrl === null
        ? { reactShellDistDir: rendererRoot() }
        : { devPageOrigin: new URL(rendererDevUrl).origin }),
    }),
    lookupFolderOwner,
    dialogs: createBrainDialogs({
      dialog,
      translate: currentMenuTranslator,
      parentOf: (id) => registry.window(id)?.window ?? null,
    }),
    signedIn: (server) => installedLanding().signedIn(server),
    newBrainFolders: createNewBrainFolders({
      lookupFolderOwner,
      created: (created) => {
        appState = setLastUsedBrainParent(appState, created.parent);
        saveAppState(appState);
        recordOnboardingFlow({
          flowKind: created.flowKind,
          entryPoint: 'create-new',
          warningsCount: 0,
        });
      },
    }),
    revealFolder: revealFolderWith(shell),
    cloudFolders: () => host.folderBindings,
    terminalAvailable: isTerminalAvailable,
    home: osHomedir,
    startKeepalive: startLockedServerKeepalive({
      readServerLock: (lockDir) => readServerLock(lockDir),
      logger: toKeepaliveLogger(getLogger('keepalive')),
    }),
    presentations: cloudSlides,
    forgetBrain: (brain) => installedLanding().forgetBrain(brain),
    movingToCloud: (brainId) => cloudConvertCoordinator?.movingLocalBrain(brainId) ?? false,
    logger: log,
  });
  shellWindowMain = shellMain;
  shellMain.states.onChange(() => {
    if (!shutdownLatches.latched()) refreshApplicationMenu();
  });
  const client = createMainEndpointClient(() => shellMain.mainEndpoint.current());
  if (activeService?.kind !== 'device')
    accountRead = createAccountRead({ endpoint: shellMain.mainEndpoint, client });
  stopPersonalSettings = personalSettings.follow({
    endpoint: shellMain.mainEndpoint,
    client: createMainSettingsClient(() => shellMain.mainEndpoint.current()),
    changes: host,
  });
  shellMain.states.onBrainShown(({ brain, shown }) => {
    if (!shown) return;
    agentHost.warm();
    if (brain.host === 'cloud') agentSignIn?.brainOpened(brain.server);
  });
  const notes = installNoteWindows<BrowserWindow>({
    presence: shellMain.states,
    openWindow: openNoteWindowThroughOneWay,
    focusWindow: (win) => {
      showGate.claimForeground(win);
      if (win.isMinimized()) win.restore();
      win.focus();
    },
    boundsOf: (win) => ({
      ...win.getNormalBounds(),
      isMaximized: win.isMaximized(),
      isFullScreen: win.isFullScreen(),
    }),
    deliverMainAction: (target, action) => {
      bringAppWindowToFront(target);
      registry.send(target, 'ok:note-window:main-action', action);
    },
  });
  noteWindows = notes;
  registry.onFocused((appWindow) => {
    if (appWindow.kind === 'note') notes.focused(appWindow.id);
  });
  landing = installLanding<AppWindowId>({
    ipc: ipcMain,
    registry,
    locateBrainFolder: (brain) => shellMain.locateBrainFolder(brain),
    mainWindows: {
      open: (target, placement) => openMainWindow(target, placement),
      boundsOf: appWindowBounds,
      bringToFront: bringAppWindowToFront,
      focused: focusedAppWindow,
    },
    loneFiles: { open: openLoneFile, saved: savedLoneFiles },
    noteWindows: {
      saved: () => notes.restorable(),
      restore: (saved) =>
        notes.restore(
          saved.map(({ brain, path, bounds }) =>
            bounds === null ? { brain, path } : { brain, path, bounds },
          ),
        ),
    },
    views: shellMain.states,
    startBrainByFolder: (window, brain, folder) =>
      shellMain.startBrainByFolder(window, brain, folder),
    lookupFolderOwner,
    locateSyncedDocument: (brainUrl, docName) =>
      syncedItems.locate(brainUrl, { kind: 'document', docName }),
    state: {
      read: () => appState,
      write: (next) => {
        appState = next;
        saveAppState(appState);
      },
    },
    account: {
      cloudOrigin: () => configuredCloudOrigin() ?? null,
      frontDoor: host.frontDoor,
      signOutOrigin: (origin) => runtime.signOutOrigin(origin),
      backgroundProcess: {
        current: () => backgroundStateOf(shellMain.statusForWindows()),
        subscribe: (listener) => shellMain.onStatusForWindows(() => listener()),
      },
      signOutUploads,
    },
    links: {
      refuseCloudLink: (server) => showCloudLinkRefused(server),
      judgeBrainFile: (brainFolder, file) => brainFileJudge.judge(brainFolder, file),
      refuseFile: (path, reason, cause) => {
        const attachedType =
          process.platform === 'darwin' && cause instanceof SingleFileNotFoundError
            ? 'info'
            : 'error';
        void showErrorDialog(
          dialog,
          dialogParentWindow(),
          'Cannot open this file',
          `${path}\n\n${reason}`,
          { attachedType },
        );
      },
      signInAgents: () => agentSignIn?.signInFromLink() === true,
      reportBug: () => {
        revealWindowForRelaunch();
        sendMenuAction('report-bug');
      },
      revealApp: revealWindowForRelaunch,
    },
    onRecentsChanged: refreshApplicationMenu,
    now: () => new Date(),
    logger: getLogger('landing'),
  });
}

function brainWindowOf(win: BrowserWindow | null): AppWindow<BrowserWindow> | undefined {
  if (win === null || win.isDestroyed()) return undefined;
  const appWindow = installedAppWindows().registry.byWebContents(win.webContents.id);
  return appWindow?.kind === 'main' || appWindow?.kind === 'note' ? appWindow : undefined;
}

function brainShownIn(appWindow: AppWindow<BrowserWindow>): ShownBrain | null {
  const main = shellWindowMain;
  if (main === null) return null;
  if (appWindow.kind === 'main') {
    const shown = main.shownBrainFolder(appWindow.id);
    if (shown === null) return null;
    const view = main.states.window(appWindow.id)?.view;
    return {
      brain: identityOf(shown.brain),
      workspaceId: shown.brain.host === 'cloud' ? shown.brain.workspaceId : null,
      name: view?.kind === 'brain' ? view.name : null,
      folder: shown.folder,
    };
  }
  const brain = noteWindows?.brainOf(appWindow.id);
  return brain === undefined
    ? null
    : { brain, workspaceId: null, name: null, folder: main.brainFolder(brain) };
}

function installNewWindowEntryMenus(): void {
  if (landing === null) return;
  const translate = currentMenuTranslator();
  if (process.platform === 'darwin') {
    app.dock?.setMenu(
      Menu.buildFromTemplate(
        buildDockMenuTemplate({ onNewWindow: () => installedLanding().openNewWindow(), translate }),
      ),
    );
  } else if (process.platform === 'win32') {
    app.setUserTasks(buildWindowsTaskbarTasks({ execPath: process.execPath, translate }));
  }
}

function installedLanding(): Landing<AppWindowId> {
  if (landing === null) throw new Error('the landing was asked for before it was installed');
  return landing;
}

function ensureWindowManager() {
  if (wm) return;
  const rendererEntryPath = appRendererEntryPath();

  const bundleCliMjsPath = app.isPackaged
    ? join(
        process.resourcesPath,
        'app.asar.unpacked',
        'node_modules',
        '@inkeep',
        'openknowledge',
        'dist',
        'cli.mjs',
      )
    : join(__dirname, '../../../cli/dist/cli.mjs');

  const spawnCliServer: NonNullable<WindowManagerDeps['spawnSingleFileServer']> = async ({
    contentDir,
    reactShellDistDir,
    singleFile,
    reimportMissingDatabase,
    projectDir: brainDir,
  }) => {
    const brainRoot = brainDir ?? contentDir;
    const lockDir = brainLockDir(brainRoot, 'folder');
    if (!existsSync(lockDir)) {
      try {
        mkdirSync(lockDir, { recursive: true, mode: cloudStateDirectoryMode(lockDir) });
      } catch (err) {
        throw Object.assign(
          new Error(
            `spawnCliServer: failed to create lock dir at ${lockDir}: ${
              err instanceof Error ? err.message : String(err)
            }`,
          ),
          {
            kind: 'spawn-error' as const,
            code: (err as NodeJS.ErrnoException).code,
            cause: err,
          },
        );
      }
    }
    const spawnErrorLogPath = brainSpawnErrorLogPath(brainRoot);
    let spawnErrorLogFd: number;
    try {
      await prepareSpawnBrainLogsDir(brainRoot);
      spawnErrorLogFd = openSpawnErrorLog(spawnErrorLogPath, process.pid);
    } catch (err) {
      throw Object.assign(
        new Error(
          `spawnCliServer: server start failed while preparing diagnostics at ${spawnErrorLogPath}: ${
            err instanceof Error ? err.message : String(err)
          }`,
        ),
        {
          kind: 'spawn-error' as const,
          code: (err as NodeJS.ErrnoException).code,
          cause: err,
        },
      );
    }
    const spawnArgs = resolveDetachedSpawnArgs({
      platform: process.platform,
      isPackaged: app.isPackaged,
      parentExecPath: process.execPath,
      bundleCliMjsPath,
      reactShellDistDir,
      contentDir,
      spawnErrorLogFd,
      env: buildUtilityForkEnv(process.env, {
        startupTraceparent: injectTraceparent(),
        otlpEndpoint: process.env.OTEL_EXPORTER_OTLP_ENDPOINT,
      }),
      sqliteNativeRoot: resolveDetachedSqliteNativeRoot({
        isPackaged: app.isPackaged,
        resourcesPath: process.resourcesPath,
        mainDir: __dirname,
      }),
      ...(singleFile !== undefined ? { singleFile, projectDir: brainDir } : {}),
      terminalAuthAvailable: isTerminalAvailable(),
      ...(rendererDevUrl === null ? {} : { devPageOrigin: new URL(rendererDevUrl).origin }),
      ...(reimportMissingDatabase === true ? { reimportMissingDatabase: true } : {}),
    });
    let childRef: ReturnType<typeof spawn>;
    startupWaterfall.mark('serverSpawned');
    try {
      childRef = spawn(spawnArgs.file, spawnArgs.args, {
        ...spawnArgs.opts,
        windowsHide: true,
      });
    } catch (spawnErr) {
      try {
        closeSync(spawnErrorLogFd);
      } catch {}
      throw Object.assign(
        new Error(
          `spawnCliServer: child_process.spawn threw synchronously: ${
            spawnErr instanceof Error ? spawnErr.message : String(spawnErr)
          }`,
        ),
        {
          kind: 'spawn-error' as const,
          code: (spawnErr as NodeJS.ErrnoException).code,
          cause: spawnErr,
        },
      );
    }
    try {
      await new Promise<void>((resolveSpawn, rejectSpawn) => {
        const onSpawn = (): void => {
          childRef.removeListener('error', onError);
          resolveSpawn();
        };
        const onError = (err: Error): void => {
          childRef.removeListener('spawn', onSpawn);
          rejectSpawn(
            Object.assign(
              new Error(`spawnCliServer: child_process.spawn emitted 'error': ${err.message}`),
              {
                kind: 'spawn-error' as const,
                code: (err as NodeJS.ErrnoException).code,
                cause: err,
              },
            ),
          );
        };
        childRef.once('spawn', onSpawn);
        childRef.once('error', onError);
      });
    } finally {
      try {
        closeSync(spawnErrorLogFd);
      } catch {}
    }
    let exitRecord: { code: number | null; signal: string | null } | null = null;
    childRef.on('exit', (code, signal) => {
      exitRecord = { code, signal };
    });
    attachServerExitObserver(childRef, {
      lockDir,
      recordExit: (info) => getServerExitRecorder().recordExit(info),
      logger: getLogger('server-exit'),
    });
    childRef.unref();
    const pid = childRef.pid;
    if (pid === undefined) {
      throw new Error(
        'spawnCliServer: child_process.spawn did not return a pid after spawn-event resolution.',
      );
    }
    childRef.on('error', (err) => {
      getLogger('server-spawn').warn(
        { event: 'desktop-spawned-server-signal-failed', err, pid },
        'signalling a spawned server failed',
      );
    });
    childRef.channel?.unref();
    const stop: SpawnedServerStop =
      spawnArgs.stopMode === 'parent-ipc'
        ? { mode: 'parent-ipc', request: singleFileParentStop(childRef, () => exitRecord !== null) }
        : { mode: 'signal' };
    return heldChildServer(childRef, pid, () => exitRecord, stop);
  };

  wm = new WindowManager({
    createLoneFileWindow: ({ title, focusKey }) => {
      const made = installedAppWindows().createWindow({
        kind: 'lone-file',
        options: {
          ...defaultWindowFrame(),
          ...windowChromeOptsForKind(
            SINGLE_FILE_WINDOW_CHROME_KIND,
            process.platform,
            nativeTheme.shouldUseDarkColors,
          ),
          minWidth: editorWindowMinSize(process.platform).width,
          minHeight: editorWindowMinSize(process.platform).height,
          title,
        },
        prepare: (win) => {
          prepareEditorWindow(win, { chrome: SINGLE_FILE_WINDOW_CHROME_KIND, focusKey });
        },
      });
      return { window: made.window, loaded: made.loaded };
    },
    activateApp: activateAppForBringToFront,
    onBringToFront: showGate.claimForeground,
    spawnSingleFileServer: spawnCliServer,
    createEphemeralProjectDir: createEphemeralBrainDir,
    removeDir: (dir: string) => fsPromises.rm(dir, { recursive: true, force: true }),
    rendererEntryPath,
    spawnLockPollDeadlineMs: readPositiveIntEnv('OK_SPAWN_STARTUP_TIMEOUT_MS'),
    spawnLockProgressDeadlineMs: readPositiveIntEnv('OK_SPAWN_BIND_TIMEOUT_MS'),
    setTimeout: (cb, ms) => setTimeout(cb, ms),
    setInterval: (cb, ms) => setInterval(cb, ms).unref(),
    clearInterval: (handle) => clearInterval(handle as ReturnType<typeof setInterval>),
    ...serverProcessProbes(),
    realpathSync: (p) => realpathSync(p),
    log: getLogger('window-manager'),
    flushLog: flushDesktopLogger,
    createKeepalive: createDesktopKeepaliveFactory({
      readServerLock: (lockDir) => readServerLock(lockDir),
      logger: toKeepaliveLogger(getLogger('keepalive')),
    }),
  });
}

/*
 * UPSTREAM(electron/electron#19920): a BrowserWindow.focus() on a
 * backgrounded app reorders within the app without foregrounding it, so
 * bring-to-front needs this app-level activation as well.
 */
function activateAppForBringToFront(): void {
  if (process.platform === 'darwin') app.focus({ steal: true });
}

function revealWindowForRelaunch(): void {
  updateRelaunchQuiet = false;
  const decision = decideRelaunch({
    lastFocusedWindow,
    windows: BrowserWindow.getAllWindows(),
    firstWindowShown,
  });
  getLogger('lifecycle').info(
    { event: 'lifecycle.relaunch-reveal', action: decision.action },
    'relaunch without a target',
  );
  if (decision.action === 'reveal') {
    showGate.claimForeground(decision.window);
    bringWindowToFront(decision.window as unknown as BrowserWindowLike, activateAppForBringToFront);
    return;
  }
  if (decision.action === 'open-window') landing?.openNewWindow();
}

let refreshInFlight: Promise<void> | null = null;
let pendingRefresh = false;

let menuTranslator: MenuTranslator | null = null;

const personalSettings = createDesktopPersonalSettings({
  translate: (source) => currentMenuTranslator()(source),
  hasDeviceAuthority: DESKTOP_HAS_BACKGROUND_HOST,
  applySpelling: (enabled, change) =>
    applySpelling(appSession(), process.platform, app.getLocale(), enabled, change),
  refreshMenu: () => {
    refreshApplicationMenu();
    for (const win of BrowserWindow.getAllWindows()) {
      if (!win.webContents.isDestroyed())
        sendToRenderer(win.webContents, 'ok:spellcheck:changed', undefined);
    }
  },
  paths: backgroundHostPaths(
    DESKTOP_PRODUCTS[desktopChannel(app.isPackaged, DESKTOP_VARIANT.name, process.env)],
    osHomedir(),
  ),
  applyTheme: (source, trigger) => {
    applyThemeSource(
      {
        getThemeSource: () => nativeTheme.themeSource,
        setThemeSource: (value) => {
          nativeTheme.themeSource = value;
        },
        emit: emitThemeSourceRecord,
      },
      source,
      trigger,
    );
  },
  applyLanguage: (preference) => {
    menuTranslator = null;
    getLogger('menu-locale').info({ preference }, 'language preference changed; rebuilding menu');
    refreshApplicationMenu();
    installNewWindowEntryMenus();
  },
});
const readDiagnosticsRecord = followReportRecording(personalSettings);

function currentMenuTranslator(): MenuTranslator {
  if (menuTranslator === null) {
    const locale = resolveDesktopLocaleForPushed(personalSettings.current().language, {
      preferredSystemLanguages: () => app.getPreferredSystemLanguages(),
      env: process.env,
    });
    menuTranslator = createMenuTranslator(
      resolveMenuCatalogDir({
        isPackaged: app.isPackaged,
        resourcesPath: process.resourcesPath,
        mainDir: __dirname,
      }),
      locale,
    );
  }
  return menuTranslator;
}

let appBadge: AppBadge<NativeImage> | null = null;
let unreadOverlayImage: NativeImage | null = null;

function ensureAppBadge(): AppBadge<NativeImage> {
  if (appBadge === null) {
    const badge = createAppBadge<NativeImage>({
      platform: process.platform,
      dock: app.dock,
      setBadgeCount: (count) => app.setBadgeCount(count),
      windows: () => BrowserWindow.getAllWindows(),
      overlayIcon: () => {
        unreadOverlayImage ??= nativeImage.createFromBitmap(unreadOverlayBitmap(), {
          width: UNREAD_OVERLAY_SIZE,
          height: UNREAD_OVERLAY_SIZE,
        });
        return unreadOverlayImage;
      },
      describe: (count) =>
        currentMenuTranslator()(DESKTOP_NOTIFICATION_TEXT.unreadNotifications, { count }),
      label: app.isPackaged ? null : windowInstanceLabels.title,
      log: getLogger('app-badge'),
    });
    app.on('browser-window-created', (_event, window) => badge.attach(window));
    appBadge = badge;
  }
  return appBadge;
}

let desktopNotifications: DesktopNotifications | null = null;

function ensureDesktopNotifications(): DesktopNotifications {
  desktopNotifications ??= createDesktopNotifications({
    platform: process.platform,
    api: {
      isSupported: () => Notification.isSupported(),
      create: (options) => new Notification(options),
      removeGroup: (groupId) => Notification.removeGroup(groupId),
    },
    translate: currentMenuTranslator,
    open: openDesktopNotificationTarget,
    log: getLogger('desktop-notifications'),
  });
  return desktopNotifications;
}

function startHostedNotificationPoll(frontDoor: FrontDoorAuth): void {
  const log = getLogger('hosted-notifications');
  const poll = createHostedNotificationPoll({
    account: frontDoor,
    origin: launcherCloudOrigin,
    fetch: (url, init) => fetch(url, init),
    marks: createHostedNotificationMarkFile({
      path: join(app.getPath('userData'), 'hosted-notification-cursors.json'),
      log,
    }),
    notifications: ensureDesktopNotifications(),
    badge: ensureAppBadge(),
    focusedBrain: () => {
      const focused = BrowserWindow.getFocusedWindow();
      if (focused === null) return null;
      return shownCloudWindows.spec(focused.webContents.id)?.projectUrl ?? null;
    },
    brainName: (brainUrl) =>
      appState.recentProjects.find((p) => p.kind === 'cloud' && p.path === brainUrl)?.name ?? null,
    now: () => Date.now(),
    random: () => Math.random(),
    setTimer: (fn, ms) => setTimeout(fn, ms),
    clearTimer: (handle) => clearTimeout(handle as ReturnType<typeof setTimeout>),
    log,
  });
  if (poll === null) return;
  powerMonitor.on('resume', () => void poll.pollNow());
  app.once('will-quit', () => poll.stop());
  void poll.start();
}

function openDesktopNotificationTarget(target: DesktopNotificationTarget): void {
  if (target.kind === 'browser') {
    void shell.openExternal(target.url).catch((err: unknown) => {
      getLogger('desktop-notifications').warn({ err }, 'notification link did not open');
    });
    return;
  }
  const landed = landingTargetOf(target);
  if (landed !== null) landing?.land(landed);
}

function reportedBrainName(brain: BrainIdentity): string | null {
  const states = shellWindowMain?.states;
  for (const window of states?.showing(brain) ?? []) {
    const view = states?.window(window)?.view;
    if (view?.kind === 'brain' && view.name !== null) return view.name;
  }
  return null;
}

function shellNotificationSourceFor(sender: WebContents): ShellNotificationSource | null {
  const appWindow = installedAppWindows().registry.byWebContents(sender.id);
  if (appWindow === undefined) return null;
  const shown = brainShownIn(appWindow);
  if (shown !== null)
    return {
      kind: 'brain',
      brain: shown.brain,
      brainName: shown.name ?? reportedBrainName(shown.brain) ?? '',
    };
  const view = shellWindowMain?.states.window(appWindow.id)?.view;
  if (view?.kind !== 'home') return null;
  return {
    kind: 'home',
    place: view.place,
    homeName: currentMenuTranslator()(DESKTOP_NOTIFICATION_TEXT.home),
    ...(view.name === undefined ? {} : { placeName: view.name }),
  };
}

function refreshMenuWhenNoWindowIsFocused(): void {
  if (!shutdownLatches.latched() && BrowserWindow.getFocusedWindow() === null)
    refreshApplicationMenu();
}

function refreshApplicationMenu(): void {
  if (refreshInFlight !== null) {
    pendingRefresh = true;
    return;
  }
  refreshInFlight = runApplicationMenuRefresh()
    .catch((err) => {
      console.error('[main] refreshApplicationMenu failed', {
        err: err instanceof Error ? err.message : String(err),
      });
    })
    .finally(() => {
      refreshInFlight = null;
      if (pendingRefresh) {
        pendingRefresh = false;
        refreshApplicationMenu();
      }
    });
}

function clearRecentFiles(): void {
  appState = { ...appState, recentFiles: [] };
  saveAppState(appState);
  refreshApplicationMenu();
}

function runMenuDispatchCommand(
  command: Exclude<MenuDispatchCommand, 'open-settings'>,
  sender: Electron.WebContents,
): void {
  switch (command) {
    case 'new-window':
      landing?.openNewWindow();
      return;
    case 'open-folder-dialog':
      openFolderRequests.request(mainWindowOf(sender));
      return;
    case 'clear-recent-projects':
      installedLanding().clearRecentBrains();
      return;
    case 'clear-recent-files':
      clearRecentFiles();
      return;
    case 'check-for-updates':
      void autoUpdaterHandle?.checkForUpdatesNow().catch((err) => {
        console.warn('[main] checkForUpdatesNow rejected', {
          message: err instanceof Error ? err.message : String(err),
        });
      });
      return;
    case 'reconfigure-mcp-wiring':
      reconfigureMcpWiringNow(pickLoadedRendererForMcpDialog());
      return;
    case 'open-github':
    case 'open-docs':
    case 'open-discord':
      void shell.openExternal(menuDispatchHelpLinkUrl(command));
      return;
    case 'toggle-simulate-offline':
      toggleSimulatedOffline();
      return;
    case 'new-terminal-window':
      openTerminalWindow(BrowserWindow.fromWebContents(sender));
      return;
    default:
      command satisfies never;
      return;
  }
}

function toggleSimulatedOffline(): void {
  const target = simulatedOffline;
  if (target === null) return;
  void target.setEnabled(!target.enabled).finally(refreshApplicationMenu);
}

function isCloudBrainWindow(win: BrowserWindow | null): boolean {
  if (win === null || win.isDestroyed()) return false;
  const brainWindow = brainWindowOf(win);
  if (brainWindow !== undefined) return brainShownIn(brainWindow)?.brain.host === 'cloud';
  return false;
}

const brainFolders = createBrainFolders({
  cloudFolders: () => cloudFolderBindings,
});

function brainFolderFor(brain: BrainFolderTarget): string | null {
  return brainFolders.folderFor(brain);
}

function folderShownBy(win: BrowserWindow | null): string | null {
  if (win === null || win.isDestroyed()) return null;
  return brainFolderForWindow(win) ?? terminalWindowBrainFolder(win.id);
}

function terminalRootForWindow(win: BrowserWindow | null): TerminalRoot | null {
  const appWindow = brainWindowOf(win);
  if (appWindow?.kind === 'main') return shellWindowMain?.terminalRoot(appWindow.id) ?? null;
  if (!isTerminalAvailable()) return null;
  const folder = brainFolderForWindow(win);
  return folder === null ? null : { kind: 'brain-folder', folder };
}

function terminalPlaceOf(win: BrowserWindow): TerminalPlaceRequest {
  return {
    editorRoot: terminalRootForWindow(win),
    terminalWindow: getTerminalWindowContext(win.id),
    windowBrain: terminalBrainShownIn(win),
    brainRoot: brainTerminalRootOf,
  };
}

async function terminalScratchNoteFor(
  win: BrowserWindow | null,
): Promise<Pick<CliReadiness, 'scratchNote'>> {
  if (win === null) return {};
  const scratchNote = agentSessionScratchNote(terminalPlaceOf(win), agentBrainOf);
  return scratchNote === undefined ? {} : { scratchNote };
}

function brainTerminalRootOf(brain: AgentWindowBrain): TerminalRoot | null {
  const main = shellWindowMain;
  return main === null ? null : terminalRootOfBrain(brain, main);
}

function brainFolderForWindow(win: BrowserWindow | null): string | null {
  if (win === null || win.isDestroyed()) return null;
  const brainWindow = brainWindowOf(win);
  if (brainWindow !== undefined) return brainShownIn(brainWindow)?.folder ?? null;
  const ctx = wm?.getContextForBrowserWindow(win as unknown as BrowserWindowLike);
  if (ctx === undefined) return null;
  return brainFolderFor({ projectPath: ctx.projectPath });
}

function windowBrainCapabilities(win: BrowserWindow | null): {
  localFs: boolean;
  terminalCapable: boolean;
} {
  const cloud = isCloudBrainWindow(win);
  if (brainWindowOf(win) !== undefined)
    return { localFs: !cloud, terminalCapable: terminalRootForWindow(win) !== null };
  const ctx =
    win !== null && !win.isDestroyed()
      ? wm?.getContextForBrowserWindow(win as unknown as BrowserWindowLike)
      : undefined;
  return {
    localFs: !cloud,
    terminalCapable:
      ctx === undefined ? !cloud && isTerminalAvailable() : terminalRootForWindow(win) !== null,
  };
}

function windowSyncedFolder(win: BrowserWindow | null): boolean {
  if (win === null || win.isDestroyed()) return false;
  return syncedFolderCondition?.holdsFor(win.webContents.id) === true;
}

async function runApplicationMenuRefresh(): Promise<void> {
  const focusedWindow = BrowserWindow.getFocusedWindow();
  const focusedWindowId = focusedWindow?.id ?? null;
  const focusedAppWindow =
    focusedWindow === null || focusedWindow.isDestroyed()
      ? undefined
      : installedAppWindows().registry.byWebContents(focusedWindow.webContents.id);
  const editorViewMenuState = editorViewMenuStates.current(focusedWindowId);
  const viewMenuWindow = viewMenuWindowFor(
    focusedAppWindow?.kind ?? null,
    focusedAppWindow === undefined
      ? undefined
      : shellWindowMain?.states.window(focusedAppWindow.id)?.view,
    editorViewMenuState.editorMenuEnabled,
  );
  const serverCapabilities = editorServerCapabilities.current(focusedWindowId);
  const capabilities = windowBrainCapabilities(focusedWindow);
  await installApplicationMenu({
    appName: app.name,
    translate: currentMenuTranslator(),
    showDevToolsMenu: !app.isPackaged || DESKTOP_VARIANT.name !== 'stable',
    terminalCapable: capabilities.terminalCapable,
    localFs: capabilities.localFs,
    syncedFolder: windowSyncedFolder(focusedWindow),
    viewMenuWindow,
    dialog,
    errorDialogParent: dialogParentWindow,
    ...(landing === null
      ? {}
      : {
          onNewWindow: () => installedLanding().openNewWindow(),
          onOpenFolder: () =>
            openFolderRequests.request(mainWindowOf(BrowserWindow.getFocusedWindow()?.webContents)),
          getRecentBrains: () =>
            installedLanding()
              .recentBrains()
              .map(({ brain, name }) => ({ brain, name })),
          openRecentBrain: (brain: BrainIdentity) => installedLanding().openRecentBrain(brain),
          clearRecentBrains: () => installedLanding().clearRecentBrains(),
        }),
    openEphemeralFile: async (filePath) =>
      installedLanding().routeLink({ kind: 'file', path: filePath }),
    getRecentFiles: () => appState.recentFiles,
    clearRecentFiles,
    openExternalUrl: (url: string) => {
      void shell.openExternal(url);
    },
    reconfigureMcpWiring: canReconfigureMcpWiring()
      ? () => {
          reconfigureMcpWiringNow(pickLoadedRendererForMcpDialog());
        }
      : undefined,
    openSettings: () => landing?.openSettings(),
    onReportBug: () => sendMenuAction('report-bug'),
    onSendFeedback: () => sendMenuAction('send-feedback'),
    onCheckForUpdates: autoUpdaterHandle
      ? () => {
          void autoUpdaterHandle?.checkForUpdatesNow().catch((err) => {
            console.warn('[main] checkForUpdatesNow rejected', {
              message: err instanceof Error ? err.message : String(err),
            });
          });
        }
      : undefined,
    onUninstall: desktopSelfUninstallAvailable()
      ? () =>
          void startDesktopSelfUninstallFlow().catch((err) => {
            getLogger('lifecycle').error({ err }, 'desktop self-uninstall flow failed');
          })
      : undefined,
    onReload: (reload) => {
      const win = BrowserWindow.getFocusedWindow();
      if (win !== null) cloudCloseGuard?.reload(win, reload);
    },
    onNavigateBack: () => sendMenuAction('navigate-back'),
    onNavigateForward: () => sendMenuAction('navigate-forward'),
    noteWindow: focusedAppWindow?.kind === 'note',
    singleFileWindow:
      focusedWindow !== null &&
      wm?.getContextForBrowserWindow(focusedWindow as unknown as BrowserWindowLike)?.ephemeral !==
        undefined,
    activeTarget: currentActiveTarget(),
    onOpenInNewWindow: () => {
      const focused = BrowserWindow.getFocusedWindow();
      const path = documentPathFromActiveTarget(editorActiveTargets.current(focused?.id ?? null));
      if (path === null) return;
      openNoteWindowFrom(brainWindowOf(focused), path, 'window-menu');
    },
    storeOwnsDocIdentity: serverCapabilities.storeOwnsDocIdentity,
    fileOps: serverCapabilities.fileOps,
    canEdit: serverCapabilities.canEdit,
    onNewFile: () => sendMenuAction('new-doc'),
    onNewFolder: () => sendMenuAction('new-folder'),
    onNewProject: () => sendMenuAction('new-project'),
    onRename: () => sendMenuAction('rename'),
    onDuplicate: () => sendMenuAction('duplicate'),
    onMoveToTrash: () => sendMenuAction('move-to-trash'),
    onUndo: () => runEditHistory('undo'),
    onRedo: () => runEditHistory('redo'),
    onCloseActiveTabOrWindow: () => sendMenuAction('close-active-tab-or-window'),
    onRevealInFinder: () => sendMenuAction('reveal-in-finder'),
    onSendToAi: () => sendMenuAction('send-to-ai'),
    onCopyFullPath: () => sendMenuAction('copy-full-path'),
    onCopyRelativePath: () => sendMenuAction('copy-relative-path'),
    ...buildViewMenuStateDeps(editorViewMenuState, sendMenuAction),
    onNewTerminalWindow:
      terminalWindowBrainFor(focusedWindow) === undefined
        ? undefined
        : () => openTerminalWindow(BrowserWindow.getFocusedWindow()),
    spellCheckEnabled: spellingEnabled(),
    onToggleSpellCheck: personalSettings.canChangeSpelling()
      ? () => void changeSpellingFromMenu(BrowserWindow.getFocusedWindow())
      : undefined,
    ...(simulatedOffline
      ? {
          simulateOfflineChecked: simulatedOffline.enabled,
          onToggleSimulateOffline: toggleSimulatedOffline,
        }
      : {}),
  });
}

function supportedPackagedInstall(): boolean {
  return isSupportedInstallShape(process.platform, app.getPath('exe'), process.env);
}

function canReconfigureMcpWiring(): boolean {
  return app.isPackaged && supportedPackagedInstall();
}

function desktopSelfUninstallAvailable(): boolean {
  if (process.platform !== 'darwin' || !app.isPackaged) return false;
  const appBundlePath = resolveAppBundleFromExecPath(process.execPath, process.platform);
  return appBundlePath !== null && isSupportedApplicationsBundle(appBundlePath, osHomedir());
}

function dialogParentWindow(): BrowserWindow | null {
  return (
    BrowserWindow.getFocusedWindow() ??
    BrowserWindow.getAllWindows().find((w) => !w.isDestroyed()) ??
    null
  );
}

function showErrorOnFocusedWindow(title: string, body: string): void {
  void showErrorDialog(dialog, dialogParentWindow(), title, body);
}

async function showMessageBoxAttached(options: MessageBoxOptions) {
  const target = dialogParentWindow();
  return target ? dialog.showMessageBox(target, options) : dialog.showMessageBox(options);
}

async function showDesktopUninstallNotice(
  spec: DesktopUninstallNoticeSpec,
  options: {
    width?: number;
    height?: number;
    resizable?: boolean;
  } = {},
): Promise<boolean> {
  const closeMeansConfirm = noticeCloseIsConfirm(spec);
  return new Promise((resolveNotice) => {
    let settled = false;
    const finish = (confirmed: boolean, win?: BrowserWindow) => {
      if (settled) return;
      settled = true;
      resolveNotice(confirmed);
      if (win !== undefined && !win.isDestroyed()) win.destroy();
    };

    void openDesktopUninstallRendererWindow({
      screen: { kind: 'notice', notice: spec },
      width: options.width ?? 480,
      height: options.height ?? 300,
      resizable: options.resizable ?? false,
      title: spec.title,
      onIntent: (intent, win) => {
        if (intent.kind === 'notice-confirm') {
          finish(true, win);
        } else if (intent.kind === 'notice-cancel') {
          finish(false, win);
        }
      },
      onClosed: () => finish(closeMeansConfirm),
    }).catch((err) => {
      getLogger('lifecycle').warn({ err }, 'desktop uninstall notice failed to load');
      finish(closeMeansConfirm);
    });
  });
}

function createDesktopUninstallUtilityWindow(options: {
  parent: BrowserWindow | null;
  width: number;
  height: number;
  minWidth?: number;
  minHeight?: number;
  title: string;
  modal?: boolean;
  resizable?: boolean;
  uninstallBridge?: boolean;
}): BrowserWindow {
  const win = new BrowserWindow({
    width: options.width,
    height: options.height,
    minWidth: options.minWidth,
    minHeight: options.minHeight,
    parent: options.parent ?? undefined,
    modal: options.modal ?? options.parent != null,
    resizable: options.resizable ?? true,
    minimizable: false,
    maximizable: false,
    show: false,
    title: options.title,
    fullscreenable: false,
    webPreferences: {
      ...DEFAULT_WEB_PREFERENCES,
      ...(options.uninstallBridge === true
        ? {
            preload: join(__dirname, '../preload/index.js'),
            additionalArguments: [UNINSTALL_PRELOAD_ARG],
          }
        : {}),
    },
  });
  win.setMenu(null);
  win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  return win;
}

const uninstallScreens = createUninstallScreenRegistry();

async function openDesktopUninstallRendererWindow(options: {
  screen: UninstallScreenSpec;
  width?: number;
  height?: number;
  minWidth?: number;
  minHeight?: number;
  title?: string;
  resizable?: boolean;
  preventClose?: boolean;
  onIntent: (intent: UninstallIntent, win: BrowserWindow) => void;
  onClosed?: () => void;
}): Promise<BrowserWindow> {
  const parent = BrowserWindow.getFocusedWindow();
  const win = createDesktopUninstallUtilityWindow({
    parent,
    width: options.width ?? 560,
    height: options.height ?? 420,
    minWidth: options.minWidth,
    minHeight: options.minHeight,
    title: options.title ?? 'Uninstall OpenKnowledge',
    resizable: options.resizable,
    uninstallBridge: true,
  });
  if (options.preventClose === true) {
    win.on('close', (event) => {
      event.preventDefault();
      handleQuitCancelled('uninstall-window');
    });
  }
  const release = uninstallScreens.open(win.webContents.id, {
    screen: options.screen,
    onIntent: (intent) => options.onIntent(intent, win),
  });
  const shown = new Promise<void>((resolveShown) => {
    win.once('ready-to-show', () => {
      if (!win.isDestroyed()) win.show();
      resolveShown();
    });
    win.once('closed', () => {
      release();
      options.onClosed?.();
      resolveShown();
    });
  });

  const theme = resolveUninstallWindowTheme(nativeTheme.shouldUseDarkColors);
  try {
    await win.loadURL(uninstallPageUrl(theme));
  } catch (err) {
    release();
    if (!win.isDestroyed()) win.destroy();
    throw err;
  }
  await shown;
  return win;
}

async function showDesktopUninstallBrainPicker(
  candidates: readonly DesktopUninstallBrainCandidate[],
): Promise<DesktopUninstallBrainCandidate[] | null> {
  const parent = BrowserWindow.getFocusedWindow();
  const workArea = (
    parent ? screen.getDisplayMatching(parent.getBounds()) : screen.getPrimaryDisplay()
  ).workArea;
  const width = Math.max(560, Math.min(820, workArea.width - 80));
  const height = Math.max(460, Math.min(680, workArea.height - 80));

  return new Promise((resolveSelection) => {
    let settled = false;
    const finish = (selection: DesktopUninstallBrainCandidate[] | null, win?: BrowserWindow) => {
      if (settled) return;
      settled = true;
      resolveSelection(selection);
      if (win !== undefined && !win.isDestroyed()) win.destroy();
    };

    void openDesktopUninstallRendererWindow({
      screen: {
        kind: 'picker',
        projects: candidates.map((candidate) => ({
          path: candidate.path,
          open: candidate.open,
          recent: candidate.recent,
          running: candidate.running,
        })),
      },
      width,
      height,
      minWidth: 560,
      minHeight: 420,
      onIntent: (intent, win) => {
        if (intent.kind === 'picker-confirm') {
          finish(selectDesktopUninstallBrainsByIndex(candidates, intent.selectedIndexes), win);
        } else if (intent.kind === 'picker-cancel') {
          finish(null, win);
        }
      },
      onClosed: () => finish(null),
    }).catch((err) => {
      getLogger('lifecycle').warn({ err }, 'desktop uninstall project picker failed to load');
      finish(null);
    });
  });
}

async function showDesktopUninstallFeedbackWindow(): Promise<UninstallFeedbackAnswers> {
  const accountEmail = await readUninstallAccountEmail({
    account: cloudFrontDoor,
    origin: launcherCloudOrigin,
    fetch: (url, init) => fetch(url, init),
    warn: (err) =>
      getLogger('lifecycle').warn({ err }, 'desktop uninstall could not read the account email'),
  });
  const parent = BrowserWindow.getFocusedWindow();
  const workArea = (
    parent ? screen.getDisplayMatching(parent.getBounds()) : screen.getPrimaryDisplay()
  ).workArea;
  const width = Math.max(520, Math.min(620, workArea.width - 80));
  const height = Math.max(520, Math.min(640, workArea.height - 80));

  return new Promise((resolveAnswers) => {
    let settled = false;
    const finish = (answers: UninstallFeedbackAnswers, win?: BrowserWindow) => {
      if (settled) return;
      settled = true;
      resolveAnswers(answers);
      if (win !== undefined && !win.isDestroyed()) win.destroy();
    };

    void openDesktopUninstallRendererWindow({
      screen: accountEmail === undefined ? { kind: 'survey' } : { kind: 'survey', accountEmail },
      width,
      height,
      minWidth: 480,
      minHeight: 420,
      title: 'Before you go',
      onIntent: (intent, win) => {
        if (intent.kind === 'survey-send') {
          finish(normalizeDesktopUninstallFeedbackAnswers(intent), win);
        } else if (intent.kind === 'survey-skip') {
          finish({}, win);
        }
      },
      onClosed: () => finish({}),
    }).catch((err) => {
      getLogger('lifecycle').warn({ err }, 'desktop uninstall feedback window failed to load');
      finish({});
    });
  });
}

async function collectDesktopUninstallFeedback(): Promise<void> {
  const outcome = await runDesktopUninstallFeedbackStep({
    collect: showDesktopUninstallFeedbackWindow,
    appVersion: app.getVersion(),
  });
  if (outcome.status === 'failed') {
    getLogger('lifecycle').warn({ err: outcome.error }, 'desktop uninstall feedback step failed');
  } else if (outcome.status === 'submitted' && !outcome.result.ok) {
    const log = getLogger('lifecycle');
    const line = 'desktop uninstall feedback was not delivered';
    if (outcome.result.reason === 'invalid') log.warn({ reason: outcome.result.reason }, line);
    else log.info({ reason: outcome.result.reason }, line);
  }
}

async function withDesktopUninstallProgress<T>(work: () => Promise<T>): Promise<T> {
  const win = await openDesktopUninstallRendererWindow({
    screen: { kind: 'progress' },
    width: 420,
    height: 220,
    resizable: false,
    preventClose: true,
    title: 'Uninstalling OpenKnowledge',
    onIntent: () => undefined,
  }).catch((err) => {
    getLogger('lifecycle').warn({ err }, 'desktop uninstall progress window failed to load');
    return null;
  });

  try {
    return await work();
  } finally {
    if (win !== null && !win.isDestroyed()) win.destroy();
  }
}

async function startDesktopSelfUninstallFlow(): Promise<void> {
  const appBundlePath = resolveAppBundleFromExecPath(process.execPath, process.platform);
  if (appBundlePath === null || !isSupportedApplicationsBundle(appBundlePath, osHomedir())) {
    await showMessageBoxAttached({
      type: 'error',
      message: 'OpenKnowledge cannot uninstall itself from this location.',
      detail:
        'Self-uninstall only works when OpenKnowledge.app is in Applications. Move this copy to the Trash manually.',
    });
    return;
  }

  let lockDirs: string[] = [];
  try {
    lockDirs = await discoverLockDirs();
  } catch (err) {
    getLogger('lifecycle').warn(
      { err },
      'desktop self-uninstall could not discover running project locks',
    );
  }

  const brainCandidates = collectDesktopUninstallBrainCandidates({
    recentProjects: appState.recentProjects,
    openProjectPaths: wm?.getOpenBrainPaths() ?? [],
    lockDirs,
  });
  const confirmation = await confirmDesktopUninstall({
    candidates: brainCandidates,
    showBrainPicker: showDesktopUninstallBrainPicker,
    showConfirmNotice: () =>
      showDesktopUninstallNotice(desktopUninstallConfirmNotice(), { height: 280 }),
  });
  if (!confirmation.proceed) return;

  const brainPaths = confirmation.projectPaths;
  const logPath = defaultDesktopUninstallLogPath(osHomedir());
  await runDesktopUninstallHandoffStep({
    collectFeedback: collectDesktopUninstallFeedback,
    launchHandoff: () =>
      withDesktopUninstallProgress(() =>
        launchDesktopUninstallHandoff(
          {
            cliPath: wrapperPathInBundle(process.execPath),
            projectPaths: brainPaths,
            logPath,
            appBundlePath,
          },
          {
            resultCommand: desktopUninstallResultCommand(
              process.execPath,
              app.isPackaged,
              app.getAppPath(),
              resolveDesktopLocaleForPushed(personalSettings.current().language, {
                preferredSystemLanguages: () => app.getPreferredSystemLanguages(),
                env: process.env,
              }),
            ),
          },
        ),
      ),
    showFailure: async ({ error }) => {
      getLogger('lifecycle').warn(
        { projectCount: brainPaths.length, logPath, error },
        'desktop self-uninstall handoff failed',
      );
      await showDesktopUninstallNotice(
        desktopUninstallFailureNotice({
          error,
          logPath,
          logText: readDesktopUninstallLogForDisplay(logPath),
        }),
        { width: 560, height: 520, resizable: true },
      );
    },
    suppressAutoInstallOnQuit: () => autoUpdaterHandle?.suppressAutoInstallOnQuit(),
    quit: () => {
      getLogger('lifecycle').info(
        { projectCount: brainPaths.length, logPath },
        'desktop self-uninstall scheduled after exit',
      );
      app.quit();
    },
  });
}

function maybeRunDesktopUninstallUiPreview(): void {
  const mode = resolveDesktopUninstallUiPreviewMode(
    process.env.OK_UNINSTALL_UI_PREVIEW,
    app.isPackaged,
  );
  if (mode === null) return;
  void runDesktopUninstallPreviewMode(mode).catch((err) => {
    getLogger('lifecycle').error({ err }, 'desktop uninstall UI preview failed');
  });
}

async function runDesktopUninstallPreviewMode(mode: DesktopUninstallUiPreviewMode): Promise<void> {
  if (mode === 'renderer') {
    await openDesktopUninstallRendererWindow({
      screen: { kind: 'notice', notice: desktopUninstallConfirmNotice() },
      onIntent: (intent, win) => {
        getLogger('lifecycle').info(
          { intent: intent.kind },
          'uninstall UI preview: renderer intent received',
        );
        if (!win.isDestroyed()) win.destroy();
      },
    });
    return;
  }
  if (mode === 'picker') {
    const selection = await showDesktopUninstallBrainPicker(
      desktopUninstallPreviewCandidates(osHomedir()),
    );
    getLogger('lifecycle').info(
      { cancelled: selection === null, selected: selection?.length ?? 0 },
      'uninstall UI preview: project picker resolved',
    );
    await openDesktopUninstallRendererWindow({
      screen: {
        kind: 'notice',
        notice: {
          title: describeDesktopUninstallPreviewSelection(selection),
          paragraphs: selection?.map((candidate) => candidate.path) ?? [],
          confirmLabel: 'Close',
        },
      },
      onIntent: (_intent, win) => {
        if (!win.isDestroyed()) win.destroy();
      },
    });
    return;
  }
  if (mode === 'notice') {
    const confirmed = await showDesktopUninstallNotice(desktopUninstallConfirmNotice(), {
      height: 280,
    });
    const acknowledged = await showDesktopUninstallNotice(
      desktopUninstallFailureNotice({
        error: 'The cleanup helper could not start. No cleanup was started.',
        logPath: defaultDesktopUninstallLogPath(osHomedir()),
        logText: null,
      }),
      { height: 440 },
    );
    getLogger('lifecycle').info(
      { confirmed, acknowledged },
      'uninstall UI preview: notices resolved',
    );
    await openDesktopUninstallRendererWindow({
      screen: {
        kind: 'notice',
        notice: {
          title: 'Notice results',
          paragraphs: [
            `confirm=${confirmed ? 'confirmed' : 'cancelled'}`,
            `failure=${acknowledged ? 'confirmed' : 'cancelled'}`,
          ],
          confirmLabel: 'Close',
        },
      },
      onIntent: (_intent, win) => {
        if (!win.isDestroyed()) win.destroy();
      },
    });
    return;
  }
  if (mode === 'survey') {
    const answers = await showDesktopUninstallFeedbackWindow();
    getLogger('lifecycle').info(
      { answered: hasUninstallFeedbackContent(answers) },
      'uninstall UI preview: churn survey resolved',
    );
    await openDesktopUninstallRendererWindow({
      screen: {
        kind: 'notice',
        notice: {
          title: describeDesktopUninstallPreviewAnswers(answers),
          paragraphs: [],
          confirmLabel: 'Close',
        },
      },
      onIntent: (_intent, win) => {
        if (!win.isDestroyed()) win.destroy();
      },
    });
    return;
  }
  await runDesktopUninstallUiPreview(mode);
}

function describeDesktopUninstallPreviewSelection(
  selection: readonly DesktopUninstallBrainCandidate[] | null,
): string {
  if (selection === null) return 'Picker cancelled';
  if (selection.length === 0) return 'Picker confirmed with no projects';
  return `Picker confirmed: ${selection.map((candidate) => candidate.path).join(', ')}`;
}

function describeDesktopUninstallPreviewAnswers(answers: UninstallFeedbackAnswers): string {
  if (!hasUninstallFeedbackContent(answers)) return 'Survey continued unanswered';
  return [
    'Survey answered',
    `reason=${answers.reason ?? '(none)'}`,
    `note=${answers.note ?? '(none)'}`,
    `email=${answers.email ?? '(none)'}`,
  ].join(' | ');
}

function desktopUninstallPreviewCandidates(home: string): DesktopUninstallBrainCandidate[] {
  return [
    { path: `${home}/Notes`, open: true, recent: true, running: true },
    { path: `${home}/Work/Team Handbook`, open: false, recent: true, running: false },
    { path: `${home}/Personal/Journal`, open: false, recent: true, running: false },
  ];
}

async function collectDesktopUninstallFeedbackPreview(): Promise<void> {
  const origin = process.env.OPENKNOWLEDGE_FEEDBACK_INTAKE_ORIGIN;
  const hasLocalIntake =
    typeof origin === 'string' && origin.length > 0 && !/openknowledge\.ai/i.test(origin);
  if (hasLocalIntake) {
    await collectDesktopUninstallFeedback();
    return;
  }
  await showDesktopUninstallFeedbackWindow();
  getLogger('lifecycle').warn(
    { submitted: false },
    'uninstall UI preview: feedback survey shown but not submitted — set OPENKNOWLEDGE_FEEDBACK_INTAKE_ORIGIN to the origin of a local feedback server to exercise delivery',
  );
}

async function runDesktopUninstallUiPreview(mode: DesktopUninstallFlowPreviewMode): Promise<void> {
  const log = getLogger('lifecycle');
  log.warn(
    { mode },
    'desktop uninstall UI preview started — non-destructive; no files are removed and the app is not trashed',
  );

  const home = osHomedir();
  const candidates = desktopUninstallPreviewCandidates(home);

  const confirmation = await confirmDesktopUninstall({
    candidates,
    showBrainPicker: showDesktopUninstallBrainPicker,
    showConfirmNotice: () =>
      showDesktopUninstallNotice(desktopUninstallConfirmNotice(), { height: 280 }),
  });
  if (!confirmation.proceed) {
    log.info({ mode }, 'desktop uninstall UI preview cancelled at the confirm surface');
    return;
  }

  const logPath = defaultDesktopUninstallLogPath(home);
  try {
    writeFileSync(
      logPath,
      'OpenKnowledge uninstall UI preview — this is a simulated log. Nothing was removed.\n',
    );
  } catch (err) {
    log.warn({ err, logPath }, 'uninstall UI preview: could not write placeholder log');
  }

  await runDesktopUninstallHandoffStep({
    collectFeedback: collectDesktopUninstallFeedbackPreview,
    launchHandoff: () =>
      withDesktopUninstallProgress(async () => {
        await new Promise((resolve) => setTimeout(resolve, 1400));
        return { ok: true };
      }),
    showFailure: async ({ error }) => {
      await showDesktopUninstallNotice(
        desktopUninstallFailureNotice({
          error,
          logPath,
          logText: readDesktopUninstallLogForDisplay(logPath),
        }),
        { width: 560, height: 520, resizable: true },
      );
    },
    suppressAutoInstallOnQuit: () => {},
    quit: () =>
      showDesktopUninstallResult(
        {
          appBundlePath: resolveAppBundleFromExecPath(process.execPath) ?? process.execPath,
          logPath,
          cleanup:
            mode === 'failure'
              ? { ok: false, error: 'Simulated cleanup failure (preview) — nothing was removed.' }
              : { ok: true },
        },
        {
          result: desktopUninstallResultCommand(process.execPath, app.isPackaged, app.getAppPath()),
        },
      ),
  });

  log.warn({ mode }, 'desktop uninstall UI preview finished — OpenKnowledge is still installed');
}

function runEditHistory(direction: 'undo' | 'redo'): void {
  routeEditHistory(direction, webContents.getFocusedWebContents(), {
    runsAppRenderer: (contents) => appWindows?.registry.byWebContents(contents.id) !== undefined,
    sendToAppRenderer: (action, contents) => sendMenuAction(action, contents),
  });
}

function sendMenuAction(
  action: OkMenuAction,
  sender: WebContents | null = null,
  origin: OkMenuActionOrigin = LAUNCHER_FREE_ORIGIN,
): void {
  const target = resolveMenuActionTarget(sender, {
    fromWebContents: (contents) => BrowserWindow.fromWebContents(contents),
    getFocusedWindow: () => BrowserWindow.getFocusedWindow(),
    getAllWindows: () => BrowserWindow.getAllWindows(),
  });
  if (!target) return;
  if (
    action === 'close-active-tab-or-window' &&
    (process.platform === 'win32' || process.platform === 'linux') &&
    brainWindowOf(target) === undefined &&
    wm?.getContextForBrowserWindow(target) === undefined &&
    getTerminalWindowContext(target.id) === undefined
  ) {
    target.close();
    return;
  }
  deliverMenuAction(target.webContents, { action, origin });
}

function terminalWindowBrainFor(win: BrowserWindow | null): TerminalWindowContext | undefined {
  return resolveTerminalWindowBrain(win, {
    isTerminalAvailable,
    getEditorContext: (target) => {
      const brainWindow = brainWindowOf(target);
      if (brainWindow !== undefined) {
        const shown = brainShownIn(brainWindow);
        if (brainWindow.kind === 'note' && shown?.brain.host === 'cloud') return undefined;
        return brainWindowTerminalContext(
          shown,
          windowViewOf(brainWindow),
          currentAccount(),
          terminalRootForWindow(target),
        );
      }
      const ctx = wm?.getContextForBrowserWindow(target);
      if (ctx === undefined) return undefined;
      return { projectName: ctx.projectName, terminalRoot: terminalRootForWindow(target) };
    },
    getTerminalContext: (target) => getTerminalWindowContext(target.id),
  });
}

function openTerminalWindow(source: BrowserWindow | null): void {
  const reaper = terminalReaper;
  if (reaper == null) return;
  const brain = terminalWindowBrainFor(source);
  if (brain === undefined) {
    getLogger('terminal').warn(
      {
        event: 'terminal.new-window.refused',
        reason: 'no-project',
        windowKind:
          source === null
            ? 'none'
            : (installedAppWindows().registry.byWebContents(source.webContents.id)?.kind ??
              'other'),
      },
      'New Terminal Window found no project for the requesting window',
    );
    return;
  }
  installedAppWindows().createWindow({
    kind: 'terminal',
    options: {
      ...defaultWindowFrame(),
      minWidth: WINDOW_MIN_SIZE.EDITOR.width,
      minHeight: WINDOW_MIN_SIZE.EDITOR.height,
      title: terminalWindowTitle(brain),
    },
    prepare: (win) => {
      win.on('page-title-updated', (e) => {
        e.preventDefault();
      });
      applyCascadePosition(win);
      attachSpellcheckMenuToWindow(win);
      trackTerminalWindow(win, { terminalReaper: reaper, project: brain });
    },
  });
  recordTerminalWindowOpened();
}

function windowBrainScope(win: BrowserWindow | null): {
  projectPath: string | undefined;
  apiOrigin: string | undefined;
} {
  if (!win) return { projectPath: undefined, apiOrigin: undefined };
  const brainWindow = brainWindowOf(win);
  if (brainWindow !== undefined) {
    const shown = brainShownIn(brainWindow);
    return {
      projectPath: shown?.folder ?? undefined,
      apiOrigin:
        shown === null ? undefined : shellWindowMain?.localBrainServer(shown.brain)?.origin,
    };
  }
  return resolveWindowBrainScope({
    editor: wm?.getContextForBrowserWindow(win as unknown as BrowserWindowLike),
  });
}

function windowBrainPath(win: BrowserWindow | null): string | undefined {
  return windowBrainScope(win).projectPath;
}

function localWindowBrainPath(win: BrowserWindow): DeviceBrainFolder | undefined {
  const brainWindow = brainWindowOf(win);
  if (brainWindow !== undefined) {
    const shown = brainShownIn(brainWindow);
    return shown?.brain.host === 'device' && shown.folder !== null
      ? deviceBrainFolder(shown.folder)
      : undefined;
  }
  const { projectPath: brainPath } = resolveWindowBrainScope({
    editor: wm?.getContextForBrowserWindow(win as unknown as BrowserWindowLike),
  });
  return brainPath === undefined ? undefined : deviceBrainFolder(brainPath);
}

function applyNoteWindowTargetChange(win: BrowserWindow, target: EditorActiveTargetSnapshot): void {
  const noteWindow = brainWindowOf(win);
  if (noteWindow?.kind !== 'note') return;
  const path = documentPathFromActiveTarget(target);
  if (path === null || noteWindows?.showDoc(noteWindow.id, path) !== true) return;
  win.setTitle(noteWindowTitle(path));
}

function openNoteWindowFrom(
  asker: AppWindow<BrowserWindow> | undefined,
  path: DocumentPath,
  entryPoint: NoteWindowEntryPoint,
): { ok: true; outcome: 'created' | 'focused' } | { ok: false; reason: 'no-project' } {
  const shown = asker === undefined ? null : brainShownIn(asker);
  if (shown === null || noteWindows === null) return { ok: false, reason: 'no-project' };
  return { ok: true, outcome: noteWindows.open({ brain: shown.brain, path, entryPoint }).outcome };
}

function createMcpWiringCliSurface(): McpWiringCliSurface {
  return {
    detectInstalledEditors: (cwd, home) => detectInstalledEditors(cwd, home),
    writeUserMcpConfigs: (writeOpts) => writeUserMcpConfigs(writeOpts),
    readExistingMcpEntry: (editorId, home) =>
      readExistingMcpEntry(userMcpTarget(editorId), '', home),
    classifyExistingMcpEntry: (editorId, home) =>
      classifyExistingMcpEntry(userMcpTarget(editorId), '', home),
    allEditorIds: ALL_EDITOR_IDS,
    editorTargets: { ...EDITOR_TARGETS, pi: userMcpTarget('pi') },
  };
}

interface ArmMcpWiringOpts {
  forceShow?: boolean;
  immediateDispatchTarget?: McpWiringDispatchTarget;
}

const pathInstallLogger = {
  event: (payload: { event: string; [key: string]: unknown }) =>
    getLogger('path-install').info(payload, payload.event),
};

function pathInstallProbeOpts() {
  return {
    home: osHomedir(),
    env: process.env,
    logger: pathInstallLogger,
    executablePath: app.isPackaged ? app.getPath('exe') : undefined,
    ...(app.isPackaged ? { platform: process.platform } : {}),
  };
}

async function applyPathInstallConsent(status: PathInstallConsent['status']) {
  const result = await ensureCliOnPath({
    executablePath: app.getPath('exe'),
    isPackaged: app.isPackaged,
    platform: process.platform,
    forceEnv: process.env.OK_M6B_FORCE ?? null,
    reclaimDisableEnv: process.env.OPENKNOWLEDGE_RECLAIM_DISABLE ?? null,
    home: osHomedir(),
    bundleVersion: app.getVersion(),
    logger: pathInstallLogger,
    consentDecision: { status, at: new Date().toISOString() },
  });
  terminalCommandReachability.invalidate();
  return result;
}

function buildUserGlobalSkillInstallOpts(): Parameters<typeof reconcileUserGlobalSkillBundles>[0] {
  return {
    home: osHomedir(),
    isPackaged: app.isPackaged,
    platform: process.platform,
    executablePath: app.getPath('exe'),
    forceEnv: process.env.OK_M6B_FORCE ?? null,
    reclaimDisableEnv: process.env.OPENKNOWLEDGE_RECLAIM_DISABLE ?? null,
    deps: {
      userGlobalBundles: USER_GLOBAL_BUNDLE_IDS.map((id) => ({ id, name: BUNDLE_SKILL_NAME[id] })),
      resolveBundledSkillDir: (bundle) => resolveBundledSkillDir(bundle, { checkDesktop: false }),
      readServerPackageVersion,
      writeTargetVersion: (home, target, version, surface) =>
        writeTargetVersion(home, target, version, surface),
      readBundleDecision: (home, name) => readBundleDecision(home, name),
      writeBundleDecision: (home, name, enabled) => writeBundleDecision(home, name, enabled),
      removeBundleFromDisk: (bundleId) =>
        removeUserGlobalSkillBundle(
          osHomedir(),
          bundleId as (typeof USER_GLOBAL_BUNDLE_IDS)[number],
          { cloud: true },
        ),
      recordSkillInstallEvent: (event) =>
        recordSkillInstallEvent(event as Parameters<typeof recordSkillInstallEvent>[0]),
    },
  };
}

function userGlobalSkillDestinations(home: string, name: string): { paths: string[] } {
  return { paths: cloudUserBundleDisclosure(home, name).paths };
}

function createMcpWiringOpts(opts: ArmMcpWiringOpts = {}) {
  return {
    isPackaged: app.isPackaged,
    executablePath: app.getPath('exe'),
    home: osHomedir(),
    platform: process.platform,
    ipcMain: rendererReadySink?.ipcMain ?? ipcMain,
    cli: createMcpWiringCliSurface(),
    showIconAndStartAtLogin: cloudBackgroundHost && {
      hasIconProgram: cloudBackgroundHost.hasIconProgram,
      iconPlace: cloudBackgroundHost.iconPlace,
      showIcon: async () => {
        await createMainSettingsClient(
          () => shellWindowMain?.mainEndpoint.current() ?? null,
        ).device.settings.update({ set: { 'background.showIcon': true } });
      },
      startAtLogin: (chosen: StartAtLoginChoice) =>
        createMainSettingsClient(
          () => shellWindowMain?.mainEndpoint.current() ?? null,
        ).device.startAtLogin.replace({ chosen }),
    },
    pathInstall: {
      computeDescriptor: () => computePathInstallDescriptor(pathInstallProbeOpts()),
      applyConsent: async (status: 'granted' | 'declined') => {
        const result = await applyPathInstallConsent(status);
        if (result.status === 'skipped') return { ok: true as const };
        return pathInstallOutcome(result);
      },
    },
    skills: {
      computeDescriptors: () =>
        ONBOARDING_BUNDLE_IDS.map((id) => {
          const home = osHomedir();
          const name = BUNDLE_SKILL_NAME[id];
          return { id, name, ...userGlobalSkillDestinations(home, name) };
        }),
      applyConsent: async (enabledIds: readonly string[]) => {
        const home = osHomedir();
        for (const id of ONBOARDING_BUNDLE_IDS) {
          try {
            await writeBundleDecision(home, BUNDLE_SKILL_NAME[id], enabledIds.includes(id));
          } catch (err) {
            return {
              ok: false as const,
              error: `Couldn't save your preference for ${BUNDLE_SKILL_NAME[id]}: ${
                err instanceof Error ? err.message : String(err)
              }`,
            };
          }
        }
        let reconciled: Awaited<ReturnType<typeof reconcileUserGlobalSkillBundles>>;
        try {
          reconciled = await reconcileUserGlobalSkillBundles(buildUserGlobalSkillInstallOpts());
        } catch (err) {
          return { ok: false as const, error: err instanceof Error ? err.message : String(err) };
        }
        return userSkillInstallOutcome(
          reconciled,
          ONBOARDING_BUNDLE_IDS.filter((id) => enabledIds.includes(id)).map(
            (id) => BUNDLE_SKILL_NAME[id],
          ),
          (name) => builtinSkillInstalled(home, name),
        );
      },
    },
    forceEnv: process.env.OK_M6B_FORCE ?? null,
    reclaimDisableEnv: process.env.OPENKNOWLEDGE_RECLAIM_DISABLE ?? null,
    forceShow: opts.forceShow ?? false,
    immediateDispatchTarget: opts.immediateDispatchTarget,
    logger: {
      info: (msg: string, ctx?: object) =>
        getLogger('mcp-wiring').info((ctx ?? {}) as Record<string, unknown>, msg),
      warn: (msg: string, ctx?: object) =>
        getLogger('mcp-wiring').warn((ctx ?? {}) as Record<string, unknown>, msg),
      error: (msg: string, ctx?: object) =>
        getLogger('mcp-wiring').error((ctx ?? {}) as Record<string, unknown>, msg),
      event: (payload: { event: string; [k: string]: unknown }) =>
        payload.severity === 'warn'
          ? getLogger('mcp-wiring').warn(payload, payload.event)
          : getLogger('mcp-wiring').info(payload, payload.event),
    },
  };
}

function armMcpWiring(opts: ArmMcpWiringOpts = {}): RunMcpWiringHandle {
  return runMcpWiringOnFirstLaunch(createMcpWiringOpts(opts));
}

function reconfigureMcpWiringNow(target: McpWiringDispatchTarget | undefined): boolean {
  if (!canReconfigureMcpWiring()) return false;
  mcpWiringHandle?.destroy();
  mcpWiringHandle = null;
  try {
    mcpWiringHandle = armMcpWiring({
      forceShow: true,
      immediateDispatchTarget: target,
    });
    return true;
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    console.error('[main] reconfigureMcpWiring failed', { err: message });
    showErrorOnFocusedWindow(
      'Set up OpenKnowledge integrations failed',
      `OpenKnowledge couldn't re-arm the MCP consent dialog:\n\n${message}`,
    );
    return false;
  }
}

function formatUnknownError(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function probeWindowsPath(bin: string): Promise<number | null> {
  const systemRoot = getWindowsEnvValue(process.env, 'SystemRoot') ?? 'C:\\Windows';
  return runWindowsPathProbe(
    realProbeSpawn,
    join(systemRoot, 'System32', 'where.exe'),
    bin,
    realProbeTimers,
  );
}

function probeLoginShellOnPath(args?: readonly string[]): Promise<number | null> {
  return runLoginShellProbe(
    realProbeSpawn,
    resolveShell(process.env, { platform: process.platform }),
    realProbeTimers,
    undefined,
    args,
  );
}

function resolveTerminalClaudeReadiness(brainRoot: string | undefined): Promise<ClaudeReadiness> {
  const scopes = classifyClaudeMcpScopes(brainRoot);
  return resolveClaudeReadiness({
    probeClaude: () =>
      probePlatformCliOnPath({
        platform: process.platform,
        bin: 'claude',
        probePosix: (args) => probeLoginShellOnPath(args),
        probeWindows: (bin) => probeWindowsPath(bin),
      }),
    isProjectMcpPreApprovable: () => scopes.projectOwn,
    mcpServerName: scopes.serverName,
  });
}

function resolveTerminalCliOnPath(cli: TerminalCli): Promise<CliReadiness> {
  return resolveCliOnPath({
    probe: () =>
      probePlatformCliOnPath({
        platform: process.platform,
        bin: TERMINAL_CLIS[cli].bin,
        probePosix: (args) => probeLoginShellOnPath(args),
        probeWindows: (bin) => probeWindowsPath(bin),
      }),
  });
}

const CLI_INSTALLED_MAP_TTL_MS = 60_000;
let cliInstalledMapCache: {
  at: number;
  value: Promise<Partial<Record<TerminalCli, boolean>>>;
} | null = null;

function resolveTerminalCliInstalledMap(): Promise<Partial<Record<TerminalCli, boolean>>> {
  const now = Date.now();
  if (cliInstalledMapCache && now - cliInstalledMapCache.at < CLI_INSTALLED_MAP_TTL_MS) {
    return cliInstalledMapCache.value;
  }
  const value = resolvePlatformCliInstalledMap({
    platform: process.platform,
    probePosix: (args) => probeLoginShellOnPath(args),
    probeWindows: (bin) => probeWindowsPath(bin),
  }).catch((err) => {
    cliInstalledMapCache = null;
    throw err;
  });
  cliInstalledMapCache = { at: now, value };
  return value;
}

function pickLoadedRendererForMcpDialog(): McpWiringDispatchTarget | undefined {
  const isUsable = (win: BrowserWindow): boolean =>
    !win.isDestroyed() && !win.webContents.isLoading();
  const focused = BrowserWindow.getFocusedWindow();
  if (focused && isUsable(focused)) return focused.webContents;
  return BrowserWindow.getAllWindows().find(isUsable)?.webContents;
}

function dispatchToastWhenReady(payload: EventChannels['ok:onboarding:toast']['payload']): void {
  dispatchStartupToastAcrossLoads(payload, {
    getAllWindows: () => BrowserWindow.getAllWindows(),
    onWindowCreated: (listener) => {
      const onCreated = (_event: Electron.Event, win: Electron.BrowserWindow) => listener(win);
      app.on('browser-window-created', onCreated);
      return () => app.off('browser-window-created', onCreated);
    },
    setTimeout: (fn, ms) => setTimeout(fn, ms),
    now: () => Date.now(),
    warn: (message, context) => console.warn(message, context),
  });
}

function createCloudFrontDoorAuth(closeGuard: () => CloudCloseGuard): FrontDoorAuth | undefined {
  if (!DESKTOP_HAS_BACKGROUND_HOST) return undefined;
  cloudBackgroundHost = startCloudBackgroundHost({
    home: osHomedir(),
    version: app.getVersion(),
    launch: appHostLaunchFor({
      isPackaged: app.isPackaged,
      resourcesPath: process.resourcesPath,
      mainDir: __dirname,
      execPath: process.execPath,
      explicitOrigin: process.env.OK_CLOUD_ORIGIN,
      env: hostEnvWithCloudOrigin(process.env, configuredCloudOrigin()),
      variant: DESKTOP_VARIANT.name,
    }),
    forkDetachedLauncher: () =>
      utilityProcess.fork(join(__dirname, 'utility/detached-launch.js'), [], {
        stdio: 'ignore',
        serviceName: `${DESKTOP_VARIANT.productName} Background Launcher`,
      }),
    showItemInFolder: (path) => shell.showItemInFolder(path),
    iconSetting: personalSettings.iconSetting,
    onQuit: () => closeGuard().quitAsAgreed(),
    appEnding: () => shutdownLatches.latched() || sessionEnding,
    onAccountChange: (origin, signedIn) => {
      landing?.accountChanged(origin, signedIn);
      if (origin === configuredCloudOrigin()) accountRead?.accountChanged();
    },
    answers: {
      quitWindows: () => closeGuard().askForQuit(),
      promptFolder: (opts) =>
        cloudFolderDialogs.promptFolder({
          projectUrl: String(opts.projectUrl ?? ''),
          ...(typeof opts.defaultPath === 'string' ? { defaultPath: opts.defaultPath } : {}),
        }),
      trashBoundFolder: (folder, admit) =>
        withSpan('ok.shell.trash_bound_folder', {}, async (span) => {
          const result = await trashBoundFolder(systemTrash, folder, admit);
          if (!result.ok) span.setAttribute('ok.shell.reason', result.reason);
          return result;
        }),
      trashBrainFolder: (folder, admit) =>
        withSpan('ok.shell.trash_brain_folder', {}, async (span) => {
          const result = await trashBrainFolder(systemTrash, folder, admit);
          if (!result.ok) span.setAttribute('ok.shell.reason', result.reason);
          return result;
        }),
      confirmSeedFolder: cloudFolderDialogs.confirmSeedFolder,
      chooseBranches: (question) => folderBranchRequests.ask(question),
      updateFromCli: async (install) =>
        DESKTOP_MANUAL_DOWNLOAD_URL === null
          ? {
              current: app.getVersion(),
              available: null,
              action: 'failed',
              message: 'Rebuild from newer source and reopen the app',
            }
          : (autoUpdaterHandle?.updateFromCli(install) ?? {
              current: app.getVersion(),
              available: null,
              action: 'failed',
              channel: DESKTOP_VARIANT.updateChannel,
              message: cliUpdateNotReadyMessage(
                DESKTOP_VARIANT.productName,
                DESKTOP_MANUAL_DOWNLOAD_URL,
              ),
            }),
    },
    appBindings: () => appState.cloudFolders,
    legacyUploads: {
      stagingBase: join(app.getPath('userData'), STAGING_ROOTS_DIR),
      handoffs: () => appState.cloudAssetHandoffs,
      carried: () => {
        if (Object.keys(appState.cloudAssetHandoffs).length === 0) return;
        appState = { ...appState, cloudAssetHandoffs: {} };
        saveAppState(appState);
      },
    },
    currentPrincipal: signedInAccountOn,
    mirrorBindings: (cloudFolders) => {
      appState = { ...appState, cloudFolders };
      saveAppState(appState);
    },
    logger: getLogger('cloud'),
  });
  const host = cloudBackgroundHost;
  reopenBackgroundUiOnAppFocus(
    {
      on: (event, listener) => {
        if (event === 'second-instance') secondInstanceListeners.add(listener);
        else app.on('activate', () => listener(null, []));
      },
    },
    () => host.ensureUi(),
  );
  return cloudBackgroundHost.frontDoor;
}

function launcherCloudOrigin(): string | null {
  if (activeService !== undefined) return configuredCloudOrigin() ?? null;
  return (
    launcherAccountOrigin({
      knownProjectUrls: [
        ...appState.recentProjects.filter((p) => p.kind === 'cloud').map((p) => p.path),
        ...appState.cloudFolders.map((binding) => binding.projectUrl),
      ],
      savedResource: readFederatedMcpPointer(osHomedir())?.resource,
      configuredOrigin: configuredCloudOrigin(),
    }) ?? null
  );
}

function createDesktopLauncherAccount(
  frontDoor: FrontDoorAuth | undefined,
  uploads: SignOutUploads,
): CloudAccountDeps {
  return createLauncherAccount({
    frontDoor,
    uploads,
    logger: getLogger('cloud'),
    origin: launcherCloudOrigin,
    runtime: () => cloudRuntime,
    isAppWindow: (event) => installedAppWindows().registry.windowOf(event) !== undefined,
  });
}

function assetStatusWindows(): AssetStatusWindow[] {
  return BrowserWindow.getAllWindows()
    .filter((win) => !win.webContents.isDestroyed())
    .map((win) => ({
      id: win.webContents.id,
      send: (event) => sendToRenderer(win.webContents, 'ok:cloud:asset-status', event),
    }));
}

function cloudHostFolderBindings(): FolderBindingManager {
  return (
    cloudBackgroundHost?.folderBindings ??
    createRemoteFolderBindingManager({
      request: () => Promise.reject(new Error('Cloud folders need the Cloud background process.')),
      subscribe: () => () => undefined,
      roots: {
        loadBindings: () => appState.cloudFolders,
        currentPrincipal: signedInAccountOn,
        stagingRoots: createStagingRoots(join(app.getPath('userData'), STAGING_ROOTS_DIR)),
        realpath: (folder) => realpathSync(folder),
        logger: getLogger('cloud'),
      },
    })
  );
}

function moveWindows(): MoveWindows {
  return createMoveWindows({
    translate: currentMenuTranslator,
    showMessageBox: showMessageBoxAttached,
    firstWindowShown: () => firstWindowVisible.promise,
    windowByContents: (webContentsId) =>
      installedAppWindows().registry.byWebContents(webContentsId),
    shownBrainFolder: (id) => shellWindowMain?.shownBrainFolder(id) ?? null,
    brainFolder: (brain) => shellWindowMain?.brainFolder(brain) ?? null,
    recentBrains: () => installedLanding().recentBrains(),
    land: (target) => installedLanding().land(target),
    landIn: (window, target) => installedLanding().landIn(window, target),
    routeLink: (link) => installedLanding().routeLink(link),
    forgetBrain: (brain) => installedLanding().forgetBrain(brain),
  });
}

function createCloudConvert(
  frontDoor: FrontDoorAuth,
  folderBindings: FolderBindingManager,
): CloudConvertCoordinator {
  const logger = getLogger('cloud');
  const channel = desktopChannel(app.isPackaged, DESKTOP_VARIANT.name, process.env);
  const knownBrainUrls = () => [
    ...appState.recentProjects.filter((p) => p.kind === 'cloud').map((p) => p.path),
    ...appState.cloudFolders.map((binding) => binding.projectUrl),
  ];
  const coordinator = createDesktopConvertCoordinator({
    logger,
    frontDoor,
    cloudOrigin: () =>
      launcherAccountOrigin({
        knownProjectUrls: knownBrainUrls(),
        savedResource: readFederatedMcpPointer(osHomedir())?.resource,
        configuredOrigin: configuredCloudOrigin(),
      }),
    ...moveWindows(),
    readServerLock: (lockDir) => readServerLock(lockDir),
    boundFolders: () => appState.cloudFolders.map((binding) => binding.folder),
    otherAppSyncing: (folder) =>
      otherInstallSyncing(
        folder,
        backgroundHostPaths(DESKTOP_PRODUCTS[channel], osHomedir()).stateRoot,
        osHomedir(),
        (unreadable) =>
          logger.warn(
            {
              product: unreadable.productLabel,
              registryPath: unreadable.registryPath,
              detail: unreadable.detail,
            },
            'cloud.convert.other-app-registry-unreadable',
          ),
        { failClosedOnUnreadable: channel === 'oss' },
      ),
    bindingTarget: (brainUrl, folder) => folderBindings.bindingTarget(brainUrl, folder),
    branchProposal: (folder) => folderBindings.branchProposal(folder),
    bindPrepared: (input) =>
      folderBindings.bindPrepared(input.projectUrl, input.projectName, input.folder, {
        attemptId: input.attemptId,
        ...(input.branches === undefined ? {} : { branches: input.branches }),
        projectDir: input.projectDir,
      }),
    userDataDir: app.getPath('userData'),
    forkHost: () => forkConvertHost(__dirname, DESKTOP_VARIANT),
  });
  const reportClose = (win: BrowserWindow) => {
    const webContentsId = win.webContents.id;
    win.once('closed', () => coordinator.windowClosed(webContentsId));
  };
  for (const win of BrowserWindow.getAllWindows()) reportClose(win);
  app.on('browser-window-created', (_event, win) => reportClose(win));
  return coordinator;
}

function dockShownOf(win: BrowserWindow): DockShown {
  const appWindow = installedAppWindows().registry.byWebContents(win.webContents.id);
  if (appWindow === undefined) return { kind: 'nothing' };
  if (appWindow.kind === 'main') {
    const view = shellWindowMain?.states.window(appWindow.id)?.view;
    if (view?.kind === 'home') return { kind: 'home', place: view.place };
    const shown = shellWindowMain?.shownBrainFolder(appWindow.id) ?? null;
    return shown === null ? { kind: 'nothing' } : { kind: 'brain', brain: identityOf(shown.brain) };
  }
  const file = loneFileSessionOf(appWindow)?.path;
  return file === undefined ? { kind: 'nothing' } : { kind: 'lone-file', file };
}

function terminalScopeOf(win: BrowserWindow): TerminalScope | null {
  return windowDockKeyFor(dockShownOf(win));
}

async function restartLoneFileServer(window: BrowserWindow): Promise<OkServerRestartOutcome> {
  const identity = wm?.getEphemeralIdentityForWindow(window);
  if (identity === undefined) return { ok: false, reason: 'other' };
  return wm.restartEphemeralServer(identity, window);
}

async function registerIpcHandlers() {
  const handle = createHandler(ipcMain);
  handle('ok:lone-file:session', (event) => {
    const appWindow = installedAppWindows().registry.windowOf(event);
    return appWindow === undefined ? null : loneFileSessionOf(appWindow);
  });
  handle(
    'ok:lone-file:open-link',
    loneFileLinkOpener<BrowserWindow>({
      registry: { windowOf: (event) => installedAppWindows().registry.windowOf(event) },
      noteFolderOf: (win) => wm?.getEphemeralIdentityForWindow(win)?.contentDir,
      platform: process.platform,
      openOutside: (noteFolder, relativePath) =>
        openAssetSafely(
          {
            projectPath: noteFolder,
            platform: process.platform,
            openPath: (canonical) => shell.openPath(canonical),
          },
          relativePath,
          { folderContainment: 'lifted-for-single-file' },
        ),
      openMarkdownFile: (path) => installedLanding().openMarkdownFile(path),
      log: logIpcError,
    }),
  );
  chatAttachmentSources = createProcessAttachmentSources({
    fork: (): AttachmentSourceProcess =>
      utilityProcess.fork(join(__dirname, 'utility/chat-attachment-source.js'), [], {
        env: buildUtilityForkEnv(process.env),
        serviceName: 'OpenKnowledge Attachment Reader',
      }),
    log: getLogger('chat-attachments'),
  });
  const chatAttachments = createChatAttachments({
    home: osHomedir(),
    log: getLogger('chat-attachments'),
    sources: chatAttachmentSources,
  });
  chatAttachments.sweep();
  const chatAttachmentSweep = setInterval(() => chatAttachments.sweep(), 24 * 60 * 60 * 1000);
  chatAttachmentSweep.unref();
  app.once('will-quit', () => clearInterval(chatAttachmentSweep));
  registerChatAttachmentIpc({
    ipc: ipcMain,
    attachments: chatAttachments,
    brainForSender: (event) => {
      if (!senderIsMainFrame(event)) return null;
      const win = BrowserWindow.fromWebContents(event.sender);
      const brainWindow = brainWindowOf(win);
      if (brainWindow !== undefined)
        return brainWindowAgentOwner(
          brainShownIn(brainWindow),
          shellWindowMain?.states.window(brainWindow.id)?.view,
        );
      const ctx =
        win && wm ? wm.getContextForBrowserWindow(win as unknown as BrowserWindowLike) : undefined;
      if (ctx === undefined) return null;
      return `local:${ctx.projectPath}`;
    },
  });

  const hostAuth = createCloudFrontDoorAuth(() => closeGuard);
  if (DESKTOP_VARIANT.name === 'oss') {
    const started = await cloudBackgroundHost?.attached;
    activeService = started?.kind === 'service' ? started.service : undefined;
    if (activeService === undefined) {
      await showErrorDialog(
        dialog,
        dialogParentWindow(),
        DESKTOP_VARIANT.productName,
        started?.kind === 'unavailable'
          ? started.message
          : currentMenuTranslator()(NATIVE_MENU_LABELS.ossConflict),
      );
      app.exit(1);
      throw new Error(GATEWAY_CONFLICT);
    }
    process.env.OK_CLOUD_ORIGIN = configuredCloudOrigin() ?? '';
  }
  serviceReady.resolve();
  const frontDoor = activeService?.kind === 'device' ? undefined : hostAuth;
  cloudFrontDoor = frontDoor;
  if (frontDoor) startHostedNotificationPoll(frontDoor);
  agentSignIn =
    frontDoor &&
    createAgentSignIn({
      frontDoor,
      home: osHomedir,
      externalAgentConnected: (home) => federatedEntryInstalled(home),
      configuredOrigin: configuredCloudOrigin(),
      logger: getLogger('cloud'),
    });
  const offlineHost = cloudBackgroundHost;
  simulatedOffline =
    offlineHost !== undefined &&
    simulateOfflineAvailable({ packaged: app.isPackaged, env: process.env })
      ? createSimulatedOfflineSwitch({
          ask: (kind, params) => offlineHost.ask(kind, params),
          logger: getLogger('cloud'),
        })
      : null;
  void simulatedOffline?.refresh().finally(refreshApplicationMenu);
  const cloudWindows = { cloudWindowSpec: shownCloudWindows.spec };
  const folderBindings = cloudHostFolderBindings();
  const syncedItems = createSyncedItemResolver({
    windows: cloudWindows,
    folderBindings,
    backgroundHost: cloudBackgroundHost ?? null,
    logger: getLogger('cloud'),
  });
  installShellWindows(
    hostAuth,
    {
      pending: (origin) => signOutUploads.pending(origin),
      settle: (origin, choice) => signOutUploads.settle(origin, choice),
    },
    syncedItems,
  );
  const writeToLink = createWriteToLinkTimer();
  const assetStatus = createAssetStatusRelay({
    windows: assetStatusWindows,
    brainOf: (webContentsId) => cloudWindows.cloudWindowSpec(webContentsId)?.projectUrl ?? null,
    onCreatedDelivered: (brainUrl, relPath) => writeToLink.created(brainUrl, relPath),
  });
  const stagingRoots =
    cloudBackgroundHost?.stagingRoots ??
    createStagingRoots(join(app.getPath('userData'), STAGING_ROOTS_DIR));
  cloudFolderBindings = folderBindings;
  const assetDrops = createAssetDropRegistry({
    load: () => appState.cloudAssetDrops,
    save: (cloudAssetDrops) => {
      appState = { ...appState, cloudAssetDrops };
      saveAppState(appState);
    },
    tracked: assetStatus.tracked,
  });
  const localRenderer = createLocalAssetGrants({
    shownBrain: (webContentsId) => shownCloudWindows.brain(webContentsId),
    account: () => accountRead?.current() ?? { status: 'unknown' },
    roots: (brainUrl, accountId) => folderBindings.accountRoots(brainUrl, accountId),
    pendingDrops: (brainUrl, roots) => assetDrops.pendingIn(brainUrl, roots),
    localCopy: (brainUrl, relPath) => folderBindings.localCopy(brainUrl, relPath),
    localCopies: (brainUrl) => folderBindings.localCopies(brainUrl),
  });
  installedShellWindowMain().states.onChange(() => localRenderer.recheck());
  accountRead?.onChange(() => {
    localRenderer.recheck();
    const registry = installedAppWindows().registry;
    for (const appWindow of registry.windows()) {
      registry.send(appWindow.id, 'ok:cloud:local-files-changed', undefined);
    }
  });
  installLocalAssetScheme(appSession(), localRenderer.scheme, getLogger('cloud'));
  if (frontDoor)
    folderBindings.onDaemonEvent((brainUrl, event, root) => {
      assetStatus.observe(brainUrl, event, root);
      assetDrops.observe(brainUrl, event);
    });
  if (frontDoor)
    folderBindings.onState(followFolderState({ relay: assetStatus, drops: assetDrops }));
  const probeOrigin = probeCloudOrigin(fetch);
  const signOutUploads = createSignOutUploads({
    brains: () => [
      ...stagingRoots.list().map((root) => root.projectUrl),
      ...appState.cloudFolders.map((binding) => binding.projectUrl),
      ...Object.keys(appState.cloudAssetDrops),
    ],
    signedInAccount: signedInAccountOn,
    pendingFiles: (brainUrl) =>
      assetDrops
        .pendingAt(brainUrl, folderBindings.ownedRoots(brainUrl))
        .map(({ relPath, root }) => ({ relPath, account: root.account })),
    held: (brainUrl, relPath) =>
      assetStatus
        .seed(brainUrl)
        .some(
          (entry) =>
            entry.relPath === relPath && entry.kind === 'status' && entry.status.kind === 'held',
        ),
    online: (origin) => probeOrigin(origin),
    endUploads: (brainUrl, mode) => folderBindings.endUploadsForSignOut(brainUrl, mode),
    logger: getLogger('cloud'),
  });
  const attachmentFolders = createAttachmentFolderSetting({
    lastKnown: (brainUrl) => cloudAttachmentFolderOf(appState, brainUrl),
    remember: (brainUrl, attachmentFolderPath) => {
      appState = setCloudAttachmentFolder(appState, brainUrl, attachmentFolderPath);
      saveAppState(appState);
    },
  });
  const closeGuard = installCloudCloseGuard<BrowserWindow>({
    onWindowCreated: (listener) => {
      app.on('browser-window-created', (_event, win) => listener(win));
    },
    onBeforeQuit: (listener) => {
      app.on('before-quit', (event) => {
        if (!event.defaultPrevented) listener();
      });
    },
    canAsk: (webContentsId) =>
      installedAppWindows().registry.byWebContents(webContentsId) !== undefined,
    holdsUnload: (win) => pageHoldsUnload(win.webContents),
    signal: (win, blocked) => {
      if (win.webContents.isDestroyed()) return;
      sendToRenderer(win.webContents, 'ok:cloud:close-blocked', blocked);
    },
    bringForward: bringBrowserWindowToFront,
    quit: () => app.quit(),
    onQuitCancelled: handleQuitCancelled,
  });
  cloudCloseGuard = closeGuard;
  iconQuitGuard.resolve(closeGuard);
  const cloudConvert = frontDoor && createCloudConvert(frontDoor, folderBindings);
  cloudConvertCoordinator = cloudConvert ?? null;
  void cloudConvert
    ?.recover()
    .catch((err: unknown) =>
      getLogger('cloud').warn(
        { err: err instanceof Error ? err : new Error(String(err)) },
        'cloud.convert.recover-failed',
      ),
    );
  syncedFolderCondition = createSyncedFolderCondition({
    windows: cloudWindows,
    folderBindings,
    agent: syncedItems,
  });
  syncedFolderCondition.onChange(refreshApplicationMenu);
  registerCloudIpc(cloudWindows, {
    windowStatus: shellWindowMain,
    shownCloudBrain: shownCloudWindows.brain,
    signedInAccountOn,
    cloudOrigin: () => configuredCloudOrigin() ?? null,
    ...(cloudConvert ? { convert: cloudConvert } : {}),
    ...(cloudBackgroundHost
      ? {
          backgroundHost: cloudBackgroundHost,
          broadcastBackgroundHost: (status: BackgroundHostStatus) => {
            for (const win of BrowserWindow.getAllWindows()) {
              if (win.webContents.isDestroyed()) continue;
              sendToRenderer(win.webContents, 'ok:cloud:background-host-status', status);
            }
          },
        }
      : {}),
    broadcastFolderState: (event) =>
      broadcastCloudFolderState(cloudWindows, BrowserWindow.getAllWindows(), event),
    folderBindings,
    folderBranchRequests,
    assetWriter: writeToLink.track(
      createAssetWriter({
        writeRoot: (brainUrl) => folderBindings.writeRoot(brainUrl),
        isBound: (brainUrl) =>
          folderBindings.assetRoots(brainUrl).some((root) => root.kind === 'folder'),
        rememberAttachmentFolder: (brainUrl, handed) =>
          attachmentFolders.forWrite(brainUrl, handed),
        publisher: createAssetPublisher(),
        onWritten: (handoff) => {
          assetDrops.written(handoff);
          folderBindings
            .uploadNow(handoff.projectUrl, uploadNowHandoff(handoff), handoff.root)
            .catch((err: unknown) =>
              getLogger('cloud').warn(
                { err, projectUrl: handoff.projectUrl },
                'cloud folder upload handoff failed',
              ),
            );
        },
      }),
    ),
    assetFiles: createAssetFileActions({
      roots: (brainUrl) => folderBindings.assetRoots(brainUrl),
      showItemInFolder: (absolutePath) => shell.showItemInFolder(absolutePath),
      removeGate: assetRemoveGate({ relay: assetStatus, drops: assetDrops }),
      onRemoved: (brainUrl, relPath, sha256, root) => {
        assetDrops.removed(brainUrl, relPath);
        assetStatus.removed(brainUrl, relPath);
        folderBindings
          .removeLinks(brainUrl, { relPath, sha256 }, root)
          .catch((err: unknown) =>
            getLogger('cloud').warn(
              { err, projectUrl: brainUrl },
              'cloud folder link removal failed',
            ),
          );
      },
    }),
    syncedFiles: createSyncedFileActions({
      resolver: syncedItems,
      stagingAreas: [
        join(app.getPath('userData'), STAGING_ROOTS_DIR),
        ...(cloudBackgroundHost ? [cloudBackgroundHost.stagingBase] : []),
      ],
      showItemInFolder: (absolutePath) => shell.showItemInFolder(absolutePath),
      openSafely: (folder, relPath) =>
        openAssetSafely(
          {
            projectPath: folder,
            platform: process.platform,
            openPath: async (canonical) => {
              const failure = await shell.openPath(canonical);
              if (failure !== '') {
                getLogger('cloud').warn(
                  { event: 'desktop-cloud-synced-open-os-failed', platform: process.platform },
                  'the OS did not open a synced file',
                );
              }
              return failure;
            },
          },
          relPath,
        ),
    }),
    localOnlyFiles: createLocalOnlyFiles({
      boundFolder: (brainUrl) => folderBindings.getState(brainUrl)?.folder ?? null,
      showItemInFolder: (absolutePath) => shell.showItemInFolder(absolutePath),
      openSafely: (folder, relPath) =>
        openAssetSafely(
          { projectPath: folder, platform: process.platform, openPath: shell.openPath },
          relPath,
        ),
    }),
    assetStatus,
    localRender: (webContentsId) => localRenderer.forWindow(webContentsId),
    assetLinkLeases: createAssetLinkLeases({
      lease: (brainUrl, lease) => folderBindings.leaseLinks(brainUrl, lease),
      release: (brainUrl, lease) => folderBindings.releaseLinks(brainUrl, lease),
    }),
    logger: getLogger('cloud'),
    closeGuard,
    agentsEndpoint: agentsEndpointFor,
    agentsCatalog: () => agentHost.catalog(),
    account: createDesktopLauncherAccount(frontDoor, signOutUploads),
  });

  handle(
    'ok:mcp-wiring:reconfigure',
    async (): Promise<boolean> => reconfigureMcpWiringNow(pickLoadedRendererForMcpDialog()),
  );

  handle('ok:spellcheck:toggle', () => personalSettings.setSpelling());

  handle('ok:uninstall:dispatch', (event, request) =>
    uninstallScreens.dispatch(event.sender.id, request),
  );

  const phaseTrace = createPtyPhaseTrace(process.env, 'main', (record) => {
    if (record.phase === 'paths') process.stderr.write(`${JSON.stringify(record)}\n`);
    getLogger('terminal').info({ ...record }, 'PTY phase');
  });
  phaseTrace?.mark('paths', 'point', {
    userDataDir: app.getPath('userData'),
    logDir: desktopLogDirectory(),
  });
  let nextTraceRequest = 0;
  let nextTraceFork = 0;
  const terminalManager = createTerminalManager({
    forkPtyHost: (windowId) =>
      observePtyFork(phaseTrace, windowId, phaseTrace ? ++nextTraceFork : 0, () =>
        utilityProcess.fork(join(__dirname, 'utility/pty-host.js'), [], {
          serviceName: `OpenKnowledge Terminal Host ${windowId}`,
          ...(phaseTrace ? { stdio: ['ignore', 'inherit', 'pipe'] } : {}),
        }),
      ) as unknown as PtyUtilityLike,
    sendData: (wc, payload) => sendToRenderer(wc, 'ok:pty:data', payload),
    phaseTrace,
    sendExit: (wc, payload) => sendToRenderer(wc, 'ok:pty:exit', payload),
    sendNotice: (wc, payload) => sendToRenderer(wc, 'ok:pty:notice', payload),
    newPtyId: () => randomUUID(),
    setTimer: (cb, ms) => setTimeout(cb, ms),
    clearTimer: (token) => clearTimeout(token as ReturnType<typeof setTimeout>),
    logger: {
      warn: (data) => getLogger('terminal').warn(data, String(data.event ?? 'terminal-manager')),
      info: (data) => getLogger('terminal').info(data, String(data.event ?? 'terminal-manager')),
    },
    recordShellExit,
    recordTerminalSession,
    recordConcurrentSessions,
    onShutdownSessions: persistTerminalShutdownSessions,
    onSessionEnded: (end) => agentCliSessions.ended(end),
  });
  terminalReaper = terminalManager;

  handle('ok:pty:create', async (event, opts) => {
    const traceContext = phaseTrace
      ? { scope: `request-${++nextTraceRequest}`, webContentsId: event.sender.id }
      : undefined;
    phaseTrace?.mark('ipc-create', 'begin', traceContext);
    let traceFailed = false;
    let unclaimedSession: AgentCliSession | undefined;
    try {
      const win = BrowserWindow.fromWebContents(event.sender);
      const scope = win === null ? null : terminalScopeOf(win);
      const start =
        win === null
          ? null
          : await resolveTerminalStart({
              ...terminalPlaceOf(win),
              launchCli: opts.launchCli,
              launchCommandRuns: opts.launchCommand !== undefined,
              savedCwd: () =>
                resolveTerminalSpawnCwd(opts.cwd, {
                  home: osHomedir(),
                  warn: (rejection) =>
                    getLogger('terminal').warn(rejection, 'saved terminal folder not used'),
                }),
              sessions: agentCliSessions,
              agentSession: (brain, cli, sessionId) =>
                agentHost.terminalSession(agentHostBrainOf(brain), cli, sessionId),
              brainPin: (brain) => agentBrainOf(brain).cli.pin,
              commandFolders: (brain) =>
                terminalCommandFolders(process.platform, osHomedir(), agentBrainOf(brain).cli),
              log: getLogger('terminal'),
            });
      if (start?.ok === true) unclaimedSession = start.place.agentSession;
      if (win === null || win.isDestroyed() || start === null || !start.ok) {
        const reason = start?.ok === false ? start.reason : 'no-project';
        logIpcError({
          event: 'ipc.error',
          channel: 'ok:pty:create',
          reason,
          handler: 'createPty',
          details: {
            refusal: win === null || win.isDestroyed() ? 'window-closed' : 'start-refused',
          },
        });
        return { ok: false, reason };
      }
      if (opts.launchCli !== undefined) {
        await observeTerminalLaunch({
          launchCli: opts.launchCli,
          projectRoot: start.place.projectRoot ?? start.place.cwd,
          log: getLogger('agent-gate'),
          snapshot: (brainRoot) =>
            collectDesktopHostSnapshot({
              resolve: createCliProbeResolver({ cwd: brainRoot, home: osHomedir() }),
            }),
        });
      }
      if (win.isDestroyed()) {
        logIpcError({
          event: 'ipc.error',
          channel: 'ok:pty:create',
          reason: 'no-project',
          handler: 'createPty',
          details: { refusal: 'window-closed-during-launch-check' },
        });
        return { ok: false, reason: 'no-project' };
      }
      phaseTrace?.mark('reservation', 'begin', traceContext);
      const result = terminalManager.create({
        windowId: win.id,
        webContents: win.webContents,
        scope,
        cols: clampPtyDimension(opts.cols, DEFAULT_PTY_COLS),
        rows: clampPtyDimension(opts.rows, DEFAULT_PTY_ROWS),
        windowsShell: personalSettings.terminalWindowsShell(process.platform),
        launchCommand: opts.launchCommand,
        ...start.place,
      });
      if (result.ok) unclaimedSession = undefined;
      phaseTrace?.mark('reservation', 'end', {
        ...traceContext,
        windowId: win.id,
        ...(result.ok ? { ptyId: result.ptyId } : {}),
        ok: result.ok,
      });
      return result;
    } catch (error) {
      traceFailed = true;
      throw error;
    } finally {
      if (unclaimedSession !== undefined) agentCliSessions.release(unclaimedSession);
      phaseTrace?.mark('ipc-create', traceFailed ? 'error' : 'end', traceContext);
    }
  });
  handle('ok:pty:input', async (event, req) => {
    const win = BrowserWindow.fromWebContents(event.sender);
    if (win) terminalManager.input({ windowId: win.id, ptyId: req.ptyId, data: req.data });
    return undefined;
  });
  handle('ok:pty:resize', async (event, req) => {
    const win = BrowserWindow.fromWebContents(event.sender);
    if (win) {
      terminalManager.resize({
        windowId: win.id,
        ptyId: req.ptyId,
        cols: clampPtyDimension(req.cols, DEFAULT_PTY_COLS),
        rows: clampPtyDimension(req.rows, DEFAULT_PTY_ROWS),
      });
    }
    return undefined;
  });
  handle('ok:pty:kill', async (event, req) => {
    const win = BrowserWindow.fromWebContents(event.sender);
    if (win) terminalManager.kill({ windowId: win.id, ptyId: req.ptyId });
    return undefined;
  });
  handle('ok:pty:drain', async (event, req) => {
    const win = BrowserWindow.fromWebContents(event.sender);
    if (win) terminalManager.drain({ windowId: win.id, ptyId: req.ptyId, bytes: req.bytes });
    return undefined;
  });
  handle('ok:pty:list', async (event) => {
    const win = BrowserWindow.fromWebContents(event.sender);
    return win ? terminalManager.listSessions(win.id, terminalScopeOf(win)) : [];
  });
  handle('ok:pty:adopt', async (event, req) => {
    const traceContext = phaseTrace
      ? { scope: `request-${++nextTraceRequest}`, webContentsId: event.sender.id }
      : undefined;
    const tracePhase = req.start === true ? 'ipc-start' : 'ipc-adopt';
    phaseTrace?.mark(tracePhase, 'begin', traceContext);
    let traceFailed = false;
    try {
      const win = BrowserWindow.fromWebContents(event.sender);
      if (!win) {
        logIpcError({
          event: 'ipc.error',
          channel: 'ok:pty:adopt',
          reason: 'unknown-session',
          handler: 'adoptPty',
        });
        return { ok: false, reason: 'unknown-session' };
      }
      phaseTrace?.mark('message-received', 'point', {
        ...traceContext,
        windowId: win.id,
        ptyId: req.ptyId,
      });
      const outcome = terminalManager.adoptSession({
        start: req.start,
        windowId: win.id,
        ptyId: req.ptyId,
        webContents: win.webContents,
      });
      if (!outcome.ok) {
        logIpcError({
          event: 'ipc.error',
          channel: 'ok:pty:adopt',
          reason: outcome.reason,
          handler: 'adoptPty',
        });
      }
      return outcome;
    } catch (error) {
      traceFailed = true;
      throw error;
    } finally {
      phaseTrace?.mark(tracePhase, traceFailed ? 'error' : 'end', traceContext);
    }
  });
  handle('ok:pty:set-meta', async (event, req) => {
    const win = BrowserWindow.fromWebContents(event.sender);
    if (win)
      terminalManager.setSessionMeta({
        windowId: win.id,
        ptyId: req.ptyId,
        customLabel: req.customLabel,
        ordinal: req.ordinal,
        launch: req.launch === null ? null : normalizeTerminalRestartLaunch(req.launch),
        rerunOffered: typeof req.rerunOffered === 'boolean' ? req.rerunOffered : undefined,
      });
    return undefined;
  });
  handle('ok:pty:set-order', async (event, req) => {
    const win = BrowserWindow.fromWebContents(event.sender);
    if (win)
      terminalManager.setSessionOrder({ windowId: win.id, orderedPtyIds: req.orderedPtyIds });
    return undefined;
  });
  handle('ok:terminal:claude-assist', async (event) => {
    const callerWin = BrowserWindow.fromWebContents(event.sender);
    const [readiness, scratch] = await Promise.all([
      resolveTerminalClaudeReadiness(
        callerWin === null ? undefined : localWindowBrainPath(callerWin),
      ),
      terminalScratchNoteFor(callerWin),
    ]);
    return { ...readiness, ...scratch };
  });

  handle('ok:terminal:cli-preflight', async (event, req): Promise<CliReadiness> => {
    if (!(req.cli in TERMINAL_CLIS)) {
      getLogger('terminal').warn({ cli: req.cli }, 'cli-preflight: unknown cli discriminant');
      return { onPath: 'unknown' };
    }
    const [readiness, scratch] = await Promise.all([
      resolveTerminalCliOnPath(req.cli),
      terminalScratchNoteFor(BrowserWindow.fromWebContents(event.sender)),
    ]);
    return { ...readiness, ...scratch };
  });

  handle(
    'ok:terminal:cli-installed-map',
    async (): Promise<Partial<Record<TerminalCli, boolean>>> => {
      return resolveTerminalCliInstalledMap();
    },
  );

  handle('ok:terminal:windows-shells', () => listWindowsTerminalShellsOnThisComputer());

  handle('ok:terminal:dock-state', async (event) => {
    const win = BrowserWindow.fromWebContents(event.sender);
    if (!win)
      return {
        terminalVisible: false,
        agentPanelVisible: false,
        ...appState.terminalLayout,
      };
    const stateKey = terminalStateKey(win);
    const persisted = stateKey === null ? null : getTerminalDockState(appState, stateKey);
    const memory = dockMemories.of(win.id, dockShownOf(win));
    return {
      terminalVisible: memory.terminalVisible ?? persisted?.terminalVisible ?? false,
      agentPanelVisible: resolveRestoredAgentPanelVisible({
        inMemory: memory.agentPanelVisible,
        persisted,
      }),
      terminal: memory.orders?.terminal,
      terminalSnapshot: memory.terminalSnapshot ?? persisted?.terminalSnapshot,
      agents: resolveRestoredAgentsOrder({ inMemory: memory.orders?.agents, persisted }),
      ...appState.terminalLayout,
    };
  });

  handle('ok:terminal:set-layout', async (_event, req) => {
    const write = parseTerminalLayoutWrite(req);
    if (write === null) {
      logIpcError({
        event: 'ipc.error',
        channel: 'ok:terminal:set-layout',
        reason: 'invalid-request',
        handler: 'setTerminalLayout',
      });
      return { ok: false, reason: 'invalid-request' } as const;
    }
    const committed = commitTerminalLayout({ current: appState, write, save: saveAppState });
    appState = committed.state;
    return committed.result;
  });

  handle('ok:terminal:set-dock-state', async (event, req) => {
    const surface = Reflect.get(req, 'surface');
    if (surface !== 'terminal' && surface !== 'agents') {
      logIpcError({
        event: 'ipc.error',
        channel: 'ok:terminal:set-dock-state',
        reason: 'invalid-request',
        handler: 'setTerminalDockState',
      });
      return { ok: false, reason: 'invalid-request' } as const;
    }
    const win = BrowserWindow.fromWebContents(event.sender);
    if (!win) {
      logIpcError({
        event: 'ipc.error',
        channel: 'ok:terminal:set-dock-state',
        reason: 'no-window-context',
        handler: 'setTerminalDockState',
      });
      return { ok: false, reason: 'no-window-context' } as const;
    }
    const order = Reflect.get(req, 'order');
    const activeKey = Reflect.get(req, 'activeKey');
    if (!Array.isArray(order) || (typeof activeKey !== 'string' && activeKey !== null)) {
      logIpcError({
        event: 'ipc.error',
        channel: 'ok:terminal:set-dock-state',
        reason: 'invalid-request',
        handler: 'setTerminalDockState',
      });
      return { ok: false, reason: 'invalid-request' } as const;
    }
    const validOrder = order.filter((key): key is string => typeof key === 'string');
    const dockShown = dockShownOf(win);
    const shown = persistedDockKeyFor(dockShown);
    if (surface === 'agents') {
      return rememberAgentsOrder(
        { order: validOrder, activeKey, split: Reflect.get(req, 'split') },
        {
          remember: (agentsOrder) =>
            dockMemories.rememberOrder(win.id, dockShown, 'agents', agentsOrder),
          persist: (update) => persistTerminalDockForWindow(win, update),
        },
      );
    }
    dockMemories.rememberOrder(win.id, dockShown, surface, { order: validOrder, activeKey });

    const terminalSnapshot = Reflect.get(req, 'terminalSnapshot');
    if (terminalSnapshot === undefined) return { ok: true } as const;
    const normalizedSnapshot = normalizeTerminalRestartSnapshot(terminalSnapshot);
    dockMemories.remember(win.id, dockShown, { terminalSnapshot: normalizedSnapshot });
    if (shown !== null) terminalSnapshotWriters.add(terminalSnapshotWriterKey(win.id, shown));
    return persistTerminalDockForWindow(win, { terminalSnapshot: normalizedSnapshot });
  });

  handle('ok:dialog:open-folder', async (_event, opts) => {
    return promptForExistingFolder(dialog, {
      ...opts,
      errorParent: dialogParentWindow,
      translate: currentMenuTranslator(),
    });
  });

  handle('ok:brain:open-file-picker', async () => {
    const picked = await promptForExistingMarkdownFile(dialog, {
      errorParent: dialogParentWindow,
    });
    if (picked) installedLanding().routeLink({ kind: 'file', path: picked });
    return undefined;
  });

  handle('ok:shell:open-external', async (event, url, options) => {
    await openClickedAddress({
      url,
      webContentsId: event.sender.id,
      newWindow: options?.newWindow === true,
    }).catch((err: unknown) => {
      logOpenExternalFailure(url, err);
      throw err;
    });
    return undefined;
  });

  handle('ok:shell:detect-protocol', (_event, scheme) => detectInstalledProtocol(scheme));

  handle('ok:shell:record-handoff', async (_event, line) => {
    await recordHandoffImpl(
      {
        homedir: osHomedir,
        appendFile: (path, content) => fsPromises.appendFile(path, content, 'utf-8'),
        mkdir: (path) =>
          fsPromises
            .mkdir(path, { recursive: true, mode: cloudStateDirectoryMode(path) })
            .then(() => undefined),
      },
      line,
    );
    return undefined;
  });

  handle('ok:shell:open-asset', async (event, relPath, options) => {
    const askedBy = installedAppWindows().registry.byWebContents(event.sender.id);
    return openAssetForWindow(
      {
        projectPath: windowBrainPath(BrowserWindow.fromWebContents(event.sender)),
        shownOrigin: askedBy === undefined ? null : (localServerShownBy(askedBy)?.origin ?? null),
        platform: process.platform,
        openPath: (canonical) => shell.openPath(canonical),
        showItemInFolder: (canonical) => shell.showItemInFolder(canonical),
        logRefusal: (reason, details) =>
          logIpcError({
            event: 'ipc.error',
            channel: 'ok:shell:open-asset',
            reason,
            handler: 'openAsset',
            ...(details === undefined ? {} : { details }),
          }),
      },
      relPath,
      options,
    );
  });

  handle('ok:shell:open-file-link', (event, url) =>
    openFileLinkSafely(
      {
        caller: installedAppWindows().registry.windowOf(event),
        localFolderOf: localWindowBrainPath,
        platform: process.platform,
        openPath: (canonical) => shell.openPath(canonical),
        showItemInFolder: (canonical) => shell.showItemInFolder(canonical),
        openMarkdownFile: (canonical) => installedLanding().openMarkdownFile(canonical),
        log: (reason, details) =>
          logIpcError({
            event: 'ipc.error',
            channel: 'ok:shell:open-file-link',
            reason,
            handler: 'openFileLink',
            ...(details === undefined ? {} : { details }),
          }),
      },
      url,
    ),
  );

  const saveFile = createFileSaver({
    windowOf: (event) => installedAppWindows().registry.windowOf(event),
    shownCloudBrain: shownCloudWindows.brain,
    localServerShownBy,
    account: () => accountRead?.current() ?? { status: 'unknown' },
    chooseLocation: async (owner, name) => {
      const chosen = await dialog.showSaveDialog(owner, {
        defaultPath: join(app.getPath('downloads'), name),
      });
      return chosen.canceled || !chosen.filePath ? null : chosen.filePath;
    },
    cloudLink: createCloudFileLinks(
      mainEndpointFetch(() => installedShellWindowMain().mainEndpoint.current()),
    ),
    fetchFile: (address, signal) => net.fetch(address, { signal }),
    quarantine: createDownloadQuarantine({ agent: DESKTOP_VARIANT.productName }),
    logger: getLogger('save-file'),
  });
  handle('ok:shell:save-file', saveFile);

  handle('ok:shell:reveal-asset', async (event, relPath) => {
    const callerWin = BrowserWindow.fromWebContents(event.sender);
    const callerBrainPath = windowBrainPath(callerWin);
    if (!callerBrainPath) {
      logIpcError({
        event: 'ipc.error',
        channel: 'ok:shell:reveal-asset',
        reason: 'path-escape',
        handler: 'revealAsset',
      });
      return { ok: false, reason: 'path-escape' } as const;
    }
    const outcome = await revealAssetSafely(
      {
        projectPath: callerBrainPath,
        platform: process.platform,
        showItemInFolder: (canonical) => shell.showItemInFolder(canonical),
      },
      relPath,
    );
    if (!outcome.ok) {
      logIpcError({
        event: 'ipc.error',
        channel: 'ok:shell:reveal-asset',
        reason: outcome.reason,
        handler: 'revealAsset',
      });
    }
    return outcome;
  });

  handle('ok:shell:show-asset-menu', async (event, params) => {
    const callerWin = BrowserWindow.fromWebContents(event.sender);
    if (!callerWin || !wm) return null;
    const brainPath = localWindowBrainPath(callerWin);
    if (!brainPath) return null;
    return showAssetMenu(
      {
        Menu,
        window: callerWin,
      },
      {
        kind: params.kind,
        caller: installedAppWindows().registry.windowOf(event)?.kind,
        platform: process.platform,
        translate: currentMenuTranslator(),
        actions: {
          reveal: async () => {
            const outcome = await revealAssetSafely(
              {
                projectPath: brainPath,
                platform: process.platform,
                showItemInFolder: (canonical) => shell.showItemInFolder(canonical),
              },
              params.relPath,
            );
            if (!outcome.ok) {
              logIpcError({
                event: 'ipc.error',
                channel: 'ok:shell:show-asset-menu',
                reason: outcome.reason,
                handler: 'revealAsset',
              });
            }
          },
          openInDefault: async () => {
            const outcome = await openAssetOrReveal(
              {
                projectPath: brainPath,
                platform: process.platform,
                openPath: (canonical) => shell.openPath(canonical),
                showItemInFolder: (canonical) => shell.showItemInFolder(canonical),
              },
              params.relPath,
            );
            if (!outcome.ok) {
              logIpcError({
                event: 'ipc.error',
                channel: 'ok:shell:show-asset-menu',
                reason: outcome.reason,
                handler: 'openInDefault',
              });
            }
          },
          copyLink: () => clipboard.writeText(params.relPath),
        },
      },
    );
  });

  handle('ok:shell:show-item-in-folder', async (event, path) => {
    const callerWin = BrowserWindow.fromWebContents(event.sender);
    const callerBrainPath = windowBrainPath(callerWin);
    const result = showItemInFolderImpl(
      {
        platform: process.platform,
        projectPath: callerBrainPath,
        allowedRoots: revealAllowedRoots(),
        showItemInFolder: (p) => shell.showItemInFolder(p),
      },
      path,
    );
    if (!result.ok) {
      console.warn('[main] show-item-in-folder refused', { reason: result.reason });
    }
    return undefined;
  });

  handle('ok:shell:reveal-external', async (event, absPath) => {
    const callerWin = BrowserWindow.fromWebContents(event.sender);
    const result = await handleRevealExternal(absPath, {
      probe: (p) => {
        try {
          statSync(p);
          return 'exists';
        } catch (err) {
          return (err as NodeJS.ErrnoException).code === 'ENOENT' ? 'missing' : 'unreadable';
        }
      },
      confirmReveal: async (p) => {
        const revealQuestion =
          process.platform === 'darwin'
            ? 'Reveal it in Finder?'
            : process.platform === 'win32'
              ? 'Reveal it in File Explorer?'
              : 'Open its containing folder?';
        const opts: MessageBoxOptions = {
          type: 'question',
          buttons: [revealMenuLabel(process.platform), 'Cancel'],
          defaultId: 0,
          cancelId: 1,
          message: `"${basename(p)}" is outside your brain`,
          detail: `${p}\n\n${revealQuestion}`,
        };
        const { response } = callerWin
          ? await dialog.showMessageBox(callerWin, opts)
          : await dialog.showMessageBox(opts);
        return response === 0;
      },
      showItemInFolder: (p) => shell.showItemInFolder(p),
    });
    if (!result.ok) {
      console.warn('[main] reveal-external refused', { reason: result.reason });
    }
    return result;
  });

  handle('ok:editor:active-target-changed', async (event, target) => {
    const win = BrowserWindow.fromWebContents(event.sender);
    if (win) {
      editorActiveTargets.update(win.id, target);
      applyNoteWindowTargetChange(win, target);
    }
    refreshApplicationMenu();
    return undefined;
  });

  handle('ok:editor:server-capabilities-changed', async (event, capabilities) => {
    const win = BrowserWindow.fromWebContents(event.sender);
    if (win) editorServerCapabilities.update(win.id, capabilities);
    refreshApplicationMenu();
    return undefined;
  });

  handle('ok:editor:view-menu-state-changed', async (event, state) => {
    const win = BrowserWindow.fromWebContents(event.sender);
    const dockShown: DockShown = win === null ? { kind: 'nothing' } : dockShownOf(win);
    handleViewMenuStateChange(
      {
        windowId: win?.id ?? null,
        state,
      },
      {
        updateMenuState: (windowId, partial) => editorViewMenuStates.update(windowId, partial),
        rememberTerminalVisible: (windowId, visible) =>
          dockMemories.remember(windowId, dockShown, { terminalVisible: visible }),
        rememberAgentPanelVisible: (windowId, visible) =>
          dockMemories.remember(windowId, dockShown, { agentPanelVisible: visible }),
        persist: (update) =>
          win === null
            ? { ok: false, reason: 'no-window-context' }
            : persistTerminalDockForWindow(win, update),
        warnPersistFailed: (kind, reason) => {
          const message =
            kind === 'terminal'
              ? 'terminal visibility persistence failed'
              : 'agents panel visibility persistence failed';
          getLogger('terminal').warn({ reason }, message);
        },
        refreshApplicationMenu,
      },
    );
    return undefined;
  });

  handle('ok:editor:background-throttle', async (event, signal) => {
    applyBackgroundThrottle(event.sender, signal);
    return undefined;
  });

  handle('ok:clipboard:write-text', async (_event, text) => {
    await clipboard.writeText(text);
    return undefined;
  });

  handle('ok:clipboard:copy-image', async (event, { src }) => {
    const callerWin = BrowserWindow.fromWebContents(event.sender);
    if (!callerWin || !wm) {
      return { ok: false as const, reason: 'read-error' as const, detail: 'no window context' };
    }
    const { projectPath: brainPath, apiOrigin } = windowBrainScope(callerWin);
    if (!brainPath || !apiOrigin) {
      return { ok: false as const, reason: 'read-error' as const, detail: 'no project context' };
    }
    const result = await copyImageToClipboard(
      {
        projectPath: brainPath,
        platform: process.platform,
        assetOrigin: apiOrigin,
        clipboard,
        ClipboardItem,
        nativeImage,
      },
      { src },
    );
    if (!result.ok) {
      getLogger('copy-image').warn(
        { reason: result.reason, detail: result.detail },
        'copy image to clipboard failed',
      );
    }
    return result;
  });

  handle('ok:theme:applied', async (event, opts) => {
    const win = BrowserWindow.fromWebContents(event.sender);
    applyThemeApplied(
      {
        fireThemeApplied: (w) => showGate.fireThemeApplied(w as BrowserWindowLike),
        applyReducedTransparency: (reduced) =>
          applyReducedTransparency(reducedTransparencyDeps, reduced),
        applyChromeColors: (chrome) => {
          lastChromeColors = chrome;
          fanOutChromeColors();
        },
        warn: (line) => console.warn(line),
      },
      win,
      opts,
    );
    return undefined;
  });

  handle('ok:menu:dispatch', (event, request) => {
    switch (request.kind) {
      case 'query': {
        const win = BrowserWindow.fromWebContents(event.sender);
        const capabilities = windowBrainCapabilities(win);
        const recentFiles = offeredRecentFiles(capabilities.localFs, appState.recentFiles);
        return {
          ...capabilities,
          ...(recentFiles === undefined ? {} : { recentFiles }),
          spellCheckEnabled: spellingEnabled(),
          canChangeSpellCheck: personalSettings.canChangeSpelling(),
          showDevToolsMenu: !app.isPackaged || DESKTOP_VARIANT.name !== 'stable',
          ...(simulatedOffline ? { simulatedOffline: simulatedOffline.enabled } : {}),
          canCheckForUpdates: autoUpdaterHandle != null,
          canReconfigureMcpWiring: canReconfigureMcpWiring(),
          canOpenTerminalWindow: terminalWindowBrainFor(win) !== undefined,
          activeTarget: currentActiveTarget(),
          viewMenuState: win ? editorViewMenuStates.get(win.id) : editorViewMenuStates.current(),
        };
      }
      case 'menu-action':
        sendMenuAction(request.action, event.sender, originForMenuDispatch(request.kind));
        return undefined;
      case 'command':
        dispatchMenuCommand(request, event.sender, landing, runMenuDispatchCommand, () => ({
          localFs: windowBrainCapabilities(BrowserWindow.fromWebContents(event.sender)).localFs,
          recentFiles: appState.recentFiles,
        }));
        return undefined;
      case 'role':
        applyMenuDispatchRole(request.role, event.sender, {
          quit: () => app.quit(),
          showAboutPanel: () => app.showAboutPanel(),
          resolveWindow: (sender) =>
            BrowserWindow.fromWebContents(sender) ?? BrowserWindow.getFocusedWindow(),
          devToolsAllowed: !app.isPackaged || DESKTOP_VARIANT.name !== 'stable',
          reload: (win, reload) => closeGuard.reload(win, reload),
        });
        return undefined;
      case 'spelling-languages-query':
        return querySpellingLanguages(appSession(), app.getLocale());
      case 'notification-show':
      case 'notification-withdraw':
        dispatchShellWindowNotification(
          ensureDesktopNotifications(),
          shellNotificationSourceFor(event.sender),
          request,
        );
        return undefined;
      default: {
        const _exhaustive: never = request;
        return _exhaustive;
      }
    }
  });

  handle('ok:startup:renderer-marks', async (_event, marks) => {
    if (!Number.isFinite(marks?.pageListReadyMs) || !Number.isFinite(marks?.firstContentMs)) {
      return undefined;
    }
    ingestRendererStartupMarks(marks);
    return undefined;
  });

  const dispatchCloudDeck = createCloudSlidesDispatch({
    onReport: (listener) => installedShellWindowMain().states.onChange(listener),
    shown: shownCloudWindows.shown,
    account: slideSourceAccount,
    preview: localCloudSlides,
    open: (deck, docName, copy) => cloudSlides.open(deck, docName, copy),
  });
  const slidevPluginReport = async (status?: SlidevPluginStatus) => ({
    kind: 'plugin-status' as const,
    status: status ?? (await slidevPlugin.status()),
    size: await slidevPlugin.size(),
  });
  handle('ok:slides:dispatch', async (event, request) => {
    if (request.kind === 'plugin-status') return slidevPluginReport();
    if (request.kind === 'plugin-install') {
      return slidevPluginReport(
        await installForSender(
          { webContentsId: event.sender.id, isMainFrame: senderIsMainFrame(event) },
          {
            plugin: slidevPlugin,
            windowByContents: installedAppWindows().registry.byWebContents,
            noteBrain: (window) => noteWindows?.brainOf(window),
            refused: (reason) =>
              logIpcError({
                event: 'ipc.error',
                channel: 'ok:slides:dispatch',
                reason,
                handler: 'slidevPlugin',
              }),
          },
        ),
      );
    }
    return dispatchCloudDeck(event, request);
  });

  handle('ok:bug-report:dispatch', async (event, request) => {
    if (request.kind === 'crash-ack') {
      return handleBugReportCrashAck(
        { ackCrashEvent: (eventId) => crashDetection?.ack(eventId) },
        request,
      );
    }
    if (request.kind === 'list') {
      return bugReportSidecar.list();
    }
    if (request.kind === 'delete') {
      const removed = await bugReportSidecar.remove(request.id);
      if (removed.ok) bugReportSendMedia.forget(request.id);
      return removed;
    }
    if (request.kind === 'send') {
      return handleBugReportSend(
        {
          intakeBaseUrl: resolveBugReportIntakeUrl({
            envUrl: process.env.OPENKNOWLEDGE_BUG_REPORT_INTAKE_URL,
          }),
          appVersion: app.getVersion(),
          platform: `${process.platform} ${osRelease()}`,
          bugReportsRoot: dirname(defaultBugReportZipPath()),
          sidecar: {
            onSendStart: (id) => bugReportSidecar.sendHooks.onSendStart(id),
            onSendResult: async (id, outcome) => {
              try {
                await bugReportSidecar.sendHooks.onSendResult(id, outcome);
              } finally {
                if (outcome.kind === 'sent') bugReportSendMedia.forget(id);
              }
            },
          },
          screenshotPngBytes: (reportId) => bugReportSendMedia.read(reportId),
          attachmentBytes: (reportId) => bugReportSendMedia.readAttachments(reportId),
          recordingBytes: (reportId) => bugReportSendMedia.readRecording(reportId),
        },
        request,
      );
    }
    if (request.kind === 'upload-image') {
      return handleAssetUpload(
        {
          intakeBaseUrl: resolveBugReportIntakeUrl({
            envUrl: process.env.OPENKNOWLEDGE_BUG_REPORT_INTAKE_URL,
          }),
        },
        request,
      );
    }
    if (request.kind === 'crash-dump-availability') {
      return handleBugReportCrashDumpAvailability({
        newestMinidumpForReport: () =>
          crashDetection?.newestMinidumpForReport() ?? {
            path: null,
            foreignSkipped: 0,
            unknownSkipped: 0,
          },
        logger: getLogger('bug-report'),
      });
    }
    if (request.kind === 'capture-screenshot') {
      const captureWin = BrowserWindow.fromWebContents(event.sender);
      if (!captureWin) return null;
      const sender = event.sender;
      return handleBugReportCaptureScreenshot({
        store: bugReportScreenshots,
        senderId: sender.id,
        capturePage: () => captureWin.webContents.capturePage(),
        previewWidth: BUG_REPORT_SCREENSHOT_PREVIEW_WIDTH,
        registerCleanup: (cleanup) => sender.once('destroyed', cleanup),
        unregisterCleanup: (cleanup) => sender.removeListener('destroyed', cleanup),
        logger: getLogger('bug-report'),
      });
    }
    const win = BrowserWindow.fromWebContents(event.sender);
    const brainWindow = brainWindowOf(win);
    const shown = brainWindow === undefined ? null : brainShownIn(brainWindow);
    return handleBugReportCreate(
      {
        projectDir: (win === null ? undefined : localWindowBrainPath(win)) ?? null,
        brainKey: shown?.brain.host === 'device' ? brainKey(shown.brain) : null,
        desktopMeta: {
          version: app.getVersion(),
          packaged: app.isPackaged,
          channel: DESKTOP_VARIANT.updateChannel ?? DESKTOP_VARIANT.name,
          buildSha: DESKTOP_BUILD_SHA,
          cloudRelease: configuredCloudOrigin()
            ? await hostedCloudRelease(configuredCloudOrigin())
            : null,
        },
        readDiagnosticsRecord,
        readLanguage: () =>
          describeDesktopLanguage({
            preferredSystemLanguages: () => app.getPreferredSystemLanguages(),
            env: process.env,
            preference: personalSettings.current().language,
          }),
        newestMinidumpForReport: () =>
          crashDetection?.newestMinidumpForReport() ?? {
            path: null,
            foreignSkipped: 0,
            unknownSkipped: 0,
          },
        minidumpForCrashEvent: (eventId) =>
          crashDetection?.minidumpForCrashEvent(eventId) ?? {
            status: 'omitted',
            reason: 'invitation-unbound',
          },
        screenshotPngBytes: () => bugReportScreenshots.get(event.sender.id)?.png ?? null,
        onScreenshotStaged: (reportId, png) => {
          bugReportSendMedia.remember(reportId, png, event.sender.id);
          reapHeldReportMediaWith(event.sender);
        },
        onAttachmentsStaged: (reportId, attachments) => {
          bugReportSendMedia.rememberAttachments(reportId, attachments, event.sender.id);
          reapHeldReportMediaWith(event.sender);
        },
        onRecordingStaged: (reportId, recording) => {
          bugReportSendMedia.rememberRecording(reportId, recording, event.sender.id);
          reapHeldReportMediaWith(event.sender);
        },
        onReportGenerated: (meta) => bugReportSidecar.recordGenerated(meta),
        readStateFiles: async () => {
          const launchFailures = await agentLaunchFailureStateFile(
            async () => (await agentBrainForWindow(win))?.stateDir ?? null,
            getLogger('bug-report'),
          );
          return launchFailures === null ? [] : [launchFailures];
        },
        logger: getLogger('bug-report'),
        flushLogger: flushDesktopLogger,
      },
      request,
    );
  });

  handle('ok:brain:check-target-exists', async (event, request) => {
    const root = request.brainPath ?? folderShownBy(BrowserWindow.fromWebContents(event.sender));
    return root === null ? 'unreadable' : checkTargetExistsImpl(root, request.kind, request.path);
  });

  handle('ok:brain:restart-server', async (event, brainPath) => {
    const asker = installedAppWindows().registry.byWebContents(event.sender.id);
    const shellMain = shellWindowMain;
    if (asker !== undefined && shellMain !== null) {
      const outcome = await restartShownServer(
        {
          restartShownBrain: (window, path) => shellMain.restartShownBrain(window, path),
          noteBrain: (window) => noteWindows?.brainOf(window),
          showing: (brain) => shellMain.states.showing(brain),
          restartLoneFile: (window) => restartLoneFileServer(window),
        },
        asker,
        brainPath,
      );
      if (outcome.ok === false) {
        logIpcError({
          event: 'ipc.error',
          channel: 'ok:brain:restart-server',
          reason: outcome.reason,
          handler: 'restartServer',
        });
      }
      return outcome;
    }
    logIpcError({
      event: 'ipc.error',
      channel: 'ok:brain:restart-server',
      reason: 'no-brain-shown',
      handler: 'restartServer',
    });
    return { ok: false, reason: 'other' };
  });

  handle('ok:fs:default-brains-root', async () => {
    let documentsDir: string;
    try {
      documentsDir = app.getPath('documents');
    } catch (err) {
      getLogger('fs').warn(
        { err },
        "app.getPath('documents') failed; falling back to home/Documents",
      );
      documentsDir = join(app.getPath('home'), 'Documents');
    }
    return resolveDefaultBrainsRoot(appState.lastUsedProjectParent, documentsDir);
  });

  handle('ok:fs:folder-state', async (_event, path) => {
    if (typeof path !== 'string' || path.length === 0) {
      throw new Error('ok:fs:folder-state rejected: path must be a non-empty string');
    }
    return folderState(path);
  });

  handle('ok:fs:find-enclosing-brain-root', async (_event, path) => {
    if (typeof path !== 'string' || path.length === 0) {
      throw new Error('ok:fs:find-enclosing-brain-root rejected: path must be a non-empty string');
    }
    return findEnclosingBrainRoot(path);
  });

  handle('ok:brain:record-create-new-banner-shown', async (_event, banner) => {
    if (banner !== 'nested' && banner !== 'nonempty' && banner !== 'git-confirm') {
      throw new Error(
        `ok:brain:record-create-new-banner-shown rejected: unknown banner ${JSON.stringify(banner)}`,
      );
    }
    recordCreateNewBannerShown(banner);
    return undefined;
  });

  handle('ok:window:open-note', async (event, request) => {
    return withIpcErrorLogging(
      {
        channel: 'ok:window:open-note',
        reason: 'unexpected',
        handler: 'openNoteWindow',
      },
      async () => {
        const asker = brainWindowOf(BrowserWindow.fromWebContents(event.sender));
        if (request.kind === 'dispatch-to-main') {
          return asker === undefined || noteWindows === null
            ? { ok: false as const, reason: 'not-note-window' as const }
            : noteWindows.forwardMainAction(asker.id, request.action);
        }
        const path = DocumentPathSchema.safeParse(request.path);
        if (!path.success) return { ok: false as const, reason: 'invalid-request' as const };
        return openNoteWindowFrom(asker, path.data, parseNoteWindowEntryPoint(request.entryPoint));
      },
    );
  });

  const updateStateDeps = (): UpdateStateHandlerDeps => ({
    getAppState: () => appState,
    setAppState: (s) => {
      appState = s;
    },
    saveAppState,
    getPendingSchemaIncompatibility,
    clearPendingSchemaIncompatibility,
    getAppVersion: () => app.getVersion(),
    variant: DESKTOP_VARIANT,
    updateEligibility: UPDATE_ELIGIBILITY,
    isUpdaterRunning: () => autoUpdaterHandle != null,
  });
  handle('ok:state:reset-incompatible', async () => applyResetIncompatible(updateStateDeps()));
  handle('ok:state:query', async () => applyStateQuery(updateStateDeps()));

  registerIntegrationsSettingsIpc();
  registerBrainIntegrationsSettingsIpc();
}

const protocolDetectionDeps = {
  platform: process.platform,
  getApplicationInfoForProtocol:
    process.platform === 'darwin'
      ? getMacApplicationInfoForProtocol
      : (url: string) => app.getApplicationInfoForProtocol(url),
};

function detectInstalledProtocol(scheme: string) {
  return detectProtocolImpl(protocolDetectionDeps, scheme);
}

const probeEditorPresence = createEditorPresenceProbe(
  protocolDetectionDeps,
  resolveTerminalCliInstalledMap,
  () => testPinnedSchemeHandlers(process.env),
  () => isCloudUserSkillHostPresent('copilot', osHomedir()),
);

function globalMcpWriterSurface(): GlobalWriterSurface {
  return {
    allEditorIds: ALL_EDITOR_IDS.filter((id) => userMcpTarget(id).scope === 'global'),
    writeUserMcpConfigs: (writeOpts) => writeUserMcpConfigs({ ...writeOpts, replaceEntry: true }),
    removeUserMcpEntry: (editorId) => removeOwnMcpEntry(userMcpTarget(editorId), '', osHomedir()),
    writeUserSkill: (editorId) => {
      const result = writeUserSkill(editorId, osHomedir());
      return result.error === undefined
        ? { action: result.action }
        : { action: result.action, error: result.error };
    },
    removeUserSkill: (editorId) => {
      const result = removeUserSkill(editorId, osHomedir());
      return result.error === undefined
        ? { action: result.action }
        : { action: result.action, error: result.error };
    },
    userSkillPresentAnywhere: () => userSkillPresentAnywhere(osHomedir()),
    recordUserSkillDecision: (enabled) => {
      void writeBundleDecision(osHomedir(), BUNDLE_SKILL_NAME.discovery, enabled).catch(
        (err: unknown) => {
          getLogger('agent-integrations-apply').warn(
            { err, enabled },
            'user-skill decision not recorded',
          );
        },
      );
    },
  };
}

const BRAIN_INSTALL_OPTS: McpInstallOptions = {
  mode: 'published',
  skipAvailabilityCheck: true,
  replaceEntry: true,
};

function projectWriterSurface(): ProjectWriterSurface {
  return {
    projectConfigPath: (id, brainDir) => EDITOR_TARGETS[id].projectConfigPath?.(brainDir) ?? null,
    writeProjectMcpConfig: ({ id, projectDir: brainDir, projectPath: brainPath }) => {
      const result = writeEditorMcpConfig(
        EDITOR_TARGETS[id],
        brainDir,
        BRAIN_INSTALL_OPTS,
        undefined,
        brainPath,
      );
      if (result.action === 'written' || result.action === 'overwritten') {
        return { action: result.action };
      }
      if (result.action === 'declined') {
        return { action: 'declined', reason: result.declineReason };
      }
      return { action: 'failed', error: result.error };
    },
    removeProjectMcpEntry: (id, brainDir, brainPath) =>
      removeOwnMcpEntry(EDITOR_TARGETS[id], brainDir, undefined, brainPath),
  };
}

function terminalBrainShownIn(win: BrowserWindow): AgentWindowBrain | null {
  const brainWindow = brainWindowOf(win);
  return brainWindow === undefined
    ? null
    : terminalAgentWindowBrain(
        brainShownIn(brainWindow),
        windowViewOf(brainWindow),
        currentAccount(),
      );
}

function windowViewOf(brainWindow: AppWindow<BrowserWindow>): WindowView | undefined {
  return shellWindowMain?.states.window(brainWindow.id)?.view;
}

function currentAccount(): SignedInAccount {
  return accountRead?.current() ?? { status: 'unknown' };
}

async function agentWindowBrain(win: BrowserWindow | null): Promise<AgentWindowBrain | null> {
  const brainWindow = brainWindowOf(win);
  if (brainWindow !== undefined) {
    const shown = brainShownIn(brainWindow);
    if (shown === null) return homeAgentWindowBrain(windowViewOf(brainWindow), currentAccount());
    if (shown.brain.host === 'cloud') return cloudAgentWindowBrain(shown);
    const folder = shown.folder ?? (await shellWindowMain?.locateBrainFolder(shown.brain)) ?? null;
    return {
      identity: { kind: 'folder', projectId: shown.brain.brainId },
      name: shown.name ?? (folder === null ? '' : basename(folder)),
      folder,
      cloudOrigin: undefined,
    };
  }
  const ctx =
    win && wm ? wm.getContextForBrowserWindow(win as unknown as BrowserWindowLike) : undefined;
  if (!win || ctx === undefined) return null;
  const identity: AgentBrainIdentity | null = await localAgentBrainIdentity(
    ctx.projectPath,
    openKnowledgeUserHomeDir(osHomedir()),
  );
  return identity === null
    ? null
    : {
        identity,
        name: ctx.projectName,
        folder: brainFolderForWindow(win),
        cloudOrigin: undefined,
      };
}

function agentBrainOf(resolved: AgentWindowBrain): AgentBrain {
  const checkout =
    !app.isPackaged && DESKTOP_VARIANT.name === 'oss' ? checkoutCliEntry(__dirname) : undefined;
  return agentBrainFor({
    home: osHomedir(),
    cliPath: checkout ?? wrapperPathInBundle(app.getPath('exe')),
    cliCommand: checkout ?? commandWrapperPathInBundle(app.getPath('exe'), DESKTOP_VARIANT.name),
    cliCommandName: DESKTOP_VARIANT.cliCommandName,
    name: resolved.name,
    project: resolved.identity,
    syncedFolder: resolved.folder,
  });
}

async function agentBrainForWindow(win: BrowserWindow | null): Promise<AgentBrain | null> {
  const resolved = await agentWindowBrain(win);
  return resolved === null ? null : agentBrainOf(resolved);
}

async function agentsEndpointFor(event: IpcMainInvokeEvent): Promise<OkAgentHostAnswer> {
  const win = BrowserWindow.fromWebContents(event.sender);
  const brainWindow = brainWindowOf(win);
  const shown = brainWindow === undefined ? null : brainShownIn(brainWindow);
  const view =
    brainWindow === undefined || shown !== null
      ? undefined
      : shellWindowMain?.states.window(brainWindow.id)?.view;
  return {
    brainId: shown?.brain.brainId ?? null,
    ...(view?.kind === 'home' ? { homePlace: placeKey(view.place) } : {}),
    endpoint: await agentHostEndpointFor(win),
  };
}

async function agentHostEndpointFor(
  win: BrowserWindow | null,
): Promise<OkAgentHostEndpoint | null> {
  const brainWindow = brainWindowOf(win);
  if (brainWindow !== undefined) agentHost.warm();
  const agentBrain = await agentHostBrainFor(win);
  return agentBrain === null ? null : agentHost.endpointFor(agentBrain);
}

async function agentHostBrainFor(win: BrowserWindow | null): Promise<AgentBrain | null> {
  const resolved = await agentWindowBrain(win);
  return resolved === null ? null : agentHostBrainOf(resolved);
}

function agentHostBrainOf(resolved: AgentWindowBrain): AgentBrain {
  const brain = agentBrainOf(resolved);
  const { cloudOrigin } = resolved;
  if (cloudOrigin !== undefined) agentSignIn?.rememberAgentBrain(brain.key, cloudOrigin);
  const brainId = cloudAgentBrainId(brain);
  const trust =
    brainId === undefined
      ? undefined
      : personalSettings.read('agents.trustedBrains').value[brainId];
  return {
    ...brain,
    ...(trust === undefined ? {} : { trust }),
    ...agentCloudResources(
      cloudOrigin,
      () => readFederatedMcpPointer(osHomedir()),
      isHomeAgentBrain(brain) ? configuredCloudOrigin() : undefined,
    ),
  };
}

function brainDirForSender(event: IpcMainInvokeEvent): string | null {
  return brainFolderForWindow(BrowserWindow.fromWebContents(event.sender));
}

function senderHasBrain(event: IpcMainInvokeEvent): boolean {
  const win = BrowserWindow.fromWebContents(event.sender);
  const brainWindow = brainWindowOf(win);
  if (brainWindow !== undefined) return brainShownIn(brainWindow) !== null;
  return (
    win !== null &&
    !win.isDestroyed() &&
    wm?.getContextForBrowserWindow(win as unknown as BrowserWindowLike) !== undefined
  );
}

const TERMINAL_COMMAND_REACHABILITY_TTL_MS = 60_000;
const terminalCommandReachability = shareCliReachability(
  probeTerminalCommandUncached,
  TERMINAL_COMMAND_REACHABILITY_TTL_MS,
);

function probeTerminalCommand(): Promise<CliReachability> {
  return terminalCommandReachability.read();
}

function probeTerminalCommandUncached(): Promise<CliReachability> {
  return probeCliReachability({
    platform: process.platform,
    home: osHomedir(),
    env: process.env,
    shell: resolveShell(process.env, { platform: process.platform }),
    executablePath: app.getPath('exe'),
  });
}

function registerIntegrationsSettingsIpc(): void {
  const integrationsLogger = getLogger('integrations-settings');
  const { available, devBuild } = agentConnectionsAvailability(
    app.isPackaged,
    process.platform,
    app.getPath('exe'),
    process.env,
  );
  const applyLogger = getLogger('agent-integrations-apply');
  const observeAgentStatus = createAgentStatusChangeLog({
    emit: (change) => applyLogger.info({ ...change }, 'agent status changed'),
  });
  registerIntegrationsSettings({
    home: osHomedir(),
    available,
    ipcMain,
    applyBatch: createAgentIntegrationsApplyDelegate({
      available,
      devBuild,
      surfaces: { global: globalMcpWriterSurface(), project: projectWriterSurface() },
      resolveProjectDir: brainDirForSender,
      hasBrainStore: senderHasBrain,
      snapshot: async (brainDir, brainStore) => {
        let reachability: Promise<CliReachability> | undefined;
        const terminalCommand = (): Promise<CliReachability> => {
          reachability ??= probeTerminalCommand();
          return reachability;
        };
        const resolve = createCliProbeResolver({
          cwd: brainDir ?? '',
          home: osHomedir(),
          cliCommandEvidence: cliRouteEvidence(terminalCommand),
        });
        const snapshot = await collectDesktopHostSnapshot({
          resolve: brainDir === null && !brainStore ? withoutProjectScope(resolve) : resolve,
          probeEditorPresence,
          projectStore: brainStore,
        });
        const cliSettled = reachability === undefined || (await reachability) !== 'indeterminate';
        if (!brainStore && cliSettled) observeAgentStatus(brainDir ?? '', snapshot);
        return snapshot;
      },
      logger: {
        warn: (msg, ctx) => applyLogger.warn((ctx ?? {}) as Record<string, unknown>, msg),
      },
      observeReport: (report) => {
        for (const removed of agentRemovals(report)) {
          applyLogger.info({ ...removed }, 'agent removed');
        }
      },
    }),
    cli: {
      ...globalMcpWriterSurface(),
      editorLabel: (editorId) => EDITOR_TARGETS[editorId].label,
      classifyExistingMcpEntry: (editorId, home) =>
        classifyExistingMcpEntry(userMcpTarget(editorId), '', home),
      isOwnEntry: (entry) => isEntryUpToDate(entry) || isOwnManagedEntry(entry),
      editorConfigPath: (editorId) => editorConfigPathDisplay(userMcpTarget(editorId), osHomedir()),
      editorEntryLocator: (editorId) => editorEntryLocator(userMcpTarget(editorId)),
    },
    probeEditorPresence,
    path: {
      computeStatus: () => computePathInstallStatus(pathInstallProbeOpts()),
      install: async () => {
        const result = await applyPathInstallConsent('granted');
        if (result.status === 'skipped') {
          return {
            ok: false as const,
            error: `PATH setup is unavailable in this build (${result.reason}).`,
          };
        }
        return pathInstallOutcome(result);
      },
      uninstall: async () => {
        const result = removePathShimFromRcFiles({
          home: osHomedir(),
          env: process.env,
          logger: pathInstallLogger,
        });
        terminalCommandReachability.invalidate();
        if (result.status === 'failed') return { ok: false as const, error: result.error };
        return { ok: true as const };
      },
    },
    skills: {
      computeStatuses: () => {
        const home = osHomedir();
        let resolvedHosts: ResolvedSkillHost[];
        try {
          resolvedHosts = resolveBuiltinSkillHosts(home);
        } catch {
          resolvedHosts = [];
        }
        return USER_GLOBAL_BUNDLE_IDS.map((id) => {
          const d = computeBuiltinSkillDisclosure(home, id);
          return {
            id,
            name: d.name,
            description: d.description,
            installed: d.installed,
            onboarding: (ONBOARDING_BUNDLE_IDS as readonly string[]).includes(id),
            size: d.size,
            sourceDir: d.sourceDir,
            resolvedHosts,
            paths: d.paths,
          };
        });
      },
      setEnabled: async (bundleId, enabled) => {
        const home = osHomedir();
        const id = USER_GLOBAL_BUNDLE_IDS.find((b) => b === bundleId);
        if (!id) return { ok: false as const, error: 'Unknown skill.' };
        const name = BUNDLE_SKILL_NAME[id];
        try {
          await writeBundleDecision(home, name, enabled);
        } catch (err) {
          return {
            ok: false as const,
            error: `Couldn't save your preference for ${name}: ${formatUnknownError(err)}`,
          };
        }
        if (!enabled) {
          try {
            removeUserGlobalSkillBundle(home, id, { cloud: true });
          } catch (err) {
            return { ok: false as const, error: formatUnknownError(err) };
          }
          return { ok: true as const };
        }
        let reconciled: Awaited<ReturnType<typeof reconcileUserGlobalSkillBundles>>;
        try {
          reconciled = await reconcileUserGlobalSkillBundles(buildUserGlobalSkillInstallOpts());
        } catch (err) {
          return { ok: false as const, error: formatUnknownError(err) };
        }
        return userSkillInstallOutcome(reconciled, [name], (skill) =>
          builtinSkillInstalled(home, skill),
        );
      },
    },
    logger: {
      warn: (msg, ctx) => integrationsLogger.warn((ctx ?? {}) as Record<string, unknown>, msg),
      error: (msg, ctx) => integrationsLogger.error((ctx ?? {}) as Record<string, unknown>, msg),
      event: (payload) => integrationsLogger.info(payload, payload.event),
    },
  });
}

function registerBrainIntegrationsSettingsIpc(): void {
  const brainLogger = getLogger('brain-integrations-settings');
  const { available } = agentConnectionsAvailability(
    app.isPackaged,
    process.platform,
    app.getPath('exe'),
    process.env,
  );
  const tildifyHomePath = (path: string): string => {
    const home = osHomedir();
    return path.startsWith(`${home}/`) ? `~${path.slice(home.length)}` : path;
  };
  const cli: BrainIntegrationsCliSurface = {
    ...projectWriterSurface(),
    allEditorIds: ALL_EDITOR_IDS,
    editorLabel: (id) => EDITOR_TARGETS[id].label,
    entryLocator: (id) => {
      const target = EDITOR_TARGETS[id];
      if (target.format === 'file') return `${target.serverName('')} (managed extension file)`;
      const server = target.serverName('');
      return target.format === 'toml'
        ? `[${target.topLevelKey}.${server}]`
        : [target.topLevelKey, target.serverMapSubKey, server].filter(Boolean).join('.');
    },
    classifyExistingProjectMcpConfig: (id, brainDir, brainPath) =>
      classifyExistingMcpEntry(EDITOR_TARGETS[id], brainDir, undefined, brainPath),
    isOwnEntry: (entry) => isEntryUpToDate(entry) || isOwnManagedEntry(entry),
  };

  registerBrainIntegrationsSettings({
    available,
    ipcMain,
    cli,
    probeEditorPresence,
    resolveProjectDir: brainDirForSender,
    tildify: tildifyHomePath,
    logger: {
      warn: (msg, ctx) => brainLogger.warn((ctx ?? {}) as Record<string, unknown>, msg),
      event: (payload) => brainLogger.info(payload, payload.event),
    },
  });
}

const ICON_PNG_PATH = join(__dirname, '..', '..', 'build', 'icon.png');

function installDockIcon(instanceLabel: string | null) {
  if (process.platform !== 'darwin') return;
  if (app.isPackaged) return;
  /*
   * UPSTREAM(electron@45.8.0): macOS takes the unpackaged app's Dock name
   * from Electron's bundle. `app.setName()` only changes the name inside
   * Electron, so the Dock badge carries the instance label.
   */
  if (instanceLabel) ensureAppBadge();
  if (!existsSync(ICON_PNG_PATH)) {
    console.warn('[main] skipping dock icon — build/icon.png missing');
    return;
  }
  try {
    const image = nativeImage.createFromPath(ICON_PNG_PATH);
    if (!image.isEmpty()) {
      app.dock?.setIcon(image);
    } else {
      console.warn('[main] dock icon image loaded empty; skipping', { ICON_PNG_PATH });
    }
  } catch (err) {
    console.warn('[main] dock icon install failed', { err: (err as Error).message });
  }
}

function frameBelongsToOwnWindow(frame: Electron.WebFrameMain): boolean {
  const owner = webContents.fromFrame(frame);
  if (owner === undefined || owner.isDestroyed()) return false;
  return BrowserWindow.fromWebContents(owner) !== null;
}

const safetyNetLogger = getLogger('process-safety-net');
installStdioBrokenPipeGuard(process, {
  onNonBenignError: (stream, err) => {
    safetyNetLogger.error(
      { stream, code: (err as NodeJS.ErrnoException).code, err },
      'unexpected stdio stream error',
    );
  },
});

app.commandLine.appendSwitch('use-system-ca');
trustSystemCertificates();
registerWindowsProcessStartReader(getLogger('process-start'));

applyDevShmPosture({
  platform: process.platform,
  statfs: (path) => statfsSync(path),
  env: process.env,
  appendSwitch: (name) => app.commandLine.appendSwitch(name),
  log: (level, facts) =>
    getRootDesktopLogger()[level](facts, 'linux shared-memory posture for chromium'),
});

const linuxDisplaySession = describeLinuxDisplaySession({
  platform: process.platform,
  env: process.env,
  getSwitchValue: (name) => app.commandLine.getSwitchValue(name),
});
if (linuxDisplaySession) {
  getRootDesktopLogger().info(linuxDisplaySession, 'linux display session');
}

const bootAmbientCapsFacts = getBootAmbientCapsFacts();
if (bootAmbientCapsFacts) {
  logAmbientCapsPosture(bootAmbientCapsFacts, (level, facts) =>
    getRootDesktopLogger()[level](facts, 'linux ambient capabilities posture'),
  );
}

if (!app.isPackaged && !localDesktop.isolated) {
  const resolved = resolveEffectiveInstanceName(process.env, app.getAppPath(), {
    autoDeriveEnabled: process.env.OK_DESKTOP_E2E_SMOKE !== '1',
  });
  if (resolved) {
    const relocatedUserData = deriveInstanceUserDataDir(app.getPath('userData'), resolved.name);
    if (relocatedUserData) {
      mkdirSync(relocatedUserData, { recursive: true });
      app.setPath('userData', relocatedUserData);
      getRootDesktopLogger().info(
        {
          event: 'desktop.parallel-instance',
          instance: resolved.name,
          source: resolved.source,
          userData: relocatedUserData,
        },
        'relocated userData for parallel dev instance',
      );
    }
  }
}

const updaterFeedOverrideUserData =
  vendorUpdates &&
  updaterFeedOverrideUserDataDir(app.getPath('userData'), {
    feedOverride: process.env.OPENKNOWLEDGE_UPDATER_FEED_URL,
    userDataDirChosen: app.commandLine.hasSwitch('user-data-dir'),
  });
if (updaterFeedOverrideUserData) {
  mkdirSync(updaterFeedOverrideUserData, { recursive: true });
  app.setPath('userData', updaterFeedOverrideUserData);
  getRootDesktopLogger().info(
    { event: 'desktop.updater-feed-override', userData: updaterFeedOverrideUserData },
    'relocated userData so an updater feed override cannot touch the installed app state',
  );
}

const parallelInstanceLabel = resolveInstanceLabel(app.getPath('userData'));
const windowInstanceLabels = resolveWindowInstanceLabels(
  DESKTOP_VARIANT.instanceLabel,
  parallelInstanceLabel,
);
if (parallelInstanceLabel) {
  app.setName(formatInstanceAppName(app.getName(), parallelInstanceLabel));
}
setWindowInstanceLabels(windowInstanceLabels);

const A11Y_FORCED_BY_ENV = process.env.OK_FORCE_A11Y === '1';
if (A11Y_FORCED_BY_ENV) {
  app.commandLine.appendSwitch('force-renderer-accessibility');
}

function logAccessibilityPosture(phase: 'boot' | 'changed', supportEnabled: boolean): void {
  const features = resolveAccessibilityFeatures(
    app.getAccessibilitySupportFeatures?.bind(app),
    (error) =>
      getRootDesktopLogger().warn(
        { event: 'desktop.accessibility.features-unreadable', phase, err: error },
        'could not read accessibility support features',
      ),
  );
  getRootDesktopLogger().info(
    accessibilityPostureFacts({
      phase,
      supportEnabled,
      features,
      forcedByEnv: A11Y_FORCED_BY_ENV,
    }),
    'renderer accessibility posture',
  );
}

function logBootAccessibilityPosture(): void {
  try {
    logAccessibilityPosture('boot', app.isAccessibilitySupportEnabled());
  } catch (error) {
    getRootDesktopLogger().warn(
      { event: 'desktop.accessibility.boot-posture-failed', err: error },
      'could not record boot accessibility posture',
    );
  }
}

const startAtLoginValue =
  process.platform === 'win32' && DESKTOP_HAS_BACKGROUND_HOST
    ? startAtLoginArgument(process.argv)
    : null;

if (startAtLoginValue !== null) {
  runStartAtLoginArgument(DESKTOP_VARIANT.name, startAtLoginValue);
} else if (isBackgroundTrayMode(process.argv, DESKTOP_VARIANT.name, process.platform)) {
  runBackgroundTray({
    variant: DESKTOP_VARIANT.name,
    launch: appHostLaunchFor({
      isPackaged: app.isPackaged,
      resourcesPath: process.resourcesPath,
      mainDir: __dirname,
      execPath: process.execPath,
      explicitOrigin: process.env.OK_CLOUD_ORIGIN,
      env: hostEnvWithCloudOrigin(process.env, configuredCloudOrigin()),
      variant: DESKTOP_VARIANT.name,
    }),
    home: osHomedir(),
    version: app.getVersion(),
    argv: process.argv,
    trayPresent: () =>
      trayHostPresent(
        sessionTrayProbe({
          home: osHomedir(),
          log: (fields, message) => getLogger('background-tray').warn(fields, message),
        }),
      ),
    iconDir: resolveTrayIconDir({
      isPackaged: app.isPackaged,
      resourcesPath: process.resourcesPath,
      mainDir: __dirname,
    }),
    log: (fields, message) => getLogger('background-tray').warn(fields, message),
  });
} else if (isDriverBootSmokeMode(process.env)) {
  app.whenReady().then(() => {
    runDriverBootSmokeInProduction();
  });
} else {
  const GOT_SINGLE_INSTANCE_LOCK = app.requestSingleInstanceLock(
    launchOverride ? { explicitOrigin: launchOverride } : {},
  );
  if (!GOT_SINGLE_INSTANCE_LOCK) {
    app.quit();
  } else if (iconAskedToQuit(process.argv)) {
    tellIconTheQuitAnswer(iconQuitDeps(), 'agreed', iconQuitClick(process.argv));
    app.quit();
  } else {
    bootPrimaryInstance();
  }
}

function iconQuitDeps(): IconQuitDeps {
  return {
    launch: appHostLaunchFor({
      isPackaged: app.isPackaged,
      resourcesPath: process.resourcesPath,
      mainDir: __dirname,
      execPath: process.execPath,
      env: process.env,
      variant: DESKTOP_VARIANT.name,
    }),
    spawnTray: (spec) =>
      spawn(spec.file, spec.args, {
        detached: true,
        stdio: 'ignore',
        windowsHide: true,
        env: spec.env,
      }).unref(),
    postNotification: (name) => systemPreferences.postNotification(name, {}, true),
  };
}

function bootPrimaryInstance(): void {
  getRootDesktopLogger().info(
    {
      event: DESKTOP_BOOT_EVENT,
      version: app.getVersion(),
      isPackaged: app.isPackaged,
      electronVersion: process.versions.electron,
      nodeVersion: process.version,
      platform: process.platform,
      arch: process.arch,
    },
    'desktop main process starting',
  );

  const bootStateSnapshot = loadAppState();

  rendererReadySink = createRendererReadySink(ipcMain, ['ok:mcp-wiring:renderer-ready'], {
    debug: (msg, ctx) => getLogger('renderer-ready-sink').debug(ctx ?? {}, msg),
    warn: (msg, ctx) => getLogger('renderer-ready-sink').warn(ctx ?? {}, msg),
  });

  startLocalCrashReporter(crashReporter);
  const macMemoryPressure =
    process.platform === 'darwin' ? createMacMemoryPressureProbe({ now: () => new Date() }) : null;
  macMemoryPressure?.refresh();
  desktopProcessObservability = createDesktopProcessObservability({
    now: () => new Date(),
    getAppMetrics: () => app.getAppMetrics(),
    getAllWindows: () => BrowserWindow.getAllWindows(),
    readSystemMemory: () => {
      const sample = readSystemMemorySample(
        process.getSystemMemoryInfo(),
        macMemoryPressure?.latest() ?? null,
      );
      macMemoryPressure?.refresh();
      return sample;
    },
    logger: getLogger('desktop-process-observability'),
    setInterval: (callback, ms) => setInterval(callback, ms).unref(),
    clearInterval: (handle) => clearInterval(handle),
  });
  crashDetection = createCrashDetection({
    sentinelPath: join(app.getPath('userData'), 'bug-report-dirty-shutdown.json'),
    mainExitPath: join(app.getPath('userData'), 'bug-report-main-exit.json'),
    ackStorePath: join(app.getPath('userData'), 'bug-report-crash-acks.json'),
    crashDumpsDir: app.getPath('crashDumps'),
    appBundleRoot: appBundleRootFromExecutable(app.getPath('exe')),
    appVersion: app.getVersion(),
    processId: process.pid,
    emit: (event) => {
      const focused = BrowserWindow.getFocusedWindow();
      const candidates = focused
        ? [focused, ...BrowserWindow.getAllWindows()]
        : BrowserWindow.getAllWindows();
      for (const win of candidates) {
        const contents = win.webContents;
        if (contents.isDestroyed() || contents.isCrashed() || contents.isLoading()) continue;
        sendToRenderer(contents, 'ok:bug-report:crash-detected', event);
        return true;
      }
      return false;
    },
    now: () => new Date(),
    currentBootSessionUuid: readBootSessionUuid,
    currentBootStartedAtMs: () => readBootStartedAtMs(),
    installInFlight: (span) =>
      installWasInFlightDuring(
        bootStateSnapshot,
        span,
        bootStateSnapshot.versionPendingInstallStagedAt,
      ),
    ...(process.platform === 'darwin'
      ? { processTermination: (query) => findJetsamKillSync(query) }
      : process.platform === 'linux'
        ? { processTermination: (query) => findLinuxJournalKillSync(query) }
        : {}),
    ...(process.platform === 'win32'
      ? { installedAppChange: () => readInstalledAppChangeSync(app.getPath('exe')) }
      : {}),
    gpuFeatureStatus: () => ({ ...app.getGPUFeatureStatus() }),
    mainThreadWatchdog: createMainThreadWatchdog({
      path: join(app.getPath('userData'), 'bug-report-main-thread-liveness.json'),
      stallPath: join(app.getPath('userData'), 'bug-report-main-thread-stall.json'),
      logger: getLogger('main-thread-watchdog'),
    }),
    logger: getLogger('crash-detection'),
  });
  process.on('exit', (code) => {
    crashDetection?.noteProcessExit(code);
  });
  crashDetection.detectBootCrash();
  rendererRecovery = createRendererRecovery({
    now: () => Date.now(),
    logger: getLogger('renderer-recovery'),
    defer: (fn) => {
      setImmediate(fn);
    },
    promptManualRecovery: (contents, info) => {
      const log = getLogger('renderer-recovery');
      const target = BrowserWindow.fromWebContents(contents as unknown as WebContents);
      const options: MessageBoxOptions = {
        type: 'warning',
        title: 'This window stopped responding',
        message: 'This window stopped responding',
        detail:
          'OpenKnowledge reloaded it once and it stopped again. Your documents and any running agents live in the OpenKnowledge server rather than in this window, so reloading restores the view without interrupting them.',
        buttons: ['Reload', 'Not Now'],
        defaultId: 0,
        cancelId: 1,
      };
      const reloadGuarded = (event: string) => {
        if (contents.isDestroyed()) return;
        try {
          contents.reload();
        } catch (err: unknown) {
          log.warn({ event, reason: info.reason, err }, 'renderer reload threw past the guard');
        }
      };
      return (target ? dialog.showMessageBox(target, options) : dialog.showMessageBox(options))
        .then(({ response }) => {
          if (response !== 0) return;
          reloadGuarded('renderer-recovery.reload-after-confirm-failed');
        })
        .catch((err: unknown) => {
          log.warn(
            { event: 'renderer-recovery.prompt-failed', reason: info.reason, err },
            'renderer recovery prompt failed — falling back to a direct reload',
          );
          reloadGuarded('renderer-recovery.fallback-reload-failed');
        });
    },
  });
  crashSentinelHeartbeat = setInterval(
    () => crashDetection?.noteAlive(),
    SENTINEL_HEARTBEAT_INTERVAL_MS,
  );
  crashSentinelHeartbeat.unref();
  powerMonitor.on('shutdown', () => {
    sessionEnding = true;
    crashDetection?.noteOsShutdown();
  });
  powerMonitor.on('suspend', () => crashDetection?.noteSuspend());
  powerMonitor.on('resume', () => {
    crashDetection?.noteResume();
  });
  app.on('browser-window-focus', (_event, win) => {
    lastFocusedWindow = win;
    if (!shutdownLatches.latched()) refreshApplicationMenu();
  });
  app.on('browser-window-blur', refreshMenuWhenNoWindowIsFocused);
  app.on('browser-window-created', (_event, win) => {
    desktopProcessObservability?.observeWindow(win);
    editorViewMenuStates.trackWindow(win, refreshApplicationMenu);
    win.prependListener('closed', () => {
      if (lastFocusedWindow === win) lastFocusedWindow = null;
      editorActiveTargets.delete(win.id);
      editorServerCapabilities.delete(win.id);
    });
    win.on('minimize', refreshMenuWhenNoWindowIsFocused);
    win.on('closed', refreshMenuWhenNoWindowIsFocused);
    win.on('session-end', (event) => {
      sessionEnding = true;
      if (crashDetection === null || osShutdownNoted) return;
      osShutdownNoted = true;
      crashDetection.noteOsShutdown(event.reasons);
      getLogger('lifecycle').info(
        { event: 'lifecycle.session-end', reasons: event.reasons },
        'the OS is ending this session — marked the sentinel before termination',
      );
      flushDesktopLogger();
    });
  });
  installSignalCleanQuit({
    process,
    markCleanQuit: () => crashDetection?.markCleanQuit(),
    quit: () => app.quit(),
    logger: getLogger('signal-clean-quit'),
  });
  void bugReportSidecar.reconcileStaleUploading();
  app.on('child-process-gone', (_event, details) => {
    if (details.type === 'Utility') {
      getServerExitRecorder().noteGoneReason(details.reason);
    }
    const crashReason = isProcessCrashReason(details.reason);
    const processSnapshot = crashReason
      ? desktopProcessObservability?.snapshotForCrash()
      : undefined;
    crashDetection?.handleChildProcessGone({
      ...details,
      processSnapshot,
    });
    if (crashReason) flushDesktopLogger();
  });

  app.on('web-contents-created', (_event, contents) => {
    attachRendererConsoleCapture(contents);
    contents.on('render-process-gone', (_e, details) => {
      let rendererPid: number | null = null;
      const crashReason = isProcessCrashReason(details.reason);
      if (crashReason) {
        rendererPid = readRendererPid(contents);
      }
      const processSnapshot = crashReason
        ? desktopProcessObservability?.snapshotForCrash({
            contentsId: contents.id,
            rendererPid,
          })
        : undefined;
      crashDetection?.handleRenderProcessGone({
        ...details,
        processSnapshot,
      });
      rendererRecovery?.handleRenderProcessGone(contents, details);
      if (crashReason) flushDesktopLogger();
    });
    contents.once('destroyed', () => {
      rendererRecovery?.dispose(contents);
    });
    const retryDelivery = () => crashDetection?.notifyRendererReady();
    contents.on('did-finish-load', () => {
      retryDelivery();
      desktopProcessObservability?.sampleNow('renderer-ready', {
        contentsId: contents.id,
        contentsType: contents.getType(),
      });
    });
    contents.on('did-stop-loading', retryDelivery);
  });

  app.on('accessibility-support-changed', (_event, screenReaderActive) => {
    logAccessibilityPosture('changed', screenReaderActive);
    for (const win of BrowserWindow.getAllWindows()) {
      if (win.webContents.isDestroyed()) continue;
      sendToRenderer(win.webContents, 'ok:accessibility:changed', { screenReaderActive });
    }
  });

  app.on('did-become-active', () => {
    appIsActive = true;
    appHasEverBeenActive = true;
  });
  app.on('did-resign-active', () => {
    appIsActive = false;
  });

  listenForSecondInstances();
  if (DESKTOP_HAS_BACKGROUND_HOST)
    receiveIconQuits({
      ...iconQuitDeps(),
      onSecondInstance: (listener) => secondInstanceListeners.add((_event, argv) => listener(argv)),
      guard: iconQuitGuard.promise,
    });

  const protocolControl = registerProtocolHandler({
    registerWithOperatingSystem: !localDesktop.isolated,
    protocolScheme: desktopProtocolScheme(app.isPackaged, DESKTOP_VARIANT.name),
    cloudProjects: DESKTOP_HAS_BACKGROUND_HOST,
    cloudServer: () => parseCloudServer(configuredCloudOrigin() ?? '') ?? null,
    app: {
      on: (event, cb) => {
        if (event === 'second-instance')
          secondInstanceListeners.add(cb as (event: unknown, argv: readonly string[]) => void);
        else app.on(event as Parameters<typeof app.on>[0], cb as Parameters<typeof app.on>[1]);
      },
      whenReady: () => app.whenReady(),
      isPackaged: app.isPackaged,
      setAsDefaultProtocolClient: (scheme) => app.setAsDefaultProtocolClient(scheme),
      removeAsDefaultProtocolClient: (scheme) => app.removeAsDefaultProtocolClient(scheme),
    },
    registerDevProtocol: process.env.OK_DEV_PROTOCOL === '1',
    routeLink: (link) => landing?.routeLink(link),
    getInitialArgv: () => process.argv,
    onRelaunchWithoutTarget: revealWindowForRelaunch,
    log: {
      warn: (obj, msg) => getLogger('url-scheme').warn(obj, msg),
      info: (obj, msg) => getLogger('url-scheme').info(obj, msg),
      error: (obj, msg) => getLogger('url-scheme').error(obj, msg),
    },
  });

  app
    .whenReady()
    .then(async () => {
      startupWaterfall.mark('appReady');
      installAppSessionAtReady();
      void slidevPlugin
        .removeOutdatedInstalls()
        .catch((err: unknown) =>
          getLogger('slidev-plugin').error(
            { event: 'slidev.plugin.prepare.failed', err },
            'Slidev plugin startup cleanup failed',
          ),
        );
      void localCloudSlides
        .initializeWorkspace()
        .catch((err: unknown) =>
          getLogger('cloud-slides').error(
            { event: 'cloud.slides.workspace.failed', err },
            'Preview workspace initialization failed',
          ),
        );
      startupWaterfall.otelEnabled = beginRoot();
      desktopProcessObservability?.start();
      logBootAccessibilityPosture();
      const shellEnvLogger = {
        event: (payload: Record<string, unknown> & { event: string }) =>
          getLogger('shell-env').info(payload, payload.event),
      };
      const authSockHarvest = harvestShellAuthSock({ logger: shellEnvLogger });
      const userDataMigrationLog = getLogger('userdata-migration');
      const userDataMigration = await migrateLegacyUserDataDir({
        userDataDir: app.getPath('userData'),
        platform: process.platform,
        logger: { event: (payload) => userDataMigrationLog.info(payload, payload.event) },
      });
      if (userDataMigration.status === 'failed') {
        userDataMigrationLog.warn(
          { status: userDataMigration.status, error: userDataMigration.error },
          'userData migration failed; starting as first run',
        );
      }

      app.setAboutPanelOptions(buildAboutPanelOptions(app.getVersion(), DESKTOP_BUILD_SHA));

      const result = await runBootstrap({
        loadAppState,
        evaluateSchemaCompatibility,
        publishAppState: (state) => {
          appState = state;
        },
        registerIpcHandlers,
        startPersonalSettings: () => personalSettings.start(),
        refreshApplicationMenu,
        installDockIcon: () => installDockIcon(windowInstanceLabels.title),
        log: { warn: (msg, obj) => console.warn(msg, obj) },
        appVersion: app.getVersion(),
        maxSupportedSchemaVersion: MAX_SUPPORTED_SCHEMA_VERSION,
      });

      if (process.platform !== 'darwin') {
        nativeTheme.on('updated', fanOutChromeColors);
      }

      void registerAppImageDeepLinks({
        platform: process.platform,
        isPackaged: app.isPackaged,
        executablePath: app.getPath('exe'),
        env: process.env,
        homeDir: osHomedir(),
        log: {
          info: (obj, msg) => getLogger('lifecycle').info(obj as Record<string, unknown>, msg),
          warn: (obj, msg) => getLogger('lifecycle').warn(obj as Record<string, unknown>, msg),
        },
      }).then((result) => {
        if (result.status === 'failed') {
          getLogger('lifecycle').warn(result, '[appimage-integration] registration failed');
        }
      });
      pendingSchemaIncompatibility = result.pendingSchemaIncompatibility;
      startupWaterfall.mark('bootstrapDone');

      if (vendorUpdates)
        app.on('browser-window-created', (_event, win) => {
          replayUpdateNoticesOnEveryLoad(win.webContents, updateNoticeSource);
        });

      const retiredEnvVars = findSetRetiredEnvVars(process.env, RETIRED_DESKTOP_ENV_VARS);
      if (retiredEnvVars.length > 0) {
        getLogger('startup').warn(
          { retiredEnvVars: retiredEnvVars.map(({ retired }) => retired) },
          retiredEnvVars.map(retiredEnvVarMessage).join(' '),
        );
        dispatchToastWhenReady({ kind: 'retired-env-vars', renames: retiredEnvVars });
      }

      mcpWiringHandle = armMcpWiring();

      applyHarvestedAuthSock(process.env, await authSockHarvest, shellEnvLogger);

      if (vendorUpdates) {
        const updateRelaunch = takeUpdateRelaunch(appState, saveAppState);
        appState = updateRelaunch.state;
        if (updateRelaunch.saveFailed) {
          console.warn('[main] failed to persist the consumed update-relaunch flag');
        }
        updateRelaunchQuiet = updateRelaunch.relaunchedForUpdate;
      }

      installNewWindowEntryMenus();
      restoreRevealInactive = true;
      await (
        landing?.start({
          drainQueuedLinks: () => protocolControl.drainQueuedUrls(),
          waitForLaunchLinks: () => protocolControl.waitForUrlLaunchSettled(),
        }) ?? Promise.resolve()
      )
        .catch((err: unknown) => {
          getLogger('startup').warn({ err }, 'the first windows did not all open');
        })
        .finally(endRestoreQuietReveal);

      void reconcileUserGlobalSkillBundles({
        ...buildUserGlobalSkillInstallOpts(),
        seed: false,
      }).catch((err) => {
        getLogger('main').warn({ err }, 'user-global skill reconcile failed');
      });

      maybeRunDesktopUninstallUiPreview();

      if (
        vendorUpdates &&
        DESKTOP_VARIANT.feedChannel !== null &&
        DESKTOP_MANUAL_DOWNLOAD_URL !== null
      ) {
        const updaterFeedOverride = process.env.OPENKNOWLEDGE_UPDATER_FEED_URL || undefined;

        autoUpdaterHandle = await bootAutoUpdater(() => import('electron-updater'), {
          personalSettings,
          nativeUpdateRisk,
          nativeUpdater: electronAutoUpdater,
          onDispatch: (kind) => {
            if (kind === 'relaunch-failed-rearm') {
              nativeUpdateQuitPending = false;
            }
          },
          logger: {
            info: (msg: string, ctx?: object) =>
              getLogger('updater').info((ctx ?? {}) as Record<string, unknown>, msg),
            warn: (msg: string, ctx?: object) =>
              getLogger('updater').warn((ctx ?? {}) as Record<string, unknown>, msg),
            error: (msg: string, ctx?: object) =>
              getLogger('updater').error((ctx ?? {}) as Record<string, unknown>, msg),
            debug: (msg: string, ctx?: object) =>
              getLogger('updater').debug((ctx ?? {}) as Record<string, unknown>, msg),
          },
          ipcMain,
          readState: () => appState,
          writeState: (next) => {
            const prev = appState;
            appState = next;
            const ok = saveAppState(appState);
            if (!ok) {
              appState = prev;
              throw new Error('saveAppState failed — rolled back in-memory state');
            }
          },
          getPrimaryWindow: () => {
            const focused = BrowserWindow.getFocusedWindow();
            if (focused) return focused;
            const all = BrowserWindow.getAllWindows();
            return all[0] ?? null;
          },
          getAllWindows: () => BrowserWindow.getAllWindows(),
          getAppVersion: () => app.getVersion(),
          buildChannel: DESKTOP_VARIANT.updateChannel,
          isPackaged: app.isPackaged,
          forceDevBypass: process.env.OK_UPDATER_FORCE_DEV === '1',
          feedUrl: updaterFeedOverride,
          proxyFeed: proxyFeedForVariant(DESKTOP_VARIANT),
          manualDownloadUrl: DESKTOP_MANUAL_DOWNLOAD_URL,
          productName: DESKTOP_VARIANT.productName,
          whenRendererReady: (fn) => {
            const tryFire = (win: BrowserWindow): void => {
              if (win.webContents.isLoading() || win.webContents.getURL() === '') {
                win.webContents.once('did-finish-load', fn);
              } else {
                fn();
              }
            };
            const focused = BrowserWindow.getFocusedWindow();
            const existing = focused ?? BrowserWindow.getAllWindows()[0] ?? null;
            if (existing) {
              tryFire(existing);
              return;
            }
            app.once('browser-window-created', (_event, createdWin) => {
              tryFire(createdWin as BrowserWindow);
            });
          },
          ...(process.platform === 'linux'
            ? {
                linuxInstallSupport: {
                  hasGraphicalAuth: () => detectGraphicalAuthCommand() !== null,
                  stagedInstallerExists: (p) => {
                    try {
                      return existsSync(p);
                    } catch {
                      return false;
                    }
                  },
                  showManualInstallFallback: async (ctx) => {
                    await runManualInstallFallbackDialog(
                      {
                        showDialog: async (request) => {
                          const target =
                            BrowserWindow.getFocusedWindow() ??
                            BrowserWindow.getAllWindows()[0] ??
                            null;
                          const options = { type: 'info' as const, ...request };
                          return target
                            ? dialog.showMessageBox(target, options)
                            : dialog.showMessageBox(options);
                        },
                        copyCommandToClipboard: (command) => clipboard.writeText(command),
                        relaunchApp: () => {
                          noteRestartPending();
                          app.relaunch();
                          app.quit();
                        },
                      },
                      ctx,
                    );
                  },
                },
              }
            : {}),
          ...(app.isPackaged
            ? {
                reclaimStagedUpdateCache: () =>
                  reclaimPendingUpdateCache({
                    appUpdateConfigPath: join(process.resourcesPath, 'app-update.yml'),
                    platform: process.platform,
                    env: process.env,
                    homeDir: osHomedir(),
                    logger: {
                      info: (msg, ctx) => getLogger('updater-cache').info(ctx ?? {}, msg),
                      warn: (msg, ctx) => getLogger('updater-cache').warn(ctx ?? {}, msg),
                      debug: (msg, ctx) => getLogger('updater-cache').debug(ctx ?? {}, msg),
                    },
                  }),
              }
            : {}),
          prepareForInstall: () => updatePreparation.prepare(),
          captureInstallPreparation: () => updatePreparation.capture(),
          cancelInstallPreparation: () => {
            nativeUpdateQuitPending = false;
            updatePreparation.cancel();
          },
          prepareForRelaunch: async () => {
            shutdownLatches.latch('prepare-for-relaunch');
            await terminalReaper?.killAll('relaunch');
            await agentCliSessions.settled();
            await wm?.stopAllOwnedServers();
            flushDesktopLogger();
          },
          sweepUpdateSurvivors: sweepConsoleHostsBeforeUpdate,
          showCheckNowResult: (result) =>
            showCheckNowResultDialog(result, {
              host: dialog,
              parent: dialogParentWindow(),
              releasesUrl: DESKTOP_MANUAL_DOWNLOAD_URL,
              productName: DESKTOP_VARIANT.productName,
              platform: process.platform,
              translate: currentMenuTranslator(),
              openExternal: (url) => shell.openExternal(url),
            }),
        });
        deliverUpdateNoticesToLoadedWindows(
          BrowserWindow.getAllWindows().map((win) => win.webContents),
          updateNoticeSource(),
        );
        refreshApplicationMenu();
      }

      if (vendorUpdates && process.platform === 'darwin' && app.isPackaged) {
        const exePath = app.getPath('exe');
        const infoPlistPath = join(dirname(dirname(exePath)), 'Info.plist');
        bundleReplaceWatcherHandle = startBundleReplaceWatcher({
          infoPlistPath,
          getCurrentVersion: () => app.getVersion(),
          dialog,
          app: {
            relaunch: (options) => {
              noteRestartPending();
              app.relaunch(options);
            },
            quit: () => app.quit(),
          },
        });
      }
    })
    .catch((err: unknown) => {
      const message = err instanceof Error ? err.message : String(err);
      const stack = err instanceof Error ? (err.stack ?? '') : '';
      getLogger('startup').error(
        { event: 'whenReady-unhandled-rejection', err },
        'startup chain rejected; its remaining steps did not run',
      );
      flushDesktopLogger();
      console.error(JSON.stringify({ event: 'whenReady-unhandled-rejection', message, stack }));
    });

  app.prependListener('before-quit', (event) => updatePreparation.beforeQuit(event));
  app.on('before-quit', (event) => {
    if (event.defaultPrevented) return;
    getLogger('lifecycle').info({ cause: announcedShutdownCause }, 'before-quit');
    terminalReaper?.noteAppShutdown(announcedShutdownCause);
    shutdownLatches.latch('before-quit');
    cloudBackgroundHost?.beginQuit();
    if (nativeUpdateQuitPending) {
      appState = recordUpdateRelaunch(appState);
      saveAppState(appState);
    }
    autoUpdaterHandle?.recordInstallHandoffOnQuit();
    emitStartupWaterfall();
    endRoot();
    flushDesktopLogger();
  });
  if (vendorUpdates) {
    electronAutoUpdater.on('error', () => {
      if (quitHandoffInFlight) return;
      nativeUpdateQuitPending = false;
      updatePreparation.cancel();
    });
    electronAutoUpdater.on('update-downloaded', () => {
      nativeUpdateRisk.nativeDownload();
    });
    electronAutoUpdater.on('before-quit-for-update', () => {
      if (process.platform === 'darwin') nativeUpdateQuitPending = true;
      getLogger('updater').info(
        {},
        'before-quit-for-update — update install will relaunch the app',
      );
      shutdownLatches.latch('before-quit-for-update');
      void (terminalReaper?.killAll('update-install') ?? Promise.resolve()).then(() => {
        const result = sweepConsoleHostsBeforeUpdate();
        if (result.scanFailed || result.revalidationFailed || result.failedCount > 0) {
          getLogger('updater').warn(
            { result },
            'Silent update console-host sweep incomplete — continuing shutdown',
          );
        }
      });
      wm?.signalStopAllOwnedServers();
      flushDesktopLogger();
    });
  }
  const runTerminalQuitDrain = createTerminalQuitDrain({
    defer: (callback) => setImmediate(callback),
    drain: async () => {
      autoUpdaterHandle?.destroy();
      const results = await Promise.allSettled([
        brainFileJudge.dispose(),
        (terminalReaper?.killAll('quit') ?? Promise.resolve()).then(() => {
          agentCliSessions.endSignInsAtQuit();
          return agentCliSessions.settled();
        }),
        wm?.drainEphemeralSessions() ?? Promise.resolve(),
        cloudSlides.closeAll(),
        localCloudSlides.close(),
        cloudFolderBindings?.stopAll() ?? Promise.resolve(),
        cloudFrontDoor?.close() ?? Promise.resolve(),
        chatAttachmentSources?.dispose() ?? Promise.resolve(),
      ]);
      for (const [index, result] of results.entries())
        if (result.status === 'rejected')
          getLogger('lifecycle').warn(
            {
              err: result.reason,
              component: [
                'brain-file-checks',
                'terminals',
                'ephemeral-sessions',
                'cloud-presentations',
                'cloud-previews',
                'cloud-folders',
                'cloud-front-door',
                'chat-attachment-readers',
              ][index],
            },
            'quit drain failed',
          );
    },
    resumeQuit: () => app.quit(),
  });
  app.on('will-quit', (event) => {
    if (runTerminalQuitDrain(event)) return;
    getLogger('lifecycle').info({}, 'will-quit');
    crashDetection?.markCleanQuit();
    if (crashSentinelHeartbeat !== null) {
      clearInterval(crashSentinelHeartbeat);
      crashSentinelHeartbeat = null;
    }
    rendererRecovery = null;
    desktopProcessObservability?.stop();
    desktopProcessObservability = null;
    dockMemories.clear();
    openFolderRequests.dispose();
    landing?.dispose();
    accountRead?.dispose();
    void stopPersonalSettings?.();
    shellWindowMain?.dispose();
    autoUpdaterHandle = null;
    bundleReplaceWatcherHandle?.stop();
    bundleReplaceWatcherHandle = null;
    mcpWiringHandle?.destroy();
    mcpWiringHandle = null;
    rendererReadySink?.destroy();
    rendererReadySink = null;
    flushDesktopLogger();
  });

  const windowlessApp = followWindowlessApp({
    platform: process.platform,
    sessionEnding: () => sessionEnding,
    windowCount: () => BrowserWindow.getAllWindows().length,
    iconSetting: personalSettings.iconSetting,
    decided: (action, showIcon, trigger) => {
      if (trigger === 'windows-closed')
        getLogger('lifecycle').info(
          { event: 'lifecycle.all-windows-closed', action, sessionEnding, showIcon },
          'every window closed',
        );
      else
        getLogger('lifecycle').info(
          { event: 'lifecycle.windowless-icon-changed', action, sessionEnding, showIcon },
          'the icon setting changed with every window closed',
        );
      if (action === 'quit') app.quit();
    },
  });

  app.on('window-all-closed', () => {
    windowlessApp.everyWindowClosed(cloudBackgroundHost?.showIcon() ?? false);
  });

  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) landing?.openNewWindow();
  });
}
