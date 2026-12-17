export { isCredentialLossCode, requiresCloudSignIn } from './cloud-auth/errors.ts';
export {
  type CloudFolderGitPause,
  type CloudFolderSyncRepository,
  type CloudFolderSyncRow,
  cloudFolderGitPause,
  cloudFolderSyncOf,
  cloudFolderSyncPause,
  isCloudFolderLockUnreadable,
} from './cloud-folder-sync.ts';
export { folderSyncAction } from './folder-sync-advice.ts';

import type { ResolvedNewChatSettings } from './acp/new-chat-settings/document.ts';
import type { ApplyReport } from './agent-registry/apply.ts';
import type { HandoffHostPlatform } from './agent-registry/schema.ts';
import type { HostSnapshot } from './agent-registry/snapshot.ts';
import type { AssetPathRefusalReason } from './asset-naming/policy.ts';
import { COLLABORATION_REJECTION } from './cloud-request-headers.ts';
import type { CreateNewBannerKind } from './constants/create-new-banner.ts';
import type { EditorId } from './constants/editors.ts';
import type { OkFolderState } from './constants/folder-state.ts';
import { DOCS_BASE_URL } from './constants/origins.ts';
import type { RetiredEnvVarRename } from './constants/retired-env-vars.ts';
import type { DocumentPath } from './document-path.ts';
import type { TerminalScratchNote } from './handoff/prompt-composer.ts';
import type {
  TerminalCli,
  TerminalLaunchCommand,
  TerminalShellFamily,
  WindowsShellLaunchFailureReason,
} from './handoff/terminal-launch.ts';
import type { HandoffFailureReason, HandoffScope } from './handoff/types.ts';
import type { LanguagePreference } from './i18n/locales.ts';
import type {
  OkBugReportCrashAckResult,
  OkBugReportCrashDetectedEvent,
  OkBugReportCrashDumpAvailability,
  OkBugReportCreateResult,
  OkBugReportDeleteResult,
  OkBugReportListResult,
  OkBugReportRecordingInput,
  OkBugReportScreenshot,
  OkBugReportSendMetadata,
  OkBugReportSendResult,
  OkImageAttachmentContentType,
  ReportBundleLevel,
} from './logger-types.ts';
import type { PlaceKey } from './names/keys.ts';
import type { CloudServer } from './names/references.ts';
import type { BrainAudience } from './public-api/brain-permissions.ts';
import type { PublicApiClient } from './public-api/client.ts';
import type { FileOpsCapabilities } from './schemas/api/_envelope.ts';
import type { AcpCatalogSuccess } from './schemas/api/acp-catalog.ts';
import type { UploadIntake, UploadLimits, UploadPlacement } from './schemas/api/uploads.ts';
import type { BrainSettingValue, WindowsTerminalShell } from './settings/list.ts';
import type { SettingReading } from './settings/wire.ts';
import type {
  BrainCreateAnswer,
  BrainCreateCheckAnswer,
  BrainCreateCheckRequest,
  BrainCreateRequest,
  BrainDeleteAnswer,
  BrainDeletedRequest,
  BrainDeleteRequest,
  BrainFolderRevealAnswer,
  BrainFolderRevealRequest,
  BrainOpenAnswer,
  BrainOpenEvent,
  BrainOpenRequest,
  BrainTarget,
  CreateFromFolderAnswer,
  CreateFromFolderRequest,
  FolderOpenAnswer,
  FolderOpenRequest,
  ForgetRecentRequest,
  LocalEndpointSource,
  LoneFileLinkOutcome,
  LoneFileLinkRequest,
  LoneFileSession,
  OpenWaitRequest,
  RecentBrainEntry,
  SignInAnswer,
  SignInRequest,
  SignOutAnswer,
  SignOutPending,
  SignOutRequest,
  WindowReport,
  WindowTarget,
  WindowTargetDelivery,
} from './shell-bridge/index.ts';
import type { SkillCostTiers } from './skills-catalog/skill-cost.ts';
import type {
  LocalSlidePreviewResult,
  SlidePreviewCommand,
  SlidePreviewCopy,
} from './slides-preview.ts';
import type { TerminalPlacement } from './terminal-layout.ts';
import type { UploadPathRefusalReason } from './uploads/refusal.ts';

export type { OkFolderState } from './constants/folder-state.ts';
export type {
  BrainCreateAnswer,
  BrainCreateCheckAnswer,
  BrainCreateCheckRequest,
  BrainCreateRequest,
  BrainDeleteAnswer,
  BrainDeletedRequest,
  BrainDeleteRefusal,
  BrainDeleteRequest,
  BrainDestination,
  BrainFolderRevealAnswer,
  BrainFolderRevealRequest,
  BrainOpenAnswer,
  BrainOpenEvent,
  BrainOpenFailure,
  BrainOpenRequest,
  BrainTarget,
  CreateFromFolderAnswer,
  CreateFromFolderRequest,
  FolderOpenAnswer,
  FolderOpenRequest,
  ForgetRecentRequest,
  ImportProgress,
  LocalEndpointAddress,
  LocalEndpointRead,
  LocalEndpointSource,
  LoneFileLinkOutcome,
  LoneFileLinkRequest,
  LoneFileSession,
  OpenWaitRequest,
  RecentBrainEntry,
  SignInAnswer,
  SignInRequest,
  SignOutAnswer,
  ThisMacArrival,
  WindowReport,
  WindowTarget,
  WindowTargetDelivery,
  WindowView,
} from './shell-bridge/index.ts';
export type { TerminalPlacement } from './terminal-layout.ts';

export interface DesktopRecentBrainEntry {
  path: string;
  name: string;
  lastOpenedAt: string;
  kind?: 'local' | 'cloud';
  projectUrl?: string;
  missing?: boolean;
  branch?: string | null;
}

export interface OkTerminalRestartLaunch {
  readonly kind: 'cli';
  readonly cli: TerminalCli;
}

export interface OkTerminalRestartTab {
  ordinal: number;
  customLabel: string | null;
  cwd?: string;
  launch?: OkTerminalRestartLaunch;
}

export interface OkTerminalRestartSnapshot {
  tabs: OkTerminalRestartTab[];
  activeOrdinal: number | null;
}

export interface OkTerminalLayout {
  placement?: TerminalPlacement;
  rightWidth?: number;
}

export interface OkTerminalLayoutWrite {
  intent: 'choice' | 'seed';
  layout: OkTerminalLayout;
}

export interface OkAgentsSplit {
  first: string;
  second: string;
}

export function parseAgentsSplit(raw: unknown): OkAgentsSplit | undefined {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return undefined;
  const first: unknown = Reflect.get(raw, 'first');
  const second: unknown = Reflect.get(raw, 'second');
  if (typeof first !== 'string' || typeof second !== 'string') return undefined;
  if (first === '' || second === '' || first === second) return undefined;
  return { first, second };
}

export interface OkTerminalDockState extends OkTerminalLayout {
  terminalVisible: boolean;
  agentPanelVisible: boolean;
  terminal?: { order: string[]; activeKey: string | null };
  terminalSnapshot?: OkTerminalRestartSnapshot;
  agents?: { order: string[]; activeKey: string | null; split?: OkAgentsSplit };
}

export type OkNoteWindowMainAction =
  | {
      readonly kind: 'active-input';
      readonly text: string;
      readonly newTab: boolean;
      readonly submit: boolean;
      readonly target?: 'agents';
    }
  | {
      readonly kind: 'agent-thread';
      readonly agentSource: 'registry' | 'custom';
      readonly agentId: string;
      readonly prompt: string | null;
      readonly docName: string | null;
      readonly titleHint: string | null;
      readonly newChatSettings: ResolvedNewChatSettings | null;
    }
  | {
      readonly kind: 'terminal-launch';
      readonly prompt: string;
      readonly cli: TerminalCli;
      readonly stage: boolean;
      readonly scratchPrompt?: string;
    }
  | {
      readonly kind: 'reveal-comments';
      readonly docName: string;
      readonly scope: 'doc' | 'queue';
    };

export type OkNoteWindowMainActionResult =
  | { readonly ok: true }
  | {
      readonly ok: false;
      readonly reason: 'invalid-action' | 'not-note-window' | 'project-not-open';
    };

export type OkTerminalDockStateUpdate =
  | {
      surface: 'terminal';
      order: string[];
      activeKey: string | null;
      terminalSnapshot: OkTerminalRestartSnapshot;
    }
  | {
      surface: 'agents';
      order: string[];
      activeKey: string | null;
      split?: OkAgentsSplit;
    };

export type OkTerminalDockStateWriteResult =
  | { ok: true }
  | {
      ok: false;
      reason: 'invalid-request' | 'no-window-context' | 'persist-failed' | 'ipc-unavailable';
    };

export const NOTE_WINDOW_ENTRY_POINTS = ['tab-menu', 'palette', 'window-menu'] as const;

export type NoteWindowEntryPoint = (typeof NOTE_WINDOW_ENTRY_POINTS)[number];

export type OkDesktopWindowKind = 'main' | 'lone-file' | 'note' | 'terminal';

export type OkBrainKind = 'local' | 'cloud';

export interface OkBrainCapabilities {
  readonly localFs: boolean;
  readonly localGit: boolean;
}

export interface OkCloudBrainRef {
  readonly origin: string;
  readonly projectId: string;
  readonly projectUrl: string;
  readonly issuer: string;
}

export interface OkDesktopConfig {
  readonly collabUrl: string;
  readonly apiOrigin: string;
  readonly projectPath: string;
  readonly projectName: string;
  readonly e2eSmoke: boolean;
  readonly singleFile: boolean;
  readonly initialDoc: string | null;
  readonly freshlyCreated: boolean;
  readonly ptyAvailable: boolean;
  readonly languagePreference?: LanguagePreference;
  readonly projectKind: OkBrainKind;
  readonly capabilities: Pick<OkBrainCapabilities, 'localFs'>;
  readonly cloudProject: OkCloudBrainRef | null;
  readonly mcpLauncher?: 'standard' | 'cloud';
  readonly cloudServer: CloudServer | null;
  readonly updateEligibility: 'vendor' | 'self-managed';
  readonly homeDirectory?: string;
}

export type CloudAuthPhase = 'idle' | 'authenticated' | 'refreshing' | 'access-lost' | 'error';

export type CloudCollaborationIdentity =
  | {
      readonly revision: number;
      readonly availability: 'available';
      readonly principalId: string;
    }
  | {
      readonly revision: number;
      readonly availability: 'blocked';
      readonly principalId: string | null;
    };

export type BackgroundHostStatus =
  | 'connecting'
  | 'running'
  | 'could-not-start'
  | 'newer-host'
  | 'unverified'
  | 'shutdown-unconfirmed';

export type BackgroundState = 'running' | 'starting' | 'needs-you';

export function backgroundStateOf(status: BackgroundHostStatus): BackgroundState {
  switch (status) {
    case 'running':
      return 'running';
    case 'connecting':
      return 'starting';
    case 'could-not-start':
    case 'newer-host':
    case 'unverified':
    case 'shutdown-unconfirmed':
      return 'needs-you';
  }
}

export type BackgroundHostIconPlace = 'menu-bar' | 'tray' | 'none';

export interface BackgroundHostAddresses {
  readonly localMcpUrl: string | null;
  readonly cloudMcpUrl: string | null;
  readonly logPath: string;
}

export interface BackgroundHostAccountEvent {
  readonly kind: 'account';
  readonly origin: string;
  readonly signedIn: boolean;
}

export interface CloudAuthState {
  readonly collaboration: CloudCollaborationIdentity;
  readonly projectUrl: string;
  readonly phase: CloudAuthPhase;
  readonly issuer: string | null;
  readonly issuerTrusted: boolean;
  readonly authorizeUrl: string | null;
  readonly accountEmail: string | null;
  readonly credentialBackend: 'keyring' | 'memory' | null;
  readonly error: { readonly code: string; readonly message: string } | null;
}

export type CloudOpenFailureReason =
  | 'invalid-link'
  | 'discovery-failed'
  | 'sign-in-cancelled'
  | 'sign-in-failed'
  | 'account-deactivated'
  | 'issuer-rejected'
  | 'setting-up'
  | 'unsupported';

export type CloudOpenResult =
  | { readonly ok: true; readonly projectUrl: string }
  | { readonly ok: false; readonly reason: CloudOpenFailureReason; readonly message: string };

export type CloudAccountState =
  | { readonly origin: null }
  | { readonly origin: string; readonly status: 'signed-in' | 'signed-out' | 'unknown' };

export type CloudAccountSignIn = CloudAccountState & {
  readonly refusal?: 'account-deactivated';
};

export type CloudSignOutOutcome = 'complete' | 'server-unconfirmed' | 'kept-on-device';

export interface CloudAccountSignOut {
  readonly account: CloudAccountState;
  readonly outcome: CloudSignOutOutcome;
  readonly uploadsKept: boolean;
}

export const CLOUD_SIGN_OUT_PENDING_CHOICES = ['keep', 'discard'] as const;

export type CloudSignOutPendingChoice = (typeof CLOUD_SIGN_OUT_PENDING_CHOICES)[number];

export interface CloudSignOutPending {
  readonly pending: number;
  readonly uploading: number;
  readonly online: boolean;
}

export type CloudFolderPhase =
  | 'starting'
  | 'downloading'
  | 'up-to-date'
  | 'syncing'
  | 'offline'
  | 'repairing'
  | 'paused'
  | 'needs-attention'
  | 'error';

const CLOUD_FOLDER_PHASE_PROVES_REACH: Readonly<Record<CloudFolderPhase, boolean>> = {
  starting: false,
  downloading: false,
  'up-to-date': true,
  syncing: true,
  offline: false,
  repairing: true,
  paused: false,
  'needs-attention': false,
  error: false,
};

export const CLOUD_FOLDER_REACHABLE_PHASES: ReadonlySet<CloudFolderPhase> = new Set(
  (Object.keys(CLOUD_FOLDER_PHASE_PROVES_REACH) as CloudFolderPhase[]).filter(
    (phase) => CLOUD_FOLDER_PHASE_PROVES_REACH[phase],
  ),
);

export const CLOUD_FOLDER_SYNC_STATE_PROBLEMS = [
  'sync-state-outdated',
  'sync-state-damaged',
] as const;

export type CloudFolderSyncStateProblem = (typeof CLOUD_FOLDER_SYNC_STATE_PROBLEMS)[number];

export function isCloudFolderSyncStateProblem(
  reason: string | null,
): reason is CloudFolderSyncStateProblem {
  return CLOUD_FOLDER_SYNC_STATE_PROBLEMS.some((problem) => problem === reason);
}

export type CloudFolderPauseReason =
  | 'signed-out'
  | 'auth'
  | 'locked'
  | 'folder-missing'
  | 'cap'
  | 'disk-full'
  | 'crashed'
  | 'host-too-old'
  | CloudFolderSyncStateProblem;

export const CLOUD_FOLDER_ASSET_HOLD_REASONS = [
  'too-large',
  'unsupported-file',
  'name-refused',
  'reserved-path',
  'cloud-copy-damaged',
  'cloud-redirected',
  'empty-file',
  'local-copy-damaged',
  'cloud-removed-by-member',
  'cloud-folder-deleted',
  'not-uploader',
  'lost-access',
  'changes-too-often',
] as const;

export type CloudFolderAssetHoldReason = (typeof CLOUD_FOLDER_ASSET_HOLD_REASONS)[number];

export type CloudCopyCheck =
  | 'download-digest-mismatch'
  | 'download-not-found'
  | 'upload-digest-mismatch';

export const CLOUD_FOLDER_NOT_SYNCED_REASONS = [
  'symlink',
  'special-file',
  'inbound-floor',
  'secret-floor',
  'name-clash',
  'name-unsupported-here',
] as const;

export type CloudFolderNotSyncedReason = (typeof CLOUD_FOLDER_NOT_SYNCED_REASONS)[number];

export const CLOUD_FOLDER_STUCK_REASONS = [
  'conflict',
  'cloud-conflict-markers',
  'cloud-open-too-large',
  'cloud-open-failed',
  'page-too-large',
  'page-not-utf8',
  'cloud-edit-too-large',
  'cloud-edit-capacity',
  'project-storage-full',
  'page-storage-limit',
  'path-refused',
  'permission',
  'cloud-rejected',
  'unreachable',
  'internal',
  ...CLOUD_FOLDER_ASSET_HOLD_REASONS,
  ...CLOUD_FOLDER_NOT_SYNCED_REASONS,
] as const;

export type CloudFolderStuckReason = (typeof CLOUD_FOLDER_STUCK_REASONS)[number];

const CLOUD_FOLDER_STUCK_REASON_SET: ReadonlySet<string> = new Set(CLOUD_FOLDER_STUCK_REASONS);

export function isCloudFolderStuckReason(value: unknown): value is CloudFolderStuckReason {
  return typeof value === 'string' && CLOUD_FOLDER_STUCK_REASON_SET.has(value);
}

export const CLOUD_FOLDER_STUCK_NEXT_STEP = {
  conflict: 'resolve-conflict',
  'cloud-conflict-markers': 'fix-in-cloud-editor',
  'cloud-open-too-large': 'split-cloud-page',
  'cloud-open-failed': 'retry-open',
  'page-too-large': 'shrink-or-keep-as-file',
  'page-not-utf8': 'save-as-utf8-or-keep-as-file',
  'cloud-edit-too-large': 'reduce-change',
  'cloud-edit-capacity': 'wait-for-capacity',
  'project-storage-full': 'restore-project-storage',
  'page-storage-limit': 'free-space-or-upgrade',
  'path-refused': 'check-sync-rules',
  permission: 'check-permissions',
  'cloud-rejected': 'see-details-or-report',
  unreachable: 'see-details-or-report',
  internal: 'see-details-or-report',
  'too-large': 'shrink',
  'unsupported-file': 'keep-out-of-folder',
  'name-refused': 'rename',
  'reserved-path': 'move-to-other-folder',
  'cloud-copy-damaged': 'download-again',
  'cloud-redirected': 'download-again',
  'empty-file': 'restore-content',
  'local-copy-damaged': 'replace-local-copy',
  'cloud-removed-by-member': 'add-back',
  'cloud-folder-deleted': 'add-back',
  'not-uploader': 'sign-in-as-uploader',
  'lost-access': 'regain-access',
  'changes-too-often': 'wait-for-quiet',
  symlink: 'replace-link',
  'special-file': 'dismiss-if-intended',
  'inbound-floor': 'move-in-cloud',
  'secret-floor': 'rename-if-not-credentials',
  'name-clash': 'rename-one',
  'name-unsupported-here': 'open-in-browser-or-rename-in-cloud',
} as const satisfies Record<CloudFolderStuckReason, string>;

export type CloudFolderStuckNextStep =
  (typeof CLOUD_FOLDER_STUCK_NEXT_STEP)[CloudFolderStuckReason];

export type CloudFolderStuckOwner = 'system' | 'user';

export type CloudFolderConflictShape = 'both-modified' | 'modify-delete' | 'delete-modify';

export type CloudFolderUnstuckHow = 'retry' | 'repair' | 'resolve' | 'server' | 'local';

export type CloudFolderRepairOutcome = 'bound' | 'conflict' | 'downloaded' | 'nothing';

export const CLOUD_FOLDER_RECOVERY_LIFECYCLES = [
  'scheduled',
  'running',
  'exhausted',
  'blocked',
] as const;

export type CloudFolderRecoveryLifecycle = (typeof CLOUD_FOLDER_RECOVERY_LIFECYCLES)[number];

export const CLOUD_FOLDER_RECOVERY_STOPS = ['attempts', 'deadline'] as const;

export type CloudFolderRecoveryStop = (typeof CLOUD_FOLDER_RECOVERY_STOPS)[number];

export const CLOUD_FOLDER_RECOVERY_REARM_CAUSES = [
  'local-change',
  'cloud-change',
  'build-change',
  'access-restored',
  'capacity-restored',
  'capacity-round',
] as const;

export type CloudFolderRecoveryRearmCause = (typeof CLOUD_FOLDER_RECOVERY_REARM_CAUSES)[number];

export interface CloudFolderRecoveryState {
  readonly lifecycle: CloudFolderRecoveryLifecycle;
  readonly stage: 'ordinary' | 'replacement' | 'settlement';
  readonly stop: CloudFolderRecoveryStop | null;
  readonly identityUncertain: boolean;
  readonly maxAttempts: number;
  readonly deadlineAt: number;
  readonly retriesUntilResolved?: true;
  readonly localCopy?: 'present' | 'absent';
  readonly unsentLocalChange?: 'deletion';
}

export type CloudFolderAutomaticRecovery = 'supported' | 'unsupported-provider' | 'unknown';

type CloudFolderStuckClassInput = Pick<CloudFolderStuckDoc, 'owner'> & {
  readonly recovery?: Pick<CloudFolderRecoveryState, 'lifecycle'>;
};

export const RESIDENT_LIMIT_DETAIL = `The cloud brain is already holding its maximum number of open documents (${COLLABORATION_REJECTION.residentLimit}).`;
const LEGACY_RESIDENT_LIMIT_DETAIL = `The cloud project is already holding its maximum number of open documents (${COLLABORATION_REJECTION.residentLimit}).`;

export function cloudFolderWaitingForOpenDocument(
  doc: Pick<CloudFolderStuckDoc, 'reason' | 'detail'>,
): boolean {
  return (
    doc.reason === 'unreachable' &&
    (doc.detail === RESIDENT_LIMIT_DETAIL || doc.detail === LEGACY_RESIDENT_LIMIT_DETAIL)
  );
}

export const REJECTED_ATTACHMENT_CHANGE_DETAIL =
  'Cloud rejected changes to this attachment. Report the problem; sync resumes when the cloud copy changes.';

export function cloudFolderAttachmentChangeRejected(
  doc: Pick<CloudFolderStuckDoc, 'reason' | 'detail'>,
): boolean {
  return doc.reason === 'cloud-rejected' && doc.detail === REJECTED_ATTACHMENT_CHANGE_DETAIL;
}

export const REJECTED_NEW_ATTACHMENT_DETAIL =
  'Cloud rejected this attachment. Edit the file to try again or report the problem.';

export function cloudFolderNewAttachmentRejected(
  doc: Pick<CloudFolderStuckDoc, 'reason' | 'detail'>,
): boolean {
  return doc.reason === 'cloud-rejected' && doc.detail === REJECTED_NEW_ATTACHMENT_DETAIL;
}

export function cloudFolderStuckStopped(doc: CloudFolderStuckClassInput): boolean {
  const lifecycle = doc.recovery?.lifecycle;
  return doc.owner === 'system' && (lifecycle === 'exhausted' || lifecycle === 'blocked');
}

export type CloudFolderStuckStanding = 'needs-you' | 'stays-local' | 'retrying' | 'stopped';

type CloudFolderStuckStandingInput = CloudFolderStuckClassInput & {
  readonly reason: CloudFolderStuckReason | null;
};

export function cloudFolderStuckStanding(
  doc: CloudFolderStuckStandingInput,
): CloudFolderStuckStanding {
  if (doc.owner === 'system') return cloudFolderStuckStopped(doc) ? 'stopped' : 'retrying';
  return doc.reason === 'secret-floor' ? 'stays-local' : 'needs-you';
}

export function cloudFolderStuckNeedsAttention(doc: CloudFolderStuckStandingInput): boolean {
  const standing = cloudFolderStuckStanding(doc);
  return standing === 'needs-you' || standing === 'stopped';
}

export function cloudFolderStuckRetryingSlowly(
  doc: Pick<CloudFolderStuckDoc, 'owner' | 'attempts'> & {
    readonly recovery?: Pick<CloudFolderRecoveryState, 'retriesUntilResolved' | 'maxAttempts'>;
  },
): boolean {
  return (
    doc.owner === 'system' &&
    doc.recovery?.retriesUntilResolved === true &&
    doc.attempts >= doc.recovery.maxAttempts
  );
}

export function cloudFolderRecoveryIsAutomatic(
  state: Pick<CloudFolderState, 'automaticRecovery'>,
): boolean {
  return state.automaticRecovery === 'supported' || state.automaticRecovery === 'unknown';
}

export const CLOUD_FOLDER_ASSET_NOTICE_REASONS = [
  'asset-kept-both',
  'asset-rename-lost-to-rename',
  'asset-delete-lost-to-change',
  'asset-cloud-delete-reversed',
  'asset-uploads-waiting',
  'asset-storage-full',
  'asset-storage-quota-exceeded',
  'asset-storage-limit-reached',
  'asset-uploads-resumed',
  'asset-rename-target-occupied',
  'asset-path-held-by-document',
  'asset-path-contested',
  'asset-trashed',
] as const;

export type CloudFolderAssetNoticeReason = (typeof CLOUD_FOLDER_ASSET_NOTICE_REASONS)[number];

export const CLOUD_FOLDER_INFO_REASONS = [
  'delete-lost-to-edit',
  'link-delete-lost-to-change',
  'link-delete-refused',
  'link-delete-workspace-read-only',
  'create-collision-suffixed',
  'unsaved-edits-may-be-lost',
  ...CLOUD_FOLDER_ASSET_NOTICE_REASONS,
] as const;

export type CloudFolderInfoReason = (typeof CLOUD_FOLDER_INFO_REASONS)[number];

export const CLOUD_FOLDER_LOSS_NOTICE_REASON =
  'unsaved-edits-may-be-lost' satisfies CloudFolderInfoReason;

const CLOUD_FOLDER_INFO_REASON_SET: ReadonlySet<string> = new Set(CLOUD_FOLDER_INFO_REASONS);

export function isCloudFolderInfoReason(value: unknown): value is CloudFolderInfoReason {
  return typeof value === 'string' && CLOUD_FOLDER_INFO_REASON_SET.has(value);
}

const CLOUD_FOLDER_NOTICE_REASONS = [
  ...CLOUD_FOLDER_INFO_REASONS,
  'write-target-refused',
  'disk-space-available',
] as const;

export type CloudFolderNoticeReason = (typeof CLOUD_FOLDER_NOTICE_REASONS)[number];

export interface CloudFolderStuckDoc {
  readonly incidentId: string;
  readonly docName: string;
  readonly relPath: string;
  readonly reason: CloudFolderStuckReason;
  readonly owner: CloudFolderStuckOwner;
  readonly shape: CloudFolderConflictShape | null;
  readonly detail: string | null;
  readonly limitBytes?: number;
  readonly canKeepAsFile?: boolean;
  readonly clashesWith?: string;
  readonly lastSyncedAt?: number | null;
  readonly failedCheck?: CloudCopyCheck;
  readonly automaticRecheck?: 'background' | 'document-access';
  readonly attempts: number;
  readonly since: number;
  readonly nextRetryAt: number | null;
  readonly recovery?: CloudFolderRecoveryState;
}

export interface CloudFolderHistoryRow {
  readonly incidentId: string;
  readonly docName: string;
  readonly relPath: string;
  readonly reason: CloudFolderStuckReason;
  readonly owner: CloudFolderStuckOwner;
  readonly outcome: CloudFolderUnstuckHow;
  readonly since: number;
  readonly resolvedAt: number;
}

export type CloudFolderActivityKind =
  | 'downloaded'
  | 'syncing'
  | 'reached-cloud'
  | 'created-locally'
  | 'renamed'
  | 'deleted'
  | 'info'
  | 'stuck'
  | 'unstuck'
  | 'repaired'
  | 'error';

export interface CloudFolderActivityRow {
  readonly id: string;
  readonly path: string;
  readonly kind: CloudFolderActivityKind;
  readonly at: number;
  readonly detail: string | null;
  readonly reason: string | null;
  readonly unseen: boolean;
}

export function cloudFolderActivityKeptUntilDismissed(
  row: Pick<CloudFolderActivityRow, 'reason'>,
): boolean {
  return row.reason === CLOUD_FOLDER_LOSS_NOTICE_REASON;
}

export interface CloudFolderProgress {
  readonly done: number;
  readonly total: number;
}

export type CloudFolderSafetyPhase =
  | 'checking'
  | 'settling'
  | 'ready'
  | 'applying'
  | 'pausing'
  | 'paused';

export interface CloudFolderSafetyHoldCause {
  readonly since: number;
  readonly detail: Readonly<Record<string, string | number | boolean | null>>;
}

export interface CloudFolderSafetyHold {
  readonly kind: string;
  readonly since: number;
  readonly detail: Readonly<Record<string, string | number | boolean | null>>;
  readonly causes?: readonly CloudFolderSafetyHoldCause[];
}

export type CloudFolderSettlingPhase = 'settled' | 'settling' | 'quiet' | 'classifying';

export interface CloudFolderSettling {
  readonly phase: CloudFolderSettlingPhase;
  readonly generation: number;
  readonly outboundOpen: boolean;
  readonly waitingSinceMs: number | null;
  readonly activePath: string | null;
  readonly pendingRelevance: number;
  readonly rescanRequired: boolean;
  readonly hintCount: number;
}

export interface CloudFolderClassCounts {
  readonly additions: number;
  readonly edits: number;
  readonly renames: number;
  readonly deletions: number;
}

export interface CloudFolderLocalEffectCounts {
  readonly restores: number;
  readonly replacements: number;
  readonly renames: number;
  readonly deletions: number;
}

export interface CloudFolderReviewCounts {
  readonly affected: number;
  readonly deleted: number;
  readonly byClass: CloudFolderClassCounts;
  readonly byLane: {
    readonly document: CloudFolderClassCounts;
    readonly asset: CloudFolderClassCounts;
  };
  readonly relatedEdits: number;
  readonly outsideBinding: number;
  readonly operations: number;
  readonly stagedChoices: number;
  readonly localEffects: CloudFolderLocalEffectCounts;
}

export interface CloudFolderReviewBrief {
  readonly reviewId: string | null;
  readonly revision: string | null;
  readonly sequence: number | null;
  readonly counts: CloudFolderReviewCounts | null;
  readonly stale: boolean | null;
  readonly zeroChange: boolean | null;
}

export interface CloudFolderOutcomeCounts {
  readonly applied: number;
  readonly refused: number;
  readonly checking: number;
  readonly notAttempted: number;
  readonly interrupted: boolean;
}

export interface CloudFolderSafety {
  readonly stagedChoicesRevision?: string;
  readonly bindingId: string | null;
  readonly generation: number;
  readonly phase: CloudFolderSafetyPhase;
  readonly holds: readonly CloudFolderSafetyHold[];
  readonly rescanRequired: boolean;
  readonly settling?: CloudFolderSettling | null;
  readonly review?: CloudFolderReviewBrief | null;
  readonly pendingOutcomeCount?: number;
  readonly outcomes?: CloudFolderOutcomeCounts | null;
}

export interface CloudFolderState {
  readonly projectUrl: string;
  readonly folder: string;
  readonly phase: CloudFolderPhase;
  readonly pauseReason: CloudFolderPauseReason | null;
  readonly safety?: CloudFolderSafety | null;
  readonly progress: CloudFolderProgress | null;
  readonly pending: number;
  readonly stuck: readonly CloudFolderStuckDoc[];
  readonly reachable: boolean;
  readonly unseen: number;
  readonly activity: readonly CloudFolderActivityRow[];
  readonly lastError: string | null;
  readonly lastSyncedAt: number | null;
  readonly updatedAt: number;
  readonly automaticRecovery?: CloudFolderAutomaticRecovery;
  readonly startRetry?: CloudFolderStartRetry | null;
  readonly restartable?: boolean;
  readonly syncStateBackup?: string;
}

export type CloudFolderStartRetry = 'waiting' | 'starting' | 'stopped';

export function cloudFolderStartRetrying(state: Pick<CloudFolderState, 'startRetry'>): boolean {
  return state.startRetry === 'waiting' || state.startRetry === 'starting';
}

export type CloudFolderRestartAction = 'retry-now' | 'retrying-now' | 'restart';

export function cloudFolderRestartAction(
  state: Pick<CloudFolderState, 'startRetry' | 'restartable' | 'phase' | 'pauseReason'>,
): CloudFolderRestartAction | null {
  if (state.startRetry === 'waiting') return 'retry-now';
  if (state.startRetry === 'starting') return 'retrying-now';
  if (state.restartable !== undefined) return state.restartable ? 'restart' : null;
  return state.phase === 'error' || (state.phase === 'paused' && state.pauseReason === 'crashed')
    ? 'restart'
    : null;
}

export interface CloudFolderStateEvent {
  readonly projectUrl: string;
  readonly state: CloudFolderState | null;
}

export const CLOUD_FOLDER_HOLD_ORDER = [
  'binding-disabled',
  'state-repair-needed',
  'root-missing',
  'root-replaced',
  'access-unavailable',
  'protocol-upgrade-required',
  'submodule-unsupported',
  'git-unverified',
  'branch-selection-required',
  'branch-mismatch',
  'outcome-checking',
  'batch-interrupted',
  'bulk-review-required',
] as const;

export const CLOUD_FOLDER_RECOVERY_CAUSES = ['local-recovery', 'recovery-pending'] as const;

export type CloudFolderRecoveryCause = (typeof CLOUD_FOLDER_RECOVERY_CAUSES)[number];

export function cloudFolderRecoveryCause(hold: {
  readonly kind: string;
  readonly detail: Readonly<Record<string, unknown>>;
}): CloudFolderRecoveryCause | null {
  if (hold.kind !== 'batch-interrupted') return null;
  return CLOUD_FOLDER_RECOVERY_CAUSES.find((cause) => cause === hold.detail.cause) ?? null;
}

function holdRank(kind: string): number {
  const index = (CLOUD_FOLDER_HOLD_ORDER as readonly string[]).indexOf(kind);
  return index === -1 ? CLOUD_FOLDER_HOLD_ORDER.length : index;
}

export function orderCloudFolderHolds<T extends { readonly kind: string }>(
  holds: readonly T[],
): T[] {
  return [...holds].sort((a, b) => holdRank(a.kind) - holdRank(b.kind));
}

export function cloudFolderLeadHoldCause(hold: CloudFolderSafetyHold): CloudFolderSafetyHoldCause {
  return (
    (hold.kind === 'state-repair-needed'
      ? hold.causes?.find((cause) => cloudFolderRepairCategory(cause.detail.cause) === 'version')
      : undefined) ??
    hold.causes?.[0] ?? { since: hold.since, detail: hold.detail }
  );
}

export function cloudFolderHoldCauses(
  hold: CloudFolderSafetyHold,
): readonly CloudFolderSafetyHoldCause[] {
  const lead = cloudFolderLeadHoldCause(hold);
  return [lead, ...(hold.causes ?? []).filter((cause) => cause !== lead)];
}

export interface FolderSyncRegistrationDetail {
  readonly cause: 'batch-registration';
  readonly pending: number;
  readonly registrations: number;
}

export const FOLDER_SYNC_UNREGISTERED_CAUSE = 'folder-sync-unregistered';

export const FOLDER_SYNC_OUTCOME_EDIT_ACCESS_KEY = 'requiresEditAccess';

export function folderSyncOutcomeNeedsEditAccess(hold: CloudFolderSafetyHold): boolean {
  return (
    hold.kind === 'outcome-checking' && hold.detail[FOLDER_SYNC_OUTCOME_EDIT_ACCESS_KEY] === true
  );
}

export function folderSyncNeedsEditAccess(hold: CloudFolderSafetyHold): boolean {
  if (hold.kind !== 'access-unavailable') return false;
  const refusals = cloudFolderHoldCauses(hold).filter(
    ({ detail }) => detail.cause !== FOLDER_SYNC_UNREGISTERED_CAUSE,
  );
  return (
    refusals.length > 0 &&
    refusals.every(
      ({ detail }) =>
        detail.cause === 'folder-sync-forbidden' && detail.requiresEditAccess === true,
    )
  );
}

export function isFolderSyncUnregisteredHold(hold: CloudFolderSafetyHold): boolean {
  return (
    hold.kind === 'access-unavailable' &&
    cloudFolderHoldCauses(hold).every(
      ({ detail }) => detail.cause === FOLDER_SYNC_UNREGISTERED_CAUSE,
    )
  );
}

export function isFolderSyncRegistrationPendingHold(hold: CloudFolderSafetyHold): boolean {
  return (
    hold.kind === 'outcome-checking' &&
    cloudFolderHoldCauses(hold).every(({ detail }) => isFolderSyncRegistrationPending(detail))
  );
}

export function folderSyncNeedsAppUpdate(holds: readonly CloudFolderSafetyHold[]): boolean {
  return holds.some(
    (hold) =>
      hold.kind === 'protocol-upgrade-required' &&
      cloudFolderHoldCauses(hold).some(({ detail }) => detail.cause === 'client-outdated'),
  );
}

export function folderSyncOutcomeWaitsForAppUpdate(
  holds: readonly CloudFolderSafetyHold[],
): boolean {
  return holds.some((hold) => hold.kind === 'outcome-checking') && folderSyncNeedsAppUpdate(holds);
}

export function hasHoldBesideAppUpdate(holds: readonly CloudFolderSafetyHold[]): boolean {
  return holds.some(
    (hold) => hold.kind !== 'protocol-upgrade-required' && hold.kind !== 'outcome-checking',
  );
}

export function isFolderSyncConnectingHold(hold: CloudFolderSafetyHold): boolean {
  return isFolderSyncRegistrationPendingHold(hold) || isFolderSyncUnregisteredHold(hold);
}

export function isFolderSyncRegistrationPending(detail: unknown): boolean {
  if (typeof detail !== 'object' || detail === null || Array.isArray(detail)) return false;
  return (
    'cause' in detail &&
    detail.cause === 'batch-registration' &&
    'pending' in detail &&
    detail.pending === 0 &&
    'registrations' in detail &&
    typeof detail.registrations === 'number' &&
    Number.isSafeInteger(detail.registrations) &&
    detail.registrations > 0
  );
}

export function cloudFolderDiagnostic(value: unknown): string {
  return typeof value === 'string'
    ? value
        .slice(0, 240)
        .split('')
        .map((character) => {
          const code = character.charCodeAt(0);
          return code < 32 || code === 127 ? ' ' : character;
        })
        .join('')
    : '';
}

export function cloudFolderGitCauseClearsOnOwn(cause: string | null): boolean {
  return (
    cause === 'operation-in-progress' || cause === 'changed-during-scan' || cause === 'aborted'
  );
}

export function cloudFolderGitUnverifiedRows(hold: CloudFolderSafetyHold): readonly {
  readonly cause: string | null;
  readonly path: string | null;
  readonly coverageRoot: string | null;
}[] {
  let parsed: unknown;
  try {
    parsed = JSON.parse(
      typeof hold.detail.associations === 'string' ? hold.detail.associations : '[]',
    );
  } catch {
    parsed = [];
  }
  const rows = Array.isArray(parsed)
    ? parsed.flatMap((raw: unknown) => {
        if (
          typeof raw !== 'object' ||
          raw === null ||
          !('state' in raw) ||
          raw.state !== 'unverified'
        )
          return [];
        return [
          {
            cause: 'cause' in raw && typeof raw.cause === 'string' ? raw.cause : null,
            path: 'path' in raw && typeof raw.path === 'string' ? raw.path : null,
            coverageRoot:
              'coverageRoot' in raw && typeof raw.coverageRoot === 'string'
                ? raw.coverageRoot
                : null,
          },
        ];
      })
    : [];
  if (rows.length === 0)
    rows.push({
      cause: typeof hold.detail.cause === 'string' ? hold.detail.cause : null,
      path: typeof hold.detail.path === 'string' ? hold.detail.path : null,
      coverageRoot: typeof hold.detail.coverageRoot === 'string' ? hold.detail.coverageRoot : null,
    });
  return rows.sort(
    (a, b) =>
      Number(cloudFolderGitCauseClearsOnOwn(a.cause)) -
      Number(cloudFolderGitCauseClearsOnOwn(b.cause)),
  );
}

export function cloudFolderRepairCategory(
  cause: unknown,
):
  | 'custody'
  | 'damaged'
  | 'version'
  | 'identity'
  | 'revoked'
  | 'replacement'
  | 'registration'
  | 'unknown' {
  switch (cause) {
    case 'missing':
    case 'corrupt-hold-detail':
    case 'corrupt-root-identity':
      return 'damaged';
    case 'unsupported-version':
    case 'unknown-hold':
      return 'version';
    case 'identity-mismatch':
      return 'identity';
    case 'binding-revoked':
      return 'revoked';
    case 'replacement-conflict':
      return 'replacement';
    case 'binding-not-current':
      return 'registration';
  }
  return typeof cause === 'string' &&
    [
      'unreadable',
      'unwritable',
      'holds-unreadable',
      'replacement-restore-unreadable',
      'git-policy-unreadable',
      'git-policy-not-persisted',
      'folder-sync-journal',
      'hold-not-persisted',
      'hold-not-cleared',
      'generation-not-persisted',
      'unacked-replica-fencing',
    ].includes(cause)
    ? 'custody'
    : 'unknown';
}

export const CLOUD_FOLDER_SCAN_GUIDE_URL =
  `${DOCS_BASE_URL}/app/folder-sync#this-folder-couldnt-be-scanned` as const;

export const CLOUD_FOLDER_IGNORE_GUIDE_URL =
  `${DOCS_BASE_URL}/app/folder-sync#ignore-rules-and-limits` as const;

export const CLOUD_FOLDER_FRESH_COPY_GUIDE_URL =
  `${DOCS_BASE_URL}/app/folder-sync#get-a-fresh-copy-from-the-cloud` as const;

export function cloudFolderHoldGuide(hold: CloudFolderSafetyHold):
  | {
      readonly url: string;
      readonly label: "This folder couldn't be scanned" | 'Ignore rules for folder sync';
    }
  | undefined {
  if (
    hold.kind === 'state-repair-needed' &&
    cloudFolderHoldCauses(hold).some((cause) => cause.detail.cause === 'classification-failed')
  )
    return { url: CLOUD_FOLDER_SCAN_GUIDE_URL, label: "This folder couldn't be scanned" };
  return hold.kind === 'git-unverified' &&
    cloudFolderHoldCauses(hold).some((cause) =>
      cloudFolderGitUnverifiedRows({ kind: hold.kind, ...cause }).some(
        (row) => row.cause === 'limit-exceeded' || row.cause === 'watch-limit',
      ),
    )
    ? { url: CLOUD_FOLDER_IGNORE_GUIDE_URL, label: 'Ignore rules for folder sync' }
    : undefined;
}

export function cloudFolderHoldCauseLabel(detail: CloudFolderSafetyHoldCause['detail']): string {
  return [cloudFolderDiagnostic(detail.source), cloudFolderDiagnostic(detail.cause)]
    .filter(Boolean)
    .join(' / ');
}

export const CLOUD_FOLDER_SAFETY_REFUSAL_REASONS = [
  'stopping',
  'wrong-binding',
  'stale',
  'not-held',
  'root-missing',
  'root-unreadable',
  'identity-changed',
  'identity-unknown',
  'path-changed',
  'persist-failed',
  'wrong-account',
  'invalid-request',
  'not-bound',
  'busy',
  'unreadable-answer',
] as const;

export type CloudFolderSafetyRefusalReason = (typeof CLOUD_FOLDER_SAFETY_REFUSAL_REASONS)[number];

export type CloudFolderSafetyCommandResult =
  | { readonly ok: true; readonly status: CloudFolderSafety }
  | {
      readonly ok: false;
      readonly reason: CloudFolderSafetyRefusalReason;
      readonly message: string;
      readonly status: CloudFolderSafety | null;
    };

export interface CloudFolderSafetyExpectation {
  readonly bindingId: string;
  readonly generation: number;
}

export type CloudFolderRetiredCause = 'turned-off' | 'changed-folder' | 'removed';

export type CloudFolderRetiredRecovery =
  | 'not-attempted'
  | 'not-implemented'
  | 'pending'
  | 'settled'
  | 'access-required'
  | 'failed';

export interface CloudFolderRetired {
  readonly projectUrl: string;
  readonly folder: string;
  readonly cause: CloudFolderRetiredCause;
  readonly retiredAt: number;
  readonly sync: 'off';
  readonly recovery: CloudFolderRetiredRecovery;
}

export type CloudFolderGitHead =
  | { readonly kind: 'branch'; readonly ref: string; readonly resolved: boolean }
  | { readonly kind: 'detached' }
  | { readonly kind: 'unreadable'; readonly reason: string; readonly detail: string | null };

export interface CloudFolderGitRepository {
  readonly coverageRoot: string;
  readonly relation: 'enclosing' | 'root' | 'child';
  readonly layout: 'main' | 'linked-worktree';
  readonly worktreeRoot: string;
  readonly head: CloudFolderGitHead;
  readonly suggestedRef: string | null;
  readonly chosenRef: string | null;
  readonly selectableRefs: readonly string[];
  readonly omittedRefs: number;
}

export type CloudFolderGitBlocker =
  | { readonly kind: 'detached'; readonly coverageRoot: string }
  | {
      readonly kind: 'submodule';
      readonly path: string;
      readonly containsRoot: boolean;
      readonly state: string;
    }
  | {
      readonly kind: 'unverified';
      readonly cause: string;
      readonly coverageRoot: string | null;
      readonly path: string | null;
    };

export interface CloudFolderBranchProposal {
  readonly confirmable: boolean;
  readonly repositories: readonly CloudFolderGitRepository[];
  readonly blockers: readonly CloudFolderGitBlocker[];
}

export type CloudFolderGitEligibilityState =
  | 'eligible'
  | 'selection-required'
  | 'branch-mismatch'
  | 'detached'
  | 'established-ref-missing'
  | 'repository-unavailable'
  | 'unverified'
  | 'submodule-unsupported';

export interface CloudFolderGitAssociationEligibility {
  readonly coverageRoot: string | null;
  readonly state: CloudFolderGitEligibilityState;
  readonly expectedRef: string | null;
  readonly actualRef: string | null;
  readonly cause: string | null;
  readonly path: string | null;
}

export interface CloudFolderGitCoverage extends CloudFolderBranchProposal {
  readonly coverageRevision: string;
  readonly policyRevision: number;
  readonly policyState: 'none' | 'confirmed' | 'unreadable';
  readonly eligibility: 'eligible' | 'held' | 'unknown';
  readonly associations: readonly CloudFolderGitAssociationEligibility[];
}

export type CloudFolderGitRefusalReason =
  | CloudFolderSafetyRefusalReason
  | 'root-unavailable'
  | 'coverage-changed'
  | 'selection-rejected';

export type CloudFolderGitCoverageResult =
  | {
      readonly ok: true;
      readonly status: CloudFolderSafety;
      readonly coverage: CloudFolderGitCoverage;
    }
  | {
      readonly ok: false;
      readonly reason: CloudFolderGitRefusalReason;
      readonly message: string;
      readonly status: CloudFolderSafety | null;
    };

export interface CloudFolderBranchSelection {
  readonly coverageRoot: string;
  readonly branchRef: string;
}

export interface CloudFolderConfirmBranchesRequest extends CloudFolderSafetyExpectation {
  readonly coverageRevision: string;
  readonly selections: readonly CloudFolderBranchSelection[];
}

export type CloudFolderBranchProblemKind =
  | 'blocked'
  | 'missing-selection'
  | 'unknown-coverage'
  | 'duplicate-selection'
  | 'invalid-ref'
  | 'ref-not-found';

export interface CloudFolderBranchProblem {
  readonly kind: CloudFolderBranchProblemKind;
  readonly coverageRoot: string | null;
  readonly branchRef: string | null;
}

export type CloudFolderConfirmBranchesResult =
  | { readonly ok: true; readonly status: CloudFolderSafety; readonly policyRevision: number }
  | {
      readonly ok: false;
      readonly reason: CloudFolderGitRefusalReason;
      readonly message: string;
      readonly status: CloudFolderSafety | null;
      readonly problems: readonly CloudFolderBranchProblem[];
      readonly coverageRevision: string | null;
    };

export interface CloudFolderBranchRequest {
  readonly requestId: string;
  readonly projectUrl: string;
  readonly projectName: string;
  readonly folder: string;
  readonly proposal: CloudFolderBranchProposal;
}

export interface CloudFolderBranchAnswer {
  readonly requestId: string;
  readonly selections: readonly CloudFolderBranchSelection[] | null;
}

export interface CloudFolderConflictContent {
  readonly stagedChoice?: CloudFolderStagedChoice | null;
  readonly docName: string;
  readonly relPath: string;
  readonly base: string;
  readonly ours: string;
  readonly theirs: string;
  readonly reason: string;
  readonly shape: CloudFolderConflictShape;
  readonly revision: string;
}

export type CloudFolderResolution =
  | { readonly strategy: 'mine' | 'cloud' | 'both' }
  | { readonly strategy: 'content'; readonly content: string }
  | { readonly strategy: 'file' };

export type CloudFolderConflictStrategy = Exclude<CloudFolderResolution['strategy'], 'file'>;

export const CLOUD_FOLDER_REVIEW_REFUSAL_REASONS = [
  'stopping',
  'wrong-binding',
  'stale',
  'no-review',
  'review-mismatch',
  'review-stale',
  'settling',
  'not-zero-change',
  'root-unavailable',
  'upgrade-required',
  'too-large',
  'interrupted',
  'invalid-cursor',
  'stale-cursor',
  'persist-failed',
  'failed',
  'invalid-request',
  'not-bound',
  'busy',
  'unreadable-answer',
] as const;

export type CloudFolderReviewRefusalReason = (typeof CLOUD_FOLDER_REVIEW_REFUSAL_REASONS)[number];

export const CLOUD_FOLDER_REVIEW_STALE_CODES = [
  'binding-changed',
  'generation-changed',
  'coverage-changed',
  'detector-changed',
  'root-changed',
  'root-unavailable',
  'cloud-version-changed',
  'cloud-item-missing',
  'cloud-path-occupied',
  'cloud-unobserved',
  'local-changed',
  'local-path-refused',
  'local-unreadable',
  'unsupported-attachment',
  'local-unobserved',
  'new-candidate',
  'candidate-removed',
  'staged-choice-changed',
  'dependencies-incomplete',
] as const;

export type CloudFolderReviewStaleCode = (typeof CLOUD_FOLDER_REVIEW_STALE_CODES)[number];

export type CloudFolderReviewStaleRemedy = 'refresh' | 'repair-files' | 'resolve-dependencies';

const REVIEW_STALE_REMEDY = {
  'binding-changed': 'refresh',
  'generation-changed': 'refresh',
  'coverage-changed': 'refresh',
  'detector-changed': 'refresh',
  'root-changed': 'refresh',
  'root-unavailable': 'refresh',
  'cloud-version-changed': 'refresh',
  'cloud-item-missing': 'refresh',
  'cloud-path-occupied': 'refresh',
  'cloud-unobserved': 'refresh',
  'local-changed': 'refresh',
  'local-path-refused': 'repair-files',
  'local-unreadable': 'repair-files',
  'unsupported-attachment': 'repair-files',
  'local-unobserved': 'refresh',
  'new-candidate': 'refresh',
  'candidate-removed': 'refresh',
  'staged-choice-changed': 'refresh',
  'dependencies-incomplete': 'resolve-dependencies',
} as const satisfies Readonly<Record<CloudFolderReviewStaleCode, CloudFolderReviewStaleRemedy>>;

export function isCloudFolderReviewStaleCode(value: unknown): value is CloudFolderReviewStaleCode {
  return (
    typeof value === 'string' && CLOUD_FOLDER_REVIEW_STALE_CODES.some((code) => code === value)
  );
}

export function cloudFolderReviewStaleNeedsFileRepair(code: CloudFolderReviewStaleCode): boolean {
  return cloudFolderReviewStaleRemedy(code) === 'repair-files';
}

export function cloudFolderReviewStaleRemedy(
  code: CloudFolderReviewStaleCode,
): CloudFolderReviewStaleRemedy {
  return REVIEW_STALE_REMEDY[code];
}

const REVIEW_STALE_BLOCKS_REJECT = {
  'binding-changed': true,
  'generation-changed': true,
  'coverage-changed': true,
  'detector-changed': true,
  'root-changed': true,
  'root-unavailable': true,
  'cloud-version-changed': false,
  'cloud-item-missing': false,
  'cloud-path-occupied': false,
  'cloud-unobserved': false,
  'local-changed': true,
  'local-path-refused': true,
  'local-unreadable': false,
  'unsupported-attachment': false,
  'local-unobserved': true,
  'new-candidate': false,
  'candidate-removed': false,
  'staged-choice-changed': true,
  'dependencies-incomplete': false,
} as const satisfies Readonly<Record<CloudFolderReviewStaleCode, boolean>>;

export function cloudFolderReviewStaleBlocksReject(code: CloudFolderReviewStaleCode): boolean {
  return REVIEW_STALE_BLOCKS_REJECT[code];
}

export const CLOUD_FOLDER_REVIEW_FAILURE_CODES = [
  'local-unreadable',
  'folder-unavailable',
  'check-failed',
  'cloud-retryable',
  'cloud-unavailable',
  'cloud-access-refused',
  'client-update-required',
  'binding-refused',
  'cloud-incompatible',
  'cloud-refused',
  'registration-pending',
  'authentication-required',
  'admission-changed',
  'held',
  'unsupported-local-choice',
  'registration-incompatible',
  'registration-refused',
  'start-failed',
] as const;

export type CloudFolderReviewFailureCode = (typeof CLOUD_FOLDER_REVIEW_FAILURE_CODES)[number];

export function isCloudFolderReviewFailureCode(
  value: unknown,
): value is CloudFolderReviewFailureCode {
  return (
    typeof value === 'string' && CLOUD_FOLDER_REVIEW_FAILURE_CODES.some((code) => code === value)
  );
}

export const CLOUD_FOLDER_REVIEW_DEPENDENCY_GAP_REASONS = [
  'too-large',
  'busy',
  'missing',
  'unsupported',
  'unanswered',
  'renamed-document-also-edited',
  'linking-document-also-changed',
  'unknown',
] as const;

export type CloudFolderReviewDependencyGapReason =
  (typeof CLOUD_FOLDER_REVIEW_DEPENDENCY_GAP_REASONS)[number];

export function isCloudFolderReviewDependencyGapReason(
  value: unknown,
): value is CloudFolderReviewDependencyGapReason {
  return (
    typeof value === 'string' &&
    CLOUD_FOLDER_REVIEW_DEPENDENCY_GAP_REASONS.some((reason) => reason === value)
  );
}

type SnapshotDependency = Awaited<
  ReturnType<PublicApiClient['brains']['folderSync']['bindings']['snapshot']['get']>
>['dependencies'][number];
type SnapshotGapReason = Extract<SnapshotDependency, { status: 'incomplete' }>['reason'];

const SNAPSHOT_DEPENDENCY_GAP_REASON = {
  too_large: 'too-large',
  busy: 'busy',
  missing: 'missing',
  unsupported: 'unsupported',
} as const satisfies Readonly<Record<SnapshotGapReason, CloudFolderReviewDependencyGapReason>>;

export function normalizeCloudFolderReviewDependencyGapReason(
  value: unknown,
): CloudFolderReviewDependencyGapReason {
  const wire = Object.entries(SNAPSHOT_DEPENDENCY_GAP_REASON).find(([reason]) => reason === value);
  return wire?.[1] ?? (isCloudFolderReviewDependencyGapReason(value) ? value : 'unknown');
}

export type CloudFolderReviewDependencyRemedy = 'refresh' | 'repair-then-refresh' | 'repair';

const REVIEW_DEPENDENCY_REMEDY = {
  'too-large': 'repair',
  busy: 'refresh',
  missing: 'repair',
  unsupported: 'repair',
  unanswered: 'refresh',
  'renamed-document-also-edited': 'repair-then-refresh',
  'linking-document-also-changed': 'repair-then-refresh',
  unknown: 'repair',
} as const satisfies Readonly<
  Record<CloudFolderReviewDependencyGapReason, CloudFolderReviewDependencyRemedy>
>;

export function cloudFolderReviewDependencyRemedy(
  reason: CloudFolderReviewDependencyGapReason,
): CloudFolderReviewDependencyRemedy {
  return REVIEW_DEPENDENCY_REMEDY[reason];
}

export interface CloudFolderReviewStaleReason {
  readonly dependency?: {
    readonly path: string;
    readonly reason: CloudFolderReviewDependencyGapReason;
  };
  readonly code: CloudFolderReviewStaleCode;
  readonly subject: string | null;
}

export interface CloudFolderReviewSummary {
  readonly reviewId: string;
  readonly revision: string;
  readonly sequence: number;
  readonly createdAtMs: number;
  readonly detectorVersion: number;
  readonly counts: CloudFolderReviewCounts;
  readonly zeroChange: boolean;
  readonly dependenciesPending: boolean;
  readonly keptPausedAtMs: number | null;
  readonly stale: boolean | null;
}

export const CLOUD_FOLDER_REVIEW_UNCHECKED_WHY = [
  'settling',
  'root-unavailable',
  'no-snapshot',
  'check-failed',
] as const;

export type CloudFolderReviewUncheckedWhy = (typeof CLOUD_FOLDER_REVIEW_UNCHECKED_WHY)[number];

export type CloudFolderReviewFreshness =
  | {
      readonly checked: true;
      readonly stale: boolean;
      readonly reasons: readonly CloudFolderReviewStaleReason[];
    }
  | {
      readonly checked: false;
      readonly why: CloudFolderReviewUncheckedWhy;
      readonly failureCode?: CloudFolderReviewFailureCode;
    };

export interface CloudFolderReviewRefusal {
  readonly ok: false;
  readonly reason: CloudFolderReviewRefusalReason;
  readonly message: string;
  readonly failureCode?: CloudFolderReviewFailureCode;
  readonly status: CloudFolderSafety | null;
  readonly review: CloudFolderReviewSummary | null;
  readonly staleReasons: readonly CloudFolderReviewStaleReason[];
  readonly missingVariants: readonly string[];
}

export type CloudFolderReviewResult<T extends object = object> =
  | ({
      readonly ok: true;
      readonly status: CloudFolderSafety;
      readonly review: CloudFolderReviewSummary | null;
    } & T)
  | CloudFolderReviewRefusal;

export interface CloudFolderReviewHistoryEntry {
  readonly revision: string;
  readonly sequence: number;
}

export type CloudFolderReviewStatusResult = CloudFolderReviewResult<{
  readonly freshness: CloudFolderReviewFreshness | null;
  readonly settling: CloudFolderSettling | null;
  readonly history: readonly CloudFolderReviewHistoryEntry[];
}>;

export type CloudFolderReviewLane = 'document' | 'asset';

export type CloudFolderLocalPresence =
  | { readonly kind: 'present'; readonly digest: string }
  | { readonly kind: 'absent' };

export type CloudFolderCloudGuard =
  | { readonly kind: 'version'; readonly itemId: string; readonly version: string }
  | { readonly kind: 'absent'; readonly path: string };

export interface CloudFolderReviewOperation {
  readonly operationId: string;
  readonly kind: 'create' | 'update' | 'rename' | 'delete';
  readonly lane: CloudFolderReviewLane;
  readonly itemId: string | null;
  readonly sourcePath: string | null;
  readonly destinationPath: string | null;
  readonly localPresence: CloudFolderLocalPresence | null;
  readonly intendedDigest: string | null;
  readonly expectedCloud: readonly CloudFolderCloudGuard[];
  readonly dependsOn: readonly string[];
  readonly derived: boolean;
  readonly outsideBinding: boolean;
  readonly conflictId: string | null;
  readonly cloudPath?: string;
}

export interface CloudFolderReviewStagedChoice {
  readonly conflictId: string;
  readonly path: string;
  readonly local: CloudFolderLocalPresence;
  readonly cloud: CloudFolderCloudGuard;
  readonly strategy: CloudFolderConflictStrategy;
  readonly manualDigest: string | null;
}

export interface CloudFolderReviewLocalEffect {
  readonly effectId: string;
  readonly kind: 'restore' | 'replace' | 'rename' | 'delete';
  readonly conflictId: string | null;
  readonly path: string;
  readonly fromPath: string | null;
  readonly expectedLocal: CloudFolderLocalPresence;
  readonly landDigest: string | null;
  readonly cloudSource: CloudFolderCloudGuard | null;
  readonly dependsOn: readonly string[];
}

export type CloudFolderReviewEntry =
  | { readonly kind: 'operation'; readonly value: CloudFolderReviewOperation }
  | { readonly kind: 'staged-choice'; readonly value: CloudFolderReviewStagedChoice }
  | { readonly kind: 'local-effect'; readonly value: CloudFolderReviewLocalEffect };

export interface CloudFolderReviewPage {
  readonly reviewId: string;
  readonly revision: string;
  readonly sequence: number;
  readonly counts: CloudFolderReviewCounts;
  readonly totals: {
    readonly operations: number;
    readonly stagedChoices: number;
    readonly localEffects: number;
  };
  readonly start: number;
  readonly entries: readonly CloudFolderReviewEntry[];
  readonly next: string | null;
  readonly complete: boolean;
}

export type CloudFolderReviewPageResult = CloudFolderReviewResult<{
  readonly page: CloudFolderReviewPage;
}>;

export type CloudFolderReviewKeepPausedResult = CloudFolderReviewResult<{
  readonly keptPausedAtMs: number;
}>;

export interface CloudFolderReviewRevisionExpectation extends CloudFolderSafetyExpectation {
  readonly reviewId: string;
  readonly revision: string;
}

export interface CloudFolderReviewPageRequest extends CloudFolderSafetyExpectation {
  readonly revision?: string;
  readonly cursor?: string | null;
}

export interface CloudFolderReviewItemRequest extends CloudFolderReviewRevisionExpectation {
  readonly itemKey: string;
}

export type CloudFolderReviewItemSide =
  | { readonly kind: 'document'; readonly text: string }
  | {
      readonly kind: 'asset';
      readonly digest: string;
      readonly byteLength: number;
      readonly contentType: string | null;
    }
  | { readonly kind: 'absent' }
  | { readonly kind: 'too-large'; readonly byteLength: number }
  | { readonly kind: 'unavailable'; readonly reason: string };

export const CLOUD_FOLDER_REVIEW_ITEM_REFUSAL_REASONS = [
  'stale-review',
  'not-found',
  'stopping',
  'wrong-binding',
  'stale',
  'invalid-request',
  'not-bound',
  'busy',
  'unreadable-answer',
] as const;

export type CloudFolderReviewItemRefusalReason =
  (typeof CLOUD_FOLDER_REVIEW_ITEM_REFUSAL_REASONS)[number];

export type CloudFolderReviewItemContentResult =
  | {
      readonly ok: true;
      readonly local: CloudFolderReviewItemSide;
      readonly cloud: CloudFolderReviewItemSide;
    }
  | {
      readonly ok: false;
      readonly reason: CloudFolderReviewItemRefusalReason;
      readonly message: string;
    };

export interface CloudFolderStageChoiceRequest extends CloudFolderSafetyExpectation {
  readonly conflictId: string;
  readonly conflictRevision: string;
  readonly strategy: CloudFolderConflictStrategy;
  readonly manualContent?: string;
}

export interface CloudFolderUnstageChoiceRequest extends CloudFolderSafetyExpectation {
  readonly conflictId: string;
}

export interface CloudFolderStagedChoice {
  readonly conflictId: string;
  readonly strategy: CloudFolderConflictStrategy;
  readonly stagedAtMs: number;
}

export const CLOUD_FOLDER_STAGE_REFUSAL_REASONS = [
  'stale',
  'wrong-binding',
  'conflict-changed',
  'local-unavailable',
  'not-found',
  'not-held',
  'stopping',
  'persist-failed',
  'invalid-request',
  'not-bound',
  'busy',
  'unreadable-answer',
] as const;

export type CloudFolderStageRefusalReason = (typeof CLOUD_FOLDER_STAGE_REFUSAL_REASONS)[number];

export type CloudFolderStageResult =
  | {
      readonly ok: true;
      readonly status: CloudFolderSafety;
      readonly staged: CloudFolderStagedChoice | null;
    }
  | {
      readonly ok: false;
      readonly reason: CloudFolderStageRefusalReason;
      readonly message: string;
      readonly status: CloudFolderSafety | null;
    };

export const CLOUD_FOLDER_UPLOAD_RECHECK_RESULTS = [
  'synced',
  'wait',
  'compare',
  'not-stopped',
] as const;

export type CloudFolderUploadRecheckResult = (typeof CLOUD_FOLDER_UPLOAD_RECHECK_RESULTS)[number];

export const CLOUD_FOLDER_COMMAND_FAILURE_REASONS = [
  'not-bound',
  'offline',
  'not-stuck',
  'stale',
  'busy',
  'path-refused',
  'held-stage-instead',
  'too-large',
  'error',
] as const;

export type CloudFolderCommandFailureReason = (typeof CLOUD_FOLDER_COMMAND_FAILURE_REASONS)[number];

const CLOUD_FOLDER_COMMAND_FAILURE_REASON_SET: ReadonlySet<string> = new Set(
  CLOUD_FOLDER_COMMAND_FAILURE_REASONS,
);

export function isCloudFolderCommandFailureReason(
  value: unknown,
): value is CloudFolderCommandFailureReason {
  return typeof value === 'string' && CLOUD_FOLDER_COMMAND_FAILURE_REASON_SET.has(value);
}

export type CloudFolderCommandResult =
  | { readonly ok: true }
  | {
      readonly ok: false;
      readonly reason: CloudFolderCommandFailureReason;
      readonly message: string;
      readonly limitBytes?: number;
    };

export type CloudFolderBindFailureReason =
  | 'cancelled'
  | 'non-empty'
  | 'inside-project'
  | 'locked'
  | 'cap'
  | 'already-bound'
  | 'unavailable'
  | 'branches-blocked'
  | 'branch-selection-stale'
  | 'not-original'
  | 'unsafe-location'
  | 'unsupported-project-filesystem'
  | 'not-started'
  | 'error';

export const CLOUD_FOLDER_UNSAFE_LOCATIONS = [
  'home-directory',
  'filesystem-root',
  'system-directory',
  'volume-root',
  'app-bundle',
  'trash',
  'settings-folder',
] as const;

export type CloudFolderUnsafeLocation = (typeof CLOUD_FOLDER_UNSAFE_LOCATIONS)[number];

const CLOUD_FOLDER_UNSAFE_LOCATION_SET: ReadonlySet<string> = new Set(
  CLOUD_FOLDER_UNSAFE_LOCATIONS,
);

export function isCloudFolderUnsafeLocation(value: unknown): value is CloudFolderUnsafeLocation {
  return typeof value === 'string' && CLOUD_FOLDER_UNSAFE_LOCATION_SET.has(value);
}

export interface CloudConvertInclude {
  readonly history: boolean;
  readonly comments: boolean;
  readonly attachments: boolean;
  readonly settings: boolean;
}

export type CloudConvertCategoryKey =
  | 'documents'
  | 'read-only-pages'
  | 'attachments'
  | 'comments'
  | 'history'
  | 'settings';

export interface CloudConvertCategory {
  readonly key: CloudConvertCategoryKey;
  readonly count: number;
  readonly examples?: readonly string[];
}

export type CloudConvertStaysLocalKind =
  | 'too-large-file'
  | 'unstorable-name'
  | 'secret-file'
  | 'ignored-document'
  | 'legacy-skill'
  | 'local-only-setting'
  | 'older-history'
  | 'oversized-history'
  | 'oversized-comments'
  | 'agent-conversations';

export interface CloudConvertPathSample {
  readonly count: number;
  readonly examples: readonly string[];
}

export interface CloudConvertFolderCount {
  readonly folder: string;
  readonly count: number;
}

interface CloudConvertStaysLocalFiles extends CloudConvertPathSample {
  readonly folders: readonly CloudConvertFolderCount[];
}

export type CloudConvertStaysLocalItem = CloudConvertStaysLocalFiles &
  (
    | { readonly kind: 'too-large-file'; readonly limitBytes: number }
    | { readonly kind: Exclude<CloudConvertStaysLocalKind, 'too-large-file'> }
  );

export const CLOUD_CONVERT_WAITING_CAUSES = [
  'file-changed',
  'outside-file',
  'left-at-old-name',
  'disk-change-not-applied',
  'not-utf8',
  'refused-name',
  'not-a-file',
  'symlink',
  'hard-link',
  'unportable-name',
  'file-unavailable',
  'write-interrupted',
  'unrecognized',
] as const;

export type CloudConvertWaitingCause = (typeof CLOUD_CONVERT_WAITING_CAUSES)[number];

const CLOUD_CONVERT_WAITING_CAUSE_SET: ReadonlySet<string> = new Set(CLOUD_CONVERT_WAITING_CAUSES);

function isCloudConvertWaitingCause(value: string): value is CloudConvertWaitingCause {
  return CLOUD_CONVERT_WAITING_CAUSE_SET.has(value);
}

export interface CloudConvertWaitingGroup {
  readonly cause: CloudConvertWaitingCause;
  readonly paths: readonly string[];
}

export type CloudConvertWaiting = readonly CloudConvertWaitingGroup[];

export function cloudConvertWaitingFileCount(waiting: CloudConvertWaiting): number {
  return waiting.reduce((count, group) => count + group.paths.length, 0);
}

function byCodeUnit(a: string, b: string): number {
  if (a === b) return 0;
  return a < b ? -1 : 1;
}

export function mergeCloudConvertWaiting(
  earlier: CloudConvertWaiting,
  later: CloudConvertWaiting,
): CloudConvertWaiting {
  const superseded = new Set(later.flatMap((group) => group.paths));
  const joined = new Map<CloudConvertWaitingCause, Set<string>>();
  const join = (cause: CloudConvertWaitingCause, paths: readonly string[]): void => {
    const existing = joined.get(cause);
    if (existing === undefined) {
      joined.set(cause, new Set(paths));
      return;
    }
    for (const path of paths) existing.add(path);
  };
  for (const group of earlier) {
    const kept = group.paths.filter((path) => !superseded.has(path));
    if (group.paths.length > 0 && kept.length === 0) continue;
    join(group.cause, kept);
  }
  for (const group of later) join(group.cause, group.paths);
  return [...joined]
    .map(([cause, paths]) => ({ cause, paths: [...paths].sort(byCodeUnit) }))
    .sort((a, b) => byCodeUnit(a.cause, b.cause));
}

const CARRIED_HOLD_DETAIL_PREFIX = 'waiting-before-move:';

export function carriedHoldDetail(cause: CloudConvertWaitingCause): string {
  return `${CARRIED_HOLD_DETAIL_PREFIX}${cause}`;
}

type CarriedHoldFacts = Pick<CloudFolderStuckDoc, 'reason' | 'detail'>;

function carriedHoldMarkedCause(doc: CarriedHoldFacts): string | null {
  if (doc.reason !== 'conflict' || doc.detail === null) return null;
  if (!doc.detail.startsWith(CARRIED_HOLD_DETAIL_PREFIX)) return null;
  return doc.detail.slice(CARRIED_HOLD_DETAIL_PREFIX.length);
}

export function isCarriedHold(doc: CarriedHoldFacts): boolean {
  return carriedHoldMarkedCause(doc) !== null;
}

export function carriedHoldCause(doc: CarriedHoldFacts): CloudConvertWaitingCause | null {
  const cause = carriedHoldMarkedCause(doc);
  return cause !== null && isCloudConvertWaitingCause(cause) ? cause : null;
}

export type CloudConvertBlockerReason =
  | 'name-collision'
  | 'history-without-file'
  | 'folder-already-synced'
  | 'folder-synced-by-other-app'
  | 'schema-mismatch';

export type CloudConvertListedBlockerReason = Exclude<
  CloudConvertBlockerReason,
  'folder-synced-by-other-app'
>;

export type CloudConvertOtherApp =
  | {
      readonly kind: 'command-line-tool';
      readonly command: string;
      readonly brainUrl: string;
      readonly stopCommand: string;
    }
  | {
      readonly kind: 'app';
      readonly name: string;
      readonly brainUrl: string;
      readonly stopCommand: string;
    };

export type CloudConvertBlocker =
  | { readonly reason: CloudConvertListedBlockerReason; readonly items: readonly string[] }
  | {
      readonly reason: 'folder-synced-by-other-app';
      readonly items: readonly string[];
      readonly otherApp: CloudConvertOtherApp;
    };

export interface CloudConvertWorkspace {
  readonly workspaceId: string;
  readonly name: string;
  readonly alias: string;
  readonly kind: 'personal' | 'team' | null;
  readonly canCreate: boolean;
  readonly readOnly: boolean;
  readonly brainLimit?: { readonly billing: CloudConvertPlanLimitBilling };
}

export type CloudConvertPreview =
  | {
      readonly ok: true;
      readonly projectName: string;
      readonly projectKind: 'folder' | 'app-only';
      readonly folder: string | null;
      readonly account: { readonly email: string | null; readonly origin: string };
      readonly workspaces: readonly CloudConvertWorkspace[];
      readonly pendingCreations?: readonly Pick<
        CloudConvertStartInput,
        'workspaceId' | 'name' | 'alias' | 'audience'
      >[];
      readonly moves: readonly CloudConvertCategory[];
      readonly staysLocal: readonly CloudConvertStaysLocalItem[];
      readonly blockers: readonly CloudConvertBlocker[];
      readonly waiting: CloudConvertWaiting;
      readonly privateCommentsFromOthers: number;
      readonly branches?: CloudFolderBranchProposal | null;
      readonly maxFileBytes: number;
    }
  | {
      readonly ok: false;
      readonly reason:
        | 'not-cloud-edition'
        | 'not-local-project'
        | 'sign-in-required'
        | 'sign-in-failed'
        | 'account-deactivated'
        | 'unavailable'
        | 'held-by-open'
        | 'journal-unreadable'
        | 'converting'
        | 'already-converted';
      readonly message?: string;
    };

export type CloudConvertStage =
  | 'preparing'
  | 'creating'
  | 'uploading'
  | 'checking'
  | 'connecting'
  | 'ready'
  | 'needs-attention'
  | 'stopped'
  | 'failed';

export type CloudConvertProblem =
  | 'brain-action-permission'
  | 'brain-action-superseded'
  | 'brain-action-stale'
  | 'create-conflict'
  | 'create-unconfirmed'
  | 'workspace-read-only'
  | 'plan-limit'
  | 'brain-attachment-limit'
  | 'workspace-unavailable'
  | 'permission-denied'
  | 'sign-in-required'
  | 'receipt-mismatch'
  | 'journal-unreadable'
  | 'schema-mismatch'
  | 'local-busy'
  | 'cloud-unavailable'
  | 'cloud-open-failed'
  | 'folder-sync-not-started'
  | 'network'
  | 'unexpected';

export type CloudConvertPlanLimitBilling =
  | { readonly access: 'manage'; readonly url: string }
  | { readonly access: 'none' }
  | { readonly access: 'unknown' };

export interface CloudConvertPlanLimit {
  readonly limit: string;
  readonly maximum: number;
  readonly billing: CloudConvertPlanLimitBilling;
}

export interface CloudConvertStatus {
  readonly attemptId: string;
  readonly stage: CloudConvertStage;
  readonly progress: { readonly done: number; readonly total: number } | null;
  readonly problem: CloudConvertProblem | null;
  readonly planLimit: CloudConvertPlanLimit | null;
  readonly message: string | null;
  readonly projectUrl: string | null;
  readonly canStop: boolean;
  readonly canResume: boolean;
  readonly waiting: CloudConvertWaiting;
}

export interface CloudConvertStartInput {
  readonly workspaceId: string;
  readonly name: string;
  readonly alias: string;
  readonly audience: BrainAudience;
  readonly include: CloudConvertInclude;
  readonly branches?: readonly CloudFolderBranchSelection[];
  readonly maxFileBytes: number;
}

export interface CloudConvertAliasPreviewInput {
  readonly workspaceId: string;
  readonly name: string;
}

export type CloudConvertAliasPreviewResult =
  | { readonly ok: true; readonly alias: string }
  | {
      readonly ok: false;
      readonly reason: 'sign-in-required' | 'unavailable' | 'forbidden' | 'failed';
    };

export type CloudConvertStartResult =
  | { readonly ok: true; readonly attemptId: string }
  | {
      readonly ok: false;
      readonly reason: 'blocked' | 'busy' | 'not-local-project' | 'sign-in-required' | 'invalid';
      readonly message?: string;
    };

export type CloudConvertReleaseResult =
  | { readonly ok: true; readonly folder: string | null }
  | { readonly ok: false; readonly reason: 'unavailable'; readonly message?: string };

export const CLOUD_FOLDER_BIND_ADVICE = [
  'choose-folder',
  'reconnect',
  'request-access',
  'project-missing',
  'update',
  'retry',
] as const;

export type CloudFolderBindAdvice = (typeof CLOUD_FOLDER_BIND_ADVICE)[number];

const CLOUD_FOLDER_BIND_ADVICE_SET: ReadonlySet<string> = new Set(CLOUD_FOLDER_BIND_ADVICE);

export function isCloudFolderBindAdvice(value: unknown): value is CloudFolderBindAdvice {
  return typeof value === 'string' && CLOUD_FOLDER_BIND_ADVICE_SET.has(value);
}

export type CloudFolderSuggestion =
  | {
      readonly ok: true;
      readonly folder: string;
      readonly source: 'earlier' | 'remembered' | 'default';
      readonly unavailableLocation?: string;
    }
  | { readonly ok: false; readonly reason: 'unavailable' | 'sign-in' | 'lookup' };

export const CLOUD_FOLDER_POLICY_ROOT_FAILURE_REASONS = [
  'unreadable',
  'depth-limit',
  'invalid-root',
  'outside-project',
] as const;

export type CloudFolderPolicyRootFailureReason =
  (typeof CLOUD_FOLDER_POLICY_ROOT_FAILURE_REASONS)[number];

const CLOUD_FOLDER_POLICY_ROOT_FAILURE_REASON_SET: ReadonlySet<string> = new Set(
  CLOUD_FOLDER_POLICY_ROOT_FAILURE_REASONS,
);

export function isCloudFolderPolicyRootFailureReason(
  value: unknown,
): value is CloudFolderPolicyRootFailureReason {
  return typeof value === 'string' && CLOUD_FOLDER_POLICY_ROOT_FAILURE_REASON_SET.has(value);
}

export type CloudFolderBindResult =
  | { readonly ok: true; readonly folder: string }
  | ({
      readonly ok: false;
      readonly message: string;
      readonly advice?: CloudFolderBindAdvice;
      readonly policyRootFailure?: CloudFolderPolicyRootFailureReason;
    } & (
      | { readonly reason: 'cancelled'; readonly folder?: never; readonly unsafeLocation?: never }
      | {
          readonly reason: 'unsafe-location';
          readonly unsafeLocation: CloudFolderUnsafeLocation;
          readonly folder?: string;
        }
      | {
          readonly reason: 'unsupported-project-filesystem';
          readonly folder: string;
          readonly unsafeLocation?: never;
        }
      | {
          readonly reason: 'not-started';
          readonly folder: string;
          readonly unsafeLocation?: never;
        }
      | {
          readonly reason: Exclude<
            CloudFolderBindFailureReason,
            'cancelled' | 'unsafe-location' | 'unsupported-project-filesystem' | 'not-started'
          >;
          readonly folder?: string;
          readonly unsafeLocation?: never;
        }
    ));

export type CloudFolderLinkedResult = Extract<
  CloudFolderBindResult,
  { readonly ok: true } | { readonly reason: 'not-started' }
>;

export function cloudFolderLinked(
  result: CloudFolderBindResult,
): result is CloudFolderLinkedResult {
  return result.ok || result.reason === 'not-started';
}

export const TRASH_ITEM_REFUSAL_REASONS = [
  'not-found',
  'path-escape',
  'permission-denied',
  'system-error',
] as const;

export type TrashItemRefusalReason = (typeof TRASH_ITEM_REFUSAL_REASONS)[number];

export const CLOUD_FOLDER_UNBIND_REASONS = ['signed-out', 'stop-refused', 'error'] as const;

export type CloudFolderUnbindResult =
  | { readonly ok: true }
  | {
      readonly ok: false;
      readonly reason: (typeof CLOUD_FOLDER_UNBIND_REASONS)[number];
      readonly message: string;
    };

export const CLOUD_FOLDER_REMOVE_REASONS = [
  'signed-out',
  'not-bound',
  'busy',
  'folder-changed',
  'folder-missing',
  'stop-refused',
  'trash-refused',
  'moved-not-turned-off',
  'error',
] as const;

export type CloudFolderRemoveResult =
  | { readonly ok: true }
  | {
      readonly ok: false;
      readonly reason: (typeof CLOUD_FOLDER_REMOVE_REASONS)[number];
      readonly message: string;
    };

export type CloudFolderOpenResult =
  | { readonly ok: true }
  | { readonly ok: false; readonly reason: 'not-bound' | 'folder-missing' | 'error' };

export const CLOUD_ASSET_WRITE_REFUSALS = [
  'not-cloud-window',
  'invalid-request',
  'staging-unavailable',
  'folder-missing',
  'unreadable',
  'too-large',
  'unsupported-file',
  'name-refused',
  'path-escape',
  'disk',
  'not-bound',
] as const;

export type CloudAssetWriteRefusal = (typeof CLOUD_ASSET_WRITE_REFUSALS)[number];

export const CLOUD_ASSET_WRITE_LINKED_PATHS_MAX = 2_000;

export const CLOUD_ASSET_WRITE_LINKED_PATH_MAX_LENGTH = 1_024;

export const CLOUD_ASSET_WRITE_PAGE_ID_MAX_LENGTH = 256;

export const CLOUD_ASSET_WRITE_LISTED_ASSETS_MAX = 10_000;

export interface CloudAssetWriteListedAsset {
  readonly path: string;
  readonly sha256?: string;
}

export type CloudAssetWriteIntake = Extract<UploadIntake, 'clipboard_paste'>;

export type CloudAssetWriteNameReason =
  | AssetPathRefusalReason
  | 'invalid-name'
  | UploadPathRefusalReason;

export interface CloudAssetWriteTarget {
  readonly projectUrl: string;
  readonly parentDocName: string;
  readonly linksPage: boolean;
  readonly intake?: CloudAssetWriteIntake;
  readonly pageId?: string;
  readonly placement?: UploadPlacement;
  readonly folder?: string;
  readonly linkedAssetPaths?: readonly string[];
  readonly listedAssets?: readonly CloudAssetWriteListedAsset[];
  readonly uploadLimits: UploadLimits;
  readonly attachmentFolder?: SettingReading<BrainSettingValue<'content.attachmentFolderPath'>>;
}

const LISTED_FILE_KINDS: ReadonlySet<unknown> = new Set(['asset', 'file']);

const SHA256_HEX = /^[0-9a-f]{64}$/;

export function isCloudAssetWritePath(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    value !== '' &&
    value.length <= CLOUD_ASSET_WRITE_LINKED_PATH_MAX_LENGTH &&
    !value.includes('\0')
  );
}

export function isSha256Hex(value: unknown): value is string {
  return typeof value === 'string' && SHA256_HEX.test(value);
}

export function listedCloudAssets(
  rows: readonly Readonly<Record<string, unknown>>[],
): CloudAssetWriteListedAsset[] {
  const listed: CloudAssetWriteListedAsset[] = [];
  for (const row of rows) {
    if (listed.length >= CLOUD_ASSET_WRITE_LISTED_ASSETS_MAX) break;
    if (!LISTED_FILE_KINDS.has(row.kind) || !isCloudAssetWritePath(row.path)) continue;
    listed.push(
      row.state === undefined && isSha256Hex(row.sha256)
        ? { path: row.path, sha256: row.sha256 }
        : { path: row.path },
    );
  }
  return listed;
}

export type CloudAssetWriteResult =
  | {
      readonly ok: true;
      readonly path: string;
      readonly deduped: boolean;
      readonly page?: true;
    }
  | {
      readonly ok: false;
      readonly reason: Exclude<CloudAssetWriteRefusal, 'name-refused' | 'too-large'>;
    }
  | { readonly ok: false; readonly reason: 'too-large'; readonly maxSize: number }
  | {
      readonly ok: false;
      readonly reason: 'name-refused';
      readonly nameReason: CloudAssetWriteNameReason;
    }
  | {
      readonly ok: false;
      readonly reason: 'name-refused';
      readonly nameReason: 'case-clash';
      readonly clashesWith: string;
    };

export const CLOUD_ASSET_REVEAL_REFUSALS = [
  'not-cloud-window',
  'invalid-request',
  'not-bound',
  'folder-missing',
  'path-escape',
  'not-a-file',
  'not-found',
  'disk',
] as const;

export type CloudAssetRevealRefusal = (typeof CLOUD_ASSET_REVEAL_REFUSALS)[number];

export const CLOUD_ASSET_REMOVE_REFUSALS = [
  ...CLOUD_ASSET_REVEAL_REFUSALS,
  'not-an-asset',
  'not-pending',
  'not-a-drop',
] as const;

export type CloudAssetRemoveRefusal = (typeof CLOUD_ASSET_REMOVE_REFUSALS)[number];

export type CloudAssetRevealResult =
  | { readonly ok: true }
  | { readonly ok: false; readonly reason: CloudAssetRevealRefusal };

export type CloudAssetRemoveResult =
  | { readonly ok: true }
  | { readonly ok: false; readonly reason: CloudAssetRemoveRefusal };

export type CloudSyncedItem =
  | { readonly kind: 'document'; readonly docName: string }
  | { readonly kind: 'asset'; readonly relPath: string }
  | { readonly kind: 'folder'; readonly relPath: string }
  | { readonly kind: 'root' };

export type CloudSyncedFile = Extract<CloudSyncedItem, { readonly kind: 'document' | 'asset' }>;

export const CLOUD_SYNCED_REVEAL_REFUSALS = [
  'not-cloud-window',
  'invalid-request',
  'not-running',
  'not-bound',
  'not-in-folder',
  'folder-missing',
  'path-escape',
  'not-found',
  'disk',
  'busy',
  'error',
] as const;

export type CloudSyncedRevealRefusal = (typeof CLOUD_SYNCED_REVEAL_REFUSALS)[number];

export const CLOUD_SYNCED_OPEN_REFUSALS = [
  ...CLOUD_SYNCED_REVEAL_REFUSALS,
  'not-a-file',
  'extension-blocked',
] as const;

export type CloudSyncedOpenRefusal = (typeof CLOUD_SYNCED_OPEN_REFUSALS)[number];

export type CloudSyncedRevealResult =
  | { readonly ok: true }
  | { readonly ok: false; readonly reason: CloudSyncedRevealRefusal };

export type CloudSyncedOpenResult =
  | { readonly ok: true }
  | { readonly ok: false; readonly reason: CloudSyncedOpenRefusal };

export interface CloudLocalOnlyEntry {
  readonly name: string;
  readonly kind: 'file' | 'folder';
}

export type CloudLocalOnlyRefusal =
  | 'not-cloud-window'
  | 'not-bound'
  | 'folder-missing'
  | 'not-found'
  | 'path-escape'
  | 'invalid-request'
  | 'disk';

export type CloudLocalOnlyListResult =
  | {
      readonly ok: true;
      readonly entries: readonly CloudLocalOnlyEntry[];
      readonly nextCursor: string | null;
      readonly totalCount: number;
      readonly revision: number;
    }
  | { readonly ok: false; readonly reason: CloudLocalOnlyRefusal };

export interface CloudLocalOnlyListRequest {
  readonly path: string;
  readonly cursor?: string;
  readonly limit: number;
}

export type CloudLocalOnlyOpenResult =
  | { readonly ok: true; readonly outcome: 'opened' | 'revealed' }
  | { readonly ok: false; readonly reason: CloudLocalOnlyRefusal | 'not-a-file' };

export const CLOUD_ASSET_LINK_WAIT_MS = 1_500;

export const CLOUD_ASSET_LINK_LEASE_ACTIONS = ['take', 'release'] as const;

export type CloudAssetLinkLeaseAction = (typeof CLOUD_ASSET_LINK_LEASE_ACTIONS)[number];

export interface CloudAssetLinkLease {
  readonly projectUrl: string;
  readonly action: CloudAssetLinkLeaseAction;
  readonly relPath: string;
  readonly parentDocName: string;
}

export type CloudAssetLinkLeaseResult =
  | { readonly ok: true }
  | { readonly ok: false; readonly reason: 'not-cloud-window' | 'invalid-request' };

export type CloudAssetUploadPauseCause =
  | 'rate-limited'
  | 'storage-full'
  | 'storage-quota'
  | 'cloud-outdated';

export type CloudAssetFileStatus =
  | { readonly kind: 'settling' }
  | { readonly kind: 'waiting-for-connection' }
  | { readonly kind: 'pending-rename'; readonly from?: string }
  | { readonly kind: 'pending-delete' }
  | { readonly kind: 'retrying' }
  | { readonly kind: 'leg-paused'; readonly cause: CloudAssetUploadPauseCause }
  | {
      readonly kind: 'held';
      readonly reason: CloudFolderStuckReason;
      readonly cloudCopyKept?: true;
    };

export type CloudAssetRoot = 'staging' | 'folder';

export type CloudAssetStatusEntry =
  | {
      readonly kind: 'status';
      readonly relPath: string;
      readonly root: CloudAssetRoot;
      readonly status: CloudAssetFileStatus;
    }
  | {
      readonly kind: 'created';
      readonly relPath: string;
      readonly root: CloudAssetRoot;
      readonly reservedPath: string;
      readonly uploadId: string | null;
      readonly deduped: boolean;
    };

export const CLOUD_LOCAL_RENDER_SCHEME = 'ok-local-asset';

export interface CloudLocalRenderFile {
  readonly path: string;
  readonly root: CloudAssetRoot;
  readonly url: string;
}

export interface CloudLocalRender {
  readonly prefix: string;
  readonly files: readonly CloudLocalRenderFile[];
}

export type CloudAssetStatusEvent =
  | CloudAssetStatusEntry
  | { readonly kind: 'settled'; readonly relPath: string; readonly finalPath: string }
  | { readonly kind: 'removed'; readonly relPath: string };

export type CloudCloseTrigger = 'close' | 'quit' | 'navigate';

export type CloudCloseBlocked =
  | { readonly trigger: 'close' | 'quit' }
  | { readonly trigger: 'navigate'; readonly replayedBy: 'main' | 'page' };

export const CLOUD_CLOSE_DECISIONS = ['leave', 'stay'] as const;

export type CloudCloseDecision = (typeof CLOUD_CLOSE_DECISIONS)[number];

export type CloudCloseDecisionResult =
  | { readonly ok: true }
  | { readonly ok: false; readonly reason: 'invalid-request' | 'not-blocked' };

export type OkMenuAction =
  | 'new-doc'
  | 'new-folder'
  | 'new-project'
  | 'open-folder'
  | 'rename'
  | 'delete'
  | 'close-active-tab-or-window'
  | 'toggle-sidebar'
  | 'toggle-source'
  | 'version-history'
  | 'focus-search'
  | 'focus-command-palette'
  | 'navigate-back'
  | 'navigate-forward'
  | 'duplicate'
  | 'move-to-trash'
  | 'reveal-in-finder'
  | 'send-to-ai'
  | 'copy-full-path'
  | 'copy-relative-path'
  | 'toggle-show-hidden-files'
  | 'expand-all-tree'
  | 'collapse-all-tree'
  | 'toggle-doc-panel'
  | 'toggle-terminal'
  | 'move-terminal'
  | 'toggle-agent-panel'
  | 'new-terminal'
  | 'kill-terminal'
  | 'report-bug'
  | 'send-feedback'
  | 'undo'
  | 'redo';

export interface OkMenuActionOrigin {
  readonly launcherBorne: boolean;
}

export interface OkMenuActionDispatch {
  readonly action: OkMenuAction;
  readonly origin: OkMenuActionOrigin;
}

export type OkMenuActionBufferPolicy = 'never-buffer' | 'parity' | 'additive';

export const MAX_BUFFERED_MENU_ACTIONS = 32;

export const MENU_ACTION_BUFFER_POLICY: Readonly<Record<OkMenuAction, OkMenuActionBufferPolicy>> = {
  delete: 'never-buffer',
  'move-to-trash': 'never-buffer',
  'close-active-tab-or-window': 'never-buffer',
  'kill-terminal': 'never-buffer',
  undo: 'never-buffer',
  redo: 'never-buffer',

  'toggle-sidebar': 'parity',
  'toggle-source': 'parity',
  'toggle-doc-panel': 'parity',
  'toggle-terminal': 'parity',
  'toggle-agent-panel': 'parity',
  'toggle-show-hidden-files': 'parity',
  'move-terminal': 'parity',

  'new-doc': 'additive',
  'new-folder': 'additive',
  'new-project': 'additive',
  'open-folder': 'additive',
  rename: 'additive',
  'version-history': 'additive',
  'focus-search': 'additive',
  'focus-command-palette': 'additive',
  'navigate-back': 'additive',
  'navigate-forward': 'additive',
  duplicate: 'additive',
  'reveal-in-finder': 'additive',
  'send-to-ai': 'additive',
  'copy-full-path': 'additive',
  'copy-relative-path': 'additive',
  'expand-all-tree': 'additive',
  'collapse-all-tree': 'additive',
  'new-terminal': 'additive',
  'report-bug': 'additive',
  'send-feedback': 'additive',
};

export function bufferUndeliveredMenuAction(
  buffer: OkMenuActionDispatch[],
  dispatch: OkMenuActionDispatch,
): boolean {
  const policy = MENU_ACTION_BUFFER_POLICY[dispatch.action];
  if (policy === 'never-buffer') return false;
  if (policy === 'parity' && buffer.at(-1)?.action === dispatch.action) return true;
  if (buffer.length >= MAX_BUFFERED_MENU_ACTIONS) buffer.shift();
  buffer.push(dispatch);
  return true;
}

export type OkUnsubscribe = () => void;

export type OkBrainEntryPoint =
  | 'create-new'
  | 'create-new-nested-redirect'
  | 'pick-existing'
  | 'recents'
  | 'deep-link'
  | 'drag-drop';

export type OkCheckTargetExistsResult = 'exists' | 'missing' | 'unreadable';

export interface OkHeadBranchInfo {
  readonly currentBranch: string | null;
  readonly headSha: string | null;
  readonly detached: boolean;
}

export interface OkUpdateDownloadedInfo {
  readonly version: string | null;
}

export interface OkUpdateRelaunchingInfo {
  readonly version: string;
}

export interface OkUpdateFetchingLatestInfo {
  readonly version: string;
}

export type OkUpdateRelaunchBlockedReason = 'cloud-recovery-held' | 'cloud-drain-incomplete';

export type OkUpdateRelaunchResult =
  | { readonly ok: true; readonly status: 'installing' | 'not-pending' | 'manual' }
  | {
      readonly ok: false;
      readonly reason: OkUpdateRelaunchBlockedReason | 'settings-unreadable' | 'already-installing';
    };

export interface OkUpdateRelaunchFailedInfo {
  readonly version: string;
  readonly message?: string;
  readonly downloadUrl?: string;
  readonly dismissPending?: boolean;
  readonly reason?: 'no-longer-pending' | 'settings-unreadable' | OkUpdateRelaunchBlockedReason;
}

export interface OkWhatsNewInfo {
  readonly version: string;
  readonly releaseUrl: string;
}

export interface OkUpdateStuckHintInfo {
  readonly downloadUrl: string;
}

export interface OkUpdateManualCheckInfo {
  readonly phase: 'started' | 'settled';
}

export interface OkAboutInfo {
  readonly productName: string;
  readonly version: string;
  readonly releasesUrl: string;
  readonly releaseNotesUrl: string;
  readonly updateChecks: 'available' | 'unavailable' | 'not-applicable';
}

export type OkThemeSource = 'system' | 'light' | 'dark';

export interface OkChromeColors {
  bg: string;
  symbol: string;
}

export interface OkStateSnapshot {
  readonly schemaIncompatibility: {
    readonly currentBuild: string;
    readonly persistedSchemaVersion: number;
    readonly maxSupported: number;
  } | null;
  readonly about?: OkAboutInfo;
}

export type OkMcpWiringEditorId = EditorId;

export interface OkMcpWiringShowPayload {
  readonly showIconAndStartAtLoginOffered?: boolean;
  readonly origin: 'first-run' | 'reconfigure';
  readonly detectedEditors: readonly {
    readonly id: OkMcpWiringEditorId;
    readonly label: string;
    readonly detected: boolean;
    readonly willReplace: boolean;
    readonly configPath: string | null;
    readonly entryLocator: string;
  }[];
  readonly pathInstall: {
    readonly shellDetected: boolean;
    readonly rcFilesToTouch: readonly string[];
    readonly commandName?: string;
    readonly alreadyInstalled: boolean;
  };
  readonly globalSkills: readonly {
    readonly id: string;
    readonly name: string;
    readonly paths: readonly string[];
  }[];
}

export interface OkMcpWiringConfirmRequest {
  readonly editorIds: readonly OkMcpWiringEditorId[];
  readonly pathInstall?: boolean;
  readonly skills?: readonly string[];
  readonly showIconAndStartAtLogin?: true;
}

export type OkMcpWiringResult =
  | {
      ok: true;
      showIconAndStartAtLoginNotApplied?: 'icon' | 'start-at-login' | 'start-at-login-held';
    }
  | { ok: false; error: string };

export type OkIntegrationsEditorState = 'installed' | 'not-installed' | 'foreign' | 'unmanageable';

export interface OkIntegrationsStatus {
  readonly available: boolean;
  readonly editors: readonly {
    readonly id: OkMcpWiringEditorId;
    readonly label: string;
    readonly detected: boolean;
    readonly state: OkIntegrationsEditorState;
    readonly configPath: string | null;
    readonly entryLocator: string;
  }[];
  readonly path: {
    readonly shellDetected: boolean;
    readonly rcFilesToTouch: readonly string[];
    readonly commandName?: string;
    readonly needsFix?: true;
  } & (
    | { readonly state: 'installed' | 'not-installed' }
    | { readonly state: 'pending'; readonly pendingRcFiles: readonly string[] }
    | { readonly state: 'outdated'; readonly outdatedRcFiles: readonly string[] }
  );
  readonly skills: readonly {
    readonly id: string;
    readonly name: string;
    readonly description: string;
    readonly installed: boolean;
    readonly onboarding: boolean;
    readonly paths: readonly string[];
    readonly size?: SkillCostTiers;
    readonly sourceDir: string;
    readonly resolvedHosts: readonly {
      readonly editor: string;
      readonly skillsRoot: string;
      readonly custom: boolean;
    }[];
  }[];
  readonly detectedEditorIds: readonly OkMcpWiringEditorId[];
}

export interface OkIntegrationsSetRequest {
  readonly component:
    | { readonly kind: 'editor'; readonly id: OkMcpWiringEditorId }
    | { readonly kind: 'path' }
    | { readonly kind: 'skill'; readonly id: string };
  readonly enabled: boolean;
}

export type OkIntegrationsSetResult =
  | { readonly ok: true; readonly status: OkIntegrationsStatus }
  | { readonly ok: false; readonly error: string; readonly status: OkIntegrationsStatus };

export interface OkBrainIntegrationsStatus {
  readonly available: boolean;
  readonly hasBrain: boolean;
  readonly brainDir: string | null;
  readonly editors: readonly {
    readonly id: OkMcpWiringEditorId;
    readonly label: string;
    readonly detected: boolean;
    readonly state: OkIntegrationsEditorState;
    readonly configPath: string;
    readonly entryLocator: string;
  }[];
}

export interface OkBrainIntegrationsSetRequest {
  readonly component: { readonly kind: 'editor'; readonly id: OkMcpWiringEditorId };
  readonly enabled: boolean;
}

export type OkBrainIntegrationsSetResult =
  | { readonly ok: true; readonly status: OkBrainIntegrationsStatus }
  | { readonly ok: false; readonly error: string; readonly status: OkBrainIntegrationsStatus };

export interface OkAgentIntegrationsIntent {
  readonly satisfierId: string;
  readonly desired: 'present' | 'absent';
}

export interface OkAgentIntegrationsApplyRequest {
  readonly intents: readonly OkAgentIntegrationsIntent[];
}

export type OkAgentIntegrationsApplyResult =
  | {
      readonly ok: true;
      readonly report: ApplyReport;
      readonly snapshot: HostSnapshot;
    }
  | {
      readonly ok: false;
      readonly error: string;
      readonly unavailable?: boolean;
      readonly devBuild?: boolean;
      readonly report: ApplyReport;
      readonly snapshot: HostSnapshot;
    };

export interface OkDocumentDeepLinkPayload {
  path: DocumentPath;
  kind: 'doc' | 'folder';
  anchor?: string;
  cloudProjectUrl?: string;
}

export interface OkThreadDeepLinkPayload {
  readonly kind: 'thread';
  readonly thread: string;
  readonly cloudProjectUrl?: string;
}

export interface OkAgentSessionDeepLinkPayload {
  readonly kind: 'agent-session';
  readonly agentSession: string;
  readonly cloudProjectUrl?: string;
}

export interface OkFolderSyncDeepLinkPayload {
  readonly kind: 'folder-sync';
  readonly cloudProjectUrl?: string;
}

export const FOLDER_SYNC_STATUS_LINK = { param: 'show', value: 'folder-sync' } as const;

export type OkDeepLinkPayload =
  | OkDocumentDeepLinkPayload
  | OkThreadDeepLinkPayload
  | OkAgentSessionDeepLinkPayload
  | OkFolderSyncDeepLinkPayload;

export type OkOnboardingToastPayload =
  | { readonly kind: 'ancestor-promote'; readonly ancestorPath: string }
  | { readonly kind: 'retired-env-vars'; readonly renames: readonly RetiredEnvVarRename[] };

export interface OkFindEnclosingBrainRootResult {
  readonly rootPath: string;
  readonly distance: number;
}
export type OkEditorActiveTargetSnapshot =
  | { readonly kind: 'doc'; readonly identifier: DocumentPath }
  | { readonly kind: 'folder'; readonly identifier: string }
  | { readonly kind: 'asset'; readonly identifier: string }
  | { readonly kind: null };

export interface OkEditorServerCapabilitiesSnapshot {
  readonly storeOwnsDocIdentity: boolean;
  readonly fileOps: FileOpsCapabilities;
  readonly canEdit?: boolean;
}

export interface OkEditorViewMenuStateSnapshot {
  readonly editorMenuEnabled: boolean;
  readonly showHiddenFiles: boolean;
  readonly canChangeShowHiddenFiles: boolean;
  readonly canExpandAll: boolean;
  readonly canCollapseAll: boolean;
  readonly sidebarVisible: boolean;
  readonly docPanelVisible?: boolean;
  readonly terminalVisible?: boolean;
  readonly terminalPlacement?: TerminalPlacement;
  readonly terminalLive?: boolean;
  readonly agentPanelVisible?: boolean;
  readonly canViewInSource?: boolean;
  readonly hasEditorSelection?: boolean;
}

export interface OkEditorWideVisibility {
  readonly terminalVisible?: boolean;
  readonly agentPanelVisible?: boolean;
}

type OkEditorDockVisibilityKey = keyof OkEditorWideVisibility;

type OkEditorOnlyPane<K extends OkEditorDockVisibilityKey> = { readonly [P in K]: boolean } & {
  readonly [P in Exclude<OkEditorDockVisibilityKey, K>]?: never;
};

type OkEditorDockVisibilityChange = {
  [K in OkEditorDockVisibilityKey]: OkEditorOnlyPane<K> & {
    readonly wideIntent: OkEditorOnlyPane<K>;
  };
}[OkEditorDockVisibilityKey];

export type OkEditorViewMenuStateChange = Partial<
  Omit<OkEditorViewMenuStateSnapshot, OkEditorDockVisibilityKey>
> &
  (
    | OkEditorDockVisibilityChange
    | ({ readonly [K in OkEditorDockVisibilityKey]?: never } & { readonly wideIntent?: never })
  );

export type OkMenuDispatchRole =
  | 'undo'
  | 'redo'
  | 'cut'
  | 'copy'
  | 'paste'
  | 'selectAll'
  | 'reload'
  | 'forceReload'
  | 'toggleDevTools'
  | 'resetZoom'
  | 'zoomIn'
  | 'zoomOut'
  | 'toggleFullScreen'
  | 'minimize'
  | 'close'
  | 'quit'
  | 'about';

export type OkMenuDispatchCommand =
  | 'new-window'
  | 'open-folder-dialog'
  | 'clear-recent-projects'
  | 'clear-recent-files'
  | 'open-settings'
  | 'check-for-updates'
  | 'reconfigure-mcp-wiring'
  | 'open-github'
  | 'open-docs'
  | 'open-discord'
  | 'toggle-simulate-offline'
  | 'new-terminal-window';

export type OkSettingsSection = NonNullable<Extract<WindowTarget, { kind: 'settings' }>['section']>;

export type OkMenuDispatchRequest =
  | { readonly kind: 'query' }
  | { readonly kind: 'menu-action'; readonly action: OkMenuAction }
  | { readonly kind: 'command'; readonly command: 'open-recent-file'; readonly path: string }
  | {
      readonly kind: 'command';
      readonly command: 'open-settings';
      readonly section?: OkSettingsSection;
    }
  | { readonly kind: 'command'; readonly command: Exclude<OkMenuDispatchCommand, 'open-settings'> }
  | { readonly kind: 'role'; readonly role: OkMenuDispatchRole }
  | { readonly kind: 'spelling-languages-query' }
  | OkDesktopNotificationDispatchRequest;

export type OkAgentSessionBannerState =
  | 'needs-input'
  | 'finished'
  | 'failed'
  | 'stopped-unanswered'
  | 'stopped-waiting';

export type OkDesktopNotificationContent =
  | {
      readonly kind: 'agent-session';
      readonly state: OkAgentSessionBannerState;
      readonly session: string;
    }
  | {
      readonly kind: 'agent-reply';
      readonly agentName: string | null;
      readonly title: string | null;
      readonly thread: string;
    };

export interface OkDesktopNotificationShowRequest {
  readonly subject: string;
  readonly content: OkDesktopNotificationContent;
}

export type OkDesktopNotificationDispatchRequest =
  | { readonly kind: 'notification-show'; readonly request: OkDesktopNotificationShowRequest }
  | { readonly kind: 'notification-withdraw'; readonly subject: string };

export type OkSpellingChange =
  | { readonly status: 'applied'; readonly enabled: boolean }
  | { readonly status: 'refused' | 'unconfirmed'; readonly message: string };

export interface OkSpellingLanguagesState {
  readonly available: readonly string[];
  readonly defaults: readonly string[];
}

export type OkSpellingLanguagesQueryResult =
  | {
      readonly kind: 'spelling-languages-query';
      readonly ok: true;
      readonly state: OkSpellingLanguagesState;
    }
  | {
      readonly kind: 'spelling-languages-query';
      readonly ok: false;
      readonly reason: 'engine-error';
    };

export type OkSpellingDispatchResult = OkSpellingLanguagesQueryResult;

export type OkMenuUiDispatchRequest = Exclude<
  OkMenuDispatchRequest,
  { readonly kind: OkSpellingDispatchResult['kind'] | OkDesktopNotificationDispatchRequest['kind'] }
>;

export interface OkMenuRendererSnapshot {
  readonly canChangeSpellCheck: boolean;
  readonly spellCheckEnabled: boolean;
  readonly showDevToolsMenu: boolean;
  readonly simulatedOffline?: boolean;
  readonly canCheckForUpdates: boolean;
  readonly canReconfigureMcpWiring: boolean;
  readonly canOpenTerminalWindow: boolean;
  readonly activeTarget: OkEditorActiveTargetSnapshot;
  readonly viewMenuState: OkEditorViewMenuStateSnapshot;
  readonly localFs?: boolean;
  readonly terminalCapable?: boolean;
  readonly recentFiles?: readonly { readonly path: string; readonly name: string }[];
}

export type OkMenuDispatchResult = OkMenuRendererSnapshot | OkSpellingDispatchResult | undefined;

export interface OkBugReportSendInput {
  zipPath: string;
  metadata: OkBugReportSendMetadata;
  includeScreenshot?: boolean;
  includeAttachments?: boolean;
  includeRecording?: boolean;
  traceparent?: string;
}

export interface OkBugReportAttachmentInput {
  contentType: OkImageAttachmentContentType;
  bytes: Uint8Array;
}

export interface OkAssetUploadRequest {
  contentType: OkImageAttachmentContentType;
  bytes: Uint8Array;
  filename: string;
}

export type OkAssetUploadResult =
  | { assetUrl: string }
  | { error: 'invalid-request' | 'unconfigured' | 'mint' | 'upload' };

export type SlidevPluginFailureReason = 'unsupported' | 'network' | 'verify' | 'internal';

export interface SlidevPluginSize {
  readonly downloadMB: number;
  readonly installedMB: number;
}

export interface SlidevPluginReport {
  readonly status: SlidevPluginStatus;
  readonly size: SlidevPluginSize;
}

export type SlidevPluginStatus =
  | { readonly state: 'absent' }
  | { readonly state: 'installing' }
  | { readonly state: 'ready' }
  | { readonly state: 'failed'; readonly reason: SlidevPluginFailureReason };

export interface OkSlidesPluginStatusResult extends SlidevPluginReport {
  readonly kind: 'plugin-status';
}

export type SlidevOpenFailureReason = 'invalid-path' | 'cancelled' | 'load-failed';

export type OkSlidesOpenResult =
  | { readonly kind: 'open'; readonly ok: true }
  | { readonly kind: 'open'; readonly ok: false; readonly reason: SlidevOpenFailureReason };

export interface OkServerRestartedInfo {
  readonly appRuntime: string;
}

export type OkServerRestartFailure =
  | { readonly ok: false; readonly reason: 'other' }
  | { readonly ok: false; readonly reason: 'still-stopping' }
  | { readonly ok: false; readonly reason: 'other-channel'; readonly holderChannel: string };

export type OkServerRestartOutcome = { readonly ok: true } | OkServerRestartFailure;

export type OkPtyCreateReason = 'no-project' | 'agent-folder-unavailable';

export type OkAssetOpenRefusalReason =
  | 'extension-blocked'
  | 'not-a-file'
  | 'path-escape'
  | 'not-found'
  | 'resolve-error';

export type OkAssetRevealRefusalReason = 'path-escape' | 'not-found' | 'resolve-error';

export type OkAssetRevealResult =
  | { readonly ok: true }
  | { readonly ok: false; readonly reason: OkAssetRevealRefusalReason };

export type OkAssetOpenAttempt =
  | { readonly ok: true }
  | {
      readonly ok: false;
      readonly reason: OkAssetOpenRefusalReason;
      readonly reveal?: 'dispatched' | OkAssetRevealRefusalReason;
    };

export type OkAssetOpenResult =
  | OkAssetOpenAttempt
  | { readonly ok: false; readonly reason: 'not-the-shown-brain'; readonly reveal?: undefined };

export interface OkAssetOpenOptions {
  readonly revealIfRefused: true;
  readonly server: string;
}

export type OkAssetMenuRendererAction = 'open-linked-file';

export type SavedFileSource =
  | { readonly host: 'device'; readonly address: string }
  | { readonly host: 'cloud'; readonly path: string; readonly version?: string };

export interface SaveFileRequest {
  readonly name: string;
  readonly source: SavedFileSource;
}

export type SaveFileResult =
  | { readonly status: 'saved' }
  | { readonly status: 'cancelled' }
  | { readonly status: 'failed' };

const ASSET_OPEN_REFUSAL_REVEALS_INSTEAD = {
  'extension-blocked': true,
  'not-a-file': true,
  'path-escape': false,
  'not-found': false,
  'resolve-error': false,
  'not-cloud-window': false,
  'invalid-request': false,
  'not-running': false,
  'not-bound': false,
  'not-in-folder': false,
  'folder-missing': false,
  disk: false,
  busy: false,
  error: false,
} as const satisfies Record<OkAssetOpenRefusalReason | CloudSyncedOpenRefusal, boolean>;

export type AssetOpenRevealInsteadReason = {
  [K in keyof typeof ASSET_OPEN_REFUSAL_REVEALS_INSTEAD]: (typeof ASSET_OPEN_REFUSAL_REVEALS_INSTEAD)[K] extends true
    ? K
    : never;
}[keyof typeof ASSET_OPEN_REFUSAL_REVEALS_INSTEAD];

export function assetOpenRefusalRevealsInstead(
  reason: OkAssetOpenRefusalReason | CloudSyncedOpenRefusal | 'not-the-shown-brain',
): reason is AssetOpenRevealInsteadReason {
  return reason !== 'not-the-shown-brain' &&
    Object.hasOwn(ASSET_OPEN_REFUSAL_REVEALS_INSTEAD, reason)
    ? ASSET_OPEN_REFUSAL_REVEALS_INSTEAD[reason]
    : false;
}

export function assertNeverPtyCreateReason(value: never): never {
  throw new Error(`unhandled pty create reason: ${String(value)}`);
}

export type OkPtyCreateResult =
  | { readonly ok: true; readonly ptyId: string; readonly folder: string | null }
  | { readonly ok: false; readonly reason: OkPtyCreateReason };

export interface OkPtyListEntry {
  readonly ptyId: string;
  readonly customLabel: string | null;
  readonly ordinal: number | null;
  readonly folder: string | null;
  readonly cwd?: string;
  readonly launch?: OkTerminalRestartLaunch;
  readonly rerunOffered?: true;
}

export type OkPtyAdoptReason = 'unknown-session' | 'not-started' | 'host-unavailable';

export function assertNeverPtyAdoptReason(value: never): never {
  throw new Error(`unhandled pty adopt reason: ${String(value)}`);
}

export type OkPtyAdoptResult =
  | {
      readonly ok: true;
      readonly replay: string;
      readonly cols: number;
      readonly rows: number;
      readonly shellFamily?: TerminalShellFamily;
    }
  | {
      readonly ok: false;
      readonly reason: OkPtyAdoptReason;
    };

export interface OkPtyData {
  readonly ptyId: string;
  readonly data: string;
}

export type OkPtyExit =
  | {
      readonly ptyId: string;
      readonly neverStarted: true;
      readonly error?: string;
      readonly hostExited?: true;
      readonly launchFailure?: WindowsShellLaunchFailureReason;
    }
  | {
      readonly ptyId: string;
      readonly neverStarted?: false;
      readonly exitCode: number;
      readonly signal: number | null;
      readonly error?: string;
      readonly hostExited?: true;
    };

const TERMINAL_SUPPORT_FILE_NOTICE_REASON_VOCABULARY = [
  'containment-refused',
  'write-failed',
] as const;

export type TerminalSupportFileNoticeReason =
  (typeof TERMINAL_SUPPORT_FILE_NOTICE_REASON_VOCABULARY)[number];

export const TERMINAL_SUPPORT_FILE_NOTICE_REASONS: ReadonlySet<TerminalSupportFileNoticeReason> =
  new Set(TERMINAL_SUPPORT_FILE_NOTICE_REASON_VOCABULARY);

export function isTerminalSupportFileNoticeReason(
  value: unknown,
): value is TerminalSupportFileNoticeReason {
  return (
    typeof value === 'string' &&
    TERMINAL_SUPPORT_FILE_NOTICE_REASONS.has(value as TerminalSupportFileNoticeReason)
  );
}

export type OkPtyNotice =
  | {
      readonly ptyId: string;
      readonly notice: 'shell-resolved';
      readonly shellFamily: TerminalShellFamily;
    }
  | {
      readonly ptyId: string;
      readonly notice: 'support-file-degraded';
      readonly reason: TerminalSupportFileNoticeReason;
    }
  | {
      readonly ptyId: string;
      readonly notice: 'chosen-shell-unavailable';
      readonly chosenShell: WindowsTerminalShell;
    };

export interface ClaudeReadiness {
  readonly claude: 'present' | 'not-found' | 'unknown';
  readonly mcpPreApprovable?: boolean;
  readonly mcpServerName?: string;
  readonly scratchNote?: TerminalScratchNote;
}

export interface CliReadiness {
  readonly onPath: 'present' | 'not-found' | 'unknown';
  readonly scratchNote?: TerminalScratchNote;
}

export interface OkWindowsTerminalShellAvailability {
  readonly shell: WindowsTerminalShell;
  readonly status: 'found' | 'not-found' | 'unknown';
}

export type OkWindowsTerminalShellsResult = {
  readonly shells: readonly OkWindowsTerminalShellAvailability[];
};

export interface OkAgentHostEndpoint {
  readonly threadUrl: string;
  readonly apiBase: string;
  readonly token: string;
}

export interface OkAgentHostAnswer {
  readonly brainId: string | null;
  readonly homePlace?: PlaceKey;
  readonly endpoint: OkAgentHostEndpoint | null;
}

export interface CopyImageRequest {
  readonly src: string;
}

export type CopyImageFailureReason =
  | 'fetch-failed'
  | 'path-escape'
  | 'empty-image'
  | 'read-error'
  | 'write-error';

export type CopyImageResult =
  | { ok: true }
  | { ok: false; reason: CopyImageFailureReason; detail?: string };

export interface OkLocalBrainsBridge {
  open(request: BrainOpenRequest): Promise<BrainOpenAnswer>;
  leave(request: OpenWaitRequest): Promise<void>;
  cancel(request: OpenWaitRequest): Promise<void>;
  openFolder(request: FolderOpenRequest): Promise<FolderOpenAnswer>;
  createFromFolder(request: CreateFromFolderRequest): Promise<CreateFromFolderAnswer>;
  create(request: BrainCreateRequest): Promise<BrainCreateAnswer>;
  checkCreate(request: BrainCreateCheckRequest): Promise<BrainCreateCheckAnswer>;
  revealFolder(request: BrainFolderRevealRequest): Promise<BrainFolderRevealAnswer>;
  deleteBrain(request: BrainDeleteRequest): Promise<BrainDeleteAnswer>;
  onOpenEvent(listener: (event: BrainOpenEvent) => void): OkUnsubscribe;
}

export interface OkShellWindowBridge {
  report(report: WindowReport): Promise<void>;
  readonly localEndpoint: LocalEndpointSource;
}

export interface OkOpenExternalOptions {
  readonly newWindow?: boolean;
}

export interface OkLandingBridge {
  takeStartTarget(): Promise<WindowTarget | null>;
  onTarget(listener: (handed: WindowTargetDelivery) => void): OkUnsubscribe;
  openWindow(target: BrainTarget): Promise<void>;
  brainDeleted(request: BrainDeletedRequest): Promise<void>;
  targetNotFollowed(delivery: number): Promise<void>;
  recentBrains(): Promise<readonly RecentBrainEntry[]>;
  forgetRecent(request: ForgetRecentRequest): Promise<void>;
  land(target: WindowTarget): Promise<void>;
}

export interface OkAccountBridge {
  signIn(request: SignInRequest): Promise<SignInAnswer>;
  stopWaitingForSignIn(request: SignInRequest): Promise<void>;
  signOut(request?: SignOutRequest): Promise<SignOutAnswer>;
  signOutPending(): Promise<SignOutPending>;
}

export interface OkLoneFileBridge {
  session(): Promise<LoneFileSession | null>;
  openLink(request: LoneFileLinkRequest): Promise<LoneFileLinkOutcome>;
}

export interface OkDesktopBridge {
  readonly config: OkDesktopConfig;
  readonly windowKind: OkDesktopWindowKind;
  readonly localBrains?: OkLocalBrainsBridge;
  readonly shellWindow?: OkShellWindowBridge;
  readonly landing?: OkLandingBridge;
  readonly account?: OkAccountBridge;
  readonly loneFile?: OkLoneFileBridge;

  onMenuAction(cb: (action: OkMenuAction, origin: OkMenuActionOrigin) => void): OkUnsubscribe;
  onUpdateDownloaded(cb: (info: OkUpdateDownloadedInfo) => void): OkUnsubscribe;
  onUpdateRelaunching(cb: (info: OkUpdateRelaunchingInfo) => void): OkUnsubscribe;
  onUpdateFetchingLatest(cb: (info: OkUpdateFetchingLatestInfo) => void): OkUnsubscribe;
  onUpdateRelaunchFailed(cb: (info: OkUpdateRelaunchFailedInfo) => void): OkUnsubscribe;
  onWhatsNew(cb: (info: OkWhatsNewInfo) => void): OkUnsubscribe;
  onWhatsNewDismissed(cb: (info: { readonly version: string }) => void): OkUnsubscribe;
  onUpdateStuckHint(cb: (info: OkUpdateStuckHintInfo) => void): OkUnsubscribe;
  onUpdateManualCheck(cb: (info: OkUpdateManualCheckInfo) => void): OkUnsubscribe;
  onDeepLink(cb: (evt: OkDeepLinkPayload) => void): OkUnsubscribe;

  onServerRestarted(cb: (info: OkServerRestartedInfo) => void): OkUnsubscribe;
  restartServer(brainPath?: string): Promise<OkServerRestartOutcome>;

  signalThemeApplied(opts?: { reducedTransparency?: boolean; chrome?: OkChromeColors }): void;

  dialog: {
    openFolder(opts?: { defaultPath?: string }): Promise<string | null>;
  };

  shell: {
    openExternal(url: string, options?: OkOpenExternalOptions): Promise<void>;
    detectProtocol(scheme: string): Promise<{ installed: boolean; displayName?: string }>;
    recordHandoff(line: {
      readonly target: 'claude-code' | 'codex' | 'cursor';
      readonly host: 'electron' | 'web';
      readonly outcome: 'ok' | 'error';
      readonly ts: string;
      readonly reason?: HandoffFailureReason;
      readonly scope?: HandoffScope;
    }): Promise<void>;

    openAsset(relPath: string, options?: OkAssetOpenOptions): Promise<OkAssetOpenResult>;

    openFileLink(url: string): Promise<LoneFileLinkOutcome>;

    saveFile(request: SaveFileRequest): Promise<SaveFileResult>;

    revealAsset(relPath: string): Promise<OkAssetRevealResult>;

    revealExternal(
      absPath: string,
    ): Promise<
      | { ok: true; outcome: 'revealed' | 'dismissed' }
      | { ok: false; reason: 'not-found' | 'invalid-path' | 'error' }
    >;

    showAssetMenu(params: {
      readonly relPath: string;
      readonly title: string;
      readonly kind: 'asset' | 'wiki-link' | 'image';
    }): Promise<OkAssetMenuRendererAction | null>;
    showItemInFolder(path: string): Promise<void>;
  };

  clipboard: {
    writeText(text: string): Promise<void>;
    copyImage(request: CopyImageRequest): Promise<CopyImageResult>;
  };

  project: {
    openFile(): Promise<void>;
    recordCreateNewBannerShown(banner: CreateNewBannerKind): Promise<void>;
    checkTargetExists(request: {
      projectPath?: string;
      kind: 'doc' | 'folder';
      path: string;
    }): Promise<OkCheckTargetExistsResult>;
  };

  readonly cloud: {
    readonly account?: {
      state(): Promise<CloudAccountState>;
      signOut(input?: { pending?: CloudSignOutPendingChoice }): Promise<CloudAccountSignOut>;
      signOutPending?(): Promise<CloudSignOutPending>;
    };
    suggestFolder(input: { projectUrl: string }): Promise<CloudFolderSuggestion>;
    bindFolder(input: { projectUrl: string; folder?: string }): Promise<CloudFolderBindResult>;
    removeFolder(input: {
      projectUrl: string;
      confirmedFolder: string;
    }): Promise<CloudFolderRemoveResult>;
    unbindFolder(input: { projectUrl: string }): Promise<CloudFolderUnbindResult>;
    changeFolder(input: { projectUrl: string }): Promise<CloudFolderBindResult>;
    openFolder(input: { projectUrl: string }): Promise<CloudFolderOpenResult>;
    getFolderState(input: { projectUrl: string }): Promise<CloudFolderState | null>;
    onFolderState(listener: (event: CloudFolderStateEvent) => void): () => void;
    retryFolderDoc(input: {
      projectUrl: string;
      docName: string;
    }): Promise<CloudFolderCommandResult>;
    repairFolderDoc(input: {
      projectUrl: string;
      docName: string;
    }): Promise<CloudFolderCommandResult>;
    resolveFolderDoc(input: {
      projectUrl: string;
      docName: string;
      resolution: CloudFolderResolution;
      revision?: string;
    }): Promise<CloudFolderCommandResult>;
    folderConflictContent(input: {
      projectUrl: string;
      docName: string;
    }): Promise<CloudFolderConflictContent | null>;
    folderHistory(input: { projectUrl: string }): Promise<readonly CloudFolderHistoryRow[]>;
    repairFolder(input: { projectUrl: string }): Promise<CloudFolderCommandResult>;
    retryFolder(input: { projectUrl: string }): Promise<void>;
    markFolderSeen(input: { projectUrl: string }): Promise<void>;
    dismissFolderActivity(input: { projectUrl: string; rowId: string }): Promise<void>;
    folderSafetyStatus(input: { projectUrl: string }): Promise<CloudFolderSafetyCommandResult>;
    reconnectFolder(
      input: { projectUrl: string } & CloudFolderSafetyExpectation,
    ): Promise<CloudFolderSafetyCommandResult>;
    confirmFolderReplacement(
      input: { projectUrl: string } & CloudFolderSafetyExpectation,
    ): Promise<CloudFolderSafetyCommandResult>;
    reenableFolder(
      input: { projectUrl: string } & CloudFolderSafetyExpectation,
    ): Promise<CloudFolderSafetyCommandResult>;
    retiredFolders(input: { projectUrl: string }): Promise<readonly CloudFolderRetired[]>;
    folderGitCoverage(input: { projectUrl: string }): Promise<CloudFolderGitCoverageResult>;
    confirmFolderBranches(
      input: { projectUrl: string } & CloudFolderConfirmBranchesRequest,
    ): Promise<CloudFolderConfirmBranchesResult>;
    onFolderBranchRequest(listener: (request: CloudFolderBranchRequest) => void): () => void;
    answerFolderBranchRequest(input: CloudFolderBranchAnswer): Promise<void>;
    folderReviewStatus(
      input: { projectUrl: string } & CloudFolderSafetyExpectation,
    ): Promise<CloudFolderReviewStatusResult>;
    folderReviewPage(
      input: { projectUrl: string } & CloudFolderReviewPageRequest,
    ): Promise<CloudFolderReviewPageResult>;
    folderReviewRefresh(
      input: { projectUrl: string } & CloudFolderSafetyExpectation,
    ): Promise<CloudFolderReviewResult>;
    folderReviewKeepPaused(
      input: { projectUrl: string } & CloudFolderSafetyExpectation,
    ): Promise<CloudFolderReviewKeepPausedResult>;
    folderReviewResume(
      input: { projectUrl: string } & CloudFolderReviewRevisionExpectation,
    ): Promise<CloudFolderReviewResult>;
    folderReviewApprove(
      input: { projectUrl: string } & CloudFolderReviewRevisionExpectation,
    ): Promise<CloudFolderReviewResult>;
    folderReviewReject(
      input: { projectUrl: string } & CloudFolderReviewRevisionExpectation,
    ): Promise<CloudFolderReviewResult>;
    folderReviewItemContent(
      input: { projectUrl: string } & CloudFolderReviewItemRequest,
    ): Promise<CloudFolderReviewItemContentResult>;
    stageFolderConflictChoice(
      input: { projectUrl: string } & CloudFolderStageChoiceRequest,
    ): Promise<CloudFolderStageResult>;
    unstageFolderConflictChoice(
      input: { projectUrl: string } & CloudFolderUnstageChoiceRequest,
    ): Promise<CloudFolderStageResult>;
    writeAsset(file: File, target: CloudAssetWriteTarget): Promise<CloudAssetWriteResult>;
    removeAsset(input: { relPath: string }): Promise<CloudAssetRemoveResult>;
    revealAsset(input: { relPath: string }): Promise<CloudAssetRevealResult>;
    revealSyncedItem(item: CloudSyncedItem): Promise<CloudSyncedRevealResult>;
    openSyncedFile(item: CloudSyncedFile): Promise<CloudSyncedOpenResult>;
    listLocalOnly(request: CloudLocalOnlyListRequest): Promise<CloudLocalOnlyListResult>;
    openLocalOnly(input: { relPath: string }): Promise<CloudLocalOnlyOpenResult>;
    retryAsset(input: { relPath: string }): Promise<CloudFolderCommandResult>;
    assetStatusSeed(): Promise<readonly CloudAssetStatusEntry[]>;
    localRender(): Promise<CloudLocalRender | null>;
    onLocalFilesChanged(listener: () => void): () => void;
    leaseAssetLink(input: CloudAssetLinkLease): Promise<CloudAssetLinkLeaseResult>;
    onAssetStatus(listener: (event: CloudAssetStatusEvent) => void): () => void;
    readonly backgroundHost?: {
      status(): Promise<BackgroundHostStatus | null>;
      start(): Promise<BackgroundHostStatus | null>;
      addresses(): Promise<BackgroundHostAddresses | null>;
      showLog(): Promise<void>;
      iconPlace(): Promise<BackgroundHostIconPlace | null>;
      onStatus(listener: (status: BackgroundHostStatus) => void): () => void;
      openLoginItemsSettings?(): Promise<void>;
    };
    decideClose(input: { decision: CloudCloseDecision }): Promise<CloudCloseDecisionResult>;
    onCloseBlocked(listener: (event: CloudCloseBlocked) => void): () => void;
    convertPreview(input: { interactive: boolean }): Promise<CloudConvertPreview>;
    convertAliasPreview(
      input: CloudConvertAliasPreviewInput,
    ): Promise<CloudConvertAliasPreviewResult>;
    convertStart(input: CloudConvertStartInput): Promise<CloudConvertStartResult>;
    convertStatus(): Promise<CloudConvertStatus | null>;
    convertStop(): Promise<void>;
    convertDismiss(): Promise<void>;
    convertResume(): Promise<void>;
    convertRelease(input: { projectUrl: string }): Promise<CloudConvertReleaseResult>;
  };

  chatAttachments?: {
    dispatch(request: ChatAttachmentRequest): Promise<ChatAttachmentResult>;
  };

  agents?: {
    endpoint(): Promise<OkAgentHostAnswer>;
    catalog(): Promise<AcpCatalogSuccess | null>;
  };

  slides: {
    openCloud(documentId: string, copy: SlidePreviewCopy): Promise<OkSlidesOpenResult>;
    preview(command: SlidePreviewCommand): Promise<LocalSlidePreviewResult>;
    pluginStatus(): Promise<SlidevPluginReport>;
    installPlugin(): Promise<SlidevPluginReport>;
  };

  bugReport: {
    create(request: {
      level: ReportBundleLevel;
      note?: string;
      includeCrashDump?: boolean;
      includeScreenshot?: boolean;
      attachments?: OkBugReportAttachmentInput[];
      recording?: OkBugReportRecordingInput;
      localDiagnostics?: Uint8Array;
      agentChatThreadId?: string;
      crashEventId?: string;
    }): Promise<OkBugReportCreateResult>;
    captureScreenshot(): Promise<OkBugReportScreenshot | null>;
    crashDumpAvailability(): Promise<OkBugReportCrashDumpAvailability>;
    send(request: OkBugReportSendInput): Promise<OkBugReportSendResult>;
    crashAck(request: { eventId: string }): Promise<OkBugReportCrashAckResult>;
    list(): Promise<OkBugReportListResult>;
    delete(id: string): Promise<OkBugReportDeleteResult>;
    onCrashDetected(cb: (event: OkBugReportCrashDetectedEvent) => void): OkUnsubscribe;
  };

  assetUpload: {
    uploadImage(request: OkAssetUploadRequest): Promise<OkAssetUploadResult>;
  };

  fs: {
    defaultProjectsRoot(): Promise<string>;
    folderState(path: string): Promise<OkFolderState>;
    findEnclosingProjectRoot(path: string): Promise<OkFindEnclosingBrainRootResult | null>;
  };

  noteWindow: {
    open(
      path: DocumentPath,
      entryPoint: NoteWindowEntryPoint,
    ): Promise<
      | { ok: true; outcome: 'created' | 'focused' }
      | { ok: false; reason: 'no-project' | 'invalid-request' }
    >;
    dispatchToMain(action: OkNoteWindowMainAction): Promise<OkNoteWindowMainActionResult>;
    onMainAction(cb: (action: OkNoteWindowMainAction) => void): OkUnsubscribe;
  };

  update: {
    relaunchNow(): Promise<OkUpdateRelaunchResult>;
    checkNow(): Promise<void>;
    dismissWhatsNew(version: string): Promise<void>;
    dismissDownloaded(version: string): Promise<void>;
  };

  state: {
    query(): Promise<OkStateSnapshot>;
    resetIncompatible(): Promise<void>;
  };

  mcpWiring: {
    onShow(cb: (payload: OkMcpWiringShowPayload) => void): OkUnsubscribe;
    signalReady(): void;
    confirm(request: OkMcpWiringConfirmRequest): Promise<OkMcpWiringResult>;
    skip(): Promise<OkMcpWiringResult>;
    reconfigure(): Promise<boolean>;
  };

  spellcheck: {
    toggle(): Promise<boolean>;
    onChanged(listener: () => void): OkUnsubscribe;
    onChangeProblem(listener: (message: string) => void): OkUnsubscribe;
    languages(): Promise<OkSpellingLanguagesQueryResult>;
  };

  integrations: {
    status(): Promise<OkIntegrationsStatus>;
    setComponent(request: OkIntegrationsSetRequest): Promise<OkIntegrationsSetResult>;
  };

  projectIntegrations: {
    status(): Promise<OkBrainIntegrationsStatus>;
    setComponent(request: OkBrainIntegrationsSetRequest): Promise<OkBrainIntegrationsSetResult>;
  };

  agentIntegrations: {
    apply(request: OkAgentIntegrationsApplyRequest): Promise<OkAgentIntegrationsApplyResult>;
  };

  onboarding: {
    onToast(cb: (payload: OkOnboardingToastPayload) => void): OkUnsubscribe;
  };

  editor: {
    notifyActiveTargetChanged(target: OkEditorActiveTargetSnapshot): void;
    notifyViewMenuStateChanged(state: OkEditorViewMenuStateChange): void;
    notifyServerCapabilitiesChanged(capabilities: OkEditorServerCapabilitiesSnapshot): void;
    notifyBackgroundThrottle(signal: { hasPendingWork: boolean }): void;
  };

  menu: {
    dispatch(request: OkMenuUiDispatchRequest): Promise<OkMenuRendererSnapshot | undefined>;
  };

  notifications: {
    show(request: OkDesktopNotificationShowRequest): Promise<void>;
    withdraw(subject: string): Promise<void>;
  };

  startup: {
    reportMarks(marks: { pageListReadyMs: number; firstContentMs: number }): void;
  };

  sidebar: {
    expandAll(cb: () => void): OkUnsubscribe;
    collapseAll(cb: () => void): OkUnsubscribe;
  };

  terminal: {
    // STOP: create only reserves a session; install onData/onExit before start(ptyId) posts the deferred spawn in terminal-manager.ts.
    create(opts: {
      cols: number;
      rows: number;
      launchCommand?: string | TerminalLaunchCommand;
      launchCli?: TerminalCli;
      cwd?: string;
    }): Promise<OkPtyCreateResult>;
    input(ptyId: string, data: string): void;
    resize(ptyId: string, cols: number, rows: number): void;
    kill(ptyId: string): Promise<void>;
    drain(ptyId: string, bytes: number): void;
    list(): Promise<OkPtyListEntry[]>;
    adopt(ptyId: string, opts?: { start?: boolean }): Promise<OkPtyAdoptResult>;
    start(ptyId: string): Promise<OkPtyAdoptResult>;
    setMeta(
      ptyId: string,
      meta: {
        customLabel?: string | null;
        ordinal?: number;
        launch?: OkTerminalRestartLaunch | null;
        rerunOffered?: boolean;
      },
    ): void;
    setOrder(orderedPtyIds: readonly string[]): void;
    getDockState(): Promise<OkTerminalDockState>;
    setDockState(state: OkTerminalDockStateUpdate): Promise<OkTerminalDockStateWriteResult>;
    setLayout(write: OkTerminalLayoutWrite): Promise<OkTerminalDockStateWriteResult>;
    onData(cb: (msg: OkPtyData) => void): OkUnsubscribe;
    onExit(cb: (msg: OkPtyExit) => void): OkUnsubscribe;
    onNotice(cb: (msg: OkPtyNotice) => void): OkUnsubscribe;
    claudePreflight(): Promise<ClaudeReadiness>;
    cliPreflight(cli: TerminalCli): Promise<CliReadiness>;
    cliInstalledMap(): Promise<Partial<Record<TerminalCli, boolean>>>;
    windowsShells(): Promise<OkWindowsTerminalShellsResult>;
  };

  accessibility?: {
    isScreenReaderActive(): boolean;
    onScreenReaderChanged(cb: (active: boolean) => void): OkUnsubscribe;
  };

  readonly platform: HandoffHostPlatform;
  readonly appVersion: string;
  readonly instanceLabel: string | null;
  readonly usesLegacyBetaInstallers: boolean;
  readonly mcpServerName: string | null;
  readonly cliCommandName: string | null;

  getPathForFile(file: File): string | null;

  setDisplayLockCrashKey(state: string): void;
}

declare global {
  interface Window {
    okDesktop?: OkDesktopBridge;
  }
}

export type ChatAttachmentRequest =
  | { readonly kind: 'create'; readonly threadId?: string; readonly draftId?: undefined }
  | { readonly kind: 'create'; readonly threadId: string; readonly draftId: string }
  | {
      readonly kind: 'stage';
      readonly draftId: string;
      readonly name: string;
      readonly bytes: Uint8Array;
    }
  | { readonly kind: 'stage-path'; readonly draftId: string; readonly path: string }
  | { readonly kind: 'associate'; readonly draftId: string; readonly threadId: string }
  | { readonly kind: 'retain'; readonly draftId: string; readonly deliveryId?: string }
  | { readonly kind: 'release'; readonly draftId: string; readonly deliveryId: string }
  | { readonly kind: 'discard'; readonly draftId: string }
  | { readonly kind: 'delete-thread'; readonly threadId: string }
  | { readonly kind: 'touch'; readonly threadId: string };

export type ChatAttachmentRefusal =
  | 'invalid-request'
  | 'cancelled'
  | 'storage-failed'
  | 'unsafe-path'
  | 'not-allowed'
  | 'unreadable'
  | 'unresponsive'
  | 'protected';

export type ChatAttachmentResult =
  | { readonly ok: false; readonly reason: ChatAttachmentRefusal }
  | {
      readonly ok: true;
      readonly kind: 'create';
      readonly draftId: string;
      readonly directory: string;
    }
  | {
      readonly ok: true;
      readonly kind: 'stage';
      readonly path: string;
      readonly sizeBytes: number;
      readonly reused: boolean;
    }
  | { readonly ok: true; readonly kind: 'associate'; readonly directory: string }
  | {
      readonly ok: true;
      readonly kind: 'retain' | 'release' | 'discard' | 'delete-thread' | 'touch';
    };
