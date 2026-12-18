import { randomUUID } from 'node:crypto';
import { dirname, isAbsolute, join, relative, sep } from 'node:path';
import {
  COLLABORATION_REJECTION,
  type OkFolderState,
  parseCloudBrainUrl,
} from '@inkeep/openknowledge-core';
import type {
  CloudAuthState,
  CloudFolderActivityKind,
  CloudFolderActivityRow,
  CloudFolderAutomaticRecovery,
  CloudFolderBindFailureReason,
  CloudFolderBindResult,
  CloudFolderBranchProposal,
  CloudFolderBranchSelection,
  CloudFolderCommandResult,
  CloudFolderConfirmBranchesRequest,
  CloudFolderConfirmBranchesResult,
  CloudFolderConflictContent,
  CloudFolderGitCoverageResult,
  CloudFolderHistoryRow,
  CloudFolderInfoReason,
  CloudFolderOpenResult,
  CloudFolderPauseReason,
  CloudFolderPhase,
  CloudFolderProgress,
  CloudFolderRemoveResult,
  CloudFolderResolution,
  CloudFolderReviewItemContentResult,
  CloudFolderReviewItemRequest,
  CloudFolderReviewKeepPausedResult,
  CloudFolderReviewPageRequest,
  CloudFolderReviewPageResult,
  CloudFolderReviewResult,
  CloudFolderReviewRevisionExpectation,
  CloudFolderReviewStatusResult,
  CloudFolderSafety,
  CloudFolderStageChoiceRequest,
  CloudFolderStageResult,
  CloudFolderStartRetry,
  CloudFolderState,
  CloudFolderStateEvent,
  CloudFolderStuckDoc,
  CloudFolderSuggestion,
  CloudFolderUnbindResult,
  CloudFolderUnsafeLocation,
  CloudFolderUnstageChoiceRequest,
  TrashItemRefusalReason,
} from '@inkeep/openknowledge-core/desktop-bridge';
import {
  CLOUD_FOLDER_LOSS_NOTICE_REASON,
  type CloudFolderBindAdvice,
  type CloudFolderCommandFailureReason,
  type CloudFolderLinkedResult,
  cloudFolderActivityKeptUntilDismissed,
  cloudFolderLinked,
  cloudFolderStuckNeedsAttention,
  cloudFolderStuckStanding,
  isCloudFolderCommandFailureReason,
  isCloudFolderSyncStateProblem,
  isCloudFolderUnsafeLocation,
} from '@inkeep/openknowledge-core/desktop-bridge';
import {
  createMachineTransitionLog,
  type MachineTransitionLog,
} from '@inkeep/openknowledge-core/machine-transition-log';
import {
  classifyPublicApiError,
  type NotFoundResource,
  type PublicApiErrorKind,
} from '@inkeep/openknowledge-core/public-api';
import type { OtherInstallSync } from '@inkeep/openknowledge-core/server';
import {
  boundedErrnoCode,
  type CloudFolderSyncBinding,
  FOLDER_REMOVE_EXIT_WAIT_MS,
} from '@inkeep/openknowledge-core/server';
import {
  BrainPolicyRootError,
  isRelativePathOutsideRoot,
  resolveBrainPolicyRoot,
} from '@inkeep/openknowledge-server';
import { REQUEST_ID_HEADER } from '@inkeep/openknowledge-server/public-api-boundary';
import { retentionFailureCause } from '../admission-retention.ts';
import { parseCloudEtag } from '../asset-model.ts';
import { syncStateProblemOf } from '../custody-preservation.ts';
import { messageOf } from '../error-message.ts';
import {
  OUTSTANDING_UPLOAD_STATUS,
  UPLOAD_RECHECK_RESULTS,
  type UploadRecheckResult,
} from '../events.ts';
import { policyFailureCause } from '../folder-diagnostics.ts';
import { isSamePath } from '../folder-escape.ts';
import { UnsupportedBrainFilesystemError } from '../folder-publication.ts';
import type {
  DaemonEvent,
  ImportStamp,
  LinkLease,
  LinkRemoval,
  SyncMode,
  UploadEndMode,
  UploadNowHandoff,
} from '../index.ts';
import {
  type BindingRetirementCause,
  type DisableCustody,
  type ReenableCustody,
  type ReenabledCustodyOutcome,
  type RetiredBindingRecovery,
  type RetiredBindingStore,
  type RetiredCloudFolderBinding,
  type RetiredFolderState,
  type RetiredRecoveryState,
  retiredRecoveryState,
  UNIMPLEMENTED_RETIRED_RECOVERY,
} from './binding-retirement.ts';
import {
  type CloudDocumentsProbeAnswer,
  type CloudDocumentsProbeFailure,
  documentsProbeFailure,
} from './brain-documents.ts';
import { BrainRequestQueues } from './brain-request-pacing.ts';
import type { CloudCredential, CloudWindowlessSignIn } from './credential.ts';
import {
  defaultWorkspaceFolder,
  type FolderDestinationDeps,
  type FolderWorkspace,
  FolderWorkspaceUnavailableError,
  legacyFolderNameFromBrain,
  nearestExistingFolder,
  safeFolderName,
  suggestWorkspaceFolder,
} from './folder-destination.ts';
import {
  branchesRefusal,
  type FolderBranchDiscovery,
  gitRefusal,
  isPlainFolder,
  normalizeConfirmBranchesResult,
  normalizeGitCoverageResult,
  parseBranchSelections,
  parseConfirmBranchesRequest,
  selectionsForReport,
  withUnfinishedOperations,
} from './folder-git-coverage.ts';
import type {
  FolderCommand,
  FolderHostCommandResultMessage,
  FolderHostErrorKind,
  FolderHostIncomingMessage,
  FolderHostOutgoingMessage,
} from './folder-host.ts';
import {
  FOLDER_HOST_IDLE,
  FOLDER_HOST_TRANSITIONS,
  type FolderHostEvent,
  type FolderHostEventKind,
  type FolderHostRefusal,
  type FolderHostState,
  type FolderHostStateKind,
  type FolderHostStep,
  folderHostAnswers,
  folderHostProcess,
  folderHostRetries,
  folderHostRetrying,
  folderHostRetryRequested,
  folderHostRunning,
  folderStartRetryDelayMs,
  stepFolderHost,
} from './folder-host-machine.ts';
import { FOLDER_DOCUMENT_PATH_FIELD } from './folder-messages.ts';
import {
  type FolderRelocation,
  type FolderRelocationTarget,
  relocateFolderCustody,
  returnFolderCustody,
} from './folder-relocation.ts';
import {
  type FolderStagingCommand,
  type FolderStagingCommandMessage,
  itemContentCommand,
  itemContentRefusal,
  mergeSafetyProjection,
  normalizeItemContentResult,
  normalizeReviewKeepPausedResult,
  normalizeReviewPageResult,
  normalizeReviewResult,
  normalizeReviewStatusResult,
  normalizeStageResult,
  parseReviewItemRequest,
  parseReviewPageRequest,
  parseReviewRevisionExpectation,
  parseStageChoiceRequest,
  parseUnstageChoiceRequest,
  type REVIEW_RELAY_METHODS,
  reviewRefusal,
  safetyProjectionOf,
  stageCommand,
  stageRefusal,
  unstageCommand,
} from './folder-review.ts';
import {
  type FolderSafetyCommandResult,
  type FolderSafetyExpectation,
  folderSafetyOf,
  isBrainUrlArgument,
  legacyPauseReason,
  normalizeSafetyCommandResult,
  parseSafetyExpectation,
  safetyDuringUpdateCheck,
  safetyHeld,
  safetyOnlyAwaitsRegistration,
  safetyRefusal,
} from './folder-safety.ts';
import { type FolderStatKind, openBoundFolder } from './open-folder.ts';
import { applyPendingPathEvent } from './pending-paths.ts';
import {
  hasCustody,
  isRecordedFolder,
  locateFolder,
  type RecordedRoot,
  recordedFolderAtPath,
  recordedRoot,
  sameOriginalFolder,
  storedPath,
} from './recorded-folder.ts';

export type CloudFolderBinding = CloudFolderSyncBinding;

export function sameCloudFolderBindingSlot(a: CloudFolderBinding, b: CloudFolderBinding): boolean {
  return (
    a.folder === b.folder || (a.projectUrl === b.projectUrl && a.principalId === b.principalId)
  );
}

import { type StagingRoot, type StagingRoots, stagingAccountOf } from './staging-roots.ts';
import {
  createSyncedLocationQuery,
  type SyncedItem,
  type SyncedLocation,
} from './synced-location-query.ts';

const ACTIVITY_ROW_CAP = 50;

export const ACTIVITY_COALESCE_WINDOW_MS = 5000;
export const CRASH_WINDOW_MS = 10 * 60 * 1000;
const COMMAND_TIMEOUT_MS = 30_000;
const REVIEW_APPLY_TIMEOUT_MS = 30 * 60_000;

const RETENTION_PENDING_MESSAGE =
  'Cloud sync cannot stop while recovery storage is unavailable. Some unsaved edits remain in memory. Restore storage access and retry. Forcing this process to quit can lose those edits.';

export class FolderShutdownHeldError extends Error {
  constructor() {
    super(RETENTION_PENDING_MESSAGE);
    this.name = 'FolderShutdownHeldError';
  }
}
const FOLDER_MISSING_DAEMON_MESSAGE = 'folder-missing';
const RESIDENT_LIMIT_DAEMON_MESSAGE = COLLABORATION_REJECTION.residentLimit;
const DISK_FULL_DAEMON_MESSAGE = 'disk-full';
const DEFAULT_SHUTDOWN_TIMEOUT_MS = 2000;
const CREDENTIAL_RESUME_BASE_MS = 30_000;
const CREDENTIAL_RESUME_MAX_MS = 10 * 60_000;
const CREDENTIAL_REJECTION_RESET_MS = 30 * 60_000;

type StartRetryBudget = 'until-it-starts' | 'limited' | 'none';

type StartFailurePause<Kind extends FolderHostErrorKind> = Extract<
  CloudFolderPauseReason,
  Kind | `sync-${Kind}`
>;

type StartFailurePolicy<Kind extends FolderHostErrorKind> = [StartFailurePause<Kind>] extends [
  never,
]
  ? { readonly retry: StartRetryBudget; readonly pause: null }
  : {
      readonly retry: StartRetryBudget;
      readonly pause: StartFailurePause<Kind>;
      readonly restartable: boolean;
    };

const LIMITED_START_RETRIES = 10;

const START_FAILURE_POLICY: { readonly [Kind in FolderHostErrorKind]: StartFailurePolicy<Kind> } = {
  locked: { retry: 'until-it-starts', pause: 'locked', restartable: true },
  cap: { retry: 'until-it-starts', pause: 'cap', restartable: true },
  startup: { retry: 'limited', pause: null },
  auth: { retry: 'none', pause: 'auth', restartable: false },
  'folder-missing': { retry: 'none', pause: 'folder-missing', restartable: true },
  'host-too-old': { retry: 'none', pause: 'host-too-old', restartable: false },
  'state-outdated': { retry: 'none', pause: 'sync-state-outdated', restartable: false },
  'state-damaged': { retry: 'none', pause: 'sync-state-damaged', restartable: false },
};

const PAUSE_REASONS_RETRIED_AT_START: ReadonlySet<CloudFolderPauseReason> = new Set(
  Object.values(START_FAILURE_POLICY).flatMap((policy) =>
    policy.pause !== null && policy.retry !== 'none' ? [policy.pause] : [],
  ),
);

const PAUSE_REASONS_CLEARED_BY_A_RESTART: ReadonlySet<CloudFolderPauseReason> =
  new Set<CloudFolderPauseReason>([
    'crashed',
    ...Object.values(START_FAILURE_POLICY).flatMap((policy) =>
      policy.pause !== null && policy.restartable ? [policy.pause] : [],
    ),
  ]);

const NOTICE_NEEDS_ATTENTION: Readonly<Record<CloudFolderInfoReason, boolean>> = {
  'delete-lost-to-edit': true,
  'link-delete-lost-to-change': true,
  'link-delete-refused': true,
  'link-delete-workspace-read-only': true,
  'create-collision-suffixed': true,
  'asset-kept-both': true,
  'asset-rename-lost-to-rename': true,
  'asset-delete-lost-to-change': true,
  'asset-cloud-delete-reversed': true,
  'asset-rename-target-occupied': true,
  'asset-path-held-by-document': true,
  'asset-path-contested': true,
  'asset-trashed': true,
  'asset-storage-full': true,
  'asset-storage-quota-exceeded': true,
  'asset-storage-limit-reached': true,
  'asset-uploads-waiting': false,
  'asset-uploads-resumed': false,
  'unsaved-edits-may-be-lost': true,
};

const PAUSE_REASONS_CLEARED_BY_A_LOCAL_WRITE: ReadonlySet<CloudFolderPauseReason> =
  new Set<CloudFolderPauseReason>(['cap', 'disk-full']);

const PAUSE_REASONS_CLEARED_BY_A_CLOUD_ACK: ReadonlySet<CloudFolderPauseReason> =
  new Set<CloudFolderPauseReason>(['cap']);

const DISK_SPACE_AVAILABLE_NOTICE = 'disk-space-available';

type BindRefusalAdvice = CloudFolderBindAdvice | 'sign-in';

type AnswerAdvice<Answer> = Answer extends 'not-found'
  ? Readonly<Record<NotFoundResource | 'unnamed', BindRefusalAdvice>>
  : BindRefusalAdvice;

type AdviceByAnswer = {
  readonly [Source in CloudDocumentsProbeAnswer['source']]: {
    readonly [Answer in Extract<
      CloudDocumentsProbeAnswer,
      { readonly source: Source }
    >['answer']]: AnswerAdvice<Answer>;
  };
};

const BIND_ADVICE_BY_ANSWER = {
  api: {
    aborted: 'retry',
    timeout: 'retry',
    unauthorized: 'sign-in',
    forbidden: 'request-access',
    'not-found': { brain: 'project-missing', document: 'retry', unnamed: 'retry' },
    'brain-mismatch': 'project-missing',
    gone: 'retry',
    conflict: 'retry',
    'client-outdated': 'update',
    'precondition-failed': 'retry',
    'invalid-request': 'update',
    'payload-too-large': 'update',
    'unsupported-media-type': 'update',
    'rate-limited': 'retry',
    unavailable: 'retry',
    'storage-full': 'retry',
    internal: 'retry',
  },
  gateway: {
    timeout: 'retry',
    network: 'retry',
    'malformed-response': 'retry',
  },
  response: {
    'malformed-response': 'update',
  },
} as const satisfies AdviceByAnswer;

const BIND_ADVICE_BY_UNANSWERED_PROBE = {
  'not-sent': 'retry',
  timeout: 'reconnect',
  unreachable: 'reconnect',
  'not-a-page': 'retry',
  unreadable: 'update',
  unclassified: 'retry',
} as const satisfies Record<
  Exclude<CloudDocumentsProbeFailure['kind'], 'refused' | 'error-response'>,
  BindRefusalAdvice
>;

const BIND_REFUSAL_MESSAGES = {
  'choose-folder':
    "This folder's sync records can't be used, so folder sync stays off and nothing was uploaded. Choose a new, empty folder to get the cloud copy.",
  reconnect: 'Could not reach this brain. Try again once you are back online.',
  'request-access':
    'This account cannot open this brain. Ask a workspace administrator for access, then try again.',
  'project-missing':
    'This brain could not be found. It may have been deleted, or this account may not have access to it.',
  update:
    "OpenKnowledge could not read this brain's documents. Update OpenKnowledge, then try again.",
  retry: 'Could not check whether this brain is empty. Try again in a moment.',
} as const satisfies Record<CloudFolderBindAdvice, string>;

const SIGN_IN_REFUSAL = {
  ok: false,
  reason: 'unavailable',
  message: 'Sign in to this brain before keeping a local folder.',
} as const satisfies CloudFolderBindResult;

export const ACCOUNT_CHANGED_REFUSAL = {
  ok: false,
  reason: 'unavailable',
  message: 'The signed-in account changed while the folder was being set up. Try again.',
} as const satisfies CloudFolderBindResult;

const ALREADY_BOUND_REFUSAL = {
  ok: false,
  reason: 'already-bound',
  message: 'This brain already keeps a local folder.',
} as const satisfies CloudFolderBindResult;

const BRANCHES_CANCELLED = {
  ok: false,
  reason: 'cancelled',
  message: 'The branches were not confirmed, so folder sync was not turned on.',
} as const satisfies CloudFolderBindResult;

const BRANCHES_BLOCKED = {
  ok: false,
  reason: 'branches-blocked',
  message:
    'A Git repository in that folder cannot be synced as it is, so folder sync was not turned on.',
} as const satisfies CloudFolderBindResult;

const BRANCH_SELECTION_REJECTED = {
  ok: false,
  reason: 'branch-selection-stale',
  message:
    'The branches shown no longer match the Git repositories in that folder, so folder sync was not turned on. Try again.',
} as const satisfies CloudFolderBindResult;

const NOT_A_LOCAL_FOLDER = 'This brain does not keep a local folder.';

const SETUP_READY_WAITS = 10;

const INVALID_FOLDER_REQUEST = 'That folder sync request is not valid.';

function answerAdvice(answer: CloudDocumentsProbeAnswer): BindRefusalAdvice {
  switch (answer.source) {
    case 'gateway':
      return BIND_ADVICE_BY_ANSWER.gateway[answer.answer];
    case 'response':
      return BIND_ADVICE_BY_ANSWER.response[answer.answer];
  }
  return answer.answer === 'not-found'
    ? BIND_ADVICE_BY_ANSWER.api['not-found'][answer.resource ?? 'unnamed']
    : BIND_ADVICE_BY_ANSWER.api[answer.answer];
}

function bindAdvice(failure: CloudDocumentsProbeFailure): BindRefusalAdvice {
  return failure.kind === 'refused' || failure.kind === 'error-response'
    ? answerAdvice(failure)
    : BIND_ADVICE_BY_UNANSWERED_PROBE[failure.kind];
}

function bindRefusal(failure: CloudDocumentsProbeFailure): BindRefusal {
  const advice = bindAdvice(failure);
  if (advice === 'sign-in') return SIGN_IN_REFUSAL;
  return { ok: false, reason: 'error', message: BIND_REFUSAL_MESSAGES[advice], advice };
}

const SYNC_RECORDS_REFUSAL = {
  ok: false,
  reason: 'error',
  message: BIND_REFUSAL_MESSAGES['choose-folder'],
  advice: 'choose-folder',
} as const satisfies CloudFolderBindResult;

function linkFailure(error: unknown, message: string): BindRefusal {
  return syncStateProblemOf(error) === null
    ? { ok: false, reason: 'error', message }
    : SYNC_RECORDS_REFUSAL;
}

type FolderCommandOutcome<Result = unknown> =
  | { readonly ok: true; readonly result: Result }
  | {
      readonly ok: false;
      readonly reason: CloudFolderCommandFailureReason;
      readonly message: string;
    };

export type FolderBrainDiscovery =
  | 'outside-project'
  | 'project-root'
  | 'inside-project'
  | 'unreadable'
  | CloudFolderUnsafeLocation;

const UNSAFE_LOCATION_MESSAGES = {
  'home-directory': 'That is your home folder. Choose or make a folder inside it instead.',
  'filesystem-root': 'That is the top of a drive. Choose or make a folder on it instead.',
  'system-directory': 'That is a system folder. Choose a folder of your own instead.',
  'volume-root':
    'That is the top of a disk, disk image or network share. Choose or make a folder inside it instead.',
  'app-bundle': 'That folder is part of an app. Choose a folder of your own instead.',
  trash: 'That folder is in the Trash. Put it back, then choose it again.',
  'settings-folder':
    'That folder holds settings or keys for your computer or its apps. Choose a folder of your own instead.',
} as const satisfies Record<CloudFolderUnsafeLocation, string>;

const INSIDE_BRAIN_REFUSAL = {
  ok: false,
  reason: 'inside-project',
  message: 'That folder is inside an OpenKnowledge brain on this computer.',
} as const satisfies CloudFolderBindResult;

const UNREADABLE_FOLDER_REFUSAL = {
  ok: false,
  reason: 'error',
  message: 'That folder could not be read.',
} as const satisfies CloudFolderBindResult;

type BindRefusal = Exclude<CloudFolderBindResult, CloudFolderLinkedResult>;

function isFolderPath(requested: unknown): requested is string {
  return typeof requested === 'string' && isAbsolute(requested) && !requested.includes('\0');
}

function discoveryRefusal(discovery: FolderBrainDiscovery): BindRefusal | null {
  if (discovery === 'inside-project') return INSIDE_BRAIN_REFUSAL;
  if (discovery === 'unreadable') return UNREADABLE_FOLDER_REFUSAL;
  if (!isCloudFolderUnsafeLocation(discovery)) return null;
  return {
    ok: false,
    reason: 'unsafe-location',
    unsafeLocation: discovery,
    message: UNSAFE_LOCATION_MESSAGES[discovery],
  };
}

const NOT_ORIGINAL_REFUSAL = {
  ok: false,
  reason: 'not-original',
  message:
    'That is not the folder this brain was linked to. Choose the original folder, or choose a replacement instead.',
} as const satisfies CloudFolderBindResult;

const CHANGED_WHILE_CHOOSING = {
  ok: false,
  reason: 'error',
  message: 'Cloud sync changed while choosing a folder. Try again.',
} as const satisfies CloudFolderBindResult;

const RELINK_UNRECORDED =
  'The saved sync state of that folder could not be moved with it. Nothing was changed.';

const RELINK_FAILED = 'The folder could not be linked again. Try again.';

interface FolderHostProcess {
  postMessage(message: FolderHostIncomingMessage | FolderStagingCommandMessage): void;
  on(event: 'message', cb: (message: unknown) => void): void;
  on(event: 'exit', cb: (code: number | null) => void): void;
  kill(): boolean;
}

interface FolderBindingLogger {
  info(obj: Record<string, unknown>, msg: string): void;
  warn(obj: Record<string, unknown>, msg: string): void;
  error(obj: Record<string, unknown>, msg: string): void;
}

export type CustodyState = 'present' | 'absent';

const CUSTODY_LOST =
  'This folder has no saved sync state. In folder settings, choose Stop syncing, then Choose folder and pick an empty folder.';

const RETIRED_BY_ANOTHER_ACCOUNT =
  'Another account on this computer turned off folder sync here and still keeps its sync state. Sign in as that account, or choose a different folder.';

const RETIRED_HOLD_UNWRITTEN =
  'The saved sync state of this folder could not be kept paused, so folder sync stays off. Try again.';

const RETIRED_REENABLE_UNWRITTEN =
  'Folder sync could not be turned back on for this folder, so it stays off. Try again.';

const INVALID_SAFETY_REQUEST = safetyRefusal(
  'invalid-request',
  'That folder sync request is not valid.',
  null,
);

function changeFailedMessage(reason: string, previous: string): string {
  return `${reason} Folder sync is now off; ${previous} keeps its files.`;
}

type FolderFailureReason =
  | PublicApiErrorKind
  | 'workspace-unavailable'
  | 'unexpected'
  | 'not-empty'
  | 'missing'
  | 'permission'
  | 'busy'
  | 'read-only'
  | 'disk-full'
  | 'exists'
  | 'not-directory';

function folderFailureReason(error: unknown): FolderFailureReason {
  if (error instanceof FolderWorkspaceUnavailableError) return 'workspace-unavailable';
  if (typeof error === 'object' && error !== null && 'code' in error) {
    switch (error.code) {
      case 'ENOTEMPTY':
        return 'not-empty';
      case 'ENOENT':
        return 'missing';
      case 'EACCES':
      case 'EPERM':
        return 'permission';
      case 'EBUSY':
        return 'busy';
      case 'EROFS':
        return 'read-only';
      case 'ENOSPC':
        return 'disk-full';
      case 'EEXIST':
        return 'exists';
      case 'ENOTDIR':
        return 'not-directory';
    }
  }
  const failure = classifyPublicApiError(error);
  return failure.source === 'unknown' ? 'unexpected' : failure.kind;
}

function brainLogIdentity(brainUrl: string): { brainId?: string } {
  const brain = parseCloudBrainUrl(brainUrl);
  return brain === null ? {} : { brainId: brain.projectId };
}

export type FolderTrashAnswer =
  | { readonly ok: true }
  | {
      readonly ok: false;
      readonly reason: TrashItemRefusalReason;
      readonly detail?: string;
    };

const FOLDER_REMOVE_IDENTITY_REFUSAL = {
  ok: false,
  reason: 'folder-missing',
  message: 'The recorded folder could not be identified.',
} as const satisfies CloudFolderRemoveResult;

const FOLDER_REMOVE_CHANGED_REFUSAL = {
  ok: false,
  reason: 'folder-changed',
  message: 'The synced folder changed. Check the current folder and confirm again.',
} as const satisfies CloudFolderRemoveResult;

const FOLDER_REMOVE_REUSED_REFUSAL = {
  ok: false,
  reason: 'folder-changed',
  message: 'Another brain or another OpenKnowledge app syncs this folder now.',
} as const satisfies CloudFolderRemoveResult;

const REMOVE_REASON_FOR_TRASH_REFUSAL = {
  'not-found': 'folder-missing',
  'path-escape': 'error',
  'permission-denied': 'trash-refused',
  'system-error': 'trash-refused',
} as const satisfies Record<
  TrashItemRefusalReason,
  Extract<CloudFolderRemoveResult, { ok: false }>['reason']
>;

function trashAnswerRefusal(
  move: FolderTrashAnswer | null | undefined,
): Extract<CloudFolderRemoveResult, { ok: false }> | null {
  if (move == null)
    return {
      ok: false,
      reason: 'error',
      message: 'The app did not answer the folder removal request.',
    };
  if (!move.ok)
    return {
      ok: false,
      reason: REMOVE_REASON_FOR_TRASH_REFUSAL[move.reason],
      message: move.detail ?? move.reason,
    };
  return null;
}

export interface FolderBindingManagerDeps {
  readonly moveFolderToTrash?: (question: {
    projectUrl: string;
    folder: string;
    requestId: string;
  }) => Promise<FolderTrashAnswer | null>;
  readonly destination?: FolderDestinationDeps;
  readonly folderCreation: {
    readonly create: (folder: string) => boolean;
    readonly removeEmpty: (folder: string) => void;
  };
  readonly promptFolder: (opts: {
    projectUrl: string;
    defaultPath: string;
  }) => Promise<string | null>;
  readonly folderState: (path: string) => OkFolderState;
  readonly discoverBrainRoot: (folder: string) => Promise<FolderBrainDiscovery>;
  readonly realpath: (folder: string) => string;
  readonly probeContentFolderPublication: (folder: string) => Promise<void>;
  readonly mkdir: (folder: string) => void;
  readonly statKind: (folder: string) => FolderStatKind;
  readonly custodyState: (brainUrl: string, folder: string) => Promise<CustodyState>;
  readonly confirmSeedFolder: (input: {
    readonly projectUrl: string;
    readonly folder: string;
    readonly projectName: string;
  }) => Promise<boolean>;
  readonly hasCloudDocuments: (
    brainUrl: string,
    headers: Readonly<Record<string, string>>,
  ) => Promise<boolean>;
  readonly forkHost: (entry: string) => FolderHostProcess;
  readonly hostEntry: string;
  readonly stateDirFor: (brainUrl: string, folder: string) => Promise<string>;
  readonly brainIdFor: (brainUrl: string) => string;
  readonly currentCredential: (brainUrl: string) => CloudCredential | null;
  readonly currentPrincipal: (brainUrl: string) => string | null;
  readonly signInWithoutWindow: (brainUrl: string) => Promise<CloudWindowlessSignIn>;
  readonly reportCredentialRejected: (brainUrl: string) => void;
  readonly onAuthState: (listener: (state: CloudAuthState) => void) => () => void;
  readonly onNetworkUp: (listener: () => void) => () => void;
  readonly openPath: (folder: string) => Promise<string>;
  readonly loadBindings: () => readonly CloudFolderBinding[];
  readonly otherInstallSyncing?: (folder: string) => OtherInstallSync | undefined;
  readonly persistBinding: (binding: CloudFolderBinding) => void;
  readonly forgetBinding: (brainUrl: string, folder: string) => void;
  readonly persistUndrained: (brainUrl: string, folder: string, undrained: boolean) => void;
  readonly defaultFolderParent: () => string;
  readonly now: () => number;
  readonly random?: () => number;
  readonly logger: FolderBindingLogger;
  readonly shutdownTimeoutMs?: number;
  readonly mayStartHost?: () => boolean;
  readonly commandTimeoutMs?: number;
  readonly readImportStamp?: (stateDir: string) => Promise<ImportStamp | null>;
  readonly trackedAssets?: (brainUrl: string) => readonly string[];
  readonly stagingRoots: StagingRoots;
  readonly handoffs: AssetHandoffQueue;
  readonly retiredBindings: RetiredBindingStore;
  readonly brainDeleted?: (brainUrl: string) => boolean;
  readonly disableCustody: DisableCustody;
  readonly reenableCustody: ReenableCustody;
  readonly retiredRecovery?: RetiredBindingRecovery;
  readonly prepareReplacement?: (
    retired: RetiredCloudFolderBinding,
    next: { readonly stateDir: string; readonly workspaceId: string },
  ) => Promise<void>;
  readonly discoverBranches?: (folder: string) => Promise<FolderBranchDiscovery>;
  readonly chooseBranches?: (input: {
    readonly projectUrl: string;
    readonly projectName: string;
    readonly folder: string;
    readonly proposal: CloudFolderBranchProposal;
  }) => Promise<readonly CloudFolderBranchSelection[] | null>;
}

export interface BindAnswers {
  readonly confirmSeedFolder?: FolderBindingManagerDeps['confirmSeedFolder'];
  readonly chooseBranches?: FolderBindingManagerDeps['chooseBranches'];
}

export type FolderPreflight =
  | { readonly ok: true; readonly folder: string; readonly populated: boolean }
  | {
      readonly ok: false;
      readonly reason:
        | Exclude<CloudFolderBindFailureReason, 'not-started'>
        | 'folder-missing'
        | 'not-a-folder';
      readonly message: string;
      readonly unsafeLocation?: CloudFolderUnsafeLocation;
    };

interface PreparedBindOptions {
  readonly attemptId: string;
  readonly branches?: readonly CloudFolderBranchSelection[];
  readonly projectDir?: string;
}

interface CloudFolderBindingTarget {
  readonly serverUrl: string;
  readonly workspaceId: string;
  readonly folder: string;
  readonly stateDir: string;
}

type BindingTargetDeps = Pick<FolderBindingManagerDeps, 'realpath' | 'stateDirFor' | 'brainIdFor'>;

export async function resolveCloudFolderBindingTarget(
  brainUrl: string,
  folder: string,
  deps: BindingTargetDeps,
): Promise<CloudFolderBindingTarget> {
  const realFolder = deps.realpath(folder);
  return {
    serverUrl: brainUrl,
    workspaceId: deps.brainIdFor(brainUrl),
    folder: realFolder,
    stateDir: await deps.stateDirFor(brainUrl, realFolder),
  };
}

type ImportStampMismatch = 'missing' | 'attempt' | 'workspace' | 'folder';

export function importStampMismatch(
  stamp: ImportStamp | null,
  expected: { readonly attemptId: string; readonly workspaceId: string; readonly folder: string },
): ImportStampMismatch | null {
  if (stamp === null) return 'missing';
  if (stamp.attemptId !== expected.attemptId) return 'attempt';
  if (stamp.workspaceId !== expected.workspaceId) return 'workspace';
  if (stamp.folder !== expected.folder) return 'folder';
  return null;
}

export interface FolderBindingManager {
  suggestFolder(brainUrl: string, brainName: string): Promise<CloudFolderSuggestion>;
  bind(
    brainUrl: string,
    brainName: string,
    folder?: string,
    answers?: BindAnswers,
  ): Promise<CloudFolderBindResult>;
  preflightFolder(folder: string): Promise<FolderPreflight>;
  bindPrepared(
    brainUrl: string,
    brainName: string,
    folder: string,
    options: PreparedBindOptions,
  ): Promise<CloudFolderBindResult>;
  bindingTarget(brainUrl: string, folder: string): Promise<CloudFolderBindingTarget>;
  remove(
    brainUrl: string,
    requestId: string,
    confirmedFolder: string,
  ): Promise<CloudFolderRemoveResult>;
  turnOff(brainUrl: string): Promise<CloudFolderUnbindResult>;
  unbind(brainUrl: string): Promise<void>;
  change(brainUrl: string, brainName: string): Promise<CloudFolderBindResult>;
  pauseForSignOut(brainUrl: string): Promise<void>;
  openFolder(brainUrl: string): Promise<CloudFolderOpenResult>;
  getState(brainUrl: string): CloudFolderState | null;
  onState(listener: (event: CloudFolderStateEvent) => void): () => void;
  resumeForBrain(brainUrl: string): Promise<void>;
  retryDoc(brainUrl: string, documentPath: string): Promise<CloudFolderCommandResult>;
  recheckUpload(
    brainUrl: string,
    relPath: string,
  ): Promise<FolderCommandOutcome<UploadRecheckResult>>;
  retryAsset(brainUrl: string, relPath: string): Promise<CloudFolderCommandResult>;
  repairDoc(brainUrl: string, documentPath: string): Promise<CloudFolderCommandResult>;
  resolveDoc(
    brainUrl: string,
    documentPath: string,
    resolution: CloudFolderResolution,
    revision?: string,
  ): Promise<CloudFolderCommandResult>;
  conflictContent(
    brainUrl: string,
    documentPath: string,
  ): Promise<CloudFolderConflictContent | null>;
  history(brainUrl: string): Promise<readonly CloudFolderHistoryRow[]>;
  repairFolder(brainUrl: string): Promise<CloudFolderCommandResult>;
  retryFolder(brainUrl: string): Promise<void>;
  markSeen(brainUrl: string): Promise<void>;
  dismissActivity(brainUrl: string, rowId: string): Promise<void>;
  ensureStaging(brainUrl: string): StagingFolderResult;
  writeRoot(brainUrl: string): AssetWriteRoot;
  assetRoots(brainUrl: string): readonly AssetRoot[];
  accountRoots(brainUrl: string, principal: string): readonly AssetRoot[];
  ownedRoots(brainUrl: string): readonly OwnedAssetRoot[];
  endUploadsForSignOut(brainUrl: string, mode: UploadEndMode): Promise<void>;
  localCopy(brainUrl: string, relPath: string): Promise<FolderLocalCopy | null>;
  localCopies(brainUrl: string): Promise<readonly FolderLocalCopy[]>;
  syncedLocation(brainUrl: string, item: SyncedItem): Promise<SyncedLocation>;
  uploadNow(
    brainUrl: string,
    handoff: UploadNowHandoff,
    root: AssetRoot,
  ): Promise<UploadHandoffDelivery>;
  removeLinks(
    brainUrl: string,
    removal: LinkRemoval,
    root: AssetRootKind,
  ): Promise<UploadHandoffDelivery>;
  leaseLinks(brainUrl: string, lease: LinkLease): void;
  releaseLinks(brainUrl: string, lease: LinkLease): void;
  reconcile(brainUrl: string): Promise<void>;
  rescan(brainUrl: string): Promise<boolean>;
  reviewStatus(
    brainUrl: string,
    expect: FolderSafetyExpectation,
  ): Promise<CloudFolderReviewStatusResult>;
  reviewPage(
    brainUrl: string,
    request: CloudFolderReviewPageRequest,
  ): Promise<CloudFolderReviewPageResult>;
  reviewRefresh(
    brainUrl: string,
    expect: FolderSafetyExpectation,
  ): Promise<CloudFolderReviewResult>;
  reviewKeepPaused(
    brainUrl: string,
    expect: FolderSafetyExpectation,
  ): Promise<CloudFolderReviewKeepPausedResult>;
  reviewResume(
    brainUrl: string,
    expect: CloudFolderReviewRevisionExpectation,
  ): Promise<CloudFolderReviewResult>;
  reviewApprove(
    brainUrl: string,
    expect: CloudFolderReviewRevisionExpectation,
  ): Promise<CloudFolderReviewResult>;
  reviewReject(
    brainUrl: string,
    expect: CloudFolderReviewRevisionExpectation,
  ): Promise<CloudFolderReviewResult>;
  reviewItemContent(
    brainUrl: string,
    request: CloudFolderReviewItemRequest,
  ): Promise<CloudFolderReviewItemContentResult>;
  stageConflictChoice(
    brainUrl: string,
    request: CloudFolderStageChoiceRequest,
  ): Promise<CloudFolderStageResult>;
  unstageConflictChoice(
    brainUrl: string,
    request: CloudFolderUnstageChoiceRequest,
  ): Promise<CloudFolderStageResult>;
  safetyStatus(brainUrl: string): Promise<FolderSafetyCommandResult>;
  reconnectRoot(
    brainUrl: string,
    expect: FolderSafetyExpectation,
  ): Promise<FolderSafetyCommandResult>;
  confirmRootReplacement(
    brainUrl: string,
    expect: FolderSafetyExpectation,
  ): Promise<FolderSafetyCommandResult>;
  reenableFolder(
    brainUrl: string,
    expect: FolderSafetyExpectation,
  ): Promise<FolderSafetyCommandResult>;
  retiredFolders(brainUrl: string): Promise<readonly RetiredFolderState[]>;
  gitCoverage(brainUrl: string): Promise<CloudFolderGitCoverageResult>;
  confirmGitCoverage(
    brainUrl: string,
    request: CloudFolderConfirmBranchesRequest,
  ): Promise<CloudFolderConfirmBranchesResult>;
  branchProposal(folder: string): Promise<CloudFolderBranchProposal | null>;
  onDaemonEvent(listener: DaemonEventTap): () => void;
  stopAll(): Promise<void>;
  dispose(): void;
}

type UploadHandoffDelivery = 'accepted' | 'queued' | 'refused' | 'not-bound';

export type AssetRootKind = 'folder' | 'staging';

export interface AssetRoot {
  readonly kind: AssetRootKind;
  readonly folder: string;
}

export interface AssetHandoffQueue {
  hold(brainUrl: string, root: AssetRoot, handoff: UploadNowHandoff): void;
  pending(brainUrl: string, root: AssetRoot): readonly UploadNowHandoff[];
  delivered(brainUrl: string, root: AssetRoot, handoff: UploadNowHandoff): void;
  dropFile(brainUrl: string, root: AssetRoot, relPath: string): void;
  dropRoot(brainUrl: string, root: AssetRoot): void;
}

export interface OwnedAssetRoot extends AssetRoot {
  readonly account: string | null;
}

export interface AssetWriteTarget extends AssetRoot {
  readonly projectDir: string;
}

export type AssetWriteRoot =
  | AssetWriteTarget
  | { readonly kind: 'refused'; readonly reason: 'staging-unavailable' | 'disk' };

const SYNC_MODE_BY_ROOT = {
  folder: 'two-way',
  staging: 'upload-only',
} as const satisfies Record<AssetRootKind, SyncMode>;

export type StagingFolderResult =
  | { readonly ok: true; readonly folder: string }
  | { readonly ok: false; readonly reason: 'signed-out' | 'error'; readonly message: string };

export const STAGING_SIGNED_OUT = {
  ok: false,
  reason: 'signed-out',
  message: 'Sign in to this brain before adding files to it.',
} as const satisfies StagingFolderResult;

export type FolderLocalCopy =
  | { readonly relPath: string; readonly state: 'pending' }
  | {
      readonly relPath: string;
      readonly state: 'settled';
      readonly sha256: string;
      readonly etag?: string;
    };

const SETTLED_DIGEST = /^[0-9a-f]{64}$/;

function folderLocalCopyOf(value: unknown): FolderLocalCopy | null {
  if (typeof value !== 'object' || value === null) return null;
  const { relPath, state, sha256, etag } = value as {
    relPath?: unknown;
    state?: unknown;
    sha256?: unknown;
    etag?: unknown;
  };
  if (typeof relPath !== 'string' || relPath === '') return null;
  if (state === 'pending') return { relPath, state };
  if (state === 'settled' && typeof sha256 === 'string' && SETTLED_DIGEST.test(sha256)) {
    if (etag === undefined) return { relPath, state, sha256 };
    if (typeof etag === 'string' && parseCloudEtag(etag) !== null)
      return { relPath, state, sha256, etag };
  }
  return null;
}

function answeredLocalCopy(value: unknown): FolderLocalCopy | null {
  if (typeof value !== 'object' || value === null) return null;
  const { kind, copy } = value as { kind?: unknown; copy?: unknown };
  return kind === 'copy' ? folderLocalCopyOf(copy) : null;
}

function answeredLocalCopies(value: unknown): readonly FolderLocalCopy[] {
  if (typeof value !== 'object' || value === null) return [];
  const { kind, copies } = value as { kind?: unknown; copies?: unknown };
  if (kind !== 'copies' || !Array.isArray(copies)) return [];
  return copies.flatMap((copy) => {
    const parsed = folderLocalCopyOf(copy);
    return parsed === null ? [] : [parsed];
  });
}

type DaemonEventTap = (brainUrl: string, event: DaemonEvent, root: AssetRootKind) => void;

type DaemonAnswer = 'accepted' | 'stopping' | 'refused';

function daemonAnswer(value: unknown): DaemonAnswer {
  if (typeof value !== 'object' || value === null) return 'refused';
  const { kind, reason } = value as { kind?: unknown; reason?: unknown };
  if (kind === 'accepted') return 'accepted';
  return kind === 'refused' && (reason === 'stopping' || reason === 'held')
    ? 'stopping'
    : 'refused';
}

function answersDrained(value: unknown): boolean {
  return (
    typeof value === 'object' && value !== null && (value as { kind?: unknown }).kind === 'drained'
  );
}

const CREDENTIAL_LOST_PHASES: ReadonlySet<CloudAuthState['phase']> = new Set([
  'idle',
  'access-lost',
  'error',
]);

function leaseKey(lease: LinkLease): string {
  return `${lease.relPath}\u0000${lease.documentPath}`;
}

interface PendingCommand {
  settle: (outcome: FolderCommandOutcome) => void;
  timer: ReturnType<typeof setTimeout>;
}

interface BindingRuntime {
  readonly kind: AssetRootKind;
  projectUrl: string;
  folder: string;
  principalId: string | null;
  hostState: FolderHostState<FolderHostProcess>;
  readonly host: FolderHostProcess | null;
  readonly hostLog: MachineTransitionLog<
    FolderHostStateKind,
    FolderHostEventKind,
    FolderHostRefusal
  >;
  generation: number;
  desiredRunning: boolean;
  lifecycle: Promise<void>;
  scanSettled: boolean;
  resumeShutdownDeadline: (() => void) | null;
  crashTimes: number[];
  pauseReason: CloudFolderPauseReason | null;
  syncStateBackup: string | null;
  safety: CloudFolderSafety | null;
  clientOutdated: boolean;
  lastError: string | null;
  progress: CloudFolderProgress | null;
  checking: CloudFolderProgress | null;
  pending: Set<string>;
  uploads: Set<string>;
  incoming: number;
  lastSyncedAt: number | null;
  stuck: Map<string, CloudFolderStuckDoc>;
  automaticRecovery: CloudFolderAutomaticRecovery | null;
  reachable: boolean;
  unseen: number;
  activity: CloudFolderActivityRow[];
  commands: Map<string, PendingCommand>;
  removals: Map<string, LinkRemoval>;
  leases: Map<string, LinkLease>;
  commandEpoch: number;
  uploadsEnded: boolean;
  oweOnStop: boolean;
  readyWaiters: Set<(ready: boolean) => void>;
  updatedAt: number;
  hostExit: Promise<void> | null;
  resolveExit: (() => void) | null;
  credentialRejections: number;
  credentialRejectedAt: number;
  credentialResume: ReturnType<typeof setTimeout> | null;
  startRetryTimer: ReturnType<typeof setTimeout> | null;
  limitedStartRetries: number;
  startRetriesStopped: boolean;
}

type FolderStartRequest =
  | { readonly kind: 'auth'; readonly epoch: symbol; readonly state: CloudAuthState }
  | { readonly kind: 'resume'; readonly epoch: symbol; readonly projectUrl: string };

interface FolderReleaseIntent {
  readonly epoch: symbol;
  readonly runtime: BindingRuntime | undefined;
  readonly desiredRunning: boolean;
  readonly folder: string | null;
}

export function credentialHeaders(
  credential: CloudCredential | null,
): Record<string, string> | null {
  if (credential === null) return null;
  if (credential.mode === 'session') {
    return { Cookie: `${credential.cookieName}=${credential.token}` };
  }
  return { Authorization: `Bearer ${credential.accessToken}` };
}

export function folderNameFromBrain(brainName: string): string {
  return safeFolderName(brainName);
}

function otherInstallRefusal({ productLabel, folder, relation }: OtherInstallSync): string {
  const synced =
    relation === 'same'
      ? 'this folder'
      : relation === 'inside'
        ? `${folder}, which holds this folder`
        : `${folder}, which is inside this folder`;
  return `${productLabel} on this computer already syncs ${synced}, and one folder is synced by one OpenKnowledge app at a time. Ask the user to stop syncing it in ${productLabel} first, or choose another folder.`;
}

export function pathsOverlap(a: string, b: string): boolean {
  if (a === b) return true;
  const withSep = (p: string) => (p.endsWith(sep) ? p : `${p}${sep}`);
  return a.startsWith(withSep(b)) || b.startsWith(withSep(a));
}

export function derivePhase(runtime: {
  lastError: string | null;
  pauseReason: CloudFolderPauseReason | null;
  held?: boolean;
  recheckingUpdate?: boolean;
  registering?: boolean;
  hostStarting?: boolean;
  hostReady: boolean;
  scanSettled: boolean;
  progress: CloudFolderProgress | null;
  pending: number;
  heldPending: number;
  reachable: boolean;
  stuck: readonly Pick<CloudFolderStuckDoc, 'owner' | 'reason' | 'recovery'>[];
}): { phase: CloudFolderPhase; pauseReason: CloudFolderPauseReason | null } {
  if (runtime.lastError !== null) return { phase: 'error', pauseReason: null };
  if (runtime.pauseReason !== null) return { phase: 'paused', pauseReason: runtime.pauseReason };
  if (runtime.recheckingUpdate === true) {
    return {
      phase: runtime.hostReady && !runtime.reachable ? 'offline' : 'starting',
      pauseReason: null,
    };
  }
  const firstContact = runtime.registering === true && runtime.hostStarting === true;
  if (runtime.held === true && !firstContact) return { phase: 'paused', pauseReason: null };
  if (runtime.progress !== null && runtime.progress.done < runtime.progress.total) {
    return { phase: 'downloading', pauseReason: null };
  }
  if (!runtime.hostReady || !runtime.scanSettled) return { phase: 'starting', pauseReason: null };
  if (runtime.reachable && runtime.pending > runtime.heldPending) {
    return { phase: 'syncing', pauseReason: null };
  }
  if (runtime.stuck.some((doc) => cloudFolderStuckNeedsAttention(doc))) {
    return { phase: 'needs-attention', pauseReason: null };
  }
  if (!runtime.reachable) return { phase: 'offline', pauseReason: null };
  if (runtime.pending > 0) return { phase: 'syncing', pauseReason: null };
  if (runtime.stuck.some((doc) => cloudFolderStuckStanding(doc) === 'retrying')) {
    return { phase: 'repairing', pauseReason: null };
  }
  return { phase: 'up-to-date', pauseReason: null };
}

export function folderPauseForDaemonError(message: string): CloudFolderPauseReason | null {
  if (message === FOLDER_MISSING_DAEMON_MESSAGE) return 'folder-missing';
  if (message === RESIDENT_LIMIT_DAEMON_MESSAGE) return 'cap';
  if (message === DISK_FULL_DAEMON_MESSAGE) return 'disk-full';
  return null;
}

function stuckByAge(stuck: ReadonlyMap<string, CloudFolderStuckDoc>): CloudFolderStuckDoc[] {
  return [...stuck.values()].sort((a, b) => a.since - b.since);
}

export function normalizeCommandResult(value: unknown): CloudFolderCommandResult {
  if (typeof value !== 'object' || value === null) {
    return {
      ok: false,
      reason: 'error',
      message: 'Cloud sync returned an unreadable answer to that action.',
    };
  }
  const candidate = value as {
    ok?: unknown;
    reason?: unknown;
    message?: unknown;
    limitBytes?: unknown;
  };
  if (candidate.ok === true) return { ok: true };
  const reason = isCloudFolderCommandFailureReason(candidate.reason) ? candidate.reason : 'error';
  const { limitBytes } = candidate;
  return {
    ok: false,
    reason,
    message:
      typeof candidate.message === 'string' && candidate.message.length > 0
        ? candidate.message
        : 'Cloud sync could not complete that action.',
    ...(typeof limitBytes === 'number' && Number.isSafeInteger(limitBytes) && limitBytes > 0
      ? { limitBytes }
      : {}),
  };
}

export function normalizeConflictContent(value: unknown): CloudFolderConflictContent | null {
  if (typeof value !== 'object' || value === null) return null;
  const candidate = value as Record<string, unknown>;
  const strings = ['documentPath', 'relPath', 'base', 'ours', 'theirs', 'reason', 'shape'];
  if (strings.some((field) => typeof candidate[field] !== 'string')) return null;
  const staged = candidate.stagedChoice;
  const stagedChoice: CloudFolderConflictContent['stagedChoice'] =
    typeof staged === 'object' &&
    staged !== null &&
    'conflictId' in staged &&
    typeof staged.conflictId === 'string' &&
    staged.conflictId === candidate.documentPath &&
    'strategy' in staged &&
    (staged.strategy === 'mine' ||
      staged.strategy === 'cloud' ||
      staged.strategy === 'both' ||
      staged.strategy === 'content') &&
    'stagedAtMs' in staged &&
    typeof staged.stagedAtMs === 'number' &&
    Number.isFinite(staged.stagedAtMs)
      ? { conflictId: staged.conflictId, strategy: staged.strategy, stagedAtMs: staged.stagedAtMs }
      : null;
  return {
    ...(value as CloudFolderConflictContent),
    ...(candidate.stagedChoice === undefined ? {} : { stagedChoice }),
    revision: typeof candidate.revision === 'string' ? candidate.revision : '',
  };
}

export function normalizeHistoryRows(value: unknown): readonly CloudFolderHistoryRow[] {
  if (!Array.isArray(value)) return [];
  return value.filter(
    (row): row is CloudFolderHistoryRow =>
      typeof row === 'object' &&
      row !== null &&
      typeof (row as { incidentId?: unknown }).incidentId === 'string',
  );
}

export interface AssetRootViewDeps {
  readonly loadBindings: () => readonly CloudFolderBinding[];
  readonly currentPrincipal: (brainUrl: string) => string | null;
  readonly stagingRoots: StagingRoots;
  readonly realpath: (folder: string) => string;
  readonly boundFolder: (brainUrl: string) => string | null;
  readonly logger: Pick<FolderBindingLogger, 'error'>;
}

export type PreparedStaging =
  | { readonly ok: true; readonly folder: string; readonly principal: string }
  | Exclude<StagingFolderResult, { readonly ok: true }>;

export interface AssetRootViews {
  prepareStaging(brainUrl: string): PreparedStaging;
  writeRoot(
    brainUrl: string,
    ensureStaging: (brainUrl: string) => StagingFolderResult,
  ): AssetWriteRoot;
  assetRoots(brainUrl: string): readonly AssetRoot[];
  accountRoots(brainUrl: string, principal: string): readonly AssetRoot[];
  ownedRoots(brainUrl: string): readonly OwnedAssetRoot[];
}

export function assetRootViews(deps: AssetRootViewDeps): AssetRootViews {
  function existingFolder(folder: string): string | null {
    try {
      return deps.realpath(folder);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') return null;
      throw err;
    }
  }

  function stagedFolderOf(brainUrl: string, principal: string): string | null {
    return existingFolder(deps.stagingRoots.locate(brainUrl, principal).folder);
  }

  function policyRootOf(brainUrl: string, folder: string): string | null {
    try {
      return resolveBrainPolicyRoot(folder);
    } catch (error) {
      if (!(error instanceof BrainPolicyRootError)) throw error;
      deps.logger.error(
        {
          ...brainLogIdentity(brainUrl),
          event: 'folder.policy-root-unavailable',
          reason: error.reason,
          cause: policyFailureCause(error.cause),
        },
        'a file for a cloud folder was refused because its project policy root could not be resolved',
      );
      return null;
    }
  }

  function rootsOf(bound: string | null, staged: string | null): readonly AssetRoot[] {
    return [
      ...(bound === null ? [] : [{ kind: 'folder', folder: bound } as const]),
      ...(staged === null ? [] : [{ kind: 'staging', folder: staged } as const]),
    ];
  }

  return {
    prepareStaging(brainUrl) {
      const principal = deps.currentPrincipal(brainUrl);
      if (principal === null) return STAGING_SIGNED_OUT;
      try {
        const root: StagingRoot = deps.stagingRoots.locate(brainUrl, principal);
        deps.stagingRoots.record(root);
        return { ok: true, folder: deps.realpath(root.folder), principal };
      } catch (err) {
        deps.logger.error(
          { projectUrl: brainUrl, err: err instanceof Error ? err : new Error(String(err)) },
          'the folder for staged files could not be prepared',
        );
        return {
          ok: false,
          reason: 'error',
          message: err instanceof Error ? err.message : String(err),
        };
      }
    },
    writeRoot(brainUrl, ensureStaging) {
      const bound = deps.boundFolder(brainUrl);
      if (bound !== null) {
        const saved = deps
          .loadBindings()
          .find((binding) => binding.projectUrl === brainUrl && binding.folder === bound);
        const brainDir = saved?.projectDir ?? policyRootOf(brainUrl, bound);
        if (brainDir === null) return { kind: 'refused', reason: 'disk' };
        return { kind: 'folder', folder: bound, projectDir: brainDir };
      }
      const staged = ensureStaging(brainUrl);
      if (staged.ok) return { kind: 'staging', folder: staged.folder, projectDir: staged.folder };
      return {
        kind: 'refused',
        reason: staged.reason === 'signed-out' ? 'staging-unavailable' : 'disk',
      };
    },
    assetRoots(brainUrl) {
      const principal = deps.currentPrincipal(brainUrl);
      return rootsOf(
        deps.boundFolder(brainUrl),
        principal === null ? null : stagedFolderOf(brainUrl, principal),
      );
    },
    accountRoots(brainUrl, principal) {
      const bound = deps
        .loadBindings()
        .find(
          (b) =>
            b.projectUrl === brainUrl && (b.principalId === principal || b.principalId === null),
        );
      return rootsOf(bound?.folder ?? null, stagedFolderOf(brainUrl, principal));
    },
    ownedRoots(brainUrl) {
      const bound = deps
        .loadBindings()
        .filter((binding) => binding.projectUrl === brainUrl)
        .map(
          (binding): OwnedAssetRoot => ({
            kind: 'folder',
            folder: binding.folder,
            account:
              binding.principalId === null ? null : stagingAccountOf(brainUrl, binding.principalId),
          }),
        );
      const staged = deps.stagingRoots
        .list()
        .filter((root) => root.projectUrl === brainUrl)
        .flatMap((root): OwnedAssetRoot[] => {
          const folder = existingFolder(root.folder);
          return folder === null ? [] : [{ kind: 'staging', folder, account: root.account }];
        });
      return [...bound, ...staged];
    },
  };
}

type MoveBrainDeletionFolder = (
  folder: string,
  identity: RecordedRoot['identity'],
) => Promise<FolderTrashAnswer>;

type SyncStopRefusal = 'busy' | 'not-stopped' | 'cleanup-failed' | 'changed';

interface BrainDeletionFolder {
  readonly folder: string | null;
  withSyncOff<T>(
    run: () => Promise<T>,
    signal: AbortSignal,
    refused: (reason: SyncStopRefusal) => T,
  ): Promise<T>;
  probe(): Promise<'present' | 'missing' | 'changed' | 'unknown'>;
  moveToTrash(move: MoveBrainDeletionFolder): Promise<CloudFolderRemoveResult>;
}

const DELETING_BRAIN_REFUSAL = {
  ok: false,
  reason: 'unavailable',
  message: 'This brain is being deleted. Folder sync cannot start.',
} as const satisfies CloudFolderBindResult;

export interface LocalFolderBindingManager extends FolderBindingManager {
  forBrainDeletion(brainUrl: string, principal: string): BrainDeletionFolder;
  retireDeletedBrain(brainUrl: string): Promise<void>;
  syncPassState(brainUrl: string): CloudFolderState | null;
}

export function createFolderBindingManager(
  deps: FolderBindingManagerDeps,
): LocalFolderBindingManager {
  const requests = new BrainRequestQueues();
  const runtimes = new Map<string, BindingRuntime>();
  const roots = assetRootViews({ ...deps, boundFolder: persistedFolder });
  const stagingRuntimes = new Map<string, BindingRuntime>();
  const retiringRuntimes = new Set<BindingRuntime>();
  const lifecycleEpochs = new Map<string, symbol>();
  const startRequests = new Map<string, FolderStartRequest>();
  const removingFolders = new Set<string>();
  const deletingBrains = new Map<string, CloudFolderBinding | null>();
  const releases = new Map<string, FolderReleaseIntent>();
  const admissions = new Map<string, Promise<unknown>>();
  const listeners = new Set<(event: CloudFolderStateEvent) => void>();
  const daemonEventTaps = new Set<DaemonEventTap>();
  const shutdownTimeoutMs = deps.shutdownTimeoutMs ?? DEFAULT_SHUTDOWN_TIMEOUT_MS;
  const commandTimeoutMs = deps.commandTimeoutMs ?? COMMAND_TIMEOUT_MS;
  let activitySeq = 0;
  const retiredRecovery = deps.retiredRecovery ?? UNIMPLEMENTED_RETIRED_RECOVERY;
  const recoveryStates = new Map<string, RetiredRecoveryState>();

  const resumedBrains = new Set<string>();

  function retiredRecordFor(brainUrl: string, folder: string): RetiredCloudFolderBinding | null {
    return (
      deps.retiredBindings
        .list()
        .find((record) => record.projectUrl === brainUrl && record.folder === folder) ?? null
    );
  }

  function lifecycleEpoch(brainUrl: string): symbol {
    let epoch = lifecycleEpochs.get(brainUrl);
    if (epoch === undefined) {
      epoch = Symbol();
      lifecycleEpochs.set(brainUrl, epoch);
    }
    return epoch;
  }

  function cancelStartRequest(brainUrl: string): symbol {
    const epoch = Symbol();
    lifecycleEpochs.set(brainUrl, epoch);
    startRequests.delete(brainUrl);
    return epoch;
  }

  function requestBrain(request: FolderStartRequest): string {
    return request.kind === 'auth' ? request.state.projectUrl : request.projectUrl;
  }

  function currentStartRequest(request: FolderStartRequest): boolean {
    const brainUrl = requestBrain(request);
    return (
      lifecycleEpochs.get(brainUrl) === request.epoch && startRequests.get(brainUrl) === request
    );
  }

  function observeAuthTask(task: Promise<void>): void {
    void task.catch((error: unknown) => {
      if (error instanceof FolderShutdownHeldError) return;
      deps.logger.error(
        { event: 'folder.auth-transition-failed', cause: retentionFailureCause(error) },
        'cloud folder authentication task failed',
      );
    });
  }

  function retryStartRequest(brainUrl: string): void {
    const request = startRequests.get(brainUrl);
    if (request === undefined || !currentStartRequest(request) || releases.has(brainUrl)) return;
    if (request.kind === 'resume') observeAuthTask(runResumeRequest(request));
    else if (request.state.phase === 'authenticated') {
      observeAuthTask(handleStagingAuth(request));
      observeAuthTask(handleAuthState(request));
    }
  }

  function activeBinding(brainUrl: string): CloudFolderBinding | null {
    return bindingFor(brainUrl, deps.currentPrincipal(brainUrl));
  }

  function bindingFor(brainUrl: string, principal: string | null): CloudFolderBinding | null {
    const bound = deps
      .loadBindings()
      .filter((b) => b.projectUrl === brainUrl && retiredRecordFor(brainUrl, b.folder) === null);

    if (principal === null) {
      const running = runtimes.get(brainUrl)?.folder;
      return bound.find((b) => b.folder === running) ?? (bound.length === 1 ? bound[0] : null);
    }
    return (
      bound.find((b) => b.principalId === principal) ??
      bound.find((b) => b.principalId === null) ??
      null
    );
  }

  function persistedFolder(brainUrl: string): string | null {
    return activeBinding(brainUrl)?.folder ?? null;
  }

  function queueAdmission<T>(brainUrl: string, task: () => Promise<T>): Promise<T> {
    const prior = admissions.get(brainUrl) ?? Promise.resolve();
    const run = prior.then(task, task);
    admissions.set(
      brainUrl,
      run.then(
        () => {},
        () => {},
      ),
    );
    return run;
  }

  function emptyRuntime(brainUrl: string, folder: string, kind: AssetRootKind): BindingRuntime {
    return {
      kind,
      projectUrl: brainUrl,
      folder,
      principalId: null,
      hostState: FOLDER_HOST_IDLE,
      get host() {
        return folderHostProcess(this.hostState);
      },
      hostLog: hostLogFor(brainUrl, kind),
      generation: 0,
      desiredRunning: false,
      lifecycle: Promise.resolve(),
      scanSettled: false,
      crashTimes: [],
      pauseReason: null,
      syncStateBackup: null,
      safety: null,
      clientOutdated: false,
      lastError: null,
      progress: null,
      checking: null,
      pending: new Set<string>(),
      uploads: new Set<string>(),
      incoming: 0,
      lastSyncedAt: null,
      stuck: new Map<string, CloudFolderStuckDoc>(),
      automaticRecovery: null,
      reachable: true,
      unseen: 0,
      activity: [],
      commands: new Map<string, PendingCommand>(),
      removals: new Map<string, LinkRemoval>(),
      leases: new Map<string, LinkLease>(),
      commandEpoch: 0,
      uploadsEnded: false,
      oweOnStop: false,
      readyWaiters: new Set(),
      updatedAt: deps.now(),
      hostExit: null,
      resolveExit: null,
      resumeShutdownDeadline: null,
      credentialRejections: 0,
      credentialRejectedAt: 0,
      credentialResume: null,
      startRetryTimer: null,
      limitedStartRetries: 0,
      startRetriesStopped: false,
    };
  }

  function hostLogFor(
    brainUrl: string,
    kind: AssetRootKind,
  ): MachineTransitionLog<FolderHostStateKind, FolderHostEventKind, FolderHostRefusal> {
    const tagged = (fields: object) => ({
      ...fields,
      ...brainLogIdentity(brainUrl),
      root: kind,
    });
    return createMachineTransitionLog({
      machine: 'folder-sync.host',
      transitions: FOLDER_HOST_TRANSITIONS,
      logger: {
        info: (fields, message) => deps.logger.info(tagged(fields), message ?? ''),
        warn: (fields, message) => deps.logger.warn(tagged(fields), message ?? ''),
      },
    });
  }

  function sendHost(
    runtime: BindingRuntime,
    event: FolderHostEvent<FolderHostProcess>,
  ): FolderHostStep {
    const from = runtime.hostState;
    const { step, next } = stepFolderHost(from, event);
    if (step.kind === 'refuse') runtime.hostLog.refused(event.kind, from.kind, step.refusal);
    if (step.kind !== 'move') return step;
    runtime.hostState = next;
    runtime.hostLog.moved(event.kind, from.kind, next.kind);
    if (folderHostRetries(next) === 0) runtime.limitedStartRetries = 0;
    if (from.kind === 'waiting-for-retry' && runtime.startRetryTimer !== null) {
      clearTimeout(runtime.startRetryTimer);
      runtime.startRetryTimer = null;
    }
    return step;
  }

  function startWanting(runtime: BindingRuntime): void {
    runtime.desiredRunning = true;
    runtime.startRetriesStopped = false;
  }

  function stopWanting(runtime: BindingRuntime): void {
    runtime.desiredRunning = false;
    endRetryWait(runtime);
  }

  function endRetryWait(runtime: BindingRuntime): boolean {
    return sendHost(runtime, { kind: 'retry-wait-ended' }).kind === 'move';
  }

  function ensureRuntime(brainUrl: string, folder: string): BindingRuntime {
    const existing = runtimes.get(brainUrl);
    if (existing !== undefined) return existing;
    const created = emptyRuntime(brainUrl, folder, 'folder');
    runtimes.set(brainUrl, created);
    return created;
  }

  function stateFor(brainUrl: string, view?: 'sync-pass'): CloudFolderState | null {
    const folder = persistedFolder(brainUrl);
    if (folder === null) return null;
    const runtime = runtimes.get(brainUrl);
    if (runtime === undefined || runtime.folder !== folder)
      return snapshot(emptyRuntime(brainUrl, folder, 'folder'), view);
    return snapshot(runtime, view);
  }

  function snapshot(runtime: BindingRuntime, view?: 'sync-pass'): CloudFolderState {
    const stuck = stuckByAge(runtime.stuck);
    const incoming = runtime.reachable ? runtime.incoming : 0;
    const pending = runtime.pending.size + runtime.uploads.size + incoming;
    const heldPaths = new Set(
      stuck.filter((doc) => cloudFolderStuckNeedsAttention(doc)).map((doc) => doc.relPath),
    );
    const heldPending =
      incoming +
      [...runtime.pending, ...runtime.uploads].filter((relPath) => heldPaths.has(relPath)).length;
    const recheck =
      view === 'sync-pass' && !runtime.clientOutdated
        ? safetyDuringUpdateCheck(runtime.safety)
        : null;
    const safety = recheck?.safety ?? runtime.safety;
    const { phase, pauseReason } = derivePhase({
      lastError: runtime.lastError,
      pauseReason: legacyPauseReason(safety) ?? runtime.pauseReason,
      held: safetyHeld(safety),
      recheckingUpdate: recheck?.waiting === true,
      registering: safetyOnlyAwaitsRegistration(safety),
      hostStarting: runtime.hostState.kind === 'starting',
      hostReady: folderHostAnswers(runtime.hostState),
      scanSettled: runtime.scanSettled,
      progress: runtime.progress,
      pending,
      heldPending,
      reachable: runtime.reachable,
      stuck,
    });
    if (phase === 'up-to-date') runtime.lastSyncedAt = runtime.updatedAt;
    return {
      projectUrl: runtime.projectUrl,
      folder: runtime.folder,
      phase,
      pauseReason,
      safety,
      progress: phase === 'starting' ? runtime.checking : runtime.progress,
      pending,
      stuck,
      reachable: runtime.reachable,
      unseen: runtime.unseen,
      activity: [...runtime.activity],
      lastError: runtime.lastError,
      lastSyncedAt: runtime.lastSyncedAt,
      updatedAt: runtime.updatedAt,
      automaticRecovery: runtime.automaticRecovery ?? 'unknown',
      startRetry: startRetryStatus(runtime),
      restartable: restartable(runtime),
      ...(runtime.syncStateBackup !== null && isCloudFolderSyncStateProblem(pauseReason)
        ? { syncStateBackup: runtime.syncStateBackup }
        : {}),
    };
  }

  function startRetryStatus(runtime: BindingRuntime): CloudFolderStartRetry | null {
    if (folderHostRetryRequested(runtime.hostState)) return 'starting';
    if (folderHostRetrying(runtime.hostState))
      return runtime.hostState.kind === 'starting' ? 'starting' : 'waiting';
    return runtime.startRetriesStopped ? 'stopped' : null;
  }

  function restartable(runtime: BindingRuntime): boolean {
    if (
      folderHostRetrying(runtime.hostState) ||
      folderHostRetryRequested(runtime.hostState) ||
      runtime.host !== null
    )
      return false;
    if (runtime.pauseReason !== null)
      return PAUSE_REASONS_CLEARED_BY_A_RESTART.has(runtime.pauseReason);
    return runtime.lastError !== null && runtime.lastError !== CUSTODY_LOST;
  }

  function emit(event: CloudFolderStateEvent): void {
    for (const listener of listeners) {
      try {
        listener(event);
      } catch (err) {
        deps.logger.warn(
          { err: err instanceof Error ? err : new Error(String(err)) },
          'cloud folder state listener threw',
        );
      }
    }
  }

  function touch(runtime: BindingRuntime): void {
    runtime.updatedAt = deps.now();
    if (runtime.kind === 'folder' && runtimes.get(runtime.projectUrl) === runtime)
      emit({ projectUrl: runtime.projectUrl, state: snapshot(runtime) });
  }

  interface ActivityInput {
    kind: CloudFolderActivityKind;
    path: string;
    detail: string | null;
    reason?: string | null;
    unseen?: boolean;
  }

  function addActivity(runtime: BindingRuntime, input: ActivityInput): void {
    const at = deps.now();
    const reason = input.reason ?? null;
    const unseen = input.unseen ?? false;
    const newest = runtime.activity[0];
    if (
      newest !== undefined &&
      newest.kind === input.kind &&
      newest.path === input.path &&
      newest.reason !== CLOUD_FOLDER_LOSS_NOTICE_REASON &&
      reason !== CLOUD_FOLDER_LOSS_NOTICE_REASON &&
      at - newest.at <= ACTIVITY_COALESCE_WINDOW_MS
    ) {
      if (unseen && !newest.unseen) runtime.unseen += 1;
      runtime.activity[0] = {
        ...newest,
        at,
        detail: input.detail,
        reason,
        unseen: unseen || newest.unseen,
      };
      return;
    }
    if (unseen) runtime.unseen += 1;
    activitySeq += 1;
    runtime.activity.unshift({
      id: `a${activitySeq}`,
      path: input.path,
      kind: input.kind,
      at,
      detail: input.detail,
      reason,
      unseen,
    });
    while (runtime.activity.length > ACTIVITY_ROW_CAP) {
      const oldest = runtime.activity.findLastIndex(
        (row) => !cloudFolderActivityKeptUntilDismissed(row),
      );
      if (oldest === -1) break;
      const [dropped] = runtime.activity.splice(oldest, 1);
      if (dropped?.unseen === true && runtime.unseen > 0) runtime.unseen -= 1;
    }
  }

  function markStuck(
    runtime: BindingRuntime,
    event: Extract<DaemonEvent, { kind: 'doc-stuck' }>,
  ): void {
    let since = event.since;
    for (const [documentPath, entry] of runtime.stuck) {
      if (
        entry.incidentId !== event.incidentId ||
        (!event.incidentId && documentPath !== event.documentPath)
      )
        continue;
      since = Math.min(since, entry.since);
      if (documentPath !== event.documentPath) runtime.stuck.delete(documentPath);
    }
    const { kind: _kind, ...row } = event;
    runtime.stuck.set(event.documentPath, { ...row, since });
    addActivity(runtime, {
      kind: 'stuck',
      path: event.relPath,
      detail: event.detail,
      reason: event.reason,
    });
    deps.logger.warn(
      {
        projectUrl: runtime.projectUrl,
        incidentId: event.incidentId,
        [FOLDER_DOCUMENT_PATH_FIELD]: event.documentPath,
        reason: event.reason,
        ...(event.failedCheck === undefined ? {} : { failedCheck: event.failedCheck }),
        owner: event.owner,
        attempts: event.attempts,
      },
      'cloud folder document is stuck',
    );
  }

  function markUnstuck(
    runtime: BindingRuntime,
    event: Extract<DaemonEvent, { kind: 'doc-unstuck' }>,
  ): void {
    const existing = runtime.stuck.get(event.documentPath);
    if (
      existing === undefined ||
      !existing.incidentId ||
      existing.incidentId === event.incidentId
    ) {
      runtime.stuck.delete(event.documentPath);
    }
    addActivity(runtime, {
      kind: 'unstuck',
      path: event.relPath,
      detail: null,
      reason: event.how,
    });
    deps.logger.info(
      {
        projectUrl: runtime.projectUrl,
        incidentId: event.incidentId,
        [FOLDER_DOCUMENT_PATH_FIELD]: event.documentPath,
        how: event.how,
      },
      'cloud folder document is no longer stuck',
    );
  }

  function clearPauseProvenByWrite(
    runtime: BindingRuntime,
    cleared: ReadonlySet<CloudFolderPauseReason>,
  ): void {
    const paused = runtime.pauseReason;
    if (paused === null || !cleared.has(paused)) return;
    runtime.pauseReason = null;
    deps.logger.info(
      { projectUrl: runtime.projectUrl, pauseReason: paused },
      'cloud folder resumed because a write succeeded',
    );
  }

  function applySafetyStatus(runtime: BindingRuntime, safety: CloudFolderSafety): void {
    const wasHeld = safetyHeld(runtime.safety);
    runtime.safety = mergeSafetyProjection(runtime.safety, safety);
    if (runtime.pauseReason === 'folder-missing' && legacyPauseReason(safety) !== 'folder-missing')
      runtime.pauseReason = null;
    if (!wasHeld || safetyHeld(safety)) return;
    deps.logger.info({ projectUrl: runtime.projectUrl }, 'cloud folder safety holds cleared');
    if (runtime.kind === 'folder') void deliverInheritance(runtime);
    replayHandoffs(runtime);
  }

  function clearDiskFullPause(runtime: BindingRuntime): void {
    if (runtime.pauseReason !== 'disk-full') return;
    runtime.pauseReason = null;
    deps.logger.info(
      { projectUrl: runtime.projectUrl, pauseReason: 'disk-full' },
      'cloud folder resumed because disk space is available again',
    );
  }

  function applyDrainReport(runtime: BindingRuntime, undrained: boolean): void {
    if (runtime.kind === 'staging') {
      if (!undrained) void confirmDrained(runtime);
      return;
    }
    const binding = deps
      .loadBindings()
      .find((b) => b.projectUrl === runtime.projectUrl && b.folder === runtime.folder);
    if (binding === undefined || (binding.undrained === true) === undrained) return;
    deps.persistUndrained(runtime.projectUrl, runtime.folder, undrained);
  }

  function applyDaemonEvent(runtime: BindingRuntime, event: DaemonEvent): void {
    const pendingChanged = applyPendingPathEvent(runtime.pending, event);
    if (event.kind === 'drained' || event.kind === 'undrained') {
      applyDrainReport(runtime, event.kind === 'undrained');
      return;
    }
    switch (event.kind) {
      case 'scan':
        if (event.done < event.total) {
          runtime.progress = { done: event.done, total: event.total };
        } else {
          runtime.progress = null;
          runtime.scanSettled = true;
        }
        break;
      case 'recovering':
        runtime.checking =
          event.done < event.total ? { done: event.done, total: event.total } : null;
        break;
      case 'server-index':
        runtime.scanSettled = true;
        break;
      case 'incoming':
        runtime.incoming = event.remaining;
        break;
      case 'materialized':
        clearPauseProvenByWrite(runtime, PAUSE_REASONS_CLEARED_BY_A_LOCAL_WRITE);
        addActivity(runtime, { kind: 'downloaded', path: event.relPath, detail: null });
        break;
      case 'pushed':
        addActivity(runtime, { kind: 'syncing', path: event.relPath, detail: null });
        break;
      case 'acked':
        clearPauseProvenByWrite(runtime, PAUSE_REASONS_CLEARED_BY_A_CLOUD_ACK);
        addActivity(runtime, { kind: 'reached-cloud', path: event.relPath, detail: null });
        break;
      case 'created':
        clearPauseProvenByWrite(runtime, PAUSE_REASONS_CLEARED_BY_A_LOCAL_WRITE);
        addActivity(runtime, { kind: 'created-locally', path: event.relPath, detail: null });
        break;
      case 'renamed':
        if (runtime.uploads.delete(event.from)) runtime.uploads.add(event.to);
        addActivity(runtime, { kind: 'renamed', path: event.to, detail: event.from });
        break;
      case 'deleted':
        runtime.uploads.delete(event.relPath);
        addActivity(runtime, { kind: 'deleted', path: event.relPath, detail: event.trashedPath });
        break;
      case 'upload-created':
        if (event.deduped) runtime.uploads.delete(event.relPath);
        else runtime.uploads.add(event.relPath);
        break;
      case 'upload-status':
        if (OUTSTANDING_UPLOAD_STATUS[event.status.kind]) runtime.uploads.add(event.relPath);
        else runtime.uploads.delete(event.relPath);
        break;
      case 'upload-settled':
        runtime.uploads.delete(event.relPath);
        runtime.uploads.delete(event.finalPath);
        break;
      case 'push-dropped':
        if (pendingChanged) {
          deps.logger.info(
            {
              projectUrl: runtime.projectUrl,
              [FOLDER_DOCUMENT_PATH_FIELD]: event.documentPath,
              relPath: event.relPath,
            },
            'cloud folder dropped an unacknowledged push',
          );
        }
        break;
      case 'doc-stuck':
        markStuck(runtime, event);
        break;
      case 'doc-unstuck':
        markUnstuck(runtime, event);
        break;
      case 'reachability':
        runtime.reachable = event.reachable;
        break;
      case 'recovery-capability':
        runtime.automaticRecovery = event.capability;
        break;
      case 'repair':
        addActivity(runtime, {
          kind: 'repaired',
          path: event.documentPath ?? '',
          detail: null,
          reason: event.outcome,
        });
        break;
      case 'notice':
        if (event.reason === DISK_SPACE_AVAILABLE_NOTICE) {
          clearDiskFullPause(runtime);
          break;
        }
        addActivity(runtime, {
          kind: 'info',
          path: event.doc ?? '',
          detail: event.detail,
          reason: event.reason,
          unseen: NOTICE_NEEDS_ATTENTION[event.reason],
        });
        break;
      case 'auth-error':
        runtime.pauseReason = 'auth';
        addActivity(runtime, { kind: 'error', path: '', detail: event.message });
        break;
      case 'safety': {
        const safety = folderSafetyOf(event);
        if (safety !== null) {
          runtime.clientOutdated = event.clientOutdated === true;
          applySafetyStatus(runtime, { ...safety, ...safetyProjectionOf(event) });
        } else
          deps.logger.warn(
            { projectUrl: runtime.projectUrl },
            'cloud folder reported an unreadable safety status',
          );
        break;
      }
      case 'error': {
        const pauseReason = folderPauseForDaemonError(event.message);
        if (pauseReason !== null) {
          runtime.pauseReason = pauseReason;
        } else {
          deps.logger.warn(
            {
              projectUrl: runtime.projectUrl,
              [FOLDER_DOCUMENT_PATH_FIELD]: event.documentPath,
              message: event.message,
            },
            'cloud folder reported a failure',
          );
        }
        addActivity(runtime, {
          kind: 'error',
          path: event.documentPath ?? '',
          detail: event.message,
          reason: pauseReason,
          unseen: pauseReason === null,
        });
        break;
      }
    }
    touch(runtime);
  }

  function applyHostError(
    runtime: BindingRuntime,
    message: string,
    kind: FolderHostErrorKind | undefined,
    syncStateBackup: string | undefined,
  ): void {
    const held = runtime.hostState.kind === 'held';
    const retries =
      kind !== undefined &&
      !held &&
      spendStartRetry(runtime, START_FAILURE_POLICY[kind].retry, kind);
    sendHost(runtime, {
      kind:
        kind === undefined
          ? 'host-shutdown-error'
          : retries
            ? 'host-failed-retryable'
            : 'host-failed-to-start',
    });
    if (held) {
      runtime.lastError = `${RETENTION_PENDING_MESSAGE} ${message}`;
      touch(runtime);
    }
    if (!runtime.desiredRunning || held) {
      deps.logger.warn(
        { projectUrl: runtime.projectUrl, kind: kind ?? 'shutdown' },
        `cloud folder host reported an error while stopping: ${message}`,
      );
      return;
    }
    if (kind !== undefined && !retries) runtime.desiredRunning = false;
    const pause = kind === undefined ? null : START_FAILURE_POLICY[kind].pause;
    if (pause !== null) {
      runtime.pauseReason = pause;
      runtime.syncStateBackup = syncStateBackup ?? null;
      runtime.lastError = null;
    } else {
      runtime.lastError = message;
      dropRetriedPause(runtime);
    }
    deps.logger.warn({ projectUrl: runtime.projectUrl, kind: kind ?? 'shutdown' }, message);
    touch(runtime);
  }

  function recordCrash(runtime: BindingRuntime): boolean {
    const at = deps.now();
    runtime.crashTimes = runtime.crashTimes.filter((when) => at - when < CRASH_WINDOW_MS);
    runtime.crashTimes.push(at);
    return runtime.crashTimes.length >= 2;
  }

  function markRowsSeen(runtime: BindingRuntime): void {
    runtime.unseen = 0;
    for (let index = 0; index < runtime.activity.length; index += 1) {
      const row = runtime.activity[index];
      if (row?.unseen !== true) continue;
      if (cloudFolderActivityKeptUntilDismissed(row)) runtime.unseen += 1;
      else runtime.activity[index] = { ...row, unseen: false };
    }
  }

  function clearSessionCounters(runtime: BindingRuntime): void {
    runtime.pending.clear();
    runtime.uploads.clear();
    runtime.incoming = 0;
    runtime.stuck.clear();
    runtime.reachable = true;
    markRowsSeen(runtime);
  }

  function failPendingCommands(
    runtime: BindingRuntime,
    reason: CloudFolderCommandFailureReason,
    message: string,
  ): void {
    const pending = [...runtime.commands.values()];
    runtime.commands.clear();
    for (const entry of pending) {
      clearTimeout(entry.timer);
      entry.settle({ ok: false, reason, message });
    }
  }

  function settleCommand(runtime: BindingRuntime, message: FolderHostCommandResultMessage): void {
    const entry = runtime.commands.get(message.id);
    if (entry === undefined) return;
    runtime.commands.delete(message.id);
    clearTimeout(entry.timer);
    if (message.ok) {
      entry.settle({ ok: true, result: message.result });
      return;
    }
    entry.settle({
      ok: false,
      reason: message.error === 'not-ready' ? 'busy' : 'error',
      message: message.error,
    });
  }

  function sendCommand(
    runtime: BindingRuntime,
    command: FolderCommand | FolderStagingCommand,
    timeoutMs: number = commandTimeoutMs,
  ): Promise<FolderCommandOutcome> {
    const host = runtime.host;
    if (host === null) {
      return Promise.resolve({
        ok: false,
        reason: 'not-bound',
        message: 'Cloud sync is not running for this brain.',
      });
    }
    const id = randomUUID();
    return new Promise<FolderCommandOutcome>((resolve) => {
      const timer = setTimeout(() => {
        runtime.commands.delete(id);
        resolve({
          ok: false,
          reason: 'busy',
          message: 'Cloud sync did not answer in time. Try again in a moment.',
        });
      }, timeoutMs);
      timer.unref?.();
      runtime.commands.set(id, { settle: resolve, timer });
      try {
        host.postMessage({ type: 'command', id, command });
      } catch (err) {
        runtime.commands.delete(id);
        clearTimeout(timer);
        deps.logger.warn(
          {
            projectUrl: runtime.projectUrl,
            command: command.kind,
            err: err instanceof Error ? err : new Error(String(err)),
          },
          'cloud folder command could not be posted to the host',
        );
        resolve({
          ok: false,
          reason: 'not-bound',
          message: 'Cloud sync is not running for this brain.',
        });
      }
    });
  }

  function persistedRuntime(brainUrl: string): BindingRuntime | null {
    const runtime = runtimes.get(brainUrl);
    return runtime !== undefined && runtime.folder === persistedFolder(brainUrl) ? runtime : null;
  }

  async function retryAsset(brainUrl: string, relPath: string): Promise<CloudFolderCommandResult> {
    const candidates = [stagingRuntimes.get(brainUrl) ?? null, persistedRuntime(brainUrl)].filter(
      (runtime): runtime is BindingRuntime => runtime !== null,
    );
    const held = candidates.flatMap((runtime) =>
      [...runtime.stuck.values()]
        .filter((doc) => doc.relPath === relPath)
        .map((doc) => ({ runtime, documentPath: doc.documentPath })),
    );
    if (held.length === 0) {
      return candidates.some(hostAnswers)
        ? { ok: false, reason: 'not-stuck', message: 'This file is not held.' }
        : {
            ok: false,
            reason: 'not-bound',
            message: 'Cloud sync is not running for this brain.',
          };
    }
    let answer: CloudFolderCommandResult | null = null;
    for (const { runtime, documentPath } of held) {
      const outcome = await sendCommand(runtime, { kind: 'retry-doc', documentPath });
      const result = outcome.ok ? normalizeCommandResult(outcome.result) : outcome;
      if (answer === null || !answer.ok) answer = result;
    }
    return answer ?? { ok: false, reason: 'error', message: 'Cloud sync could not retry that.' };
  }

  async function runCommand(
    brainUrl: string,
    command: FolderCommand,
  ): Promise<FolderCommandOutcome> {
    const runtime = persistedRuntime(brainUrl);
    if (runtime === null) {
      return {
        ok: false,
        reason: 'not-bound',
        message: 'This brain does not keep a local folder.',
      };
    }
    return await sendCommand(runtime, command);
  }

  function hostAnswers(runtime: BindingRuntime): boolean {
    return folderHostAnswers(runtime.hostState);
  }

  function settleReadyWaiters(runtime: BindingRuntime, ready: boolean): void {
    for (const waiter of runtime.readyWaiters) waiter(ready);
  }

  async function whenAnswering(runtime: BindingRuntime): Promise<boolean> {
    await runtime.lifecycle;
    if (runtime.host === null) return false;
    if (hostAnswers(runtime)) return true;
    return await new Promise<boolean>((resolve) => {
      const waiter = (ready: boolean): void => {
        clearTimeout(timer);
        runtime.readyWaiters.delete(waiter);
        resolve(ready);
      };
      const timer = setTimeout(() => waiter(false), commandTimeoutMs);
      timer.unref?.();
      runtime.readyWaiters.add(waiter);
    });
  }

  function rootOf(runtime: BindingRuntime): AssetRoot {
    return { kind: runtime.kind, folder: runtime.folder };
  }

  function heldHandoffs(runtime: BindingRuntime): readonly UploadNowHandoff[] {
    return deps.handoffs.pending(runtime.projectUrl, rootOf(runtime));
  }

  function pendingHandoffEvent(handoff: UploadNowHandoff): DaemonEvent {
    return { kind: 'upload-status', relPath: handoff.relPath, status: { kind: 'settling' } };
  }

  function ownsRuntime(runtime: BindingRuntime): boolean {
    return (
      runtime.principalId !== null &&
      runtime.principalId === deps.currentPrincipal(runtime.projectUrl)
    );
  }

  function announcePendingHandoffs(runtime: BindingRuntime): void {
    if (!ownsRuntime(runtime)) return;
    for (const handoff of heldHandoffs(runtime))
      tapDaemonEvent(runtime, pendingHandoffEvent(handoff));
  }

  function queuedHandoff(
    runtime: BindingRuntime,
    handoff: UploadNowHandoff,
  ): UploadHandoffDelivery {
    if (ownsRuntime(runtime)) tapDaemonEvent(runtime, pendingHandoffEvent(handoff));
    return 'queued';
  }

  function dropHeldStagedFile(brainUrl: string, removal: LinkRemoval): void {
    for (const owned of roots.ownedRoots(brainUrl)) {
      if (owned.kind !== 'staging') continue;
      const root: AssetRoot = { kind: 'staging', folder: owned.folder };
      const held = deps.handoffs
        .pending(brainUrl, root)
        .some(
          (handoff) => handoff.relPath === removal.relPath && handoff.sha256 === removal.sha256,
        );
      if (held) deps.handoffs.dropFile(brainUrl, root, removal.relPath);
    }
  }

  function waitingHandoff(brainUrl: string, handoff: UploadNowHandoff): UploadHandoffDelivery {
    tapBrainEvent(brainUrl, 'staging', {
      kind: 'upload-status',
      relPath: handoff.relPath,
      status: { kind: 'waiting-for-connection' },
    });
    return 'queued';
  }

  async function deliverHandoff(
    runtime: BindingRuntime,
    root: AssetRoot,
    handoff: UploadNowHandoff,
  ): Promise<UploadHandoffDelivery> {
    const outcome = await sendCommand(runtime, { kind: 'upload-now', ...handoff });
    if (!outcome.ok) return queuedHandoff(runtime, handoff);
    const answer = daemonAnswer(outcome.result);
    if (answer === 'stopping') return queuedHandoff(runtime, handoff);
    deps.handoffs.delivered(runtime.projectUrl, root, handoff);
    if (answer === 'refused') {
      deps.logger.warn(
        { projectUrl: runtime.projectUrl, relPath: handoff.relPath },
        'cloud folder refused an upload hand-off',
      );
    }
    return answer;
  }

  async function deliverRemoval(
    runtime: BindingRuntime,
    removal: LinkRemoval,
  ): Promise<UploadHandoffDelivery> {
    const outcome = await sendCommand(runtime, { kind: 'remove-links', ...removal });
    if (!outcome.ok) return 'queued';
    const answer = daemonAnswer(outcome.result);
    if (answer === 'stopping') return 'queued';
    runtime.removals.delete(removal.relPath);
    if (answer === 'refused') {
      deps.logger.warn(
        { projectUrl: runtime.projectUrl, relPath: removal.relPath },
        'cloud folder refused to remove the links of a removed file',
      );
    }
    return answer;
  }

  async function deliverLease(
    runtime: BindingRuntime,
    kind: 'lease-links' | 'release-links',
    lease: LinkLease,
  ): Promise<void> {
    const outcome = await sendCommand(runtime, { kind, ...lease });
    if (!outcome.ok || daemonAnswer(outcome.result) !== 'refused') return;
    const key = leaseKey(lease);
    if (kind === 'lease-links' && runtime.leases.get(key) === lease) runtime.leases.delete(key);
    deps.logger.warn(
      { projectUrl: runtime.projectUrl, relPath: lease.relPath },
      'cloud folder refused a window lease on a link fix',
    );
  }

  async function deliverInheritance(runtime: BindingRuntime): Promise<void> {
    const relPaths = deps.trackedAssets?.(runtime.projectUrl) ?? [];
    if (relPaths.length === 0) return;
    const outcome = await sendCommand(runtime, { kind: 'inherit-statuses', relPaths });
    if (!outcome.ok || daemonAnswer(outcome.result) !== 'refused') return;
    deps.logger.warn(
      { projectUrl: runtime.projectUrl },
      'cloud folder refused the file statuses main still shows',
    );
  }

  function replayHandoffs(runtime: BindingRuntime): void {
    if (!hostAnswers(runtime)) return;
    const root = rootOf(runtime);
    for (const handoff of heldHandoffs(runtime)) void deliverHandoff(runtime, root, handoff);
    for (const removal of runtime.removals.values()) void deliverRemoval(runtime, removal);
    for (const lease of runtime.leases.values()) void deliverLease(runtime, 'lease-links', lease);
  }

  async function reconcileRuntime(runtime: BindingRuntime): Promise<void> {
    const outcome = await sendCommand(runtime, { kind: 'reconcile' });
    if (outcome.ok) return;
    deps.logger.info(
      { projectUrl: runtime.projectUrl, reason: outcome.reason },
      'cloud folder could not reconcile on request',
    );
  }

  function deliverDaemonEvent(
    tap: DaemonEventTap,
    brainUrl: string,
    root: AssetRootKind,
    event: DaemonEvent,
  ): void {
    try {
      tap(brainUrl, event, root);
    } catch (err) {
      deps.logger.warn(
        {
          projectUrl: brainUrl,
          root,
          eventKind: event.kind,
          err: err instanceof Error ? err : new Error(String(err)),
        },
        'cloud folder daemon event listener threw',
      );
    }
  }

  function tapBrainEvent(brainUrl: string, root: AssetRootKind, event: DaemonEvent): void {
    for (const tap of daemonEventTaps) deliverDaemonEvent(tap, brainUrl, root, event);
  }

  function tapDaemonEvent(runtime: BindingRuntime, event: DaemonEvent): void {
    tapBrainEvent(runtime.projectUrl, runtime.kind, event);
  }

  function handleHostExit(runtime: BindingRuntime): void {
    const retiring = retiringRuntimes.delete(runtime);
    const from = runtime.hostState;
    sendHost(runtime, { kind: 'exited' });
    runtime.scanSettled = false;
    runtime.progress = null;
    runtime.checking = null;
    failPendingCommands(
      runtime,
      'not-bound',
      'Cloud sync stopped before it could finish that action.',
    );
    clearSessionCounters(runtime);
    settleReadyWaiters(runtime, false);
    runtime.resolveExit?.();
    runtime.resolveExit = null;
    runtime.resumeShutdownDeadline = null;
    if (from.kind === 'failing-retryable') {
      if (retiring || !runtime.desiredRunning) stopWanting(runtime);
      else scheduleStartRetry(runtime);
      touch(runtime);
      return;
    }
    if (from.kind === 'failing' || from.kind === 'failing-retry-requested') {
      if (retiring || !runtime.desiredRunning) endRetryWait(runtime);
      touch(runtime);
      if (!retiring && runtime.desiredRunning) void enqueue(runtime, () => doStart(runtime));
      return;
    }
    if (from.kind === 'held') {
      deps.logger.warn(
        { projectUrl: runtime.projectUrl, retention: runtime.lastError },
        'cloud folder host exited while unsaved edits were held in memory',
      );
      if (runtime.lastError?.startsWith(RETENTION_PENDING_MESSAGE) === true)
        runtime.lastError = null;
      addActivity(runtime, {
        kind: 'info',
        path: '',
        detail: null,
        reason: CLOUD_FOLDER_LOSS_NOTICE_REASON,
        unseen: true,
      });
    }
    if (!folderHostRunning(from) || !runtime.desiredRunning) {
      touch(runtime);
      if (!retiring) {
        if (runtime.desiredRunning) void enqueue(runtime, () => doStart(runtime));
        retryStartRequest(runtime.projectUrl);
      }
      return;
    }
    if (recordCrash(runtime)) {
      runtime.desiredRunning = false;
      runtime.pauseReason = 'crashed';
      deps.logger.error(
        { projectUrl: runtime.projectUrl },
        'cloud folder host crashed twice within the restart window — giving up',
      );
      touch(runtime);
      return;
    }
    deps.logger.warn(
      { projectUrl: runtime.projectUrl },
      'cloud folder host exited unexpectedly — restarting once',
    );
    touch(runtime);
    void enqueue(runtime, () => doStart(runtime));
  }

  function enqueue(
    runtime: BindingRuntime,
    task: () => Promise<void>,
    propagateHeld = false,
  ): Promise<void> {
    const run = runtime.lifecycle.then(task, task);
    const settled = run.catch((err: unknown) => {
      deps.logger.error(
        {
          projectUrl: runtime.projectUrl,
          err: err instanceof Error ? err : new Error(String(err)),
        },
        'cloud folder lifecycle task failed',
      );
    });
    runtime.lifecycle = settled;
    return propagateHeld
      ? run.catch((error: unknown) => {
          if (error instanceof FolderShutdownHeldError) throw error;
          return settled;
        })
      : settled;
  }

  async function custodyKept(runtime: BindingRuntime): Promise<boolean> {
    let custody: CustodyState;
    try {
      custody = await deps.custodyState(runtime.projectUrl, runtime.folder);
    } catch (err) {
      runtime.lastError = err instanceof Error ? err.message : String(err);
      deps.logger.error(
        {
          projectUrl: runtime.projectUrl,
          err: err instanceof Error ? err : new Error(String(err)),
        },
        'cloud folder sync state could not be checked',
      );
      startFailed(runtime, 'limited');
      return false;
    }
    if (!runtime.desiredRunning) return false;
    if (custody === 'present') return true;
    stopWanting(runtime);
    dropRetriedPause(runtime);
    runtime.lastError = CUSTODY_LOST;
    deps.logger.warn(
      { projectUrl: runtime.projectUrl, custody },
      'cloud folder sync state is missing',
    );
    touch(runtime);
    return false;
  }

  function spendStartRetry(
    runtime: BindingRuntime,
    budget: StartRetryBudget,
    failure: FolderHostErrorKind | 'before-fork',
  ): boolean {
    if (budget === 'none' || !runtime.desiredRunning) return false;
    if (budget === 'until-it-starts') return true;
    if (runtime.limitedStartRetries >= LIMITED_START_RETRIES) {
      runtime.startRetriesStopped = true;
      deps.logger.error(
        {
          ...brainLogIdentity(runtime.projectUrl),
          failure,
          pauseReason: runtime.pauseReason,
          tries: runtime.limitedStartRetries,
        },
        'cloud folder could not start after its limited retries; giving up until a restart',
      );
      return false;
    }
    runtime.limitedStartRetries += 1;
    return true;
  }

  function dropRetriedPause(runtime: BindingRuntime): void {
    if (runtime.pauseReason !== null && PAUSE_REASONS_RETRIED_AT_START.has(runtime.pauseReason))
      runtime.pauseReason = null;
  }

  function startFailed(runtime: BindingRuntime, then: StartRetryBudget): void {
    dropRetriedPause(runtime);
    if (spendStartRetry(runtime, then, 'before-fork')) {
      sendHost(runtime, { kind: 'start-failed-retryable' });
      scheduleStartRetry(runtime);
    } else stopWanting(runtime);
    touch(runtime);
  }

  function scheduleStartRetry(runtime: BindingRuntime): void {
    if (runtime.hostState.kind !== 'waiting-for-retry') return;
    const wait = folderStartRetryDelayMs(runtime.hostState.retries, deps.random ?? Math.random);
    deps.logger.info(
      {
        ...brainLogIdentity(runtime.projectUrl),
        retries: runtime.hostState.retries,
        pauseReason: runtime.pauseReason,
        waitMs: wait,
      },
      'cloud folder could not start; starting again after a backoff',
    );
    runtime.startRetryTimer = setTimeout(() => {
      runtime.startRetryTimer = null;
      if (runtime.desiredRunning) void enqueue(runtime, () => doStart(runtime));
      else if (endRetryWait(runtime)) touch(runtime);
    }, wait);
  }

  function startIfStranded(runtime: BindingRuntime): void {
    if (!runtime.desiredRunning || runtime.host !== null || runtime.startRetryTimer !== null)
      return;
    void enqueue(runtime, () => doStart(runtime));
  }

  async function doStart(runtime: BindingRuntime): Promise<void> {
    if (!runtime.desiredRunning || runtime.host !== null || deps.mayStartHost?.() === false) return;
    if (runtime.kind === 'folder' && !(await custodyKept(runtime))) return;
    if (ownedHeaders(runtime) === null) {
      stopWanting(runtime);
      runtime.pauseReason = 'signed-out';
      touch(runtime);
      return;
    }
    const generation = runtime.generation + 1;
    runtime.generation = generation;
    let stateDir: string;
    try {
      stateDir = await deps.stateDirFor(runtime.projectUrl, runtime.folder);
      if (runtime.kind === 'staging') deps.mkdir(stateDir);
    } catch (err) {
      runtime.lastError = err instanceof Error ? err.message : String(err);
      deps.logger.error(
        {
          projectUrl: runtime.projectUrl,
          err: err instanceof Error ? err : new Error(String(err)),
        },
        'cloud folder state directory could not be derived',
      );
      startFailed(runtime, 'limited');
      return;
    }
    if (
      !runtime.desiredRunning ||
      runtime.generation !== generation ||
      deps.mayStartHost?.() === false
    )
      return;

    const initHeaders = ownedHeaders(runtime);
    if (initHeaders === null) {
      stopWanting(runtime);
      runtime.pauseReason = 'auth';
      touch(runtime);
      return;
    }

    runtime.uploadsEnded = false;
    runtime.oweOnStop = false;
    let host: FolderHostProcess;
    let brainDir = runtime.kind === 'staging' ? runtime.folder : undefined;
    let binding: CloudFolderBinding | null = null;
    try {
      binding = runtime.kind === 'folder' ? activeBinding(runtime.projectUrl) : null;
      if (binding !== null && binding.folder === runtime.folder)
        brainDir = binding.projectDir ?? resolveBrainPolicyRoot(runtime.folder);
    } catch (error) {
      const failure = error instanceof BrainPolicyRootError ? error : undefined;
      runtime.lastError =
        failure?.message ??
        'Folder sync could not start. Check the background process status and try again.';
      deps.logger.error(
        {
          ...brainLogIdentity(runtime.projectUrl),
          event:
            failure === undefined
              ? 'folder.startup-preparation-failed'
              : 'folder.policy-root-unavailable',
          ...(failure === undefined
            ? {
                errorName: error instanceof Error ? error.name : typeof error,
                code: boundedErrnoCode(error),
              }
            : { reason: failure.reason }),
          cause: policyFailureCause(failure === undefined ? error : failure.cause),
        },
        failure === undefined
          ? 'cloud folder startup preparation failed'
          : 'cloud folder project policy root could not be resolved',
      );
      startFailed(runtime, failure === undefined ? 'limited' : 'none');
      return;
    }
    if (
      binding !== null &&
      binding.projectDir === undefined &&
      brainDir !== undefined &&
      brainDir !== runtime.folder
    ) {
      try {
        deps.persistBinding({ ...binding, projectDir: brainDir });
      } catch (error) {
        runtime.lastError =
          'The folder sync settings could not be saved. Check available storage and permissions, then try again.';
        deps.logger.error(
          {
            ...brainLogIdentity(runtime.projectUrl),
            event: 'folder.binding-save-failed',
            cause: policyFailureCause(error),
          },
          'cloud folder settings could not be saved',
        );
        startFailed(runtime, 'limited');
        return;
      }
    }
    try {
      host = deps.forkHost(deps.hostEntry);
    } catch (err) {
      runtime.lastError = err instanceof Error ? err.message : String(err);
      deps.logger.error(
        {
          projectUrl: runtime.projectUrl,
          err: err instanceof Error ? err : new Error(String(err)),
        },
        'cloud folder host failed to start',
      );
      startFailed(runtime, 'limited');
      return;
    }
    const exit = Promise.withResolvers<void>();
    runtime.hostExit = exit.promise;
    const retrying = runtime.hostState.kind === 'waiting-for-retry';
    sendHost(runtime, { kind: 'forked', host });
    runtime.clientOutdated = false;
    runtime.scanSettled = false;
    runtime.progress = null;
    runtime.checking = null;
    if (!retrying) {
      runtime.pauseReason = null;
      runtime.lastError = null;
    }
    clearSessionCounters(runtime);
    host.on('message', (raw) => {
      if (runtime.generation !== generation) return;
      const message = raw as FolderHostOutgoingMessage;
      if (message?.type === 'brain-request') {
        requests.receive(host, runtime.projectUrl, runtime.principalId, message);
      } else if (message?.type === 'ready') {
        const recovered = folderHostRetrying(runtime.hostState);
        sendHost(runtime, { kind: 'ready' });
        if (recovered) {
          runtime.lastError = null;
          dropRetriedPause(runtime);
        }
        touch(runtime);
        if (runtime.kind === 'folder') void deliverInheritance(runtime);
        replayHandoffs(runtime);
        if (runtime.kind === 'staging') void startStaged(runtime);
        settleReadyWaiters(runtime, true);
      } else if (message?.type === 'event') {
        applyDaemonEvent(runtime, message.event);
        tapDaemonEvent(runtime, message.event);
      } else if (message?.type === 'credential-rejected') {
        parkForRejectedCredential(runtime, message.message).catch((err: unknown) => {
          deps.logger.error(
            {
              projectUrl: runtime.projectUrl,
              err: err instanceof Error ? err : new Error(String(err)),
            },
            'cloud folder could not stop for a rejected credential',
          );
        });
      } else if (message?.type === 'error') {
        applyHostError(runtime, message.message, message.kind, message.syncStateBackup);
      } else if (message?.type === 'command-result') {
        settleCommand(runtime, message);
      } else if (message?.type === 'shutdown-pending') {
        sendHost(runtime, { kind: 'shutdown-pending' });
        runtime.lastError = RETENTION_PENDING_MESSAGE;
        touch(runtime);
      } else if (message?.type === 'shutdown-settled') {
        const wasPending = runtime.hostState.kind === 'held';
        sendHost(runtime, { kind: 'shutdown-settled' });
        if (wasPending) runtime.lastError = null;
        touch(runtime);
        if (runtime.resumeShutdownDeadline !== null) runtime.resumeShutdownDeadline();
        else if (wasPending && runtime.host === host) {
          void enqueue(runtime, async () => {
            await doStop(runtime);
            if (runtime.desiredRunning) await doStart(runtime);
            retryStartRequest(runtime.projectUrl);
          });
        }
      } else if (message?.type === 'stopped') {
        sendHost(runtime, { kind: 'host-stopped' });
      }
    });
    host.on('exit', () => {
      requests.disconnect(host);
      exit.resolve();
      if (runtime.hostExit === exit.promise) runtime.hostExit = null;
      if (runtime.generation !== generation) return;
      handleHostExit(runtime);
    });
    host.postMessage({
      type: 'init',
      folder: runtime.folder,
      ...(brainDir === undefined ? {} : { projectDir: brainDir }),
      serverUrl: runtime.projectUrl,
      workspaceId: deps.brainIdFor(runtime.projectUrl),
      stateDir,
      mode: SYNC_MODE_BY_ROOT[runtime.kind],
      headers: initHeaders,
      principalId: runtime.principalId,
    });
    touch(runtime);
  }

  async function doStop(runtime: BindingRuntime): Promise<void> {
    const host = runtime.host;
    if (host === null) {
      if (endRetryWait(runtime)) touch(runtime);
      return;
    }
    sendHost(runtime, { kind: 'shutdown-posted' });
    const {
      promise: exited,
      resolve: resolveExit,
      reject: rejectExit,
    } = Promise.withResolvers<void>();
    runtime.resolveExit = resolveExit;
    let killTimer: ReturnType<typeof setTimeout> | null = null;
    const armDeadline = () => {
      if (killTimer !== null) clearTimeout(killTimer);
      killTimer = setTimeout(() => {
        if (runtime.host === host && runtime.hostState.kind === 'held') {
          const error = new FolderShutdownHeldError();
          runtime.lastError ??= error.message;
          touch(runtime);
          rejectExit(error);
          return;
        }
        if (runtime.host === host) {
          try {
            host.kill();
          } catch (err) {
            deps.logger.warn(
              {
                projectUrl: runtime.projectUrl,
                err: err instanceof Error ? err : new Error(String(err)),
              },
              'cloud folder host kill failed',
            );
          }
        }
        resolveExit();
      }, shutdownTimeoutMs);
      killTimer.unref?.();
    };
    runtime.resumeShutdownDeadline = armDeadline;
    const oweEnds = runtime.oweOnStop;
    runtime.oweOnStop = false;
    try {
      host.postMessage(oweEnds ? { type: 'shutdown', oweEnds: true } : { type: 'shutdown' });
    } catch (err) {
      deps.logger.warn(
        {
          projectUrl: runtime.projectUrl,
          err: err instanceof Error ? err : new Error(String(err)),
        },
        'cloud folder host shutdown post failed',
      );
    }
    armDeadline();
    try {
      await exited;
    } finally {
      if (killTimer !== null) clearTimeout(killTimer);
      if (runtime.resumeShutdownDeadline === armDeadline) runtime.resumeShutdownDeadline = null;
      if (runtime.resolveExit === resolveExit) runtime.resolveExit = null;
    }
    sendHost(runtime, { kind: 'stop-finished' });
    runtime.scanSettled = false;
    runtime.progress = null;
    runtime.checking = null;
    failPendingCommands(
      runtime,
      'not-bound',
      'Cloud sync stopped before it could finish that action.',
    );
    clearSessionCounters(runtime);
    runtime.resolveExit = null;
  }

  function startBinding(runtime: BindingRuntime): Promise<void> {
    startWanting(runtime);
    announcePendingHandoffs(runtime);
    return enqueue(runtime, () => doStart(runtime));
  }

  function linkedAnswer(runtime: BindingRuntime): CloudFolderLinkedResult {
    const { folder, hostState, lastError } = runtime;
    return lastError === null || folderHostRunning(hostState)
      ? { ok: true, folder }
      : { ok: false, reason: 'not-started', folder, message: lastError };
  }

  function stopBinding(runtime: BindingRuntime): Promise<void> {
    runtime.desiredRunning = false;
    cancelCredentialResume(runtime);
    return enqueue(runtime, () => doStop(runtime), true);
  }

  function markStopping(brainUrl: string): void {
    const runtime = runtimes.get(brainUrl);
    if (runtime !== undefined) runtime.desiredRunning = false;
  }

  function ownedHeaders(runtime: BindingRuntime): Record<string, string> | null {
    const headers = credentialHeaders(deps.currentCredential(runtime.projectUrl));
    if (headers === null) return null;
    const principal = deps.currentPrincipal(runtime.projectUrl);
    return principal !== null && principal === runtime.principalId ? headers : null;
  }

  async function settleOwner(
    brainUrl: string,
    current: () => boolean = () => true,
  ): Promise<BindingRuntime | null> {
    if (!current()) return null;
    let binding = activeBinding(brainUrl);
    const principal = deps.currentPrincipal(brainUrl);
    if (binding !== null && binding.principalId === null && principal !== null) {
      binding = { ...binding, principalId: principal };
      deps.persistBinding(binding);
      deps.logger.info(
        { projectUrl: brainUrl },
        'cloud folder binding claimed by the signed-in account',
      );
    }
    const runtime = runtimes.get(brainUrl);
    if (runtime !== undefined && runtime.folder !== binding?.folder) {
      runtime.pauseReason = 'signed-out';
      touch(runtime);
      await stopOwingEnds(runtime);
      if (!current()) return null;
      runtimes.delete(brainUrl);
      deps.logger.info({ projectUrl: brainUrl }, 'cloud folder of another account set aside');
      emit({
        projectUrl: brainUrl,
        state: binding === null ? null : snapshot(emptyRuntime(brainUrl, binding.folder, 'folder')),
      });
    }
    if (binding === null) return null;
    const active = ensureRuntime(brainUrl, binding.folder);
    active.principalId = binding.principalId;
    return active;
  }

  function pushCredential(runtime: BindingRuntime, headers: Record<string, string> | null): void {
    if (runtime.host === null) return;
    try {
      runtime.host.postMessage({
        type: 'credential',
        headers,
        principalId: headers === null ? null : runtime.principalId,
      });
    } catch (err) {
      deps.logger.warn(
        {
          projectUrl: runtime.projectUrl,
          err: err instanceof Error ? err : new Error(String(err)),
        },
        'cloud folder credential push failed',
      );
    }
  }

  function stopOwingEnds(runtime: BindingRuntime): Promise<void> {
    runtime.oweOnStop = !runtime.uploadsEnded;
    return stopBinding(runtime);
  }

  function holdsBoundWork(binding: CloudFolderBinding): boolean {
    const root = { kind: 'folder', folder: binding.folder } as const;
    return binding.undrained === true || deps.handoffs.pending(binding.projectUrl, root).length > 0;
  }

  function boundWorkOf(brainUrl: string, principal: string): boolean {
    const binding = deps
      .loadBindings()
      .find((b) => b.projectUrl === brainUrl && b.principalId === principal);
    return binding !== undefined && holdsBoundWork(binding);
  }

  function stagedWorkOf(brainUrl: string, principal: string): boolean {
    return deps.stagingRoots.recorded(deps.stagingRoots.locate(brainUrl, principal));
  }

  function anyAccountWorkOf(brainUrl: string): boolean {
    return (
      deps.loadBindings().some((b) => b.projectUrl === brainUrl && holdsBoundWork(b)) ||
      deps.stagingRoots.list().some((root) => root.projectUrl === brainUrl)
    );
  }

  async function startForSignOut(brainUrl: string, principal: string): Promise<void> {
    const bound = boundWorkOf(brainUrl, principal);
    const staged = stagedWorkOf(brainUrl, principal);
    if (staged) ensureStaging(brainUrl);
    if (bound) await queueAdmission(brainUrl, () => resumeBound(brainUrl));
  }

  async function endUploadsForSignOut(brainUrl: string, mode: UploadEndMode): Promise<void> {
    let principal = deps.currentPrincipal(brainUrl);
    if (principal === null) {
      if (!anyAccountWorkOf(brainUrl)) return;
      const signIn = await deps.signInWithoutWindow(brainUrl);
      principal = deps.currentPrincipal(brainUrl);
      if (principal === null) {
        deps.logger.warn(
          { projectUrl: brainUrl, signIn },
          'pending uploads were not ended before sign-out because no account was signed in',
        );
        return;
      }
    }
    await startForSignOut(brainUrl, principal);
    const owned = [runtimes.get(brainUrl), stagingRuntimes.get(brainUrl)].filter(
      (runtime): runtime is BindingRuntime =>
        runtime !== undefined && runtime.principalId === principal,
    );
    await Promise.all(
      owned.map(async (runtime) => {
        if (!(await whenAnswering(runtime))) return;
        const outcome = await sendCommand(runtime, { kind: 'end-uploads', mode });
        runtime.uploadsEnded = outcome.ok;
        deps.logger.info(
          {
            projectUrl: brainUrl,
            root: runtime.kind,
            mode,
            ended: outcome.ok ? outcome.result : null,
            reason: outcome.ok ? null : outcome.reason,
          },
          'pending uploads were ended before sign-out',
        );
      }),
    );
  }

  async function parkForRejectedCredential(
    runtime: BindingRuntime,
    message: string,
  ): Promise<void> {
    if (!runtime.desiredRunning) return;
    const at = deps.now();
    runtime.credentialRejections =
      at - runtime.credentialRejectedAt < CREDENTIAL_REJECTION_RESET_MS
        ? runtime.credentialRejections + 1
        : 1;
    runtime.credentialRejectedAt = at;
    runtime.pauseReason = 'auth';
    addActivity(runtime, { kind: 'error', path: '', detail: message });
    deps.logger.warn(
      { projectUrl: runtime.projectUrl, rejections: runtime.credentialRejections },
      'cloud folder credential was rejected; sync stopped until it is renewed',
    );
    touch(runtime);
    const stopping = stopBinding(runtime);
    deps.reportCredentialRejected(runtime.projectUrl);
    await stopping;
  }

  function cancelCredentialResume(runtime: BindingRuntime): void {
    if (runtime.credentialResume !== null) clearTimeout(runtime.credentialResume);
    runtime.credentialResume = null;
  }

  function forgetCredentialRejections(runtime: BindingRuntime): void {
    runtime.credentialRejections = 0;
    cancelCredentialResume(runtime);
  }

  function credentialResumeWait(runtime: BindingRuntime): number {
    if (runtime.credentialRejections < 2) return 0;
    const backoff = Math.min(
      CREDENTIAL_RESUME_BASE_MS * 2 ** (runtime.credentialRejections - 2),
      CREDENTIAL_RESUME_MAX_MS,
    );
    return Math.max(0, runtime.credentialRejectedAt + backoff - deps.now());
  }

  function deferCredentialResume(runtime: BindingRuntime, resume: () => Promise<void>): boolean {
    const wait = credentialResumeWait(runtime);
    if (wait === 0) return false;
    cancelCredentialResume(runtime);
    deps.logger.info(
      { projectUrl: runtime.projectUrl, rejections: runtime.credentialRejections, waitMs: wait },
      'cloud folder will retry its rejected credential after a backoff',
    );
    runtime.credentialResume = setTimeout(() => {
      runtime.credentialResume = null;
      resume().catch((err: unknown) => {
        deps.logger.error(
          {
            projectUrl: runtime.projectUrl,
            err: err instanceof Error ? err : new Error(String(err)),
          },
          'cloud folder could not resume after a credential backoff',
        );
      });
    }, wait);
    return true;
  }

  async function parkForSignOut(brainUrl: string): Promise<void> {
    const runtime = runtimes.get(brainUrl);
    if (runtime === undefined) return;
    forgetCredentialRejections(runtime);
    sendHost(runtime, { kind: 'answers-withdrawn' });
    runtime.pauseReason = 'signed-out';
    touch(runtime);
    await stopOwingEnds(runtime);
  }

  async function startStaged(runtime: BindingRuntime): Promise<void> {
    const outcome = await sendCommand(runtime, { kind: 'start-now' });
    if (outcome.ok && daemonAnswer(outcome.result) === 'accepted') return;
    deps.logger.info(
      { projectUrl: runtime.projectUrl, reason: outcome.ok ? 'refused' : outcome.reason },
      'staged files could not be started at once',
    );
  }

  function holdsWindowWork(runtime: BindingRuntime): boolean {
    return heldHandoffs(runtime).length > 0 || runtime.removals.size > 0 || runtime.leases.size > 0;
  }

  async function confirmDrained(runtime: BindingRuntime): Promise<void> {
    if (runtime.kind !== 'staging' || !runtime.desiredRunning || holdsWindowWork(runtime)) return;
    const epoch = runtime.commandEpoch;
    const outcome = await sendCommand(runtime, { kind: 'drain-check' });
    if (!outcome.ok || !answersDrained(outcome.result)) return;
    await enqueue(runtime, () => retireDrained(runtime, epoch));
  }

  async function retireDrained(runtime: BindingRuntime, epoch: number): Promise<void> {
    if (!runtime.desiredRunning || runtime.commandEpoch !== epoch || holdsWindowWork(runtime)) {
      return;
    }
    runtime.desiredRunning = false;
    await doStop(runtime);
    if (runtime.commandEpoch !== epoch || holdsWindowWork(runtime)) {
      startWanting(runtime);
      await doStart(runtime);
      return;
    }
    if (stagingRuntimes.get(runtime.projectUrl) === runtime) {
      stagingRuntimes.delete(runtime.projectUrl);
    }
    if (runtime.principalId !== null) {
      deps.stagingRoots.forget(deps.stagingRoots.locate(runtime.projectUrl, runtime.principalId));
    }
    deps.logger.info(
      { projectUrl: runtime.projectUrl },
      'staged file uploads stopped because nothing is left to upload',
    );
  }

  function ensureStaging(brainUrl: string): StagingFolderResult {
    const prepared = roots.prepareStaging(brainUrl);
    if (!prepared.ok) return prepared;
    const { folder, principal } = prepared;
    let runtime = stagingRuntimes.get(brainUrl);
    if (runtime !== undefined && runtime.folder !== folder) {
      if (runtime.host !== null) retiringRuntimes.add(runtime);
      observeAuthTask(stopBinding(runtime));
      runtime = undefined;
    }
    if (runtime === undefined) {
      runtime = emptyRuntime(brainUrl, folder, 'staging');
      stagingRuntimes.set(brainUrl, runtime);
    }
    runtime.principalId = principal;
    runtime.commandEpoch += 1;
    if (!runtime.desiredRunning || runtime.hostState.kind === 'waiting-for-retry') {
      runtime.crashTimes = [];
      runtime.lastError = null;
      runtime.pauseReason = null;
      void startBinding(runtime);
    }
    return { ok: true, folder };
  }

  function resumeStaged(brainUrl: string): void {
    const principal = deps.currentPrincipal(brainUrl);
    if (principal === null) return;
    if (!deps.stagingRoots.recorded(deps.stagingRoots.locate(brainUrl, principal))) return;
    ensureStaging(brainUrl);
  }

  function writeRoot(brainUrl: string): AssetWriteRoot {
    return roots.writeRoot(brainUrl, ensureStaging);
  }

  function stagingRuntime(brainUrl: string): BindingRuntime | null {
    const running = stagingRuntimes.get(brainUrl);
    if (running !== undefined) return running;
    return ensureStaging(brainUrl).ok ? (stagingRuntimes.get(brainUrl) ?? null) : null;
  }

  async function handleStagingAuth(
    request: Extract<FolderStartRequest, { kind: 'auth' }>,
  ): Promise<void> {
    if (!currentStartRequest(request)) return;
    const { state } = request;
    const runtime = stagingRuntimes.get(state.projectUrl);
    if (runtime === undefined) {
      if (state.phase === 'authenticated') resumeStaged(state.projectUrl);
      return;
    }
    const headers = ownedHeaders(runtime);
    if (headers === null) {
      if (CREDENTIAL_LOST_PHASES.has(state.phase)) forgetCredentialRejections(runtime);
      runtime.pauseReason = 'signed-out';
      if (runtime.desiredRunning || runtime.host !== null) await stopOwingEnds(runtime);
      if (currentStartRequest(request) && state.phase === 'authenticated')
        resumeStaged(state.projectUrl);
      return;
    }
    pushCredential(runtime, headers);
    if (state.phase !== 'authenticated' || runtime.desiredRunning) return;
    if (runtime.pauseReason !== 'auth' && runtime.pauseReason !== 'signed-out') return;
    if (deferCredentialResume(runtime, () => handleStagingAuth(request))) return;
    runtime.pauseReason = null;
    await startBinding(runtime);
  }

  async function handleAuthState(
    request: Extract<FolderStartRequest, { kind: 'auth' }>,
  ): Promise<void> {
    if (!currentStartRequest(request)) return;
    const { state } = request;
    if (state.phase === 'authenticated') void recoverRetired(state.projectUrl);
    const prior = runtimes.get(state.projectUrl);
    if (prior === undefined && !resumedBrains.has(state.projectUrl)) return;
    if (credentialHeaders(deps.currentCredential(state.projectUrl)) === null) {
      if (prior !== undefined && CREDENTIAL_LOST_PHASES.has(state.phase)) {
        markStopping(state.projectUrl);
        forgetCredentialRejections(prior);
        prior.pauseReason = 'signed-out';
        endRetryWait(prior);
        touch(prior);
        await queueAdmission(state.projectUrl, async () => {
          if (currentStartRequest(request)) await parkForSignOut(state.projectUrl);
        });
      }
      return;
    }
    if (releases.has(state.projectUrl)) return;
    const owner = deps.currentPrincipal(state.projectUrl);
    const current = () =>
      currentStartRequest(request) &&
      !releases.has(state.projectUrl) &&
      deps.currentPrincipal(state.projectUrl) === owner;
    const runtime =
      prior !== undefined && prior.principalId !== null && prior.principalId === owner
        ? prior
        : await queueAdmission(state.projectUrl, () => settleOwner(state.projectUrl, current));
    if (runtime === null || !current()) return;
    if (runtime !== prior) {
      if (state.phase === 'authenticated') await startBinding(runtime);
      return;
    }
    pushCredential(runtime, ownedHeaders(runtime));
    if (state.phase !== 'authenticated') return;
    if (runtime.pauseReason !== 'auth' && runtime.pauseReason !== 'signed-out') return;
    if (
      !folderHostRunning(runtime.hostState) &&
      deferCredentialResume(runtime, () => handleAuthState(request))
    )
      return;
    runtime.pauseReason = null;
    touch(runtime);
    await startBinding(runtime);
  }

  const unsubscribeAuth = deps.onAuthState((state) => {
    const request: FolderStartRequest = {
      kind: 'auth',
      state,
      epoch: lifecycleEpoch(state.projectUrl),
    };
    startRequests.set(state.projectUrl, request);
    observeAuthTask(handleStagingAuth(request));
    observeAuthTask(handleAuthState(request));
  });

  const unsubscribeNetworkUp = deps.onNetworkUp(() => {
    for (const runtime of [...runtimes.values(), ...stagingRuntimes.values()]) {
      if (!hostAnswers(runtime)) continue;
      replayHandoffs(runtime);
      void reconcileRuntime(runtime);
    }
    for (const brainUrl of new Set(deps.retiredBindings.list().map((r) => r.projectUrl)))
      void recoverRetired(brainUrl);
  });

  async function resolveSuggestion(
    destination: FolderDestinationDeps,
    brainUrl: string,
    brainName: string,
    principal: string,
    workspace: () => Promise<FolderWorkspace>,
  ): Promise<Extract<CloudFolderSuggestion, { ok: true }>> {
    const earlier = destination.earlier(brainUrl, principal);
    if (earlier !== undefined && destination.exists(earlier))
      return { ok: true, folder: earlier, source: 'earlier' };
    const legacy = join(deps.defaultFolderParent(), legacyFolderNameFromBrain(brainName));
    if (
      earlier === undefined &&
      destination.exists(legacy) &&
      (await deps.custodyState(brainUrl, legacy)) === 'present'
    )
      return { ok: true, folder: legacy, source: 'earlier' };
    return suggestWorkspaceFolder(destination, await workspace(), brainName);
  }

  async function suggestFolder(
    brainUrl: string,
    brainName: string,
  ): Promise<CloudFolderSuggestion> {
    const destination = deps.destination;
    if (destination === undefined) return { ok: false, reason: 'unavailable' };
    const principal = deps.currentPrincipal(brainUrl);
    if (principal === null) {
      deps.logger.info(
        { projectUrl: brainUrl, outcome: 'failure', reason: 'sign-in' },
        'cloud folder suggestion',
      );
      return { ok: false, reason: 'sign-in' };
    }
    try {
      const suggestion = await resolveSuggestion(destination, brainUrl, brainName, principal, () =>
        destination.workspace(brainUrl),
      );
      deps.logger.info(
        { projectUrl: brainUrl, source: suggestion.source, outcome: 'success' },
        'cloud folder suggestion',
      );
      return suggestion;
    } catch (error) {
      deps.logger.warn(
        { projectUrl: brainUrl, reason: folderFailureReason(error), outcome: 'failure' },
        'cloud folder suggestion',
      );
      return { ok: false, reason: 'lookup' };
    }
  }

  function cleanupFolders(brainUrl: string, created: readonly string[]): void {
    for (const folder of [...created].reverse()) {
      if (deps.loadBindings().some((binding) => pathsOverlap(folder, binding.folder))) continue;
      try {
        deps.folderCreation.removeEmpty(folder);
      } catch (error) {
        const reason = folderFailureReason(error);
        if (reason !== 'not-empty')
          deps.logger.warn({ projectUrl: brainUrl, reason }, 'cloud folder cleanup skipped');
      }
    }
  }

  interface FolderSetupAttempt {
    readonly created: string[];
    picked: string | undefined;
  }

  async function withFolderCleanup(
    brainUrl: string,
    run: (attempt: FolderSetupAttempt) => Promise<CloudFolderBindResult>,
    requestedFolder?: string,
  ): Promise<CloudFolderBindResult> {
    const attempt: FolderSetupAttempt = { created: [], picked: requestedFolder };
    let linked = false;
    let reason: Extract<CloudFolderBindResult, { ok: false }>['reason'] | undefined = 'error';
    try {
      const result = await run(attempt);
      reason = result.ok ? undefined : result.reason;
      if (cloudFolderLinked(result)) {
        linked = true;
        return result;
      }
      if (result.reason !== 'cancelled' && typeof attempt.picked === 'string')
        return { ...result, folder: attempt.picked };
      return result;
    } finally {
      if (!linked) cleanupFolders(brainUrl, attempt.created);
      deps.logger.info(
        {
          projectUrl: brainUrl,
          choice: requestedFolder === undefined ? 'picked' : 'suggested',
          outcome: reason === undefined ? 'success' : 'failure',
          ...(reason === undefined ? {} : { reason }),
        },
        'cloud folder bind',
      );
    }
  }

  type OriginalFolder =
    | {
        readonly kind: 'linked';
        readonly binding: CloudFolderBinding;
        readonly stateDir: string;
      }
    | { readonly kind: 'retired'; readonly record: RetiredCloudFolderBinding };

  type FolderChoice =
    | {
        readonly ok: true;
        readonly folder: string;
        readonly memory?: {
          readonly workspace: FolderWorkspace;
          readonly parent: string | undefined;
        };
        readonly original?: OriginalFolder;
      }
    | BindRefusal;

  function insideItsOwnBrain(original: OriginalFolder | null): boolean {
    return original?.kind === 'linked' && original.binding.projectDir !== undefined;
  }

  async function originalOf(
    brainUrl: string,
    found: RecordedRoot,
    principal: string,
  ): Promise<OriginalFolder | null> {
    const workspaceId = deps.brainIdFor(brainUrl);
    const linked = activeBinding(brainUrl);
    if (linked !== null && linked.folder !== found.path) {
      const stateDir = await deps.stateDirFor(brainUrl, linked.folder);
      if (hasCustody(stateDir)) {
        const recorded = recordedRoot(stateDir, workspaceId);
        if (recorded !== null && sameOriginalFolder(recorded, found))
          return { kind: 'linked', binding: linked, stateDir };
      } else {
        const ownStateDir = await deps.stateDirFor(brainUrl, found.path);
        const own = deps.retiredBindings.list().some((record) => record.stateDir === ownStateDir)
          ? null
          : recordedRoot(ownStateDir, workspaceId);
        if (own !== null && isSamePath(own.path, found.path) && sameOriginalFolder(own, found))
          return { kind: 'linked', binding: linked, stateDir: ownStateDir };
      }
    }
    const retired = deps.retiredBindings
      .list()
      .filter(
        (record) =>
          record.projectUrl === brainUrl &&
          record.folder !== found.path &&
          (record.principalId === null || record.principalId === principal),
      )
      .sort((a, b) => b.retiredAt - a.retiredAt);
    for (const record of retired) {
      const recorded = recordedRoot(record.stateDir, record.workspaceId);
      if (recorded !== null && sameOriginalFolder(recorded, found))
        return { kind: 'retired', record };
    }
    return null;
  }

  function realFolder(
    picked: string,
  ): { readonly ok: true; readonly folder: string } | BindRefusal {
    try {
      return { ok: true, folder: deps.realpath(picked) };
    } catch (err) {
      return {
        ok: false,
        reason: 'error',
        message: err instanceof Error ? err.message : String(err),
      };
    }
  }

  async function publicationRefusal(folder: string, picked: string): Promise<BindRefusal | null> {
    try {
      await deps.probeContentFolderPublication(folder);
      return null;
    } catch (error) {
      if (error instanceof UnsupportedBrainFilesystemError)
        return { ok: false, reason: error.code, message: error.message, folder: picked };
      return { ok: false, reason: 'error', message: messageOf(error) };
    }
  }

  function missingOrUnreadable(picked: string): FolderPreflight {
    try {
      deps.realpath(picked);
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code !== 'ENOENT' && code !== 'ENOTDIR') {
        deps.logger.warn({ code }, 'a folder to sync could not be inspected');
        return {
          ok: false,
          reason: 'error',
          message: `That folder could not be read${code === undefined ? '' : ` (${code})`}.`,
        };
      }
    }
    return { ok: false, reason: 'folder-missing', message: 'That folder does not exist.' };
  }

  async function preflightFolder(picked: string): Promise<FolderPreflight> {
    if (!isFolderPath(picked)) return UNREADABLE_FOLDER_REFUSAL;
    if (deps.statKind(picked) === 'missing') return missingOrUnreadable(picked);
    const real = realFolder(picked);
    if (!real.ok) return real;
    const { folder } = real;
    if (deps.statKind(folder) !== 'directory')
      return { ok: false, reason: 'not-a-folder', message: 'That is a file, not a folder.' };
    const state = deps.folderState(folder);
    if (state === 'free') return UNREADABLE_FOLDER_REFUSAL;
    const overlap = overlappingBinding(folder, null, '');
    if (overlap !== null) return overlap;
    const refused = discoveryRefusal(await deps.discoverBrainRoot(folder));
    if (refused !== null) return refused;
    const unsupported = await publicationRefusal(folder, picked);
    if (unsupported !== null) return unsupported;
    return { ok: true, folder, populated: state === 'exists-nonempty' };
  }

  async function chooseFolder(
    brainUrl: string,
    brainName: string,
    headers: Record<string, string>,
    principal: string,
    attempt: FolderSetupAttempt,
    populatedFolder: 'upload' | 'refuse',
    answers: BindAnswers = {},
  ): Promise<FolderChoice> {
    const requestedFolder = attempt.picked;
    const current = persistedFolder(brainUrl);
    const destination = deps.destination;
    let workspace: Promise<FolderWorkspace> | undefined;
    const lookupWorkspace =
      destination === undefined ? undefined : () => (workspace ??= destination.workspace(brainUrl));
    if (requestedFolder !== undefined && !isFolderPath(requestedFolder))
      return UNREADABLE_FOLDER_REFUSAL;
    let defaultPath = join(
      current === null ? deps.defaultFolderParent() : dirname(current),
      folderNameFromBrain(brainName),
    );
    if (
      current === null &&
      requestedFolder === undefined &&
      destination !== undefined &&
      lookupWorkspace !== undefined
    ) {
      try {
        const suggestion = await resolveSuggestion(
          destination,
          brainUrl,
          brainName,
          principal,
          lookupWorkspace,
        );
        defaultPath = nearestExistingFolder(suggestion.folder, destination.exists);
      } catch (error) {
        defaultPath = destination.home();
        deps.logger.warn(
          { projectUrl: brainUrl, reason: folderFailureReason(error), operation: 'picker-start' },
          'cloud folder destination lookup failed',
        );
      }
    }
    const picked =
      requestedFolder ?? (await deps.promptFolder({ projectUrl: brainUrl, defaultPath }));
    if (picked === null) {
      return { ok: false, reason: 'cancelled', message: 'No folder was chosen.' };
    }

    attempt.picked = picked;
    const pickedState = deps.folderState(picked);
    const memoryWorkspace =
      requestedFolder === undefined &&
      pickedState !== 'exists-nonempty' &&
      destination !== undefined &&
      lookupWorkspace !== undefined
        ? lookupWorkspace().then(
            (workspace) => ({ ok: true as const, workspace }),
            (error: unknown) => ({ ok: false as const, error }),
          )
        : undefined;
    let hasDocuments: boolean;
    const requestId = randomUUID();
    try {
      hasDocuments = await deps.hasCloudDocuments(brainUrl, {
        ...headers,
        [REQUEST_ID_HEADER]: requestId,
      });
    } catch (err) {
      const failure = documentsProbeFailure(err);
      deps.logger.warn(
        { projectUrl: brainUrl, requestId, failure },
        'cloud folder document preflight failed',
      );
      return bindRefusal(failure);
    }
    const state = deps.folderState(picked);
    if (state === 'free') {
      try {
        const missing = [picked];
        let cursor = dirname(picked);
        while (deps.statKind(cursor) === 'missing' && dirname(cursor) !== cursor) {
          missing.unshift(cursor);
          cursor = dirname(cursor);
        }
        for (const folder of missing) {
          if (deps.folderCreation.create(folder)) attempt.created.push(folder);
        }
      } catch (err) {
        return {
          ok: false,
          reason: 'error',
          message: err instanceof Error ? err.message : String(err),
        };
      }
    }

    const real = realFolder(picked);
    if (!real.ok) return real;
    const folder = real.folder;

    for (const binding of deps.loadBindings()) {
      if (
        ownBinding(binding, brainUrl, principal) &&
        pathsOverlap(folder, binding.folder) &&
        retiredRecordFor(brainUrl, binding.folder) === null
      ) {
        return {
          ok: false,
          reason: 'already-bound',
          message: 'Choose a different folder from the one this brain uses now.',
        };
      }
    }

    const discovery = await deps.discoverBrainRoot(folder);
    const refused = discovery === 'inside-project' ? null : discoveryRefusal(discovery);
    if (refused !== null) return refused;

    let memory: Extract<FolderChoice, { ok: true }>['memory'];
    if (memoryWorkspace !== undefined && destination !== undefined) {
      try {
        const result = await memoryWorkspace;
        if (!result.ok) throw result.error;
        const workspace = result.workspace;
        const parent = dirname(folder);
        const defaultParent = defaultWorkspaceFolder(destination, workspace);
        const resolvedDefault = destination.exists(defaultParent)
          ? deps.realpath(defaultParent)
          : defaultParent;
        memory = { workspace, parent: parent === resolvedDefault ? undefined : parent };
      } catch (error) {
        deps.logger.warn(
          {
            projectUrl: brainUrl,
            reason: folderFailureReason(error),
            operation: 'remember-lookup',
          },
          'cloud folder location could not be remembered',
        );
      }
    }
    const populated = deps.folderState(folder) === 'exists-nonempty';
    const populatedUnsynced = populated && (await deps.custodyState(brainUrl, folder)) === 'absent';
    const found = populated ? locateFolder(folder) : null;
    const original = found === null ? null : await originalOf(brainUrl, found, principal);
    if (discovery === 'inside-project' && !insideItsOwnBrain(original)) return INSIDE_BRAIN_REFUSAL;
    if (populatedUnsynced && original === null) {
      if (hasDocuments) {
        return {
          ok: false,
          reason: 'non-empty',
          message: 'Choose an empty folder or an empty cloud brain.',
        };
      }
      if (populatedFolder === 'refuse') {
        return {
          ok: false,
          reason: 'non-empty',
          message: 'Choose an empty folder, or one this brain synced with before.',
        };
      }
    }

    let stateDir: string;
    try {
      stateDir = await deps.stateDirFor(brainUrl, folder);
    } catch (err) {
      return {
        ok: false,
        reason: 'error',
        message: err instanceof Error ? err.message : String(err),
      };
    }

    const overlap = overlappingBinding(folder, principal, brainUrl);
    if (overlap !== null) return overlap;

    if (original !== null)
      return { ok: true, folder, original, ...(memory === undefined ? {} : { memory }) };
    const retired = retiredRecordFor(brainUrl, folder);
    if (retired === null || !ownBinding(retired, brainUrl, principal)) {
      const unsupported = await publicationRefusal(folder, picked);
      if (unsupported !== null) return unsupported;
    }
    const confirmSeedFolder = answers.confirmSeedFolder ?? deps.confirmSeedFolder;
    if (
      populatedUnsynced &&
      !(await confirmSeedFolder({ projectUrl: brainUrl, folder, projectName: brainName }))
    )
      return { ok: false, reason: 'cancelled', message: 'Folder upload was cancelled.' };
    try {
      deps.mkdir(stateDir);
    } catch (err) {
      return {
        ok: false,
        reason: 'error',
        message: err instanceof Error ? err.message : String(err),
      };
    }
    return { ok: true, folder, ...(memory === undefined ? {} : { memory }) };
  }

  function rememberPick(brainUrl: string, choice: Extract<FolderChoice, { ok: true }>): void {
    if (choice.memory === undefined || deps.destination === undefined) return;
    try {
      deps.destination.remember(choice.memory.workspace, choice.memory.parent);
    } catch (error) {
      deps.logger.warn(
        { projectUrl: brainUrl, reason: folderFailureReason(error), operation: 'remember-save' },
        'cloud folder location could not be remembered',
      );
    }
  }

  async function commitFolder(
    brainUrl: string,
    folder: string,
    principal: string,
  ): Promise<CloudFolderBindResult> {
    const retired = retiredRecordFor(brainUrl, folder);
    if (retired !== null && retired.principalId !== null && retired.principalId !== principal)
      return { ok: false, reason: 'already-bound', message: RETIRED_BY_ANOTHER_ACCOUNT };
    const overlap = overlappingBinding(folder, principal, brainUrl);
    if (overlap !== null) return overlap;
    if (deps.currentPrincipal(brainUrl) !== principal) return ACCOUNT_CHANGED_REFUSAL;
    if (retired !== null) {
      const refused = await turnRetiredBackOn(retired, principal);
      if (refused !== null) return refused;
    }
    const runtime = await adoptBinding({ projectUrl: brainUrl, folder, principalId: principal });
    await startBinding(runtime);
    return linkedAnswer(runtime);
  }

  async function turnRetiredBackOn(
    record: RetiredCloudFolderBinding,
    principal: string,
  ): Promise<BindRefusal | null> {
    let outcome: ReenabledCustodyOutcome;
    try {
      outcome = await deps.reenableCustody({
        stateDir: record.stateDir,
        workspaceId: record.workspaceId,
        principalId: principal,
      });
    } catch (err) {
      deps.logger.error(
        { projectUrl: record.projectUrl, err: err instanceof Error ? err : new Error(String(err)) },
        'a folder that was turned off could not be turned back on; it stays off',
      );
      return linkFailure(err, RETIRED_REENABLE_UNWRITTEN);
    }
    if (outcome === 'not-owned')
      return { ok: false, reason: 'already-bound', message: RETIRED_BY_ANOTHER_ACCOUNT };
    deps.logger.info(
      { projectUrl: record.projectUrl, cause: record.cause, outcome },
      'a folder that was turned off was added again and turned back on',
    );
    return null;
  }

  async function reclaimRetiredPaused(
    brainUrl: string,
    folder: string,
    principal: string,
  ): Promise<BindRefusal | null> {
    const record = retiredRecordFor(brainUrl, folder);
    if (record === null) return null;
    if (record.principalId !== null && record.principalId !== principal)
      return { ok: false, reason: 'already-bound', message: RETIRED_BY_ANOTHER_ACCOUNT };
    if (!(await holdRetiredCustody(record)))
      return { ok: false, reason: 'error', message: RETIRED_HOLD_UNWRITTEN };
    deps.logger.info(
      { projectUrl: brainUrl, cause: record.cause },
      'a folder that was turned off was added again; its sync state stays paused until it is turned back on',
    );
    return null;
  }

  async function holdRetiredCustody(record: RetiredCloudFolderBinding): Promise<boolean> {
    try {
      const outcome = await deps.disableCustody({
        stateDir: record.stateDir,
        serverUrl: record.projectUrl,
        workspaceId: record.workspaceId,
        principalId: record.principalId,
        cause: record.cause,
      });
      deps.logger.info(
        { projectUrl: record.projectUrl, outcome },
        'the folder sync state records that sync is off',
      );
      return true;
    } catch (err) {
      deps.logger.error(
        { projectUrl: record.projectUrl, err: err instanceof Error ? err : new Error(String(err)) },
        'the folder sync state could not record that sync is off',
      );
      return false;
    }
  }

  type ReleaseAction =
    | 'unbind'
    | 'turn-off'
    | 'changed-folder'
    | { readonly kind: 'delete-brain'; readonly signal: AbortSignal };

  async function retirementRecord(
    binding: CloudFolderBinding,
    cause: BindingRetirementCause,
  ): Promise<RetiredCloudFolderBinding> {
    const { projectUrl: brainUrl, folder, principalId } = binding;
    return {
      projectUrl: brainUrl,
      folder,
      principalId,
      stateDir: await deps.stateDirFor(brainUrl, folder),
      workspaceId: deps.brainIdFor(brainUrl),
      retiredAt: deps.now(),
      cause,
    };
  }

  async function retireBinding(brainUrl: string, action: ReleaseAction): Promise<void> {
    const cause = action === 'changed-folder' ? action : 'turned-off';
    const binding = activeBinding(brainUrl);
    const runtime = runtimes.get(brainUrl);
    if (binding === null) {
      if (runtime !== undefined) {
        await stopBinding(runtime);
        runtimes.delete(brainUrl);
      }
      resumedBrains.delete(brainUrl);
      emit({ projectUrl: brainUrl, state: null });
      return;
    }
    const record = await retirementRecord(binding, cause);
    if (typeof action === 'object') {
      if (runtime !== undefined) await stopUntilExited(runtime);
      action.signal.throwIfAborted();
      const current = activeBinding(brainUrl);
      if (current?.folder !== binding.folder || current.principalId !== binding.principalId)
        throw new Error(FOLDER_REMOVE_CHANGED_REFUSAL.message);
      deps.retiredBindings.retire(record);
      runtimes.delete(brainUrl);
      await finishRetirement(record, 'propagate');
      return;
    }
    deps.retiredBindings.retire(record);
    try {
      if (runtime !== undefined) {
        runtime.desiredRunning = false;
        if (runtime.host !== null && runtime.folder === binding.folder)
          void sendCommand(runtime, { kind: 'disable-binding', cause });
        await stopBinding(runtime);
        runtimes.delete(brainUrl);
      }
    } catch (error) {
      if (error instanceof FolderShutdownHeldError) {
        try {
          deps.retiredBindings.forget(brainUrl, record.stateDir);
        } catch (rollbackError) {
          deps.logger.error(
            { projectUrl: brainUrl, cause: retentionFailureCause(rollbackError) },
            'the pending folder retirement could not be rolled back',
          );
        }
      }
      throw error;
    }
    await finishRetirement(record, action === 'turn-off' ? 'report' : 'propagate');
  }

  async function finishRetirement(
    record: RetiredCloudFolderBinding,
    cleanupFailure: 'report' | 'propagate',
  ): Promise<void> {
    const { projectUrl: brainUrl, folder, cause } = record;
    resumedBrains.delete(brainUrl);
    await holdRetiredCustody(record);
    recoveryStates.delete(record.stateDir);
    let step = 'drop-handoffs';
    try {
      deps.handoffs.dropRoot(brainUrl, { kind: 'folder', folder });
      step = 'forget-binding';
      deps.forgetBinding(brainUrl, folder);
      deps.logger.info(
        { projectUrl: brainUrl, cause },
        'folder sync is off; its sync state is kept',
      );
    } catch (error) {
      deps.logger.error(
        { projectUrl: brainUrl, step, err: error },
        'folder turn-off was recorded but cleanup failed',
      );
      if (cleanupFailure === 'propagate') throw error;
    } finally {
      emit({ projectUrl: brainUrl, state: null });
    }
  }

  function finishOnceExited(runtime: BindingRuntime, exit: Promise<void>): void {
    const { projectUrl: brainUrl } = runtime;
    deps.logger.warn(
      { ...brainLogIdentity(brainUrl), root: runtime.kind, reason: runtime.lastError },
      'folder sync of a deleted brain has not stopped yet; it is turned off once its process exits',
    );
    void exit
      .then(() => retireDeletedBrain(brainUrl))
      .catch((error: unknown) =>
        deps.logger.error(
          { ...brainLogIdentity(brainUrl), err: error },
          'folder sync of a deleted brain stopped but could not be recorded as off',
        ),
      );
  }

  async function retireEveryBinding(brainUrl: string): Promise<void> {
    await Promise.all(
      [runtimes, stagingRuntimes].map(async (owned) => {
        const runtime = owned.get(brainUrl);
        if (runtime === undefined) return;
        await Promise.allSettled([stopUntilExited(runtime)]);
        if (runtime.hostExit === null) owned.delete(brainUrl);
        else finishOnceExited(runtime, runtime.hostExit);
      }),
    );
    const held = runtimes.get(brainUrl)?.folder;
    const stopped = deps
      .loadBindings()
      .filter((binding) => binding.projectUrl === brainUrl && binding.folder !== held);
    for (const binding of stopped) {
      let record = retiredRecordFor(brainUrl, binding.folder);
      if (record === null) {
        record = await retirementRecord(binding, 'turned-off');
        deps.retiredBindings.retire(record);
      }
      await finishRetirement(record, 'report');
    }
  }

  function retireDeletedBrain(brainUrl: string): Promise<void> {
    const intent = beginRelease(brainUrl, runtimes.get(brainUrl));
    return queueAdmission(brainUrl, async () => {
      try {
        await retireEveryBinding(brainUrl);
        if (lifecycleEpochs.get(brainUrl) === intent.epoch) startRequests.delete(brainUrl);
      } finally {
        if (releases.get(brainUrl) === intent) releases.delete(brainUrl);
      }
    });
  }

  async function recoverRetired(brainUrl: string): Promise<void> {
    const records = deps.retiredBindings.list().filter((r) => r.projectUrl === brainUrl);
    if (records.length === 0) return;
    const principal = deps.currentPrincipal(brainUrl);
    const headers = credentialHeaders(deps.currentCredential(brainUrl));
    for (const record of records) {
      if (
        principal === null ||
        headers === null ||
        (record.principalId !== null && record.principalId !== principal)
      ) {
        recoveryStates.set(record.stateDir, 'access-required');
        continue;
      }
      try {
        recoveryStates.set(
          record.stateDir,
          retiredRecoveryState(await retiredRecovery.recover(record, headers)),
        );
      } catch (err) {
        recoveryStates.set(record.stateDir, 'failed');
        deps.logger.warn(
          { projectUrl: brainUrl, err: err instanceof Error ? err : new Error(String(err)) },
          'the outcomes a turned-off folder left could not be checked',
        );
      }
    }
  }

  async function retiredFolders(brainUrl: unknown): Promise<readonly RetiredFolderState[]> {
    if (!isBrainUrlArgument(brainUrl)) return [];
    return deps.retiredBindings
      .list()
      .filter((record) => record.projectUrl === brainUrl)
      .map((record) => ({
        projectUrl: record.projectUrl,
        folder: record.folder,
        cause: record.cause,
        retiredAt: record.retiredAt,
        sync: 'off' as const,
        recovery: recoveryStates.get(record.stateDir) ?? 'not-attempted',
      }));
  }

  async function sendSafetyCommand(
    brainUrl: unknown,
    command: FolderCommand | null,
  ): Promise<FolderSafetyCommandResult> {
    if (!isBrainUrlArgument(brainUrl) || command === null) return INVALID_SAFETY_REQUEST;
    const runtime = persistedRuntime(brainUrl);
    if (runtime === null)
      return safetyRefusal('not-bound', 'This brain does not keep a local folder.', null);
    const outcome = await sendCommand(runtime, command);
    if (!outcome.ok) {
      const reason =
        outcome.message === 'invalid-command'
          ? 'invalid-request'
          : outcome.reason === 'busy'
            ? 'busy'
            : 'not-bound';
      return safetyRefusal(reason, outcome.message, runtime.safety);
    }
    const result = normalizeSafetyCommandResult(outcome.result);
    if (
      result.ok &&
      (command.kind === 'reconnect-root' || command.kind === 'confirm-root-replacement')
    )
      runtime.crashTimes = [];
    if (result.status !== null) {
      applySafetyStatus(runtime, result.status);
      touch(runtime);
    }
    return result;
  }

  function expectedCommand(
    kind: 'reconnect-root' | 'confirm-root-replacement' | 'reenable-binding',
    expect: unknown,
  ): FolderCommand | null {
    const parsed = parseSafetyExpectation(expect);
    return parsed === null
      ? null
      : { kind, bindingId: parsed.bindingId, expectedGeneration: parsed.generation };
  }

  function outcomeRefusalReason(
    outcome: Extract<FolderCommandOutcome, { ok: false }>,
  ): 'invalid-request' | 'busy' | 'not-bound' {
    if (outcome.message === 'invalid-command') return 'invalid-request';
    return outcome.reason === 'busy' ? 'busy' : 'not-bound';
  }

  function adoptReportedSafety(runtime: BindingRuntime, safety: CloudFolderSafety | null): void {
    if (safety === null) return;
    applySafetyStatus(runtime, safety);
    touch(runtime);
  }

  async function gitCoverage(brainUrl: unknown): Promise<CloudFolderGitCoverageResult> {
    if (!isBrainUrlArgument(brainUrl))
      return gitRefusal('invalid-request', INVALID_FOLDER_REQUEST, null);
    const runtime = persistedRuntime(brainUrl);
    if (runtime === null) return gitRefusal('not-bound', NOT_A_LOCAL_FOLDER, null);
    const outcome = await sendCommand(runtime, { kind: 'git-coverage' });
    if (!outcome.ok)
      return gitRefusal(outcomeRefusalReason(outcome), outcome.message, runtime.safety);
    const result = normalizeGitCoverageResult(outcome.result);
    adoptReportedSafety(runtime, result.status);
    return result;
  }

  async function confirmGitCoverage(
    brainUrl: unknown,
    request: unknown,
  ): Promise<CloudFolderConfirmBranchesResult> {
    const parsed = parseConfirmBranchesRequest(request);
    if (!isBrainUrlArgument(brainUrl) || parsed === null)
      return branchesRefusal('invalid-request', INVALID_FOLDER_REQUEST, null);
    const runtime = persistedRuntime(brainUrl);
    if (runtime === null) return branchesRefusal('not-bound', NOT_A_LOCAL_FOLDER, null);
    const outcome = await sendCommand(runtime, {
      kind: 'confirm-git-coverage',
      bindingId: parsed.bindingId,
      expectedGeneration: parsed.generation,
      coverageRevision: parsed.coverageRevision,
      selections: parsed.selections.map(({ coverageRoot, branchRef }) => ({
        coverageRoot,
        branchRef,
      })),
    });
    if (!outcome.ok)
      return branchesRefusal(outcomeRefusalReason(outcome), outcome.message, runtime.safety);
    const result = normalizeConfirmBranchesResult(outcome.result);
    adoptReportedSafety(runtime, result.status);
    return result;
  }

  async function sendReviewCommand<T>(
    brainUrl: unknown,
    command: FolderCommand | FolderStagingCommand | null,
    answer: {
      readonly normalize: (value: unknown) => T;
      readonly refuse: (
        reason: 'invalid-request' | 'busy' | 'not-bound',
        message: string,
        status: CloudFolderSafety | null,
      ) => T;
      readonly statusOf: (result: T) => CloudFolderSafety | null;
      readonly timeoutMs?: number;
    },
  ): Promise<T> {
    if (!isBrainUrlArgument(brainUrl) || command === null)
      return answer.refuse('invalid-request', INVALID_FOLDER_REQUEST, null);
    const runtime = persistedRuntime(brainUrl);
    if (runtime === null) return answer.refuse('not-bound', NOT_A_LOCAL_FOLDER, null);
    const outcome = await sendCommand(runtime, command, answer.timeoutMs ?? commandTimeoutMs);
    if (!outcome.ok)
      return answer.refuse(outcomeRefusalReason(outcome), outcome.message, runtime.safety);
    const result = answer.normalize(outcome.result);
    adoptReportedSafety(runtime, answer.statusOf(result));
    return result;
  }

  function reviewAnswer<T extends CloudFolderReviewResult<object>>(
    normalize: (value: unknown) => T,
    timeoutMs?: number,
  ) {
    return {
      normalize,
      refuse: (
        reason: 'invalid-request' | 'busy' | 'not-bound',
        message: string,
        status: CloudFolderSafety | null,
      ) => reviewRefusal(reason, message, status) as T,
      statusOf: (result: T) => result.status,
      ...(timeoutMs === undefined ? {} : { timeoutMs }),
    };
  }

  function reviewExpectationCommand(
    kind: 'review-status' | 'review-refresh' | 'review-keep-paused',
    expect: unknown,
  ): FolderCommand | null {
    const parsed = parseSafetyExpectation(expect);
    return parsed === null
      ? null
      : { kind, bindingId: parsed.bindingId, expectedGeneration: parsed.generation };
  }

  function reviewRevisionCommand(
    kind: 'review-resume' | 'review-approve' | 'review-reject',
    expect: unknown,
  ): FolderCommand | null {
    const parsed = parseReviewRevisionExpectation(expect);
    return parsed === null
      ? null
      : {
          kind,
          bindingId: parsed.bindingId,
          expectedGeneration: parsed.generation,
          reviewId: parsed.reviewId,
          revision: parsed.revision,
        };
  }

  function reviewPageCommand(request: unknown): FolderCommand | null {
    const parsed = parseReviewPageRequest(request);
    if (parsed === null) return null;
    return {
      kind: 'review-page',
      bindingId: parsed.bindingId,
      expectedGeneration: parsed.generation,
      ...(parsed.revision === undefined ? {} : { revision: parsed.revision }),
      ...(parsed.cursor === undefined ? {} : { cursor: parsed.cursor }),
    };
  }

  function stageAnswer(staging: boolean) {
    return {
      normalize: (value: unknown) => normalizeStageResult(value, staging),
      refuse: stageRefusal,
      statusOf: (result: CloudFolderStageResult) => result.status,
    };
  }

  const reviewCommands = {
    reviewStatus: (brainUrl: string, expect: FolderSafetyExpectation) =>
      sendReviewCommand(
        brainUrl,
        reviewExpectationCommand('review-status', expect),
        reviewAnswer(normalizeReviewStatusResult),
      ),
    reviewPage: (brainUrl: string, request: CloudFolderReviewPageRequest) =>
      sendReviewCommand(
        brainUrl,
        reviewPageCommand(request),
        reviewAnswer(normalizeReviewPageResult),
      ),
    reviewRefresh: (brainUrl: string, expect: FolderSafetyExpectation) =>
      sendReviewCommand(
        brainUrl,
        reviewExpectationCommand('review-refresh', expect),
        reviewAnswer(normalizeReviewResult),
      ),
    reviewKeepPaused: (brainUrl: string, expect: FolderSafetyExpectation) =>
      sendReviewCommand(
        brainUrl,
        reviewExpectationCommand('review-keep-paused', expect),
        reviewAnswer(normalizeReviewKeepPausedResult),
      ),
    reviewResume: (brainUrl: string, expect: CloudFolderReviewRevisionExpectation) =>
      sendReviewCommand(
        brainUrl,
        reviewRevisionCommand('review-resume', expect),
        reviewAnswer(normalizeReviewResult),
      ),
    reviewApprove: (brainUrl: string, expect: CloudFolderReviewRevisionExpectation) =>
      sendReviewCommand(
        brainUrl,
        reviewRevisionCommand('review-approve', expect),
        reviewAnswer(normalizeReviewResult, REVIEW_APPLY_TIMEOUT_MS),
      ),
    reviewReject: (brainUrl: string, expect: CloudFolderReviewRevisionExpectation) =>
      sendReviewCommand(
        brainUrl,
        reviewRevisionCommand('review-reject', expect),
        reviewAnswer(normalizeReviewResult, REVIEW_APPLY_TIMEOUT_MS),
      ),
    reviewItemContent: (brainUrl: string, request: CloudFolderReviewItemRequest) => {
      const parsed = parseReviewItemRequest(request);
      return sendReviewCommand(brainUrl, parsed === null ? null : itemContentCommand(parsed), {
        normalize: normalizeItemContentResult,
        refuse: (reason, message) => itemContentRefusal(reason, message),
        statusOf: () => null,
      });
    },
    stageConflictChoice: (brainUrl: string, request: CloudFolderStageChoiceRequest) => {
      const parsed = parseStageChoiceRequest(request);
      return sendReviewCommand(
        brainUrl,
        parsed === null ? null : stageCommand(parsed),
        stageAnswer(true),
      );
    },
    unstageConflictChoice: (brainUrl: string, request: CloudFolderUnstageChoiceRequest) => {
      const parsed = parseUnstageChoiceRequest(request);
      return sendReviewCommand(
        brainUrl,
        parsed === null ? null : unstageCommand(parsed),
        stageAnswer(false),
      );
    },
  } satisfies Pick<FolderBindingManager, (typeof REVIEW_RELAY_METHODS)[number]>;

  async function branchProposal(folder: unknown): Promise<CloudFolderBranchProposal | null> {
    const discover = deps.discoverBranches;
    if (typeof folder !== 'string' || !isAbsolute(folder) || discover === undefined) return null;
    try {
      return withUnfinishedOperations(await discover(folder));
    } catch (err) {
      deps.logger.warn(
        { err: err instanceof Error ? err : new Error(String(err)) },
        'the Git repositories of a folder could not be read',
      );
      return null;
    }
  }

  type SetupBranches =
    | { readonly ok: true; readonly selections: null }
    | {
        readonly ok: true;
        readonly selections: readonly CloudFolderBranchSelection[];
        readonly proposal: CloudFolderBranchProposal;
      }
    | BindRefusal;

  const NO_SETUP_BRANCHES: SetupBranches = { ok: true, selections: null };

  async function discoverSetupBranches(
    brainUrl: string,
    folder: string,
  ): Promise<FolderBranchDiscovery | null> {
    const discover = deps.discoverBranches;
    if (discover === undefined || retiredRecordFor(brainUrl, folder) !== null) return null;
    try {
      const found = await discover(folder);
      return isPlainFolder(found.proposal) ? null : found;
    } catch (err) {
      deps.logger.warn(
        { projectUrl: brainUrl, err: err instanceof Error ? err : new Error(String(err)) },
        'the Git repositories of a new folder could not be read; folder sync starts without a branch lock until they can be read',
      );
      return null;
    }
  }

  async function chooseSetupBranches(
    brainUrl: string,
    brainName: string,
    folder: string,
    answers: BindAnswers = {},
  ): Promise<SetupBranches> {
    const found = await discoverSetupBranches(brainUrl, folder);
    if (found === null) return NO_SETUP_BRANCHES;
    const { proposal } = found;
    if (proposal.confirmable && proposal.blockers.some((blocker) => blocker.kind === 'detached'))
      return NO_SETUP_BRANCHES;
    const chooseBranches = answers.chooseBranches ?? deps.chooseBranches;
    const answer =
      chooseBranches === undefined
        ? null
        : await chooseBranches({ projectUrl: brainUrl, projectName: brainName, folder, proposal });
    if (!proposal.confirmable) return BRANCHES_BLOCKED;
    if (answer === null) return BRANCHES_CANCELLED;
    const selections = parseBranchSelections(answer);
    if (selections === null || found.problems(selections).length > 0)
      return BRANCH_SELECTION_REJECTED;
    return { ok: true, selections, proposal };
  }

  async function preparedSetupBranches(
    brainUrl: string,
    folder: string,
    offered: readonly CloudFolderBranchSelection[] | undefined,
  ): Promise<SetupBranches> {
    if (offered === undefined) return NO_SETUP_BRANCHES;
    const selections = parseBranchSelections(offered);
    const found = await discoverSetupBranches(brainUrl, folder);
    if (selections === null || found === null || found.problems(selections).length > 0) {
      if (found !== null)
        deps.logger.warn(
          { projectUrl: brainUrl },
          'the branches shown for a converted folder no longer match its Git repositories; folder sync locks the checked-out branches on its own',
        );
      return NO_SETUP_BRANCHES;
    }
    return { ok: true, selections, proposal: found.proposal };
  }

  async function setupHostAnswers(brainUrl: string): Promise<boolean> {
    for (let wait = 0; wait < SETUP_READY_WAITS; wait += 1) {
      const runtime = persistedRuntime(brainUrl);
      if (runtime === null || !runtime.desiredRunning) return false;
      if (await whenAnswering(runtime)) return true;
    }
    return false;
  }

  async function applySetupBranches(brainUrl: string, setup: SetupBranches): Promise<void> {
    if (!setup.ok || setup.selections === null) return;
    if (!(await setupHostAnswers(brainUrl))) {
      deps.logger.warn(
        { projectUrl: brainUrl },
        'folder sync did not start in time to confirm the checked-out branches; it locks them on its own',
      );
      return;
    }
    for (let attempt = 0; attempt < 2; attempt += 1) {
      const coverage = await gitCoverage(brainUrl);
      if (!coverage.ok || coverage.status.bindingId === null) {
        deps.logger.warn(
          { projectUrl: brainUrl, reason: coverage.ok ? 'no-binding' : coverage.reason },
          'the checked-out branches could not be confirmed; folder sync locks them on its own',
        );
        return;
      }
      if (
        coverage.coverage.policyState === 'confirmed' &&
        coverage.coverage.eligibility === 'eligible'
      )
        return;
      const selections = selectionsForReport(setup.proposal, setup.selections, coverage.coverage);
      if (selections === null) {
        deps.logger.warn(
          { projectUrl: brainUrl },
          'the Git repositories changed after the branches were shown; folder sync locks the checked-out branches on its own',
        );
        return;
      }
      const confirmed = await confirmGitCoverage(brainUrl, {
        bindingId: coverage.status.bindingId,
        generation: coverage.status.generation,
        coverageRevision: coverage.coverage.coverageRevision,
        selections,
      });
      if (confirmed.ok) return;
      if (confirmed.reason !== 'stale' && confirmed.reason !== 'coverage-changed') {
        deps.logger.warn(
          { projectUrl: brainUrl, reason: confirmed.reason },
          'the checked-out branches could not be confirmed; folder sync locks them on its own',
        );
        return;
      }
    }
  }

  function afterSetup(brainUrl: string, setup: SetupBranches): void {
    void applySetupBranches(brainUrl, setup).catch((err: unknown) => {
      deps.logger.warn(
        { projectUrl: brainUrl, err: err instanceof Error ? err : new Error(String(err)) },
        'the checked-out branches could not be confirmed; folder sync locks them on its own',
      );
    });
  }

  async function admitBind(
    brainUrl: string,
    brainName: string,
    attempt: FolderSetupAttempt,
    answers: BindAnswers,
  ): Promise<CloudFolderBindResult> {
    const headers = credentialHeaders(deps.currentCredential(brainUrl));
    const principal = deps.currentPrincipal(brainUrl);
    if (headers === null || principal === null) return SIGN_IN_REFUSAL;
    if (persistedFolder(brainUrl) !== null) return ALREADY_BOUND_REFUSAL;
    const choice = await chooseFolder(
      brainUrl,
      brainName,
      headers,
      principal,
      attempt,
      'upload',
      answers,
    );
    if (!choice.ok) return choice;
    const branches = await chooseSetupBranches(brainUrl, brainName, choice.folder, answers);
    if (!branches.ok) return branches;
    if (persistedFolder(brainUrl) !== null) return ALREADY_BOUND_REFUSAL;
    if (choice.original?.kind === 'retired') {
      const refused = await relocateRetired(
        brainUrl,
        choice.original.record,
        choice.folder,
        principal,
      );
      if (refused !== null) return refused;
    }
    const result = await commitFolder(brainUrl, choice.folder, principal);
    if (cloudFolderLinked(result)) {
      rememberPick(brainUrl, choice);
      afterSetup(brainUrl, branches);
    }
    return result;
  }

  async function admitChange(
    brainUrl: string,
    brainName: string,
    epoch: symbol,
    attempt: FolderSetupAttempt,
  ): Promise<CloudFolderBindResult> {
    const headers = credentialHeaders(deps.currentCredential(brainUrl));
    const principal = deps.currentPrincipal(brainUrl);
    if (headers === null || principal === null) return SIGN_IN_REFUSAL;
    const choice = await chooseFolder(brainUrl, brainName, headers, principal, attempt, 'refuse');
    if (!choice.ok) return choice;
    if (lifecycleEpochs.get(brainUrl) !== epoch) return CHANGED_WHILE_CHOOSING;
    const overlap = overlappingBinding(choice.folder, principal, brainUrl);
    if (overlap !== null) return overlap;
    if (choice.original?.kind === 'linked')
      return deps.currentPrincipal(brainUrl) === principal
        ? relinkFolder(brainUrl, choice.original, choice.folder, principal)
        : ACCOUNT_CHANGED_REFUSAL;
    const branches = await chooseSetupBranches(brainUrl, brainName, choice.folder);
    if (!branches.ok) return branches;
    if (deps.currentPrincipal(brainUrl) !== principal) return ACCOUNT_CHANGED_REFUSAL;
    if (choice.original?.kind === 'retired') {
      const refused = await relocateRetired(
        brainUrl,
        choice.original.record,
        choice.folder,
        principal,
      );
      if (refused !== null) return refused;
    }
    const previous = persistedFolder(brainUrl);
    if (previous !== null) {
      const returning = retiredRecordFor(brainUrl, choice.folder);
      if (returning !== null && ownBinding(returning, brainUrl, principal)) {
        const refused = await turnRetiredBackOn(returning, principal);
        if (refused !== null) return refused;
      }
      await releaseBinding(
        brainUrl,
        beginRelease(brainUrl, runtimes.get(brainUrl)),
        'changed-folder',
      );
      await prepareReplacement(brainUrl, previous, choice.folder);
    }
    let result: CloudFolderBindResult;
    try {
      result = await commitFolder(brainUrl, choice.folder, principal);
    } catch (err) {
      if (previous === null) throw err;
      deps.logger.warn(
        { projectUrl: brainUrl, reason: messageOf(err) },
        'cloud folder change failed; the previous folder stays off',
      );
      throw new Error(changeFailedMessage(messageOf(err), previous));
    }
    if (cloudFolderLinked(result)) {
      rememberPick(brainUrl, choice);
      afterSetup(brainUrl, branches);
      return result;
    }
    if (previous === null) return result;
    deps.logger.warn(
      { projectUrl: brainUrl, reason: result.message },
      'cloud folder change failed; the previous folder stays off',
    );
    return { ...result, message: changeFailedMessage(result.message, previous) };
  }

  async function prepareReplacement(
    brainUrl: string,
    previousFolder: string,
    nextFolder: string,
  ): Promise<void> {
    const retired = retiredRecordFor(brainUrl, previousFolder);
    if (retired === null || deps.prepareReplacement === undefined) return;
    try {
      await deps.prepareReplacement(retired, {
        stateDir: await deps.stateDirFor(brainUrl, nextFolder),
        workspaceId: deps.brainIdFor(brainUrl),
      });
    } catch (err) {
      deps.logger.warn(
        { projectUrl: brainUrl, reason: messageOf(err) },
        'the new folder registers a fresh sync identity; the previous one stays recoverable',
      );
    }
  }

  function relocationRefusal(
    brainUrl: string,
    outcome: Exclude<FolderRelocation['kind'], 'relocated'>,
  ): BindRefusal {
    deps.logger.warn(
      { projectUrl: brainUrl, outcome },
      'the original folder could not be linked again',
    );
    return outcome === 'not-original'
      ? NOT_ORIGINAL_REFUSAL
      : { ok: false, reason: 'error', message: RELINK_UNRECORDED };
  }

  function returnCustody(
    brainUrl: string,
    target: FolderRelocationTarget,
    root: RecordedRoot,
  ): void {
    try {
      returnFolderCustody(target, root);
    } catch (error) {
      deps.logger.error(
        { projectUrl: brainUrl, reason: messageOf(error) },
        'the sync state of the original folder stays under its new location',
      );
    }
  }

  function moveHandoffs(brainUrl: string, from: string, to: string): void {
    const previous: AssetRoot = { kind: 'folder', folder: from };
    for (const handoff of deps.handoffs.pending(brainUrl, previous))
      deps.handoffs.hold(brainUrl, { kind: 'folder', folder: to }, handoff);
    deps.handoffs.dropRoot(brainUrl, previous);
  }

  async function relinkFolder(
    brainUrl: string,
    original: Extract<OriginalFolder, { kind: 'linked' }>,
    folder: string,
    principal: string,
  ): Promise<CloudFolderBindResult> {
    const { binding } = original;
    const active = runtimes.get(brainUrl);
    const runtime = active?.folder === binding.folder ? active : undefined;
    const intent = beginRelease(brainUrl, runtime);
    let relinked = false;
    try {
      if (runtime !== undefined) await stopUntilExited(runtime);
      const target = {
        fromStateDir: original.stateDir,
        toStateDir: await deps.stateDirFor(brainUrl, folder),
        workspaceId: deps.brainIdFor(brainUrl),
        folder,
      };
      const overlap = overlappingBinding(folder, principal, brainUrl);
      if (overlap !== null) return overlap;
      const moved = relocateFolderCustody(target);
      if (moved.kind !== 'relocated') return relocationRefusal(brainUrl, moved.kind);
      const next: CloudFolderBinding = {
        projectUrl: brainUrl,
        folder,
        principalId: binding.principalId,
        ...(binding.undrained === true ? { undrained: true } : {}),
      };
      try {
        deps.persistBinding(next);
      } catch (error) {
        returnCustody(brainUrl, target, moved.recorded);
        throw error;
      }
      relinked = true;
      if (binding.folder !== folder) {
        if (runtime !== undefined && runtimes.get(brainUrl) === runtime) runtimes.delete(brainUrl);
        moveHandoffs(brainUrl, binding.folder, folder);
      }
      const adopted = await adoptBinding(next);
      await startBinding(adopted);
      deps.logger.info(
        { projectUrl: brainUrl, moved: binding.folder !== folder },
        'the original folder was found again and linked',
      );
      return linkedAnswer(adopted);
    } catch (error) {
      deps.logger.warn(
        { projectUrl: brainUrl, relinked, reason: messageOf(error) },
        'the original folder could not be linked again',
      );
      return linkFailure(
        error,
        error instanceof FolderShutdownHeldError ? error.message : RELINK_FAILED,
      );
    } finally {
      if (releases.get(brainUrl) === intent) {
        releases.delete(brainUrl);
        if (
          !relinked &&
          intent.desiredRunning &&
          runtime !== undefined &&
          ownedHeaders(runtime) !== null
        ) {
          if (runtime.hostState.kind === 'held') startWanting(runtime);
          else await startBinding(runtime);
        }
        retryStartRequest(brainUrl);
      }
    }
  }

  async function relocateRetired(
    brainUrl: string,
    record: RetiredCloudFolderBinding,
    folder: string,
    principal: string,
  ): Promise<BindRefusal | null> {
    const target = {
      fromStateDir: record.stateDir,
      toStateDir: await deps.stateDirFor(brainUrl, folder),
      workspaceId: record.workspaceId,
      folder,
    };
    if (deps.currentPrincipal(brainUrl) !== principal) return ACCOUNT_CHANGED_REFUSAL;
    const overlap = overlappingBinding(folder, principal, brainUrl);
    if (overlap !== null) return overlap;
    let moved: FolderRelocation;
    try {
      moved = relocateFolderCustody(target);
    } catch (error) {
      deps.logger.warn(
        { projectUrl: brainUrl, reason: messageOf(error) },
        'the original folder could not be linked again',
      );
      return linkFailure(error, RELINK_FAILED);
    }
    if (moved.kind !== 'relocated') return relocationRefusal(brainUrl, moved.kind);
    try {
      deps.retiredBindings.retire({ ...record, folder, stateDir: target.toStateDir });
    } catch (error) {
      returnCustody(brainUrl, target, moved.recorded);
      throw error;
    }
    deps.retiredBindings.forget(record.projectUrl, record.stateDir);
    const recovery = recoveryStates.get(record.stateDir);
    recoveryStates.delete(record.stateDir);
    if (recovery !== undefined) recoveryStates.set(target.toStateDir, recovery);
    deps.logger.info(
      { projectUrl: brainUrl },
      'a folder that was turned off was found at a new location',
    );
    return null;
  }

  async function admitPrepared(
    brainUrl: string,
    brainName: string,
    requestedFolder: string,
    options: PreparedBindOptions,
  ): Promise<CloudFolderBindResult> {
    const principal = deps.currentPrincipal(brainUrl);
    if (credentialHeaders(deps.currentCredential(brainUrl)) === null || principal === null) {
      return SIGN_IN_REFUSAL;
    }
    const linked = persistedFolder(brainUrl);
    if (deps.folderState(requestedFolder) === 'free') {
      return {
        ok: false,
        reason: 'error',
        message: `The folder for “${brainName}” is no longer on this computer.`,
      };
    }

    let target: CloudFolderBindingTarget;
    try {
      target = await resolveCloudFolderBindingTarget(brainUrl, requestedFolder, deps);
    } catch (err) {
      return {
        ok: false,
        reason: 'error',
        message: err instanceof Error ? err.message : String(err),
      };
    }
    const { folder } = target;
    if (linked !== null && linked !== folder) return ALREADY_BOUND_REFUSAL;

    let brainDir: string | undefined;
    if (options.projectDir !== undefined) {
      try {
        if (!isAbsolute(options.projectDir)) throw new BrainPolicyRootError('invalid-root');
        brainDir = deps.realpath(options.projectDir);
        const under = relative(brainDir, folder);
        if (isRelativePathOutsideRoot(under, 'native'))
          throw new BrainPolicyRootError('outside-project');
      } catch (error) {
        const failure =
          error instanceof BrainPolicyRootError
            ? error
            : new BrainPolicyRootError('unreadable', error);
        deps.logger.warn(
          {
            ...brainLogIdentity(brainUrl),
            event: 'folder.policy-root-unavailable',
            reason: failure.reason,
            cause: policyFailureCause(failure.cause),
          },
          'cloud folder project policy root could not be resolved',
        );
        return {
          ok: false,
          reason: 'error',
          policyRootFailure: failure.reason,
          message: failure.message,
        };
      }
    }

    const discovery = await deps.discoverBrainRoot(folder);
    const refused =
      discovery === 'inside-project' && brainDir !== undefined ? null : discoveryRefusal(discovery);
    if (refused !== null) return refused;

    let stamp: ImportStamp | null;
    try {
      if (!deps.readImportStamp) throw new Error('Import stamps cannot be read in this build');
      stamp = await deps.readImportStamp(target.stateDir);
    } catch (err) {
      deps.logger.warn(
        { projectUrl: brainUrl, err: err instanceof Error ? err : new Error(String(err)) },
        'cloud folder import stamp could not be read',
      );
      stamp = null;
    }
    const mismatch = importStampMismatch(stamp, {
      attemptId: options.attemptId,
      workspaceId: target.workspaceId,
      folder,
    });
    if (mismatch !== null) {
      deps.logger.warn(
        { projectUrl: brainUrl, mismatch },
        'cloud folder import stamp does not match',
      );
      return {
        ok: false,
        reason: 'error',
        message: `The folder for “${brainName}” was not prepared for this cloud brain.`,
      };
    }

    if (linked !== null) {
      const branches = await preparedSetupBranches(brainUrl, folder, options.branches);
      await resumeBound(brainUrl);
      const runtime = persistedRuntime(brainUrl);
      if (runtime === null) return ACCOUNT_CHANGED_REFUSAL;
      afterSetup(brainUrl, branches);
      return linkedAnswer(runtime);
    }

    const reclaimed = await reclaimRetiredPaused(brainUrl, folder, principal);
    if (reclaimed !== null) return reclaimed;

    const overlap = overlappingBinding(folder, principal, brainUrl);
    if (overlap !== null) return overlap;

    if (persistedFolder(brainUrl) !== null) return ALREADY_BOUND_REFUSAL;

    if (deps.currentPrincipal(brainUrl) !== principal) return ACCOUNT_CHANGED_REFUSAL;
    const branches = await preparedSetupBranches(brainUrl, folder, options.branches);
    const runtime = await adoptBinding({
      projectUrl: brainUrl,
      folder,
      principalId: principal,
      ...(brainDir === undefined ? {} : { projectDir: brainDir }),
    });
    await startBinding(runtime);
    afterSetup(brainUrl, branches);
    deps.logger.info({ projectUrl: brainUrl }, 'cloud folder bound for a converted project');
    return linkedAnswer(runtime);
  }

  function ownBinding(
    binding: CloudFolderBinding,
    brainUrl: string,
    principal: string | null,
  ): boolean {
    return (
      binding.projectUrl === brainUrl &&
      (binding.principalId === null || binding.principalId === principal)
    );
  }

  function overlappingBinding(
    folder: string,
    principal: string | null,
    brainUrl: string,
  ): BindRefusal | null {
    const overlap = [...deps.loadBindings(), ...deletingBrains.values()].find(
      (binding) =>
        binding !== null &&
        !ownBinding(binding, brainUrl, principal) &&
        pathsOverlap(folder, binding.folder),
    );
    if (!overlap) return otherInstallOverlap(folder);
    return {
      ok: false,
      reason: 'already-bound',
      message:
        principal !== null && overlap.principalId !== null && overlap.principalId !== principal
          ? 'Another account on this computer already keeps a local folder there.'
          : 'Another cloud brain already keeps a local folder there.',
    };
  }

  function otherInstallOverlap(folder: string): BindRefusal | null {
    const other = deps.otherInstallSyncing?.(folder);
    if (other === undefined) return null;
    deps.logger.warn(
      { product: other.productLabel, relation: other.relation },
      'refused a folder another OpenKnowledge app on this computer syncs',
    );
    return { ok: false, reason: 'already-bound', message: otherInstallRefusal(other) };
  }

  async function adoptBinding(binding: CloudFolderBinding): Promise<BindingRuntime> {
    deps.persistBinding(binding);
    const retired = retiredRecordFor(binding.projectUrl, binding.folder);
    if (retired !== null) {
      deps.retiredBindings.forget(retired.projectUrl, retired.stateDir);
      recoveryStates.delete(retired.stateDir);
    }
    const runtime =
      (await settleOwner(binding.projectUrl)) ?? ensureRuntime(binding.projectUrl, binding.folder);
    runtime.folder = binding.folder;
    runtime.principalId = binding.principalId;
    runtime.crashTimes = [];
    runtime.lastError = null;
    runtime.pauseReason = null;
    return runtime;
  }

  function boundRuntime(brainUrl: string): BindingRuntime | null | 'switching' {
    const folder = persistedFolder(brainUrl);
    if (folder === null) return null;
    const current = runtimes.get(brainUrl);
    if (current === undefined || current.folder === folder) return ensureRuntime(brainUrl, folder);
    return 'switching';
  }

  async function folderRuntime(brainUrl: string): Promise<BindingRuntime | null> {
    const bound = boundRuntime(brainUrl);
    return bound === 'switching'
      ? await queueAdmission(brainUrl, () => settleOwner(brainUrl))
      : bound;
  }

  function windowRuntime(
    brainUrl: string,
    root: AssetRootKind,
  ): BindingRuntime | null | 'switching' {
    return root === 'staging' ? stagingRuntime(brainUrl) : boundRuntime(brainUrl);
  }

  function beginRelease(
    brainUrl: string,
    runtime: BindingRuntime | undefined,
  ): FolderReleaseIntent {
    const previous = releases.get(brainUrl);
    const inherit =
      previous !== undefined &&
      previous.epoch === lifecycleEpoch(brainUrl) &&
      previous.runtime === runtime;
    const intent: FolderReleaseIntent = {
      epoch: cancelStartRequest(brainUrl),
      runtime,
      folder: persistedFolder(brainUrl),
      desiredRunning: inherit ? previous.desiredRunning : (runtime?.desiredRunning ?? false),
    };
    releases.set(brainUrl, intent);
    if (runtime !== undefined) runtime.desiredRunning = false;
    return intent;
  }

  async function stopUntilExited(runtime: BindingRuntime): Promise<void> {
    await stopBinding(runtime);
    if (runtime.hostExit === null) return;
    const deadline = Promise.withResolvers<void>();
    const timer = setTimeout(
      () => deadline.reject(new Error('Folder sync did not exit after it was stopped.')),
      FOLDER_REMOVE_EXIT_WAIT_MS,
    );
    try {
      await Promise.race([runtime.hostExit, deadline.promise]);
    } finally {
      clearTimeout(timer);
    }
  }

  function deletionBinding(brainUrl: string, principal: string): CloudFolderBinding | null {
    return (
      bindingFor(brainUrl, principal) ??
      deps
        .loadBindings()
        .find(
          (entry) =>
            ownBinding(entry, brainUrl, principal) &&
            retiredRecordFor(brainUrl, entry.folder)?.cause === 'turned-off',
        ) ??
      null
    );
  }

  async function stopForBrainDeletion(
    binding: CloudFolderBinding,
    signal: AbortSignal,
  ): Promise<SyncStopRefusal | null> {
    const { projectUrl: brainUrl, folder, principalId } = binding;
    const pending = retiredRecordFor(brainUrl, folder);
    const unchanged = () => {
      const current = activeBinding(brainUrl);
      return current?.folder === folder && current.principalId === principalId;
    };
    try {
      if (pending !== null) {
        const runtime = runtimes.get(brainUrl);
        if (runtime !== undefined && runtime.hostExit !== null) return 'not-stopped';
        await finishRetirement(pending, 'propagate');
      } else {
        if (!unchanged()) return 'changed';
        const intent = beginRelease(brainUrl, runtimes.get(brainUrl));
        await releaseBinding(brainUrl, intent, { kind: 'delete-brain', signal });
      }
      return null;
    } catch (error) {
      if (retiredRecordFor(brainUrl, folder) !== null) return 'cleanup-failed';
      signal.throwIfAborted();
      if (!unchanged()) return 'changed';
      deps.logger.error(
        { projectUrl: brainUrl, err: error },
        'folder sync could not be turned off before deleting the brain',
      );
      return 'not-stopped';
    }
  }

  async function removeBoundFolder(
    brainUrl: string,
    requestId: string,
    confirmedFolder: string,
  ): Promise<CloudFolderRemoveResult> {
    if (deps.brainDeleted?.(brainUrl) === true)
      return removeTurnedOffFolder(brainUrl, requestId, confirmedFolder, null);
    const principal = deps.currentPrincipal(brainUrl);
    if (principal === null)
      return {
        ok: false,
        reason: 'signed-out',
        message: 'Sign in to this brain before removing its synced folder.',
      };
    const binding = bindingFor(brainUrl, principal);
    if (binding === null)
      return removeTurnedOffFolder(brainUrl, requestId, confirmedFolder, principal);
    const { folder, principalId } = binding;
    if (confirmedFolder !== folder) return FOLDER_REMOVE_CHANGED_REFUSAL;
    const stateDir = await deps.stateDirFor(brainUrl, folder);
    const workspaceId = deps.brainIdFor(brainUrl);
    if (!isRecordedFolder(folder, stateDir, workspaceId)) return FOLDER_REMOVE_IDENTITY_REFUSAL;
    const active = runtimes.get(brainUrl);
    const runtime = active?.folder === folder ? active : undefined;
    const intent = beginRelease(brainUrl, runtime);
    let retired = false;
    try {
      if (runtime !== undefined) await stopUntilExited(runtime);
      if (!isRecordedFolder(folder, stateDir, workspaceId)) {
        deps.logger.warn(
          { projectUrl: brainUrl, requestId },
          'the synced folder changed while its sync stopped; nothing was moved',
        );
        return FOLDER_REMOVE_IDENTITY_REFUSAL;
      }
      const refusal = trashAnswerRefusal(
        await deps.moveFolderToTrash?.({ projectUrl: brainUrl, requestId, folder }),
      );
      if (refusal !== null) return refusal;
      const record: RetiredCloudFolderBinding = {
        projectUrl: brainUrl,
        principalId,
        folder,
        stateDir,
        workspaceId,
        cause: 'removed',
        retiredAt: deps.now(),
      };
      try {
        deps.retiredBindings.retire(record);
      } catch (error) {
        deps.logger.error(
          { projectUrl: brainUrl, requestId, cause: retentionFailureCause(error), err: error },
          'the removed folder could not be recorded as turned off',
        );
        return { ok: false, reason: 'moved-not-turned-off', message: messageOf(error) };
      }
      retired = true;
      if (runtime !== undefined && runtimes.get(brainUrl) === runtime) runtimes.delete(brainUrl);
      await finishRetirement(record, 'report');
      return { ok: true };
    } catch (error) {
      return {
        ok: false,
        reason: error instanceof FolderShutdownHeldError ? 'stop-refused' : 'error',
        message: messageOf(error),
      };
    } finally {
      if (releases.get(brainUrl) === intent) {
        releases.delete(brainUrl);
        if (
          !retired &&
          intent.desiredRunning &&
          runtime !== undefined &&
          ownedHeaders(runtime) !== null
        ) {
          if (runtime.hostState.kind === 'held') startWanting(runtime);
          else await startBinding(runtime);
        }
        retryStartRequest(brainUrl);
      }
    }
  }

  function syncedElsewhere({ projectUrl, folder }: RetiredCloudFolderBinding): boolean {
    const stored = storedPath(folder);
    return (
      deps
        .loadBindings()
        .some(
          (binding) =>
            binding.projectUrl !== projectUrl &&
            (pathsOverlap(binding.folder, folder) ||
              pathsOverlap(storedPath(binding.folder), stored)),
        ) || deps.otherInstallSyncing?.(folder) !== undefined
    );
  }

  async function removeTurnedOffFolder(
    brainUrl: string,
    requestId: string,
    confirmedFolder: string,
    onlyOwnedBy: string | null,
    move?: MoveBrainDeletionFolder,
  ): Promise<CloudFolderRemoveResult> {
    const record = deps.retiredBindings
      .list()
      .filter(
        (retired) =>
          retired.projectUrl === brainUrl &&
          (onlyOwnedBy !== null || retired.folder === confirmedFolder),
      )
      .reduce<RetiredCloudFolderBinding | null>(
        (latest, retired) =>
          latest === null || retired.retiredAt > latest.retiredAt ? retired : latest,
        null,
      );
    if (
      record === null ||
      record.cause !== 'turned-off' ||
      (onlyOwnedBy !== null && record.principalId !== null && record.principalId !== onlyOwnedBy)
    )
      return { ok: false, reason: 'not-bound', message: 'No folder is synced with this brain.' };
    if (confirmedFolder !== record.folder) return FOLDER_REMOVE_CHANGED_REFUSAL;
    if (syncedElsewhere(record)) return FOLDER_REMOVE_REUSED_REFUSAL;
    const identity = recordedFolderAtPath(record.folder, record.stateDir, record.workspaceId);
    if (typeof identity === 'string') return FOLDER_REMOVE_IDENTITY_REFUSAL;
    const refusal = trashAnswerRefusal(
      move === undefined
        ? await deps.moveFolderToTrash?.({ projectUrl: brainUrl, requestId, folder: record.folder })
        : await move(record.folder, identity),
    );
    if (refusal !== null) return refusal;
    try {
      deps.retiredBindings.retire({ ...record, cause: 'removed', retiredAt: deps.now() });
    } catch (error) {
      deps.logger.warn(
        { projectUrl: brainUrl, requestId, cause: retentionFailureCause(error), err: error },
        'the turned-off folder moved to the Trash but could not be recorded as removed',
      );
    }
    return { ok: true };
  }

  function unbind(brainUrl: string, action: 'unbind' | 'turn-off'): Promise<void> {
    const intent = beginRelease(brainUrl, runtimes.get(brainUrl));
    return queueAdmission(brainUrl, () => releaseBinding(brainUrl, intent, action));
  }

  async function releaseBinding(
    brainUrl: string,
    intent: FolderReleaseIntent,
    action: ReleaseAction,
  ): Promise<void> {
    const runtime = runtimes.get(brainUrl);
    const desiredRunning =
      runtime === intent.runtime ? intent.desiredRunning : (runtime?.desiredRunning ?? false);
    try {
      await retireBinding(brainUrl, action);
      if (lifecycleEpochs.get(brainUrl) === intent.epoch) startRequests.delete(brainUrl);
    } catch (error) {
      if (
        runtime !== undefined &&
        runtimes.get(brainUrl) === runtime &&
        lifecycleEpochs.get(brainUrl) === intent.epoch
      ) {
        runtime.desiredRunning = desiredRunning && ownedHeaders(runtime) !== null;
        if (typeof action === 'object' && runtime.hostExit !== null)
          void runtime.hostExit.then(() => startIfStranded(runtime));
        else startIfStranded(runtime);
      }
      throw error;
    } finally {
      if (releases.get(brainUrl) === intent) releases.delete(brainUrl);
      retryStartRequest(brainUrl);
    }
  }

  async function resumeBinding(brainUrl: string, current: () => boolean): Promise<void> {
    if (!current()) return;
    resumedBrains.add(brainUrl);
    resumeStaged(brainUrl);
    await resumeBound(brainUrl, current);
    if (current()) await recoverRetired(brainUrl);
  }

  async function resumeBound(brainUrl: string, current: () => boolean = () => true): Promise<void> {
    const runtime = await settleOwner(brainUrl, current);
    if (runtime === null || !current()) return;
    if (runtime.hostState.kind === 'held') {
      startWanting(runtime);
      throw new FolderShutdownHeldError();
    }
    if (runtime.host !== null) {
      if (!folderHostRunning(runtime.hostState)) {
        startWanting(runtime);
        sendHost(runtime, { kind: 'retry-requested' });
        await enqueue(
          runtime,
          async () => {
            if (!current()) return;
            if (runtime.hostState.kind === 'held') throw new FolderShutdownHeldError();
            await doStart(runtime);
          },
          true,
        );
      } else {
        pushCredential(runtime, ownedHeaders(runtime));
        replayHandoffs(runtime);
      }
      return;
    }
    runtime.crashTimes = [];
    runtime.lastError = null;
    runtime.pauseReason = null;
    sendHost(runtime, { kind: 'retry-requested' });
    await startBinding(runtime);
  }

  function runResumeRequest(
    request: Extract<FolderStartRequest, { kind: 'resume' }>,
  ): Promise<void> {
    return queueAdmission(request.projectUrl, async () => {
      const current = () => currentStartRequest(request) && !releases.has(request.projectUrl);
      await resumeBinding(request.projectUrl, current);
      if (current()) startRequests.delete(request.projectUrl);
    });
  }

  function requestResume(brainUrl: string): Promise<void> {
    const request: FolderStartRequest = {
      kind: 'resume',
      projectUrl: brainUrl,
      epoch: cancelStartRequest(brainUrl),
    };
    startRequests.set(brainUrl, request);
    return runResumeRequest(request);
  }

  async function stopAll(): Promise<void> {
    const owned = [...runtimes.values(), ...stagingRuntimes.values(), ...retiringRuntimes];
    const brains = new Set([
      ...owned.map((runtime) => runtime.projectUrl),
      ...startRequests.keys(),
      ...releases.keys(),
    ]);
    for (const brainUrl of brains) cancelStartRequest(brainUrl);
    const outcomes = await Promise.allSettled(owned.map((runtime) => stopBinding(runtime)));
    for (const outcome of outcomes)
      if (outcome.status === 'rejected' && outcome.reason instanceof FolderShutdownHeldError)
        throw outcome.reason;
  }

  return {
    suggestFolder,
    bind: (brainUrl, brainName, folder, answers = {}) => {
      if (deletingBrains.has(brainUrl)) return Promise.resolve(DELETING_BRAIN_REFUSAL);
      cancelStartRequest(brainUrl);
      return queueAdmission(brainUrl, () =>
        withFolderCleanup(
          brainUrl,
          (attempt) => admitBind(brainUrl, brainName, attempt, answers),
          folder,
        ),
      );
    },
    preflightFolder,
    bindPrepared: (brainUrl, brainName, folder, options) => {
      if (deletingBrains.has(brainUrl)) return Promise.resolve(DELETING_BRAIN_REFUSAL);
      cancelStartRequest(brainUrl);
      return queueAdmission(brainUrl, () => admitPrepared(brainUrl, brainName, folder, options));
    },
    bindingTarget: (brainUrl, folder) => resolveCloudFolderBindingTarget(brainUrl, folder, deps),
    async remove(brainUrl, requestId, confirmedFolder) {
      if (removingFolders.has(brainUrl))
        return { ok: false, reason: 'busy', message: 'Folder removal is already in progress.' };
      removingFolders.add(brainUrl);
      try {
        return await queueAdmission(brainUrl, () =>
          removeBoundFolder(brainUrl, requestId, confirmedFolder),
        );
      } catch (error) {
        return { ok: false, reason: 'error', message: messageOf(error) };
      } finally {
        removingFolders.delete(brainUrl);
      }
    },
    forBrainDeletion(brainUrl, principal) {
      const deleting = deletingBrains.get(brainUrl);
      const binding =
        deleting && ownBinding(deleting, brainUrl, principal)
          ? deleting
          : deletionBinding(brainUrl, principal);
      return {
        folder: binding?.folder ?? null,
        async withSyncOff(run, signal, refused) {
          if (deletingBrains.has(brainUrl)) return refused('busy');
          deletingBrains.set(brainUrl, binding);
          try {
            return await queueAdmission(brainUrl, async () => {
              signal.throwIfAborted();
              const current = deletionBinding(brainUrl, principal);
              if (
                current?.folder !== binding?.folder ||
                current?.principalId !== binding?.principalId
              )
                return refused('changed');
              if (binding !== null) {
                const reason = await stopForBrainDeletion(binding, signal);
                if (reason !== null) return refused(reason);
              }
              return run();
            });
          } finally {
            deletingBrains.delete(brainUrl);
          }
        },
        async probe() {
          if (binding === null) return 'unknown';
          const record = retiredRecordFor(brainUrl, binding.folder);
          if (record === null) return 'unknown';
          const found = recordedFolderAtPath(binding.folder, record.stateDir, record.workspaceId);
          return typeof found === 'string' ? found : 'present';
        },
        async moveToTrash(move) {
          if (
            binding === null ||
            deletingBrains.get(brainUrl) !== binding ||
            deps.loadBindings().some((entry) => sameCloudFolderBindingSlot(entry, binding))
          )
            return FOLDER_REMOVE_CHANGED_REFUSAL;
          return removeTurnedOffFolder(brainUrl, randomUUID(), binding.folder, principal, move);
        },
      };
    },
    retireDeletedBrain,
    unbind: (brainUrl) => unbind(brainUrl, 'unbind'),
    async turnOff(brainUrl) {
      try {
        await unbind(brainUrl, 'turn-off');
        return { ok: true };
      } catch (error) {
        if (error instanceof FolderShutdownHeldError)
          return { ok: false, reason: 'stop-refused', message: messageOf(error) };
        deps.logger.error(
          { projectUrl: brainUrl, err: error },
          'folder sync could not be turned off',
        );
        return { ok: false, reason: 'error', message: messageOf(error) };
      }
    },
    change: (brainUrl, brainName) => {
      if (deletingBrains.has(brainUrl)) return Promise.resolve(DELETING_BRAIN_REFUSAL);
      const epoch = cancelStartRequest(brainUrl);
      return queueAdmission(brainUrl, () =>
        withFolderCleanup(brainUrl, (attempt) => admitChange(brainUrl, brainName, epoch, attempt)),
      );
    },

    pauseForSignOut: (brainUrl) => {
      cancelStartRequest(brainUrl);
      markStopping(brainUrl);
      return queueAdmission(brainUrl, () => parkForSignOut(brainUrl));
    },
    async openFolder(brainUrl: string): Promise<CloudFolderOpenResult> {
      return openBoundFolder(persistedFolder(brainUrl), {
        statKind: deps.statKind,
        realpath: deps.realpath,
        openPath: deps.openPath,
      });
    },
    getState(brainUrl: string): CloudFolderState | null {
      return stateFor(brainUrl);
    },
    syncPassState(brainUrl: string): CloudFolderState | null {
      return stateFor(brainUrl, 'sync-pass');
    },
    onState(listener: (event: CloudFolderStateEvent) => void): () => void {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    resumeForBrain: requestResume,
    async retryDoc(brainUrl: string, documentPath: string): Promise<CloudFolderCommandResult> {
      const outcome = await runCommand(brainUrl, { kind: 'retry-doc', documentPath });
      if (!outcome.ok) return outcome;
      return normalizeCommandResult(outcome.result);
    },
    async recheckUpload(brainUrl, relPath) {
      const outcome = await runCommand(brainUrl, { kind: 'recheck-upload', relPath });
      if (!outcome.ok) return outcome;
      if (typeof outcome.result === 'object' && outcome.result !== null) {
        const failure = normalizeCommandResult(outcome.result);
        if (!failure.ok) return failure;
      }
      const result = UPLOAD_RECHECK_RESULTS.find((value) => value === outcome.result);
      if (result === undefined)
        return {
          ok: false,
          reason: 'error',
          message: 'Cloud sync returned an unreadable recheck result.',
        };
      return { ok: true, result };
    },
    retryAsset,
    async repairDoc(brainUrl: string, documentPath: string): Promise<CloudFolderCommandResult> {
      const outcome = await runCommand(brainUrl, { kind: 'repair-doc', documentPath });
      if (!outcome.ok) return outcome;
      return normalizeCommandResult(outcome.result);
    },
    async resolveDoc(
      brainUrl: string,
      documentPath: string,
      resolution: CloudFolderResolution,
      revision?: string,
    ): Promise<CloudFolderCommandResult> {
      const outcome = await runCommand(brainUrl, {
        kind: 'resolve-doc',
        documentPath,
        resolution,
        revision,
      });
      if (!outcome.ok) return outcome;
      return normalizeCommandResult(outcome.result);
    },
    async conflictContent(
      brainUrl: string,
      documentPath: string,
    ): Promise<CloudFolderConflictContent | null> {
      const outcome = await runCommand(brainUrl, { kind: 'conflict-content', documentPath });
      if (!outcome.ok) return null;
      return normalizeConflictContent(outcome.result);
    },
    async history(brainUrl: string): Promise<readonly CloudFolderHistoryRow[]> {
      const outcome = await runCommand(brainUrl, { kind: 'history' });
      if (!outcome.ok) return [];
      return normalizeHistoryRows(outcome.result);
    },
    async repairFolder(brainUrl: string): Promise<CloudFolderCommandResult> {
      const outcome = await runCommand(brainUrl, { kind: 'repair-folder' });
      if (!outcome.ok) return outcome;
      return normalizeCommandResult(outcome.result);
    },
    retryFolder: requestResume,
    async markSeen(brainUrl: string): Promise<void> {
      const runtime = runtimes.get(brainUrl);
      if (runtime === undefined) return;
      markRowsSeen(runtime);
      touch(runtime);
    },
    async dismissActivity(brainUrl: string, rowId: string): Promise<void> {
      const runtime = runtimes.get(brainUrl);
      if (runtime === undefined) return;
      const index = runtime.activity.findIndex((row) => row.id === rowId);
      if (index === -1) return;
      const [dismissed] = runtime.activity.splice(index, 1);
      if (dismissed?.unseen === true && runtime.unseen > 0) runtime.unseen -= 1;
      touch(runtime);
    },
    ensureStaging,
    writeRoot,
    assetRoots: roots.assetRoots,
    accountRoots: roots.accountRoots,
    ownedRoots: roots.ownedRoots,
    endUploadsForSignOut,
    async localCopy(brainUrl, relPath): Promise<FolderLocalCopy | null> {
      const outcome = await runCommand(brainUrl, { kind: 'local-copy', relPath });
      return outcome.ok ? answeredLocalCopy(outcome.result) : null;
    },
    async localCopies(brainUrl): Promise<readonly FolderLocalCopy[]> {
      const outcome = await runCommand(brainUrl, { kind: 'local-copies' });
      return outcome.ok ? answeredLocalCopies(outcome.result) : [];
    },
    syncedLocation: createSyncedLocationQuery({
      bindingFor: activeBinding,
      hostFor: (brainUrl) => {
        const runtime = runtimes.get(brainUrl);
        if (runtime === undefined) return null;
        return {
          folder: runtime.folder,
          pauseReason: runtime.pauseReason,
          answering: hostAnswers(runtime),
          starting: runtime.hostState.kind === 'starting',
          whenAnswering: () => whenAnswering(runtime),
          ask: (command) => sendCommand(runtime, command),
        };
      },
    }),
    async uploadNow(brainUrl, handoff, root): Promise<UploadHandoffDelivery> {
      if (root.kind === 'folder' && persistedFolder(brainUrl) !== root.folder) return 'not-bound';
      deps.handoffs.hold(brainUrl, root, handoff);
      const resolved = windowRuntime(brainUrl, root.kind);
      const runtime = resolved === 'switching' ? await folderRuntime(brainUrl) : resolved;
      if (runtime === null)
        return root.kind === 'folder' ? 'not-bound' : waitingHandoff(brainUrl, handoff);
      if (runtime.folder !== root.folder || !ownsRuntime(runtime)) return 'queued';
      runtime.commandEpoch += 1;
      runtime.removals.delete(handoff.relPath);
      if (!hostAnswers(runtime)) return queuedHandoff(runtime, handoff);
      return await deliverHandoff(runtime, root, handoff);
    },
    async removeLinks(brainUrl, removal, root): Promise<UploadHandoffDelivery> {
      const resolved = windowRuntime(brainUrl, root);
      const runtime = resolved === 'switching' ? await folderRuntime(brainUrl) : resolved;
      if (runtime === null) {
        if (root === 'staging') dropHeldStagedFile(brainUrl, removal);
        return 'not-bound';
      }
      runtime.commandEpoch += 1;
      deps.handoffs.dropFile(brainUrl, rootOf(runtime), removal.relPath);
      runtime.removals.set(removal.relPath, removal);
      if (!hostAnswers(runtime)) return 'queued';
      return await deliverRemoval(runtime, removal);
    },
    leaseLinks(brainUrl, lease): void {
      const holdLease = (runtime: BindingRuntime | null | undefined) => {
        if (runtime === null || runtime === undefined) return;
        runtime.commandEpoch += 1;
        runtime.leases.set(leaseKey(lease), lease);
        if (hostAnswers(runtime)) void deliverLease(runtime, 'lease-links', lease);
      };
      holdLease(stagingRuntimes.get(brainUrl));
      const bound = boundRuntime(brainUrl);
      if (bound === 'switching') void folderRuntime(brainUrl).then(holdLease);
      else holdLease(bound);
    },
    releaseLinks(brainUrl, lease): void {
      for (const runtime of [runtimes.get(brainUrl), stagingRuntimes.get(brainUrl)]) {
        if (runtime === undefined || !runtime.leases.delete(leaseKey(lease))) continue;
        runtime.commandEpoch += 1;
        if (hostAnswers(runtime)) void deliverLease(runtime, 'release-links', lease);
        if (runtime.leases.size === 0) void confirmDrained(runtime);
      }
    },
    async reconcile(brainUrl: string): Promise<void> {
      const runtime = runtimes.get(brainUrl);
      if (runtime === undefined || !hostAnswers(runtime)) return;
      await reconcileRuntime(runtime);
    },
    async rescan(brainUrl: string): Promise<boolean> {
      const runtime = runtimes.get(brainUrl);
      if (runtime === undefined || !hostAnswers(runtime)) return false;
      const outcome = await sendCommand(runtime, { kind: 'rescan' });
      if (!outcome.ok)
        deps.logger.warn(
          { projectUrl: brainUrl, reason: outcome.reason, message: outcome.message },
          'cloud folder could not rescan on request',
        );
      return outcome.ok;
    },
    ...reviewCommands,
    safetyStatus: (brainUrl) => sendSafetyCommand(brainUrl, { kind: 'safety-status' }),
    reconnectRoot: (brainUrl, expect) =>
      sendSafetyCommand(brainUrl, expectedCommand('reconnect-root', expect)),
    confirmRootReplacement: (brainUrl, expect) =>
      sendSafetyCommand(brainUrl, expectedCommand('confirm-root-replacement', expect)),
    reenableFolder: (brainUrl, expect) =>
      sendSafetyCommand(brainUrl, expectedCommand('reenable-binding', expect)),
    retiredFolders,
    gitCoverage,
    confirmGitCoverage,
    branchProposal,
    onDaemonEvent(listener: DaemonEventTap): () => void {
      daemonEventTaps.add(listener);
      for (const runtime of [...runtimes.values(), ...stagingRuntimes.values()]) {
        if (!ownsRuntime(runtime)) continue;
        for (const handoff of heldHandoffs(runtime))
          deliverDaemonEvent(
            listener,
            runtime.projectUrl,
            runtime.kind,
            pendingHandoffEvent(handoff),
          );
      }
      return () => {
        daemonEventTaps.delete(listener);
      };
    },
    stopAll,
    dispose(): void {
      requests.dispose();
      startRequests.clear();
      for (const runtime of [...runtimes.values(), ...stagingRuntimes.values()]) {
        cancelCredentialResume(runtime);
        sendHost(runtime, { kind: 'retry-wait-ended' });
      }
      unsubscribeAuth();
      unsubscribeNetworkUp();
      listeners.clear();
      daemonEventTaps.clear();
    },
  };
}
