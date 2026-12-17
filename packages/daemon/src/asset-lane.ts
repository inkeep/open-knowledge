import { createHash, type Hash, randomUUID } from 'node:crypto';
import { openAsBlob } from 'node:fs';
import {
  chmod as nodeChmod,
  link as nodeLink,
  lstat as nodeLstat,
  mkdir as nodeMkdir,
  open as nodeOpen,
  readdir as nodeReaddir,
  rename as nodeRename,
  unlink as nodeUnlink,
} from 'node:fs/promises';
import { dirname, join, relative, sep } from 'node:path';
import {
  ASSET_CLASS_PROBE_BYTES,
  cloudAssetClassFor,
  cloudUploadContentType,
} from '@inkeep/openknowledge-core/asset-type';
import type { CloudCopyCheck } from '@inkeep/openknowledge-core/desktop-bridge';
import {
  createMachineTransitionLog,
  type MachineTransitionLog,
} from '@inkeep/openknowledge-core/machine-transition-log';
import {
  atomicTempPath,
  statMtimeMs,
  sweepStaleAtomicTemps,
} from '@inkeep/openknowledge-core/server';
import {
  CLOUD_UPLOAD_LIMITS,
  cloudUploadHoldSeconds,
  parseUploadEtag,
  sameUploadDigest,
  type UploadDigest,
  type UploadDiscardCause,
  type UploadLimits,
  type UploadListingState,
  type UploadPartRange,
  uploadDigestOf,
  uploadPartRange,
} from '@inkeep/openknowledge-core/uploads';
import { formatDecimalByteSize } from '@inkeep/openknowledge-core/utils/file-size';
import { withSpan } from '@inkeep/openknowledge-server/telemetry';
import type { AssetCustody } from './asset-custody.ts';
import type {
  AdvertisedUploadLimits,
  AssetDeleteOutcome,
  AssetFetchOutcome,
  AssetHttp,
  AssetRenameOutcome,
  PublishUploadGroup,
  UploadCallOptions,
  UploadCompleteOutcome,
  UploadCreateOutcome,
  UploadEnded,
  UploadEnding,
  UploadGroupMember,
  UploadGroupMemberOutcome,
  UploadPartOutcome,
  UploadStatusOutcome,
} from './asset-http.ts';
import { AssetLinkFixer } from './asset-link-fix.ts';
import {
  type AssetDrainMark,
  type AssetHold,
  type AssetId,
  type AssetNoticeReason,
  type AssetRecord,
  type AssetSettlement,
  type AssetUploadRow,
  type CloudEtag,
  carriedMode,
  cloudEquivalent,
  cloudNameFolds,
  cloudSpelledAs,
  cloudSpelling,
  conflictSiblingName,
  DEFAULT_CHURN_ATTEMPTS,
  executableBitOf,
  fullCaseFold,
  type HeldStuckFacts,
  type HoldReason,
  type HoldSubject,
  heldStuckFacts,
  isLeafFullCaseVariant,
  type ListedUpload,
  type LocalCopy,
  movedInCloud,
  type PathAdmission,
  type PathFold,
  parkedOriginOf,
  pathFold,
  type RelPath,
  type RoutedAdmission,
  recordFingerprint,
  renameFingerprint,
  type Sha256Hex,
  type StatHints,
  type SyncMode,
  sameStatHints,
  settledEtag,
  sha256Bytes,
  splitRelPath,
  startedByAnother,
  type UploadEndMode,
  type UploadServerPlan,
} from './asset-model.ts';
import {
  type AssetAction,
  type AssetObservation,
  type AssetPlan,
  type AssetPlanInput,
  assetNoticeKey,
  cloudBytesSame,
  type DeletionNames,
  type DiskState,
  type MaterializeContext,
  type Occupant,
  planAssetTick,
  type TickBudget,
  type UploadKnowledge,
  type UploadLegView,
  type UploadView,
} from './asset-plan.ts';
import { observeSettling, type SettlingState } from './asset-stability.ts';
import { ensureDirectoryInRoot } from './binding-safety/root-directory.ts';
import {
  crossWith,
  type EffectGate,
  isSafetyRefusal,
  type SafetyEffectKind,
  type SafetyPermit,
  SafetyRefusedError,
  type SafetyScope,
} from './binding-safety/safety-model.ts';
import { mapWithConcurrency } from './concurrency.ts';
import type { HeldDownload } from './disk-full-hold.ts';
import { isErrno } from './errno.ts';
import {
  type DaemonEvent,
  OUTSTANDING_UPLOAD_STATUS,
  type UploadFileStatus,
  type UploadPauseCause,
} from './events.ts';
import {
  AssetAdmissionRefused,
  classifyFailure,
  failureErrnoCode,
  folderWideFailure,
} from './failure-classes.ts';
import { type FileId, fileIdOf } from './file-id.ts';
import { resolveWriteTargetWithinFolder, WriteEscapeError } from './folder-escape.ts';
import { nameRouter } from './lane.ts';
import { createDaemonLogger, type DaemonLogger } from './logger.ts';
import { type PublishTempEntry, sweepPublishTemps } from './publish-temp-sweep.ts';
import type { StableFileDigest } from './stable-file-digest.ts';
import type { StagingCopies } from './staging-copies.ts';
import { DEFAULT_RETRY_BACKOFF_MS, jitterBackoff } from './stuck-registry.ts';
import {
  countAssetDiverged,
  countAssetDrained,
  countAssetDrainFailed,
  countAssetEchoHits,
  countAssetEvent,
  countAssetRefused,
  countAssetRenamed,
  countAssetStaged,
  countAssetTrashedBytes,
  countAssetUploaded,
  countFailureNotice,
  countOwedEnd,
  countOwnerHold,
  countUploadState,
  type DrainTrigger,
  recordStagedFiles,
  recordUploadNudge,
  type UploadNudgeOutcome,
} from './telemetry.ts';
import type { Trash } from './trash.ts';
import {
  stepUploadLeg,
  UPLOAD_LEG_OPEN,
  UPLOAD_LEG_TRANSITIONS,
  type UploadLegEvent,
  type UploadLegEventKind,
  type UploadLegRefusal,
  type UploadLegState,
  type UploadLegStateKind,
  type UploadLegStep,
  uploadLegAt,
  uploadLegOwesResumedNotice,
  uploadLegRoomFoundBy,
  uploadLegRung,
  uploadLegThrottled,
  uploadLegThrottleOver,
} from './upload-leg-machine.ts';
import { HOST_NAME_RULES, type HostNameRules } from './windows-names.ts';

export type DiskProbe =
  | { readonly kind: 'file'; readonly hints: StatHints; readonly mode: number }
  | { readonly kind: 'absent' }
  | { readonly kind: 'symlink' }
  | { readonly kind: 'other' };

export interface AssetLaneFs {
  lstat(absPath: string): Promise<DiskProbe>;
  rename(from: string, to: string): Promise<void>;
  readRange(
    absPath: string,
    start: number,
    length: number,
    assertAdmitted?: () => void,
  ): Promise<Uint8Array<ArrayBuffer>>;
  mkdir(absDir: string): Promise<void>;
  link(existingPath: string, newPath: string): Promise<void>;
  unlink(path: string): Promise<void>;
  reserve(absPath: string): Promise<void>;
  writeChunks(
    absPath: string,
    chunks: AsyncIterable<Uint8Array>,
    mode: number,
    created?: (ino: FileId) => void,
  ): Promise<void>;
  createChunks?(
    absPath: string,
    chunks: AsyncIterable<Uint8Array>,
    mode: number,
    created?: (ino: FileId) => void,
  ): Promise<void>;
  chmod(absPath: string, mode: number): Promise<void>;
  list(folder: string): Promise<readonly PublishTempEntry[]>;
  entries(absDir: string): Promise<readonly string[] | null>;
}

async function createChunksInExistingFolder(
  absPath: string,
  chunks: AsyncIterable<Uint8Array>,
  mode: number,
  created?: (ino: FileId) => void,
): Promise<void> {
  const file = await nodeOpen(absPath, 'wx', mode);
  try {
    created?.(fileIdOf(await file.stat({ bigint: true })));
    await file.writeFile(chunks);
  } finally {
    await file.close();
  }
}

export const defaultAssetLaneFs: AssetLaneFs = {
  async lstat(absPath) {
    try {
      const st = await nodeLstat(absPath, { bigint: true });
      if (st.isSymbolicLink()) return { kind: 'symlink' };
      if (!st.isFile()) return { kind: 'other' };
      return {
        kind: 'file',
        hints: { ino: fileIdOf(st), size: Number(st.size), mtimeMs: statMtimeMs(st) },
        mode: Number(st.mode) & 0o7777,
      };
    } catch (err) {
      if (isErrno(err, 'ENOENT') || isErrno(err, 'ENOTDIR')) return { kind: 'absent' };
      throw err;
    }
  },
  async readRange(absPath, start, length, assertAdmitted) {
    const file = await openAsBlob(absPath);
    assertAdmitted?.();
    return new Uint8Array(await file.slice(start, start + length).arrayBuffer());
  },
  mkdir: (absDir) => nodeMkdir(absDir, { recursive: true }).then(() => undefined),
  rename: (from, to) => nodeRename(from, to),
  link: (existingPath, newPath) => nodeLink(existingPath, newPath),
  unlink: (path) => nodeUnlink(path),
  async reserve(absPath) {
    const handle = await nodeOpen(absPath, 'wx');
    try {
      await handle.close();
    } catch (err) {
      await nodeUnlink(absPath).catch(() => undefined);
      throw err;
    }
  },
  async writeChunks(absPath, chunks, mode, created) {
    await nodeMkdir(dirname(absPath), { recursive: true });
    await createChunksInExistingFolder(absPath, chunks, mode, created);
  },
  createChunks: createChunksInExistingFolder,
  chmod: (absPath, mode) => nodeChmod(absPath, mode),
  list: (folder) => nodeReaddir(folder, { recursive: true, withFileTypes: true }),
  async entries(absDir) {
    try {
      return await nodeReaddir(absDir);
    } catch (err) {
      if (isErrno(err, 'ENOENT') || isErrno(err, 'ENOTDIR')) return null;
      throw err;
    }
  },
};

type Placement = 'placed' | 'taken';

type ListedSpelling =
  | { readonly kind: 'unlisted' }
  | { readonly kind: 'ambiguous' }
  | { readonly kind: 'listed'; readonly listed: string; readonly requested: string };

const NEW_FILE_MODE = 0o644;

const OWNER_ONLY_MODE = 0o600;

const HARD_LINK_UNSUPPORTED = ['ENOTSUP', 'EPERM', 'EISDIR'] as const;

export interface AssetSurface {
  project(holds: readonly AssetHold[], limits: UploadLimits): void;
}

export interface AssetLaneHealth {
  diskFull(): boolean;
  reportFolderWide(err: Error, held: HeldDownload | null): void;
}

export interface TransferWidths {
  readonly fetch: number;
  readonly upload: number;
  readonly path: number;
}

interface UploadGroup {
  readonly members: Promise<UploadGroupMember | null>[];
  bytes: number;
  foreground?: boolean;
}

type AssetLaneUploadStatus = UploadFileStatus | { readonly kind: 'uploading' };

type AssetLaneEvent =
  | Exclude<DaemonEvent, { kind: 'upload-status' }>
  | (Omit<Extract<DaemonEvent, { kind: 'upload-status' }>, 'status'> & {
      readonly status: AssetLaneUploadStatus;
    });

export interface AssetLaneConfig {
  readonly workspaceId: string;
  readonly boundFolder: string;
  readonly mode?: SyncMode;
  readonly actor: string;
  readonly custody: AssetCustody;
  readonly staging: Pick<StagingCopies, 'begin' | 'created' | 'end'>;
  readonly http: AssetHttp;
  readonly publishGroup?: PublishUploadGroup;
  readonly trash: Pick<Trash, 'recover'>;
  readonly docClaimed: () => ReadonlySet<PathFold>;
  readonly notice: (reason: AssetNoticeReason, relPath: RelPath, detail: string | null) => void;
  readonly surface: AssetSurface;
  readonly schedule: (fn: () => Promise<void>) => Promise<void>;
  readonly emit: (event: AssetLaneEvent) => void;
  readonly health: AssetLaneHealth;
  readonly logger?: DaemonLogger;
  readonly fs?: AssetLaneFs;
  readonly now?: () => number;
  readonly stabilityMs?: number;
  readonly pairWindowMs?: number;
  readonly budget?: TickBudget;
  readonly widths?: TransferWidths;
  readonly backoffMs?: readonly number[];
  readonly random?: () => number;
  readonly limits?: UploadLimits;
  readonly newIdempotencyKey?: () => string;
  readonly drainHaltAfter?: DrainStep;
  readonly routesToAssets?: (relPath: RelPath, admission: RoutedAdmission) => boolean;
  readonly mayRouteToAssets?: (relPath: RelPath, admission: RoutedAdmission) => boolean;
  readonly assetAdmission: (relPath: RelPath) => PathAdmission;
  readonly principal?: () => string | null;
  readonly reachCloud: () => Promise<boolean>;
  readonly requestListing: () => void;
  readonly listingRefreshIntervalMs: () => number;
  readonly safety?: EffectGate;
  readonly ownDirectory?: (absDir: string) => void;
  readonly ownReservation?: (absPath: string) => (() => void) | undefined;
  readonly hostNames?: HostNameRules;
  readonly churn?: ChurnWindows;
}

export interface ChurnWindows {
  readonly firstWaitMs: number;
  readonly attempts: number;
  readonly quietMs: number;
}

export interface EndedUploads {
  readonly ended: number;
  readonly unreachable: number;
  readonly refused: number;
  readonly owed: number;
}

export const DRAIN_STEPS = ['forget', 'unlink'] as const;
export type DrainStep = (typeof DRAIN_STEPS)[number];

const DEFAULT_STABILITY_MS = 150;
const SETTLING_WINDOWS_PER_ATTEMPT = 8;
const DEFAULT_CHURN_WINDOWS: ChurnWindows = {
  firstWaitMs: 2_000,
  attempts: DEFAULT_CHURN_ATTEMPTS,
  quietMs: 60_000,
};
const DEFAULT_PAIR_WINDOW_MS = 2_000;
const MIB = 1024 * 1024;
const DEFAULT_TICK_BUDGET: TickBudget = {
  downloads: { count: 32, bytes: 128 * MIB },
  uploads: { count: 8, bytes: 64 * MIB },
  digests: { count: 64, bytes: 256 * MIB },
};
const DEFAULT_TRANSFER_WIDTHS: TransferWidths = { fetch: 8, upload: 6, path: 4 };
const DIGEST_ROUNDS = 2;
const VERIFY_ROUNDS = 2;
const DIGEST_CHUNK_BYTES = 4 * MIB;
const GROUP_PAYLOAD_SHARE = 0.75;
const MAX_DIGEST_MISMATCH_RETRIES = 1;
const OBSERVE_WIDTH = 16;
const LINK_RECORD_IDLE_MS = 30 * 24 * 60 * 60 * 1000;
const STORAGE_QUOTA_REPROBE_MS = 15 * 60_000;

export const ASSET_OP_OUTCOMES = [
  'applied',
  'skipped',
  'refused',
  'transient',
  'launched',
  'capped',
  'failed',
] as const;
export type AssetOpOutcome = (typeof ASSET_OP_OUTCOMES)[number];

type Pool = keyof TransferWidths;

interface LaunchOptions<R> {
  readonly abandon?: (result: R) => Promise<void>;
  readonly cancellable?: boolean;
  readonly withdraw?: () => void;
}

interface UploadGating {
  readonly effect: SafetyEffectKind | null;
  readonly cancellable: boolean;
}

const READ_ONLY_STEP: UploadGating = { effect: null, cancellable: true };

interface Identity {
  readonly assetId: AssetId | null;
  readonly folds: readonly PathFold[];
}

interface Backoff {
  readonly untilMs: number;
  readonly rung: number;
}

interface PathBackoff extends Backoff {
  readonly unreachable: boolean;
}

type Changed = { readonly kind: 'changed' };

type StagedFetch =
  | {
      readonly kind: 'staged';
      readonly staging: string;
      readonly fetched: AssetFetchOutcome;
      readonly landing: SafetyPermit | undefined;
    }
  | { readonly kind: 'name-refused'; readonly error: unknown };

type Damaged = { readonly kind: 'damaged' };

type StaleFetched = {
  readonly kind: 'stale';
  readonly currentEtag: CloudEtag;
  readonly staged: StagedFetch | null;
};

type CreateResult =
  | Changed
  | Damaged
  | Exclude<UploadGroupMemberOutcome, { kind: 'stale' }>
  | StaleFetched
  | { readonly kind: 'superseded-ended'; readonly uploadId: string };

type CreateUpload = (
  ...args: Parameters<AssetHttp['createUpload']>
) => Promise<UploadGroupMemberOutcome>;

type UploaderRefusal = 'not-uploader' | 'principal-mismatch';

type RecordedHead = Changed | Damaged | { readonly kind: 'recorded'; readonly head: Uint8Array };

type PartRead =
  | Changed
  | Damaged
  | {
      readonly kind: 'read';
      readonly bytes: Uint8Array<ArrayBuffer>;
      readonly sha256: Sha256Hex;
    };

type PartResult =
  | Changed
  | Damaged
  | { readonly kind: 'sent'; readonly sha256: Sha256Hex; readonly outcome: UploadPartOutcome };

type CompleteResult =
  | Changed
  | StaleFetched
  | {
      readonly kind: 'answered';
      readonly expected: UploadDigest | null;
      readonly outcome: Exclude<UploadCompleteOutcome, { kind: 'stale' }>;
    };

type Threw = { readonly kind: 'threw'; readonly err: unknown };

type AttemptEnd =
  | { readonly outcome: Exclude<CreateResult['kind'], 'transient'> }
  | { readonly outcome: 'transient'; readonly unreachable: boolean }
  | { readonly outcome: 'withdrawn' }
  | { readonly outcome: 'threw'; readonly error: string; readonly code: string };

const CREATE_ANSWERS_NUDGE: Readonly<Record<CreateResult['kind'], boolean>> = {
  changed: true,
  damaged: true,
  unverified: true,
  created: true,
  deduped: true,
  published: true,
  stale: true,
  'record-gone': true,
  'key-reused': false,
  'not-attempted': false,
  'too-large': true,
  unsupported: true,
  'name-refused': true,
  'invalid-snapshot': true,
  'reserved-path': true,
  'name-taken': false,
  'name-clash': true,
  'not-uploader': true,
  'principal-mismatch': true,
  'lost-access': true,
  'superseded-ended': false,
  throttled: false,
  'storage-full': false,
  'over-quota': true,
  'storage-limit': true,
  transient: false,
  unserved: false,
};

type CloudRemovalHoldReason = Extract<
  HoldReason,
  'cloud-removed-by-member' | 'cloud-folder-deleted'
>;

type UploadEndingReaction =
  | { readonly kind: 'recreate' | 'hold-unsupported' | 'forget' }
  | { readonly kind: 'hold-removed'; readonly reason: CloudRemovalHoldReason };

const RECREATE: UploadEndingReaction = { kind: 'recreate' };

const DISCARDED_BY_UPLOADER: UploadEnded = {
  kind: 'ended',
  reason: 'discarded',
  discardCause: 'uploader_discard',
};
const FORGET: UploadEndingReaction = { kind: 'forget' };

const UPLOAD_ENDING_REACTIONS: Readonly<
  Record<Exclude<UploadEnding, 'discarded'>, UploadEndingReaction>
> = {
  unknown: RECREATE,
  expired: RECREATE,
  abandoned: RECREATE,
  failed: { kind: 'hold-unsupported' },
};

const REMOVED_BY_MEMBER: UploadEndingReaction = {
  kind: 'hold-removed',
  reason: 'cloud-removed-by-member',
};

const DISCARD_CAUSE_REACTIONS: Readonly<Record<UploadDiscardCause, UploadEndingReaction>> = {
  uploader_discard: FORGET,
  member_delete: REMOVED_BY_MEMBER,
  folder_delete: { kind: 'hold-removed', reason: 'cloud-folder-deleted' },
  upload_refused: RECREATE,
  replace_target_gone: REMOVED_BY_MEMBER,
  folder_sync_release: RECREATE,
  skill_scope_lost: RECREATE,
};

function endingReaction(ended: UploadEnded, removedByUploader: boolean): UploadEndingReaction {
  if (ended.reason !== 'discarded') return UPLOAD_ENDING_REACTIONS[ended.reason];
  return DISCARD_CAUSE_REACTIONS[
    ended.discardCause ?? (removedByUploader ? 'uploader_discard' : 'member_delete')
  ];
}

interface UploadProgress {
  knowledge: UploadKnowledge;
  readonly sending: Set<number>;
  busy: boolean;
  uploaderRefused: boolean;
}

interface PartialDigest {
  readonly hints: StatHints;
  readonly hash: Hash;
  offset: number;
}

interface Churn {
  attempts: number;
  waitUntilMs: number;
  held: boolean;
  hints: StatHints | null;
  changedAtMs: number;
}

type DivergeCommit = Extract<AssetAction, { kind: 'diverge' }>;

type UploadAction = Extract<
  AssetAction,
  {
    kind:
      | 'upload-create'
      | 'upload-status'
      | 'upload-part'
      | 'upload-complete'
      | 'upload-discard'
      | 'upload-drop'
      | 'upload-exclude';
  }
>;

const SETTLING: UploadFileStatus = { kind: 'settling' };
const UPLOADING: AssetLaneUploadStatus = { kind: 'uploading' };
const WAITING_FOR_CONNECTION: UploadFileStatus = { kind: 'waiting-for-connection' };
const UNVERIFIED: UploadFileStatus = { kind: 'leg-paused', cause: 'unverified' };
const PENDING_DELETE: UploadFileStatus = { kind: 'pending-delete' };
const RETRYING: UploadFileStatus = { kind: 'retrying' };

const LEG_PAUSE_CAUSES: Readonly<
  Record<Extract<UploadLegView, { kind: 'closed' }>['cause'], UploadPauseCause>
> = {
  throttled: 'rate-limited',
  'storage-full': 'storage-full',
  unserved: 'cloud-outdated',
};

export function toUploadFileStatus(status: AssetLaneUploadStatus): UploadFileStatus {
  return status.kind === 'uploading' ? { kind: 'settling' } : status;
}

function statusKey(status: AssetLaneUploadStatus): string {
  switch (status.kind) {
    case 'leg-paused':
      return `${status.kind}:${status.cause}`;
    case 'held':
      return `${status.kind}:${status.reason}:${status.cloudCopyKept === true ? 'kept' : ''}`;
    case 'pending-rename':
      return `${status.kind}:${status.from}`;
    case 'settling':
    case 'uploading':
    case 'waiting-for-connection':
    case 'pending-delete':
    case 'retrying':
    case 'gone':
      return status.kind;
  }
}

const AWAITS_RETRY: Readonly<Record<AssetLaneUploadStatus['kind'], boolean>> = {
  settling: false,
  uploading: false,
  'waiting-for-connection': true,
  'pending-rename': false,
  'pending-delete': false,
  retrying: true,
  'leg-paused': true,
  held: true,
  gone: false,
};

function awaitsRetry(status: AssetLaneUploadStatus | undefined): boolean {
  return status !== undefined && AWAITS_RETRY[status.kind];
}

function isPendingFileOperation(status: AssetLaneUploadStatus | undefined): boolean {
  return status?.kind === 'pending-rename' || status?.kind === 'pending-delete';
}

const AWAITS_CLOUD: Readonly<Record<AssetLaneUploadStatus['kind'], boolean>> = {
  settling: false,
  uploading: false,
  'waiting-for-connection': true,
  'pending-rename': false,
  'pending-delete': false,
  retrying: true,
  'leg-paused': true,
  held: false,
  gone: false,
};

interface ReportedFile {
  readonly relPath: RelPath;
  readonly status: AssetLaneUploadStatus;
  readonly pendingAssetId?: AssetId;
}

export interface UploadNudge {
  readonly relPath: RelPath;
  readonly sha256: Sha256Hex;
  readonly hints: StatHints;
}

interface PendingNudge extends UploadNudge {
  readonly receivedAtMs: number;
  createSent: boolean;
}

type OfflineState =
  | { readonly kind: 'pending'; readonly hints: StatHints; readonly settledHere: boolean }
  | { readonly kind: 'absent' | 'settled' | 'unobserved' };

interface PlanNames {
  readonly docClaimed: ReadonlySet<PathFold>;
  readonly caseRenames: ReadonlyMap<PathFold, AssetId>;
  readonly diskSpellings: ReadonlyMap<PathFold, RelPath>;
  readonly settledAliases: ReadonlyMap<AssetId, RelPath>;
  readonly renameRecovered: ReadonlySet<AssetId>;
}

interface Manifest {
  readonly records: readonly AssetRecord[];
  readonly byId: ReadonlyMap<AssetId, AssetRecord>;
  readonly uploads: ReadonlyMap<PathFold, UploadListingState>;
  readonly documents: ReadonlySet<PathFold>;
  readonly names: ReadonlySet<string>;
  readonly listedAtEpoch: number;
}

type ListingRead = readonly [
  records: readonly AssetRecord[],
  readEpoch: number,
  listedUploads?: readonly ListedUpload[],
  otherCloudPaths?: readonly string[],
  cloudDocumentPaths?: readonly string[],
];

function manifestOf(
  records: readonly AssetRecord[],
  readEpoch: number,
  listedUploads: readonly ListedUpload[] = [],
  otherCloudPaths: readonly string[] = [],
  cloudDocumentPaths: readonly string[] = [],
): Manifest {
  return {
    records,
    byId: new Map(records.map((record) => [record.assetId, record])),
    uploads: new Map(listedUploads.map((entry) => [pathFold(entry.path), entry.state])),
    documents: new Set(cloudDocumentPaths.map(pathFold)),
    names: cloudNameFolds([
      ...records.map((record) => record.path),
      ...listedUploads.map((entry) => entry.path),
      ...otherCloudPaths,
    ]),
    listedAtEpoch: readEpoch,
  };
}

export function bindingActor(stateDir: string): string {
  return createHash('sha256').update(stateDir).digest('hex').slice(0, 8);
}

const ASSET_STUCK_PREFIX = 'asset:';

export function assetStuckSubject(subject: HoldSubject): string {
  return `${ASSET_STUCK_PREFIX}${subject.kind === 'path' ? subject.fold : subject.assetId}`;
}

export function isAssetStuckSubject(docId: string): boolean {
  return docId.startsWith(ASSET_STUCK_PREFIX);
}

function staleRecord(assetId: AssetId, row: AssetUploadRow, currentEtag: CloudEtag): AssetRecord {
  const digest = parseUploadEtag(currentEtag);
  return {
    assetId,
    path: row.cloudName,
    sha256: digest?.kind === 'sha256' ? (digest.value as Sha256Hex) : null,
    etag: currentEtag,
  };
}

function settledLocalCopy(settled: AssetSettlement): LocalCopy {
  return {
    relPath: settled.relPath,
    state: 'settled',
    sha256: settled.sha256,
    etag: settledEtag(settled),
  };
}

function statFingerprintSha(hints: StatHints): Sha256Hex {
  return sha256Bytes(new TextEncoder().encode(`stat:${hints.ino}:${hints.size}:${hints.mtimeMs}`));
}

function asError(err: unknown): Error {
  return err instanceof Error ? err : new Error(String(err));
}

function isNameRefusal(err: unknown): boolean {
  return err instanceof WriteEscapeError || isErrno(err, 'ENAMETOOLONG');
}

type UnavailableAdmission = Extract<PathAdmission, { readonly kind: 'unavailable' }>;

class AssetAdmissionUnavailable extends Error {
  readonly relPath: RelPath;
  readonly admission: UnavailableAdmission;

  constructor(relPath: RelPath, admission: UnavailableAdmission) {
    super(admission.error.message, { cause: admission.error });
    this.name = 'AssetAdmissionUnavailable';
    this.relPath = relPath;
    this.admission = admission;
  }
}

interface SpellingWait {
  readonly untilMs: number;
  readonly rung: number;
}

interface FoldedListing {
  readonly names: ReadonlySet<string>;
  readonly byFold: ReadonlyMap<PathFold, readonly string[]>;
}

function foldListing(names: readonly string[] | null): FoldedListing | null {
  if (names === null) return null;
  const byFold = new Map<PathFold, string[]>();
  for (const entry of names) {
    const fold = pathFold(entry);
    const forms = byFold.get(fold);
    if (forms === undefined) byFold.set(fold, [entry]);
    else forms.push(entry);
  }
  return { names: new Set(names), byFold };
}

interface FormTwin {
  readonly relPath: RelPath;
  readonly stored: RelPath;
  readonly assetId: AssetId;
  readonly firstSeenMs: number;
}

interface StagedFile {
  readonly relPath: RelPath;
  readonly fold: PathFold;
  readonly admission: RoutedAdmission;
}

interface FailedSubject {
  readonly subject: HoldSubject;
  readonly relPath: RelPath;
  readonly assetId: AssetId | null;
}

function onAsset(assetId: AssetId, relPath: RelPath): FailedSubject {
  return { subject: { kind: 'asset', assetId }, relPath, assetId };
}

function heldDownloadOf(action: AssetAction, boundFolder: string): HeldDownload | null {
  switch (action.kind) {
    case 'materialize':
      return {
        assetId: action.record.assetId,
        dir: dirname(join(boundFolder, action.record.path)),
        bytes: action.record.byteLength,
      };
    case 'redownload':
    case 'diverge':
      return {
        assetId: action.record.assetId,
        dir: dirname(join(boundFolder, action.at)),
        bytes: action.record.byteLength,
      };
    case 'move-local':
    case 'park-local':
    case 'replace':
    case 'rename-remote':
    case 'tombstone-remote':
    case 'trash-local':
    case 'mint':
    case 'upload-create':
    case 'upload-status':
    case 'upload-part':
    case 'upload-complete':
    case 'upload-discard':
    case 'upload-drop':
    case 'upload-exclude':
    case 'settle':
    case 'forget':
    case 'drain':
    case 'open-hold':
    case 'release-hold':
    case 'notice':
      return null;
  }
}

function failedSubject(action: AssetAction): FailedSubject | null {
  switch (action.kind) {
    case 'move-local':
    case 'park-local':
      return onAsset(action.settlement.assetId, action.to);
    case 'materialize':
      return onAsset(action.record.assetId, action.record.path);
    case 'redownload':
    case 'diverge':
    case 'replace':
      return onAsset(action.record.assetId, action.at);
    case 'rename-remote':
      return onAsset(action.record.assetId, action.to);
    case 'tombstone-remote':
      return onAsset(action.record.assetId, action.settlement.relPath);
    case 'trash-local':
      return {
        subject: { kind: 'path', fold: action.settlement.relPathFold },
        relPath: action.settlement.relPath,
        assetId: action.settlement.assetId,
      };
    case 'mint':
      return {
        subject: { kind: 'path', fold: pathFold(action.relPath) },
        relPath: action.relPath,
        assetId: null,
      };
    case 'upload-create':
    case 'upload-status':
    case 'upload-part':
    case 'upload-complete':
    case 'upload-discard':
    case 'upload-drop':
    case 'upload-exclude':
      return {
        subject: { kind: 'path', fold: action.upload.relPathFold },
        relPath: action.upload.relPath,
        assetId: null,
      };
    case 'settle':
    case 'forget':
    case 'drain':
    case 'open-hold':
    case 'release-hold':
    case 'notice':
      return null;
  }
}

const WRITE_REFUSALS: Readonly<Record<string, { readonly clearsWithoutTheUser: boolean }>> = {
  EROFS: { clearsWithoutTheUser: false },
  EBUSY: { clearsWithoutTheUser: true },
  ETXTBSY: { clearsWithoutTheUser: true },
};

function writeRefusalOf(error: Error): { readonly clearsWithoutTheUser: boolean } | null {
  for (const [code, refusal] of Object.entries(WRITE_REFUSALS)) {
    if (isErrno(error, code)) return refusal;
  }
  return null;
}

function isolatedHoldReason(error: Error): HoldReason | null {
  if (isNameRefusal(error)) return 'path-refused';
  const { reason } = classifyFailure(error, 'materialize');
  if (reason === 'permission' || reason === 'path-refused') return reason;
  return writeRefusalOf(error) === null ? null : 'permission';
}

function clearsWithoutTheUser(error: Error): boolean {
  return writeRefusalOf(error)?.clearsWithoutTheUser === true;
}

function busyMark(progress: UploadProgress): () => void {
  progress.busy = true;
  return () => {
    progress.busy = false;
  };
}

function isThrew(result: unknown): result is Threw {
  return (
    typeof result === 'object' &&
    result !== null &&
    (result as { readonly kind?: unknown }).kind === 'threw'
  );
}

type FetchedBytes = Extract<AssetFetchOutcome, { kind: 'received' }>;

function sameUploadLimits(a: UploadLimits, b: UploadLimits): boolean {
  return (
    a.maxSize === b.maxSize &&
    a.singlePartMaxSize === b.singlePartMaxSize &&
    a.partSize === b.partSize &&
    a.maxConcurrentParts === b.maxConcurrentParts
  );
}

function churnHeldFolds(holds: readonly AssetHold[]): ReadonlySet<PathFold> {
  const folds = new Set<PathFold>();
  for (const hold of holds) {
    if (hold.reason === 'changes-too-often' && hold.subject.kind === 'path') {
      folds.add(hold.subject.fold);
    }
  }
  return folds;
}

function keptCopyHolds(holds: readonly AssetHold[]): AssetHold[] {
  return holds.filter((hold) => hold.subject.kind === 'asset' && hold.reason === 'cloud-rejected');
}

function pathHeldFolds(holds: readonly AssetHold[]): ReadonlySet<PathFold> {
  const folds = new Set<PathFold>();
  for (const hold of holds) {
    if (hold.subject.kind === 'path') folds.add(hold.subject.fold);
  }
  return folds;
}

interface SettledView {
  readonly byFold: ReadonlyMap<PathFold, AssetSettlement>;
  readonly ids: ReadonlySet<AssetId>;
  byInode(ino: FileId): readonly AssetSettlement[];
}

function settledView(settlements: readonly AssetSettlement[]): SettledView {
  const byFold = new Map<PathFold, AssetSettlement>();
  const ids = new Set<AssetId>();
  const byIno = new Map<FileId, AssetSettlement[]>();
  for (const settlement of settlements) {
    byFold.set(settlement.relPathFold, settlement);
    ids.add(settlement.assetId);
    if (settlement.hints === null) continue;
    const sharing = byIno.get(settlement.hints.ino);
    if (sharing === undefined) byIno.set(settlement.hints.ino, [settlement]);
    else sharing.push(settlement);
  }
  return { byFold, ids, byInode: (ino) => byIno.get(ino) ?? [] };
}

function sameObservation(a: AssetObservation, b: AssetObservation | undefined): boolean {
  if (b === undefined || a.relPath !== b.relPath) return false;
  if (a.state.kind !== 'present' || b.state.kind !== 'present') return false;
  const [x, y] = [a.state.digest, b.state.digest];
  return (
    sameStatHints(a.state.hints, b.state.hints) &&
    x.kind === 'known' &&
    y.kind === 'known' &&
    x.sha256 === y.sha256
  );
}

function actedOn(
  plan: AssetPlan,
  unverified: ReadonlyMap<PathFold, AssetObservation>,
): Set<PathFold> {
  const acted = new Set<PathFold>();
  const visit = (value: unknown): void => {
    if (typeof value === 'string') {
      const fold = pathFold(value as RelPath);
      if (unverified.has(fold)) acted.add(fold);
    } else if (Array.isArray(value)) {
      for (const item of value) visit(item);
    } else if (typeof value === 'object' && value !== null) {
      for (const item of Object.values(value)) visit(item);
    }
  };
  for (const step of plan.steps) visit(step.action);
  for (const relPath of plan.wantDigest) visit(relPath);
  return acted;
}

function assertNeverFetchMiss(fetched: never): never {
  throw new TypeError(`unhandled fetch outcome: ${JSON.stringify(fetched)}`);
}

function assertNeverRenameOutcome(outcome: never): never {
  throw new TypeError(`unhandled rename outcome: ${JSON.stringify(outcome)}`);
}

function assertNeverUploadOutcome(outcome: never): never {
  throw new TypeError(`unhandled upload outcome: ${JSON.stringify(outcome)}`);
}

export type LimitsAnswer = 'answered' | 'unanswered';

export class AssetLane {
  readonly #ws: string;
  readonly #boundFolder: string;
  readonly #mode: SyncMode;
  readonly #hostNames: HostNameRules;
  readonly #actor: string;
  readonly #custody: AssetCustody;
  readonly #staging: AssetLaneConfig['staging'];
  readonly #http: AssetHttp;
  readonly #publishGroup: AssetLaneConfig['publishGroup'];
  #publishingGroup = false;
  readonly #trash: Pick<Trash, 'recover'>;
  readonly #docClaimed: () => ReadonlySet<PathFold>;
  readonly #notice: AssetLaneConfig['notice'];
  readonly #surface: AssetSurface;
  readonly #schedule: AssetLaneConfig['schedule'];
  readonly #emit: AssetLaneConfig['emit'];
  readonly #health: AssetLaneHealth;
  readonly #log: DaemonLogger;
  readonly #fs: AssetLaneFs;
  readonly #now: () => number;
  readonly #stabilityMs: number;
  readonly #churnWindows: ChurnWindows;
  readonly #churn = new Map<PathFold, Churn>();
  #churnHeld: ReadonlySet<PathFold> = new Set();
  #pathHeld: ReadonlySet<PathFold> = new Set();
  readonly #unsettledSince = new Map<PathFold, number>();
  readonly #pairWindowMs: number;
  readonly #budget: TickBudget;
  readonly #widths: TransferWidths;
  readonly #ladder: readonly number[];
  readonly #random: () => number;
  #limits: UploadLimits;
  #limitsRequest = 0;
  readonly #newKey: () => string;
  readonly #links: AssetLinkFixer;
  readonly #unresolvedLinkFolds: ReadonlySet<PathFold>;
  readonly #drainHaltAfter: DrainStep | null;
  readonly #routesToAssets: (relPath: RelPath, admission: RoutedAdmission) => boolean;
  readonly #mayRouteToAssets: (relPath: RelPath, admission: RoutedAdmission) => boolean;
  readonly #readAssetAdmission: (relPath: RelPath) => PathAdmission;
  readonly #spellingFailures = new Map<PathFold, string>();
  readonly #spellingWaits = new Map<PathFold, SpellingWait>();
  #holdsChanged = false;
  readonly #principal: () => string | null;
  readonly #reachCloud: () => Promise<boolean>;
  readonly #requestListing: () => void;
  readonly #listingRefreshIntervalMs: () => number;
  readonly #listingRefreshClock: () => number;
  #lastUnreachableAtMs = Number.NEGATIVE_INFINITY;
  readonly #superseded = new Map<PathFold, string>();
  #mismatchedUnder: string | null = null;
  #parked = false;
  #drainHalted = false;
  #reportedDrained: boolean | null = null;
  #swept = false;
  readonly #failedDrains = new Set<PathFold>();

  readonly #dirty = new Map<PathFold, RelPath>();
  readonly #strayStaging = new Set<string>();
  readonly #touched = new Set<PathFold>();
  #fullScope = false;
  readonly #watching = new Map<PathFold, RelPath>();
  readonly #waits = new Map<PathFold, AssetObservation>();
  readonly #formTwins = new Map<PathFold, FormTwin>();
  readonly #settling = new Map<PathFold, SettlingState>();
  readonly #absentSince = new Map<PathFold, number>();
  readonly #abandonedOperations = new Map<
    PathFold,
    { readonly assetId: AssetId; readonly settled: AssetSettlement | null }
  >();
  readonly #digests = new Map<
    PathFold,
    { readonly hints: StatHints; readonly sha256: Sha256Hex }
  >();
  readonly #partials = new Map<PathFold, PartialDigest>();
  readonly #progress = new Map<PathFold, UploadProgress>();
  readonly #mismatches = new Map<AssetId, number>();
  #uploadRows = new Map<PathFold, AssetUploadRow>();
  readonly #removedUploads = new Map<PathFold, string>();
  readonly #goneUploads = new Map<PathFold, string>();
  #lineage = new Map<PathFold, readonly StatHints[]>();
  readonly #lineageSeen = new Set<PathFold>();

  readonly #busyIds = new Set<AssetId>();
  readonly #busyFolds = new Set<PathFold>();
  readonly #seenAbsent = new Map<PathFold, string | null>();
  readonly #inFlight = new Set<Promise<void>>();
  readonly #pools: Record<Pool, number> = { fetch: 0, upload: 0, path: 0 };
  readonly #abort = new AbortController();
  readonly #safety: EffectGate | undefined;
  readonly #ownDirectory: ((absDir: string) => void) | undefined;
  readonly #ownReservation: AssetLaneConfig['ownReservation'];
  #holdAbort = new AbortController();

  #leg: UploadLegState = UPLOAD_LEG_OPEN;
  readonly #legLog: MachineTransitionLog<UploadLegStateKind, UploadLegEventKind, UploadLegRefusal>;
  #uploadsDeferred = false;
  readonly #overQuota = new Set<PathFold>();
  readonly #pathBackoff = new Map<PathFold, PathBackoff>();
  readonly #assetBackoff = new Map<AssetId, Backoff>();
  readonly #owedEndRetryAt = new Map<string, number>();
  readonly #renameHeld = new Map<PathFold, AssetId>();
  readonly #writeRefusals = new Map<string, number>();
  readonly #raisedNotices = new Set<string>();
  readonly #pendingRestoreNotices = new Map<AssetId, DeletionNames>();
  readonly #reported = new Map<PathFold, ReportedFile>();
  readonly #inherited = new Map<PathFold, RelPath>();
  readonly #nudged = new Map<PathFold, PendingNudge>();
  #offline = false;

  #manifest: Manifest | null = null;
  #cloudEpoch = 0;
  readonly #cloudTouchedAtEpoch = new Map<AssetId, number>();
  #kickTimer: ReturnType<typeof setTimeout> | null = null;
  #kickAtMs = Number.POSITIVE_INFINITY;
  readonly #wakeAtMs: number[] = [];
  #wantsTick = false;
  #fetchesPausedUntilMs = 0;
  #stopped = false;
  #resumeOwed = false;

  constructor(config: AssetLaneConfig) {
    this.#ws = config.workspaceId;
    this.#boundFolder = config.boundFolder;
    this.#mode = config.mode ?? 'two-way';
    this.#hostNames = config.hostNames ?? HOST_NAME_RULES;
    this.#actor = config.actor;
    this.#custody = config.custody;
    this.#staging = config.staging;
    this.#http = config.http;
    this.#publishGroup = config.publishGroup;
    this.#trash = config.trash;
    this.#docClaimed = config.docClaimed;
    this.#notice = config.notice;
    this.#surface = config.surface;
    this.#schedule = config.schedule;
    this.#emit = config.emit;
    this.#health = config.health;
    this.#log = config.logger ?? createDaemonLogger('asset-lane');
    const unresolved = this.#custody.unresolvedLinks(this.#ws);
    this.#unresolvedLinkFolds = new Set(
      unresolved.flatMap((link) => [link.localFold, link.relPathFold]),
    );
    if (unresolved.length > 0) {
      this.#log.warn(
        { event: 'asset.link-record.unresolved', count: unresolved.length },
        'Some attachment links could not be matched to a page after upgrade. Contact support to review the unresolved asset_link records before discarding these uploads.',
      );
    }
    this.#legLog = createMachineTransitionLog({
      machine: 'folder-sync.upload-leg',
      transitions: UPLOAD_LEG_TRANSITIONS,
      logger: this.#log,
    });
    this.#fs = config.fs ?? defaultAssetLaneFs;
    this.#now = config.now ?? Date.now;
    this.#stabilityMs = config.stabilityMs ?? DEFAULT_STABILITY_MS;
    this.#churnWindows = config.churn ?? DEFAULT_CHURN_WINDOWS;
    this.#pairWindowMs = config.pairWindowMs ?? DEFAULT_PAIR_WINDOW_MS;
    this.#budget = config.budget ?? DEFAULT_TICK_BUDGET;
    this.#widths = config.widths ?? DEFAULT_TRANSFER_WIDTHS;
    this.#ladder = config.backoffMs ?? DEFAULT_RETRY_BACKOFF_MS;
    this.#random = config.random ?? ((): number => Math.random());
    this.#limits = config.limits ?? this.#custody.uploadLimits(this.#ws) ?? CLOUD_UPLOAD_LIMITS;
    this.#newKey = config.newIdempotencyKey ?? randomUUID;
    this.#drainHaltAfter = config.drainHaltAfter ?? null;
    this.#routesToAssets =
      config.routesToAssets ?? ((relPath) => nameRouter.route(relPath).lane === 'asset');
    this.#mayRouteToAssets = config.mayRouteToAssets ?? this.#routesToAssets;
    this.#readAssetAdmission = config.assetAdmission;
    this.#principal = config.principal ?? ((): string | null => null);
    this.#reachCloud = config.reachCloud;
    this.#requestListing = config.requestListing;
    this.#listingRefreshIntervalMs = config.listingRefreshIntervalMs;
    this.#listingRefreshClock = config.now ?? (() => performance.now());
    this.#safety = config.safety;
    this.#ownDirectory = config.ownDirectory;
    this.#ownReservation = config.ownReservation;
    this.#links = new AssetLinkFixer({
      workspaceId: this.#ws,
      custody: this.#custody,
      http: this.#http,
      schedule: this.#schedule,
      now: this.#now,
      ladder: this.#ladder,
      random: this.#random,
      logger: this.#log,
      mode: this.#mode,
      assetAdmission: (path) => this.#linkAdmission(path),
      isAssetBusy: (fold) => this.#busyFolds.has(fold) || this.#staleCustody(fold),
      onCommitted: () => this.#kickDrains(),
      ...(config.safety === undefined ? {} : { safety: config.safety }),
    });
  }

  cancelForHold(): void {
    if (this.#stopped) return;
    const cancelling = this.#holdAbort;
    this.#holdAbort = new AbortController();
    cancelling.abort(new Error('folder sync paused'));
    this.#absentSince.clear();
    this.#settling.clear();
  }

  #tickAdmitted(): boolean {
    return this.#safety === undefined || this.#safety.admit('baseline-advance').kind === 'permit';
  }

  #admit(effect: SafetyEffectKind, scope: SafetyScope): SafetyPermit | null | undefined {
    if (this.#safety === undefined) return undefined;
    const admission = this.#safety.admit(effect, scope);
    return admission.kind === 'permit' ? admission.permit : null;
  }

  #require(effect: SafetyEffectKind, scope: SafetyScope): SafetyPermit | undefined {
    return this.#safety?.require(effect, scope);
  }

  #derive(
    from: SafetyPermit | undefined,
    effect: SafetyEffectKind,
    scope: SafetyScope,
  ): SafetyPermit | undefined {
    const refusal = from?.recheck() ?? null;
    if (refusal !== null) throw new SafetyRefusedError(refusal);
    return this.#require(effect, scope);
  }

  async #ensureDirectory(permit: SafetyPermit | undefined, absDir: string): Promise<void> {
    if (permit === undefined) await this.#fs.mkdir(absDir);
    else {
      this.#ownDirectory?.(absDir);
      await ensureDirectoryInRoot(permit, this.#boundFolder, absDir);
    }
  }

  #withheld(relPaths: readonly RelPath[]): void {
    for (const relPath of relPaths) this.#dirty.set(pathFold(relPath), relPath);
    if (this.#safety?.isOpen() === true) this.#kick(this.#stabilityMs);
    else this.#resumeOwed = true;
  }

  resume(): void {
    if (this.#stopped) return;
    this.#links.pump();
    if (!this.#resumeOwed) return;
    this.#resumeOwed = false;
    this.#kick(0);
  }

  #withdraw(action: AssetAction, withdraw?: () => void): void {
    withdraw?.();
    const failed = failedSubject(action);
    this.#log.debug(
      { op: action.kind },
      'an asset action waits because folder sync is not admitting changes',
    );
    this.#withheld(failed === null ? [] : [failed.relPath]);
  }

  touch(relPaths: readonly RelPath[], unlinked: readonly RelPath[] = []): void {
    if (this.#stopped) return;
    for (const relPath of unlinked) {
      const fold = pathFold(relPath);
      this.#breakLineage(fold);
      this.#endNudge(fold, 'changed');
    }
    for (const relPath of relPaths) {
      const fold = pathFold(relPath);
      this.#dirty.set(fold, relPath);
      this.#touched.add(fold);
    }
    if (relPaths.length > 0) this.#kick(this.#stabilityMs);
  }

  uploadNow(nudge: UploadNudge, continuity: 'immediate' | 'queued' = 'immediate'): void {
    if (this.#stopped) return;
    const fold = pathFold(nudge.relPath);
    this.#nudged.set(fold, { ...nudge, receivedAtMs: this.#now(), createSent: false });
    this.#lineage.set(fold, [...(this.#lineage.get(fold) ?? []), nudge.hints]);
    if (continuity === 'immediate') this.#lineageSeen.add(fold);
    else this.#lineageSeen.delete(fold);
    this.#dirty.set(fold, nudge.relPath);
    this.#kick(0);
  }

  awaitConnection(nudge: UploadNudge): void {
    if (this.#stopped) return;
    this.uploadNow(nudge, 'immediate');
    this.#report(nudge.relPath, WAITING_FOR_CONNECTION);
  }

  handOverHints(relPath: string): StatHints | null {
    return this.#nudged.get(pathFold(relPath))?.hints ?? null;
  }

  inheritStatuses(relPaths: readonly RelPath[]): void {
    if (this.#stopped) return;
    for (const relPath of relPaths) {
      const fold = pathFold(relPath);
      if (this.#reported.has(fold)) continue;
      this.#inherited.set(fold, relPath);
      this.#dirty.set(fold, relPath);
    }
    if (relPaths.length > 0) this.#kick(0);
  }

  removeLinks(relPath: RelPath, sha256: Sha256Hex): number {
    if (this.#stopped) return 0;
    const fold = pathFold(relPath);
    const upload = this.#custody.uploadAt(this.#ws, fold);
    if (upload?.sha256 === sha256) this.#removedUploads.set(fold, upload.idempotencyKey);
    return this.#links.remove(fold, sha256);
  }

  leaseLinks(relPath: RelPath, documentPath: string): void {
    if (this.#stopped) return;
    this.#links.lease(pathFold(relPath), documentPath);
  }

  releaseLinks(relPath: RelPath, documentPath: string): void {
    if (this.#stopped) return;
    this.#links.release(pathFold(relPath), documentPath);
    this.#kickDrains();
  }

  #kickDrains(): void {
    if (this.#mode === 'upload-only') this.#kick(0);
  }

  #unresolvedRemovals(): ReadonlySet<PathFold> {
    if (this.#unresolvedLinkFolds.size === 0) return this.#unresolvedLinkFolds;
    return new Set(
      this.#custody
        .unresolvedLinks(this.#ws)
        .flatMap((link) => (link.removing ? [link.localFold, link.relPathFold] : [])),
    );
  }

  async endUploads(requested: UploadEndMode): Promise<EndedUploads> {
    try {
      return await this.#endUploads(requested);
    } finally {
      this.#projectDetached(
        'the asset hold table could not be shown after the uploads ended; the next hand-off, Discard or restart shows it',
      );
    }
  }

  async #endUploads(requested: UploadEndMode): Promise<EndedUploads> {
    this.#parked = true;
    await this.#awaitInFlight();
    const mode = requested === 'discard' && !(await this.#reachCloud()) ? 'abandon' : requested;
    if (mode !== requested) {
      this.#log.info(
        { requested, mode },
        'the cloud did not answer, so the uploads are kept as Keep keeps them',
      );
    }
    const principal = this.#principal();
    const unsent = mode === 'discard' ? await this.#unsentStagedFiles() : [];
    const rows = this.#custody
      .uploads(this.#ws)
      .filter((row) => !startedByAnother(row, principal))
      .map((row) => ({ row, admission: this.#assetAdmission(row.relPath) }));
    if (mode === 'discard') {
      for (const { row, admission } of rows) {
        if (admission.kind === 'excluded') this.#links.excluded(row.relPathFold);
        if (admission.kind === 'admitted') this.removeLinks(row.relPath, row.sha256);
      }
      for (const file of unsent) {
        if (file.admission.kind !== 'admitted') continue;
        for (const sha256 of this.#custody.linkDigests(this.#ws, file.fold))
          this.#links.remove(file.fold, sha256);
      }
      await this.#links.flushRemovals();
    }
    const unremoved = new Set(
      this.#custody
        .pendingLinkRemovals(this.#ws)
        .flatMap((link) => [link.localFold, link.relPathFold]),
    );
    for (const fold of this.#unresolvedRemovals()) unremoved.add(fold);
    let ended = 0;
    let unreachable = 0;
    let refused = 0;
    let owed = 0;
    for (const { row, admission } of rows) {
      if (
        admission.kind === 'unavailable' ||
        this.#assetAdmission(row.relPath).kind !== admission.kind
      ) {
        unreachable++;
        continue;
      }
      if (unremoved.has(row.relPathFold)) {
        unreachable++;
        continue;
      }
      const { server } = row;
      if (server === null && mode === 'abandon') continue;
      const permit =
        server === null ? undefined : this.#admit('asset-upload-end', { relPath: row.relPath });
      if (permit === null) {
        unreachable++;
        if (this.#owe(row, mode, principal)) owed++;
        continue;
      }
      const answer =
        server === null
          ? ({ kind: 'ended' } as const)
          : await crossWith(permit, () =>
              this.#http.endUpload(
                server.uploadId,
                mode,
                this.#asUploader(row, this.#abort.signal),
              ),
            );
      switch (answer.kind) {
        case 'ended':
        case 'complete':
          ended++;
          if (mode === 'discard') {
            await this.#schedule(() => this.#reactToEnding(row, DISCARDED_BY_UPLOADER));
            this.#emitStatus(row.relPath, { kind: 'gone' });
          }
          break;
        case 'throttled':
        case 'transient':
          unreachable++;
          if (this.#owe(row, mode, principal)) owed++;
          break;
        case 'not-uploader':
        case 'lost-access':
          if (mode === 'discard' && admission.kind === 'excluded') {
            await this.#schedule(async () => {
              if (this.#assetAdmission(row.relPath).kind === 'excluded') {
                this.#retireExcludedUpload(row);
              }
            });
          }
          refused++;
          break;
        case 'principal-mismatch':
          refused++;
          break;
      }
    }
    for (const file of unsent) {
      const admission =
        file.admission.kind === 'admitted' ? this.#assetAdmission(file.relPath) : file.admission;
      if (admission.kind !== 'admitted') {
        if (admission.kind === 'unavailable') unreachable++;
        continue;
      }
      if (unremoved.has(file.fold)) {
        unreachable++;
        continue;
      }
      const permit = this.#admit('local-landing', { relPath: file.relPath });
      if (permit === null) {
        unreachable++;
        continue;
      }
      await crossWith(permit, () => this.#fs.unlink(join(this.#boundFolder, file.relPath)));
      this.#emitStatus(file.relPath, { kind: 'gone' });
      ended++;
    }
    return { ended, unreachable, refused, owed };
  }

  async oweEnds(): Promise<number> {
    this.#parked = true;
    const owed = new Set<string>();
    this.#oweOpenUploads(owed);
    await this.#awaitInFlight();
    this.#oweOpenUploads(owed);
    return owed.size;
  }

  #oweOpenUploads(owed: Set<string>): void {
    const principal = this.#principal();
    for (const row of this.#custody.uploads(this.#ws)) {
      const uploadId = row.server?.uploadId;
      if (uploadId === undefined || owed.has(uploadId) || startedByAnother(row, principal)) {
        continue;
      }
      if (this.#owe(row, 'abandon', principal)) owed.add(uploadId);
    }
  }

  async #awaitInFlight(): Promise<void> {
    for (;;) {
      await this.#schedule(async () => undefined);
      const running = [...this.#inFlight];
      if (running.length === 0) return;
      await Promise.allSettled(running);
    }
  }

  #owe(row: AssetUploadRow, mode: UploadEndMode, principal: string | null): boolean {
    const owner = row.owner ?? principal;
    if (row.server === null || owner === null) return false;
    this.#custody.recordOwedEnd(this.#ws, {
      uploadId: row.server.uploadId,
      owner,
      mode,
      recordedMs: this.#now(),
    });
    countOwedEnd('recorded', mode);
    return true;
  }

  async #replayOwedEnds(): Promise<void> {
    const principal = this.#principal();
    if (principal === null) return;
    for (const owed of this.#custody.owedEnds(this.#ws, principal)) {
      if (this.#parked) return;
      if (this.#now() < (this.#owedEndRetryAt.get(owed.uploadId) ?? 0)) continue;
      const row = this.#custody
        .uploads(this.#ws)
        .find((candidate) => candidate.server?.uploadId === owed.uploadId);
      if (
        row !== undefined &&
        (this.#unresolvedRemovals().has(row.relPathFold) ||
          this.#recheckAdmission(row.relPath).kind === 'unavailable')
      ) {
        continue;
      }
      const permit = this.#admit('asset-upload-end', {});
      if (permit === null) return;
      this.#owedEndRetryAt.delete(owed.uploadId);
      const answer = await crossWith(permit, () =>
        this.#http.endUpload(owed.uploadId, owed.mode, {
          signal: this.#abort.signal,
          expectedPrincipal: owed.owner,
        }),
      );
      const admission = row === undefined ? null : this.#recheckAdmission(row.relPath);
      if (admission?.kind === 'unavailable') continue;
      switch (answer.kind) {
        case 'throttled':
          this.#owedEndRetryAt.set(owed.uploadId, this.#now() + answer.retryAfterMs);
          this.#kick(answer.retryAfterMs);
          break;
        case 'transient':
        case 'principal-mismatch':
          return;
        case 'lost-access':
          this.#custody.dropOwedEnd(this.#ws, owed.uploadId);
          countOwedEnd('refused', owed.mode);
          break;
        case 'ended':
        case 'complete':
        case 'not-uploader': {
          this.#custody.dropOwedEnd(this.#ws, owed.uploadId);
          countOwedEnd(answer.kind === 'not-uploader' ? 'refused' : 'replayed', owed.mode);
          if (row !== undefined && owed.mode === 'discard') {
            if (admission?.kind === 'excluded') {
              this.#retireExcludedUpload(row);
            } else if (answer.kind !== 'not-uploader') {
              await this.#reactToEnding(row, DISCARDED_BY_UPLOADER);
              this.#emitStatus(row.relPath, { kind: 'gone' });
            }
          }
          break;
        }
      }
    }
  }

  async #stagedFiles(): Promise<StagedFile[]> {
    const entries = await this.#fs.list(this.#boundFolder);
    const staged = entries
      .filter((entry) => entry.isFile())
      .map(
        (entry) =>
          relative(this.#boundFolder, join(entry.parentPath, entry.name))
            .split(sep)
            .join('/') as RelPath,
      )
      .flatMap((relPath) => {
        const admission = this.#routedAdmission(relPath, this.#mayRouteToAssets);
        if (admission?.kind === 'unavailable') this.#retryUnavailable(relPath, admission);
        return admission === null ? [] : [{ relPath, fold: pathFold(relPath), admission }];
      });
    this.#projectHoldChanges();
    return staged;
  }

  async #unsentStagedFiles(): Promise<StagedFile[]> {
    if (this.#mode !== 'upload-only') return [];
    const rowFolds = new Set(this.#custody.uploads(this.#ws).map((row) => row.relPathFold));
    return (await this.#stagedFiles()).filter(
      ({ fold }) =>
        !rowFolds.has(fold) &&
        this.#custody.byFold(this.#ws, fold) === null &&
        this.#custody.drainMarkAt(this.#ws, fold) === null,
    );
  }

  async refreshLimits(
    deadline?: AbortSignal,
    onAnswer?: (answer: LimitsAnswer) => void,
    sendTimeoutMs?: number,
  ): Promise<void> {
    if (this.#stopped) return;
    const request = ++this.#limitsRequest;
    const signal =
      deadline === undefined ? this.#abort.signal : AbortSignal.any([this.#abort.signal, deadline]);
    let answer: AdvertisedUploadLimits;
    try {
      answer = await this.#http.uploadLimits(signal, sendTimeoutMs);
    } catch (err) {
      if (this.#stopped) return;
      if (deadline?.aborted !== true) throw err;
      this.#log.warn(
        { event: 'asset.limits.read-expired', op: 'server' },
        'The cloud did not advertise its upload limits in time; keeping the limits in force',
      );
      onAnswer?.('unanswered');
      return;
    }
    if (this.#stopped || request !== this.#limitsRequest) return;
    if (answer.kind === 'unavailable') {
      onAnswer?.('unanswered');
      return;
    }
    onAnswer?.('answered');
    const next = answer.kind === 'advertised' ? answer.limits : CLOUD_UPLOAD_LIMITS;
    await this.#schedule(async () => {
      this.#applyLimits(next);
      this.#emit({ kind: 'upload-limits', limits: this.#limits });
    });
  }

  #applyLimits(next: UploadLimits): void {
    if (this.#stopped || sameUploadLimits(next, this.#limits)) return;
    const releasable =
      next.maxSize > this.#limits.maxSize ? this.#tooLargeHoldsWithin(next.maxSize) : [];
    this.#custody.atomically(() => {
      for (const hold of releasable) {
        this.#releaseHold(hold.subject);
        this.#clearWaitsFor(hold);
      }
      this.#custody.recordUploadLimits(this.#ws, next);
    });
    const capChanged = next.maxSize !== this.#limits.maxSize;
    this.#limits = next;
    if (releasable.length > 0 || capChanged) this.#project();
    this.#kick(0);
  }

  #tooLargeHoldsWithin(maxSize: number): AssetHold[] {
    return this.#custody
      .holds(this.#ws)
      .filter(
        (hold) =>
          hold.subject.kind === 'path' &&
          hold.reason === 'too-large' &&
          (hold.fingerprint.kind !== 'stat' || hold.fingerprint.hints.size <= maxSize),
      );
  }

  reconnected(): void {
    if (this.#stopped) return;
    for (const [fold, backoff] of this.#pathBackoff) {
      if (backoff.unreachable) this.#pathBackoff.delete(fold);
    }
    this.#links.reconnected();
    this.#kick(0);
  }

  observeWalk(relPaths: readonly RelPath[]): void {
    if (this.#stopped) return;
    for (const relPath of relPaths) this.#dirty.set(pathFold(relPath), relPath);
    this.#fullScope = true;
    this.#kick(0);
  }

  #hasCustodyWork(): boolean {
    return (
      this.#unresolvedLinkFolds.size > 0 ||
      this.#custody.uploads(this.#ws).length > 0 ||
      this.#custody.links(this.#ws).length > 0
    );
  }

  workStatus(): 'settled' | 'pending' | 'blocked' {
    if (
      this.#stopped ||
      this.#parked ||
      this.#offline ||
      this.#leg.kind !== 'open' ||
      this.#unresolvedLinkFolds.size > 0 ||
      this.#custody.holds(this.#ws).length > 0
    )
      return 'blocked';
    if (
      this.#dirty.size > 0 ||
      this.#touched.size > 0 ||
      this.#fullScope ||
      this.#strayStaging.size > 0 ||
      this.#nudged.size > 0 ||
      this.#partials.size > 0 ||
      this.#kickTimer !== null ||
      this.#wakeAtMs.length > 0 ||
      this.#wantsTick ||
      this.#uploadsDeferred ||
      this.inFlight > 0 ||
      this.#hasCustodyWork()
    )
      return 'pending';
    return 'settled';
  }

  get inFlight(): number {
    return this.#inFlight.size + this.#links.inFlight;
  }

  localCopy(relPath: RelPath): LocalCopy | null {
    const fold = pathFold(relPath);
    const settled = this.#custody.byFold(this.#ws, fold);
    if (settled !== null) return settledLocalCopy(settled);
    const upload = this.#custody.uploadAt(this.#ws, fold);
    return upload === null ? null : { relPath: upload.relPath, state: 'pending' };
  }

  heldFactsOf(stuckSubject: string): HeldStuckFacts {
    let hold: AssetHold | null;
    try {
      hold = this.#holdBySubject(stuckSubject);
    } catch (err) {
      if (!(err instanceof TypeError || err instanceof SyntaxError)) throw err;
      this.#log.warn(
        { err: asError(err) },
        'a held file row could not read its hold, so it shows no facts from it',
      );
      return {};
    }
    return hold === null ? {} : heldStuckFacts(hold.fingerprint);
  }

  get uploadLimits(): UploadLimits {
    return this.#limits;
  }

  demotePage(relPath: RelPath): void {
    this.#custody.recordPageDemotion(this.#ws, relPath, this.#now());
  }

  settleYieldedDocument(record: AssetRecord, relPath: RelPath, base: StableFileDigest): void {
    this.#custody.settle(this.#ws, {
      assetId: record.assetId,
      relPath,
      sha256: base.sha256,
      byteLength: base.hints.size,
      hints: base.hints,
      ...cloudSpelledAs(relPath, record.path),
    });
  }

  syncedPath(relPath: RelPath): string | null {
    const local = this.localCopy(relPath);
    if (local !== null) return local.relPath;
    const keptSpellings = this.#custody
      .settlements(this.#ws)
      .filter((settled) => cloudEquivalent(settled.relPath, relPath));
    return keptSpellings.length === 1 ? (keptSpellings[0]?.relPath ?? null) : null;
  }

  localCopies(): LocalCopy[] {
    const settlements = this.#custody.settlements(this.#ws);
    const settledFolds = new Set(settlements.map((settled) => settled.relPathFold));
    return [
      ...settlements.map(settledLocalCopy),
      ...this.#custody
        .uploads(this.#ws)
        .filter((row) => !settledFolds.has(row.relPathFold))
        .map((row): LocalCopy => ({ relPath: row.relPath, state: 'pending' })),
    ];
  }

  async drained(): Promise<boolean> {
    if (this.#stopped) return false;
    if (this.#hasCustodyWork()) return false;
    if (this.#mode !== 'upload-only') return true;
    if (this.#links.leasedFolds().size > 0 || this.#custody.drainMarks(this.#ws).length > 0) {
      return false;
    }
    return (await this.#stagedFiles()).length === 0;
  }

  async #reportDrained(): Promise<void> {
    if (this.#stopped) return;
    let drained: boolean;
    try {
      drained = await this.drained();
    } catch (err) {
      this.#log.warn({ err: asError(err) }, 'the folder could not be checked for unfinished work');
      return;
    }
    if (this.#mode === 'upload-only') {
      if (drained) this.#emit({ kind: 'drained' });
      return;
    }
    if (drained === this.#reportedDrained) return;
    this.#reportedDrained = drained;
    this.#emit({ kind: drained ? 'drained' : 'undrained' });
  }

  get cloudEpoch(): number {
    return this.#cloudEpoch;
  }

  setListing(...listing: ListingRead): void {
    this.#adoptManifest(manifestOf(...listing));
  }

  async tick(...listing: readonly [records: null] | ListingRead): Promise<void> {
    if (listing[0] === null) {
      this.#adoptManifest(null);
      await this.#reportOffline();
      return;
    }
    const manifest = manifestOf(...listing);
    this.#adoptManifest(manifest);
    await this.#tickWith(manifest);
  }

  #adoptManifest(manifest: Manifest | null): void {
    if (this.#offline && manifest !== null) {
      this.#lastUnreachableAtMs = Number.NEGATIVE_INFINITY;
    }
    this.#manifest = manifest;
    this.#offline = manifest === null;
  }

  async #tickWith(manifest: Manifest): Promise<void> {
    if (this.#stopped || this.#parked || !this.#tickAdmitted()) return;
    for (const staging of this.#strayStaging) await this.#discard(staging);
    await this.#finishDrains();
    await this.#replayOwedEnds();
    await withSpan('daemon.asset.tick', {}, async (span) => {
      const now = this.#now();
      const settlements = this.#adoptUnknownCloudSpellings(
        manifest.byId,
        this.#custody.settlements(this.#ws),
      );
      const holds = this.#custody.holds(this.#ws);
      if (this.#pendingRestoreNotices.size > 0) {
        const confirmed = new Set(
          settlements
            .filter((settlement) => settlement.hints !== null)
            .map((settlement) => settlement.assetId),
        );
        for (const assetId of this.#pendingRestoreNotices.keys()) {
          if (confirmed.has(assetId) || !manifest.byId.has(assetId))
            this.#pendingRestoreNotices.delete(assetId);
        }
      }
      this.#reportHolds(holds);
      this.#churnHeld = churnHeldFolds(holds);
      this.#pathHeld = pathHeldFolds(holds);
      this.#adoptUploads();
      this.#uploadRows = new Map(
        this.#custody.uploads(this.#ws).map((row) => [row.relPathFold, row]),
      );
      this.#endRateLimitOnceDrained();
      this.#retargetCreatedUploads();
      await this.#expireIdleLinks(now);
      this.#loadLineage();
      const scope = this.#scope(manifest, settlements, holds);
      const settled = settledView(settlements);
      const docClaimed = this.#docClaimed();
      this.#yieldToDocuments(scope, docClaimed, settled);
      const unverified = this.#reusableWaits(manifest.records, settled, holds);
      for (const fold of unverified.keys()) scope.delete(fold);
      const touched = new Set(this.#touched);
      this.#dirty.clear();
      this.#touched.clear();
      this.#fullScope = false;

      const disk = await this.#observe(scope, settled, now, touched);
      await this.#dropSpellingAliases(disk, settled, manifest.records);
      for (const [fold, observation] of unverified) disk.set(fold, observation);
      const planObserved = async () => {
        await this.#observePairingTargets(disk, settled, now);
        await this.#findFormTwins(manifest.records, disk, settlements, now);
        const spellings = await this.#spellings(manifest.records, disk, settled);
        const renameRecovered = await this.#renameRecovered(holds);
        return this.#planWithDigests(
          manifest,
          disk,
          { docClaimed, ...spellings, renameRecovered },
          settlements,
          now,
        );
      };
      let { plan, partial } = await planObserved();
      for (let round = 0; unverified.size > 0; round++) {
        const acted =
          round < VERIFY_ROUNDS ? actedOn(plan, unverified) : new Set(unverified.keys());
        if (acted.size === 0) break;
        const refresh = new Map<PathFold, RelPath>();
        const cached = new Map<PathFold, AssetObservation>();
        for (const fold of acted) {
          const observation = unverified.get(fold);
          if (observation === undefined) continue;
          refresh.set(fold, observation.relPath);
          cached.set(fold, observation);
          unverified.delete(fold);
          disk.delete(fold);
        }
        const fresh = await this.#observe(refresh, settled, now, touched);
        for (const [fold, observation] of fresh) disk.set(fold, observation);
        const unchanged = [...cached].every(([fold, observation]) =>
          sameObservation(observation, fresh.get(fold)),
        );
        if (!unchanged) ({ plan, partial } = await planObserved());
      }
      this.#rememberWaits(disk, settled);
      const { launched, capped } = await this.#execute(plan, disk);
      for (const fold of [...scope.keys(), ...disk.keys()]) {
        if (disk.get(fold)?.state.kind === 'present') this.#seenAbsent.delete(fold);
        else this.#seenAbsent.set(fold, this.#custodyVersion(fold));
      }
      this.#clearListedFileOperations(manifest);
      span.setAttributes({
        'asset.scope': scope.size,
        'asset.steps': plan.steps.length,
        'asset.deferred': plan.deferred,
        'asset.launched': launched,
      });
      this.#uploadsDeferred = capped || plan.deferred > 0;
      if (capped) this.#wantsTick = true;
      else if (plan.deferred > 0 || partial) this.#kick(0);
      this.#project();
      this.#reportLegPaused(disk);
      this.#links.pump();
    });
    await this.#reportDrained();
  }

  #custodyVersion(fold: PathFold): string | null {
    const settlement = this.#custody.byFold(this.#ws, fold);
    return settlement === null ? null : `${settlement.assetId}\u0000${settlement.seq}`;
  }

  #staleCustody(fold: PathFold): boolean {
    const seen = this.#seenAbsent.get(fold);
    return seen !== undefined && seen !== null && seen === this.#custodyVersion(fold);
  }

  #clearListedFileOperations(manifest: Manifest): void {
    for (const [fold, { status, pendingAssetId }] of this.#reported) {
      if (pendingAssetId === undefined) continue;
      const record = manifest.byId.get(pendingAssetId);
      const settled = this.#custody.byAssetId(this.#ws, pendingAssetId);
      if (settled === null && record === undefined) {
        this.#reportGone(fold);
      } else if (settled !== null && record !== undefined && !movedInCloud(settled, record)) {
        const atReportedPath = settled.relPathFold === fold;
        if (status.kind === 'pending-rename' ? atReportedPath : !atReportedPath)
          this.#reportGone(fold);
      }
    }
  }

  #retireFileOperation(fold: PathFold, assetId: AssetId): void {
    if (this.#reported.get(fold)?.pendingAssetId === assetId) this.#reportGone(fold);
  }

  #abandonFileOperation(fold: PathFold, assetId: AssetId): void {
    this.#abandonedOperations.set(fold, {
      assetId,
      settled: this.#custody.byAssetId(this.#ws, assetId),
    });
    this.#retireFileOperation(fold, assetId);
  }

  #operationAbandoned(fold: PathFold, assetId: AssetId): boolean {
    const abandoned = this.#abandonedOperations.get(fold);
    if (abandoned === undefined) return false;
    const before = abandoned.settled;
    const now = this.#custody.byAssetId(this.#ws, abandoned.assetId);
    if (
      before?.relPathFold !== now?.relPathFold ||
      !sameStatHints(before?.hints ?? null, now?.hints ?? null)
    ) {
      this.#abandonedOperations.delete(fold);
      return false;
    }
    return abandoned.assetId === assetId;
  }

  #plannedPrincipal(): string | null {
    const principal = this.#principal();
    if (principal !== this.#mismatchedUnder) this.#mismatchedUnder = null;
    return this.#mismatchedUnder === null ? principal : null;
  }

  #adoptUploads(): void {
    const principal = this.#principal();
    if (principal !== null) this.#custody.adoptUploads(this.#ws, principal);
  }

  #retargetCreatedUploads(): void {
    for (const row of this.#uploadRows.values()) {
      if (row.server === null || row.intent.kind !== 'mint') continue;
      if (this.#assetAdmission(row.relPath).kind !== 'admitted') continue;
      this.#links.retarget(this.#custody.linksOf(this.#ws, row.relPathFold), row.cloudName, null, {
        fold: row.relPathFold,
        sha256: row.sha256,
      });
    }
  }

  async #expireIdleLinks(now: number): Promise<void> {
    for (const link of this.#custody.idleLinks(this.#ws, now - LINK_RECORD_IDLE_MS)) {
      if (this.#assetAdmission(link.localPath).kind !== 'admitted') continue;
      let probe: DiskProbe;
      try {
        probe = await this.#fs.lstat(join(this.#boundFolder, link.localPath));
      } catch (err) {
        this.#log.warn({ err: asError(err) }, 'a dropped file could not be observed');
        continue;
      }
      if (probe.kind === 'absent') this.#links.expire(link);
    }
  }

  async retry(subject: string): Promise<void> {
    const hold = this.#holdBySubject(subject);
    if (hold !== null) {
      this.#releaseHold(hold.subject);
      this.#clearWaitsFor(hold);
      this.#claimHeldUpload(hold);
    }
    this.#project();
    this.#kick(0);
  }

  #claimHeldUpload(hold: AssetHold): void {
    if (hold.reason !== 'not-uploader' || hold.subject.kind !== 'path') return;
    const progress = this.#progress.get(hold.subject.fold);
    if (progress !== undefined) progress.uploaderRefused = false;
    const principal = this.#principal();
    if (principal !== null) this.#custody.claimUpload(this.#ws, hold.subject.fold, principal);
  }

  #clearWaitsFor(hold: AssetHold): AssetSettlement | null {
    const settlement =
      hold.subject.kind === 'asset'
        ? this.#custody.byAssetId(this.#ws, hold.subject.assetId)
        : this.#custody.byFold(this.#ws, hold.subject.fold);
    if (hold.subject.kind === 'asset') this.#assetBackoff.delete(hold.subject.assetId);
    if (settlement !== null) this.#assetBackoff.delete(settlement.assetId);
    this.#pathBackoff.delete(pathFold(hold.relPath));
    this.#churn.delete(pathFold(hold.relPath));
    this.#spellingWaits.delete(pathFold(hold.relPath));
    this.#writeRefusals.delete(assetStuckSubject(hold.subject));
    return settlement;
  }

  async repair(subject: string): Promise<void> {
    const hold = this.#holdBySubject(subject);
    if (hold !== null) {
      if (this.#admit('baseline-advance', { relPath: hold.relPath }) === null) return;
      this.#releaseHold(hold.subject);
      const settlement = this.#clearWaitsFor(hold);
      if (settlement !== null) {
        this.#custody.forget(this.#ws, settlement.assetId);
        this.#cloudTouchedAtEpoch.delete(settlement.assetId);
      }
      this.#digests.delete(pathFold(hold.relPath));
    }
    this.#project();
    this.#kick(0);
  }

  #holdBySubject(subject: string): AssetHold | null {
    if (!isAssetStuckSubject(subject)) return null;
    const key = subject.slice(ASSET_STUCK_PREFIX.length);
    return (
      this.#custody.holdFor(this.#ws, { kind: 'asset', assetId: key as AssetId }) ??
      this.#custody.holdFor(this.#ws, { kind: 'path', fold: key as PathFold })
    );
  }

  #project(): void {
    if (this.#stopped) return;
    this.#holdsChanged = false;
    const holds = this.#custody.holds(this.#ws);
    this.#reportHolds(holds);
    this.#surface.project([...holds, ...this.#formTwinRows(holds)], this.#limits);
  }

  #formTwinRows(holds: readonly AssetHold[]): AssetHold[] {
    const heldIds = new Set(
      holds.flatMap((hold) => (hold.subject.kind === 'asset' ? [hold.subject.assetId] : [])),
    );
    return [...this.#formTwins.values()]
      .filter((twin) => !heldIds.has(twin.assetId))
      .map((twin) => ({
        subject: { kind: 'asset', assetId: twin.assetId },
        relPath: twin.relPath,
        reason: 'name-clash',
        fingerprint: { kind: 'clash', path: twin.relPath, clashesWith: twin.stored },
        firstSeenMs: twin.firstSeenMs,
      }));
  }

  #adoptUnknownCloudSpellings(
    recordById: ReadonlyMap<AssetId, AssetRecord>,
    settlements: readonly AssetSettlement[],
  ): readonly AssetSettlement[] {
    if (!settlements.some((settlement) => settlement.cloudSpellingUnknown === true))
      return settlements;
    return settlements.map((settlement) => {
      if (settlement.cloudSpellingUnknown !== true) return settlement;
      const record = recordById.get(settlement.assetId);
      if (record === undefined || movedInCloud(settlement, record)) return settlement;
      return (
        this.#custody.adoptCloudSpelling(this.#ws, settlement.assetId, record.path) ?? settlement
      );
    });
  }

  async #findFormTwins(
    records: readonly AssetRecord[],
    disk: ReadonlyMap<PathFold, AssetObservation>,
    settlements: readonly AssetSettlement[],
    now: number,
  ): Promise<void> {
    const stored = new Map<PathFold, { readonly relPath: RelPath; readonly assetId: AssetId }>();
    for (const { path, assetId } of records) stored.set(pathFold(path), { relPath: path, assetId });
    for (const settlement of settlements) stored.set(settlement.relPathFold, settlement);
    const listings = new Map<string, Promise<FoldedListing | null>>();
    for (const [fold, observation] of disk) {
      const owner = stored.get(fold);
      const twin =
        owner === undefined || observation.state.kind !== 'present'
          ? null
          : await this.#formTwinOf(owner.relPath, listings);
      const known = this.#formTwins.get(fold);
      if (twin === null) {
        if (known !== undefined) {
          this.#formTwins.delete(fold);
          this.#holdsChanged = true;
        }
        continue;
      }
      if (
        owner !== undefined &&
        (known?.relPath !== twin ||
          known.stored !== owner.relPath ||
          known.assetId !== owner.assetId)
      ) {
        this.#formTwins.set(fold, {
          relPath: twin,
          stored: owner.relPath,
          assetId: owner.assetId,
          firstSeenMs: known?.firstSeenMs ?? now,
        });
        this.#holdsChanged = true;
      }
    }
    for (const fold of this.#formTwins.keys()) {
      if (!disk.has(fold)) {
        this.#formTwins.delete(fold);
        this.#holdsChanged = true;
      }
    }
  }

  async #formTwinOf(
    stored: RelPath,
    listings: Map<string, Promise<FoldedListing | null>>,
  ): Promise<RelPath | null> {
    const { folder, name } = splitRelPath(stored);
    let listing = listings.get(folder);
    if (listing === undefined) {
      listing = this.#fs.entries(join(this.#boundFolder, folder)).then(foldListing);
      listings.set(folder, listing);
    }
    let folded: FoldedListing | null;
    try {
      folded = await listing;
    } catch (err) {
      this.#log.warn({ err: asError(err) }, 'a folder could not be listed to check name forms');
      return null;
    }
    if (folded === null || !folded.names.has(name)) return null;
    for (const entry of folded.byFold.get(pathFold(name)) ?? []) {
      if (entry === name) continue;
      const twin = (folder === '' ? entry : `${folder}/${entry}`) as RelPath;
      if (this.#readAssetAdmission(twin).kind === 'admitted') return twin;
    }
    return null;
  }

  #reportHolds(holds: readonly AssetHold[]): void {
    for (const hold of holds) {
      if (hold.subject.kind === 'path') {
        this.#report(hold.relPath, { kind: 'held', reason: hold.reason });
      } else if (
        hold.fingerprint.kind === 'rename' &&
        !this.#custody.settlements(this.#ws).some((settlement) => {
          const spelled = cloudSpelling(settlement);
          return (
            cloudEquivalent(spelled, hold.relPath) &&
            pathFold(splitRelPath(spelled).folder) === pathFold(splitRelPath(hold.relPath).folder)
          );
        })
      ) {
        this.#report(hold.relPath, { kind: 'held', reason: hold.reason });
      } else if (hold.reason === 'cloud-rejected') {
        this.#report(hold.relPath, { kind: 'held', reason: hold.reason, cloudCopyKept: true });
      }
    }
  }

  #report(relPath: RelPath, status: AssetLaneUploadStatus, pendingAssetId?: AssetId): void {
    if (this.#stopped) return;
    const fold = pathFold(relPath);
    const prior = this.#reported.get(fold);
    if (
      prior?.relPath === relPath &&
      prior.pendingAssetId === pendingAssetId &&
      statusKey(prior.status) === statusKey(status)
    )
      return;
    this.#inherited.delete(fold);
    this.#reported.set(fold, { relPath, status, pendingAssetId });
    this.#emitStatus(relPath, status);
  }

  #emitStatus(relPath: RelPath, status: AssetLaneUploadStatus): void {
    this.#emit({ kind: 'upload-status', relPath, status });
    countUploadState(toUploadFileStatus(status));
  }

  #loadLineage(): void {
    const lineage = new Map<PathFold, StatHints[]>();
    for (const link of this.#custody.linksInLineage(this.#ws)) {
      if (link.localHints !== null) {
        lineage.set(link.localFold, [...(lineage.get(link.localFold) ?? []), link.localHints]);
      }
    }
    this.#lineage = lineage;
    for (const fold of this.#lineageSeen) {
      if (!lineage.has(fold)) this.#lineageSeen.delete(fold);
    }
  }

  #observedPresent(fold: PathFold, hints: StatHints): void {
    const identities = this.#lineage.get(fold);
    if (identities === undefined) return;
    const continuous = this.#lineageSeen.has(fold);
    this.#lineageSeen.add(fold);
    if (identities.every((known) => sameStatHints(known, hints))) return;
    if (continuous) {
      this.#custody.followLinkHints(this.#ws, fold, hints);
      this.#lineage.set(fold, [hints]);
      return;
    }
    this.#custody.forgetLinkHints(this.#ws, fold, hints);
    const kept = identities.filter((known) => sameStatHints(known, hints));
    if (kept.length > 0) this.#lineage.set(fold, kept);
    else this.#lineage.delete(fold);
  }

  #breakLineage(fold: PathFold): void {
    this.#lineage.delete(fold);
    this.#lineageSeen.delete(fold);
    this.#custody.forgetLinkHints(this.#ws, fold);
  }

  #observedAbsent(fold: PathFold): void {
    this.#breakLineage(fold);
    if (!this.#keepsCloudCopy(fold)) this.#reportGone(fold);
  }

  #keepsCloudCopy(fold: PathFold): boolean {
    const status = this.#reported.get(fold)?.status;
    return status?.kind === 'held' && status.cloudCopyKept === true;
  }

  #reportGone(fold: PathFold): void {
    const prior = this.#reported.get(fold);
    const inherited = this.#inherited.get(fold);
    this.#reported.delete(fold);
    this.#inherited.delete(fold);
    this.#overQuota.delete(fold);
    const upload =
      this.#uploadRows.get(fold) ??
      (inherited === undefined ? undefined : (this.#custody.uploadAt(this.#ws, fold) ?? undefined));
    let relPath = prior?.relPath ?? inherited ?? null;
    if (upload !== undefined && this.#goneUploads.get(fold) !== upload.idempotencyKey) {
      this.#goneUploads.set(fold, upload.idempotencyKey);
      relPath ??= upload.relPath;
    }
    if (relPath === null || this.#stopped) return;
    this.#emitStatus(relPath, { kind: 'gone' });
  }

  #legPause(): { readonly status: UploadFileStatus; readonly untilMs: number } | null {
    const leg = uploadLegAt(this.#leg, this.#now());
    if (leg.kind !== 'closed') return null;
    return {
      status: { kind: 'leg-paused', cause: LEG_PAUSE_CAUSES[leg.cause] },
      untilMs: leg.untilMs,
    };
  }

  #reportRefusedAndLegPaused(relPath: RelPath): void {
    const pause = this.#legPause();
    if (pause !== null) this.#report(relPath, pause.status);
    this.#reportLegPaused();
  }

  #reportLegPaused(disk: ReadonlyMap<PathFold, AssetObservation> = new Map()): void {
    const pause = this.#legPause();
    if (pause === null || this.#now() >= pause.untilMs) return;
    const paused = pause.status;
    for (const [fold, { relPath, status }] of this.#reported) {
      if (this.#progress.get(fold)?.knowledge.kind === 'unverified') continue;
      if (status.kind !== 'held' && !isPendingFileOperation(status) && !this.#overQuota.has(fold))
        this.#report(relPath, paused);
    }
    for (const [fold, nudge] of this.#nudged) {
      if (!this.#reported.has(fold) && disk.get(fold)?.state.kind === 'present') {
        this.#report(nudge.relPath, paused);
      }
    }
  }

  #reportCreated(row: AssetUploadRow, reservedPath: RelPath, uploadId: string | null): void {
    this.#reported.delete(row.relPathFold);
    this.#inherited.delete(row.relPathFold);
    this.#emit({
      kind: 'upload-created',
      relPath: row.relPath,
      reservedPath,
      uploadId,
      deduped: uploadId === null,
    });
  }

  #reportSettled(row: { readonly relPath: RelPath }, finalPath: RelPath): void {
    const fold = pathFold(row.relPath);
    this.#reported.delete(fold);
    this.#inherited.delete(fold);
    this.#emit({ kind: 'upload-settled', relPath: row.relPath, finalPath });
  }

  #settledReportOwed(fold: PathFold): { readonly relPath: RelPath } | undefined {
    const reported = this.#reported.get(fold);
    if (reported === undefined) return this.#nudged.get(fold);
    if (isPendingFileOperation(reported.status)) return undefined;
    const { kind } = reported.status;
    return kind === 'uploading' || OUTSTANDING_UPLOAD_STATUS[kind] ? reported : undefined;
  }

  #reportInSyncWithoutUpload(settled: AssetSettlement): void {
    const prior = this.#reported.get(settled.relPathFold);
    if (prior === undefined || isPendingFileOperation(prior.status)) return;
    this.#reported.delete(settled.relPathFold);
    this.#reportSettled(prior, settled.relPath);
  }

  async #reportOffline(): Promise<void> {
    if (this.#stopped || !this.#tickAdmitted()) return;
    await this.#finishDrains();
    this.#loadLineage();
    const keptCopies = keptCopyHolds(this.#custody.holds(this.#ws));
    this.#reportHolds(keptCopies);
    const twoWay = this.#mode === 'two-way';
    const candidates = new Map<PathFold, RelPath>([...this.#dirty, ...this.#watching]);
    if (twoWay) {
      for (const fold of this.#absentSince.keys()) {
        if (candidates.has(fold)) continue;
        const settlement = this.#custody.byFold(this.#ws, fold);
        if (settlement !== null) candidates.set(fold, settlement.relPath);
      }
    }
    for (const [fold, { relPath, status }] of this.#reported) {
      if (!twoWay && status.kind === 'waiting-for-connection') candidates.delete(fold);
      else if (status.kind !== 'held') candidates.set(fold, relPath);
    }
    for (const hold of keptCopies) candidates.delete(pathFold(hold.relPath));
    const observations = await mapWithConcurrency(
      [...candidates],
      OBSERVE_WIDTH,
      async ([fold, relPath]) => ({
        fold,
        relPath,
        state: await this.#offlineState(fold, relPath),
      }),
    );
    const missing = new Map<PathFold, AssetId>();
    if (twoWay) {
      const renameHeld = new Set(
        keptCopies.flatMap((hold) =>
          hold.subject.kind === 'asset' && hold.fingerprint.kind === 'rename'
            ? [hold.subject.assetId]
            : [],
        ),
      );
      for (const { fold, state } of observations) {
        if (state.kind !== 'absent') continue;
        const settlement = this.#custody.byFold(this.#ws, fold);
        if (settlement !== null && settlement.hints !== null && !renameHeld.has(settlement.assetId))
          missing.set(fold, settlement.assetId);
      }
    }
    const spellingOf = this.#diskSpellingReader();
    const renamedSources = new Set<PathFold>();
    for (const { fold, relPath, state } of observations) {
      if (state.kind === 'pending') {
        if (twoWay && !state.settledHere && (await spellingOf(relPath)) !== relPath) {
          this.#observedAbsent(fold);
          continue;
        }
        const source =
          twoWay && !state.settledHere
            ? await this.#offlineRenameSource(
                relPath,
                state.hints,
                missing,
                renamedSources,
                spellingOf,
              )
            : undefined;
        if (source === undefined) {
          this.#report(relPath, WAITING_FOR_CONNECTION);
        } else if (this.#operationAbandoned(fold, source.assetId)) {
          renamedSources.add(source.relPathFold);
        } else {
          renamedSources.add(source.relPathFold);
          const superseded = this.#reported.get(source.relPathFold);
          this.#report(
            relPath,
            {
              kind: 'pending-rename',
              from:
                superseded?.status.kind === 'pending-rename' &&
                superseded.pendingAssetId === source.assetId
                  ? superseded.status.from
                  : cloudSpelling(source),
            },
            source.assetId,
          );
        }
      } else if (
        state.kind === 'settled' &&
        isPendingFileOperation(this.#reported.get(fold)?.status) &&
        !this.#fileOperationAwaitsListing(fold)
      ) {
        this.#reportGone(fold);
      }
    }
    for (const { fold, relPath, state } of observations) {
      if (state.kind !== 'absent') continue;
      const missingAsset = missing.get(fold);
      if (
        missingAsset !== undefined &&
        !renamedSources.has(fold) &&
        !this.#operationAbandoned(fold, missingAsset)
      ) {
        this.#breakLineage(fold);
        this.#report(relPath, PENDING_DELETE, missingAsset);
      } else if (!renamedSources.has(fold) && this.#fileOperationAwaitsListing(fold)) {
        this.#breakLineage(fold);
      } else if (
        missingAsset !== undefined ||
        this.#reported.get(fold)?.status.kind !== 'waiting-for-connection'
      ) {
        this.#observedAbsent(fold);
      }
    }
    await this.#reportDrained();
  }

  #fileOperationAwaitsListing(fold: PathFold): boolean {
    const reported = this.#reported.get(fold);
    if (reported?.pendingAssetId === undefined) return false;
    const settled = this.#custody.byAssetId(this.#ws, reported.pendingAssetId);
    return reported.status.kind === 'pending-rename'
      ? settled?.relPath === reported.relPath
      : settled === null;
  }

  async #offlineRenameSource(
    relPath: RelPath,
    hints: StatHints,
    missing: ReadonlyMap<PathFold, AssetId>,
    renamed: ReadonlySet<PathFold>,
    spellingOf: (path: RelPath) => Promise<RelPath>,
  ): Promise<AssetSettlement | undefined> {
    for (const settlement of this.#custody.byInode(this.#ws, hints.ino)) {
      if (renamed.has(settlement.relPathFold) || !sameStatHints(settlement.hints, hints)) continue;
      if (
        missing.has(settlement.relPathFold) ||
        (isLeafFullCaseVariant(settlement.relPath, relPath) &&
          (await spellingOf(settlement.relPath)) === relPath)
      )
        return settlement;
    }
    return undefined;
  }

  async #offlineState(fold: PathFold, relPath: RelPath): Promise<OfflineState> {
    if (this.#custody.holdFor(this.#ws, { kind: 'path', fold }) !== null)
      return { kind: 'unobserved' };
    const unverified = this.#progress.get(fold)?.knowledge.kind === 'unverified';
    const created = (this.#custody.uploadAt(this.#ws, fold)?.server ?? null) !== null;
    if (created && !unverified && !this.#inherited.has(fold)) return { kind: 'unobserved' };
    let probe: DiskProbe;
    try {
      probe = await this.#fs.lstat(join(this.#boundFolder, relPath));
    } catch (err) {
      this.#log.warn({ err: asError(err) }, 'an asset path could not be observed');
      return { kind: 'unobserved' };
    }
    if (probe.kind === 'absent') return probe;
    if (probe.kind !== 'file') return { kind: 'unobserved' };
    if (unverified) this.#report(relPath, UNVERIFIED);
    if (created || unverified) return { kind: 'unobserved' };
    this.#observedPresent(fold, probe.hints);
    const settlement = this.#custody.byFold(this.#ws, fold);
    return settlement !== null && sameStatHints(settlement.hints, probe.hints)
      ? { kind: 'settled' }
      : { kind: 'pending', hints: probe.hints, settledHere: settlement !== null };
  }

  async stop(): Promise<void> {
    this.#stopped = true;
    if (this.#kickTimer !== null) {
      clearTimeout(this.#kickTimer);
      this.#kickTimer = null;
    }
    this.#wakeAtMs.length = 0;
    this.#nudged.clear();
    this.#abort.abort(new Error('asset lane stopped'));
    await Promise.allSettled([...this.#inFlight, this.#links.stop()]);
  }

  #kick(delayMs: number): void {
    this.#wakeAt(this.#now() + delayMs);
  }

  #wakeAt(at: number): void {
    if (this.#stopped) return;
    const later = this.#wakeAtMs.findIndex((wake) => wake >= at);
    if (later === -1) this.#wakeAtMs.push(at);
    else if (this.#wakeAtMs[later] !== at) this.#wakeAtMs.splice(later, 0, at);
    this.#armKick();
  }

  #armKick(): void {
    const next = this.#wakeAtMs[0];
    if (next === undefined) return;
    const now = this.#now();
    if (this.#kickTimer !== null && next >= this.#kickAtMs && this.#kickAtMs > now) return;
    if (this.#kickTimer !== null) clearTimeout(this.#kickTimer);
    this.#kickAtMs = next;
    this.#kickTimer = setTimeout(
      () => {
        const due = this.#now();
        this.#kickTimer = null;
        this.#kickAtMs = Number.POSITIVE_INFINITY;
        while ((this.#wakeAtMs[0] ?? Number.POSITIVE_INFINITY) <= due) this.#wakeAtMs.shift();
        this.#armKick();
        void this.#schedule(() => this.#tickWithLatestManifest()).catch((err) => {
          if (isSafetyRefusal(err)) return;
          this.#log.error({ err: asError(err) }, 'a kicked asset tick failed');
        });
      },
      Math.max(0, next - now),
    );
    this.#kickTimer.unref?.();
  }

  async #tickWithLatestManifest(): Promise<void> {
    const manifest = this.#manifest;
    if (manifest !== null) await this.#tickWith(manifest);
    else if (this.#offline) await this.#reportOffline();
  }

  #scope(
    { records, byId, listedAtEpoch }: Manifest,
    settlements: readonly AssetSettlement[],
    holds: readonly AssetHold[],
  ): Map<PathFold, RelPath> {
    const scope = new Map<PathFold, RelPath>();
    const changedSinceListing = (assetId: AssetId): boolean =>
      (this.#cloudTouchedAtEpoch.get(assetId) ?? 0) > listedAtEpoch;
    const settledIds = new Set(settlements.map((s) => s.assetId));
    for (const record of records) {
      if (this.#fullScope || !settledIds.has(record.assetId)) {
        scope.set(pathFold(record.path), record.path);
      }
    }
    for (const [fold, relPath] of this.#dirty) scope.set(fold, relPath);
    for (const [fold, relPath] of this.#watching) scope.set(fold, relPath);
    for (const [fold, twin] of this.#formTwins) scope.set(fold, twin.stored);
    for (const hold of holds) {
      const fold = pathFold(hold.relPath);
      if (hold.fingerprint.kind !== 'rename' || !scope.has(fold)) scope.set(fold, hold.relPath);
    }
    for (const upload of this.#uploadRows.values()) scope.set(upload.relPathFold, upload.relPath);
    for (const settlement of settlements) {
      const record = byId.get(settlement.assetId);
      const moved = record !== undefined && movedInCloud(settlement, record);
      const differs =
        (record === undefined && !changedSinceListing(settlement.assetId)) ||
        (record !== undefined && !cloudBytesSame(settlement, record)) ||
        moved ||
        settlement.hints === null ||
        this.#absentSince.has(settlement.relPathFold);
      if (moved && !scope.has(pathFold(record.path))) scope.set(pathFold(record.path), record.path);
      const drains = this.#mode === 'upload-only';
      if (this.#fullScope || drains || differs || scope.has(settlement.relPathFold)) {
        scope.set(settlement.relPathFold, settlement.relPath);
      }
    }
    return scope;
  }

  #yieldToDocuments(
    scope: Map<PathFold, RelPath>,
    docClaimed: ReadonlySet<PathFold>,
    settled: SettledView,
  ): void {
    for (const fold of scope.keys()) {
      if (!docClaimed.has(fold) || settled.byFold.has(fold) || this.#uploadRows.has(fold)) continue;
      scope.delete(fold);
      this.#watching.delete(fold);
      this.#waits.delete(fold);
      this.#settling.delete(fold);
      this.#digests.delete(fold);
      this.#unsettledSince.delete(fold);
      if (this.#reported.has(fold)) this.#reportGone(fold);
    }
  }

  #reusableWaits(
    records: readonly AssetRecord[],
    settled: SettledView,
    holds: readonly AssetHold[],
  ): Map<PathFold, AssetObservation> {
    const reusable = new Map<PathFold, AssetObservation>();
    if (this.#fullScope) return reusable;
    const recordFolds = new Set(records.map((record) => pathFold(record.path)));
    const heldFolds = new Set(holds.map((hold) => pathFold(hold.relPath)));
    for (const [fold, observation] of this.#waits) {
      if (
        this.#watching.get(fold) !== observation.relPath ||
        this.#dirty.has(fold) ||
        this.#touched.has(fold) ||
        settled.byFold.has(fold) ||
        this.#uploadRows.has(fold) ||
        recordFolds.has(fold) ||
        heldFolds.has(fold) ||
        this.#formTwins.has(fold) ||
        this.#nudged.has(fold) ||
        this.#lineage.has(fold) ||
        this.#churn.has(fold) ||
        this.#churnHeld.has(fold) ||
        this.#pathHeld.has(fold)
      ) {
        continue;
      }
      reusable.set(fold, observation);
    }
    return reusable;
  }

  #rememberWaits(disk: ReadonlyMap<PathFold, AssetObservation>, settled: SettledView): void {
    this.#waits.clear();
    for (const [fold, relPath] of this.#watching) {
      const observation = disk.get(fold);
      if (
        observation?.relPath === relPath &&
        observation.state.kind === 'present' &&
        observation.state.digest.kind === 'known' &&
        !settled.byFold.has(fold)
      ) {
        this.#waits.set(fold, observation);
      }
    }
  }

  async #observe(
    scope: ReadonlyMap<PathFold, RelPath>,
    settled: SettledView,
    now: number,
    touched: ReadonlySet<PathFold>,
  ): Promise<Map<PathFold, AssetObservation>> {
    const disk = new Map<PathFold, AssetObservation>();
    let echoHits = 0;
    await mapWithConcurrency([...scope], OBSERVE_WIDTH, async ([fold, relPath]) => {
      const state = await this.#observeOne(fold, relPath, settled, now);
      if (state?.kind !== 'settling') this.#unsettledSince.delete(fold);
      if (state === null) return;
      disk.set(fold, { relPath, fold, state });
      const settlement = settled.byFold.get(fold);
      if (
        touched.has(fold) &&
        state.kind === 'present' &&
        settlement !== undefined &&
        sameStatHints(settlement.hints, state.hints)
      ) {
        echoHits++;
      }
    });
    countAssetEchoHits(echoHits);
    return disk;
  }

  async #observeOne(
    fold: PathFold,
    relPath: RelPath,
    settled: SettledView,
    now: number,
  ): Promise<DiskState | null> {
    const admitted = this.#recheckAdmission(relPath);
    if (admitted.kind === 'unavailable') {
      this.#dirty.set(fold, relPath);
      return null;
    }
    if (admitted.kind === 'excluded') this.#reportGone(fold);
    let probe: DiskProbe;
    try {
      probe = await this.#fs.lstat(join(this.#boundFolder, relPath));
    } catch (err) {
      this.#log.warn({ err: asError(err) }, 'an asset path could not be observed');
      return admitted.kind === 'admitted' ? null : { kind: 'excluded', free: false };
    }
    if (admitted.kind === 'excluded') return { kind: 'excluded', free: probe.kind === 'absent' };
    const settlement = settled.byFold.get(fold);
    const upload = this.#uploadRows.get(fold);
    if (probe.kind === 'absent') {
      const since = this.#absentSince.get(fold) ?? now;
      this.#absentSince.set(fold, since);
      if (now - since < this.#pairWindowMs) this.#wakeAt(since + this.#pairWindowMs);
      this.#settling.delete(fold);
      this.#digests.delete(fold);
      this.#watching.delete(fold);
      this.#churn.delete(fold);
      if (this.#reported.get(fold)?.status.kind === 'pending-delete') this.#breakLineage(fold);
      else this.#observedAbsent(fold);
      return { kind: 'absent', absentForMs: now - since };
    }
    this.#absentSince.delete(fold);
    if (probe.kind !== 'file') {
      this.#watching.delete(fold);
      return { kind: 'symlink' };
    }
    const { hints } = probe;
    if (this.#reported.get(fold)?.status.kind === 'pending-delete') this.#reportGone(fold);
    this.#observedPresent(fold, hints);
    if (this.#progress.get(fold)?.knowledge.kind === 'unverified')
      this.#report(relPath, UNVERIFIED);
    const oversize = hints.size > this.#limits.maxSize;
    const candidate = this.#digests.get(fold);
    if (candidate !== undefined && !sameStatHints(candidate.hints, hints)) {
      this.#digests.delete(fold);
      const publication = this.#safety?.admit('asset-upload-start', { relPath });
      if (
        !oversize &&
        publication?.kind === 'refused' &&
        publication.refusal.phase === 'settling' &&
        candidate.sha256 !== settlement?.sha256 &&
        candidate.sha256 !== upload?.sha256
      )
        this.#abandonedAttempt(fold, relPath);
    }
    if (oversize) this.#leaveChurn(fold);
    else if (this.#churnWaits(fold, relPath, hints, now)) return { kind: 'settling' };
    if (settlement !== undefined && sameStatHints(settlement.hints, hints)) {
      this.#churn.delete(fold);
      this.#watching.delete(fold);
      const owed = this.#settledReportOwed(fold);
      if (owed !== undefined) this.#reportSettled(owed, settlement.relPath);
      this.#endNudge(fold, 'already-synced');
      return { kind: 'present', hints, digest: { kind: 'known', sha256: settlement.sha256 } };
    }
    if (upload !== undefined && sameStatHints(upload.hints, hints)) {
      this.#watching.delete(fold);
      return { kind: 'present', hints, digest: { kind: 'known', sha256: upload.sha256 } };
    }
    this.#watching.set(fold, relPath);
    const renamed = settled.byInode(hints.ino).find((known) => sameStatHints(known.hints, hints));
    if (renamed !== undefined) {
      return { kind: 'present', hints, digest: { kind: 'known', sha256: renamed.sha256 } };
    }
    const known = this.#knownDigest(fold, hints);
    if (known !== null) {
      return { kind: 'present', hints, digest: { kind: 'known', sha256: known } };
    }
    if (oversize && this.#pathHeld.has(fold)) return this.#heldOnSize(fold, hints);
    const verdict = observeSettling(
      this.#settling.get(fold) ?? null,
      hints,
      now,
      this.#stabilityMs,
    );
    this.#settling.set(fold, verdict.state);
    if (verdict.kind === 'settling') {
      const since = this.#pathHeld.has(fold) ? now : (this.#unsettledSince.get(fold) ?? now);
      if (now - since >= SETTLING_WINDOWS_PER_ATTEMPT * this.#stabilityMs) {
        if (oversize) return this.#heldOnSize(fold, hints);
        this.#abandonedAttempt(fold, relPath);
        return { kind: 'settling' };
      }
      this.#unsettledSince.set(fold, since);
      this.#dirty.set(fold, relPath);
      this.#kick(Math.max(0, verdict.lookAgainAtMs - now));
      if (!awaitsRetry(this.#reported.get(fold)?.status)) this.#report(relPath, SETTLING);
      return { kind: 'settling' };
    }
    return { kind: 'present', hints, digest: oversize ? { kind: 'oversize' } : { kind: 'unread' } };
  }

  #heldOnSize(fold: PathFold, hints: StatHints): DiskState {
    this.#settling.delete(fold);
    this.#unsettledSince.delete(fold);
    return { kind: 'present', hints, digest: { kind: 'oversize' } };
  }

  #leaveChurn(fold: PathFold): void {
    this.#churn.delete(fold);
    if (this.#churnHeld.has(fold)) this.#releaseHold({ kind: 'path', fold });
  }

  #churnWaits(fold: PathFold, relPath: RelPath, hints: StatHints, now: number): boolean {
    let churn = this.#churn.get(fold);
    if (churn === undefined) {
      if (!this.#churnHeld.has(fold)) return false;
      churn = {
        attempts: this.#churnWindows.attempts,
        waitUntilMs: 0,
        held: true,
        hints,
        changedAtMs: now,
      };
      this.#churn.set(fold, churn);
    }
    if (churn.hints === null || !sameStatHints(churn.hints, hints)) {
      churn.hints = hints;
      churn.changedAtMs = now;
    }
    if (churn.held) {
      const quietAtMs = churn.changedAtMs + this.#churnWindows.quietMs;
      if (now >= quietAtMs) {
        this.#releaseHold({ kind: 'path', fold });
        this.#churn.delete(fold);
        return false;
      }
      this.#watching.set(fold, relPath);
      this.#kick(quietAtMs - now);
      return true;
    }
    if (now >= churn.waitUntilMs) return false;
    this.#watching.set(fold, relPath);
    this.#kick(churn.waitUntilMs - now);
    if (!awaitsRetry(this.#reported.get(fold)?.status)) this.#report(relPath, RETRYING);
    return true;
  }

  #abandonedAttempt(fold: PathFold, relPath: RelPath): void {
    this.#unsettledSince.delete(fold);
    if (this.#stopped || this.#absentSince.has(fold)) return;
    const now = this.#now();
    const churn = this.#churn.get(fold) ?? {
      attempts: 0,
      waitUntilMs: 0,
      held: false,
      hints: null,
      changedAtMs: now,
    };
    this.#churn.set(fold, churn);
    churn.attempts += 1;
    churn.hints = null;
    churn.changedAtMs = now;
    this.#watching.set(fold, relPath);
    if (churn.attempts < this.#churnWindows.attempts) {
      const waitMs = this.#churnWindows.firstWaitMs * 2 ** (churn.attempts - 1);
      churn.waitUntilMs = now + waitMs;
      this.#report(relPath, RETRYING);
      this.#kick(waitMs);
      return;
    }
    churn.held = true;
    churn.waitUntilMs = 0;
    this.#openHold({
      subject: { kind: 'path', fold },
      relPath,
      reason: 'changes-too-often',
      fingerprint: {
        kind: 'churn',
        lastSyncedMs: this.#custody.byFold(this.#ws, fold)?.hints?.mtimeMs ?? null,
        attempts: churn.attempts,
      },
      firstSeenMs: now,
    });
    this.#project();
    this.#kick(this.#churnWindows.quietMs);
  }

  #knownDigest(fold: PathFold, hints: StatHints): Sha256Hex | null {
    const cached = this.#digests.get(fold);
    if (cached !== undefined && sameStatHints(cached.hints, hints)) return cached.sha256;
    const nudge = this.#nudged.get(fold);
    if (nudge === undefined) return null;
    if (sameStatHints(nudge.hints, hints)) return nudge.sha256;
    this.#endNudge(fold, 'changed');
    return null;
  }

  #endNudge(fold: PathFold, outcome: UploadNudgeOutcome): void {
    const nudge = this.#nudged.get(fold);
    if (nudge === undefined) return;
    this.#nudged.delete(fold);
    if (!nudge.createSent) recordUploadNudge(nudge.receivedAtMs, this.#now(), outcome);
  }

  async #observePairingTargets(
    disk: Map<PathFold, AssetObservation>,
    settled: SettledView,
    now: number,
  ): Promise<void> {
    const extra = new Map<PathFold, RelPath>();
    for (const observation of disk.values()) {
      if (observation.state.kind !== 'present' || settled.byFold.has(observation.fold)) continue;
      for (const settlement of settled.byInode(observation.state.hints.ino)) {
        if (!disk.has(settlement.relPathFold))
          extra.set(settlement.relPathFold, settlement.relPath);
      }
    }
    if (extra.size === 0) return;
    const more = await this.#observe(extra, settled, now, new Set());
    for (const [fold, observation] of more) disk.set(fold, observation);
  }

  async #spellings(
    records: readonly AssetRecord[],
    disk: ReadonlyMap<PathFold, AssetObservation>,
    settled: SettledView,
  ): Promise<Pick<PlanNames, 'caseRenames' | 'diskSpellings' | 'settledAliases'>> {
    const spellingOf = this.#diskSpellingReader();
    const caseRenames = new Map<PathFold, AssetId>();
    for (const observation of disk.values()) {
      if (observation.state.kind !== 'present' || settled.byFold.has(observation.fold)) continue;
      if (
        this.#reported.get(observation.fold)?.status.kind === 'pending-rename' &&
        (await spellingOf(observation.relPath)) !== observation.relPath
      )
        this.#reportGone(observation.fold);
      for (const settlement of settled.byInode(observation.state.hints.ino)) {
        if (!isLeafFullCaseVariant(settlement.relPath, observation.relPath)) continue;
        if ((await spellingOf(settlement.relPath)) === settlement.relPath) continue;
        caseRenames.set(observation.fold, settlement.assetId);
      }
    }
    const diskSpellings = new Map<PathFold, RelPath>();
    for (const record of records) {
      if (settled.ids.has(record.assetId)) continue;
      const fold = pathFold(record.path);
      if (disk.get(fold)?.state.kind !== 'present') continue;
      const spelling = await spellingOf(record.path);
      if (spelling !== record.path) diskSpellings.set(fold, spelling);
    }
    const settledAliases = new Map<AssetId, RelPath>();
    for (const settlement of settled.byFold.values()) {
      const observation = disk.get(settlement.relPathFold);
      if (observation?.state.kind !== 'present') continue;
      const sharing = settled
        .byInode(observation.state.hints.ino)
        .filter((other) => other.relPathFold !== settlement.relPathFold);
      if (sharing.length === 0) continue;
      const spelling = await spellingOf(settlement.relPath);
      const holder = sharing.find((other) => other.relPath === spelling);
      if (holder !== undefined) settledAliases.set(settlement.assetId, holder.relPath);
    }
    return { caseRenames, diskSpellings, settledAliases };
  }

  async #renameRecovered(holds: readonly AssetHold[]): Promise<ReadonlySet<AssetId>> {
    const recovered = new Set<AssetId>();
    for (const hold of holds) {
      if (hold.subject.kind !== 'asset' || hold.fingerprint.kind !== 'rename') continue;
      const settlement = this.#custody.byAssetId(this.#ws, hold.subject.assetId);
      if (settlement === null) continue;
      try {
        const back = await this.#listedFile(settlement.relPath);
        if (
          back !== null &&
          ((settlement.hints !== null && back.ino === settlement.hints.ino) ||
            !(await this.#heldNameOccupied(hold.relPath)))
        ) {
          recovered.add(hold.subject.assetId);
        }
      } catch (err) {
        this.#log.warn(
          { err: asError(err) },
          'a file could not be checked against its folder listing',
        );
      }
    }
    return recovered;
  }

  async #dropSpellingAliases(
    disk: Map<PathFold, AssetObservation>,
    settled: SettledView,
    records: readonly AssetRecord[],
  ): Promise<void> {
    const cloudPaths = new Set(records.map((record) => pathFold(record.path)));
    const byInode = new Map<FileId, AssetObservation[]>();
    for (const observation of disk.values()) {
      if (observation.state.kind !== 'present') continue;
      const ino = observation.state.hints.ino;
      byInode.set(ino, [...(byInode.get(ino) ?? []), observation]);
    }
    const listed = new Map<PathFold, boolean>();
    const isListed = async (observation: AssetObservation): Promise<boolean> => {
      let known = listed.get(observation.fold);
      if (known === undefined) {
        known = (await this.#listedFile(observation.relPath)) !== null;
        listed.set(observation.fold, known);
      }
      return known;
    };
    const shared = [...byInode.values()].filter((group) => group.length > 1).flat();
    for (const observation of shared) {
      if (
        observation.state.kind !== 'present' ||
        settled.byFold.has(observation.fold) ||
        cloudPaths.has(observation.fold)
      )
        continue;
      const ino = observation.state.hints.ino;
      const twins = (byInode.get(ino) ?? []).filter(
        (other) =>
          other.fold !== observation.fold &&
          cloudEquivalent(other.relPath, observation.relPath) &&
          pathFold(splitRelPath(other.relPath).folder) !==
            pathFold(splitRelPath(observation.relPath).folder),
      );
      if (twins.length === 0) continue;
      try {
        if (await isListed(observation)) continue;
        let twinListed = false;
        for (const twin of twins) if (await isListed(twin)) twinListed = true;
        if (!twinListed) continue;
      } catch (err) {
        this.#log.warn(
          { err: asError(err) },
          'a file could not be checked against its folder listing',
        );
        continue;
      }
      disk.delete(observation.fold);
      this.#watching.delete(observation.fold);
      const reported = this.#reported.get(observation.fold);
      if (reported !== undefined && reported.status.kind !== 'held')
        this.#reportGone(observation.fold);
    }
  }

  async #listedSpelling(relPath: RelPath): Promise<ListedSpelling> {
    let listed = this.#boundFolder;
    let requested = this.#boundFolder;
    for (const segment of relPath.split('/')) {
      const names = await this.#fs.entries(listed);
      if (names === null) return { kind: 'unlisted' };
      const fold = pathFold(segment);
      const [entry, ...others] = names.includes(segment)
        ? [segment]
        : names.filter((name) => pathFold(name) === fold);
      if (entry === undefined) return { kind: 'unlisted' };
      if (others.length > 0) return { kind: 'ambiguous' };
      listed = join(listed, entry);
      requested = join(requested, segment);
    }
    return { kind: 'listed', listed, requested };
  }

  async #listedFile(relPath: RelPath): Promise<StatHints | null> {
    const spelling = await this.#listedSpelling(relPath);
    if (spelling.kind !== 'listed') return null;
    const { listed, requested } = spelling;
    const probe = await this.#fs.lstat(listed);
    if (probe.kind !== 'file') return null;
    if (listed === requested) return probe.hints;
    const resolved = await this.#fs.lstat(requested);
    return resolved.kind === 'file' && resolved.hints.ino === probe.hints.ino ? probe.hints : null;
  }

  async #heldNameOccupied(relPath: RelPath): Promise<boolean> {
    const spelling = await this.#listedSpelling(relPath);
    if (spelling.kind !== 'listed') return spelling.kind === 'ambiguous';
    const { listed, requested } = spelling;
    if ((await this.#fs.lstat(listed)).kind === 'file') return true;
    return listed !== requested && (await this.#fs.lstat(requested)).kind === 'file';
  }

  #diskSpellingReader(): (relPath: RelPath) => Promise<RelPath> {
    const listings = new Map<string, Promise<readonly string[] | null>>();
    return async (relPath) => {
      const { folder, name } = splitRelPath(relPath);
      let listing = listings.get(folder);
      if (listing === undefined) {
        listing = this.#fs.entries(join(this.#boundFolder, folder));
        listings.set(folder, listing);
      }
      let names: readonly string[] | null;
      try {
        names = await listing;
      } catch (err) {
        this.#log.warn({ err: asError(err) }, 'a folder could not be listed to check a spelling');
        return relPath;
      }
      const fold = pathFold(name);
      if (names === null || names.some((entry) => pathFold(entry) === fold)) return relPath;
      const caseVariants = names.filter((entry) => cloudEquivalent(entry, name));
      const fullFold = fullCaseFold(name);
      const variants =
        caseVariants.length > 0
          ? caseVariants
          : names.filter((entry) => fullCaseFold(entry) === fullFold);
      const [only] = variants;
      if (variants.length !== 1 || only === undefined) return relPath;
      return (folder === '' ? only : `${folder}/${only}`) as RelPath;
    };
  }

  async #planWithDigests(
    manifest: Manifest,
    disk: Map<PathFold, AssetObservation>,
    names: PlanNames,
    settlements: readonly AssetSettlement[],
    now: number,
  ): Promise<{ readonly plan: AssetPlan; readonly partial: boolean }> {
    let plan = planAssetTick(this.#planInput(manifest, disk, names, settlements, now));
    let partial = false;
    for (let round = 0; round < DIGEST_ROUNDS && plan.wantDigest.length > 0; round++) {
      partial = (await this.#digest(plan.wantDigest, disk, now)) || partial;
      plan = planAssetTick(this.#planInput(manifest, disk, names, settlements, now));
    }
    return { plan, partial };
  }

  #planInput(
    manifest: Manifest,
    disk: ReadonlyMap<PathFold, AssetObservation>,
    { docClaimed, caseRenames, diskSpellings, settledAliases, renameRecovered }: PlanNames,
    settlements: readonly AssetSettlement[],
    now: number,
  ): AssetPlanInput {
    const busyIds = new Set(this.#busyIds);
    for (const [assetId, backoff] of this.#assetBackoff) {
      if (now < backoff.untilMs) busyIds.add(assetId);
    }
    for (const assetId of this.#renameHeld.values()) busyIds.add(assetId);
    const busyFolds = new Set(this.#busyFolds);
    const unresolvedRemovals = this.#unresolvedRemovals();
    for (const fold of unresolvedRemovals) busyFolds.add(fold);
    const uploadViews: UploadView[] = [];
    for (const row of this.#custody.uploads(this.#ws)) {
      busyFolds.add(row.relPathFold);
      if (row.intent.kind === 'replace') busyIds.add(row.intent.assetId);
      if (row.intent.kind === 'mint' && row.intent.supersedes !== null) {
        busyIds.add(row.intent.supersedes);
      }
      const progress = this.#progressOf(row.relPathFold);
      uploadViews.push({
        row,
        knowledge: progress.knowledge,
        sending: new Set(progress.sending),
        busy: progress.busy || unresolvedRemovals.has(row.relPathFold),
        uploaderRefused: progress.uploaderRefused,
      });
    }
    for (const [assetId, epoch] of this.#cloudTouchedAtEpoch) {
      if (epoch > manifest.listedAtEpoch) busyIds.add(assetId);
      else this.#cloudTouchedAtEpoch.delete(assetId);
    }
    const pathBackoffUntilMs = new Map<PathFold, number>();
    for (const [fold, backoff] of this.#pathBackoff) pathBackoffUntilMs.set(fold, backoff.untilMs);
    return {
      mode: this.#mode,
      now,
      actor: this.#actor,
      manifest: manifest.records,
      settlements,
      holds: this.#custody.holds(this.#ws),
      divergences: this.#custody.divergences(this.#ws),
      disk,
      busy: { assetIds: busyIds, folds: busyFolds },
      uploads: { leg: uploadLegAt(this.#leg, now), pathBackoffUntilMs },
      uploadViews,
      listedUploads: manifest.uploads,
      maxPartsPerUpload: this.#limits.maxConcurrentParts,
      docClaimed,
      cloudDocuments: manifest.documents,
      cloudNames: manifest.names,
      caseRenames,
      diskSpellings,
      settledAliases,
      renameRecovered,
      pairWindowMs: this.#pairWindowMs,
      budget: this.#budget,
      downloadsPausedUntilMs: this.#fetchesPausedUntilMs,
      uploadFirst: new Set(this.#nudged.keys()),
      drainMarked: new Set(this.#custody.drainMarks(this.#ws).map((mark) => mark.relPathFold)),
      linkedFolds: this.#mode === 'upload-only' ? this.#linkedFolds() : new Set(),
      principal: this.#plannedPrincipal(),
      hostNames: this.#hostNames,
    };
  }

  #linkedFolds(): Set<PathFold> {
    const folds = new Set(this.#links.leasedFolds());
    for (const fold of this.#unresolvedLinkFolds) folds.add(fold);
    for (const link of this.#custody.links(this.#ws)) {
      folds.add(link.relPathFold);
      folds.add(link.localFold);
    }
    return folds;
  }

  async #digest(
    wants: readonly RelPath[],
    disk: Map<PathFold, AssetObservation>,
    now: number,
  ): Promise<boolean> {
    let budget = this.#budget.digests.bytes;
    let partial = false;
    for (const relPath of wants) {
      const fold = pathFold(relPath);
      const observation = disk.get(fold);
      if (observation === undefined || observation.state.kind !== 'present') continue;
      if (budget <= 0) {
        partial = true;
        continue;
      }
      const { hints } = observation.state;
      const prior = this.#partials.get(fold);
      this.#partials.delete(fold);
      if (prior !== undefined && !sameStatHints(prior.hints, hints)) {
        this.#abandonedAttempt(fold, relPath);
        disk.set(fold, { ...observation, state: { kind: 'settling' } });
        continue;
      }
      const progress = prior ?? { hints, hash: createHash('sha256'), offset: 0 };
      try {
        const abs = this.#writeTarget(relPath);
        let short = false;
        while (progress.offset < hints.size && budget > 0) {
          const length = Math.min(DIGEST_CHUNK_BYTES, hints.size - progress.offset);
          const chunk = await this.#readAdmittedRange(relPath, abs, progress.offset, length);
          if (chunk.byteLength !== length) {
            short = true;
            break;
          }
          progress.hash.update(chunk);
          progress.offset += length;
          budget -= length;
        }
        const after = await this.#fs.lstat(abs);
        if (short || after.kind !== 'file' || !sameStatHints(after.hints, hints)) {
          this.#settling.set(fold, {
            signature: after.kind === 'file' ? after.hints : hints,
            sinceMs: now,
          });
          this.#dirty.set(fold, relPath);
          this.#kick(this.#stabilityMs);
          disk.set(fold, { ...observation, state: { kind: 'settling' } });
          if (after.kind === 'file') this.#abandonedAttempt(fold, relPath);
          continue;
        }
        if (progress.offset < hints.size) {
          this.#partials.set(fold, progress);
          partial = true;
          continue;
        }
        const sha256 = progress.hash.digest('hex') as Sha256Hex;
        this.#digests.set(fold, { hints, sha256 });
        disk.set(fold, {
          ...observation,
          state: { kind: 'present', hints, digest: { kind: 'known', sha256 } },
        });
      } catch (err) {
        this.#log.warn({ err: asError(err) }, 'an asset file could not be digested');
        disk.delete(fold);
      }
    }
    return partial;
  }

  async #execute(
    plan: AssetPlan,
    disk: ReadonlyMap<PathFold, AssetObservation>,
  ): Promise<{ readonly launched: number; readonly capped: boolean }> {
    let launched = 0;
    let capped = false;
    const retiredByMint = new Set(
      plan.steps.flatMap(({ action }) =>
        action.kind === 'mint' && action.supersedes !== null ? [action.supersedes] : [],
      ),
    );
    const group: UploadGroup = { members: [], bytes: 0 };
    try {
      for (const { action } of plan.steps) {
        if (this.#parked) break;
        if (action.kind === 'forget' && retiredByMint.has(action.assetId)) continue;
        const outcome = await withSpan(
          'daemon.asset.op',
          { attributes: { 'asset.op': action.kind } },
          async (span): Promise<AssetOpOutcome> => {
            let outcome: AssetOpOutcome;
            try {
              outcome = await this.#apply(action, disk, group);
              if (outcome === 'applied') this.#settledWrite(action);
            } catch (err) {
              if (isSafetyRefusal(err)) {
                this.#withdraw(action);
                outcome = 'skipped';
              } else {
                this.#isolate(err, action);
                outcome = 'failed';
              }
            }
            span.setAttribute('asset.outcome', outcome);
            return outcome;
          },
        );
        if (outcome === 'launched') launched++;
        if (outcome === 'capped') capped = true;
      }
    } finally {
      if (group.members.length > 0 && this.#publishGroup !== undefined) {
        this.#publishingGroup = true;
        const publish = this.#publishGroup;
        const run = Promise.all(group.members)
          .then((members) => publish(members.filter((member) => member !== null)))
          .finally(() => {
            this.#publishingGroup = false;
            this.#inFlight.delete(run);
            if (!this.#stopped) this.#kick(0);
          });
        this.#inFlight.add(run);
      }
    }
    return { launched, capped };
  }

  #settledWrite(action: AssetAction): void {
    const failed = failedSubject(action);
    if (failed !== null) this.#retireRefusals(failed.subject);
  }

  #retireRefusals(subject: HoldSubject): void {
    this.#writeRefusals.delete(assetStuckSubject(subject));
  }

  #isolate(err: unknown, action: AssetAction): void {
    if (err instanceof AssetAdmissionUnavailable) {
      this.#dirty.set(pathFold(err.relPath), err.relPath);
      this.#retryUnavailable(err.relPath, err.admission);
      return;
    }
    if (err instanceof AssetAdmissionRefused) {
      const failed = failedSubject(action);
      if (failed !== null) this.#dirty.set(pathFold(failed.relPath), failed.relPath);
      this.#log.info(
        { event: 'asset.admission-suspended', op: action.kind, reason: 'excluded' },
        'an attachment operation was suspended after its admission changed',
      );
      return;
    }
    const error = asError(err);
    this.#log.warn(
      { op: action.kind, err: error },
      'an asset action failed and was isolated from its siblings',
    );
    if (folderWideFailure(error) !== null) {
      this.#health.reportFolderWide(error, heldDownloadOf(action, this.#boundFolder));
      return;
    }
    const reason = isolatedHoldReason(error);
    if (reason === null) return;
    const failed = failedSubject(action);
    if (failed === null) return;
    const fold = pathFold(failed.relPath);
    const key = assetStuckSubject(failed.subject);
    const refusals = (this.#writeRefusals.get(key) ?? 0) + 1;
    this.#writeRefusals.set(key, refusals);
    if (failed.assetId !== null) this.#backoffAsset(failed.assetId);
    else this.#backoffPath(fold);
    if (clearsWithoutTheUser(error) && refusals <= this.#ladder.length) return;
    this.#openHold({
      subject: failed.subject,
      relPath: failed.relPath,
      reason,
      fingerprint: { kind: 'name', path: failed.relPath },
      firstSeenMs: this.#now(),
    });
  }

  #observedHints(
    disk: ReadonlyMap<PathFold, AssetObservation>,
    relPath: RelPath,
  ): StatHints | null {
    const state = disk.get(pathFold(relPath))?.state;
    return state?.kind === 'present' ? state.hints : null;
  }

  async #apply(
    action: AssetAction,
    disk: ReadonlyMap<PathFold, AssetObservation>,
    group: UploadGroup,
  ): Promise<AssetOpOutcome> {
    switch (action.kind) {
      case 'settle': {
        const prior = this.#custody.byAssetId(this.#ws, action.row.assetId);
        crossWith(this.#require('baseline-advance', { relPath: action.row.relPath }), () =>
          this.#custody.settle(this.#ws, action.row),
        );
        if (prior !== null && prior.relPathFold !== action.row.relPathFold) {
          const followed = this.#links.retarget(
            this.#custody.linksOf(this.#ws, prior.relPathFold),
            action.row.relPath,
            null,
            { fold: prior.relPathFold, sha256: prior.sha256 },
          );
          this.#custody.relocateLinks(this.#ws, followed, action.row.relPath);
        }
        this.#churn.delete(action.row.relPathFold);
        this.#reportInSyncWithoutUpload(action.row);
        return 'applied';
      }
      case 'forget':
        crossWith(this.#require('baseline-advance', {}), () =>
          this.#custody.forget(this.#ws, action.assetId),
        );
        return 'applied';
      case 'drain':
        return this.#drain(
          action.settlement,
          action.hints,
          this.#require('local-landing', { relPath: action.settlement.relPath }),
        );
      case 'open-hold':
        this.#openHold(action.hold);
        if (action.hold.reason === 'not-uploader') countOwnerHold('owner-check', this.#mode);
        return 'refused';
      case 'release-hold':
        this.#releaseHold(action.subject);
        return 'applied';
      case 'notice':
        if (
          action.reason === 'asset-rename-target-occupied' &&
          action.assetId !== null &&
          action.detail !== null
        )
          this.#abandonFileOperation(pathFold(action.detail), action.assetId);
        this.#noticeOnce(action.reason, action.assetId, action.relPath, action.detail);
        return 'applied';
      case 'move-local':
        return this.#moveLocal(
          action.settlement,
          action.from,
          action.to,
          this.#observedHints(disk, action.from),
          this.#require('local-landing', { relPath: action.to }),
        );
      case 'park-local':
        return this.#relocate(
          action.settlement,
          action.from,
          action.to,
          this.#observedHints(disk, action.from) ?? action.settlement.hints,
          this.#require('local-landing', { relPath: action.to }),
        );
      case 'trash-local':
        if (this.#health.diskFull()) return 'skipped';
        return this.#trashLocal(
          action.settlement,
          this.#observedHints(disk, action.settlement.relPath),
          this.#require('local-landing', { relPath: action.settlement.relPath }),
        );
      case 'materialize':
        if (action.cause === 'restore')
          this.#abandonFileOperation(pathFold(action.deletedNames.relPath), action.record.assetId);
        if (this.#health.diskFull()) return 'skipped';
        return this.#launchDownload(
          action,
          action.record.path,
          [pathFold(action.record.path)],
          (staging, fetched, landing) =>
            this.#commitMaterialize(
              action.record,
              action.occupant,
              staging,
              fetched,
              landing,
              action,
            ),
          () => this.#holdRecordName(action.record),
        );
      case 'redownload': {
        if (this.#health.diskFull()) return 'skipped';
        const expected = this.#observedHints(disk, action.at) ?? action.settlement.hints;
        return this.#launchDownload(
          action,
          action.at,
          [pathFold(action.at)],
          (staging, fetched, landing) =>
            this.#commitRedownload(action.record, action.at, expected, staging, fetched, landing),
        );
      }
      case 'diverge': {
        if (this.#health.diskFull()) return 'skipped';
        const expected = this.#observedHints(disk, action.at) ?? action.settlement.hints;
        return this.#launchDownload(
          action,
          action.at,
          [pathFold(action.at), pathFold(action.siblingRelPath)],
          (staging, fetched, landing) =>
            fetched.kind === 'received'
              ? this.#commitDiverge(action, expected, staging, fetched, landing)
              : this.#commitFetchMiss(action.record, fetched),
        );
      }
      case 'mint': {
        if (this.#admit('asset-upload-start', { relPath: action.relPath }) === null) {
          this.#withheld([action.relPath]);
          return 'skipped';
        }
        const row = this.#openUpload({
          relPath: action.relPath,
          cloudName: action.name,
          intent: { kind: 'mint', supersedes: action.supersedes },
          sha256: action.sha256,
          hints: action.hints,
        });
        countAssetStaged(this.#mode);
        return this.#launchCreate(row, group);
      }
      case 'replace':
        if (this.#admit('asset-upload-start', { relPath: action.at }) === null) {
          this.#withheld([action.at]);
          return 'skipped';
        }
        return this.#launchCreate(
          this.#openUpload({
            relPath: action.at,
            cloudName: action.record.path,
            intent: { kind: 'replace', assetId: action.record.assetId, ifMatch: action.ifMatch },
            sha256: action.sha256,
            hints: action.hints,
          }),
          group,
        );
      case 'upload-create':
        return this.#launchCreate(action.upload, group);
      case 'upload-status':
      case 'upload-part':
      case 'upload-complete':
      case 'upload-discard':
        return this.#launchUploadStep(action);
      case 'upload-drop':
        this.#forgetUpload(action.upload);
        this.#forgetGoneDrop(action.upload.relPathFold);
        this.#abandonedAttempt(action.upload.relPathFold, action.upload.relPath);
        return 'applied';
      case 'upload-exclude':
        return this.#excludeUpload(action.upload);
      case 'rename-remote': {
        const permit = this.#admit('remote-asset-rename', { relPath: action.to });
        if (permit === null) {
          this.#withheld([action.settlement.relPath, action.to]);
          return 'skipped';
        }
        return this.#launch(
          action,
          'path',
          {
            assetId: action.record.assetId,
            folds: [action.settlement.relPathFold, pathFold(action.to)],
          },
          (signal) =>
            crossWith(permit, () =>
              this.#http.renamePath(action.record.path, action.to, signal, action.record, () =>
                this.#assertAssetAdmitted(action.settlement.relPath, action.record.path, action.to),
              ),
            ),
          (outcome) =>
            this.#commitRenameRemote(action.settlement, action.record, action.to, outcome),
          { withdraw: () => this.#withheld([action.settlement.relPath]) },
        );
      }
      case 'tombstone-remote': {
        const permit = this.#admit('remote-asset-delete', {
          relPath: action.settlement.relPath,
        });
        if (permit === null) {
          this.#withheld([action.settlement.relPath]);
          return 'skipped';
        }
        return this.#launch(
          action,
          'path',
          { assetId: action.record.assetId, folds: [action.settlement.relPathFold] },
          (signal) =>
            crossWith(permit, () =>
              this.#http.deletePath(action.record.path, signal, action.record, () =>
                this.#assertAssetAdmitted(action.settlement.relPath, action.record.path),
              ),
            ),
          (outcome) => this.#commitTombstone(action.settlement, action.record, outcome),
        );
      }
    }
  }

  #launch<R>(
    action: AssetAction,
    pool: Pool,
    identity: Identity,
    job: (signal: AbortSignal) => Promise<R>,
    commit: (result: R) => Promise<void> | void,
    options: LaunchOptions<R> = {},
  ): AssetOpOutcome {
    if (this.#parked) return 'skipped';
    if (this.#pools[pool] >= this.#widths[pool]) return 'capped';
    const abandon = options.abandon ?? (async () => {});
    this.#pools[pool]++;
    if (identity.assetId !== null) this.#busyIds.add(identity.assetId);
    for (const fold of identity.folds) this.#busyFolds.add(fold);
    const release = (): void => {
      this.#pools[pool]--;
      if (identity.assetId !== null) this.#busyIds.delete(identity.assetId);
      for (const fold of identity.folds) this.#busyFolds.delete(fold);
    };
    const signal =
      options.cancellable === true
        ? AbortSignal.any([this.#abort.signal, this.#holdAbort.signal])
        : this.#abort.signal;
    const run = (async (): Promise<void> => {
      const settled = await job(signal).then(
        (result) => ({ ok: true as const, result }),
        (err: unknown) => ({ ok: false as const, err }),
      );
      if (this.#stopped || this.#abort.signal.aborted) {
        release();
        if (settled.ok) await abandon(settled.result);
        return;
      }
      const withdrawn = signal.aborted || (!settled.ok && isSafetyRefusal(settled.err));
      await this.#schedule(async () => {
        try {
          if (this.#stopped) {
            if (settled.ok) await abandon(settled.result);
            return;
          }
          if (withdrawn) {
            if (settled.ok) await abandon(settled.result);
            this.#withdraw(action, options.withdraw);
            return;
          }
          if (settled.ok) await commit(settled.result);
          else this.#isolate(settled.err, action);
        } catch (err) {
          if (isSafetyRefusal(err)) this.#withdraw(action, options.withdraw);
          else this.#isolate(err, action);
        } finally {
          release();
          this.#project();
          if (this.#wantsTick) {
            this.#wantsTick = false;
            this.#kick(0);
          }
        }
      });
    })();
    this.#inFlight.add(run);
    void run.finally(() => this.#inFlight.delete(run));
    return 'launched';
  }

  #writeTarget(relPath: RelPath): string {
    return resolveWriteTargetWithinFolder(relPath, this.#boundFolder, this.#hostNames);
  }

  async #drain(
    settlement: AssetSettlement,
    hints: StatHints,
    permit: SafetyPermit | undefined,
  ): Promise<AssetOpOutcome> {
    if (this.#drainHalted) return 'skipped';
    const mark = crossWith(permit, () =>
      this.#custody.atomically(() => {
        const marked = this.#custody.markDrain(this.#ws, {
          relPath: settlement.relPath,
          hints,
          markedMs: this.#now(),
        });
        this.#custody.forget(this.#ws, settlement.assetId);
        return marked;
      }),
    );
    this.#digests.delete(settlement.relPathFold);
    this.#cloudTouchedAtEpoch.delete(settlement.assetId);
    if (this.#haltsDrainAfter('forget')) return 'applied';
    await this.#finishDrain(mark, 'settled', permit);
    return 'applied';
  }

  async #finishDrain(
    mark: AssetDrainMark,
    trigger: DrainTrigger,
    permit: SafetyPermit | undefined,
  ): Promise<void> {
    if (!this.#drainable(mark)) return;
    const abs = this.#writeTarget(mark.relPath);
    const probe = await this.#fs.lstat(abs);
    if (probe.kind === 'file' && sameStatHints(probe.hints, mark.hints)) {
      if (!this.#drainable(mark)) return;
      await crossWith(permit, () => this.#fs.unlink(abs));
    }
    if (this.#haltsDrainAfter('unlink')) return;
    this.#custody.clearDrainMark(this.#ws, mark.relPathFold);
    countAssetDrained(trigger);
  }

  #drainable(mark: AssetDrainMark): boolean {
    const admission = this.#recheckAdmission(mark.relPath);
    if (admission.kind === 'excluded') this.#custody.clearDrainMark(this.#ws, mark.relPathFold);
    return admission.kind === 'admitted';
  }

  #haltsDrainAfter(step: DrainStep): boolean {
    if (this.#drainHaltAfter !== step) return false;
    this.#drainHalted = true;
    return true;
  }

  async #finishDrains(): Promise<void> {
    if (this.#mode !== 'upload-only' || this.#drainHalted) return;
    const launching = !this.#swept;
    if (launching) {
      this.#swept = true;
      await this.#sweepPublishTemps();
    }
    for (const mark of this.#custody.drainMarks(this.#ws)) {
      const permit = this.#admit('local-landing', { relPath: mark.relPath });
      if (permit === null) return;
      try {
        await this.#finishDrain(mark, 'resumed', permit);
        this.#failedDrains.delete(mark.relPathFold);
      } catch (err) {
        if (isSafetyRefusal(err)) return;
        countAssetDrainFailed();
        if (!this.#failedDrains.has(mark.relPathFold)) {
          this.#failedDrains.add(mark.relPathFold);
          this.#log.warn({ err: asError(err) }, 'an interrupted drain could not be finished');
        }
      }
      if (this.#drainHalted) return;
    }
    if (launching) await this.#recordStagedAtLaunch();
  }

  async #recordStagedAtLaunch(): Promise<void> {
    let staged: number;
    try {
      staged = (await this.#stagedFiles()).length;
    } catch (err) {
      this.#log.warn({ err: asError(err) }, 'the staging folder could not be counted at start');
      return;
    }
    recordStagedFiles(staged);
    this.#log.info(
      { event: 'asset.staging.swept', staged },
      'The staging folder was swept at start',
    );
  }

  async #sweepPublishTemps(): Promise<void> {
    const permit = this.#admit('staging-cleanup', {});
    if (permit === null) {
      this.#swept = false;
      return;
    }
    const swept = await sweepPublishTemps(this.#boundFolder, this.#now(), {
      path: { join },
      list: (folder) => this.#fs.list(folder),
      modifiedMs: async (absPath) => {
        const probe = await this.#fs.lstat(absPath);
        return probe.kind === 'file' ? probe.hints.mtimeMs : null;
      },
      remove: (absPath) => crossWith(permit, () => this.#fs.unlink(absPath)),
    });
    for (const { step, error } of swept.failures) {
      this.#log.warn(
        { err: asError(error) },
        step === 'list'
          ? 'the staging folder could not be listed for leftovers'
          : 'a leftover publish temp file could not be removed',
      );
    }
  }

  #launchDownload(
    action: Extract<AssetAction, { kind: 'materialize' | 'redownload' | 'diverge' }>,
    target: RelPath,
    folds: readonly PathFold[],
    commit: (
      staging: string,
      fetched: AssetFetchOutcome,
      landing: SafetyPermit | undefined,
    ) => Promise<void> | void,
    nameRefused: (error: unknown) => void = (error) => {
      throw error;
    },
  ): AssetOpOutcome {
    const landing = this.#admit('local-landing', { relPath: target });
    if (landing === null) {
      this.#withheld([target]);
      return 'skipped';
    }
    return this.#launch(
      action,
      'fetch',
      { assetId: action.record.assetId, folds },
      (signal) =>
        this.#download(
          action.record,
          target,
          action.kind === 'materialize' ? NEW_FILE_MODE : OWNER_ONLY_MODE,
          signal,
          landing,
        ),
      async (staged) => {
        if (staged.kind === 'name-refused') {
          nameRefused(staged.error);
          return;
        }
        try {
          await commit(staged.staging, staged.fetched, staged.landing);
        } finally {
          await this.#discard(staged.staging);
        }
      },
      { abandon: (staged) => this.#discardStaged(staged), cancellable: true },
    );
  }

  async #download(
    record: AssetRecord,
    target: RelPath,
    mode: number,
    signal: AbortSignal,
    landing: SafetyPermit | undefined,
  ): Promise<StagedFetch> {
    let staging: string | null = null;
    try {
      const abs = this.#writeTarget(target);
      const into = atomicTempPath(abs);
      staging = into;
      const fetched = await this.#http.fetchRecord(
        record,
        async (body) => {
          await sweepStaleAtomicTemps(abs);
          await this.#writeStaging(into, body, mode, landing);
        },
        signal,
      );
      return { kind: 'staged', staging: into, fetched, landing };
    } catch (error) {
      if (staging !== null) await this.#discard(staging);
      if (isNameRefusal(error)) return { kind: 'name-refused', error };
      throw error;
    }
  }

  async #writeStaging(
    into: string,
    body: AsyncIterable<Uint8Array>,
    mode: number,
    landing: SafetyPermit | undefined,
  ): Promise<void> {
    const created = (ino: FileId): void => this.#staging.created(into, ino);
    if (landing === undefined) {
      this.#staging.begin(into);
      await this.#fs.writeChunks(into, body, mode, created);
      return;
    }
    this.#ownDirectory?.(dirname(into));
    await ensureDirectoryInRoot(landing, this.#boundFolder, dirname(into));
    this.#staging.begin(into);
    const fs = this.#fs;
    await landing.cross(() =>
      fs.createChunks === undefined
        ? createChunksInExistingFolder(into, body, mode, created)
        : fs.createChunks(into, body, mode, created),
    );
  }

  async #discardStaged(staged: StagedFetch | null): Promise<void> {
    if (staged?.kind === 'staged') await this.#discard(staged.staging);
  }

  async #replaceWithStaged(
    staging: string,
    abs: string,
    mode: number,
    landing: SafetyPermit | undefined,
    assertAdmitted: () => void,
  ): Promise<StatHints> {
    assertAdmitted();
    await this.#fs.chmod(staging, mode);
    const staged = await this.#stagedHints(staging);
    assertAdmitted();
    await crossWith(landing, () => this.#fs.rename(staging, abs));
    return staged;
  }

  async #placeStaged(
    staging: string,
    abs: string,
    mode: number | null,
    landing: SafetyPermit | undefined,
  ): Promise<StatHints | null> {
    await this.#ensureDirectory(landing, dirname(abs));
    if (mode !== null) await this.#fs.chmod(staging, mode);
    const staged = await this.#stagedHints(staging);
    if ((await crossWith(landing, () => this.#placeNew(staging, abs))) === 'taken') return null;
    return staged;
  }

  async #stagedHints(staging: string): Promise<StatHints> {
    return (await this.#stagedFile(staging)).hints;
  }

  async #stagedMode(staging: string): Promise<number> {
    return (await this.#stagedFile(staging)).mode;
  }

  async #stagedFile(staging: string): Promise<Extract<DiskProbe, { kind: 'file' }>> {
    const probe = await this.#fs.lstat(staging);
    if (probe.kind !== 'file') throw new Error('an asset staging copy left no file at its path');
    return probe;
  }

  async #placeNew(staging: string, target: string): Promise<Placement> {
    try {
      await this.#fs.link(staging, target);
      return 'placed';
    } catch (err) {
      if (isErrno(err, 'EEXIST')) return 'taken';
      if (!HARD_LINK_UNSUPPORTED.some((code) => isErrno(err, code))) throw err;
    }
    return this.#moveIfFree(staging, target);
  }

  async #moveIfFree(from: string, to: string, assertAdmitted?: () => void): Promise<Placement> {
    assertAdmitted?.();
    const releaseOwnership = this.#ownReservation?.(to);
    try {
      try {
        await this.#fs.reserve(to);
      } catch (err) {
        if (isErrno(err, 'EEXIST')) return 'taken';
        throw err;
      }
      try {
        const reserved = await this.#fs.lstat(to);
        if (reserved.kind !== 'file' || reserved.hints.size !== 0) return 'taken';
        assertAdmitted?.();
        await this.#fs.rename(from, to);
        return 'placed';
      } catch (err) {
        await this.#releaseReservation(to);
        throw err;
      }
    } finally {
      releaseOwnership?.();
    }
  }

  async #releaseReservation(abs: string): Promise<void> {
    try {
      const probe = await this.#fs.lstat(abs);
      if (probe.kind === 'file' && probe.hints.size === 0) await this.#fs.unlink(abs);
    } catch (err) {
      if (!isErrno(err, 'ENOENT')) {
        this.#log.warn({ err: asError(err) }, 'a reserved asset name could not be released');
      }
    }
  }

  async #discard(abs: string): Promise<void> {
    try {
      await this.#fs.unlink(abs);
    } catch (err) {
      if (!isErrno(err, 'ENOENT')) {
        this.#strayStaging.add(abs);
        this.#log.warn({ err: asError(err) }, 'an asset staging copy could not be removed');
        return;
      }
    }
    this.#strayStaging.delete(abs);
    this.#staging.end(abs);
  }

  async #moveLocal(
    settlement: AssetSettlement,
    from: RelPath,
    to: RelPath,
    expected: StatHints | null,
    permit: SafetyPermit | undefined,
  ): Promise<AssetOpOutcome> {
    const outcome = await this.#relocate(settlement, from, to, expected, permit);
    if (outcome !== 'applied') return outcome;
    countAssetRenamed('remote');
    const origin = parkedOriginOf(from, settlement.assetId) ?? from;
    this.#retireFileOperation(pathFold(origin), settlement.assetId);
    this.#emit({
      kind: 'renamed',
      from: origin,
      to,
      direction: 'remote',
    });
    if (
      from !== settlement.relPath &&
      parkedOriginOf(from, settlement.assetId) === null &&
      movedInCloud(settlement, { path: to })
    ) {
      this.#notice('asset-rename-lost-to-rename', from, to);
    }
    return outcome;
  }

  async #relocate(
    settlement: AssetSettlement,
    from: RelPath,
    to: RelPath,
    expected: StatHints | null,
    permit: SafetyPermit | undefined,
  ): Promise<AssetOpOutcome> {
    const assertAdmitted = () =>
      this.#assertAssetAdmitted(
        settlement.relPath,
        from,
        to,
        parkedOriginOf(from, settlement.assetId) ?? from,
        parkedOriginOf(to, settlement.assetId) ?? to,
      );
    const src = this.#writeTarget(from);
    const dst = this.#writeTarget(to);
    const before = await this.#fs.lstat(src);
    if (before.kind !== 'file' || (expected !== null && !sameStatHints(before.hints, expected))) {
      return 'skipped';
    }
    const occupant = await this.#fs.lstat(dst);
    if (occupant.kind === 'absent') {
      assertAdmitted();
      await this.#ensureDirectory(permit, dirname(dst));
      if ((await crossWith(permit, () => this.#moveIfFree(src, dst, assertAdmitted))) === 'taken') {
        this.#dirty.set(pathFold(to), to);
        return 'skipped';
      }
    } else if (
      occupant.kind !== 'file' ||
      occupant.hints.ino !== before.hints.ino ||
      !isLeafFullCaseVariant(from, to) ||
      !(await this.#onlySpelling(from, to))
    ) {
      return 'skipped';
    } else {
      assertAdmitted();
      await crossWith(permit, () => this.#fs.rename(src, dst));
    }
    this.#custody.move(this.#ws, settlement.assetId, to);
    const cached = this.#digests.get(pathFold(from));
    this.#digests.delete(pathFold(from));
    if (cached !== undefined) this.#digests.set(pathFold(to), cached);
    return 'applied';
  }

  async #onlySpelling(from: RelPath, to: RelPath): Promise<boolean> {
    const names = await this.#fs.entries(join(this.#boundFolder, splitRelPath(from).folder));
    if (names === null) return false;
    const { name: fromName } = splitRelPath(from);
    const { name: toName } = splitRelPath(to);
    return names.includes(fromName) && !names.includes(toName);
  }

  async #trashLocal(
    settlement: AssetSettlement,
    expected: StatHints | null,
    permit: SafetyPermit | undefined,
  ): Promise<AssetOpOutcome> {
    const abs = this.#writeTarget(settlement.relPath);
    const probe = await this.#fs.lstat(abs);
    const hints = expected ?? settlement.hints;
    if (probe.kind !== 'file' || hints === null || !sameStatHints(probe.hints, hints))
      return 'skipped';
    const trashedPath = await crossWith(permit, () =>
      this.#trash.recover(
        parkedOriginOf(settlement.relPath, settlement.assetId) ?? settlement.relPath,
        abs,
        () =>
          this.#assertAssetAdmitted(
            settlement.relPath,
            parkedOriginOf(settlement.relPath, settlement.assetId) ?? settlement.relPath,
          ),
      ),
    );
    this.#custody.forget(this.#ws, settlement.assetId);
    this.#digests.delete(settlement.relPathFold);
    countAssetEvent('trashed');
    countAssetTrashedBytes(probe.hints.size);
    this.#notice('asset-trashed', settlement.relPath, trashedPath);
    this.#emit({ kind: 'deleted', relPath: settlement.relPath, direction: 'remote', trashedPath });
    return 'applied';
  }

  #commitFetchMiss(
    record: AssetRecord,
    fetched: Exclude<AssetFetchOutcome, { kind: 'received' }>,
  ): void {
    switch (fetched.kind) {
      case 'transient':
        this.#backoffAsset(record.assetId);
        return;
      case 'damaged':
        countAssetEvent('digest_mismatch');
        this.#holdCloudCopy(record, 'download-digest-mismatch');
        return;
      case 'gone':
        if ((this.#assetBackoff.get(record.assetId)?.rung ?? 0) < this.#ladder.length) {
          this.#backoffAsset(record.assetId);
          return;
        }
        this.#assetBackoff.delete(record.assetId);
        this.#holdCloudCopy(record, 'download-not-found');
        return;
      case 'newer':
        this.#backoffAsset(record.assetId);
        return;
      case 'redirect-refused':
        this.#holdCloudCopy(record, 'redirect-refused');
        return;
      case 'throttled':
        this.#pauseFetches(fetched.retryAfterMs);
        return;
      default:
        assertNeverFetchMiss(fetched);
    }
  }

  #pauseFetches(retryAfterMs: number): void {
    const until = this.#now() + retryAfterMs;
    if (until <= this.#fetchesPausedUntilMs) return;
    this.#log.info(
      { event: 'asset.fetches-paused', pausedUntil: new Date(until).toISOString(), retryAfterMs },
      'downloads are paused until the cloud has room again',
    );
    this.#fetchesPausedUntilMs = until;
    this.#kick(retryAfterMs);
  }

  #fetchPauseLeftMs(): number {
    return Math.max(0, this.#fetchesPausedUntilMs - this.#now());
  }

  #waitOutFetchPause(assetId: AssetId): void {
    const waitMs = this.#fetchPauseLeftMs();
    if (waitMs > 0) this.#backoffAssetFor(assetId, waitMs);
  }

  #holdCloudCopy(record: AssetRecord, cause: CloudCopyCheck | 'redirect-refused'): void {
    const redirected = cause === 'redirect-refused';
    this.#openHold({
      subject: { kind: 'asset', assetId: record.assetId },
      relPath: record.path,
      reason: redirected ? 'cloud-redirected' : 'cloud-copy-damaged',
      fingerprint: recordFingerprint(record, redirected ? undefined : cause),
      firstSeenMs: this.#now(),
    });
  }

  async #commitMaterialize(
    record: AssetRecord,
    occupant: Occupant | null,
    staging: string,
    fetched: AssetFetchOutcome,
    landing: SafetyPermit | undefined,
    context: MaterializeContext,
  ): Promise<void> {
    if (fetched.kind !== 'received') {
      this.#commitFetchMiss(record, fetched);
      return;
    }
    countAssetEvent('fetched');
    let abs: string;
    try {
      abs = this.#writeTarget(record.path);
    } catch (err) {
      if (!isNameRefusal(err)) throw err;
      this.#holdRecordName(record);
      return;
    }
    const probe = await this.#fs.lstat(abs);
    if (occupant === null) {
      if (probe.kind !== 'absent') return;
    } else {
      if (probe.kind !== 'file' || !sameStatHints(probe.hints, occupant.hints)) return;
      if (occupant.sha256 === fetched.sha256) {
        crossWith(landing, () =>
          this.#custody.settle(this.#ws, {
            assetId: record.assetId,
            relPath: record.path,
            sha256: fetched.sha256,
            byteLength: fetched.byteLength,
            hints: probe.hints,
            etag: fetched.etag,
          }),
        );
        this.#retireRefusals({ kind: 'asset', assetId: record.assetId });
        return;
      }
      const sibling = this.#writeTarget(occupant.siblingRelPath);
      if ((await this.#fs.lstat(sibling)).kind !== 'absent') return;
      const opening = crossWith(landing, () =>
        this.#custody.openDivergence(this.#ws, {
          assetId: record.assetId,
          localSha256: occupant.sha256 ?? statFingerprintSha(occupant.hints),
          siblingRelPath: occupant.siblingRelPath,
          cloudSha256: fetched.sha256,
          cause: 'materialize-occupied',
          createdMs: this.#now(),
        }),
      );
      const placed = await this.#moveAside(
        abs,
        sibling,
        landing,
        () => {
          if (opening.opened)
            this.#custody.dropDivergence(this.#ws, record.assetId, opening.divergence.localSha256);
        },
        () => this.#assertAssetAdmitted(record.path, occupant.siblingRelPath),
      );
      if (placed === 'taken') {
        if (opening.opened) {
          this.#custody.dropDivergence(this.#ws, record.assetId, opening.divergence.localSha256);
        }
        this.#dirty.set(pathFold(occupant.siblingRelPath), occupant.siblingRelPath);
        return;
      }
      const followed = this.#links.retarget(
        this.#custody.linksOf(this.#ws, pathFold(record.path)),
        occupant.siblingRelPath,
        'kept-both',
        { fold: pathFold(record.path), sha256: occupant.sha256 },
      );
      this.#custody.relocateLinks(this.#ws, followed, occupant.siblingRelPath);
      this.#links.pump();
      this.#digests.delete(pathFold(record.path));
      this.#dirty.set(pathFold(occupant.siblingRelPath), occupant.siblingRelPath);
      this.#pendingRestoreNotices.delete(record.assetId);
      if (opening.opened) {
        countAssetDiverged('materialize-occupied');
        this.#notice('asset-kept-both', record.path, occupant.siblingRelPath);
      }
    }
    crossWith(landing, () => {
      this.#custody.claim(this.#ws, {
        assetId: record.assetId,
        relPath: record.path,
        sha256: fetched.sha256,
        byteLength: fetched.byteLength,
        etag: fetched.etag,
      });
      if (context.cause === 'restore' && occupant === null)
        this.#pendingRestoreNotices.set(record.assetId, context.deletedNames);
    });
    let hints: StatHints | null;
    try {
      hints = await this.#placeStaged(
        staging,
        abs,
        record.executable === true ? carriedMode(await this.#stagedMode(staging), true) : null,
        landing,
      );
    } catch (err) {
      if (!isNameRefusal(err)) throw err;
      this.#custody.forget(this.#ws, record.assetId);
      this.#holdRecordName(record);
      return;
    }
    if (hints === null) {
      this.#dirty.set(pathFold(record.path), record.path);
      return;
    }
    this.#custody.confirm(this.#ws, record.assetId, hints);
    this.#retireRefusals({ kind: 'asset', assetId: record.assetId });
    countAssetEvent('materialized');
    this.#reportRestoredDeletion(record.assetId, record.path);
  }

  #reportRestoredDeletion(assetId: AssetId, path: RelPath): void {
    const deletedNames = this.#pendingRestoreNotices.get(assetId);
    if (deletedNames === undefined) return;
    this.#pendingRestoreNotices.delete(assetId);
    this.#notice(
      'asset-delete-lost-to-change',
      path,
      movedInCloud(deletedNames, { path }) && pathFold(deletedNames.relPath) !== pathFold(path)
        ? deletedNames.relPath
        : null,
    );
  }

  #holdRecordName(record: AssetRecord): void {
    this.#openHold({
      subject: { kind: 'asset', assetId: record.assetId },
      relPath: record.path,
      reason: 'name-refused',
      fingerprint: { kind: 'name', path: record.path },
      firstSeenMs: this.#now(),
    });
  }

  async #commitRedownload(
    record: AssetRecord,
    at: RelPath,
    expected: StatHints | null,
    staging: string,
    fetched: AssetFetchOutcome,
    landing: SafetyPermit | undefined,
  ): Promise<void> {
    if (fetched.kind !== 'received') {
      this.#commitFetchMiss(record, fetched);
      return;
    }
    countAssetEvent('fetched');
    const abs = this.#writeTarget(at);
    const probe = await this.#fs.lstat(abs);
    if (probe.kind !== 'file' || expected === null || !sameStatHints(probe.hints, expected)) return;
    const hints = await this.#replaceWithStaged(
      staging,
      abs,
      carriedMode(probe.mode, record.executable),
      landing,
      () => this.#assertAssetAdmitted(at, record.path),
    );
    this.#custody.settleBytes(this.#ws, record.assetId, {
      sha256: fetched.sha256,
      byteLength: fetched.byteLength,
      hints,
      etag: fetched.etag,
    });
    this.#digests.delete(pathFold(at));
    this.#retireRefusals({ kind: 'asset', assetId: record.assetId });
    countAssetEvent('materialized');
  }

  async #commitDiverge(
    action: DivergeCommit,
    expected: StatHints | null,
    staging: string,
    fetched: FetchedBytes,
    landing: SafetyPermit | undefined,
  ): Promise<void> {
    countAssetEvent('fetched');
    await this.#divergeAt(
      action.record,
      action.at,
      action.localSha256,
      action.siblingRelPath,
      action.cause,
      expected,
      staging,
      fetched,
      landing,
    );
  }

  async #moveAside(
    abs: string,
    sibling: string,
    landing: SafetyPermit | undefined,
    undo: () => void,
    assertAdmitted: () => void,
  ): Promise<Placement> {
    try {
      assertAdmitted();
      await this.#ensureDirectory(landing, dirname(sibling));
      return await crossWith(landing, () => this.#moveIfFree(abs, sibling, assertAdmitted));
    } catch (err) {
      if (
        isSafetyRefusal(err) ||
        err instanceof AssetAdmissionRefused ||
        err instanceof AssetAdmissionUnavailable
      )
        undo();
      throw err;
    }
  }

  async #divergeAt(
    record: AssetRecord,
    at: RelPath,
    localSha256: Sha256Hex | null,
    siblingRelPath: RelPath,
    cause: DivergeCommit['cause'],
    expected: StatHints | null,
    staging: string,
    fetched: FetchedBytes,
    landing: SafetyPermit | undefined,
  ): Promise<void> {
    const abs = this.#writeTarget(at);
    const probe = await this.#fs.lstat(abs);
    if (probe.kind !== 'file' || expected === null || !sameStatHints(probe.hints, expected)) return;
    if (localSha256 === fetched.sha256) {
      crossWith(landing, () =>
        this.#custody.settleBytes(this.#ws, record.assetId, {
          sha256: fetched.sha256,
          byteLength: fetched.byteLength,
          hints: probe.hints,
          etag: fetched.etag,
        }),
      );
      this.#reportSettled({ relPath: at }, at);
      this.#retireRefusals({ kind: 'asset', assetId: record.assetId });
      return;
    }
    const sibling = this.#writeTarget(siblingRelPath);
    if ((await this.#fs.lstat(sibling)).kind !== 'absent') return;
    const opening = crossWith(landing, () =>
      this.#custody.openDivergence(this.#ws, {
        assetId: record.assetId,
        localSha256: localSha256 ?? statFingerprintSha(probe.hints),
        siblingRelPath,
        cloudSha256: fetched.sha256,
        cause,
        createdMs: this.#now(),
      }),
    );
    const placed = await this.#moveAside(
      abs,
      sibling,
      landing,
      () => {
        if (opening.opened)
          this.#custody.dropDivergence(this.#ws, record.assetId, opening.divergence.localSha256);
      },
      () => this.#assertAssetAdmitted(at, record.path, siblingRelPath),
    );
    if (placed === 'taken') {
      if (opening.opened) {
        this.#custody.dropDivergence(this.#ws, record.assetId, opening.divergence.localSha256);
      }
      this.#dirty.set(pathFold(siblingRelPath), siblingRelPath);
      return;
    }
    this.#digests.delete(pathFold(at));
    this.#dirty.set(pathFold(siblingRelPath), siblingRelPath);
    if (opening.opened) {
      countAssetDiverged(cause);
      this.#notice('asset-kept-both', at, siblingRelPath);
    }
    const hints = await this.#placeStaged(
      staging,
      abs,
      carriedMode(probe.mode, record.executable),
      landing,
    );
    if (hints === null) {
      this.#custody.claim(this.#ws, {
        assetId: record.assetId,
        relPath: at,
        sha256: fetched.sha256,
        byteLength: fetched.byteLength,
        etag: fetched.etag,
        ...cloudSpelledAs(at, record.path),
      });
      this.#dirty.set(pathFold(at), at);
      return;
    }
    this.#custody.settleBytes(this.#ws, record.assetId, {
      sha256: fetched.sha256,
      byteLength: fetched.byteLength,
      hints,
      etag: fetched.etag,
    });
    this.#reportSettled({ relPath: at }, at);
    this.#retireRefusals({ kind: 'asset', assetId: record.assetId });
    countAssetEvent('materialized');
  }

  #progressOf(fold: PathFold): UploadProgress {
    let progress = this.#progress.get(fold);
    if (progress === undefined) {
      progress = {
        knowledge: { kind: 'ask' },
        sending: new Set(),
        busy: false,
        uploaderRefused: false,
      };
      this.#progress.set(fold, progress);
    }
    return progress;
  }

  #openUpload(input: {
    readonly relPath: RelPath;
    readonly cloudName: RelPath;
    readonly intent: AssetUploadRow['intent'];
    readonly sha256: Sha256Hex;
    readonly hints: StatHints;
  }): AssetUploadRow {
    const owner = this.#principal();
    const row = this.#custody.openUpload(this.#ws, {
      ...input,
      idempotencyKey: this.#newKey(),
      createdMs: this.#now(),
      ...(owner === null ? {} : { owner }),
    });
    this.#progress.delete(row.relPathFold);
    this.#uploadRows.set(row.relPathFold, row);
    return row;
  }

  #forgetUpload(row: AssetUploadRow): void {
    this.#custody.dropUpload(this.#ws, row.relPathFold);
    this.#clearUploadRuntime(row.relPathFold);
    this.#dirty.set(row.relPathFold, row.relPath);
  }

  #retireExcludedUpload(row: AssetUploadRow): void {
    this.#custody.atomically(() => this.#dropExcludedUpload(row));
    this.#reportGone(row.relPathFold);
    this.#kick(0);
  }

  #dropExcludedUpload(row: AssetUploadRow): void {
    this.#links.excluded(row.relPathFold);
    this.#releaseHold({ kind: 'path', fold: row.relPathFold });
    this.#forgetUpload(row);
  }

  #excludeUpload(row: AssetUploadRow): AssetOpOutcome {
    if (this.#recheckAdmission(row.relPath).kind !== 'excluded') return 'skipped';
    const { server } = row;
    if (server === null || this.#progressOf(row.relPathFold).knowledge.kind === 'unverified') {
      this.#retireExcludedUpload(row);
      return 'applied';
    }
    if (row.owner !== undefined && row.owner !== this.#principal()) {
      this.#custody.atomically(() => {
        this.#owe(row, 'discard', null);
        this.#dropExcludedUpload(row);
      });
      this.#reportGone(row.relPathFold);
      this.#kick(0);
      return 'applied';
    }
    return this.#launchUpload(
      { kind: 'upload-exclude', upload: row },
      row,
      busyMark,
      (signal, permit) =>
        crossWith(permit, () =>
          this.#http.endUpload(server.uploadId, 'discard', this.#asUploader(row, signal)),
        ),
      (outcome) => {
        if (this.#isCurrent(row, server.uploadId) === null) return;
        switch (outcome.kind) {
          case 'ended':
          case 'complete':
          case 'not-uploader':
          case 'lost-access':
            if (this.#recheckAdmission(row.relPath).kind === 'excluded') {
              this.#retireExcludedUpload(row);
            } else if (outcome.kind === 'ended') {
              this.#recreateUpload(row);
            }
            return;
          case 'principal-mismatch':
            this.#kick(this.#backoffPath(row.relPathFold));
            return;
          case 'throttled':
            this.#kick(this.#backoffPathFor(row.relPathFold, outcome.retryAfterMs));
            return;
          case 'transient':
            this.#kick(this.#backoffPath(row.relPathFold, outcome));
            return;
        }
      },
      () => null,
      { effect: 'asset-upload-end', cancellable: false },
    );
  }

  #forgetGoneDrop(fold: PathFold): void {
    if (this.#absentSince.has(fold)) this.#links.fileGone(fold);
  }

  #clearUploadRuntime(fold: PathFold): void {
    this.#progress.delete(fold);
    this.#uploadRows.delete(fold);
    this.#removedUploads.delete(fold);
    this.#goneUploads.delete(fold);
    this.#superseded.delete(fold);
  }

  #assertAssetAdmitted(...paths: readonly RelPath[]): void {
    for (const path of new Set(paths)) {
      const admission = this.#readAssetAdmission(path);
      if (admission.kind === 'unavailable') throw new AssetAdmissionUnavailable(path, admission);
      if (admission.kind === 'excluded') throw new AssetAdmissionRefused();
    }
  }

  #readAdmittedRange(
    relPath: RelPath,
    absPath: string,
    start: number,
    length: number,
    cloudName: RelPath = relPath,
  ): Promise<Uint8Array<ArrayBuffer>> {
    const assertAdmitted = () => this.#assertAssetAdmitted(relPath, cloudName);
    assertAdmitted();
    return this.#fs.readRange(absPath, start, length, assertAdmitted);
  }

  #publishingAs(row: AssetUploadRow, signal: AbortSignal): UploadCallOptions {
    return {
      ...this.#asUploader(row, signal),
      assertAdmitted: () => this.#assertAssetAdmitted(row.relPath, row.cloudName),
    };
  }

  #asUploader(row: AssetUploadRow, signal: AbortSignal): UploadCallOptions {
    return row.owner === undefined ? { signal } : { signal, expectedPrincipal: row.owner };
  }

  #refusedAsUploader(row: AssetUploadRow, refusal: UploaderRefusal): void {
    const opened = this.#openHold({
      subject: { kind: 'path', fold: row.relPathFold },
      relPath: row.relPath,
      reason: 'not-uploader',
      fingerprint: { kind: 'uploader' },
      firstSeenMs: this.#now(),
    });
    if (opened) countOwnerHold(refusal, this.#mode);
    const principal = this.#principal();
    const ours = !startedByAnother(row, principal);
    if (refusal === 'not-uploader') {
      if (ours && principal !== null) this.#progressOf(row.relPathFold).uploaderRefused = true;
      return;
    }
    if (ours) this.#mismatchedUnder = principal;
    this.#kick(this.#backoffPath(row.relPathFold));
  }

  #isCurrent(row: AssetUploadRow, uploadId: string | null): AssetUploadRow | null {
    const current = this.#custody.uploadAt(this.#ws, row.relPathFold);
    if (current === null || current.idempotencyKey !== row.idempotencyKey) return null;
    if (uploadId !== null && current.server?.uploadId !== uploadId) return null;
    return current;
  }

  #launchUpload<R>(
    action: AssetAction,
    row: AssetUploadRow,
    mark: (progress: UploadProgress) => () => void,
    job: (signal: AbortSignal, permit: SafetyPermit | undefined) => Promise<R>,
    commit: (result: R, permit: SafetyPermit | undefined) => Promise<void> | void,
    staged: (result: R) => StagedFetch | null,
    gating: UploadGating,
  ): AssetOpOutcome {
    const permit =
      gating.effect === null ? undefined : this.#admit(gating.effect, { relPath: row.relPath });
    if (permit === null) {
      this.#withheld([row.relPath]);
      return 'skipped';
    }
    let unmark: (() => void) | null = null;
    return this.#launch(
      action,
      'upload',
      { assetId: null, folds: [] },
      async (signal): Promise<R | Threw> => {
        unmark = mark(this.#progressOf(row.relPathFold));
        try {
          return await job(signal, permit);
        } catch (err) {
          if (signal.aborted || isSafetyRefusal(err)) throw err;
          return { kind: 'threw', err };
        }
      },
      async (result) => {
        unmark?.();
        if (isThrew(result)) {
          this.#isolate(result.err, action);
          return;
        }
        this.#settledWrite(action);
        try {
          await commit(result, permit);
        } finally {
          await this.#discardStaged(staged(result));
        }
      },
      {
        abandon: (result) => this.#discardStaged(isThrew(result) ? null : staged(result)),
        cancellable: gating.cancellable,
        withdraw: () => {
          unmark?.();
          unmark = null;
        },
      },
    );
  }

  #launchCreate(row: AssetUploadRow, group: UploadGroup): AssetOpOutcome {
    const nudge = this.#nudged.get(row.relPathFold);
    const foreground = nudge !== undefined;
    if (
      this.#publishingGroup ||
      (group.foreground !== undefined && foreground !== group.foreground) ||
      (group.members.length > 0 &&
        cloudUploadHoldSeconds((group.bytes + row.hints.size) / GROUP_PAYLOAD_SHARE) > 1)
    )
      return 'capped';
    const ready =
      this.#publishGroup === undefined
        ? undefined
        : Promise.withResolvers<UploadGroupMember | null>();
    const prior = this.#reported.get(row.relPathFold)?.status;
    const outcome = this.#launchUpload(
      { kind: 'upload-create', upload: row },
      row,
      busyMark,
      (signal, permit) => {
        if (ready === undefined) return this.#createAttempt(row, signal, permit);
        group.foreground = foreground;
        group.bytes += row.hints.size;
        group.members.push(ready.promise);
        return this.#createAttempt(row, signal, permit, (input, options = {}) => {
          const answer = Promise.withResolvers<UploadGroupMemberOutcome>();
          ready.resolve({
            input,
            options: {
              ...options,
              assertAdmitted: () => crossWith(permit, () => options.assertAdmitted?.()),
            },
            readmit: async (waiting) => {
              await permit?.readmit(waiting);
              return (await this.#unchangedProbe(row)) === null ? 'changed' : 'admitted';
            },
            resolve: answer.resolve,
            reject: answer.reject,
          });
          return answer.promise;
        }).finally(() => ready.resolve(null));
      },
      (result, permit) => this.#commitCreate(row, result, permit),
      (result) => (result.kind === 'stale' ? result.staged : null),
      { effect: 'asset-upload-start', cancellable: false },
    );
    if (outcome === 'launched') {
      if (awaitsRetry(prior)) this.#report(row.relPath, RETRYING);
      else if (
        prior === undefined &&
        nudge !== undefined &&
        !nudge.createSent &&
        nudge.sha256 === row.sha256 &&
        sameStatHints(nudge.hints, row.hints)
      ) {
        this.#report(row.relPath, UPLOADING);
      }
    }
    return outcome;
  }

  #launchUploadStep(
    action: Exclude<UploadAction, { kind: 'upload-create' | 'upload-drop' | 'upload-exclude' }>,
  ): AssetOpOutcome {
    const { upload: row, server } = action;
    switch (action.kind) {
      case 'upload-status':
        return this.#launchUpload(
          action,
          row,
          busyMark,
          (signal) => this.#http.uploadStatus(server.uploadId, this.#asUploader(row, signal)),
          (outcome) => this.#commitStatus(row, server, outcome),
          () => null,
          READ_ONLY_STEP,
        );
      case 'upload-part': {
        const { partNumber } = action.range;
        return this.#launchUpload(
          action,
          row,
          (progress) => {
            progress.sending.add(partNumber);
            return () => progress.sending.delete(partNumber);
          },
          (signal, permit) => this.#partJob(row, server, action.range, signal, permit),
          (result) => this.#commitPart(row, server, partNumber, result),
          () => null,
          { effect: 'asset-upload-start', cancellable: true },
        );
      }
      case 'upload-complete':
        return this.#launchUpload(
          action,
          row,
          busyMark,
          (signal, permit) => this.#completeJob(row, server, signal, permit),
          (result, permit) => this.#commitComplete(row, server, result, permit),
          (result) => (result.kind === 'stale' ? result.staged : null),
          { effect: 'asset-publication', cancellable: false },
        );
      case 'upload-discard':
        return this.#launchUpload(
          action,
          row,
          busyMark,
          (signal, permit) =>
            crossWith(permit, () =>
              this.#http.endUpload(server.uploadId, 'discard', this.#asUploader(row, signal)),
            ),
          (outcome) => {
            if (this.#isCurrent(row, server.uploadId) === null) return;
            switch (outcome.kind) {
              case 'lost-access':
                this.#holdLostAccess(row);
                return;
              case 'not-uploader':
              case 'principal-mismatch':
                this.#refusedAsUploader(row, outcome.kind);
                return;
              case 'ended':
                this.#forgetUpload(row);
                this.#links.discarded(row.relPathFold);
                this.#forgetGoneDrop(row.relPathFold);
                countAssetEvent('upload_discarded');
                this.#abandonedAttempt(row.relPathFold, row.relPath);
                this.#kick(0);
                return;
              case 'complete':
                this.#progressOf(row.relPathFold).knowledge = { kind: 'complete' };
                this.#kick(0);
                return;
              case 'throttled':
                this.#kick(this.#backoffPathFor(row.relPathFold, outcome.retryAfterMs));
                return;
              case 'transient':
                this.#kick(this.#backoffPath(row.relPathFold, outcome));
                return;
              case 'unserved':
                this.#kick(
                  this.#backoffPathFor(row.relPathFold, this.#pauseCloudOutdated(row.relPath)),
                );
                return;
              default:
                assertNeverUploadOutcome(outcome);
            }
          },
          () => null,
          { effect: 'asset-upload-end', cancellable: false },
        );
    }
  }

  async #unchangedFile(row: AssetUploadRow): Promise<string | null> {
    return (await this.#unchangedProbe(row))?.abs ?? null;
  }

  async #unchangedProbe(
    row: AssetUploadRow,
  ): Promise<{ readonly abs: string; readonly mode: number } | null> {
    const abs = this.#writeTarget(row.relPath);
    const probe = await this.#fs.lstat(abs);
    return probe.kind === 'file' && sameStatHints(probe.hints, row.hints)
      ? { abs, mode: probe.mode }
      : null;
  }

  async #recordedHead(abs: string, row: AssetUploadRow): Promise<RecordedHead> {
    const hash = createHash('sha256');
    let head = new Uint8Array(0);
    for (let offset = 0; offset < row.hints.size; offset += DIGEST_CHUNK_BYTES) {
      const length = Math.min(DIGEST_CHUNK_BYTES, row.hints.size - offset);
      const chunk = await this.#readAdmittedRange(row.relPath, abs, offset, length, row.cloudName);
      if (offset === 0) head = chunk.subarray(0, ASSET_CLASS_PROBE_BYTES);
      hash.update(chunk);
    }
    const after = await this.#fs.lstat(abs);
    if (after.kind !== 'file' || !sameStatHints(after.hints, row.hints)) return { kind: 'changed' };
    return hash.digest('hex') === row.sha256 ? { kind: 'recorded', head } : { kind: 'damaged' };
  }

  async #createAttempt(
    row: AssetUploadRow,
    signal: AbortSignal,
    permit: SafetyPermit | undefined,
    createUpload: CreateUpload = (input, options) => this.#http.createUpload(input, options),
  ): Promise<CreateResult> {
    this.#log.info(
      { event: 'asset.upload.attempt-started', assetPath: row.relPath },
      'an upload attempt started',
    );
    try {
      const result = await this.#createJob(row, signal, permit, createUpload);
      this.#attemptEnded(
        row,
        signal.aborted
          ? { outcome: 'withdrawn' }
          : result.kind === 'transient'
            ? { outcome: 'transient', unreachable: result.unreachable === true }
            : { outcome: result.kind },
      );
      return result;
    } catch (err) {
      this.#attemptEnded(
        row,
        signal.aborted || isSafetyRefusal(err)
          ? { outcome: 'withdrawn' }
          : {
              outcome: 'threw',
              error: err instanceof Error ? err.name : 'unknown',
              code: failureErrnoCode(err) ?? 'unknown',
            },
      );
      throw err;
    }
  }

  #attemptEnded(row: AssetUploadRow, end: AttemptEnd): void {
    this.#log.info(
      { event: 'asset.upload.attempt-ended', assetPath: row.relPath, ...end },
      'an upload attempt ended',
    );
  }

  async #createJob(
    row: AssetUploadRow,
    signal: AbortSignal,
    permit: SafetyPermit | undefined,
    createUpload: CreateUpload,
  ): Promise<CreateResult> {
    const unchanged = await this.#unchangedProbe(row);
    if (unchanged === null) return { kind: 'changed' };
    const { abs, mode } = unchanged;
    const recorded = await this.#recordedHead(abs, row);
    if (recorded.kind !== 'recorded') return recorded;
    const { folder, name } = splitRelPath(row.cloudName);
    const assetClass = await cloudAssetClassFor(name, recorded.head);
    const { intent } = row;
    const outcome = await crossWith(permit, () => {
      this.#nudgeCreateSent(row);
      return createUpload(
        {
          name,
          size: row.hints.size,
          contentType: cloudUploadContentType(assetClass),
          executable: executableBitOf(mode, process.platform),
          ...(intent.kind === 'mint' && this.#mode === 'two-way'
            ? { naming: 'exact' as const }
            : {}),
          sha256: row.sha256,
          idempotencyKey: row.idempotencyKey,
          localPath: abs,
          target:
            intent.kind === 'mint'
              ? { kind: 'mint', folder }
              : { kind: 'replace', assetId: intent.assetId, ifMatch: intent.ifMatch },
        },
        this.#publishingAs(row, signal),
      );
    });
    if (outcome.kind === 'throttled') return this.#endSuperseded(row, outcome, signal, permit);
    if (outcome.kind !== 'stale') return outcome;
    return this.#fetchCurrent(row, outcome.currentEtag, signal, permit);
  }

  async #endSuperseded(
    row: AssetUploadRow,
    throttled: Extract<UploadCreateOutcome, { kind: 'throttled' }>,
    signal: AbortSignal,
    permit: SafetyPermit | undefined,
  ): Promise<CreateResult> {
    const superseded = this.#superseded.get(row.relPathFold);
    if (superseded === undefined) return throttled;
    let ended: Awaited<ReturnType<AssetHttp['endUpload']>>;
    try {
      ended = await crossWith(permit, () =>
        this.#http.endUpload(superseded, 'discard', this.#asUploader(row, signal)),
      );
    } catch (err) {
      if (isSafetyRefusal(err)) return throttled;
      throw err;
    }
    return ended.kind === 'ended' ? { kind: 'superseded-ended', uploadId: superseded } : throttled;
  }

  #nudgeCreateSent(row: AssetUploadRow): void {
    const nudge = this.#nudged.get(row.relPathFold);
    if (nudge === undefined || nudge.createSent || !sameStatHints(nudge.hints, row.hints)) return;
    nudge.createSent = true;
    recordUploadNudge(nudge.receivedAtMs, this.#now(), 'create-sent');
  }

  async #fetchCurrent(
    row: AssetUploadRow,
    currentEtag: CloudEtag,
    signal: AbortSignal,
    permit: SafetyPermit | undefined,
  ): Promise<StaleFetched> {
    const assetId = row.intent.kind === 'replace' ? row.intent.assetId : null;
    if (
      assetId === null ||
      this.#mode === 'upload-only' ||
      this.#health.diskFull() ||
      this.#fetchPauseLeftMs() > 0
    ) {
      return { kind: 'stale', currentEtag, staged: null };
    }
    let landing: SafetyPermit | undefined;
    try {
      landing = this.#derive(permit, 'local-landing', { relPath: row.relPath });
    } catch (err) {
      if (isSafetyRefusal(err)) return { kind: 'stale', currentEtag, staged: null };
      throw err;
    }
    const staged = await this.#download(
      staleRecord(assetId, row, currentEtag),
      row.relPath,
      OWNER_ONLY_MODE,
      signal,
      landing,
    );
    return { kind: 'stale', currentEtag, staged };
  }

  async #commitCreate(
    row: AssetUploadRow,
    result: CreateResult,
    permit: SafetyPermit | undefined,
  ): Promise<void> {
    const current = this.#isCurrent(row, null);
    if (current === null) return;
    if (result.kind === 'changed') this.#endNudge(current.relPathFold, 'changed');
    else if (CREATE_ANSWERS_NUDGE[result.kind]) this.#nudged.delete(current.relPathFold);
    switch (result.kind) {
      case 'unverified':
        this.#pauseUnverifiedUpload(current);
        return;
      case 'changed':
        this.#forgetUpload(current);
        this.#forgetGoneDrop(current.relPathFold);
        this.#abandonedAttempt(current.relPathFold, current.relPath);
        return;
      case 'invalid-snapshot':
        this.#forgetUpload(current);
        this.#holdRejectedSnapshot(current);
        return;
      case 'damaged':
        this.#forgetUpload(current);
        this.#holdDamaged(current);
        return;
      case 'created': {
        this.#uploadSucceeded(current.relPath);
        this.#superseded.delete(current.relPathFold);
        this.#custody.forgetPageDemotion(this.#ws, current.relPathFold);
        const reservedPath = current.intent.kind === 'mint' ? result.path : current.cloudName;
        const created = this.#custody.uploadCreated(
          this.#ws,
          current.relPathFold,
          current.idempotencyKey,
          result.plan,
          reservedPath,
        );
        if (created !== null) {
          this.#uploadRows.set(created.relPathFold, created);
          this.#reportCreated(created, reservedPath, result.plan.uploadId);
        }
        this.#progressOf(current.relPathFold).knowledge = { kind: 'open', received: new Set() };
        this.#kick(0);
        return;
      }
      case 'deduped':
      case 'published':
        this.#uploadSucceeded(current.relPath);
        this.#custody.forgetPageDemotion(this.#ws, current.relPathFold);
        this.#reportCreated(
          current,
          result.path,
          result.kind === 'published' ? result.uploadId : null,
        );
        await this.#settleUpload(
          current,
          result,
          result.kind === 'published' ? 'completed' : 'deduped',
          permit,
        );
        this.#reportCloudDeleteReversal(current, result.path);
        return;
      case 'stale':
        await this.#commitStale(current, result);
        return;
      case 'record-gone':
        this.#forgetUpload(current);
        if (current.intent.kind === 'replace') {
          const { assetId } = current.intent;
          const settlementKept = this.#mode !== 'upload-only';
          if (!settlementKept) this.#custody.forget(this.#ws, assetId);
          this.#log.info(
            { assetId, settlementKept },
            'the cloud no longer holds the attachment this upload was replacing',
          );
          this.#cloudChanged(assetId);
          this.#requestListing();
        }
        return;
      case 'key-reused':
        this.#custody.rekeyUpload(this.#ws, current.relPathFold, this.#newKey());
        this.#progress.delete(current.relPathFold);
        this.#kick(0);
        return;
      case 'not-attempted':
        this.#kick(0);
        return;
      case 'lost-access':
        this.#holdLostAccess(current);
        return;
      case 'not-uploader':
        if (this.#mode === 'upload-only') {
          this.#forgetUpload(current);
          this.#holdLostAccess(current);
          return;
        }
        this.#refusedAsUploader(current, result.kind);
        return;
      case 'principal-mismatch':
        this.#refusedAsUploader(current, result.kind);
        return;
      case 'superseded-ended':
        if (this.#superseded.get(current.relPathFold) === result.uploadId)
          this.#superseded.delete(current.relPathFold);
        this.#kick(0);
        return;
      case 'too-large':
      case 'unsupported':
      case 'name-refused':
      case 'reserved-path':
      case 'name-clash':
        this.#forgetUpload(current);
        this.#uploadRefused(result, current.relPath, current.sha256);
        return;
      case 'name-taken':
        this.#forgetUpload(current);
        this.#report(current.relPath, RETRYING);
        this.#kick(this.#backoffPath(current.relPathFold));
        return;
      case 'throttled':
      case 'storage-full':
      case 'over-quota':
      case 'storage-limit':
      case 'transient':
      case 'unserved':
        this.#uploadRefused(result, current.relPath, current.sha256);
        return;
      default:
        assertNeverUploadOutcome(result);
    }
  }

  async #commitStale(row: AssetUploadRow, stale: StaleFetched): Promise<void> {
    this.#forgetUpload(row);
    const assetId = row.intent.kind === 'replace' ? row.intent.assetId : null;
    if (assetId === null) return;
    if (stale.staged === null) {
      this.#waitOutFetchPause(assetId);
      return;
    }
    if (stale.staged.kind === 'name-refused') throw stale.staged.error;
    const record = staleRecord(assetId, row, stale.currentEtag);
    const { staging, fetched, landing } = stale.staged;
    if (fetched.kind !== 'received') {
      this.#commitFetchMiss(record, fetched);
      if (fetched.kind === 'throttled') this.#waitOutFetchPause(assetId);
      return;
    }
    countAssetEvent('fetched');
    await this.#divergeAt(
      record,
      row.relPath,
      row.sha256,
      conflictSiblingName(row.relPath, new Date(this.#now()), this.#actor),
      'replace-stale',
      row.hints,
      staging,
      fetched,
      landing,
    );
  }

  #pauseUnverifiedUpload(row: AssetUploadRow): void {
    this.#progressOf(row.relPathFold).knowledge = { kind: 'unverified' };
    this.#report(row.relPath, UNVERIFIED);
    this.#log.warn({ assetPath: row.relPath }, 'this version cannot verify the upload result');
  }

  async #commitStatus(
    row: AssetUploadRow,
    server: UploadServerPlan,
    outcome: UploadStatusOutcome,
  ): Promise<void> {
    if (this.#isCurrent(row, server.uploadId) === null) return;
    const progress = this.#progressOf(row.relPathFold);
    switch (outcome.kind) {
      case 'unverified':
        this.#pauseUnverifiedUpload(row);
        return;
      case 'open':
        progress.knowledge = { kind: 'open', received: new Set(outcome.received) };
        this.#kick(0);
        return;
      case 'complete':
        progress.knowledge = { kind: 'complete' };
        this.#kick(0);
        return;
      case 'ended':
        await this.#reactToEnding(row, outcome);
        return;
      case 'lost-access':
        this.#holdLostAccess(row);
        return;
      case 'not-uploader':
      case 'principal-mismatch':
        this.#refusedAsUploader(row, outcome.kind);
        return;
      case 'throttled':
        this.#kick(this.#backoffPathFor(row.relPathFold, outcome.retryAfterMs));
        return;
      case 'transient':
        this.#kick(this.#backoffPath(row.relPathFold, outcome));
        return;
      case 'unserved':
        this.#kick(this.#backoffPathFor(row.relPathFold, this.#pauseCloudOutdated(row.relPath)));
        return;
      default:
        assertNeverUploadOutcome(outcome);
    }
  }

  async #partJob(
    row: AssetUploadRow,
    server: UploadServerPlan,
    range: UploadPartRange,
    signal: AbortSignal,
    permit: SafetyPermit | undefined,
  ): Promise<PartResult> {
    const read = await this.#readPart(row, server, range);
    if (read.kind !== 'read') return read;
    const outcome = await crossWith(permit, () =>
      this.#http.sendPart(
        server.uploadId,
        range.partNumber,
        read.bytes,
        read.sha256,
        this.#publishingAs(row, signal),
      ),
    );
    return { kind: 'sent', sha256: read.sha256, outcome };
  }

  async #readPart(
    row: AssetUploadRow,
    server: UploadServerPlan,
    range: UploadPartRange,
  ): Promise<PartRead> {
    const abs = await this.#unchangedFile(row);
    if (abs === null) return { kind: 'changed' };
    const length = range.end - range.start;
    const bytes = await this.#readAdmittedRange(
      row.relPath,
      abs,
      range.start,
      length,
      row.cloudName,
    );
    const after = await this.#fs.lstat(abs);
    if (
      bytes.byteLength !== length ||
      after.kind !== 'file' ||
      !sameStatHints(after.hints, row.hints)
    )
      return { kind: 'changed' };
    const sha256 = sha256Bytes(bytes);
    const known =
      row.partSha256s.get(range.partNumber) ?? (server.mode === 'single' ? row.sha256 : undefined);
    return known === undefined || known === sha256
      ? { kind: 'read', bytes, sha256 }
      : { kind: 'damaged' };
  }

  async #commitPart(
    row: AssetUploadRow,
    server: UploadServerPlan,
    partNumber: number,
    result: PartResult,
  ): Promise<void> {
    if (this.#isCurrent(row, server.uploadId) === null) return;
    const progress = this.#progressOf(row.relPathFold);
    if (result.kind === 'changed' || result.kind === 'damaged') {
      if (result.kind === 'damaged') this.#holdDamaged(row);
      progress.knowledge = { kind: 'changed' };
      this.#kick(0);
      return;
    }
    const { outcome } = result;
    switch (outcome.kind) {
      case 'received': {
        this.#custody.partReceived(
          this.#ws,
          row.relPathFold,
          server.uploadId,
          partNumber,
          result.sha256,
        );
        const known = progress.knowledge;
        if (known.kind === 'open') {
          progress.knowledge = { kind: 'open', received: new Set([...known.received, partNumber]) };
        }
        this.#pathBackoff.delete(row.relPathFold);
        this.#kick(0);
        return;
      }
      case 'complete':
        progress.knowledge = { kind: 'complete' };
        this.#kick(0);
        return;
      case 'ended':
        await this.#reactToEnding(row, outcome);
        return;
      case 'unsupported':
        await this.#reactToEnding(row, { kind: 'ended', reason: 'failed' });
        return;
      case 'rejected':
        progress.knowledge = { kind: 'changed' };
        this.#kick(0);
        return;
      case 'lost-access':
        this.#holdLostAccess(row);
        return;
      case 'not-uploader':
      case 'principal-mismatch':
        this.#refusedAsUploader(row, outcome.kind);
        return;
      case 'throttled':
        this.#kick(this.#backoffPathFor(row.relPathFold, outcome.retryAfterMs));
        return;
      case 'transient':
        this.#kick(this.#backoffPath(row.relPathFold, outcome));
        return;
      case 'unserved':
        this.#kick(this.#backoffPathFor(row.relPathFold, this.#pauseCloudOutdated(row.relPath)));
        return;
      default:
        assertNeverUploadOutcome(outcome);
    }
  }

  async #partShasFor(
    row: AssetUploadRow,
    server: UploadServerPlan,
  ): Promise<readonly Sha256Hex[] | null> {
    const fresh = this.#custody.uploadAt(this.#ws, row.relPathFold) ?? row;
    if (server.mode === 'single') return [fresh.partSha256s.get(1) ?? fresh.sha256];
    const shas: Sha256Hex[] = [];
    for (let partNumber = 1; partNumber <= server.partCount; partNumber++) {
      const known = fresh.partSha256s.get(partNumber);
      if (known !== undefined) {
        shas.push(known);
        continue;
      }
      const range = uploadPartRange({ ...server, size: fresh.hints.size }, partNumber);
      const read = range === undefined ? null : await this.#readPart(fresh, server, range);
      if (read?.kind !== 'read') return null;
      shas.push(read.sha256);
    }
    return shas;
  }

  async #completeJob(
    row: AssetUploadRow,
    server: UploadServerPlan,
    signal: AbortSignal,
    permit: SafetyPermit | undefined,
  ): Promise<CompleteResult> {
    const shas = await this.#partShasFor(row, server);
    const expected =
      shas === null ? null : await uploadDigestOf(server.mode, shas, server.partSize);
    const outcome = await crossWith(permit, () =>
      this.#http.completeUpload(server.uploadId, this.#publishingAs(row, signal)),
    );
    if (outcome.kind === 'stale')
      return this.#fetchCurrent(row, outcome.currentEtag, signal, permit);
    if (
      outcome.kind === 'unverified' ||
      outcome.kind === 'principal-mismatch' ||
      outcome.kind === 'not-uploader' ||
      outcome.kind === 'lost-access'
    )
      return { kind: 'answered', expected, outcome };
    if (expected === null && outcome.kind !== 'completed') return { kind: 'changed' };
    return { kind: 'answered', expected, outcome };
  }

  async #commitComplete(
    row: AssetUploadRow,
    server: UploadServerPlan,
    result: CompleteResult,
    permit: SafetyPermit | undefined,
  ): Promise<void> {
    const current = this.#isCurrent(row, server.uploadId);
    if (current === null) return;
    const progress = this.#progressOf(row.relPathFold);
    if (result.kind === 'changed') {
      progress.knowledge = { kind: 'changed' };
      this.#kick(0);
      return;
    }
    if (result.kind === 'stale') {
      await this.#commitStale(current, result);
      return;
    }
    const { outcome, expected } = result;
    switch (outcome.kind) {
      case 'unverified':
        this.#pauseUnverifiedUpload(current);
        return;
      case 'completed': {
        this.#uploadSucceeded(current.relPath);
        const matched = expected !== null && sameUploadDigest(expected, outcome.digest);
        const stored = matched ? outcome : { assetId: outcome.assetId, path: outcome.path };
        const settledAt = await this.#settleUpload(current, stored, 'completed', permit);
        if (expected !== null && !matched) this.#retryMismatch(current, outcome, settledAt);
        else this.#mismatches.delete(outcome.assetId);
        this.#reportCloudDeleteReversal(current, outcome.path);
        return;
      }
      case 'missing': {
        const missing = new Set(outcome.parts);
        const received =
          progress.knowledge.kind === 'open'
            ? [...progress.knowledge.received]
            : Array.from({ length: server.partCount }, (_, index) => index + 1);
        progress.knowledge = {
          kind: 'open',
          received: new Set(received.filter((partNumber) => !missing.has(partNumber))),
        };
        this.#kick(0);
        return;
      }
      case 'ended':
        await this.#reactToEnding(current, outcome);
        return;
      case 'content-mismatch':
        this.#forgetUpload(current);
        this.#digests.delete(current.relPathFold);
        this.#kick(this.#backoffPath(current.relPathFold));
        return;
      case 'lost-access':
        this.#holdLostAccess(current);
        return;
      case 'not-uploader':
      case 'principal-mismatch':
        this.#refusedAsUploader(current, outcome.kind);
        return;
      case 'throttled':
        this.#kick(this.#backoffPathFor(current.relPathFold, outcome.retryAfterMs));
        return;
      case 'transient':
        this.#kick(this.#backoffPath(current.relPathFold, outcome));
        return;
      case 'unserved':
        this.#kick(
          this.#backoffPathFor(current.relPathFold, this.#pauseCloudOutdated(current.relPath)),
        );
        return;
      default:
        assertNeverUploadOutcome(outcome);
    }
  }

  #retryMismatch(
    row: AssetUploadRow,
    completed: Extract<UploadCompleteOutcome, { kind: 'completed' }>,
    settledAt: RelPath | null,
  ): void {
    countAssetEvent('upload_digest_mismatch');
    const retries = this.#mismatches.get(completed.assetId) ?? 0;
    this.#log.warn(
      { event: 'asset.upload.digest-mismatch', retries },
      'The cloud digest of a completed upload differs from the digest of the parts the daemon sent',
    );
    if (retries >= MAX_DIGEST_MISMATCH_RETRIES || settledAt === null) {
      this.#mismatches.delete(completed.assetId);
      this.#openHold({
        subject: { kind: 'asset', assetId: completed.assetId },
        relPath: completed.path,
        reason: 'cloud-copy-damaged',
        fingerprint: { kind: 'name', path: completed.path, failedCheck: 'upload-digest-mismatch' },
        firstSeenMs: this.#now(),
      });
      return;
    }
    this.#mismatches.set(completed.assetId, retries + 1);
    this.#openUpload({
      relPath: settledAt,
      cloudName: completed.path,
      intent: { kind: 'replace', assetId: completed.assetId, ifMatch: completed.etag },
      sha256: row.sha256,
      hints: this.#custody.byAssetId(this.#ws, completed.assetId)?.hints ?? row.hints,
    });
    this.#kick(0);
  }

  #recreateUpload(row: AssetUploadRow): void {
    if (row.server !== null) this.#superseded.set(row.relPathFold, row.server.uploadId);
    this.#custody.rekeyUpload(this.#ws, row.relPathFold, this.#newKey());
    this.#progress.delete(row.relPathFold);
    countAssetEvent('upload_recreated');
    this.#kick(0);
  }

  async #reactToEnding(row: AssetUploadRow, ended: UploadEnded): Promise<void> {
    const admitted = this.#recheckAdmission(row.relPath);
    if (admitted.kind === 'unavailable') return;
    const reaction = endingReaction(
      ended,
      this.#removedUploads.get(row.relPathFold) === row.idempotencyKey,
    );
    switch (reaction.kind) {
      case 'recreate':
        this.#recreateUpload(row);
        return;
      case 'hold-unsupported':
        this.#forgetUpload(row);
        this.#uploadRefused({ kind: 'unsupported' }, row.relPath, row.sha256);
        return;
      case 'hold-removed':
        this.#forgetUpload(row);
        this.#links.discarded(row.relPathFold);
        this.#openHold({
          subject: { kind: 'path', fold: row.relPathFold },
          relPath: row.relPath,
          reason: reaction.reason,
          fingerprint: { kind: 'bytes', sha256: row.sha256 },
          firstSeenMs: this.#now(),
        });
        return;
      case 'forget': {
        if (admitted.kind === 'excluded') {
          this.#retireExcludedUpload(row);
          return;
        }
        const staged = this.#mode === 'upload-only' ? await this.#unchangedFile(row) : null;
        if (staged !== null) {
          const current = this.#recheckAdmission(row.relPath);
          if (current.kind === 'unavailable') return;
          if (current.kind === 'excluded') {
            this.#retireExcludedUpload(row);
            return;
          }
          const permit = this.#admit('local-landing', { relPath: row.relPath });
          if (permit === null) {
            this.#withheld([row.relPath]);
            return;
          }
          await crossWith(permit, () => this.#fs.unlink(staged));
        }
        this.#forgetUpload(row);
        this.#links.discarded(row.relPathFold);
        this.#kick(0);
        return;
      }
    }
  }

  async #settleUpload(
    row: AssetUploadRow,
    stored: {
      readonly assetId: AssetId;
      readonly path: RelPath;
      readonly etag?: CloudEtag;
    },
    answer: 'completed' | 'deduped',
    permit: SafetyPermit | undefined,
  ): Promise<RelPath | null> {
    const { relPath, sha256, hints, intent } = row;
    const byteLength = hints.size;
    const { assetId, path, etag } = stored;
    this.#churn.delete(row.relPathFold);
    const settled = (): void => {
      this.#links.pump();
      if (answer === 'completed') this.#reportSettled(row, path);
    };
    const settleLinks = (): void =>
      this.#links.settled([row.relPathFold, pathFold(row.cloudName), pathFold(path)], path, {
        fold: row.relPathFold,
        sha256: row.sha256,
      });
    if (intent.kind === 'replace') {
      this.#custody.atomically(() => {
        this.#custody.settleBytes(this.#ws, intent.assetId, { sha256, byteLength, hints, etag });
        this.#custody.dropUpload(this.#ws, row.relPathFold);
        settleLinks();
      });
      this.#clearUploadRuntime(row.relPathFold);
      this.#cloudChanged(intent.assetId);
      countAssetEvent('replaced');
      settled();
      return relPath;
    }
    const retiring = (write: () => void): void =>
      this.#custody.atomically(() => {
        if (intent.supersedes !== null) this.#custody.forget(this.#ws, intent.supersedes);
        write();
        this.#custody.dropUpload(this.#ws, row.relPathFold);
        settleLinks();
      });
    if (cloudEquivalent(path, relPath) || this.#mode === 'upload-only') {
      retiring(() =>
        this.#custody.settle(this.#ws, {
          assetId,
          relPath,
          sha256,
          byteLength,
          hints,
          etag,
          ...(cloudEquivalent(path, relPath) ? cloudSpelledAs(relPath, path) : {}),
        }),
      );
      this.#clearUploadRuntime(row.relPathFold);
      this.#cloudChanged(assetId);
      countAssetUploaded(this.#mode, answer);
      settled();
      return relPath;
    }
    retiring(() => this.#custody.claim(this.#ws, { assetId, relPath, sha256, byteLength, etag }));
    this.#clearUploadRuntime(row.relPathFold);
    this.#cloudChanged(assetId);
    countAssetUploaded(this.#mode, answer);
    settled();
    try {
      const followed = await this.#followServerName(row, assetId, path, permit);
      if (followed === null) {
        const landing = this.#derive(permit, 'local-landing', { relPath: path });
        this.#assertAssetAdmitted(relPath, path);
        crossWith(landing, () => this.#custody.move(this.#ws, assetId, path));
      }
      return followed;
    } catch (err) {
      if (!isSafetyRefusal(err)) throw err;
      this.#withheld([relPath, path]);
      return null;
    }
  }

  #reportCloudDeleteReversal(row: AssetUploadRow, path: RelPath): void {
    if (row.intent.kind === 'mint' && row.intent.supersedes !== null)
      this.#notice('asset-cloud-delete-reversed', path, null);
  }

  async #followServerName(
    row: AssetUploadRow,
    assetId: AssetId,
    path: RelPath,
    permit: SafetyPermit | undefined,
  ): Promise<RelPath | null> {
    const { relPath, hints } = row;
    const landing = this.#derive(permit, 'local-landing', { relPath: path });
    const src = this.#writeTarget(relPath);
    const dst = this.#writeTarget(path);
    const before = await this.#fs.lstat(src);
    if (before.kind !== 'file' || !sameStatHints(before.hints, hints)) return null;
    if ((await this.#fs.lstat(dst)).kind !== 'absent') return null;
    this.#assertAssetAdmitted(relPath, path);
    await this.#ensureDirectory(landing, dirname(dst));
    if (
      (await crossWith(landing, () =>
        this.#moveIfFree(src, dst, () => this.#assertAssetAdmitted(relPath, path)),
      )) === 'taken'
    ) {
      this.#dirty.set(pathFold(path), path);
      return null;
    }
    this.#custody.atomically(() => {
      this.#custody.move(this.#ws, assetId, path);
      this.#custody.confirm(this.#ws, assetId, hints);
    });
    this.#digests.delete(row.relPathFold);
    countAssetRenamed('remote');
    this.#emit({ kind: 'renamed', from: relPath, to: path, direction: 'remote' });
    return path;
  }

  #holdLostAccess(row: AssetUploadRow): void {
    this.#openHold({
      subject: { kind: 'path', fold: row.relPathFold },
      relPath: row.relPath,
      reason: 'lost-access',
      fingerprint: { kind: 'stat', hints: row.hints },
      firstSeenMs: this.#now(),
    });
  }

  #holdRejectedSnapshot(row: AssetUploadRow): void {
    const { intent } = row;
    if (intent.kind === 'mint') {
      this.#openHold({
        subject: { kind: 'path', fold: row.relPathFold },
        relPath: row.relPath,
        reason: 'cloud-rejected',
        fingerprint: { kind: 'bytes', sha256: row.sha256 },
        firstSeenMs: this.#now(),
      });
      return;
    }
    this.#openHold({
      subject: { kind: 'asset', assetId: intent.assetId },
      relPath: row.relPath,
      reason: 'cloud-rejected',
      fingerprint: {
        kind: 'record',
        sha256: this.#custody.byAssetId(this.#ws, intent.assetId)?.sha256 ?? null,
        etag: intent.ifMatch,
        path: row.cloudName,
      },
      firstSeenMs: this.#now(),
    });
  }

  #holdDamaged(row: AssetUploadRow): void {
    this.#openHold({
      subject: { kind: 'path', fold: row.relPathFold },
      relPath: row.relPath,
      reason: 'local-copy-damaged',
      fingerprint: { kind: 'stat', hints: row.hints },
      firstSeenMs: this.#now(),
    });
  }

  #uploadRefused(
    result:
      | {
          readonly kind:
            | 'too-large'
            | 'unsupported'
            | 'name-refused'
            | 'reserved-path'
            | 'storage-full'
            | 'unserved';
        }
      | { readonly kind: 'name-clash'; readonly clashesWith: RelPath }
      | { readonly kind: 'throttled'; readonly retryAfterMs: number }
      | { readonly kind: 'over-quota'; readonly limitBytes: number | null }
      | { readonly kind: 'storage-limit' }
      | { readonly kind: 'transient'; readonly unreachable?: true },
    relPath: RelPath,
    sha256: Sha256Hex,
  ): void {
    const fold = pathFold(relPath);
    const now = this.#now();
    switch (result.kind) {
      case 'too-large':
      case 'unsupported':
        this.#openHold({
          subject: { kind: 'path', fold },
          relPath,
          reason: result.kind === 'too-large' ? 'too-large' : 'unsupported-file',
          fingerprint: { kind: 'bytes', sha256 },
          firstSeenMs: now,
        });
        return;
      case 'name-refused':
      case 'reserved-path':
        this.#openHold({
          subject: { kind: 'path', fold },
          relPath,
          reason: result.kind,
          fingerprint: { kind: 'name', path: relPath },
          firstSeenMs: now,
        });
        return;
      case 'name-clash':
        this.#openHold({
          subject: { kind: 'path', fold },
          relPath,
          reason: 'name-clash',
          fingerprint: { kind: 'clash', path: relPath, clashesWith: result.clashesWith },
          firstSeenMs: now,
        });
        return;
      case 'throttled': {
        const wasThrottled = uploadLegThrottled(this.#leg);
        this.#stepLeg({ kind: 'create-throttled', untilMs: now + result.retryAfterMs });
        if (!wasThrottled) {
          this.#notice(
            'asset-uploads-waiting',
            relPath,
            `${Math.ceil(result.retryAfterMs / 1000)}s`,
          );
        }
        this.#reportRefusedAndLegPaused(relPath);
        this.#kick(result.retryAfterMs);
        return;
      }
      case 'storage-full': {
        const storageFullShown = uploadLegOwesResumedNotice(this.#leg);
        const wait = this.#rungWait(uploadLegRung(this.#leg));
        this.#stepLeg({ kind: 'probe-refused', cause: 'storage-full', untilMs: now + wait });
        if (!storageFullShown) this.#notice('asset-storage-full', relPath, null);
        this.#reportRefusedAndLegPaused(relPath);
        this.#kick(wait);
        return;
      }
      case 'over-quota': {
        if (this.#overQuota.size === 0) {
          const limit =
            result.limitBytes === null ? null : formatDecimalByteSize(result.limitBytes);
          this.#notice('asset-storage-quota-exceeded', relPath, limit);
        }
        this.#overQuota.add(fold);
        this.#report(relPath, { kind: 'leg-paused', cause: 'storage-quota' });
        this.#kick(this.#backoffPathFor(fold, STORAGE_QUOTA_REPROBE_MS));
        return;
      }
      case 'storage-limit': {
        if (this.#overQuota.size === 0) this.#notice('asset-storage-limit-reached', relPath, null);
        this.#overQuota.add(fold);
        this.#report(relPath, { kind: 'leg-paused', cause: 'storage-quota' });
        this.#kick(this.#backoffPathFor(fold, STORAGE_QUOTA_REPROBE_MS));
        return;
      }
      case 'transient': {
        const wait = this.#backoffPath(fold, result);
        this.#report(relPath, result.unreachable === true ? WAITING_FOR_CONNECTION : RETRYING);
        this.#kick(wait);
        return;
      }
      case 'unserved':
        this.#kick(this.#pauseCloudOutdated(relPath));
        return;
    }
  }

  #pauseCloudOutdated(relPath: RelPath): number {
    const wait = this.#rungWait(uploadLegRung(this.#leg));
    const now = this.#now();
    this.#stepLeg({ kind: 'probe-refused', cause: 'unserved', untilMs: now + wait });
    this.#reportRefusedAndLegPaused(relPath);
    return wait;
  }

  #stepLeg(event: UploadLegEvent): UploadLegStep {
    const from = this.#leg;
    const { step, next } = stepUploadLeg(from, event);
    if (step.kind === 'refuse') this.#legLog.refused(event.kind, from.kind, step.refusal);
    if (step.kind !== 'move') return step;
    this.#leg = next;
    this.#legLog.moved(event.kind, from.kind, next.kind);
    return step;
  }

  #endRateLimitOnceDrained(): void {
    if (!uploadLegThrottleOver(this.#leg, this.#now())) return;
    if (this.#uploadsDeferred || this.#uploadRows.size > 0) return;
    for (const { status } of this.#reported.values()) {
      if (AWAITS_CLOUD[status.kind]) return;
    }
    const roomFoundBy = uploadLegRoomFoundBy(this.#leg);
    this.#stepLeg({ kind: 'drained' });
    if (roomFoundBy !== null) this.#notice('asset-uploads-resumed', roomFoundBy, null);
  }

  #uploadSucceeded(relPath: RelPath): void {
    const fold = pathFold(relPath);
    this.#pathBackoff.delete(fold);
    this.#mismatchedUnder = null;
    if (this.#overQuota.delete(fold) && this.#overQuota.size === 0) {
      this.#notice('asset-uploads-resumed', relPath, null);
    }
    const storageFreed = uploadLegOwesResumedNotice(this.#leg);
    this.#stepLeg({ kind: 'upload-landed', relPath });
    if (storageFreed && !uploadLegThrottled(this.#leg))
      this.#notice('asset-uploads-resumed', relPath, null);
  }

  #rungWait(rung: number): number {
    return jitterBackoff(this.#ladder[Math.min(rung, this.#ladder.length - 1)] ?? 0, this.#random);
  }

  #backoffPathFor(fold: PathFold, waitMs: number): number {
    const rung = this.#pathBackoff.get(fold)?.rung ?? 0;
    this.#pathBackoff.set(fold, { untilMs: this.#now() + waitMs, rung, unreachable: false });
    return waitMs;
  }

  #backoffPath(fold: PathFold, failure: { readonly unreachable?: true } = {}): number {
    this.#requestListingIfUnreachable(failure.unreachable);
    const rung = this.#pathBackoff.get(fold)?.rung ?? 0;
    const wait = this.#rungWait(rung);
    this.#pathBackoff.set(fold, {
      untilMs: this.#now() + wait,
      rung: rung + 1,
      unreachable: failure.unreachable === true,
    });
    return wait;
  }

  #backoffAssetFor(assetId: AssetId, waitMs: number): void {
    const rung = this.#assetBackoff.get(assetId)?.rung ?? 0;
    this.#assetBackoff.set(assetId, { untilMs: this.#now() + waitMs, rung });
    this.#kick(waitMs);
  }

  #backoffAsset(assetId: AssetId, failure: { readonly unreachable?: true } = {}): void {
    this.#requestListingIfUnreachable(failure.unreachable);
    const rung = this.#assetBackoff.get(assetId)?.rung ?? 0;
    const wait = this.#rungWait(rung);
    this.#assetBackoff.set(assetId, { untilMs: this.#now() + wait, rung: rung + 1 });
    this.#kick(wait);
  }

  #requestListingIfUnreachable(unreachable: true | undefined): void {
    if (unreachable !== true || this.#offline) return;
    const now = this.#listingRefreshClock();
    const quietMs = now - this.#lastUnreachableAtMs;
    this.#lastUnreachableAtMs = now;
    if (quietMs >= this.#listingRefreshIntervalMs()) this.#requestListing();
  }

  #commitRenameRemote(
    settlement: AssetSettlement,
    record: AssetRecord,
    to: RelPath,
    outcome: AssetRenameOutcome,
  ): void {
    switch (outcome.kind) {
      case 'renamed': {
        const repairs = (outcome.pendingRepairs ?? []).map(({ path, documentId }) =>
          this.#custody.recordLink(this.#ws, {
            relPath: settlement.relPath,
            documentPath: path,
            pageId: documentId,
            sha256: settlement.sha256,
            createdMs: this.#now(),
            ...(settlement.hints === null ? {} : { localHints: settlement.hints }),
          }),
        );
        for (const repair of repairs)
          this.#custody.planLinkFix(this.#ws, repair.relPathFold, repair.documentPath, {
            to,
            trigger: 'naming',
          });
        const followed = this.#links.retarget(
          this.#custody.linksOf(this.#ws, settlement.relPathFold),
          to,
          null,
          { fold: settlement.relPathFold, sha256: settlement.sha256 },
        );
        this.#custody.relocateLinks(this.#ws, followed, to);
        this.#custody.move(this.#ws, settlement.assetId, to);
        this.#assetBackoff.delete(settlement.assetId);
        this.#cloudChanged(settlement.assetId);
        countAssetRenamed('local');
        this.#emit({ kind: 'renamed', from: settlement.relPath, to, direction: 'local' });
        this.#links.pump();
        return;
      }
      case 'source-gone':
        this.#custody.forget(this.#ws, settlement.assetId);
        this.#cloudChanged(settlement.assetId);
        return;
      case 'name-taken':
        this.#holdRenameTarget(settlement, to);
        this.#noticeOnce(
          'asset-rename-target-occupied',
          settlement.assetId,
          to,
          settlement.relPath,
        );
        return;
      case 'name-clash':
        this.#holdRenameTarget(settlement, to, outcome.clashesWith);
        return;
      case 'refused':
        this.#holdRenameTarget(settlement, to);
        return;
      case 'invalid-snapshot':
        this.#openHold({
          subject: { kind: 'asset', assetId: settlement.assetId },
          relPath: to,
          reason: 'cloud-rejected',
          fingerprint: renameFingerprint(record),
          firstSeenMs: this.#now(),
        });
        return;
      case 'stale':
        this.#cloudChanged(settlement.assetId);
        this.#backoffAsset(settlement.assetId);
        return;
      case 'transient':
        this.#backoffAsset(settlement.assetId, outcome);
        return;
      default:
        assertNeverRenameOutcome(outcome);
    }
  }

  #holdRenameTarget(settlement: AssetSettlement, to: RelPath, clashesWith?: RelPath): void {
    const fold = pathFold(to);
    this.#renameHeld.set(fold, settlement.assetId);
    this.#openHold({
      subject: { kind: 'path', fold },
      relPath: to,
      ...(clashesWith === undefined
        ? { reason: 'name-refused', fingerprint: { kind: 'name', path: to } }
        : { reason: 'name-clash', fingerprint: { kind: 'clash', path: to, clashesWith } }),
      firstSeenMs: this.#now(),
    });
  }

  #noticeOnce(
    reason: AssetNoticeReason,
    assetId: AssetId | null,
    relPath: RelPath,
    detail: RelPath | null,
  ): void {
    const key = assetNoticeKey(reason, assetId, pathFold(relPath));
    if (this.#raisedNotices.has(key)) return;
    this.#raisedNotices.add(key);
    this.#notice(reason, relPath, detail);
  }

  #commitTombstone(
    settlement: AssetSettlement,
    record: AssetRecord,
    outcome: AssetDeleteOutcome,
  ): void {
    switch (outcome.kind) {
      case 'deleted':
      case 'already-gone':
        this.#custody.forget(this.#ws, settlement.assetId);
        this.#assetBackoff.delete(settlement.assetId);
        this.#cloudChanged(settlement.assetId);
        this.#emit({
          kind: 'deleted',
          relPath: settlement.relPath,
          direction: 'local',
          trashedPath: null,
        });
        return;
      case 'refused':
        this.#log.warn(
          { reason: outcome.reason },
          'the cloud refused to delete a path it listed; backing off',
        );
        this.#backoffAsset(settlement.assetId);
        return;
      case 'stale':
        this.#log.info(
          { assetId: settlement.assetId },
          'the cloud attachment changed after this folder saw it; its local deletion is not applied',
        );
        this.#cloudChanged(settlement.assetId);
        this.#backoffAsset(settlement.assetId);
        return;
      case 'invalid-snapshot':
        this.#openHold({
          subject: { kind: 'asset', assetId: settlement.assetId },
          relPath: settlement.relPath,
          reason: 'cloud-rejected',
          fingerprint: recordFingerprint(record),
          firstSeenMs: this.#now(),
        });
        return;
      case 'transient':
        this.#backoffAsset(settlement.assetId, outcome);
        return;
    }
  }

  noteCloudChange(assetId: AssetId): void {
    this.#cloudChanged(assetId);
  }

  async settleRecovered(
    row: AssetUploadRow,
    applied: { readonly assetId: AssetId; readonly path: RelPath; readonly etag: CloudEtag },
  ): Promise<void> {
    await this.#settleUpload(row, applied, 'completed', undefined);
  }

  #cloudChanged(assetId: AssetId): void {
    this.#cloudEpoch++;
    this.#cloudTouchedAtEpoch.set(assetId, this.#cloudEpoch);
  }

  routesToAsset(relPath: RelPath): boolean {
    const admission = this.#routedAdmission(relPath, this.#routesToAssets);
    if (admission?.kind === 'unavailable') this.#recordAssetAdmission(relPath, admission);
    this.#projectHoldChanges();
    return admission !== null;
  }

  #linkAdmission(relPath: RelPath): PathAdmission {
    const unprojected = this.#holdsChanged;
    const admission = this.#assetAdmission(relPath);
    if (!unprojected && this.#holdsChanged) {
      queueMicrotask(() =>
        this.#projectDetached('the asset hold table could not be shown; the next tick shows it'),
      );
    }
    return admission;
  }

  #projectDetached(failure: string): void {
    try {
      this.#projectHoldChanges();
    } catch (err) {
      this.#holdsChanged = true;
      this.#log.error({ err: asError(err) }, failure);
    }
  }

  #recheckAdmission(relPath: RelPath): PathAdmission {
    const admission = this.#readAssetAdmission(relPath);
    if (admission.kind === 'unavailable') this.#retryUnavailable(relPath, admission);
    else this.#recordAssetAdmission(relPath, admission);
    return admission;
  }

  #routedAdmission(
    relPath: RelPath,
    routes: (relPath: RelPath, admission: RoutedAdmission) => boolean,
  ): RoutedAdmission | null {
    const admission = this.#readAssetAdmission(relPath);
    if (admission.kind !== 'unavailable') this.#recordAssetAdmission(relPath, admission);
    if (admission.kind === 'excluded') return null;
    if (routes(relPath, admission)) return admission;
    if (admission.kind === 'admitted') this.#settleRetrying(pathFold(relPath));
    return null;
  }

  #settleRetrying(fold: PathFold): void {
    if (this.#reported.get(fold)?.status.kind === 'retrying') this.#reportGone(fold);
  }

  #assetAdmission(relPath: RelPath): PathAdmission {
    const admission = this.#readAssetAdmission(relPath);
    this.#recordAssetAdmission(relPath, admission);
    return admission;
  }

  #recordAssetAdmission(relPath: RelPath, admission: PathAdmission): boolean {
    const fold = pathFold(relPath);
    const subject: HoldSubject = { kind: 'path', fold };
    const existing = this.#custody.holdFor(this.#ws, subject);
    if (admission.kind === 'unavailable') {
      const code =
        'code' in admission.error && typeof admission.error.code === 'string'
          ? admission.error.code
          : 'UNKNOWN';
      if (this.#spellingFailures.get(fold) !== code) {
        this.#spellingFailures.set(fold, code);
        this.#log.warn(
          { relPath, code, err: admission.error },
          'the stored spelling of an asset path could not be checked; retrying',
        );
      }
      const reason = this.#spellingHoldReason(fold, admission.error);
      if (reason === null) {
        if (existing?.fingerprint.kind === 'spelling') this.#releaseSpellingHold(subject);
        return existing === null || existing.fingerprint.kind === 'spelling';
      }
      if (
        existing === null ||
        (existing.fingerprint.kind === 'spelling' && existing.reason !== reason)
      ) {
        this.#openHold({
          subject,
          relPath,
          reason,
          fingerprint: { kind: 'spelling' },
          firstSeenMs: existing?.firstSeenMs ?? this.#now(),
        });
        this.#holdsChanged = true;
      }
      return false;
    }
    this.#spellingFailures.delete(fold);
    this.#spellingWaits.delete(fold);
    if (existing?.fingerprint.kind === 'spelling') this.#releaseSpellingHold(subject);
    if (admission.kind === 'excluded') this.#settleRetrying(fold);
    return false;
  }

  #spellingHoldReason(fold: PathFold, error: Error): HoldReason | null {
    if (isErrno(error, 'ELOOP')) return 'path-refused';
    if (!clearsWithoutTheUser(error)) return isolatedHoldReason(error);
    return (this.#spellingWaits.get(fold)?.rung ?? 0) > this.#ladder.length ? 'permission' : null;
  }

  #releaseSpellingHold(subject: HoldSubject): void {
    this.#releaseHold(subject);
    this.#holdsChanged = true;
  }

  #projectHoldChanges(): void {
    if (this.#holdsChanged) this.#project();
  }

  #retryUnavailable(relPath: RelPath, admission: UnavailableAdmission): void {
    const fold = pathFold(relPath);
    const now = this.#now();
    let wait = this.#spellingWaits.get(fold);
    if (wait === undefined || now >= wait.untilMs) {
      const rung = wait?.rung ?? 0;
      wait = { untilMs: this.#sharedRetryDeadline(now, rung), rung: rung + 1 };
      this.#spellingWaits.set(fold, wait);
    }
    if (this.#recordAssetAdmission(relPath, admission)) this.#report(relPath, RETRYING);
    this.#wakeAt(wait.untilMs);
  }

  #sharedRetryDeadline(now: number, rung: number): number {
    const step = this.#ladder[Math.min(rung, this.#ladder.length - 1)] ?? 0;
    const grid = Math.max(1, jitterBackoff(step, () => 1) - jitterBackoff(step, () => 0));
    return Math.ceil((now + this.#rungWait(rung)) / grid) * grid;
  }

  #openHold(hold: AssetHold): boolean {
    const existing = this.#custody.holdFor(this.#ws, hold.subject);
    this.#custody.openHold(this.#ws, hold);
    const opened = existing === null || existing.reason !== hold.reason;
    if (opened) countAssetRefused(hold.reason, this.#mode);
    if (existing === null && hold.subject.kind === 'path')
      countFailureNotice('raised', hold.reason);
    return opened;
  }

  #releaseHold(subject: HoldSubject): void {
    const released = this.#custody.holdFor(this.#ws, subject);
    this.#custody.releaseHold(this.#ws, subject);
    if (subject.kind === 'path') {
      this.#renameHeld.delete(subject.fold);
      if (released !== null) countFailureNotice('resolved', released.reason);
    } else if (released !== null) this.#retireAssetHoldStatus(released);
  }

  #retireAssetHoldStatus(released: AssetHold): void {
    const fold = pathFold(released.relPath);
    const reported = this.#reported.get(fold);
    if (reported === undefined) return;
    const shown =
      released.fingerprint.kind === 'rename'
        ? reported.status.kind === 'held' && reported.status.reason === released.reason
        : this.#keepsCloudCopy(fold);
    if (!shown) return;
    this.#reported.delete(fold);
    this.#inherited.delete(fold);
    if (!this.#stopped) this.#emitStatus(reported.relPath, { kind: 'gone' });
  }
}
