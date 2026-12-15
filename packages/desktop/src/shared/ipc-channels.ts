import type {
  ApplyReport,
  CreateNewBannerKind,
  EditorId,
  HandoffFailureReason,
  HandoffScope,
  HostSnapshot,
  OkBugReportCrashAckResult,
  OkBugReportCrashDumpAvailability,
  OkBugReportCreateResult,
  OkBugReportDeleteResult,
  OkBugReportListResult,
  OkBugReportScreenshot,
  OkBugReportSendResult,
  OkFolderState,
  SkillCostTiers,
  TerminalCli,
  TerminalLaunchCommand,
  UninstallDispatchRequest,
  UninstallDispatchResult,
} from '@inkeep/openknowledge-core';
import type {
  BackgroundHostAddresses,
  BackgroundHostIconPlace,
  BackgroundHostStatus,
  ChatAttachmentRequest,
  ChatAttachmentResult,
  OkCheckTargetExistsResult as CheckTargetExistsResult,
  ClaudeReadiness,
  CliReadiness,
  CloudAccountSignOut,
  CloudAccountState,
  CloudAssetLinkLease,
  CloudAssetLinkLeaseResult,
  CloudAssetRemoveResult,
  CloudAssetRevealResult,
  CloudAssetStatusEntry,
  CloudAssetWriteResult,
  CloudAssetWriteTarget,
  CloudCloseDecision,
  CloudCloseDecisionResult,
  CloudConvertAliasPreviewInput,
  CloudConvertAliasPreviewResult,
  CloudConvertPreview,
  CloudConvertReleaseResult,
  CloudConvertStartInput,
  CloudConvertStartResult,
  CloudConvertStatus,
  CloudFolderBindResult,
  CloudFolderBranchSelection,
  CloudFolderCommandResult,
  CloudFolderConfirmBranchesResult,
  CloudFolderConflictContent,
  CloudFolderConflictStrategy,
  CloudFolderGitCoverageResult,
  CloudFolderHistoryRow,
  CloudFolderOpenResult,
  CloudFolderRemoveResult,
  CloudFolderResolution,
  CloudFolderRetired,
  CloudFolderReviewItemContentResult,
  CloudFolderReviewKeepPausedResult,
  CloudFolderReviewPageResult,
  CloudFolderReviewResult,
  CloudFolderReviewStatusResult,
  CloudFolderSafetyCommandResult,
  CloudFolderStageResult,
  CloudFolderState,
  CloudFolderSuggestion,
  CloudFolderUnbindResult,
  CloudLocalOnlyListRequest,
  CloudLocalOnlyListResult,
  CloudLocalOnlyOpenResult,
  CloudLocalRender,
  CloudOpenResult,
  CloudSignOutOutcome,
  CloudSignOutPending,
  CloudSignOutPendingChoice,
  CloudSyncedFile,
  CloudSyncedItem,
  CloudSyncedOpenResult,
  CloudSyncedRevealResult,
  CopyImageRequest,
  CopyImageResult,
  NoteWindowEntryPoint,
  OkAgentHostAnswer,
  OkAssetMenuRendererAction,
  OkAssetOpenOptions,
  OkAssetOpenResult,
  OkAssetRevealResult,
  OkAssetUploadResult,
  OkChromeColors,
  OkEditorActiveTargetSnapshot,
  OkEditorServerCapabilitiesSnapshot,
  OkEditorViewMenuStateChange,
  OkEditorViewMenuStateSnapshot,
  OkMcpWiringConfirmRequest,
  OkMcpWiringResult,
  OkMenuDispatchCommand,
  OkMenuDispatchRequest,
  OkMenuDispatchResult,
  OkMenuDispatchRole,
  OkMenuRendererSnapshot,
  OkNoteWindowMainAction,
  OkNoteWindowMainActionResult,
  OkOpenExternalOptions,
  OkPtyAdoptResult,
  OkPtyCreateResult,
  OkPtyListEntry,
  OkServerRestartOutcome,
  OkSlidesOpenResult,
  OkSlidesPluginStatusResult,
  OkSpellingChange,
  OkStateSnapshot,
  OkTerminalDockState,
  OkTerminalDockStateUpdate,
  OkTerminalDockStateWriteResult,
  OkTerminalLayoutWrite,
  OkTerminalRestartLaunch,
  OkUpdateRelaunchResult,
  OkWindowsTerminalShellsResult,
  SaveFileRequest,
  SaveFileResult,
  SlidevOpenFailureReason,
} from '@inkeep/openknowledge-core/desktop-bridge';
import type { AcpCatalogSuccess } from '@inkeep/openknowledge-core/schemas/api';
import type {
  AccountRequestInput,
  AccountResult,
  LandingRequestInput,
  LandingResult,
  LocalBrainsRequestInput,
  LocalBrainsResult,
  LoneFileLinkOutcome,
  LoneFileLinkRequestInput,
  LoneFileSessionResult,
  ShellWindowRequestInput,
  ShellWindowResult,
} from '@inkeep/openknowledge-core/shell-bridge';
import type {
  LocalSlidePreviewResult,
  SlidePreviewCommand,
  SlidePreviewCopy,
} from '@inkeep/openknowledge-core/slides-preview';
import type { FindEnclosingBrainRootResult } from '@inkeep/openknowledge-server';
import type { OkBugReportRequest } from '../main/ipc/bug-report.ts';

export type EditorActiveTargetSnapshot = OkEditorActiveTargetSnapshot;
export type EditorServerCapabilitiesSnapshot = OkEditorServerCapabilitiesSnapshot;
export type EditorViewMenuStateSnapshot = OkEditorViewMenuStateSnapshot;
export type EditorViewMenuStateChange = OkEditorViewMenuStateChange;
export type { SkillCostTiers };
export type MenuDispatchRole = OkMenuDispatchRole;
export type MenuDispatchCommand = OkMenuDispatchCommand;
export type MenuDispatchRequest = OkMenuDispatchRequest;
export type MenuDispatchResult = OkMenuDispatchResult;
export type MenuRendererSnapshot = OkMenuRendererSnapshot;

export type {
  CloudAccountSignOut,
  CloudAccountState,
  CloudConvertAliasPreviewInput,
  CloudConvertAliasPreviewResult,
  CloudConvertPreview,
  CloudConvertReleaseResult,
  CloudConvertStartInput,
  CloudConvertStartResult,
  CloudConvertStatus,
  CloudFolderBindResult,
  CloudFolderCommandResult,
  CloudFolderConflictContent,
  CloudFolderHistoryRow,
  CloudFolderOpenResult,
  CloudFolderRemoveResult,
  CloudFolderResolution,
  CloudFolderState,
  CloudFolderSuggestion,
  CloudOpenResult,
  CloudSignOutOutcome,
};

export type CloudDispatchRequest =
  | { readonly kind: 'agents-endpoint' }
  | { readonly kind: 'agents-catalog' }
  | { readonly kind: 'account-state' }
  | { readonly kind: 'account-sign-out'; readonly pending?: CloudSignOutPendingChoice }
  | { readonly kind: 'account-sign-out-pending' }
  | { readonly kind: 'suggest-folder'; readonly brainUrl: string }
  | { readonly kind: 'bind-folder'; readonly brainUrl: string; readonly folder?: string }
  | {
      readonly kind: 'folder-remove';
      readonly brainUrl: string;
      readonly confirmedFolder: string;
    }
  | { readonly kind: 'unbind-folder'; readonly brainUrl: string }
  | { readonly kind: 'open-folder'; readonly brainUrl: string }
  | { readonly kind: 'get-folder-state'; readonly brainUrl: string }
  | { readonly kind: 'folder-retry-doc'; readonly brainUrl: string; readonly docName: string }
  | { readonly kind: 'folder-repair-doc'; readonly brainUrl: string; readonly docName: string }
  | {
      readonly kind: 'folder-resolve-doc';
      readonly brainUrl: string;
      readonly docName: string;
      readonly resolution: CloudFolderResolution;
      readonly revision?: string;
    }
  | {
      readonly kind: 'folder-conflict-content';
      readonly brainUrl: string;
      readonly docName: string;
    }
  | { readonly kind: 'folder-history'; readonly brainUrl: string }
  | { readonly kind: 'folder-repair'; readonly brainUrl: string }
  | { readonly kind: 'folder-retry'; readonly brainUrl: string }
  | { readonly kind: 'folder-change'; readonly brainUrl: string }
  | { readonly kind: 'folder-mark-seen'; readonly brainUrl: string }
  | {
      readonly kind: 'folder-dismiss-activity';
      readonly brainUrl: string;
      readonly rowId: string;
    }
  | { readonly kind: 'folder-safety-status'; readonly brainUrl: string }
  | {
      readonly kind: 'folder-reconnect' | 'folder-confirm-replacement' | 'folder-reenable';
      readonly brainUrl: string;
      readonly bindingId: string;
      readonly generation: number;
    }
  | { readonly kind: 'folder-retired'; readonly brainUrl: string }
  | { readonly kind: 'folder-git-coverage'; readonly brainUrl: string }
  | {
      readonly kind: 'folder-confirm-branches';
      readonly brainUrl: string;
      readonly bindingId: string;
      readonly generation: number;
      readonly coverageRevision: string;
      readonly selections: readonly CloudFolderBranchSelection[];
    }
  | {
      readonly kind: 'folder-branch-answer';
      readonly requestId: string;
      readonly selections: readonly CloudFolderBranchSelection[] | null;
    }
  | {
      readonly kind: 'folder-review-status' | 'folder-review-refresh' | 'folder-review-keep-paused';
      readonly brainUrl: string;
      readonly bindingId: string;
      readonly generation: number;
    }
  | {
      readonly kind: 'folder-review-page';
      readonly brainUrl: string;
      readonly bindingId: string;
      readonly generation: number;
      readonly revision?: string;
      readonly cursor?: string | null;
    }
  | {
      readonly kind: 'folder-review-resume' | 'folder-review-approve' | 'folder-review-reject';
      readonly brainUrl: string;
      readonly bindingId: string;
      readonly generation: number;
      readonly reviewId: string;
      readonly revision: string;
    }
  | {
      readonly kind: 'folder-review-item';
      readonly brainUrl: string;
      readonly bindingId: string;
      readonly generation: number;
      readonly reviewId: string;
      readonly revision: string;
      readonly itemKey: string;
    }
  | {
      readonly kind: 'folder-stage-choice';
      readonly brainUrl: string;
      readonly bindingId: string;
      readonly generation: number;
      readonly conflictId: string;
      readonly conflictRevision: string;
      readonly strategy: CloudFolderConflictStrategy;
      readonly manualContent?: string;
    }
  | {
      readonly kind: 'folder-unstage-choice';
      readonly brainUrl: string;
      readonly bindingId: string;
      readonly generation: number;
      readonly conflictId: string;
    }
  | CloudAssetWriteRequest
  | { readonly kind: 'asset-remove'; readonly relPath: string }
  | { readonly kind: 'asset-reveal'; readonly relPath: string }
  | { readonly kind: 'synced-reveal'; readonly item: CloudSyncedItem | undefined }
  | { readonly kind: 'synced-open'; readonly item: CloudSyncedFile | undefined }
  | ({ readonly kind: 'local-only-list' } & CloudLocalOnlyListRequest)
  | { readonly kind: 'local-only-open'; readonly relPath: string }
  | { readonly kind: 'asset-retry'; readonly relPath: string }
  | { readonly kind: 'asset-status-seed' }
  | { readonly kind: 'local-render' }
  | ({ readonly kind: 'asset-link-lease' } & CloudAssetLinkLease)
  | { readonly kind: 'background-host-status' }
  | { readonly kind: 'background-host-start' }
  | { readonly kind: 'background-host-addresses' }
  | { readonly kind: 'background-host-show-log' }
  | { readonly kind: 'background-host-icon-place' }
  | { readonly kind: 'background-host-open-login-items' }
  | { readonly kind: 'close-decision'; readonly decision: CloudCloseDecision }
  | { readonly kind: 'convert-preview'; readonly interactive: boolean }
  | { readonly kind: 'convert-alias-preview'; readonly input: CloudConvertAliasPreviewInput }
  | { readonly kind: 'convert-start'; readonly input: CloudConvertStartInput }
  | { readonly kind: 'convert-status' }
  | { readonly kind: 'convert-stop' }
  | { readonly kind: 'convert-dismiss' }
  | { readonly kind: 'convert-resume' }
  | { readonly kind: 'convert-release'; readonly brainUrl: string };

export type CloudAssetWriteSource =
  | { readonly kind: 'path'; readonly path: string }
  | { readonly kind: 'bytes'; readonly bytes: Uint8Array };

export interface CloudAssetWriteRequest {
  readonly kind: 'asset-write';
  readonly name: string;
  readonly source: CloudAssetWriteSource;
  readonly target: CloudAssetWriteTarget;
}

export type CloudDispatchResult =
  | { readonly kind: 'agents-endpoint'; readonly result: OkAgentHostAnswer }
  | { readonly kind: 'agents-catalog'; readonly result: AcpCatalogSuccess | null }
  | { readonly kind: 'account-state'; readonly result: CloudAccountState }
  | { readonly kind: 'account-sign-out'; readonly result: CloudAccountSignOut }
  | { readonly kind: 'account-sign-out-pending'; readonly result: CloudSignOutPending }
  | { readonly kind: 'suggest-folder'; readonly result: CloudFolderSuggestion }
  | { readonly kind: 'bind-folder'; readonly result: CloudFolderBindResult }
  | { readonly kind: 'folder-remove'; readonly result: CloudFolderRemoveResult }
  | { readonly kind: 'unbind-folder'; readonly result: CloudFolderUnbindResult }
  | { readonly kind: 'open-folder'; readonly result: CloudFolderOpenResult }
  | { readonly kind: 'get-folder-state'; readonly result: CloudFolderState | null }
  | { readonly kind: 'folder-retry-doc'; readonly result: CloudFolderCommandResult }
  | { readonly kind: 'folder-repair-doc'; readonly result: CloudFolderCommandResult }
  | { readonly kind: 'folder-resolve-doc'; readonly result: CloudFolderCommandResult }
  | {
      readonly kind: 'folder-conflict-content';
      readonly result: CloudFolderConflictContent | null;
    }
  | { readonly kind: 'folder-history'; readonly result: readonly CloudFolderHistoryRow[] }
  | { readonly kind: 'folder-repair'; readonly result: CloudFolderCommandResult }
  | { readonly kind: 'folder-retry'; readonly result: null }
  | { readonly kind: 'folder-change'; readonly result: CloudFolderBindResult }
  | { readonly kind: 'folder-mark-seen'; readonly result: null }
  | { readonly kind: 'folder-dismiss-activity'; readonly result: null }
  | { readonly kind: 'folder-safety-status'; readonly result: CloudFolderSafetyCommandResult }
  | { readonly kind: 'folder-reconnect'; readonly result: CloudFolderSafetyCommandResult }
  | {
      readonly kind: 'folder-confirm-replacement';
      readonly result: CloudFolderSafetyCommandResult;
    }
  | { readonly kind: 'folder-reenable'; readonly result: CloudFolderSafetyCommandResult }
  | { readonly kind: 'folder-retired'; readonly result: readonly CloudFolderRetired[] }
  | { readonly kind: 'folder-git-coverage'; readonly result: CloudFolderGitCoverageResult }
  | {
      readonly kind: 'folder-confirm-branches';
      readonly result: CloudFolderConfirmBranchesResult;
    }
  | { readonly kind: 'folder-branch-answer'; readonly result: null }
  | { readonly kind: 'folder-review-status'; readonly result: CloudFolderReviewStatusResult }
  | { readonly kind: 'folder-review-page'; readonly result: CloudFolderReviewPageResult }
  | { readonly kind: 'folder-review-refresh'; readonly result: CloudFolderReviewResult }
  | {
      readonly kind: 'folder-review-keep-paused';
      readonly result: CloudFolderReviewKeepPausedResult;
    }
  | { readonly kind: 'folder-review-resume'; readonly result: CloudFolderReviewResult }
  | { readonly kind: 'folder-review-approve'; readonly result: CloudFolderReviewResult }
  | { readonly kind: 'folder-review-reject'; readonly result: CloudFolderReviewResult }
  | { readonly kind: 'folder-review-item'; readonly result: CloudFolderReviewItemContentResult }
  | { readonly kind: 'folder-stage-choice'; readonly result: CloudFolderStageResult }
  | { readonly kind: 'folder-unstage-choice'; readonly result: CloudFolderStageResult }
  | { readonly kind: 'asset-write'; readonly result: CloudAssetWriteResult }
  | { readonly kind: 'asset-remove'; readonly result: CloudAssetRemoveResult }
  | { readonly kind: 'asset-reveal'; readonly result: CloudAssetRevealResult }
  | { readonly kind: 'synced-reveal'; readonly result: CloudSyncedRevealResult }
  | { readonly kind: 'synced-open'; readonly result: CloudSyncedOpenResult }
  | { readonly kind: 'local-only-list'; readonly result: CloudLocalOnlyListResult }
  | { readonly kind: 'local-only-open'; readonly result: CloudLocalOnlyOpenResult }
  | { readonly kind: 'asset-retry'; readonly result: CloudFolderCommandResult }
  | { readonly kind: 'asset-status-seed'; readonly result: readonly CloudAssetStatusEntry[] }
  | { readonly kind: 'local-render'; readonly result: CloudLocalRender | null }
  | { readonly kind: 'asset-link-lease'; readonly result: CloudAssetLinkLeaseResult }
  | { readonly kind: 'background-host-status'; readonly result: BackgroundHostStatus | null }
  | { readonly kind: 'background-host-start'; readonly result: BackgroundHostStatus | null }
  | { readonly kind: 'background-host-start'; readonly result: null; readonly failed: string }
  | {
      readonly kind: 'background-host-addresses';
      readonly result: BackgroundHostAddresses | null;
    }
  | { readonly kind: 'background-host-show-log'; readonly result: null }
  | {
      readonly kind: 'background-host-icon-place';
      readonly result: BackgroundHostIconPlace | null;
    }
  | { readonly kind: 'background-host-open-login-items'; readonly result: null }
  | { readonly kind: 'close-decision'; readonly result: CloudCloseDecisionResult }
  | { readonly kind: 'convert-preview'; readonly result: CloudConvertPreview }
  | { readonly kind: 'convert-alias-preview'; readonly result: CloudConvertAliasPreviewResult }
  | { readonly kind: 'convert-start'; readonly result: CloudConvertStartResult }
  | { readonly kind: 'convert-status'; readonly result: CloudConvertStatus | null }
  | { readonly kind: 'convert-stop'; readonly result: null }
  | { readonly kind: 'convert-dismiss'; readonly result: null }
  | { readonly kind: 'convert-resume'; readonly result: null }
  | { readonly kind: 'convert-release'; readonly result: CloudConvertReleaseResult };

export type { OkSlidesOpenResult, SlidevOpenFailureReason };

export interface RecentBrain {
  path: string;
  name: string;
  lastOpenedAt: string;
  kind?: 'local' | 'cloud';
  brainUrl?: string;
  missing?: boolean;
  branch?: string | null;
}

export interface HandoffStatsLine {
  readonly target: 'claude-code' | 'codex' | 'cursor';
  readonly host: 'electron' | 'web';
  readonly outcome: 'ok' | 'error';
  readonly ts: string;
  readonly reason?: HandoffFailureReason;
  readonly scope?: HandoffScope;
}

export type McpWiringEditorId = EditorId;

export interface McpWiringEditorDetection {
  readonly id: McpWiringEditorId;
  readonly label: string;
  readonly detected: boolean;
  readonly willReplace: boolean;
  readonly configPath: string | null;
  readonly entryLocator: string;
}

export interface McpWiringPathInstallDescriptor {
  readonly shellDetected: boolean;
  readonly rcFilesToTouch: readonly string[];
  readonly commandName?: string;
  readonly alreadyInstalled: boolean;
}

export type McpWiringConfirmRequest = OkMcpWiringConfirmRequest;

export interface McpWiringGlobalSkillDescriptor {
  readonly id: string;
  readonly name: string;
  readonly paths: readonly string[];
}

export type McpWiringConfirmResult = OkMcpWiringResult;
export type McpWiringSkipResult = { ok: true } | { ok: false; error: string };

export type IntegrationsEditorState = 'installed' | 'not-installed' | 'foreign' | 'unmanageable';

export interface IntegrationsEditorStatus {
  readonly id: McpWiringEditorId;
  readonly label: string;
  readonly detected: boolean;
  readonly state: IntegrationsEditorState;
  readonly configPath: string | null;
  readonly entryLocator: string;
}

export type IntegrationsPathStatus = {
  readonly shellDetected: boolean;
  readonly rcFilesToTouch: readonly string[];
  readonly commandName?: string;
  readonly needsFix?: true;
} & (
  | { readonly state: 'installed' | 'not-installed' }
  | { readonly state: 'pending'; readonly pendingRcFiles: readonly string[] }
  | { readonly state: 'outdated'; readonly outdatedRcFiles: readonly string[] }
);

export type CliReachability = 'reachable' | 'not-reachable' | 'indeterminate';

export interface IntegrationsResolvedSkillHost {
  readonly editor: string;
  readonly skillsRoot: string;
  readonly custom: boolean;
}

export interface IntegrationsSkillStatus {
  readonly id: string;
  readonly name: string;
  readonly description: string;
  readonly installed: boolean;
  readonly onboarding: boolean;
  readonly paths: readonly string[];
  readonly size?: SkillCostTiers;
  readonly sourceDir: string;
  readonly resolvedHosts: readonly IntegrationsResolvedSkillHost[];
}

export interface IntegrationsStatus {
  readonly available: boolean;
  readonly editors: readonly IntegrationsEditorStatus[];
  readonly path: IntegrationsPathStatus;
  readonly skills: readonly IntegrationsSkillStatus[];
  readonly detectedEditorIds: readonly McpWiringEditorId[];
}

export type IntegrationsComponentRef =
  | { readonly kind: 'editor'; readonly id: McpWiringEditorId }
  | { readonly kind: 'path' }
  | { readonly kind: 'skill'; readonly id: string };

export interface IntegrationsSetRequest {
  readonly component: IntegrationsComponentRef;
  readonly enabled: boolean;
}

export type IntegrationsSetResult =
  | { readonly ok: true; readonly status: IntegrationsStatus }
  | { readonly ok: false; readonly error: string; readonly status: IntegrationsStatus };

export interface BrainIntegrationsEditorStatus {
  readonly id: McpWiringEditorId;
  readonly label: string;
  readonly detected: boolean;
  readonly state: IntegrationsEditorState;
  readonly configPath: string;
  readonly entryLocator: string;
}

export interface BrainIntegrationsStatus {
  readonly available: boolean;
  readonly hasBrain: boolean;
  readonly brainDir: string | null;
  readonly editors: readonly BrainIntegrationsEditorStatus[];
}

export type BrainIntegrationsComponentRef = {
  readonly kind: 'editor';
  readonly id: McpWiringEditorId;
};

export interface BrainIntegrationsSetRequest {
  readonly component: BrainIntegrationsComponentRef;
  readonly enabled: boolean;
}

export type BrainIntegrationsSetResult =
  | { readonly ok: true; readonly status: BrainIntegrationsStatus }
  | { readonly ok: false; readonly error: string; readonly status: BrainIntegrationsStatus };

export interface AgentIntegrationsIntent {
  readonly satisfierId: string;
  readonly desired: 'present' | 'absent';
}

export interface AgentIntegrationsApplyRequest {
  readonly intents: readonly AgentIntegrationsIntent[];
}

export type AgentIntegrationsApplyResult =
  | { readonly ok: true; readonly report: ApplyReport; readonly snapshot: HostSnapshot }
  | {
      readonly ok: false;
      readonly error: string;
      readonly unavailable?: boolean;
      readonly devBuild?: boolean;
      readonly report: ApplyReport;
      readonly snapshot: HostSnapshot;
    };

interface DialogOpenFolderOpts {
  readonly defaultPath?: string;
}

export type OkUpdateDispatchRequest =
  | { readonly kind: 'relaunch-now' }
  | { readonly kind: 'check-now' }
  | { readonly kind: 'whats-new-dismiss'; readonly version: string }
  | { readonly kind: 'downloaded-dismiss'; readonly version: string };

export type OkUpdateDispatchResult =
  | ({ readonly kind: 'relaunch-now' } & OkUpdateRelaunchResult)
  | { readonly kind: 'check-now' }
  | { readonly kind: 'whats-new-dismiss' }
  | { readonly kind: 'downloaded-dismiss' }
  | { readonly kind: 'unknown'; readonly ok: false; readonly reason: 'unrecognized-kind' };

export const TYPED_IPC_MIGRATION_CHANNEL_CAP = 86;

export interface RequestChannels {
  'ok:chat-attachments:dispatch': {
    args: [request: ChatAttachmentRequest];
    result: ChatAttachmentResult;
  };
  'ok:dialog:open-folder': {
    args: [opts?: DialogOpenFolderOpts];
    result: string | null;
  };
  'ok:shell:open-external': {
    args: [url: string, options?: OkOpenExternalOptions];
    result: undefined;
  };
  'ok:shell:detect-protocol': {
    args: [scheme: string];
    result: { installed: boolean; displayName?: string };
  };
  'ok:shell:show-item-in-folder': { args: [path: string]; result: undefined };
  'ok:shell:record-handoff': { args: [line: HandoffStatsLine]; result: undefined };
  'ok:shell:open-asset': {
    args: [relPath: string, options?: OkAssetOpenOptions];
    result: OkAssetOpenResult;
  };
  'ok:shell:open-file-link': {
    args: [url: string];
    result: LoneFileLinkOutcome;
  };
  'ok:shell:save-file': {
    args: [request: SaveFileRequest];
    result: SaveFileResult;
  };
  'ok:shell:reveal-asset': {
    args: [relPath: string];
    result: OkAssetRevealResult;
  };
  'ok:shell:reveal-external': {
    args: [absPath: string];
    result:
      | { ok: true; outcome: 'revealed' | 'dismissed' }
      | { ok: false; reason: 'not-found' | 'invalid-path' | 'error' };
  };
  'ok:shell:show-asset-menu': {
    args: [
      params: {
        readonly relPath: string;
        readonly title: string;
        readonly kind: 'asset' | 'wiki-link' | 'image';
      },
    ];
    result: OkAssetMenuRendererAction | null;
  };
  'ok:clipboard:write-text': { args: [text: string]; result: undefined };
  'ok:clipboard:copy-image': { args: [request: CopyImageRequest]; result: CopyImageResult };

  'ok:slides:dispatch': {
    args: [
      request:
        | { kind: 'plugin-status' }
        | { kind: 'plugin-install' }
        | { kind: 'preview'; command: SlidePreviewCommand }
        | { kind: 'cloud-open'; documentId: string; copy: SlidePreviewCopy },
    ];
    result:
      | OkSlidesPluginStatusResult
      | OkSlidesOpenResult
      | { kind: 'preview'; result: LocalSlidePreviewResult };
  };
  'ok:cloud:dispatch': {
    args: [request: CloudDispatchRequest];
    result: CloudDispatchResult;
  };
  'ok:bug-report:dispatch': {
    args: [request: OkBugReportRequest];
    result:
      | OkBugReportCreateResult
      | OkBugReportSendResult
      | OkBugReportCrashAckResult
      | OkBugReportCrashDumpAvailability
      | OkBugReportScreenshot
      | OkBugReportListResult
      | OkBugReportDeleteResult
      | OkAssetUploadResult
      | null;
  };
  'ok:brain:open-file-picker': { args: []; result: undefined };
  'ok:brain:check-target-exists': {
    args: [request: { brainPath?: string; kind: 'doc' | 'folder'; path: string }];
    result: CheckTargetExistsResult;
  };
  'ok:brain:restart-server': { args: [brainPath?: string]; result: OkServerRestartOutcome };
  'ok:fs:default-brains-root': { args: []; result: string };
  'ok:fs:folder-state': {
    args: [path: string];
    result: OkFolderState;
  };
  'ok:fs:find-enclosing-brain-root': {
    args: [path: string];
    result: FindEnclosingBrainRootResult | null;
  };
  'ok:brain:record-create-new-banner-shown': {
    args: [banner: CreateNewBannerKind];
    result: undefined;
  };
  'ok:window:open-note': {
    args: [
      request:
        | { kind: 'open'; path: string; entryPoint: NoteWindowEntryPoint }
        | { kind: 'dispatch-to-main'; action: OkNoteWindowMainAction },
    ];
    result:
      | { ok: true; outcome: 'created' | 'focused' }
      | { ok: false; reason: 'no-project' | 'invalid-request' }
      | OkNoteWindowMainActionResult;
  };
  'ok:update:dispatch': {
    args: [request: OkUpdateDispatchRequest];
    result: OkUpdateDispatchResult;
  };
  'ok:state:query': { args: []; result: Required<OkStateSnapshot> };
  'ok:state:reset-incompatible': { args: []; result: undefined };
  'ok:theme:applied': {
    args: [opts?: { reducedTransparency?: boolean; chrome?: OkChromeColors }];
    result: undefined;
  };
  'ok:startup:renderer-marks': {
    args: [marks: { pageListReadyMs: number; firstContentMs: number }];
    result: undefined;
  };
  'ok:mcp-wiring:confirm': {
    args: [request: McpWiringConfirmRequest];
    result: McpWiringConfirmResult;
  };
  'ok:mcp-wiring:skip': { args: []; result: McpWiringSkipResult };
  'ok:mcp-wiring:renderer-ready': { args: []; result: undefined };

  'ok:mcp-wiring:reconfigure': { args: []; result: boolean };
  'ok:spellcheck:toggle': { args: []; result: OkSpellingChange };

  'ok:integrations:dispatch': {
    args: [
      request:
        | { kind: 'status' }
        | ({ kind: 'set' } & IntegrationsSetRequest)
        | ({ kind: 'apply-batch' } & AgentIntegrationsApplyRequest),
    ];
    result: IntegrationsStatus | IntegrationsSetResult | AgentIntegrationsApplyResult;
  };

  'ok:brain-integrations:dispatch': {
    args: [request: { kind: 'status' } | ({ kind: 'set' } & BrainIntegrationsSetRequest)];
    result: BrainIntegrationsStatus | BrainIntegrationsSetResult;
  };

  'ok:editor:active-target-changed': {
    args: [target: EditorActiveTargetSnapshot];
    result: undefined;
  };
  'ok:editor:view-menu-state-changed': {
    args: [state: EditorViewMenuStateChange];
    result: undefined;
  };
  'ok:editor:server-capabilities-changed': {
    args: [capabilities: EditorServerCapabilitiesSnapshot];
    result: undefined;
  };
  'ok:editor:background-throttle': {
    args: [signal: { hasPendingWork: boolean }];
    result: undefined;
  };
  'ok:menu:dispatch': {
    args: [request: MenuDispatchRequest];
    result: MenuDispatchResult;
  };

  'ok:uninstall:dispatch': {
    args: [request: UninstallDispatchRequest];
    result: UninstallDispatchResult;
  };

  'ok:pty:create': {
    args: [
      opts: {
        cols: number;
        rows: number;
        launchCommand?: string | TerminalLaunchCommand;
        launchCli?: TerminalCli;
        cwd?: string;
      },
    ];
    result: OkPtyCreateResult;
  };
  'ok:pty:input': {
    args: [req: { ptyId: string; data: string }];
    result: undefined;
  };
  'ok:pty:resize': {
    args: [req: { ptyId: string; cols: number; rows: number }];
    result: undefined;
  };
  'ok:pty:kill': {
    args: [req: { ptyId: string }];
    result: undefined;
  };
  'ok:pty:drain': {
    args: [req: { ptyId: string; bytes: number }];
    result: undefined;
  };
  'ok:pty:list': {
    args: [];
    result: OkPtyListEntry[];
  };
  'ok:pty:adopt': {
    args: [req: { ptyId: string; start?: boolean }];
    result: OkPtyAdoptResult;
  };
  'ok:pty:set-meta': {
    args: [
      req: {
        ptyId: string;
        customLabel?: string | null;
        ordinal?: number;
        launch?: OkTerminalRestartLaunch | null;
        rerunOffered?: boolean;
      },
    ];
    result: undefined;
  };
  'ok:pty:set-order': {
    args: [req: { orderedPtyIds: string[] }];
    result: undefined;
  };
  'ok:terminal:claude-assist': {
    args: [req: { action: 'preflight' }];
    result: ClaudeReadiness;
  };
  'ok:terminal:cli-preflight': {
    args: [req: { cli: TerminalCli }];
    result: CliReadiness;
  };
  'ok:terminal:cli-installed-map': {
    args: [];
    result: Partial<Record<TerminalCli, boolean>>;
  };
  'ok:terminal:windows-shells': {
    args: [];
    result: OkWindowsTerminalShellsResult;
  };
  'ok:terminal:dock-state': {
    args: [];
    result: OkTerminalDockState;
  };
  'ok:terminal:set-dock-state': {
    args: [req: OkTerminalDockStateUpdate];
    result: OkTerminalDockStateWriteResult;
  };
  'ok:terminal:set-layout': {
    args: [req: OkTerminalLayoutWrite];
    result: OkTerminalDockStateWriteResult;
  };

  'ok:local-brains:dispatch': {
    args: [request: LocalBrainsRequestInput];
    result: LocalBrainsResult;
  };
  'ok:shell-window:dispatch': {
    args: [request: ShellWindowRequestInput];
    result: ShellWindowResult;
  };
  'ok:landing:dispatch': {
    args: [request: LandingRequestInput];
    result: LandingResult;
  };
  'ok:account:dispatch': {
    args: [request: AccountRequestInput];
    result: AccountResult;
  };
  'ok:lone-file:session': { args: []; result: LoneFileSessionResult };
  'ok:lone-file:open-link': {
    args: [request: LoneFileLinkRequestInput];
    result: LoneFileLinkOutcome;
  };
}
