import type {
  CloudFolderConflictStrategy,
  CloudFolderResolution,
} from '@inkeep/openknowledge-core/desktop-bridge';
import { AdmissionReplicaRetentionError } from '../admission-retention.ts';
import type { FolderSyncStateError } from '../custody-preservation.ts';
import type {
  DaemonEvent,
  LinkLease,
  LinkRemoval,
  StatusInheritance,
  SyncCoordinator,
  SyncMode,
  UploadEndMode,
  UploadNowHandoff,
} from '../index.ts';
import { defaultBackupsRoot } from '../state-dir.ts';
import { isFolderRelPath, type SyncedItem } from '../synced-location.ts';
import { type BindingRetirementCause, isBindingRetirementCause } from './binding-retirement.ts';
import {
  type BrainRequestGrant,
  type BrainRequestMessage,
  FolderRequestPacer,
} from './brain-request-pacing.ts';
import { readFolderMessage, writeFolderMessage } from './folder-messages.ts';
import { MAX_BINDING_ID_LENGTH } from './folder-safety.ts';

export type FolderCommand =
  | { kind: 'retry-doc'; documentPath: string }
  | { kind: 'recheck-upload'; relPath: string }
  | { kind: 'repair-doc'; documentPath: string }
  | {
      kind: 'resolve-doc';
      documentPath: string;
      resolution: CloudFolderResolution;
      revision?: string;
    }
  | { kind: 'conflict-content'; documentPath: string }
  | { kind: 'history' }
  | { kind: 'repair-folder' }
  | { kind: 'rescan' }
  | ({ kind: 'upload-now' } & UploadNowHandoff)
  | ({ kind: 'remove-links' } & LinkRemoval)
  | ({ kind: 'lease-links' } & LinkLease)
  | ({ kind: 'release-links' } & LinkLease)
  | ({ kind: 'inherit-statuses' } & StatusInheritance)
  | { kind: 'reconcile' }
  | { kind: 'start-now' }
  | { kind: 'drain-check' }
  | { kind: 'end-uploads'; mode: UploadEndMode }
  | { kind: 'local-copy'; relPath: string }
  | { kind: 'local-copies' }
  | { kind: 'safety-status' }
  | { kind: 'reconnect-root'; bindingId: string; expectedGeneration: number }
  | { kind: 'confirm-root-replacement'; bindingId: string; expectedGeneration: number }
  | { kind: 'disable-binding'; cause: BindingRetirementCause }
  | { kind: 'reenable-binding'; bindingId: string; expectedGeneration: number }
  | { kind: 'git-coverage' }
  | {
      kind: 'confirm-git-coverage';
      bindingId: string;
      expectedGeneration: number;
      coverageRevision: string;
      selections: readonly FolderBranchSelection[];
    }
  | { kind: 'review-status'; bindingId: string; expectedGeneration: number }
  | {
      kind: 'review-page';
      bindingId: string;
      expectedGeneration: number;
      revision?: string;
      cursor?: string | null;
    }
  | { kind: 'review-refresh'; bindingId: string; expectedGeneration: number }
  | { kind: 'review-keep-paused'; bindingId: string; expectedGeneration: number }
  | {
      kind: 'review-resume';
      bindingId: string;
      expectedGeneration: number;
      reviewId: string;
      revision: string;
    }
  | {
      kind: 'review-approve';
      bindingId: string;
      expectedGeneration: number;
      reviewId: string;
      revision: string;
    }
  | {
      kind: 'review-reject';
      bindingId: string;
      expectedGeneration: number;
      reviewId: string;
      revision: string;
    }
  | {
      kind: 'stage-conflict-choice';
      bindingId: string;
      expectedGeneration: number;
      conflictId: string;
      conflictRevision: string;
      strategy: CloudFolderConflictStrategy;
      manualContent?: string;
    }
  | {
      kind: 'unstage-conflict-choice';
      bindingId: string;
      expectedGeneration: number;
      conflictId: string;
    }
  | {
      kind: 'review-item-content';
      bindingId: string;
      expectedGeneration?: number;
      reviewId: string;
      revision: string;
      itemKey: string;
    }
  | { kind: 'synced-location'; item: SyncedItem };

interface FolderBranchSelection {
  coverageRoot: string;
  branchRef: string;
}

const FOLDER_COMMAND_KINDS: ReadonlySet<FolderCommand['kind']> = new Set([
  'retry-doc',
  'recheck-upload',
  'repair-doc',
  'resolve-doc',
  'conflict-content',
  'history',
  'repair-folder',
  'rescan',
  'upload-now',
  'remove-links',
  'lease-links',
  'release-links',
  'inherit-statuses',
  'reconcile',
  'start-now',
  'drain-check',
  'end-uploads',
  'local-copy',
  'local-copies',
  'safety-status',
  'reconnect-root',
  'confirm-root-replacement',
  'disable-binding',
  'reenable-binding',
  'git-coverage',
  'confirm-git-coverage',
  'review-status',
  'review-page',
  'review-refresh',
  'review-keep-paused',
  'review-resume',
  'review-approve',
  'review-reject',
  'stage-conflict-choice',
  'unstage-conflict-choice',
  'review-item-content',
  'synced-location',
]);

const MAX_CONFLICT_ID_LENGTH = 4096;

const MAX_CONFLICT_REVISION_LENGTH = 256;

const MAX_ITEM_KEY_LENGTH = 4096;

const MAX_MANUAL_CONTENT_BYTES = 8 * 1024 * 1024;

const CONFLICT_STRATEGIES: ReadonlySet<string> = new Set(['mine', 'cloud', 'both', 'content']);

const MAX_COVERAGE_REVISION_LENGTH = 128;
const MAX_BRANCH_SELECTIONS = 256;
const MAX_SELECTION_FIELD_LENGTH = 4096;

const MAX_REVIEW_ID_LENGTH = 128;

const MAX_REVIEW_CURSOR_LENGTH = 128;

const REVIEW_REVISION = /^[0-9a-f]{64}$/;

function isFolderCommand(value: unknown): value is FolderCommand {
  if (typeof value !== 'object' || value === null) return false;
  const kind = (value as { kind?: unknown }).kind;
  return typeof kind === 'string' && (FOLDER_COMMAND_KINDS as ReadonlySet<string>).has(kind);
}

function isRootCommandPayload(command: { readonly kind: string }): boolean {
  const { bindingId, expectedGeneration } = command as {
    bindingId?: unknown;
    expectedGeneration?: unknown;
  };
  return (
    typeof bindingId === 'string' &&
    bindingId.trim() !== '' &&
    bindingId.length <= MAX_BINDING_ID_LENGTH &&
    typeof expectedGeneration === 'number' &&
    Number.isSafeInteger(expectedGeneration) &&
    expectedGeneration >= 0
  );
}

function isBranchSelection(value: unknown): value is FolderBranchSelection {
  if (typeof value !== 'object' || value === null) return false;
  const { coverageRoot, branchRef } = value as { coverageRoot?: unknown; branchRef?: unknown };
  return (
    typeof coverageRoot === 'string' &&
    coverageRoot.length <= MAX_SELECTION_FIELD_LENGTH &&
    typeof branchRef === 'string' &&
    branchRef !== '' &&
    branchRef.length <= MAX_SELECTION_FIELD_LENGTH
  );
}

function isGitCoverageConfirmation(command: { readonly kind: string }): boolean {
  const { coverageRevision, selections } = command as {
    coverageRevision?: unknown;
    selections?: unknown;
  };
  return (
    isRootCommandPayload(command) &&
    typeof coverageRevision === 'string' &&
    coverageRevision !== '' &&
    coverageRevision.length <= MAX_COVERAGE_REVISION_LENGTH &&
    Array.isArray(selections) &&
    selections.length <= MAX_BRANCH_SELECTIONS &&
    selections.every(isBranchSelection)
  );
}

function isReviewRevisionPayload(command: { readonly kind: string }): boolean {
  const { reviewId, revision } = command as { reviewId?: unknown; revision?: unknown };
  return (
    isRootCommandPayload(command) &&
    typeof reviewId === 'string' &&
    reviewId.trim() !== '' &&
    reviewId.length <= MAX_REVIEW_ID_LENGTH &&
    typeof revision === 'string' &&
    REVIEW_REVISION.test(revision)
  );
}

function isReviewPagePayload(command: { readonly kind: string }): boolean {
  const { revision, cursor } = command as { revision?: unknown; cursor?: unknown };
  return (
    isRootCommandPayload(command) &&
    (revision === undefined || (typeof revision === 'string' && REVIEW_REVISION.test(revision))) &&
    (cursor === undefined ||
      cursor === null ||
      (typeof cursor === 'string' && cursor.length <= MAX_REVIEW_CURSOR_LENGTH))
  );
}

function boundedId(value: unknown, max: number): value is string {
  return typeof value === 'string' && value.trim() !== '' && value.length <= max;
}

function isStagePayload(command: { readonly kind: string }): boolean {
  const { conflictId, conflictRevision, strategy, manualContent } = command as {
    conflictId?: unknown;
    conflictRevision?: unknown;
    strategy?: unknown;
    manualContent?: unknown;
  };
  if (!isRootCommandPayload(command)) return false;
  if (!boundedId(conflictId, MAX_CONFLICT_ID_LENGTH)) return false;
  if (!boundedId(conflictRevision, MAX_CONFLICT_REVISION_LENGTH)) return false;
  if (typeof strategy !== 'string' || !CONFLICT_STRATEGIES.has(strategy)) return false;
  if (strategy !== 'content') return manualContent === undefined;
  return (
    typeof manualContent === 'string' &&
    Buffer.byteLength(manualContent, 'utf8') <= MAX_MANUAL_CONTENT_BYTES
  );
}

function isItemContentPayload(command: { readonly kind: string }): boolean {
  const { bindingId, expectedGeneration, reviewId, revision, itemKey } = command as {
    bindingId?: unknown;
    expectedGeneration?: unknown;
    reviewId?: unknown;
    revision?: unknown;
    itemKey?: unknown;
  };
  return (
    boundedId(bindingId, MAX_BINDING_ID_LENGTH) &&
    (expectedGeneration === undefined ||
      (typeof expectedGeneration === 'number' &&
        Number.isSafeInteger(expectedGeneration) &&
        expectedGeneration >= 0)) &&
    boundedId(reviewId, MAX_REVIEW_ID_LENGTH) &&
    typeof revision === 'string' &&
    REVIEW_REVISION.test(revision) &&
    boundedId(itemKey, MAX_ITEM_KEY_LENGTH)
  );
}

function hasValidPayload(command: FolderCommand): boolean {
  switch (command.kind) {
    case 'recheck-upload':
      return typeof command.relPath === 'string' && isFolderRelPath(command.relPath);
    case 'reconnect-root':
    case 'confirm-root-replacement':
    case 'review-status':
    case 'review-refresh':
    case 'review-keep-paused':
    case 'reenable-binding':
      return isRootCommandPayload(command);
    case 'review-page':
      return isReviewPagePayload(command);
    case 'review-resume':
    case 'review-approve':
    case 'review-reject':
      return isReviewRevisionPayload(command);
    case 'stage-conflict-choice':
      return isStagePayload(command);
    case 'unstage-conflict-choice':
      return (
        isRootCommandPayload(command) &&
        boundedId((command as { conflictId?: unknown }).conflictId, MAX_CONFLICT_ID_LENGTH)
      );
    case 'review-item-content':
      return isItemContentPayload(command);
    case 'disable-binding':
      return isBindingRetirementCause((command as { cause?: unknown }).cause);
    case 'confirm-git-coverage':
      return isGitCoverageConfirmation(command);
    default:
      return true;
  }
}

interface FolderHostInitMessage {
  type: 'init';
  folder: string;
  projectDir?: string;
  serverUrl: string;
  workspaceId: string;
  stateDir: string;
  mode: SyncMode;
  headers: Record<string, string> | null;
  principalId: string | null;
}

interface FolderHostCredentialMessage {
  type: 'credential';
  headers: Record<string, string> | null;
  principalId: string | null;
}

interface FolderHostShutdownMessage {
  type: 'shutdown';
  oweEnds?: true;
}

interface FolderHostCommandMessage {
  type: 'command';
  id: string;
  command: FolderCommand;
}

export type FolderHostIncomingMessage =
  | BrainRequestGrant
  | FolderHostInitMessage
  | FolderHostCredentialMessage
  | FolderHostCommandMessage
  | FolderHostShutdownMessage;

export type FolderHostErrorKind =
  | 'locked'
  | 'auth'
  | 'cap'
  | 'folder-missing'
  | 'host-too-old'
  | `state-${FolderSyncStateError['kind']}`
  | 'startup';

interface FolderHostReadyMessage {
  type: 'ready';
}

interface FolderHostEventMessage {
  type: 'event';
  event: DaemonEvent;
}

interface FolderHostErrorMessage {
  type: 'error';
  message: string;
  kind?: FolderHostErrorKind;
  syncStateBackup?: string;
}

interface FolderHostStoppedMessage {
  type: 'stopped';
}

interface FolderHostShutdownPendingMessage {
  type: 'shutdown-pending';
}

interface FolderHostShutdownSettledMessage {
  type: 'shutdown-settled';
}

interface FolderHostCredentialRejectedMessage {
  type: 'credential-rejected';
  message: string;
}

export type FolderHostCommandResultMessage =
  | { type: 'command-result'; id: string; ok: true; result: unknown }
  | { type: 'command-result'; id: string; ok: false; error: string };

export type FolderHostOutgoingMessage =
  | BrainRequestMessage
  | FolderHostReadyMessage
  | FolderHostEventMessage
  | FolderHostErrorMessage
  | FolderHostCommandResultMessage
  | FolderHostStoppedMessage
  | FolderHostShutdownPendingMessage
  | FolderHostShutdownSettledMessage
  | FolderHostCredentialRejectedMessage;

const FOLDER_COMMAND_NOT_READY = 'not-ready';
const FOLDER_COMMAND_UNKNOWN = 'unknown-command';
const FOLDER_COMMAND_INVALID = 'invalid-command';

type FolderHostShutdownReason = 'parent-died' | 'shutdown-ipc' | 'SIGTERM' | 'SIGINT';

export interface FolderHostParentPort {
  on(event: 'message', handler: (event: { data: unknown }) => void): void;
  postMessage(value: FolderHostOutgoingMessage): void;
}

export interface SetupFolderHostDeps {
  parentPort: FolderHostParentPort | null;
  importDaemon: () => Promise<typeof import('../index.ts')>;
  backupsRoot: string;
  exit: (code: number) => void;
  parentPid: number;
  killProbe: (pid: number, signal: number | string) => void;
  onSignal: (signal: 'SIGTERM' | 'SIGINT', handler: () => void) => void;
  setInterval: (cb: () => void, ms: number) => { unref?: () => void; clear: () => void };
  parentPollMs?: number;
}

export interface FolderHostHandle {
  readyPromise: Promise<void>;
  stopParentPoll(): void;
  shutdown(
    reason: FolderHostShutdownReason,
    options?: { readonly oweEnds?: boolean },
  ): Promise<void>;
}

function isFolderSyncStateError(err: unknown): err is FolderSyncStateError {
  return err instanceof Error && err.name === 'FolderSyncStateError';
}

export function classifyFolderHostError(err: unknown): FolderHostErrorKind {
  if (typeof err !== 'object' || err === null) return 'startup';
  if (isFolderSyncStateError(err)) return `state-${err.kind}`;
  const name = (err as Error).name;
  if (name === 'FolderLockedError') return 'locked';
  if (name === 'CustodyTooNewError') return 'host-too-old';
  if (name === 'ResidentLimitError') return 'cap';
  if (name === 'DaemonAuthenticationError') return 'auth';
  const code = (err as NodeJS.ErrnoException).code;
  if (code === 'ENOENT') return 'folder-missing';
  return 'startup';
}

export function setupFolderHost(deps: SetupFolderHostDeps): FolderHostHandle {
  let coordinator: SyncCoordinator | null = null;
  let startup: Promise<SyncCoordinator> | null = null;
  let unsubscribeAuthFailure: (() => void) | null = null;
  let parentPollHandle: { unref?: () => void; clear: () => void } | null = null;
  let headers: Record<string, string> | null = null;
  let principalId: string | null = null;
  let flushTelemetry: (() => Promise<void>) | null = null;
  let shuttingDown = false;
  let parentGone = false;
  let retentionRetry: { clear: () => void } | null = null;
  let retentionFailureReported = false;
  let retentionProtectionReported = false;
  let initStarted = false;
  const {
    promise: readyPromise,
    resolve: resolveReady,
    reject: rejectReady,
  } = Promise.withResolvers<void>();
  readyPromise.catch(() => {});

  function post(message: FolderHostOutgoingMessage): void {
    if (!parentGone) deps.parentPort?.postMessage(message);
  }

  const pacer = new FolderRequestPacer(post);

  function startParentPoll(): void {
    const pollMs = deps.parentPollMs ?? 5000;
    parentPollHandle = deps.setInterval(() => {
      try {
        deps.killProbe(deps.parentPid, 0);
      } catch (err) {
        const code = (err as NodeJS.ErrnoException).code;
        if (code === 'EPERM' || code === 'ESRCH') {
          parentGone = true;
          stopParentPoll();
          void shutdown('parent-died');
          return;
        }
        console.warn('[folder-host] parent-poll unexpected errno — continuing', {
          code: code ?? '(missing)',
          parentPid: deps.parentPid,
        });
      }
    }, pollMs);
    parentPollHandle.unref?.();
  }

  function stopParentPoll(): void {
    parentPollHandle?.clear();
    parentPollHandle = null;
  }

  function protectPendingRetention(): void {
    if (retentionProtectionReported) return;
    post({ type: 'shutdown-pending' });
    retentionProtectionReported = true;
  }

  function releasePendingRetention(): void {
    if (!retentionProtectionReported) return;
    post({ type: 'shutdown-settled' });
    retentionProtectionReported = false;
    retentionFailureReported = false;
  }

  async function shutdown(
    reason: FolderHostShutdownReason,
    options: { readonly oweEnds?: boolean } = {},
  ): Promise<void> {
    if (reason === 'parent-died') parentGone = true;
    if (parentGone || coordinator === null) pacer.stop();
    if (shuttingDown) return;
    shuttingDown = true;
    retentionRetry?.clear();
    retentionRetry = null;
    unsubscribeAuthFailure?.();
    unsubscribeAuthFailure = null;
    let stoppedCleanly = true;
    let live = coordinator;
    if (live === null && startup !== null) {
      try {
        live = await startup;
      } catch {
        live = null;
      }
    }
    if (live?.hasPendingAdmissionRetention) protectPendingRetention();
    if (live !== null && options.oweEnds === true) {
      try {
        await live.oweEnds();
      } catch (err) {
        post({
          type: 'error',
          message: `owed ends could not be recorded during ${reason}: ${(err as Error).message}`,
        });
      }
    }
    if (live !== null) {
      try {
        await live.stop();
        releasePendingRetention();
      } catch (err) {
        if (err instanceof AdmissionReplicaRetentionError) {
          if (!retentionFailureReported) {
            protectPendingRetention();
            post({ type: 'error', message: `${err.message} (${err.category})` });
            retentionFailureReported = true;
          }
          retentionRetry = deps.setInterval(() => {
            void shutdown(reason, options);
          }, 2_000);
          shuttingDown = false;
          return;
        }
        stoppedCleanly = false;
        post({
          type: 'error',
          message: `stop failed during ${reason}: ${(err as Error).message}`,
        });
      }
    }
    coordinator = null;
    stopParentPoll();
    post({ type: 'stopped' });
    if (flushTelemetry !== null) await flushTelemetry();
    deps.exit(stoppedCleanly ? 0 : 1);
  }

  async function handleInit(msg: FolderHostInitMessage): Promise<void> {
    if (initStarted) return;
    initStarted = true;
    headers = msg.headers;
    principalId = msg.principalId;
    try {
      const daemon = await deps.importDaemon();
      daemon.initDaemonTelemetry();
      flushTelemetry = daemon.shutdownDaemonTelemetry;
      const identity = new daemon.FolderSyncIdentitySlot();
      const transport = daemon.createAuthenticatedTransport(
        msg.serverUrl,
        async () => {
          if (headers === null) throw new daemon.DaemonAuthenticationError();
          return headers;
        },
        undefined,
        undefined,
        undefined,
        identity,
        pacer,
      );
      unsubscribeAuthFailure =
        transport.onAuthFailure?.((err) => {
          post({ type: 'credential-rejected', message: err.message });
        }) ?? null;
      startup = daemon.SyncCoordinator.start({
        folder: msg.folder,
        ...(msg.projectDir === undefined ? {} : { projectDir: msg.projectDir }),
        serverUrl: msg.serverUrl,
        workspaceId: msg.workspaceId,
        stateDir: msg.stateDir,
        backupsRoot: deps.backupsRoot,
        mode: msg.mode,
        principal: () => principalId,
        transport,
        folderSync: { identity },
        onEvent: (event) => {
          post({ type: 'event', event });
        },
        onAdmissionRetentionPending: () => {
          if (shuttingDown) protectPendingRetention();
        },
        onAdmissionRetentionSettled: releasePendingRetention,
      });
      coordinator = await startup;
      if (shuttingDown) {
        resolveReady();
        return;
      }
      post({ type: 'ready' });
      resolveReady();
    } catch (err) {
      unsubscribeAuthFailure?.();
      unsubscribeAuthFailure = null;
      post({
        type: 'error',
        message: (err as Error).message,
        kind: classifyFolderHostError(err),
        ...(isFolderSyncStateError(err) ? { syncStateBackup: err.backup } : {}),
      });
      rejectReady(err as Error);
      deps.exit(1);
    }
  }

  async function runCommand(live: SyncCoordinator, command: FolderCommand): Promise<unknown> {
    switch (command.kind) {
      case 'retry-doc':
        return await live.retryDoc(command.documentPath);
      case 'recheck-upload':
        return await live.recheckUpload(command.relPath);
      case 'repair-doc':
        return await live.repairDoc(command.documentPath);
      case 'resolve-doc':
        return await live.resolveDoc(command.documentPath, command.resolution, command.revision);
      case 'conflict-content':
        return await live.conflictContent(command.documentPath);
      case 'history':
        return live.history();
      case 'repair-folder':
        return await live.repairFolder();
      case 'rescan':
        return await live.rescan();
      case 'upload-now':
        return live.uploadNow(command);
      case 'remove-links':
        return live.removeLinks({ relPath: command.relPath, sha256: command.sha256 });
      case 'lease-links':
        return live.leaseLinks({ relPath: command.relPath, documentPath: command.documentPath });
      case 'release-links':
        return live.releaseLinks({ relPath: command.relPath, documentPath: command.documentPath });
      case 'inherit-statuses':
        return live.inheritStatuses({ relPaths: command.relPaths });
      case 'reconcile':
        return await live.reconcileNow();
      case 'start-now':
        return await live.startNow();
      case 'drain-check':
        return await live.drainCheck();
      case 'end-uploads':
        return await live.endUploads(command.mode);
      case 'local-copy':
        return live.localCopy(command.relPath);
      case 'local-copies':
        return live.localCopies();
      case 'safety-status':
        return live.safetyStatus();
      case 'reconnect-root':
        return live.reconnectRoot({
          bindingId: command.bindingId,
          generation: command.expectedGeneration,
        });
      case 'confirm-root-replacement':
        return live.confirmRootReplacement({
          bindingId: command.bindingId,
          generation: command.expectedGeneration,
        });
      case 'disable-binding':
        return live.disableBinding(command.cause);
      case 'reenable-binding':
        return live.reenableBinding({
          bindingId: command.bindingId,
          generation: command.expectedGeneration,
        });
      case 'git-coverage':
        return await live.gitCoverage();
      case 'confirm-git-coverage':
        return await live.confirmGitCoverage({
          bindingId: command.bindingId,
          generation: command.expectedGeneration,
          coverageRevision: command.coverageRevision,
          selections: command.selections.map(({ coverageRoot, branchRef }) => ({
            coverageRoot,
            branchRef,
          })),
        });
      case 'review-status':
        return await live.reviewStatus({
          bindingId: command.bindingId,
          generation: command.expectedGeneration,
        });
      case 'review-page':
        return live.reviewPage({
          bindingId: command.bindingId,
          generation: command.expectedGeneration,
          ...(command.revision === undefined ? {} : { revision: command.revision }),
          ...(command.cursor === undefined ? {} : { cursor: command.cursor }),
        });
      case 'review-refresh':
        return await live.reviewRefresh({
          bindingId: command.bindingId,
          generation: command.expectedGeneration,
        });
      case 'review-keep-paused':
        return live.reviewKeepPaused({
          bindingId: command.bindingId,
          generation: command.expectedGeneration,
        });
      case 'review-resume':
        return await live.reviewResume({
          bindingId: command.bindingId,
          generation: command.expectedGeneration,
          reviewId: command.reviewId,
          revision: command.revision,
        });
      case 'review-approve':
        return await live.reviewApprove({
          bindingId: command.bindingId,
          generation: command.expectedGeneration,
          reviewId: command.reviewId,
          revision: command.revision,
        });
      case 'review-reject':
        return await live.reviewReject({
          bindingId: command.bindingId,
          generation: command.expectedGeneration,
          reviewId: command.reviewId,
          revision: command.revision,
        });
      case 'stage-conflict-choice':
        return await live.stageConflictChoice({
          bindingId: command.bindingId,
          generation: command.expectedGeneration,
          conflictId: command.conflictId,
          conflictRevision: command.conflictRevision,
          strategy: command.strategy,
          ...(command.manualContent === undefined ? {} : { manualContent: command.manualContent }),
        });
      case 'unstage-conflict-choice':
        return await live.unstageConflictChoice({
          bindingId: command.bindingId,
          generation: command.expectedGeneration,
          conflictId: command.conflictId,
        });
      case 'review-item-content':
        return await live.reviewItemContent({
          bindingId: command.bindingId,
          reviewId: command.reviewId,
          revision: command.revision,
          itemKey: command.itemKey,
        });
      case 'synced-location':
        return await live.syncedLocation(command.item);
    }
  }

  async function handleCommand(msg: FolderHostCommandMessage): Promise<void> {
    const command = msg.command;
    if (!isFolderCommand(command)) {
      post({ type: 'command-result', id: msg.id, ok: false, error: FOLDER_COMMAND_UNKNOWN });
      return;
    }
    if (!hasValidPayload(command)) {
      post({ type: 'command-result', id: msg.id, ok: false, error: FOLDER_COMMAND_INVALID });
      return;
    }
    const live = coordinator;
    if (live === null || shuttingDown || retentionRetry !== null) {
      post({ type: 'command-result', id: msg.id, ok: false, error: FOLDER_COMMAND_NOT_READY });
      return;
    }
    try {
      const result = await runCommand(live, command);
      post({ type: 'command-result', id: msg.id, ok: true, result });
    } catch (err) {
      post({
        type: 'command-result',
        id: msg.id,
        ok: false,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }

  deps.parentPort?.on('message', (event) => {
    const msg = event.data as FolderHostIncomingMessage;
    if (msg?.type === 'init') {
      void handleInit(msg);
    } else if (msg?.type === 'brain-request-granted') {
      pacer.grant(msg.id);
    } else if (msg?.type === 'credential') {
      headers = msg.headers;
      principalId = msg.principalId;
    } else if (msg?.type === 'command') {
      void handleCommand(msg);
    } else if (msg?.type === 'shutdown') {
      void shutdown('shutdown-ipc', { oweEnds: msg.oweEnds === true });
    }
  });

  deps.onSignal('SIGTERM', () => void shutdown('SIGTERM'));
  deps.onSignal('SIGINT', () => void shutdown('SIGINT'));

  startParentPoll();

  return { readyPromise, stopParentPoll, shutdown };
}

export function runFolderHostProcess(parentPort: FolderHostParentPort): FolderHostHandle {
  return setupFolderHost({
    parentPort,
    importDaemon: () => import('../index.ts'),
    backupsRoot: defaultBackupsRoot(),
    exit: (code) => process.exit(code),
    parentPid: process.ppid,
    killProbe: (pid, signal) => {
      process.kill(pid, signal as NodeJS.Signals | 0);
    },
    onSignal: (signal, handler) => {
      process.on(signal, handler);
    },
    setInterval: (cb, ms) => {
      const handle = setInterval(cb, ms);
      return {
        unref: () => handle.unref(),
        clear: () => clearInterval(handle),
      };
    },
  });
}

export function childProcessParentPort(): FolderHostParentPort {
  return {
    on: (_event, handler) => {
      process.on('message', (data) => handler({ data: readFolderMessage(data) }));
    },
    postMessage: (value) => {
      process.send?.(writeFolderMessage({ ...value }));
    },
  };
}
