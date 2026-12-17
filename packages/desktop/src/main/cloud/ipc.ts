import { randomUUID } from 'node:crypto';
import type {
  BackgroundHostAddresses,
  BackgroundHostIconPlace,
  BackgroundHostStatus,
  CloudLocalOnlyRefusal,
  CloudLocalRender,
  CloudSyncedOpenRefusal,
  OkAgentHostAnswer,
} from '@inkeep/openknowledge-core/desktop-bridge';
import type { AcpCatalogSuccess } from '@inkeep/openknowledge-core/schemas/api';
import { ControlError } from '@inkeep/openknowledge-core/server';
import type { FolderBindingManager } from '@inkeep/openknowledge-daemon/bindings';
import { type IpcMainInvokeEvent, ipcMain, type WebContents } from 'electron';
import { z } from 'zod';
import type {
  CloudAccountSignOut,
  CloudAccountState,
  CloudConvertAliasPreviewInput,
  CloudConvertAliasPreviewResult,
  CloudConvertPreview,
  CloudConvertReleaseResult,
  CloudConvertStartInput,
  CloudConvertStartResult,
  CloudConvertStatus,
  CloudFolderCommandResult,
  CloudFolderConfirmBranchesResult,
  CloudFolderGitCoverageResult,
  CloudFolderReviewItemContentResult,
  CloudFolderReviewRefusal,
  CloudFolderSafetyCommandResult,
  CloudFolderStageResult,
  CloudFolderStateEvent,
  CloudSignOutPending,
  CloudSignOutPendingChoice,
} from '../../shared/bridge-contract.ts';
import type { CloudDispatchRequest, CloudDispatchResult } from '../../shared/ipc-channels.ts';
import { createHandler } from '../../shared/ipc-handler.ts';
import { sendToRenderer } from '../../shared/ipc-send.ts';
import type { DesktopLogger } from '../desktop-logger.ts';
import { logIpcError } from '../ipc-log.ts';
import type { ShellWindowMain } from '../window-states/install.ts';
import type { AssetFileActions } from './asset-file-actions.ts';
import type { AssetLinkLeases } from './asset-link-leases.ts';
import type { AssetStatusRelay } from './asset-status-relay.ts';
import type { AssetWriter } from './asset-write.ts';
import type { FolderBranchRequests } from './branch-requests.ts';
import type { CloudCloseGuard } from './close-guard.ts';
import type { LocalOnlyFiles } from './local-only-files.ts';
import {
  type ShownCloudWindows,
  shownCloudBrainUnderSignedInAccount,
} from './shown-cloud-windows.ts';
import { NOTHING_PENDING, signOutPendingChoice } from './sign-out-uploads.ts';
import type { SyncedDiskFailure, SyncedFileActions } from './synced-file-actions.ts';
import type { CloudWindowLookup } from './types.ts';

const MAX_BRAIN_URL_LENGTH = 4096;
const MAX_SELECTION_FIELD_LENGTH = 4096;

const FolderBrainSchema = z.object({
  brainUrl: z.string().trim().min(1).max(MAX_BRAIN_URL_LENGTH),
});

const FolderRemoveSchema = FolderBrainSchema.extend({ confirmedFolder: z.string() });

const FolderActivitySchema = FolderBrainSchema.extend({
  rowId: z.string().trim().min(1).max(64),
});

const FolderExpectationSchema = FolderBrainSchema.extend({
  bindingId: z.string().trim().min(1).max(128),
  generation: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER),
});

const BranchSelectionSchema = z.strictObject({
  coverageRoot: z.string().max(MAX_SELECTION_FIELD_LENGTH),
  branchRef: z.string().min(1).max(MAX_SELECTION_FIELD_LENGTH),
});

const BranchSelectionsSchema = z.array(BranchSelectionSchema).max(256);

const ConfirmBranchesSchema = FolderExpectationSchema.extend({
  coverageRevision: z.string().min(1).max(128),
  selections: BranchSelectionsSchema,
});

const REVIEW_REVISION = /^[0-9a-f]{64}$/;
const MAX_REVIEW_KEY_LENGTH = 4096;
const MAX_MANUAL_CONTENT_LENGTH = 1024 * 1024;

const ReviewRevisionSchema = FolderExpectationSchema.extend({
  reviewId: z.string().trim().min(1).max(128),
  revision: z.string().regex(REVIEW_REVISION),
});

const ReviewPageSchema = FolderExpectationSchema.extend({
  revision: z.string().regex(REVIEW_REVISION).optional(),
  cursor: z.string().max(128).nullable().optional(),
});

const ReviewItemSchema = ReviewRevisionSchema.extend({
  itemKey: z.string().trim().min(1).max(MAX_REVIEW_KEY_LENGTH),
});

const ConflictChoiceSchema = FolderExpectationSchema.extend({
  conflictId: z.string().trim().min(1).max(MAX_REVIEW_KEY_LENGTH),
});

const StageChoiceSchema = ConflictChoiceSchema.extend({
  conflictRevision: z.string().trim().min(1).max(256),
  strategy: z.enum(['mine', 'cloud', 'both', 'content']),
  manualContent: z.string().max(MAX_MANUAL_CONTENT_LENGTH).optional(),
}).refine((value) => (value.strategy === 'content') === (value.manualContent !== undefined));

const BranchAnswerSchema = z.object({
  requestId: z.string().min(1).max(128),
  selections: BranchSelectionsSchema.nullable(),
});

const INVALID_FOLDER_REQUEST = 'That folder sync request is not valid.';

const INVALID_SAFETY_REQUEST: CloudFolderSafetyCommandResult = {
  ok: false,
  reason: 'invalid-request',
  message: INVALID_FOLDER_REQUEST,
  status: null,
};

const INVALID_GIT_COVERAGE_REQUEST: CloudFolderGitCoverageResult = {
  ok: false,
  reason: 'invalid-request',
  message: INVALID_FOLDER_REQUEST,
  status: null,
};

const INVALID_BRANCHES_REQUEST: CloudFolderConfirmBranchesResult = {
  ok: false,
  reason: 'invalid-request',
  message: INVALID_FOLDER_REQUEST,
  status: null,
  problems: [],
  coverageRevision: null,
};

const INVALID_REVIEW_REQUEST: CloudFolderReviewRefusal = {
  ok: false,
  reason: 'invalid-request',
  message: INVALID_FOLDER_REQUEST,
  status: null,
  review: null,
  staleReasons: [],
  missingVariants: [],
};

const INVALID_REVIEW_ITEM_REQUEST: CloudFolderReviewItemContentResult = {
  ok: false,
  reason: 'invalid-request',
  message: INVALID_FOLDER_REQUEST,
};

const INVALID_STAGE_REQUEST: CloudFolderStageResult = {
  ok: false,
  reason: 'invalid-request',
  message: INVALID_FOLDER_REQUEST,
  status: null,
};

type SafetyCommandKind = 'folder-reconnect' | 'folder-confirm-replacement' | 'folder-reenable';

type ReviewDispatchKind =
  | 'folder-review-status'
  | 'folder-review-page'
  | 'folder-review-refresh'
  | 'folder-review-keep-paused'
  | 'folder-review-resume'
  | 'folder-review-approve'
  | 'folder-review-reject'
  | 'folder-review-item'
  | 'folder-stage-choice'
  | 'folder-unstage-choice';

const FOLDER_ACCOUNT_REQUIRED = {
  ok: false,
  reason: 'signed-out',
  message: 'Sign in with the account shown in this window before changing folder sync.',
} as const;

export interface CloudIpcDeps {
  shownCloudBrain: ShownCloudWindows['brain'];
  signedInAccountOn: (brainUrl: string) => string | null;
  broadcastFolderState: (event: CloudFolderStateEvent) => void;
  folderBindings: FolderBindingManager;
  folderBranchRequests: Pick<FolderBranchRequests, 'answer'>;
  assetWriter: AssetWriter;
  assetFiles: AssetFileActions;
  syncedFiles: SyncedFileActions;
  localOnlyFiles: LocalOnlyFiles;
  assetStatus: Pick<AssetStatusRelay, 'seed'>;
  localRender: (webContentsId: number) => Promise<CloudLocalRender | null>;
  assetLinkLeases: AssetLinkLeases;
  logger: Pick<DesktopLogger, 'warn'>;
  closeGuard: Pick<CloudCloseGuard, 'decide'>;
  agentsEndpoint: (event: IpcMainInvokeEvent) => Promise<OkAgentHostAnswer>;
  agentsCatalog: () => Promise<AcpCatalogSuccess | null>;
  cloudOrigin: () => string | null;
  convert?: CloudConvertController;
  account: CloudAccountDeps;
  windowStatus: Pick<ShellWindowMain, 'statusForWindows' | 'onStatusForWindows'> | null;
  backgroundHost?: {
    start(): Promise<BackgroundHostStatus>;
    addresses(): BackgroundHostAddresses | null;
    showLog(): void;
    iconPlace(): Promise<BackgroundHostIconPlace | null>;
    openLoginItemsSettings(): Promise<void>;
  };
  broadcastBackgroundHost?: (status: BackgroundHostStatus) => void;
}

export interface CloudConvertController {
  preview(event: IpcMainInvokeEvent, interactive: boolean): Promise<CloudConvertPreview>;
  aliasPreview(
    event: IpcMainInvokeEvent,
    input: CloudConvertAliasPreviewInput,
  ): Promise<CloudConvertAliasPreviewResult>;
  start(event: IpcMainInvokeEvent, input: CloudConvertStartInput): Promise<CloudConvertStartResult>;
  status(event: IpcMainInvokeEvent): CloudConvertStatus | null;
  stop(event: IpcMainInvokeEvent): Promise<void>;
  dismiss(event: IpcMainInvokeEvent): Promise<void>;
  resume(event: IpcMainInvokeEvent): Promise<void>;
  release(brainUrl: string): Promise<CloudConvertReleaseResult>;
}

export interface CloudAccountDeps {
  isAppWindow: (event: IpcMainInvokeEvent) => boolean;
  state: () => Promise<CloudAccountState>;
  signOut: (pending: CloudSignOutPendingChoice) => Promise<CloudAccountSignOut>;
  signOutPending: () => Promise<CloudSignOutPending>;
}

interface FrameIdentity {
  readonly frameTreeNodeId: number;
}

function failureText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export function senderIsMainFrame(event: {
  readonly sender: { readonly mainFrame: FrameIdentity | null };
  readonly senderFrame: FrameIdentity | null;
}): boolean {
  const frame = event.senderFrame;
  const main = event.sender.mainFrame;
  return (
    frame !== null &&
    main !== null &&
    (frame === main || frame.frameTreeNodeId === main.frameTreeNodeId)
  );
}

async function runSafetyCommand(
  bindings: FolderBindingManager,
  kind: SafetyCommandKind,
  request: unknown,
): Promise<CloudFolderSafetyCommandResult> {
  const parsed = FolderExpectationSchema.safeParse(request);
  if (!parsed.success) return INVALID_SAFETY_REQUEST;
  const { brainUrl, bindingId, generation } = parsed.data;
  const expect = { bindingId, generation };
  switch (kind) {
    case 'folder-reconnect':
      return await bindings.reconnectRoot(brainUrl, expect);
    case 'folder-confirm-replacement':
      return await bindings.confirmRootReplacement(brainUrl, expect);
    case 'folder-reenable':
      return await bindings.reenableFolder(brainUrl, expect);
  }
}

async function runReviewCommand(
  bindings: FolderBindingManager,
  request: Extract<CloudDispatchRequest, { readonly kind: ReviewDispatchKind }>,
): Promise<Extract<CloudDispatchResult, { readonly kind: ReviewDispatchKind }>> {
  switch (request.kind) {
    case 'folder-review-status':
    case 'folder-review-refresh':
    case 'folder-review-keep-paused': {
      const parsed = FolderExpectationSchema.safeParse(request);
      if (!parsed.success) return { kind: request.kind, result: INVALID_REVIEW_REQUEST };
      const { brainUrl, bindingId, generation } = parsed.data;
      const expect = { bindingId, generation };
      if (request.kind === 'folder-review-status')
        return { kind: request.kind, result: await bindings.reviewStatus(brainUrl, expect) };
      if (request.kind === 'folder-review-refresh')
        return { kind: request.kind, result: await bindings.reviewRefresh(brainUrl, expect) };
      return { kind: request.kind, result: await bindings.reviewKeepPaused(brainUrl, expect) };
    }
    case 'folder-review-page': {
      const parsed = ReviewPageSchema.safeParse(request);
      if (!parsed.success) return { kind: request.kind, result: INVALID_REVIEW_REQUEST };
      const { brainUrl, ...page } = parsed.data;
      return { kind: request.kind, result: await bindings.reviewPage(brainUrl, page) };
    }
    case 'folder-review-resume':
    case 'folder-review-approve':
    case 'folder-review-reject': {
      const parsed = ReviewRevisionSchema.safeParse(request);
      if (!parsed.success) return { kind: request.kind, result: INVALID_REVIEW_REQUEST };
      const { brainUrl, ...exact } = parsed.data;
      if (request.kind === 'folder-review-resume')
        return { kind: request.kind, result: await bindings.reviewResume(brainUrl, exact) };
      if (request.kind === 'folder-review-reject')
        return { kind: request.kind, result: await bindings.reviewReject(brainUrl, exact) };
      return { kind: request.kind, result: await bindings.reviewApprove(brainUrl, exact) };
    }
    case 'folder-review-item': {
      const parsed = ReviewItemSchema.safeParse(request);
      if (!parsed.success) return { kind: request.kind, result: INVALID_REVIEW_ITEM_REQUEST };
      const { brainUrl, ...item } = parsed.data;
      return { kind: request.kind, result: await bindings.reviewItemContent(brainUrl, item) };
    }
    case 'folder-stage-choice': {
      const parsed = StageChoiceSchema.safeParse(request);
      if (!parsed.success) return { kind: request.kind, result: INVALID_STAGE_REQUEST };
      const { brainUrl, ...choice } = parsed.data;
      return { kind: request.kind, result: await bindings.stageConflictChoice(brainUrl, choice) };
    }
    case 'folder-unstage-choice': {
      const parsed = ConflictChoiceSchema.safeParse(request);
      if (!parsed.success) return { kind: request.kind, result: INVALID_STAGE_REQUEST };
      const { brainUrl, ...choice } = parsed.data;
      return {
        kind: request.kind,
        result: await bindings.unstageConflictChoice(brainUrl, choice),
      };
    }
  }
}

export function brainDisplayName(brainUrl: string): string {
  const segments = brainUrl.split('/').filter((segment) => segment.length > 0);
  return segments.at(-1) ?? 'Project';
}

function shownBrainName(
  runtime: CloudWindowLookup,
  event: IpcMainInvokeEvent,
  brainUrl: string,
): string {
  const spec = runtime.cloudWindowSpec(event.sender.id);
  return spec?.projectUrl === brainUrl && spec.projectName !== ''
    ? spec.projectName
    : brainDisplayName(brainUrl);
}

function senderBrainUrl(runtime: CloudWindowLookup, event: IpcMainInvokeEvent): string | null {
  return runtime.cloudWindowSpec(event.sender.id)?.projectUrl ?? null;
}

const NOT_THIS_WINDOWS_BRAIN = "Folder sync actions can only access this window's brain.";

function cloudWindowOwnsBrain(
  runtime: CloudWindowLookup,
  webContentsId: number,
  brainUrl: string,
): boolean {
  return runtime.cloudWindowSpec(webContentsId)?.projectUrl === brainUrl;
}

export function broadcastCloudFolderState(
  runtime: CloudWindowLookup | null,
  windows: Iterable<{ webContents: Pick<WebContents, 'id' | 'isDestroyed' | 'send'> }>,
  event: CloudFolderStateEvent,
): void {
  if (runtime === null) return;
  for (const win of windows) {
    if (win.webContents.isDestroyed()) continue;
    if (!cloudWindowOwnsBrain(runtime, win.webContents.id, event.projectUrl)) continue;
    sendToRenderer(win.webContents, 'ok:cloud:folder-state', event);
  }
}

const DISPATCH_COMMAND_TARGET = {
  'agents-endpoint': 'sender',
  'agents-catalog': 'sender',
  'account-state': 'sender',
  'account-sign-out': 'sender',
  'account-sign-out-pending': 'sender',
  'suggest-folder': 'project',
  'bind-folder': 'project',
  'unbind-folder': 'project',
  'folder-remove': 'project',
  'open-folder': 'project',
  'get-folder-state': 'project',
  'folder-retry-doc': 'project',
  'folder-repair-doc': 'project',
  'folder-resolve-doc': 'project',
  'folder-conflict-content': 'project',
  'folder-history': 'project',
  'folder-repair': 'project',
  'folder-retry': 'project',
  'folder-change': 'project',
  'folder-mark-seen': 'project',
  'folder-dismiss-activity': 'project',
  'folder-safety-status': 'project',
  'folder-reconnect': 'project',
  'folder-confirm-replacement': 'project',
  'folder-reenable': 'project',
  'folder-retired': 'project',
  'folder-git-coverage': 'project',
  'folder-confirm-branches': 'project',
  'folder-review-status': 'project',
  'folder-review-page': 'project',
  'folder-review-refresh': 'project',
  'folder-review-keep-paused': 'project',
  'folder-review-resume': 'project',
  'folder-review-approve': 'project',
  'folder-review-reject': 'project',
  'folder-review-item': 'project',
  'folder-stage-choice': 'project',
  'folder-unstage-choice': 'project',
  'folder-branch-answer': 'sender',
  'asset-write': 'sender',
  'asset-remove': 'sender',
  'asset-reveal': 'sender',
  'synced-open': 'sender',
  'synced-reveal': 'sender',
  'local-only-list': 'sender',
  'local-only-open': 'sender',
  'asset-retry': 'sender',
  'asset-status-seed': 'sender',
  'local-render': 'sender',
  'asset-link-lease': 'sender',
  'background-host-status': 'sender',
  'background-host-start': 'sender',
  'background-host-addresses': 'sender',
  'background-host-show-log': 'sender',
  'background-host-icon-place': 'sender',
  'background-host-open-login-items': 'sender',
  'close-decision': 'sender',
  'convert-preview': 'sender',
  'convert-alias-preview': 'sender',
  'convert-start': 'sender',
  'convert-status': 'sender',
  'convert-stop': 'sender',
  'convert-dismiss': 'sender',
  'convert-resume': 'sender',
  'convert-release': 'project',
} satisfies Record<CloudDispatchRequest['kind'], 'project' | 'sender'>;

const RETRY_REFUSED: CloudFolderCommandResult = {
  ok: false,
  reason: 'error',
  message: 'Only a cloud window can retry one of its files.',
};

function retryAssetFrom(
  folderBindings: Pick<FolderBindingManager, 'retryAsset'>,
  brainUrl: string | null,
  relPath: unknown,
): Promise<CloudFolderCommandResult> {
  if (brainUrl === null || typeof relPath !== 'string' || relPath.length === 0) {
    return Promise.resolve(RETRY_REFUSED);
  }
  return folderBindings.retryAsset(brainUrl, relPath);
}

function invalidProjectRequest(kind: CloudDispatchRequest['kind']): CloudDispatchResult {
  switch (kind) {
    case 'folder-remove':
      return {
        kind,
        result: {
          ok: false,
          reason: 'error',
          message: 'A brain address and confirmed folder are required.',
        },
      };
    case 'unbind-folder':
      return {
        kind,
        result: { ok: false, reason: 'error', message: 'A brain address is required.' },
      };
    case 'folder-dismiss-activity':
      throw new Error(INVALID_FOLDER_REQUEST);
    case 'folder-safety-status':
    case 'folder-reconnect':
    case 'folder-confirm-replacement':
    case 'folder-reenable':
      return { kind, result: INVALID_SAFETY_REQUEST };
    case 'folder-retired':
      return { kind, result: [] };
    case 'folder-git-coverage':
      return { kind, result: INVALID_GIT_COVERAGE_REQUEST };
    case 'folder-confirm-branches':
      return { kind, result: INVALID_BRANCHES_REQUEST };
    case 'folder-review-status':
    case 'folder-review-page':
    case 'folder-review-refresh':
    case 'folder-review-keep-paused':
    case 'folder-review-resume':
    case 'folder-review-approve':
    case 'folder-review-reject':
      return { kind, result: INVALID_REVIEW_REQUEST };
    case 'folder-review-item':
      return { kind, result: INVALID_REVIEW_ITEM_REQUEST };
    case 'folder-stage-choice':
    case 'folder-unstage-choice':
      return { kind, result: INVALID_STAGE_REQUEST };
    default:
      throw new Error(NOT_THIS_WINDOWS_BRAIN);
  }
}

function admitFolderSetup(
  deps: Pick<CloudIpcDeps, 'logger'>,
  event: IpcMainInvokeEvent,
  kind: 'suggest-folder' | 'bind-folder',
): boolean {
  if (senderIsMainFrame(event)) return true;
  deps.logger.warn(
    { event: 'desktop-cloud-folder-setup-declined', kind, reason: 'subframe' },
    'cloud folder setup request declined',
  );
  return false;
}

function issueFields(error: z.ZodError): string {
  return error.issues.map((issue) => `${issue.path.join('.') || '(root)'}:${issue.code}`).join(' ');
}

const FILE_REFUSAL_HANDLERS = {
  'synced-reveal': 'syncedReveal',
  'synced-open': 'syncedOpen',
  'local-only-list': 'localOnlyList',
  'local-only-open': 'localOnlyOpen',
} as const;

const ROUTINE_LOCAL_ONLY_LIST_REFUSALS: ReadonlySet<CloudLocalOnlyRefusal> = new Set([
  'not-bound',
  'not-found',
  'folder-missing',
]);

function logFileActionRefusal(
  kind: keyof typeof FILE_REFUSAL_HANDLERS,
  reason: CloudSyncedOpenRefusal | CloudLocalOnlyRefusal,
  invalid: z.ZodError | undefined,
  failure: SyncedDiskFailure | undefined,
): void {
  logIpcError({
    event: 'ipc.error',
    channel: 'ok:cloud:dispatch',
    reason,
    handler: FILE_REFUSAL_HANDLERS[kind],
    details: {
      request: kind,
      ...(invalid === undefined ? {} : { fields: issueFields(invalid) }),
      ...failure,
    },
  });
}

export function registerCloudIpc(runtime: CloudWindowLookup, deps: CloudIpcDeps): () => void {
  const register = createHandler(ipcMain);
  const statusForWindows = () => deps.windowStatus?.statusForWindows() ?? null;

  register('ok:cloud:dispatch', async (event, incoming) => {
    if (
      deps.cloudOrigin() === null &&
      !incoming.kind.startsWith('background-host-') &&
      incoming.kind !== 'close-decision' &&
      incoming.kind !== 'agents-catalog' &&
      incoming.kind !== 'agents-endpoint'
    )
      throw new Error(
        'Local brains only. Set OK_CLOUD_ORIGIN, then quit OpenKnowledge-OSS completely, including the menu bar or tray icon, and reopen to connect Cloud.',
      );
    let request = incoming;
    if (DISPATCH_COMMAND_TARGET[incoming.kind] === 'project') {
      const parsed = FolderBrainSchema.safeParse(incoming);
      if (!parsed.success) return invalidProjectRequest(incoming.kind);
      const setup = incoming.kind === 'suggest-folder' || incoming.kind === 'bind-folder';
      if (
        !cloudWindowOwnsBrain(runtime, event.sender.id, parsed.data.brainUrl) ||
        (setup && incoming.brainUrl !== parsed.data.brainUrl)
      ) {
        throw new Error(NOT_THIS_WINDOWS_BRAIN);
      }
      request = { ...incoming, ...parsed.data };
    }
    switch (request.kind) {
      case 'agents-endpoint':
        return { kind: 'agents-endpoint' as const, result: await deps.agentsEndpoint(event) };
      case 'agents-catalog':
        return { kind: 'agents-catalog' as const, result: await deps.agentsCatalog() };
      case 'account-state':
        return { kind: 'account-state' as const, result: await deps.account.state() };
      case 'account-sign-out':
        return {
          kind: 'account-sign-out' as const,
          result: deps.account.isAppWindow(event)
            ? await deps.account.signOut(signOutPendingChoice(request.pending))
            : {
                account: await deps.account.state(),
                outcome: 'kept-on-device' as const,
                uploadsKept: false,
              },
        };
      case 'account-sign-out-pending':
        return {
          kind: 'account-sign-out-pending' as const,
          result: deps.account.isAppWindow(event)
            ? await deps.account.signOutPending()
            : NOTHING_PENDING,
        };
      case 'suggest-folder': {
        if (!admitFolderSetup(deps, event, request.kind)) {
          return {
            kind: 'suggest-folder' as const,
            result: { ok: false as const, reason: 'lookup' as const },
          };
        }
        try {
          return {
            kind: 'suggest-folder' as const,
            result: await deps.folderBindings.suggestFolder(
              request.brainUrl,
              shownBrainName(runtime, event, request.brainUrl),
            ),
          };
        } catch (error) {
          if (error instanceof ControlError && error.code === 'unsupported') {
            return {
              kind: 'suggest-folder' as const,
              result: { ok: false as const, reason: 'unavailable' as const },
            };
          }
          throw error;
        }
      }
      case 'bind-folder':
        return {
          kind: 'bind-folder' as const,
          result: admitFolderSetup(deps, event, request.kind)
            ? await deps.folderBindings.bind(
                request.brainUrl,
                shownBrainName(runtime, event, request.brainUrl),
                request.folder,
              )
            : { ok: false as const, reason: 'error' as const, message: '' },
        };
      case 'folder-remove': {
        const input = FolderRemoveSchema.safeParse(request);
        if (!input.success) return invalidProjectRequest(request.kind);
        const shown = shownCloudBrainUnderSignedInAccount(
          deps.shownCloudBrain(event.sender.id),
          deps.signedInAccountOn(input.data.brainUrl),
        );
        if (shown === null) {
          deps.logger.warn(
            { event: 'desktop-cloud-folder-account-declined', kind: 'folder-remove' },
            'cloud folder request declined',
          );
          return { kind: 'folder-remove' as const, result: FOLDER_ACCOUNT_REQUIRED };
        }
        return {
          kind: 'folder-remove' as const,
          result: await deps.folderBindings.remove(
            input.data.brainUrl,
            randomUUID(),
            input.data.confirmedFolder,
          ),
        };
      }
      case 'unbind-folder': {
        const shown = shownCloudBrainUnderSignedInAccount(
          deps.shownCloudBrain(event.sender.id),
          deps.signedInAccountOn(request.brainUrl),
        );
        if (shown === null) {
          deps.logger.warn(
            { event: 'desktop-cloud-folder-account-declined', kind: 'unbind-folder' },
            'cloud folder request declined',
          );
          return { kind: 'unbind-folder' as const, result: FOLDER_ACCOUNT_REQUIRED };
        }
        return {
          kind: 'unbind-folder' as const,
          result: await deps.folderBindings.turnOff(request.brainUrl),
        };
      }
      case 'open-folder':
        return {
          kind: 'open-folder' as const,
          result: await deps.folderBindings.openFolder(request.brainUrl),
        };
      case 'get-folder-state':
        return {
          kind: 'get-folder-state' as const,
          result: deps.folderBindings.getState(request.brainUrl),
        };
      case 'folder-retry-doc':
        return {
          kind: 'folder-retry-doc' as const,
          result: await deps.folderBindings.retryDoc(request.brainUrl, request.path),
        };
      case 'folder-repair-doc':
        return {
          kind: 'folder-repair-doc' as const,
          result: await deps.folderBindings.repairDoc(request.brainUrl, request.path),
        };
      case 'folder-resolve-doc':
        return {
          kind: 'folder-resolve-doc' as const,
          result: await deps.folderBindings.resolveDoc(
            request.brainUrl,
            request.path,
            request.resolution,
            request.revision,
          ),
        };
      case 'folder-conflict-content':
        return {
          kind: 'folder-conflict-content' as const,
          result: await deps.folderBindings.conflictContent(request.brainUrl, request.path),
        };
      case 'folder-history':
        return {
          kind: 'folder-history' as const,
          result: await deps.folderBindings.history(request.brainUrl),
        };
      case 'folder-repair':
        return {
          kind: 'folder-repair' as const,
          result: await deps.folderBindings.repairFolder(request.brainUrl),
        };
      case 'folder-retry':
        await deps.folderBindings.retryFolder(request.brainUrl);
        return { kind: 'folder-retry' as const, result: null };
      case 'folder-change':
        return {
          kind: 'folder-change' as const,
          result: await deps.folderBindings.change(
            request.brainUrl,
            shownBrainName(runtime, event, request.brainUrl),
          ),
        };
      case 'folder-mark-seen':
        await deps.folderBindings.markSeen(request.brainUrl);
        return { kind: 'folder-mark-seen' as const, result: null };
      case 'folder-dismiss-activity': {
        const parsed = FolderActivitySchema.safeParse(request);
        if (!parsed.success) throw new Error(INVALID_FOLDER_REQUEST);
        await deps.folderBindings.dismissActivity(parsed.data.brainUrl, parsed.data.rowId);
        return { kind: 'folder-dismiss-activity' as const, result: null };
      }
      case 'folder-safety-status':
        return {
          kind: 'folder-safety-status' as const,
          result: await deps.folderBindings.safetyStatus(request.brainUrl),
        };
      case 'folder-reconnect':
      case 'folder-confirm-replacement':
      case 'folder-reenable':
        return {
          kind: request.kind,
          result: await runSafetyCommand(deps.folderBindings, request.kind, request),
        };
      case 'folder-retired':
        return {
          kind: 'folder-retired' as const,
          result: await deps.folderBindings.retiredFolders(request.brainUrl),
        };
      case 'folder-git-coverage':
        return {
          kind: 'folder-git-coverage' as const,
          result: await deps.folderBindings.gitCoverage(request.brainUrl),
        };
      case 'folder-confirm-branches': {
        const parsed = ConfirmBranchesSchema.safeParse(request);
        if (!parsed.success)
          return { kind: 'folder-confirm-branches' as const, result: INVALID_BRANCHES_REQUEST };
        const { brainUrl, ...confirmation } = parsed.data;
        return {
          kind: 'folder-confirm-branches' as const,
          result: await deps.folderBindings.confirmGitCoverage(brainUrl, confirmation),
        };
      }
      case 'folder-review-status':
      case 'folder-review-page':
      case 'folder-review-refresh':
      case 'folder-review-keep-paused':
      case 'folder-review-resume':
      case 'folder-review-approve':
      case 'folder-review-reject':
      case 'folder-review-item':
      case 'folder-stage-choice':
      case 'folder-unstage-choice':
        return await runReviewCommand(deps.folderBindings, request);
      case 'folder-branch-answer': {
        const parsed = BranchAnswerSchema.safeParse(request);
        if (parsed.success) deps.folderBranchRequests.answer(event.sender.id, parsed.data);
        return { kind: 'folder-branch-answer' as const, result: null };
      }
      case 'asset-write':
        return {
          kind: 'asset-write' as const,
          result: await deps.assetWriter.write(senderBrainUrl(runtime, event), request),
        };
      case 'asset-remove':
        return {
          kind: 'asset-remove' as const,
          result: await deps.assetFiles.remove(senderBrainUrl(runtime, event), request),
        };
      case 'asset-reveal':
        return {
          kind: 'asset-reveal' as const,
          result: await deps.assetFiles.reveal(senderBrainUrl(runtime, event), request),
        };
      case 'synced-reveal': {
        const { result, invalid, failure } = await deps.syncedFiles.reveal(
          event.sender.id,
          request,
        );
        if (!result.ok) logFileActionRefusal('synced-reveal', result.reason, invalid, failure);
        return { kind: 'synced-reveal' as const, result };
      }
      case 'synced-open': {
        const { result, invalid, failure } = await deps.syncedFiles.open(event.sender.id, request);
        if (!result.ok) logFileActionRefusal('synced-open', result.reason, invalid, failure);
        return { kind: 'synced-open' as const, result };
      }
      case 'local-only-list': {
        const { result, invalid, failure } = await deps.localOnlyFiles.list(
          senderBrainUrl(runtime, event),
          request,
        );
        if (!result.ok && !ROUTINE_LOCAL_ONLY_LIST_REFUSALS.has(result.reason)) {
          logFileActionRefusal('local-only-list', result.reason, invalid, failure);
        }
        return { kind: 'local-only-list' as const, result };
      }
      case 'local-only-open': {
        const { result, invalid, failure } = await deps.localOnlyFiles.open(
          senderBrainUrl(runtime, event),
          request,
        );
        if (!result.ok) logFileActionRefusal('local-only-open', result.reason, invalid, failure);
        return { kind: 'local-only-open' as const, result };
      }
      case 'asset-retry':
        return {
          kind: 'asset-retry' as const,
          result: await retryAssetFrom(
            deps.folderBindings,
            senderBrainUrl(runtime, event),
            request.relPath,
          ),
        };
      case 'asset-status-seed':
        return {
          kind: 'asset-status-seed' as const,
          result: deps.assetStatus.seed(senderBrainUrl(runtime, event)),
        };
      case 'local-render':
        return { kind: 'local-render' as const, result: await deps.localRender(event.sender.id) };
      case 'asset-link-lease':
        return {
          kind: 'asset-link-lease' as const,
          result: deps.assetLinkLeases.decide(
            event.sender,
            senderBrainUrl(runtime, event),
            request,
          ),
        };
      case 'background-host-status':
        return {
          kind: 'background-host-status' as const,
          result: statusForWindows(),
        };
      case 'background-host-start':
        try {
          await deps.backgroundHost?.start();
          return {
            kind: 'background-host-start' as const,
            result: statusForWindows(),
          };
        } catch (error) {
          return {
            kind: 'background-host-start' as const,
            result: null,
            failed: failureText(error),
          };
        }
      case 'background-host-addresses':
        return {
          kind: 'background-host-addresses' as const,
          result: deps.backgroundHost?.addresses() ?? null,
        };
      case 'background-host-show-log':
        deps.backgroundHost?.showLog();
        return { kind: 'background-host-show-log' as const, result: null };
      case 'background-host-icon-place':
        return {
          kind: 'background-host-icon-place' as const,
          result: (await deps.backgroundHost?.iconPlace()) ?? null,
        };
      case 'background-host-open-login-items':
        await deps.backgroundHost?.openLoginItemsSettings();
        return { kind: 'background-host-open-login-items' as const, result: null };
      case 'close-decision':
        return {
          kind: 'close-decision' as const,
          result: deps.closeGuard.decide(event.sender.id, request.decision),
        };
      case 'convert-preview':
        return {
          kind: 'convert-preview' as const,
          result: deps.convert
            ? await deps.convert.preview(event, request.interactive)
            : { ok: false as const, reason: 'not-cloud-edition' as const },
        };
      case 'convert-alias-preview':
        return {
          kind: 'convert-alias-preview' as const,
          result: deps.convert
            ? await deps.convert.aliasPreview(event, request.input)
            : { ok: false as const, reason: 'failed' as const },
        };
      case 'convert-start':
        return {
          kind: 'convert-start' as const,
          result: deps.convert
            ? await deps.convert.start(event, request.input)
            : { ok: false as const, reason: 'not-local-project' as const },
        };
      case 'convert-status':
        return {
          kind: 'convert-status' as const,
          result: deps.convert ? deps.convert.status(event) : null,
        };
      case 'convert-stop':
        await deps.convert?.stop(event);
        return { kind: 'convert-stop' as const, result: null };
      case 'convert-dismiss':
        await deps.convert?.dismiss(event);
        return { kind: 'convert-dismiss' as const, result: null };
      case 'convert-resume':
        await deps.convert?.resume(event);
        return { kind: 'convert-resume' as const, result: null };
      case 'convert-release':
        return {
          kind: 'convert-release' as const,
          result: deps.convert
            ? await deps.convert.release(request.brainUrl)
            : { ok: true as const, folder: null },
        };
    }
  });

  const unsubscribeFolder =
    deps.cloudOrigin() === null
      ? undefined
      : deps.folderBindings.onState((event) => {
          deps.broadcastFolderState(event);
        });

  const unsubscribeHost = deps.windowStatus?.onStatusForWindows((status) =>
    deps.broadcastBackgroundHost?.(status),
  );

  return () => {
    unsubscribeFolder?.();
    unsubscribeHost?.();
    ipcMain.removeHandler('ok:cloud:dispatch');
  };
}
