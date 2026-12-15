import { type BigIntStats, lstatSync } from 'node:fs';
import { lstat, stat } from 'node:fs/promises';
import { join, posix, relative, sep } from 'node:path';
import { setImmediate, setTimeout as sleep } from 'node:timers/promises';
import {
  agentFacingPause,
  foldCase,
  isReservedBrainStatePath,
  LINKABLE_ASSET_EXTENSIONS,
  textSiblingOfPage,
} from '@inkeep/openknowledge-core';
import type { HostNameRules, LocalDiskNameHazard } from '@inkeep/openknowledge-core/asset-naming';
import { GIT_INDEX_LOCK } from '@inkeep/openknowledge-core/git-repository';
import { fileRouteOfName, NAME_ONLY_SCOPE } from '@inkeep/openknowledge-core/route-admit';
import {
  ATOMIC_TEMP_PATH_RE,
  boundedErrnoCode,
  isAppleDoubleSidecarPath,
} from '@inkeep/openknowledge-core/server';
import {
  escapeNameForDisplay,
  spellNameByCodePoint,
} from '@inkeep/openknowledge-core/unsafe-name-characters';
import {
  birthsAgree,
  bornTogether,
  bufferedLinkCustody,
  CustodyStore,
  createLaneRouter,
  equalPublicationBytes,
  type FolderWatcherHandle,
  type ManagedCopyPaths,
  ownsDiskLink,
  PublicationFileError,
  publicationArtifactPath,
  readPublicationFile,
  startFolderWatcher,
  Trash,
  toolRootLinks,
} from '@inkeep/openknowledge-daemon';
import {
  type ContentFilter,
  type ContentTrashUnsettledReason,
  describeResidentRetirementBlocks,
  FolderSyncPausedError,
  getLogger,
  isRecognizedResidentRetirement,
  isSupportedAssetFile,
  type NativeFolderEvent,
  nextFreshnessDelayMs,
  type ResidentRemoval,
  type ResidentRetirementReport,
  renamedDestinationNames,
  secretFileHeadAt,
  subscribeNativeFolderChanges,
  timedPassCoverage,
  type WatcherClock,
  type WatcherTimer,
  watcherClock,
} from '@inkeep/openknowledge-server';
import type {
  AgentWriteIntake,
  AgentWriteSettle,
  AgentWriteTakeIn,
} from '@inkeep/openknowledge-server/brain-runtime';
import {
  type DocId,
  type DocLifetime,
  parseDocId,
  type WriterActor,
} from '@inkeep/openknowledge-server/storage-runtime';
import {
  isStructurallyUnwatched,
  type WatcherDecisionRecorder,
} from '@inkeep/openknowledge-server/watcher-decisions';
import type { BrainStorageBundle as ProjectStorageBundle } from '@inkeep/openknowledge-sqlite-storage/brain-storage';
import type {
  BrainDb as ProjectDb,
  BrainTransaction as ProjectTransaction,
} from '@inkeep/openknowledge-sqlite-storage/db/contract';
import { LocalProjectionJournal } from '@inkeep/openknowledge-sqlite-storage/local-projection/journal';
import { outsideEditAwaitsIntake } from './destination-holds.ts';
import { forgetDisplacedVersions } from './displaced-versions.ts';
import {
  importedDocClassForFile,
  importedDocNameForFile,
  importedSuffixForFile,
  inImportScope,
} from './document-class.ts';
import { eventLoopTurnDue, nextEventLoopTurn, yieldIfEventLoopStarved } from './event-loop-turn.ts';
import {
  type BaselinePredicate,
  type LocalEmbeds,
  type LocalFileDecision,
  localFileProposal,
  reconcileLocalFile,
} from './file-intake.ts';
import {
  brainFolderIdentity,
  type FolderIdentity,
  holdsRecordedFolder,
} from './folder-identity.ts';
import {
  type FolderHold,
  type FolderMove,
  LIVE_FOLDER_PATHS,
  movedFolderPath,
  pathCovers,
} from './folder-projector.ts';
import {
  describeGitFence,
  GIT_FENCE_POLL_MS,
  GIT_TRANSITION_FENCE,
  type GitFenceObservation,
  GitTransitionDuringPass,
  gitFenceClearsByItself,
  type LocalGitFence,
  nestedRepositoryRoot,
  onlyGitTransitionFences,
  SHORT_HOLD_WAIT_MS,
} from './git-fence.ts';
import { GitKeepNewer } from './git-keep-newer.ts';
import {
  assertRootIdentity,
  type BrainFolderGone,
  BrainFolderGoneError,
  directoryListingsMatch,
  type FileSignatureStat,
  fileSignature,
  type HeldEntryUnreadable,
  type ImportedFile,
  InventoryChangedError,
  type InventoryFilter,
  InventoryNames,
  type InventoryReuse,
  inventoryImportedDocBatches,
  inventoryImportedDocs,
  NO_BYTES,
  type RootIdentity,
  settledRead,
  UNCHANGED_SETTLE_NS,
  type UnchangedLocalFile,
  yieldsToPageSibling,
} from './inventory.ts';
import { importLocalLinks } from './local-links.ts';
import { type RewriteMovedReferences, UnrewrittenMoves } from './moved-references.ts';
import {
  adoptRecreatedFolder,
  adoptUnwrittenPage,
  createLocalFile,
  createLocalFolder,
  deleteEmptyLocalFolder,
  deleteLocalFile,
  type LocalFileCreateClaim,
  type LocalNamespaceBinding,
  releaseLocalTextDocument,
  renameLocalFile,
  renameLocalFolder,
  retireLocalFile,
} from './namespace-intake.ts';
import {
  type HeldName,
  type LocalProjector,
  type OutsideFileHold,
  type ProjectionPass,
  ProjectionPathHeld,
  type ProjectionPathHold,
  type RecoveryHold,
} from './projector.ts';
import {
  type DiskChange,
  describePublicationFailure,
  type EntriesLeft,
  type FolderWait,
  type PublicationFailure,
} from './publication-failure.ts';

export type LocalNamespaceChange =
  | { readonly kind: 'created'; readonly name: string }
  | { readonly kind: 'renamed'; readonly from: string; readonly to: string }
  | { readonly kind: 'deleted'; readonly name: string };

export interface LocalFileSyncOptions {
  readonly db: ProjectDb;
  readonly nameRules?: HostNameRules;
  readonly storage: Pick<ProjectStorageBundle, 'transactCanonical' | 'docRegistry'>;
  readonly root: RootIdentity;
  readonly filter: InventoryFilter &
    Partial<Pick<ContentFilter, 'isPathIgnored' | 'isUnderSkillRoot'>> & {
      refresh?(): void;
    };
  readonly bindingId: string;
  readonly writer?: WriterActor;
  readonly projector: Pick<
    LocalProjector,
    'drain' | 'recoverOwnedPublications' | 'admitPublicationDestination' | 'close' | 'heldMove'
  >;
  readonly invalidateResident?: (
    name: string,
    removal?: ResidentRemoval,
    removed?: DocLifetime,
  ) => Promise<void>;
  readonly invalidateUnboundResident?: (name: string) => Promise<void>;
  readonly retirePendingResidents?: () => Promise<PendingResidentRetirements>;
  readonly pendingResidentRetirements?: () => PendingResidentRetirements;
  readonly onNamespaceChange?: (change: LocalNamespaceChange) => void;
  readonly onFolderGone?: (gone: BrainFolderGone) => void;
  readonly embeds?: LocalEmbeds;
  readonly rendersAsBaseline?: BaselinePredicate;
  readonly recordWatcherDecision?: WatcherDecisionRecorder;
  readonly onPass?: (pass: LocalFileSyncPass) => Promise<void> | void;
  readonly onUntrackedFileChange?: (relPaths: readonly string[]) => void;
  readonly gitFence?: LocalGitFence;
  readonly onWatchedPaths?: (paths: readonly string[]) => void;
  readonly retireAssetForDocument?: (relPath: string) => Promise<void>;
  readonly retireAssetForFolder?: (relPath: string) => Promise<void>;
  readonly publishResident: (
    docId: string,
    decision: Extract<LocalFileDecision, { kind: 'accepted' }>,
  ) => Promise<void>;
  readonly settleDocument?: (
    lineage: { readonly id: DocId; readonly epoch: string },
    timeoutMs: number,
  ) => Promise<boolean>;
  readonly holdIntake?: (relPath: string) => boolean;
  readonly holdDocument?: (docId: string) => boolean;
  readonly holdUnreadableDocuments?: boolean;
  readonly syncTrashDir?: string;
  readonly managedCopies?: ManagedCopyPaths;
  readonly rewriteReferences?: RewriteMovedReferences;
}

export interface LocalFileSyncStartOptions {
  readonly safetyFloorMs?: number;
  readonly unchanged?: readonly UnchangedLocalFile[];
}

export type PendingResidentRetirements = ResidentRetirementReport;

interface ClaimedLocalFile {
  readonly relPath: string;
  readonly guard: LocalFileCreateClaim;
}

export interface LocalFileSyncPass {
  readonly accepted: number;
  readonly conflicts: readonly string[];
  readonly namespaceChanges: readonly string[];
  readonly toleratedNamespaceChanges?: readonly string[];
  readonly claimed?: readonly ClaimedLocalFile[];
  readonly held?: readonly string[];
  readonly unreadable?: readonly string[];
  readonly heldNames?: readonly HeldName[];
  readonly refusedLinks?: readonly string[];
  readonly shadowed: readonly string[];
  readonly projection: ProjectionPass;
  readonly fenced?: { readonly reasons: readonly string[] };
  readonly pendingRetirements?: PendingResidentRetirements;
}

interface LinkedHold {
  readonly relPath: string;
  readonly identity: string;
}

interface StandingHolds {
  readonly links: readonly LinkedHold[];
  readonly store: boolean;
  readonly conflicts: readonly string[];
  readonly claimed: readonly string[];
}

const NO_HOLDS: StandingHolds = {
  links: [],
  store: false,
  conflicts: [],
  claimed: [],
};

const NO_STANDING_CONFLICTS: ReadonlySet<string> = new Set();

const HOLDING = {
  links: (holds) => holds.links.length > 0,
  store: (holds) => holds.store,
  conflicts: (holds, standing) => holds.conflicts.some((docId) => !standing.has(docId)),
  claimed: (holds) => holds.claimed.length > 0,
} as const satisfies Record<
  keyof StandingHolds,
  (holds: StandingHolds, standing: ReadonlySet<string>) => boolean
>;

function holdsNothing(holds: StandingHolds, standing: ReadonlySet<string>): boolean {
  return Object.values(HOLDING).every((holding) => !holding(holds, standing));
}

function recheckKey(holds: StandingHolds): string {
  return holds.conflicts.length > 0 || holds.claimed.length > 0
    ? JSON.stringify([holds.conflicts, holds.claimed])
    : '';
}

function activeBinding(
  tx: ProjectTransaction,
  bindingId: string,
):
  | { readonly workspaceId: string; readonly generation: string; readonly bindingEpoch: number }
  | undefined {
  const binding = tx.query<{ generation: string; binding_epoch: number }>(
    "SELECT generation, binding_epoch FROM local_projection_bindings WHERE binding_id = ? AND state = 'active'",
    [bindingId],
  ).rows[0];
  return binding === undefined
    ? undefined
    : {
        workspaceId: `${bindingId}:${binding.generation}:${binding.binding_epoch}`,
        generation: binding.generation,
        bindingEpoch: binding.binding_epoch,
      };
}

const LOGGED_HELD_NAMES = 20;
const NATIVE_WATCH_IGNORE = ['.git', 'node_modules'];
const OBSERVED_PATH_CAPACITY = 4096;
const CONFIRMING_WALK_LIMIT = 3;
const SKILL_MANIFEST = 'SKILL.md';
const SHORT_FENCE_POLL_MS = 100;
const STALE_INDEX_LOCK_MS = 60_000;
const SAFETY_PASS_FLOOR_MS = 5_000;
const SAFETY_PASS_CEILING_MS = 30_000;
const RACY_READ_FOLLOW_UP_MS = Number(UNCHANGED_SETTLE_NS / 1_000_000n);
const CONFIRMING_FOLLOW_UP_MS = 1_000;
const HELD_WORK_RETRY_MS = 5_000;
const HOLD_PROBE_MS = 1_000;
const HOLD_RECHECK_MS = 1_000;
const STORE_HOLD_SETTLE_MS = 250;
const LINKED_HOLD_PROBE_LIMIT = 256;
const FAILED_PASS_RETRIES_MS: readonly number[] = [1_000, 5_000];
export const BASE_SEQS_TEXT = 'SELECT doc_id, seq FROM base_content WHERE workspace_id = ?';

const log = getLogger('local-file-sync');

class LockNotSaved extends Error {
  constructor() {
    super('The branch lock could not be saved');
    this.name = 'LockNotSaved';
  }
}

const NOTHING_TAKEN_IN: AgentWriteIntake = { kind: 'none' };
const DEFERRED: AgentWriteIntake = { kind: 'deferred' };
const SAVE_HELD: AgentWriteSettle = { saved: false, reason: 'held' };
const SAVE_FENCED: AgentWriteSettle = { saved: false, reason: 'fenced' };
const SAVE_LATE: AgentWriteSettle = { saved: false, reason: 'late' };
const SAVE_CONFLICT: AgentWriteSettle = { saved: false, reason: 'conflict' };

interface UnreadableEntry {
  readonly unreadable: HeldEntryUnreadable;
  readonly held: HeldName;
}

interface UnreadableHold {
  readonly relPath: string;
  readonly hazard: 'held-unreadable';
  readonly entries: readonly [UnreadableEntry, ...UnreadableEntry[]];
}

type NameHold = HeldName | UnreadableHold;

interface MovedAsideFolderHold {
  readonly relPath: string;
  readonly hazard: 'folder-moved-aside';
  readonly movedTo: string;
  readonly recorded: FolderIdentity;
}

interface PublicationFailedHold {
  readonly relPath: string;
  readonly hazard: 'publication-failed';
  readonly kind: 'document' | 'folder';
  readonly failure: PublicationFailure;
}

type DocumentProjection =
  | {
      readonly projected: true;
      readonly heldName: HeldName | undefined;
      readonly conflictHold: PathHeldSettle | undefined;
      readonly movedAside: MovedAsideFolderHold | undefined;
      readonly failed: PublicationFailedHold | undefined;
    }
  | { readonly projected: false; readonly settle: AgentWriteSettle };

type PathHold =
  | NameHold
  | ProjectionPathHold
  | OutsideFileHold
  | MovedAsideFolderHold
  | PublicationFailedHold;

type PathHeldSettle = Extract<AgentWriteSettle, { readonly reason: 'path-held' }>;

type WriteErrorSettle = Extract<AgentWriteSettle, { readonly reason: 'write-error' }>;

type HeldPathKind = PathHeldSettle['heldKind'];

function savePathHeld(hold: PathHold, cause = describeHeldPath(hold)): PathHeldSettle {
  return {
    saved: false,
    reason: 'path-held',
    hazard: hold.hazard,
    heldPath: hold.relPath,
    heldKind: heldPathKindOf(hold),
    cause,
  };
}

function saveHeldBy(hold: PathHold): PathHeldSettle | WriteErrorSettle {
  if (hold.hazard !== 'publication-failed' || hold.failure.needs !== undefined)
    return savePathHeld(hold);
  return {
    saved: false,
    reason: 'write-error',
    heldPath: hold.relPath,
    heldKind: hold.kind === 'folder' ? 'folder' : 'file',
    cause: describeHeldPath(hold),
  };
}

function heldPathKindOf(hold: PathHold): HeldPathKind {
  switch (hold.hazard) {
    case 'held-unreadable': {
      const [{ unreadable, held }, ...others] = hold.entries;
      return others.length === 0 && unreadable.relPath === held.relPath ? 'folder' : 'folders';
    }
    case 'folder-moved-aside':
      return 'folders';
    case 'outside-file':
    case 'file-type':
      return 'file';
    default:
      return hold.kind === 'folder' ? 'folder' : 'file';
  }
}

function unreadableHoldOf(entries: readonly UnreadableEntry[]): UnreadableHold | undefined {
  const [first, ...rest] = [...entries].sort((a, b) =>
    a.held.relPath < b.held.relPath ? -1 : a.held.relPath > b.held.relPath ? 1 : 0,
  );
  return first === undefined
    ? undefined
    : { relPath: first.held.relPath, hazard: 'held-unreadable', entries: [first, ...rest] };
}

interface DocMappingRow {
  readonly rel_path: string;
  readonly deleted_at: number | null;
}

function takenIn(intake: AgentWriteIntake): AgentWriteTakeIn | undefined {
  return intake.kind === 'taken-in' ? intake : undefined;
}

async function conflictAfter(
  intake: AgentWriteIntake | undefined,
  held: PathHeldSettle | undefined,
  awaitsIntake: () => Promise<boolean>,
): Promise<AgentWriteSettle> {
  if (intake?.kind === 'refused' && intake.reason === 'invalid-utf8')
    return { saved: false, reason: 'conflict', intakeRefusal: intake.reason };
  if (held !== undefined) return held;
  return (await awaitsIntake()) ? SAVE_HELD : SAVE_CONFLICT;
}

interface NativeFolderBatch {
  readonly rescanRequired: boolean;
  readonly events: readonly NativeFolderEvent[];
  readonly intake: PromiseWithResolvers<void>;
}

interface ObservedEvents {
  readonly path: string;
  readonly type: NativeFolderEvent['type'];
  readonly kind: string;
  count: number;
}

function snapshotObserved(
  queue: ReadonlyMap<string, readonly ObservedEvents[]>,
): Map<string, ObservedEvents[]> {
  return new Map(
    [...queue].map(
      ([relPath, events]) => [relPath, events.map((entry) => ({ ...entry }))] as const,
    ),
  );
}

function settleObservedEvents(
  snapshot: Map<string, ObservedEvents[]>,
  queue: Map<string, ObservedEvents[]>,
  relPath: string,
  decide: (type: NativeFolderEvent['type']) => Parameters<WatcherDecisionRecorder>[0],
  record: WatcherDecisionRecorder | undefined,
): void {
  const events = snapshot.get(relPath);
  if (events === undefined) return;
  snapshot.delete(relPath);
  const queued = queue.get(relPath) ?? [];
  for (const { path, type, kind, count } of events) {
    const decision = decide(type);
    for (let recorded = 0; recorded < count; recorded++) record?.(decision, kind, path);
    const live = queued.find((entry) => entry.type === type && entry.kind === kind);
    if (live !== undefined) live.count -= count;
  }
  const pending = queued.filter((entry) => entry.count > 0);
  if (pending.length === 0) queue.delete(relPath);
  else queue.set(relPath, pending);
}

function standingHolds(pass: {
  readonly heldNames: ReadonlyMap<string, HeldName>;
  readonly heldIdentities: ReadonlyMap<string, string>;
  readonly conflicts: readonly string[];
  readonly claimed: readonly string[];
  readonly storeRefusedNames: boolean;
  readonly heldFolders: boolean;
}): StandingHolds {
  const links = [...pass.heldIdentities]
    .filter(([, relPath]) => pass.heldNames.get(relPath)?.hazard === 'hard-link')
    .map(([identity, relPath]): LinkedHold => ({ relPath, identity }))
    .slice(0, LINKED_HOLD_PROBE_LIMIT);
  return {
    links,
    store: pass.storeRefusedNames || pass.heldFolders,
    conflicts: pass.conflicts,
    claimed: [...pass.claimed].sort(),
  };
}

function linkedHoldLifted(root: string, hold: LinkedHold): boolean {
  const path = join(root, hold.relPath);
  let entry: BigIntStats | undefined;
  try {
    entry = lstatSync(path, { bigint: true, throwIfNoEntry: false });
  } catch {
    return false;
  }
  return (
    entry === undefined ||
    !entry.isFile() ||
    entry.nlink < 2n ||
    `${entry.dev}:${entry.ino}` !== hold.identity
  );
}

async function holdsSyncedBytes(
  db: ProjectDb,
  workspaceId: string,
  docId: string,
  bytes: Uint8Array,
): Promise<boolean> {
  const base = (
    await db.query<{ base_bytes: Uint8Array }>(
      'SELECT base_bytes FROM base_content WHERE workspace_id = ? AND doc_id = ?',
      [workspaceId, docId],
    )
  ).rows[0];
  return base !== undefined && Buffer.from(base.base_bytes).equals(bytes);
}

async function changedSinceInventory(root: RootIdentity, file: ImportedFile): Promise<boolean> {
  const observed = await lstat(join(root.path, file.relPath), { bigint: true }).catch(
    (error: unknown) => {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === 'ENOENT' || code === 'ENOTDIR') return undefined;
      throw error;
    },
  );
  return (
    observed?.isFile() !== true ||
    observed.nlink !== 1n ||
    `${observed.dev}:${observed.ino}` !== `${file.device}:${file.inode}` ||
    !birthsAgree(file.birthNs, observed.birthtimeNs > 0n ? String(observed.birthtimeNs) : null) ||
    fileSignature(observed) !== file.signature
  );
}

function readInsideSettleWindow(file: ImportedFile): boolean {
  const now = BigInt(Date.now()) * 1_000_000n;
  const modified = BigInt(file.modifiedNs);
  const changed = BigInt(file.changedNs);
  const youngest = modified > changed ? modified : changed;
  return youngest <= now && now - youngest <= UNCHANGED_SETTLE_NS;
}

async function ownedPublicationAliasDocId(
  root: RootIdentity,
  storage: Pick<ProjectStorageBundle, 'transactCanonical'>,
  workspaceId: string,
  mappingsByDoc: ReadonlyMap<
    string,
    { readonly rel_path: string; readonly deleted_at: number | null }
  >,
  relPath: string,
  entry: BigIntStats,
): Promise<string | undefined> {
  if (entry.nlink !== 2n) return undefined;
  const publications = (
    await storage.transactCanonical((tx) =>
      CustodyStore.fromTransaction(tx).listPublications(workspaceId),
    )
  ).filter(({ key, record }) => {
    const mapping = mappingsByDoc.get(key.docId);
    return (
      record.relPath === relPath &&
      (mapping === undefined ||
        (mapping.deleted_at === null &&
          (mapping.rel_path === relPath || record.sourceRemoval?.relPath === mapping.rel_path)))
    );
  });
  if (publications.length !== 1) return undefined;
  const [{ key, record }] = publications;
  const identity = `${entry.dev}:${entry.ino}`;
  for (const source of ['stage', 'capture'] as const) {
    const expected = source === 'stage' ? record.stagedIdentity : record.displacedIdentity;
    if (expected === null || expected !== identity) continue;
    const artifact = await lstat(
      join(root.path, publicationArtifactPath(relPath, record, source)),
      { bigint: true },
    ).catch((error: unknown) => {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
      throw error;
    });
    if (
      artifact?.isFile() === true &&
      artifact.nlink === 2n &&
      `${artifact.dev}:${artifact.ino}` === identity
    )
      return key.docId;
  }
  return undefined;
}

export class LocalFileSyncClosedError extends Error {
  constructor() {
    super('Local file sync is closed');
    this.name = 'LocalFileSyncClosedError';
  }
}

export class LocalFilesUnsettledError extends Error {
  readonly reason: ContentTrashUnsettledReason;

  constructor(reason: ContentTrashUnsettledReason, message: string) {
    super(message);
    this.name = 'LocalFilesUnsettledError';
    this.reason = reason;
  }
}

function unsettledReasonOf(
  pass: LocalFileSyncPass,
  options: {
    readonly tolerate?: (relPath: string) => boolean;
    readonly admitHeld?: (held: HeldName) => boolean;
  },
): ContentTrashUnsettledReason | undefined {
  if (pass.fenced !== undefined) return 'git-operation';
  if (pass.conflicts.length > 0 || pass.projection.conflicts.length > 0) return 'file-conflict';
  const moving =
    pass.namespaceChanges.length > 0 ||
    (pass.projection.failedPublications?.length ?? 0) > 0 ||
    (pass.pendingRetirements?.blocked.length ?? 0) > 0 ||
    passHolds(pass).folders.length > 0 ||
    pass.heldNames?.some(
      (held) =>
        held.kind !== 'file' &&
        options.tolerate?.(held.relPath) !== true &&
        options.admitHeld?.(held) !== true,
    ) === true;
  return moving ? 'items-moving' : undefined;
}

export class LocalFileSync {
  readonly #options: LocalFileSyncOptions;

  #writerField(): { readonly writer?: WriterActor } {
    const { writer } = this.#options;
    return writer === undefined ? {} : { writer };
  }
  readonly #unchanged = new Map<string, UnchangedLocalFile>();
  readonly #signedStats = new WeakMap<
    ImportedFile,
    { readonly stat: FileSignatureStat; readonly identity: string }
  >();
  readonly #names = new InventoryNames();
  readonly #observed = new Map<string, ObservedEvents[]>();
  readonly #gitKeepNewer: GitKeepNewer;
  readonly #observedFolders = new Map<string, ObservedEvents[]>();
  readonly #awaitingAdmission: NativeFolderEvent[] = [];
  readonly #nativeBacklog: NativeFolderBatch[] = [];
  #classifyAwaitingAdmission: (() => void) | undefined;
  readonly #ingested = new Map<string, string>();
  readonly #ingestedRemovals = new Set<string>();
  readonly #reportedShadowed = new Set<string>();
  #leftLive = new Set<string>();
  #lastPass: LocalFileSyncPass | undefined;
  #tail: Promise<unknown> = Promise.resolve();
  #closed = false;
  #gone: BrainFolderGoneError | undefined;
  #stopping = false;
  #quiescing = false;
  #fencedSince: number | undefined;
  #lockSince: number | undefined;
  #shortFenceSince: number | undefined;
  #refreshConflicts = new Map<string, string>();
  #drainedRetirements: PendingResidentRetirements['retired'] = [];
  #fenceReasons = '';
  #heldNames = JSON.stringify([[], []]);
  #heldPagePaths = JSON.stringify([]);
  #nameHeldDocs = new Map<string, NameHold>();
  #refusedLinks = new Map<string, string>();
  readonly #linkTrash: Trash | undefined;
  readonly #pathOf = (id: string): string =>
    this.#options.storage.docRegistry.pathForId(parseDocId(id)) ?? id;
  #movedAsideFolders: readonly MovedAsideFolderHold[] = [];
  #staleLockReported = false;
  #watcher: FolderWatcherHandle | undefined;
  readonly #clock: WatcherClock;
  #safetyFloorMs = SAFETY_PASS_FLOOR_MS;
  #passWakeup: WatcherTimer | undefined;
  #fencePoll: WatcherTimer | undefined;
  #holdProbe: WatcherTimer | undefined;
  #storeWakeup: WatcherTimer | undefined;
  #stopStoreWatch: (() => void) | undefined;
  #failedPasses = 0;
  #passesWithFailedWrites = 0;
  #confirmingFollowUps = 0;
  #racyRead = false;
  #racyFollowUpAt: number | undefined;
  #unconfirmedMissing = false;
  #holds = NO_HOLDS;
  #recheckedHolds = '';
  #scheduled = false;
  #untrackedNames: ReadonlySet<string> | undefined;
  #schedule: (() => void) | undefined;
  #onError: ((error: unknown) => void) | undefined;
  readonly #unexamined = new Set<string>();
  #examining = false;
  #projecting = false;
  #passFailed = false;
  readonly #unrewrittenMoves = new UnrewrittenMoves();

  constructor(options: LocalFileSyncOptions) {
    this.#options = options;
    this.#gitKeepNewer = new GitKeepNewer(options.gitFence);
    this.#clock = watcherClock();
    this.#linkTrash =
      options.syncTrashDir === undefined
        ? undefined
        : new Trash({ boundFolder: options.root.path, trashDir: options.syncTrashDir });
  }

  async #importDiskLinks(
    candidates: readonly string[],
    namespaceBinding: LocalNamespaceBinding,
  ): Promise<void> {
    const { storage, bindingId, root, gitFence } = this.#options;
    const refused = new Map<string, string>();
    await importLocalLinks(
      {
        transact: storage.transactCanonical,
        bindingId,
        folder: root.path,
        trash: this.#linkTrash,
        ...(this.#options.managedCopies !== undefined && {
          managedCopies: this.#options.managedCopies,
        }),
        skip: () => false,
        assertLanding: () => gitFence?.assertUnchanged(),
        failed: (relPath, error) => {
          if (error instanceof GitTransitionDuringPass) throw error;
          log.warn(
            { err: error, relPath },
            'A symlink in the folder was not set aside for the project link',
          );
        },
        held: () => undefined,
      },
      {
        candidates,
        registry: storage.docRegistry,
        createFolder: (path) => createLocalFolder(storage, namespaceBinding, root.path, path),
        attribution: {
          actor: 'file-system',
          session: `filesync:${bindingId}`,
          summary: undefined,
          ...this.#writerField(),
        },
        refused: (relPath, reason) => {
          if (this.#refusedLinks.get(relPath) !== reason)
            log.warn({ relPath, reason }, 'A symlink in the folder is not synced as a link');
          refused.set(relPath, reason);
        },
      },
    );
    this.#refusedLinks = refused;
  }

  async start(
    onError: (error: unknown) => void,
    { safetyFloorMs = SAFETY_PASS_FLOOR_MS, unchanged = [] }: LocalFileSyncStartOptions = {},
  ): Promise<LocalFileSyncPass> {
    if (this.#closed) throw new LocalFileSyncClosedError();
    if (this.#watcher) throw new Error('Local file sync is already running');
    if (!Number.isFinite(safetyFloorMs) || safetyFloorMs < 100)
      throw new Error('Invalid file sync interval');
    this.#safetyFloorMs = safetyFloorMs;
    for (const file of unchanged) this.#unchanged.set(file.file.relPath, file);
    const schedule = (): void => {
      if (this.#scheduled || !this.#wakeable()) return;
      this.#scheduled = true;
      void this.#serial(() => {
        this.#scheduled = false;
        return this.#run();
      }).catch(this.#reportFailure);
    };
    this.#schedule = schedule;
    this.#onError = onError;
    const { filter } = this.#options;
    const relevant = (absolute: string): boolean => {
      const relPath = relative(this.#options.root.path, absolute).split(sep).join('/');
      if (relPath === '' || relPath.startsWith('..')) return false;
      const parts = relPath.split('/');
      for (let depth = 1; depth <= parts.length; depth++)
        if (filter.isDirExcluded(parts.slice(0, depth).join('/'))) return false;
      return true;
    };
    const admitsNewSkill = (absolute: string): boolean => {
      const relPath = relative(this.#options.root.path, absolute).split(sep).join('/');
      return filter.isUnderSkillRoot?.(relPath) === true && !relevant(absolute);
    };
    const record = this.#options.recordWatcherDecision;
    const knownFolders = new Set<string>();
    const replacedFolders = new Set<string>();
    const learnRegistryFolders = (): void => {
      for (const folder of this.#options.storage.docRegistry.folderGraph())
        if (!replacedFolders.has(folder.path)) knownFolders.add(folder.path);
    };
    if (record !== undefined) learnRegistryFolders();
    const eventObserver = (
      decide: WatcherDecisionRecorder,
      admissionSettled = false,
    ): ((event: NativeFolderEvent) => void) => {
      let learned = false;
      const knownFolder = (relPath: string): boolean => {
        if (!learned && !knownFolders.has(relPath)) {
          learned = true;
          learnRegistryFolders();
        }
        return knownFolders.has(relPath);
      };
      const enqueue = (
        queue: Map<string, ObservedEvents[]>,
        relPath: string,
        event: NativeFolderEvent,
        kind: string,
      ): void => {
        const queued = queue.get(relPath);
        const same = queued?.find((entry) => entry.type === event.type && entry.kind === kind);
        if (same !== undefined) same.count++;
        else if (queued !== undefined)
          queued.push({ path: event.path, type: event.type, kind, count: 1 });
        else if (this.#observed.size + this.#observedFolders.size >= OBSERVED_PATH_CAPACITY)
          decide('unclassified-overflow', kind, event.path);
        else queue.set(relPath, [{ path: event.path, type: event.type, kind, count: 1 }]);
      };
      return (event) => {
        const relPath = relative(this.#options.root.path, event.path).split(sep).join('/');
        if (relPath === '' || relPath.startsWith('..') || isStructurallyUnwatched(relPath)) return;
        if (!admissionSettled && admitsNewSkill(event.path)) {
          if (this.#awaitingAdmission.length >= OBSERVED_PATH_CAPACITY)
            decide('unclassified-overflow', event.type, event.path);
          else this.#awaitingAdmission.push(event);
          return;
        }
        const excluded =
          !relevant(event.path) ||
          (isPagePath(relPath)
            ? filter.isExcluded(relPath)
            : filter.isPathIgnored?.(relPath) === true);
        if (excluded) {
          decide('drop-filter-excluded', event.type, event.path);
          return;
        }
        if (ATOMIC_TEMP_PATH_RE.test(relPath)) {
          decide('self-write-skip', event.type, event.path);
          return;
        }
        if (isPagePath(relPath)) {
          enqueue(this.#observed, relPath, event, event.type);
          return;
        }
        const kind = dispatchedKind(relPath, event, knownFolder);
        if (kind === 'folder-create') {
          knownFolders.add(relPath);
          replacedFolders.delete(relPath);
        }
        if ((kind === 'file-create' || kind === 'file-update') && knownFolder(relPath)) {
          knownFolders.delete(relPath);
          replacedFolders.add(relPath);
        }
        if (kind === undefined) decide('drop-stat-failed', event.type, event.path);
        else if (kind === 'folder-create' || kind === 'folder-delete')
          enqueue(this.#observedFolders, relPath, event, kind);
        else decide('dispatched', kind, event.path);
      };
    };
    if (record !== undefined)
      this.#classifyAwaitingAdmission = () => {
        const observe = eventObserver(record, true);
        for (const event of this.#awaitingAdmission.splice(0)) observe(event);
      };
    let subscribed = true;
    const intakeLive = (): boolean => subscribed && this.#wakeable();
    const takeInBatch = async ({ rescanRequired, events }: NativeFolderBatch): Promise<void> => {
      const observe = record === undefined ? undefined : eventObserver(record);
      let nestedRootLearned = false;
      let skillAdmitted = false;
      const changed: string[] = [];
      for (const event of events) {
        if (this.#learnsNestedRepository(event.path, relevant)) nestedRootLearned = true;
        observe?.(event);
        if (!rescanRequired && !skillAdmitted) {
          if (admitsNewSkill(event.path)) skillAdmitted = true;
          else if (relevant(event.path)) changed.push(event.path);
        }
        if (eventLoopTurnDue()) {
          await nextEventLoopTurn();
          if (!intakeLive()) return;
        }
      }
      if (nestedRootLearned) schedule();
      if (rescanRequired || skillAdmitted) schedule();
      else this.#examineChanges(changed);
    };
    const drainNativeBacklog = async (): Promise<void> => {
      for (
        let batch = this.#nativeBacklog[0];
        batch !== undefined;
        batch = this.#nativeBacklog[0]
      ) {
        if (intakeLive()) await takeInBatch(batch).catch(this.#reportFailure);
        if (intakeLive()) {
          this.#nativeBacklog.shift();
          batch.intake.resolve();
        } else for (const dropped of this.#nativeBacklog.splice(0)) dropped.intake.resolve();
      }
    };
    this.#watcher =
      (await subscribeNativeFolderChanges(
        this.#options.root.path,
        (paths, rescanRequired, events) => {
          this.#options.onWatchedPaths?.(paths);
          this.#nativeBacklog.push({
            rescanRequired,
            events,
            intake: Promise.withResolvers<void>(),
          });
          if (this.#nativeBacklog.length === 1) void drainNativeBacklog();
        },
        onError,
        {
          ignore: NATIVE_WATCH_IGNORE,
          onResubscribed: schedule,
          coverageWhileLost: this.timedPassCoverage(),
        },
      )) ??
      (await startFolderWatcher({
        folder: this.#options.root.path,
        router: createLaneRouter({
          scope: NAME_ONLY_SCOPE,
          fileAt: (relPath) => ({
            relPath,
            readHead: secretFileHeadAt(this.#options.root.path, relPath),
          }),
        }),
        onBatch: schedule,
        onAssetTouch: schedule,
        onError,
        ...(record === undefined ? {} : { onDecision: record }),
        ignored: (path, _absolute, directory) =>
          directory === null
            ? false
            : directory
              ? this.#options.filter.isDirExcluded(path)
              : this.#options.filter.isExcluded(path),
      }));
    try {
      return await this.reconcile();
    } catch (error) {
      subscribed = false;
      this.#stopWakeups();
      await this.#watcher.close();
      this.#watcher = undefined;
      throw error;
    }
  }

  nudge(): void {
    this.#schedule?.();
  }

  #learnsNestedRepository(path: string, relevant: (absolute: string) => boolean): boolean {
    const { gitFence, root } = this.#options;
    if (gitFence === undefined) return false;
    const nested = nestedRepositoryRoot(relative(root.path, path).split(sep).join('/'));
    return (
      nested !== undefined &&
      relevant(join(root.path, ...nested.split('/'))) &&
      gitFence.learnNestedRoot(nested)
    );
  }

  timedPassCoverage(): string {
    return timedPassCoverage(
      'the file sync timed pass',
      this.#safetyFloorMs,
      SAFETY_PASS_CEILING_MS,
    );
  }

  withFilesSettled<T>(
    operation: () => Promise<T>,
    options: {
      readonly tolerate?: (relPath: string) => boolean;
      readonly admitHeld?: (held: HeldName) => boolean;
      readonly action?: string;
    } = {},
  ): Promise<T> {
    if (this.#closed) return Promise.reject(new LocalFileSyncClosedError());
    return this.#serial(async () => {
      const before = await this.#settledPass(options.tolerate);
      this.#refuseWhileGitPauses(before, options.action);
      const unsettled = unsettledReasonOf(before, options);
      if (unsettled !== undefined)
        throw new LocalFilesUnsettledError(
          unsettled,
          unresolvedChangesError(before, this.#pathOf).message,
        );
      try {
        return await operation();
      } finally {
        await this.#run(options.tolerate);
      }
    });
  }

  withSettlePass<T>(
    operation: (pass: LocalFileSyncPass) => Promise<T>,
    options: {
      readonly tolerate?: (relPath: string) => boolean;
      readonly action?: string;
    } = {},
  ): Promise<T> {
    if (this.#closed) return Promise.reject(new LocalFileSyncClosedError());
    return this.#serial(async () => {
      const pass = await this.#settledPass(options.tolerate);
      this.#refuseWhileGitPauses(pass, options.action);
      const gitBefore = this.#gitLook();
      let result: T;
      try {
        result = await operation(pass);
      } catch (error) {
        await this.#run(options.tolerate);
        throw error;
      }
      const closing = await this.#settledPass(options.tolerate);
      this.#refuseWhileGitPauses(closing, options.action);
      if (this.#gitLook() !== gitBefore) throw new GitTransitionDuringPass();
      return result;
    });
  }

  #gitLook(): string | undefined {
    const observed = this.#options.gitFence?.observe();
    return observed?.kind === 'steady' ? `steady:${observed.key}` : observed?.kind;
  }

  #refuseWhileGitPauses(pass: LocalFileSyncPass, action: string | undefined): void {
    if (pass.fenced === undefined) return;
    const paused = this.#options.gitFence?.pausedFolder();
    if (paused !== undefined && !paused.clearsByItself)
      throw new FolderSyncPausedError(action ?? 'This action', paused.hold);
    throw new LocalFilesUnsettledError(
      'git-operation',
      unresolvedChangesError(pass, this.#pathOf).message,
    );
  }

  unsettledReason(): Promise<ContentTrashUnsettledReason | undefined> {
    if (this.#closed) return Promise.reject(new LocalFileSyncClosedError());
    return this.#serial(async () => unsettledReasonOf(await this.#settledPass(), {}));
  }

  reconcile(): Promise<LocalFileSyncPass> {
    if (this.#closed) return Promise.reject(new LocalFileSyncClosedError());
    return this.#serial(() => this.#run());
  }

  reconcileUnlessRefused<Refusal>(
    prepare: () => Refusal | undefined,
  ): Promise<{ readonly refusal: Refusal } | { readonly pass: LocalFileSyncPass }> {
    if (this.#closed) return Promise.reject(new LocalFileSyncClosedError());
    return this.#serial(async () => {
      const refusal = prepare();
      return refusal === undefined ? { pass: await this.#run() } : { refusal };
    });
  }

  reconcileSettled(): Promise<LocalFileSyncPass> {
    if (this.#closed) return Promise.reject(new LocalFileSyncClosedError());
    return this.#serial(() => this.#settledPass());
  }

  project(): Promise<LocalFileSyncPass> {
    if (this.#closed) return Promise.reject(new LocalFileSyncClosedError());
    return this.#serial(() => this.#projectCommitted());
  }

  async #projectCommitted(): Promise<LocalFileSyncPass> {
    let projected: LocalFileSyncPass | FullPassReason;
    try {
      projected = await this.#projectWithoutIntake();
    } catch (error) {
      if (error instanceof BrainFolderGoneError) throw this.#stopForGoneFolder(error);
      log.warn(
        { err: error, outcome: 'commit-projection-failed' },
        'Projecting committed changes on their own failed, so a full file sync pass runs instead',
      );
      return this.#settledPass(undefined, 'settle-only');
    }
    if (typeof projected !== 'string') return projected;
    log.debug(
      { outcome: 'commit-projection-full-pass', reason: projected },
      'Committed changes are projected by a full file sync pass',
    );
    return this.#settledPass(undefined, 'settle-only');
  }

  async #projectWithoutIntake(): Promise<LocalFileSyncPass | FullPassReason> {
    const { projector, gitFence } = this.#options;
    const last = this.#lastPass;
    if (last === undefined || this.#passFailed) return 'no-clean-pass';
    const standing = await this.#standingConflicts();
    if (!intakeLeftNothingHeld(last, standing)) return 'last-pass-held';
    if (!this.#intakeIsCurrent(standing)) return 'intake-pending';
    if (!(await this.#examineOwnWrites())) return 'outside-change-reported';
    if (!(await this.#committedPathsMatchDisk(standing))) return 'disk-differs-from-custody';
    await this.#assertRoot();
    if (gitFence?.observe().kind === 'busy') return 'git-busy';
    try {
      gitFence?.assertUnchanged();
    } catch (error) {
      if (error instanceof GitTransitionDuringPass) return 'git-changed';
      throw error;
    }
    const projection = await projector.drain({ scope: 'commits' });
    if (projection.stopped === true) return stoppedPass();
    if (!projectedEverything(projection, standing)) return 'projection-held';
    const pendingRetirements = this.#pendingRetirements();
    if ((pendingRetirements?.blocked.length ?? 0) > 0) return 'retirement-blocked';
    return {
      accepted: 0,
      conflicts: [],
      namespaceChanges: [],
      shadowed: last.shadowed,
      projection,
      ...(pendingRetirements === undefined ? {} : { pendingRetirements }),
    };
  }

  #intakeIsCurrent(standing: ReadonlySet<string>): boolean {
    return (
      !this.#scheduled &&
      this.#nativeBacklog.length === 0 &&
      this.#awaitingAdmission.length === 0 &&
      holdsNothing(this.#holds, standing)
    );
  }

  #standingConflicts(): Promise<ReadonlySet<string>> {
    const { db, bindingId } = this.#options;
    return db.transaction(
      (tx) => {
        const binding = activeBinding(tx, bindingId);
        if (binding === undefined) return NO_STANDING_CONFLICTS;
        const custody = CustodyStore.fromTransaction(tx);
        const { workspaceId } = binding;
        return new Set(
          custody
            .docIdsWithConflicts(workspaceId)
            .filter((docId) => custody.readPublication({ workspaceId, docId })?.phase === 'held'),
        );
      },
      { mode: 'deferred' },
    );
  }

  requestProjection(): void {
    if (this.#projecting || this.#scheduled || !this.#wakeable()) return;
    this.#projecting = true;
    this.#enqueue(() => {
      this.#projecting = false;
      return this.#projectCommitted().catch((error: unknown) => {
        if (!(error instanceof LocalFileSyncClosedError)) throw error;
      });
    });
  }

  #examineChanges(paths: readonly string[]): void {
    if (paths.length === 0 || !this.#wakeable()) return;
    for (const path of paths)
      this.#unexamined.add(relative(this.#options.root.path, path).split(sep).join('/'));
    if (this.#examining) return;
    this.#examining = true;
    this.#enqueue(async () => {
      this.#examining = false;
      if (this.#scheduled) return;
      let own: boolean;
      try {
        own = await this.#examineOwnWrites();
      } catch (error) {
        log.warn(
          { err: error, outcome: 'own-write-check-failed' },
          "Checking whether folder events were the host's own writes failed, so a full file sync pass runs",
        );
        own = false;
      }
      if (!own && !this.#scheduled) await this.#run();
    });
  }

  #enqueue(operation: () => Promise<unknown>): void {
    void this.#serial(operation).catch(this.#reportFailure);
  }

  #serial<T>(work: () => T | PromiseLike<T>): Promise<T> {
    const intakeSettled = this.#nativeBacklog.at(-1)?.intake.promise;
    const next = this.#tail
      .then(() => intakeSettled)
      .then(() => {
        if (this.#gone !== undefined) throw this.#gone;
        return work();
      })
      .catch((error: unknown) => {
        throw error instanceof BrainFolderGoneError ? this.#stopForGoneFolder(error) : error;
      });
    this.#tail = next.catch(() => undefined);
    return next;
  }

  readonly #reportFailure = (error: unknown): void => {
    if (!(error instanceof BrainFolderGoneError)) this.#onError?.(error);
  };

  async #examineOwnWrites(): Promise<boolean> {
    const relPaths = [...this.#unexamined];
    this.#unexamined.clear();
    if (relPaths.length === 0) return true;
    const observed = snapshotObserved(this.#observed);
    const decisions = await this.#ownWriteDecisions(relPaths);
    if (decisions === undefined) return false;
    for (const [relPath, decision] of decisions)
      settleObservedEvents(
        observed,
        this.#observed,
        relPath,
        () => decision,
        this.#options.recordWatcherDecision,
      );
    return true;
  }

  async #ownWriteDecisions(
    relPaths: readonly string[],
  ): Promise<ReadonlyMap<string, Parameters<WatcherDecisionRecorder>[0]> | undefined> {
    const pages = relPaths.filter((relPath) => !ATOMIC_TEMP_PATH_RE.test(relPath));
    if (pages.some((relPath) => !isPagePath(relPath))) return undefined;
    const { db, bindingId, root } = this.#options;
    const bases = await db.transaction(
      (tx) => {
        const binding = activeBinding(tx, bindingId);
        if (binding === undefined) return undefined;
        const { workspaceId } = binding;
        const custody = CustodyStore.fromTransaction(tx);
        const found = new Map<string, SyncedFile>();
        for (const relPath of pages) {
          const mapped = tx.query<{ doc_id: string; file_identity: string | null }>(
            `SELECT m.doc_id, m.file_identity FROM doc_mapping m JOIN docs d ON d.doc_id = m.doc_id
            WHERE m.workspace_id = ? AND m.rel_path = ? AND d.deleted_at IS NULL`,
            [workspaceId, relPath],
          ).rows;
          const row = mapped.length === 1 ? mapped[0] : undefined;
          const base =
            row === undefined
              ? undefined
              : custody.readBase({ workspaceId, docId: row.doc_id })?.baseBytes;
          if (row === undefined || base === undefined) return undefined;
          found.set(relPath, { bytes: base, fileIdentity: row.file_identity });
        }
        return found;
      },
      { mode: 'deferred' },
    );
    if (bases === undefined) return undefined;
    const decisions = new Map<string, Parameters<WatcherDecisionRecorder>[0]>();
    for (const [relPath, synced] of bases) {
      const entry = await syncedFileOnDisk(join(root.path, relPath), synced);
      if (entry === undefined) return undefined;
      decisions.set(
        relPath,
        this.#ingested.get(relPath) === fileSignature(entry) ? 'dispatched' : 'self-write-skip',
      );
    }
    return decisions;
  }

  async #committedPathsMatchDisk(standing: ReadonlySet<string>): Promise<boolean> {
    const { db, bindingId, root } = this.#options;
    const expected = await db.transaction(
      (tx) => {
        const binding = activeBinding(tx, bindingId);
        if (binding === undefined) return undefined;
        const { workspaceId } = binding;
        const custody = CustodyStore.fromTransaction(tx);
        if (custody.listPublications(workspaceId).some(({ key }) => !standing.has(key.docId)))
          return undefined;
        const pending = tx
          .query<{ doc_id: string; rel_path: string }>(
            `SELECT doc_id, rel_path FROM local_projection_obligations
          WHERE binding_id = ? AND generation = ? AND binding_epoch = ?
            AND settled_at IS NULL AND superseded_by IS NULL`,
            [bindingId, binding.generation, binding.bindingEpoch],
          )
          .rows.filter((row) => !standing.has(row.doc_id));
        const onDisk = new Map<string, SyncedFile | null>();
        for (const docId of new Set(pending.map((row) => row.doc_id))) {
          const key = { workspaceId, docId };
          const mapping = custody.readMapping(key);
          const base = custody.readBase(key)?.baseBytes;
          if (mapping === null) continue;
          if (base === undefined) return undefined;
          onDisk.set(mapping.relPath, { bytes: base, fileIdentity: mapping.fileIdentity ?? null });
        }
        for (const { rel_path } of pending) if (!onDisk.has(rel_path)) onDisk.set(rel_path, null);
        return onDisk;
      },
      { mode: 'deferred' },
    );
    if (expected === undefined) return false;
    for (const [relPath, synced] of expected) {
      const path = join(root.path, relPath);
      const matches =
        synced === null
          ? await nothingOnDisk(path)
          : (await syncedFileOnDisk(path, synced)) !== undefined;
      if (!matches) return false;
    }
    return true;
  }

  async #onlyHostWrites(
    files: readonly ImportedFile[],
    byPath: ReadonlyMap<
      string,
      {
        readonly doc_id: string;
        readonly deleted_at: number | null;
        readonly file_identity: string | null;
      }
    >,
    workspaceId: string,
  ): Promise<boolean> {
    const synced: { readonly file: ImportedFile; readonly docId: string }[] = [];
    for (const file of files) {
      const mapping = byPath.get(file.relPath);
      if (
        mapping === undefined ||
        mapping.deleted_at !== null ||
        mapping.file_identity !== `${file.device}:${file.inode}`
      )
        return false;
      synced.push({ file, docId: mapping.doc_id });
    }
    if (synced.length === 0) return true;
    return this.#options.storage.transactCanonical((tx) => {
      const custody = CustodyStore.fromTransaction(tx);
      return synced.every(({ file, docId }) => {
        const key = { workspaceId, docId };
        const published = custody.readAcknowledgedFile(key);
        const base = custody.readBase(key);
        return (
          published !== null &&
          base !== null &&
          published.fileIdentity === `${file.device}:${file.inode}` &&
          published.size === file.bytes.byteLength &&
          published.mtimeNs === file.modifiedNs &&
          published.ctimeNs === file.changedNs &&
          equalPublicationBytes(base.baseBytes, file.bytes)
        );
      });
    });
  }

  recheckDocuments(paths: readonly string[]): Promise<{ checked: number; found: number }> {
    if (this.#closed) return Promise.reject(new LocalFileSyncClosedError());
    return this.#serial(async () => {
      const {
        db,
        storage,
        root,
        filter,
        bindingId,
        projector,
        publishResident,
        embeds,
        gitFence,
        rendersAsBaseline,
      } = this.#options;
      const unique = new Set(paths);
      filter.refresh?.();
      await this.#assertRoot();
      const observedGit = gitFence?.observe();
      if (observedGit?.kind === 'busy') {
        log.debug(
          { requested: unique.size, checked: 0, fenceReasons: observedGit.reasons.length },
          'Targeted refresh held by Git',
        );
        return { checked: 0, found: 0 };
      }
      try {
        gitFence?.assertUnchanged();
      } catch (error) {
        if (!(error instanceof GitTransitionDuringPass)) throw error;
        log.debug(
          { requested: unique.size, checked: 0 },
          'Targeted refresh held by a Git transition',
        );
        return { checked: 0, found: 0 };
      }
      await this.#assertLockSaved();
      const keepNewer = this.#gitKeepNewer.refresh();
      const binding = (
        await db.query<{ generation: string; binding_epoch: number }>(
          "SELECT generation, binding_epoch FROM local_projection_bindings WHERE binding_id = ? AND state = 'active'",
          [bindingId],
        )
      ).rows[0];
      if (binding === undefined) throw new Error('Local file sync binding is not active');
      const workspaceId = `${bindingId}:${binding.generation}:${binding.binding_epoch}`;
      const mappings = (
        await db.query<{ doc_id: string; rel_path: string; deleted_at: number | null }>(
          'SELECT m.doc_id, m.rel_path, d.deleted_at FROM doc_mapping m JOIN docs d ON d.doc_id = m.doc_id WHERE m.workspace_id = ?',
          [workspaceId],
        )
      ).rows;
      const mappingsByDoc = new Map(mappings.map((mapping) => [mapping.doc_id, mapping]));
      const refreshConflicts = new Map(this.#refreshConflicts);
      let found = 0;
      let skippedInventory = 0;
      let newConflicts = 0;
      const causes = {
        'document-identity-changed': 0,
        'invalid-utf8': 0,
        stale: 0,
        'unstable-inventory': 0,
        'changed-after-inventory': 0,
      };
      const skipped = { unmapped: 0, held: 0, notAdmitted: 0, unchanged: 0, stale: 0, conflict: 0 };
      const selected = new Set<string>();
      const ready: { readonly id: ReturnType<typeof parseDocId>; readonly file: ImportedFile }[] =
        [];
      const scheduled = new Set<DocId>();
      for (const path of unique) {
        const name = importedDocNameForFile(path);
        const id = storage.docRegistry.idForName(name);
        if (id === undefined) {
          skipped.unmapped++;
          continue;
        }
        const mapping = mappingsByDoc.get(id);
        if (mapping === undefined || mapping.deleted_at !== null) {
          refreshConflicts.delete(id);
          skipped.unmapped++;
          continue;
        }
        if (mapping.rel_path !== path && storage.docRegistry.pathForId(id) !== path) {
          skipped.unmapped++;
          continue;
        }
        if (scheduled.has(id)) continue;
        scheduled.add(id);
        const status = await LocalProjectionJournal.status(db, bindingId, id);
        if (
          status.state === 'paused' ||
          status.state === 'pending' ||
          status.state === 'conflict'
        ) {
          refreshConflicts.delete(id);
          skipped.held++;
          continue;
        }
        if (
          this.#options.holdIntake?.(mapping.rel_path) === true ||
          this.#options.holdDocument?.(mapping.doc_id) === true
        ) {
          refreshConflicts.delete(id);
          skipped.held++;
          continue;
        }
        const current = await this.#inventoryDocument(
          name,
          id,
          mapping.rel_path,
          workspaceId,
          async () => mappingsByDoc,
        );
        if (current === 'unstable') {
          refreshConflicts.delete(id);
          skippedInventory++;
          causes['unstable-inventory']++;
          continue;
        }
        if (current === 'absent') {
          refreshConflicts.delete(id);
          skipped.notAdmitted++;
          continue;
        }
        ready.push({ id, file: current });
      }
      let compared = 0;
      for (const { id, file } of ready) {
        gitFence?.assertUnchanged();
        await this.#assertRoot();
        if (await changedSinceInventory(root, file)) {
          refreshConflicts.delete(id);
          skippedInventory++;
          causes['changed-after-inventory']++;
          continue;
        }
        compared++;
        const decision = await storage.transactCanonical((tx): LocalFileDecision => {
          const doc = tx.query<{ current_epoch: string }>(
            'SELECT current_epoch FROM docs WHERE doc_id = ? AND deleted_at IS NULL',
            [id],
          ).rows[0];
          if (doc === undefined) return { kind: 'stale' };
          return reconcileLocalFile(
            tx,
            localFileProposal(
              tx,
              {
                bindingId,
                generation: binding.generation,
                bindingEpoch: binding.binding_epoch,
                ...this.#writerField(),
              },
              id,
              doc.current_epoch,
              file,
              keepNewer,
            ),
            embeds,
            rendersAsBaseline,
          );
        });
        if (decision.kind === 'conflict') {
          skipped.conflict++;
          causes[decision.reason]++;
          if (decision.reason === 'invalid-utf8') {
            const observation = JSON.stringify([
              workspaceId,
              file.relPath,
              file.signature,
              file.contentHash,
            ]);
            if (refreshConflicts.get(id) !== observation) newConflicts++;
            refreshConflicts.delete(id);
            refreshConflicts.set(id, observation);
            if (refreshConflicts.size > OBSERVED_PATH_CAPACITY) {
              const oldest = refreshConflicts.keys().next().value;
              if (oldest !== undefined) refreshConflicts.delete(oldest);
            }
          } else {
            refreshConflicts.delete(id);
            newConflicts++;
          }
          continue;
        }
        refreshConflicts.delete(id);
        if (decision.kind !== 'accepted') {
          skipped[decision.kind]++;
          if (decision.kind === 'stale') causes.stale++;
          continue;
        }
        selected.add(file.relPath);
        found++;
        await publishResident(id, decision);
      }
      if (selected.size > 0) {
        gitFence?.assertUnchanged();
        const skip = (path: string) => !selected.has(path);
        const recovered = await projector.recoverOwnedPublications({ skip });
        const projected = await projector.drain({ skip });
        const replaced = heldFolderPaths(recovered, projected);
        const unwritten = [
          ...(recovered.failedPublications ?? []),
          ...(projected.failedPublications ?? []),
        ];
        if (
          recovered.fenced ||
          projected.fenced ||
          recovered.stopped ||
          projected.stopped ||
          projected.conflicts.length > 0 ||
          replaced.length > 0 ||
          unwritten.length > 0
        ) {
          const reasons = [
            ...(recovered.fenced ? ['recovery fenced'] : []),
            ...(projected.fenced ? ['projection fenced'] : []),
            ...(recovered.stopped || projected.stopped ? ['projection stopped for shutdown'] : []),
            ...projected.conflicts.map((id) => `conflicting document ${id}`),
            ...replaced.map((path) => describeHeldFolder(path, recovered, projected)),
            ...unwritten.map(
              (failed) => `${failed.relPath} not written (${describePublicationFailure(failed)})`,
            ),
          ];
          log.warn(
            { requested: unique.size, checked: compared, found, reasonCount: reasons.length },
            'Targeted refresh did not settle',
          );
          throw new Error(`Requested document publication did not settle: ${reasons.join(', ')}`);
        }
      }
      const summary = {
        requested: unique.size,
        checked: compared,
        found,
        ...skipped,
        skippedInventory,
        causes,
      };
      const notAccepted = skippedInventory + skipped.stale + skipped.conflict;
      const outcome =
        notAccepted > 0
          ? found > 0
            ? 'partial'
            : 'not-accepted'
          : found > 0
            ? 'imported'
            : skipped.unmapped + skipped.held + skipped.notAdmitted > 0
              ? 'skipped'
              : 'unchanged';
      if (skippedInventory + skipped.stale + newConflicts > 0)
        log.warn({ ...summary, outcome }, 'Targeted refresh left requested documents unapplied');
      else if (notAccepted > 0)
        log.debug({ ...summary, outcome }, 'Targeted refresh left requested documents unapplied');
      else if (found > 0)
        log.info({ ...summary, outcome }, 'Targeted refresh imported outside changes');
      else log.debug({ ...summary, outcome }, 'Targeted refresh completed without an import');
      this.#refreshConflicts = refreshConflicts;
      return { checked: compared, found };
    });
  }

  async #inventoryDocument(
    name: string,
    id: DocId,
    target: string,
    workspaceId: string,
    mappingsByDoc: () => Promise<ReadonlyMap<string, DocMappingRow>>,
  ): Promise<ImportedFile | 'absent' | 'unstable'> {
    const { root, storage, filter } = this.#options;
    for (let attempt = 0; attempt < 3; attempt++) {
      try {
        let current: ImportedFile | undefined;
        for await (const file of inventoryImportedDocs(
          root,
          {
            isExcluded: (path) => importedDocNameForFile(path) !== name || filter.isExcluded(path),
            isDirExcluded: (path) => !target.startsWith(`${path}/`) || filter.isDirExcluded(path),
            isSkillFolderFile: (path) => filter.isSkillFolderFile?.(path) === true,
          },
          {
            encoding: 'bytes',
            holdAlias: async (path, entry) =>
              (await ownedPublicationAliasDocId(
                root,
                storage,
                workspaceId,
                await mappingsByDoc(),
                path,
                entry,
              )) === id,
          },
        ))
          if (file.relPath === target && !file.shadowed) current = file;
        return current ?? 'absent';
      } catch (error) {
        if (!(error instanceof InventoryChangedError)) throw error;
        if (attempt < 2) await setImmediate();
      }
    }
    return 'unstable';
  }

  takeInBeforeAgentWrite(name: string, budgetMs: number): Promise<AgentWriteIntake> {
    return this.#agentWriteWork(
      budgetMs,
      DEFERRED,
      'finish',
      { stage: 'before-commit', name },
      (deadline) => this.#takeIn(name, deadline),
    ).catch((error: unknown) => {
      if (!(error instanceof LocalFileSyncClosedError || error instanceof BrainFolderGoneError))
        log.warn(
          { err: error, stage: 'before-commit', 'doc.name': name },
          'An agent write went ahead without taking its file in first',
        );
      return DEFERRED;
    });
  }

  settleAfterAgentWrite(
    name: string,
    options: { readonly intake: boolean; readonly budgetMs: number },
  ): Promise<AgentWriteSettle> {
    return this.#agentWriteWork(
      options.budgetMs,
      SAVE_LATE,
      'answer',
      { stage: 'after-commit', name },
      (deadline) => this.#settleAgentWrite(name, options.intake, deadline),
    );
  }

  #agentWriteWork<T>(
    budgetMs: number,
    expired: T,
    once: 'finish' | 'answer',
    trace: { readonly stage: 'before-commit' | 'after-commit'; readonly name: string },
    work: (deadline: number) => Promise<T>,
  ): Promise<T> {
    if (this.#closed) return Promise.reject(new LocalFileSyncClosedError());
    const deadline = performance.now() + budgetMs;
    let state: 'waiting' | 'running' | 'abandoned' = 'waiting';
    const next = this.#serial(() => {
      if (state === 'abandoned') return expired;
      state = 'running';
      return work(deadline);
    });
    return new Promise<T>((resolve, reject) => {
      let answered = false;
      const answer = (value: T): void => {
        answered = true;
        resolve(value);
      };
      const timer = setTimeout(() => {
        if (state === 'waiting') state = 'abandoned';
        else if (once === 'finish') return;
        answer(expired);
      }, budgetMs);
      timer.unref?.();
      next.then(
        (value) => {
          clearTimeout(timer);
          answer(value);
        },
        (error: unknown) => {
          clearTimeout(timer);
          if (answered)
            log.warn(
              { err: error, stage: trace.stage, 'doc.name': trace.name },
              'Agent write file work failed after its answer',
            );
          else reject(error);
        },
      );
    });
  }

  async #assertLockSaved(): Promise<void> {
    if (!((await this.#options.gitFence?.persisted()) ?? true)) throw new LockNotSaved();
  }

  async #takeIn(name: string, deadline: number): Promise<AgentWriteIntake> {
    const {
      db,
      storage,
      root,
      filter,
      bindingId,
      projector,
      publishResident,
      embeds,
      gitFence,
      rendersAsBaseline,
    } = this.#options;
    const id = storage.docRegistry.idForName(name);
    if (id === undefined) return NOTHING_TAKEN_IN;
    filter.refresh?.();
    await this.#assertRoot();
    const observedGit = await this.#observeGitWithin(deadline);
    if (observedGit?.kind === 'busy') return DEFERRED;
    try {
      gitFence?.assertUnchanged();
    } catch (error) {
      if (error instanceof GitTransitionDuringPass) return DEFERRED;
      throw error;
    }
    await this.#assertLockSaved();
    const keepNewer = this.#gitKeepNewer.refresh();
    const binding = (
      await db.query<{ generation: string; binding_epoch: number }>(
        "SELECT generation, binding_epoch FROM local_projection_bindings WHERE binding_id = ? AND state = 'active'",
        [bindingId],
      )
    ).rows[0];
    if (binding === undefined) return DEFERRED;
    const workspaceId = `${bindingId}:${binding.generation}:${binding.binding_epoch}`;
    const mapping = (
      await db.query<DocMappingRow>(
        'SELECT m.rel_path, d.deleted_at FROM doc_mapping m JOIN docs d ON d.doc_id = m.doc_id WHERE m.workspace_id = ? AND m.doc_id = ?',
        [workspaceId, id],
      )
    ).rows[0];
    if (mapping === undefined || mapping.deleted_at !== null) return NOTHING_TAKEN_IN;
    if ((await LocalProjectionJournal.status(db, bindingId, id)).state === 'paused')
      return DEFERRED;
    if (!(await this.#settleAppends(id, deadline))) return DEFERRED;
    const recovered = await projector.recoverOwnedPublications({
      skip: (path) => path !== mapping.rel_path,
    });
    if (recovered.fenced || recovered.stopped) return DEFERRED;
    let allMappings: Promise<ReadonlyMap<string, DocMappingRow>> | undefined;
    const file = await this.#inventoryDocument(name, id, mapping.rel_path, workspaceId, () => {
      allMappings ??= db
        .query<DocMappingRow & { doc_id: string }>(
          'SELECT m.doc_id, m.rel_path, d.deleted_at FROM doc_mapping m JOIN docs d ON d.doc_id = m.doc_id WHERE m.workspace_id = ?',
          [workspaceId],
        )
        .then(({ rows }) => new Map(rows.map((row) => [row.doc_id, row])));
      return allMappings;
    });
    if (file === 'absent') return NOTHING_TAKEN_IN;
    if (file === 'unstable') return DEFERRED;
    try {
      gitFence?.assertUnchanged();
    } catch (error) {
      if (error instanceof GitTransitionDuringPass) return DEFERRED;
      throw error;
    }
    await this.#assertRoot();
    if (await changedSinceInventory(root, file)) return DEFERRED;
    let baseBytes = 0;
    const decision = await storage.transactCanonical((tx): LocalFileDecision => {
      const doc = tx.query<{ current_epoch: string }>(
        'SELECT current_epoch FROM docs WHERE doc_id = ? AND deleted_at IS NULL',
        [id],
      ).rows[0];
      if (doc === undefined) return { kind: 'stale' };
      baseBytes =
        CustodyStore.fromTransaction(tx).readBase({ workspaceId, docId: id })?.baseBytes
          .byteLength ?? 0;
      return reconcileLocalFile(
        tx,
        localFileProposal(
          tx,
          {
            bindingId,
            generation: binding.generation,
            bindingEpoch: binding.binding_epoch,
            ...this.#writerField(),
          },
          id,
          doc.current_epoch,
          file,
          keepNewer,
        ),
        embeds,
        rendersAsBaseline,
        'agent-write',
      );
    });
    switch (decision.kind) {
      case 'unchanged':
        return NOTHING_TAKEN_IN;
      case 'stale':
        return DEFERRED;
      case 'conflict':
        return { kind: 'refused', reason: decision.reason };
      case 'accepted':
        if (this.#options.recordWatcherDecision !== undefined)
          this.#ingested.set(file.relPath, file.signature);
        await publishResident(id, decision).catch((error: unknown) => {
          log.warn(
            { err: error, stage: 'publish-resident', 'doc.name': name },
            'An agent write took its file in, but publishing the take-in to the live document failed',
          );
        });
        return {
          kind: 'taken-in',
          mergeOutcome: decision.kept.mergeOutcome,
          ...(decision.kept.keptBlocks === undefined
            ? {}
            : { keptBlocks: decision.kept.keptBlocks }),
          baseBytes,
          diskBytes: file.bytes.byteLength,
        };
    }
  }

  async #settleAgentWrite(
    name: string,
    intake: boolean,
    deadline: number,
  ): Promise<AgentWriteSettle> {
    const { db, storage, bindingId } = this.#options;
    const id = storage.docRegistry.idForName(name);
    if (id === undefined) return SAVE_HELD;
    let lastIntake = intake ? await this.#takeIn(name, deadline) : undefined;
    let atSave = lastIntake === undefined ? undefined : takenIn(lastIntake);
    if (!(await this.#settleAppends(id, deadline))) return SAVE_LATE;
    let projection = await this.#projectDocument(id, deadline);
    if (!projection.projected) return projection.settle;
    let status = await LocalProjectionJournal.status(db, bindingId, id);
    if (status.state === 'conflict') {
      lastIntake = await this.#takeIn(name, deadline);
      atSave = takenIn(lastIntake) ?? atSave;
      projection = await this.#projectDocument(id, deadline);
      if (!projection.projected) return projection.settle;
      status = await LocalProjectionJournal.status(db, bindingId, id);
    }
    switch (status.state) {
      case 'settled':
      case 'unbound':
        return atSave === undefined ? { saved: true } : { saved: true, atSave };
      case 'conflict':
        return conflictAfter(lastIntake, projection.conflictHold, () =>
          this.#outsideEditAwaitsIntake(id, status.revision?.relPath),
        );
      case 'pending':
      case 'paused': {
        const hold =
          projection.failed ??
          projection.heldName ??
          projection.movedAside ??
          (status.state === 'pending' && status.revision !== null
            ? await this.#options.projector.heldMove(status.revision)
            : undefined);
        return hold === undefined ? SAVE_HELD : saveHeldBy(hold);
      }
    }
  }

  #outsideEditAwaitsIntake(id: DocId, relPath: string | undefined): Promise<boolean> {
    const { storage, bindingId } = this.#options;
    return storage.transactCanonical((tx) => {
      const binding = activeBinding(tx, bindingId);
      return (
        binding !== undefined &&
        relPath !== undefined &&
        outsideEditAwaitsIntake(tx, { workspaceId: binding.workspaceId, docId: id }, relPath)
      );
    });
  }

  async #settleAppends(id: DocId, deadline: number): Promise<boolean> {
    const { db, settleDocument } = this.#options;
    if (settleDocument === undefined) return true;
    const epoch = (
      await db.query<{ current_epoch: string }>(
        'SELECT current_epoch FROM docs WHERE doc_id = ? AND deleted_at IS NULL',
        [id],
      )
    ).rows[0]?.current_epoch;
    if (epoch === undefined) return true;
    const remainingMs = deadline - performance.now();
    return remainingMs > 0 && (await settleDocument({ id, epoch }, remainingMs));
  }

  async #observeGitWithin(deadline: number): Promise<GitFenceObservation | undefined> {
    const { gitFence } = this.#options;
    for (;;) {
      const observed = gitFence?.observe();
      if (observed?.kind !== 'busy' || !onlyGitTransitionFences(observed.reasons)) return observed;
      const waitMs = Math.min(GIT_FENCE_POLL_MS, deadline - performance.now());
      if (waitMs <= 0) return observed;
      await sleep(waitMs);
    }
  }

  async #projectDocument(id: DocId, deadline: number): Promise<DocumentProjection> {
    const { db, bindingId, projector, gitFence } = this.#options;
    const revision = (await LocalProjectionJournal.status(db, bindingId, id)).revision;
    if (revision === null)
      return {
        projected: true,
        heldName: undefined,
        conflictHold: undefined,
        movedAside: undefined,
        failed: undefined,
      };
    const { relPath } = revision;
    const fenced = (): DocumentProjection => {
      const pause = agentFacingPause(gitFence?.folderSync());
      return {
        projected: false,
        settle:
          pause === undefined ? SAVE_FENCED : { saved: false, reason: 'branch-paused', pause },
      };
    };
    if ((await this.#observeGitWithin(deadline))?.kind === 'busy') return fenced();
    try {
      gitFence?.assertUnchanged();
    } catch (error) {
      if (error instanceof GitTransitionDuringPass) return fenced();
      throw error;
    }
    const heldElsewhere = this.#nameHeldDocs.get(id);
    if (heldElsewhere !== undefined && !pathCovers(heldElsewhere.relPath, relPath))
      return { projected: false, settle: savePathHeld(heldElsewhere) };
    const publishing = await this.#options.storage.transactCanonical((tx) => {
      const binding = activeBinding(tx, bindingId);
      return binding === undefined
        ? undefined
        : CustodyStore.fromTransaction(tx).readPublication({
            workspaceId: binding.workspaceId,
            docId: id,
          })?.relPath;
    });
    const skip = (path: string): boolean => path !== relPath;
    try {
      const recovered = await projector.recoverOwnedPublications({
        skip: (path) => skip(path) && path !== publishing,
      });
      const projected = await projector.drain({ skip });
      if (recovered.fenced || projected.fenced || recovered.stopped || projected.stopped)
        return fenced();
      const outsideFile = projected.outsideFileHolds?.find((hold) => hold.relPath === relPath);
      const recoveryHold = recovered.recoveryHolds?.find((held) => held.docId === id)?.hold;
      return {
        projected: true,
        heldName: projected.heldNames?.find((held) => pathCovers(held.relPath, relPath)),
        conflictHold:
          outsideFile !== undefined
            ? savePathHeld(outsideFile)
            : recoveryHold === undefined
              ? undefined
              : savePathHeld(
                  recoveryHold,
                  describeStoppedPublicationHold(
                    recoveryHold,
                    publishing === relPath ? undefined : publishing,
                  ),
                ),
        movedAside: await this.#movedAsideHold(relPath, projected.heldFolders ?? []),
        failed: failedPublicationHold(projected, id, relPath),
      };
    } catch (error) {
      if (error instanceof ProjectionPathHeld)
        return { projected: false, settle: savePathHeld(error.hold) };
      throw error;
    }
  }

  async #movedAsideHold(
    relPath: string,
    heldFolders: readonly FolderHold[],
  ): Promise<MovedAsideFolderHold | undefined> {
    const hold = this.#movedAsideFolders.find(
      (moved) =>
        pathCovers(moved.relPath, relPath) &&
        heldFolders.some((held) => held.relPath === moved.relPath),
    );
    if (hold === undefined) return undefined;
    const original = await lstat(join(this.#options.root.path, hold.movedTo), {
      bigint: true,
    }).catch((error: NodeJS.ErrnoException) => {
      if (error.code === 'ENOENT' || error.code === 'ENOTDIR') return undefined;
      throw error;
    });
    if (original?.isDirectory() !== true) return undefined;
    const root = await lstat(this.#options.root.path, { bigint: true });
    return holdsRecordedFolder(
      brainFolderIdentity(original, this.#options.root.path, root),
      hold.recorded,
    )
      ? hold
      : undefined;
  }

  async admitFromDisk(name: string): Promise<void> {
    if (this.#closed || this.#options.storage.docRegistry.idForName(name) !== undefined) return;
    if (await this.pageOnDisk(name)) await this.reconcile();
  }

  async pageOnDisk(name: string): Promise<boolean> {
    for (const file of [`${name}.md`, `${name}.mdx`, name]) {
      const found = await stat(join(this.#options.root.path, file)).catch(() => undefined);
      if (found?.isFile() && importedDocClassForFile(file, found.size) !== undefined) return true;
    }
    return false;
  }

  releaseTextSiblingOf(pagePath: string): Promise<boolean> {
    if (this.#closed) return Promise.reject(new LocalFileSyncClosedError());
    return this.#serial(() => this.#releaseTextSiblingOf(pagePath));
  }

  async #releaseTextSiblingOf(pagePath: string): Promise<boolean> {
    const textPath = textSiblingOfPage(pagePath);
    if (textPath === undefined) return false;
    const { db, bindingId } = this.#options;
    const binding = (
      await db.query<{ generation: string; binding_epoch: number; brain_id: string }>(
        "SELECT generation, binding_epoch, brain_id FROM local_projection_bindings WHERE binding_id = ? AND state = 'active'",
        [bindingId],
      )
    ).rows[0];
    if (!binding) throw new Error('Local file sync binding is not active');
    const mapping = (
      await db.query<{ doc_id: string; rel_path: string }>(
        'SELECT m.doc_id, m.rel_path FROM doc_mapping m JOIN docs d ON d.doc_id = m.doc_id WHERE m.workspace_id = ? AND m.rel_path = ? AND d.deleted_at IS NULL',
        [`${bindingId}:${binding.generation}:${binding.binding_epoch}`, textPath],
      )
    ).rows[0];
    if (mapping === undefined) return false;
    return this.#releaseTextDocument(
      {
        bindingId,
        generation: binding.generation,
        bindingEpoch: binding.binding_epoch,
        projectId: binding.brain_id,
        ...this.#writerField(),
      },
      mapping,
    );
  }

  async #releaseTextDocument(
    binding: LocalNamespaceBinding,
    mapping: { readonly doc_id: string; readonly rel_path: string },
  ): Promise<boolean> {
    const released = await releaseLocalTextDocument(this.#options.storage, binding, mapping);
    if (released === false) return false;
    this.#unchanged.delete(mapping.rel_path);
    this.#options.onNamespaceChange?.({ kind: 'deleted', name: mapping.rel_path });
    await retireResident(this.#options, mapping.rel_path, { status: 'deleted-upstream' }, released);
    return true;
  }

  async flushDocument(name: string): Promise<void> {
    const id = this.#options.storage.docRegistry.idForName(name);
    if (id === undefined) throw new Error('Cannot publish a document absent from SQLite');
    await this.flushDocuments([id]);
  }

  forgetDisplacedVersionsForTest(name?: string): Promise<void> {
    if (this.#closed) return Promise.reject(new LocalFileSyncClosedError());
    const { storage } = this.#options;
    return this.#serial(() =>
      storage.transactCanonical((tx) => {
        if (name === undefined) {
          forgetDisplacedVersions(tx);
          return;
        }
        const id = storage.docRegistry.idForName(name);
        if (id !== undefined) forgetDisplacedVersions(tx, id);
      }),
    );
  }

  restoreDiskAcks(emit: (name: string, stateVector: Uint8Array) => void): Promise<void> {
    if (this.#closed) return Promise.reject(new LocalFileSyncClosedError());
    return this.#serial(async () => {
      const pass = await this.#run();
      const held = heldDocuments(pass);
      const folders = passHolds(pass).folders;
      let after = '';
      for (;;) {
        const page = await this.#options.storage.transactCanonical((tx) =>
          LocalProjectionJournal.settledDiskAcks(tx, this.#options.bindingId, after),
        );
        for (const ack of page) {
          if (this.#acknowledgeable(held, folders, parseDocId(ack.docId), ack.docName))
            emit(ack.docName, ack.stateVector);
          after = ack.docId;
        }
        if (page.length < 128) return;
        await setImmediate();
      }
    });
  }

  async restoreDiskAck(name: string): Promise<Uint8Array | undefined> {
    const pass = this.#lastPass;
    if (this.#closed || pass === undefined) return undefined;
    const { db, storage, bindingId } = this.#options;
    const id = storage.docRegistry.idForName(name);
    if (id === undefined) return undefined;
    const ack = await db.transaction(
      (tx) => LocalProjectionJournal.settledDiskAck(tx, bindingId, id),
      { mode: 'deferred' },
    );
    return ack?.docName === name &&
      this.#acknowledgeable(heldDocuments(pass), passHolds(pass).folders, id, name)
      ? ack.stateVector
      : undefined;
  }

  isHeld(name: string): boolean {
    const pass = this.#lastPass;
    const id = this.#options.storage.docRegistry.idForName(name);
    return (
      pass === undefined ||
      id === undefined ||
      !this.#acknowledgeable(heldDocuments(pass), passHolds(pass).folders, id, name)
    );
  }

  #acknowledgeable(
    held: ReadonlySet<string>,
    folders: readonly string[],
    id: DocId,
    docName: string,
  ): boolean {
    const registry = this.#options.storage.docRegistry;
    return (
      !held.has(id) &&
      registry.nameForId(id) === docName &&
      !underHeldFolder(folders, registry.pathForId(id))
    );
  }

  async #settledPass(
    tolerate?: (relPath: string) => boolean,
    waitFor: 'short-holds' | 'settle-only' = 'short-holds',
  ): Promise<LocalFileSyncPass> {
    const settling = (pass: LocalFileSyncPass): boolean =>
      pass.fenced !== undefined && onlyGitTransitionFences(pass.fenced.reasons);
    const short = (pass: LocalFileSyncPass): boolean =>
      pass.fenced !== undefined && gitFenceClearsByItself(pass.fenced.reasons);
    const settleDeadline = Date.now() + SHORT_HOLD_WAIT_MS;
    const run = async (): Promise<LocalFileSyncPass> => {
      const ran = await this.#run(tolerate);
      this.#shortFenceSince ??= short(ran) && !settling(ran) ? Date.now() : undefined;
      return ran;
    };
    let pass = await run();
    while (
      !this.#closed &&
      !this.#stopping &&
      !this.#quiescing &&
      short(pass) &&
      (settling(pass)
        ? Date.now() < settleDeadline
        : waitFor === 'short-holds' &&
          this.#shortFenceSince !== undefined &&
          Date.now() < this.#shortFenceSince + SHORT_HOLD_WAIT_MS)
    ) {
      await sleep(SHORT_FENCE_POLL_MS);
      pass = await run();
    }
    if (this.#closed || this.#stopping) throw new LocalFileSyncClosedError();
    return pass;
  }

  async flushDocuments(ids: readonly string[]): Promise<void> {
    const pass = await this.reconcileSettled();
    const held = heldDocuments(pass);
    for (const id of ids) {
      const path = (): string => this.#pathOf(id);
      const recorded = this.#nameHeldDocs.get(id);
      const heldAt = recorded?.hazard === 'held-unreadable' ? undefined : recorded?.relPath;
      const nameHold = pass.heldNames?.find(
        ({ relPath }) => relPath === heldAt || pathCovers(relPath, path()),
      );
      if (nameHold !== undefined)
        throw unresolvedChangesError(
          pass,
          this.#pathOf,
          `Local document ${path()} is held because ${describeHeldName(nameHold)}`,
        );
      if (held.has(id) || underHeldFolder(passHolds(pass).folders, path()))
        throw unresolvedChangesError(pass, this.#pathOf, `Local document ${path()} is held`);
      const status = await LocalProjectionJournal.status(
        this.#options.db,
        this.#options.bindingId,
        id,
      );
      if (status.state !== 'settled')
        throw pass.fenced !== undefined
          ? unresolvedChangesError(
              pass,
              this.#pathOf,
              `Local document ${path()} cannot publish while ${describeGitFence(pass.fenced.reasons)}`,
            )
          : new Error(`Local document publication is ${status.state}`);
    }
  }

  stopProjection(): void {
    this.#stopping = true;
    this.#stopWakeups();
    this.#options.projector.close();
  }

  async quiesce(): Promise<void> {
    this.#quiescing = true;
    this.#stopWakeups();
    let tail: Promise<unknown>;
    do {
      tail = this.#tail;
      await tail;
    } while (tail !== this.#tail);
    this.stopProjection();
  }

  async close(): Promise<void> {
    this.#closed = true;
    this.#stopWakeups();
    await this.#watcher?.close();
    this.#watcher = undefined;
    await this.#tail;
  }

  #wakeable(): boolean {
    return (
      this.#schedule !== undefined &&
      !this.#closed &&
      this.#gone === undefined &&
      !this.#stopping &&
      !this.#quiescing
    );
  }

  async #assertRoot(): Promise<void> {
    if (this.#gone !== undefined) throw this.#gone;
    try {
      await assertRootIdentity(this.#options.root);
    } catch (error) {
      if (error instanceof BrainFolderGoneError) throw this.#stopForGoneFolder(error);
      throw error;
    }
  }

  #stopForGoneFolder(error: BrainFolderGoneError): BrainFolderGoneError {
    if (this.#gone !== undefined) return this.#gone;
    this.#gone = error;
    this.#stopWakeups();
    log.warn(
      { folder: error.folder, reason: error.reason, outcome: 'folder-gone' },
      'Local file sync stopped for good because the folder it serves is gone or is another folder; edits that had not reached the files stay in the project database',
    );
    this.#options.onFolderGone?.({ folder: error.folder, reason: error.reason });
    return error;
  }

  #clearWakeups(): void {
    this.#clock.clearTimeout(this.#passWakeup);
    this.#passWakeup = undefined;
    this.#clock.clearTimeout(this.#fencePoll);
    this.#fencePoll = undefined;
    this.#clock.clearTimeout(this.#holdProbe);
    this.#holdProbe = undefined;
    this.#clock.clearTimeout(this.#storeWakeup);
    this.#storeWakeup = undefined;
  }

  #stopWakeups(): void {
    this.#clearWakeups();
    this.#stopStoreWatch?.();
    this.#stopStoreWatch = undefined;
  }

  #wakeAfter(delayMs: number, wake: () => void): WatcherTimer {
    const timer = this.#clock.setTimeout(wake, delayMs);
    timer.unref();
    return timer;
  }

  #armPassWakeup(delayMs: number): void {
    this.#passWakeup = this.#wakeAfter(delayMs, () => {
      this.#passWakeup = undefined;
      this.#schedule?.();
    });
  }

  #safetyDelayMs(elapsedMs: number): number {
    return nextFreshnessDelayMs(elapsedMs, this.#safetyFloorMs, SAFETY_PASS_CEILING_MS);
  }

  #armAfterPass(pass: LocalFileSyncPass, elapsedMs: number): void {
    this.#failedPasses = 0;
    if (!this.#wakeable() || pass.projection.stopped === true) {
      this.#stopWakeups();
      return;
    }
    const delays = [this.#safetyDelayMs(elapsedMs)];
    const now = this.#clock.now();
    if (this.#racyRead) this.#racyFollowUpAt = now + RACY_READ_FOLLOW_UP_MS;
    else if (this.#racyFollowUpAt !== undefined && now - elapsedMs >= this.#racyFollowUpAt)
      this.#racyFollowUpAt = undefined;
    if (this.#racyFollowUpAt !== undefined) delays.push(Math.max(0, this.#racyFollowUpAt - now));
    if (!this.#unconfirmedMissing) this.#confirmingFollowUps = 0;
    else if (this.#confirmingFollowUps < CONFIRMING_WALK_LIMIT) {
      this.#confirmingFollowUps += 1;
      delays.push(CONFIRMING_FOLLOW_UP_MS);
    }
    if (pass.fenced !== undefined) delays.push(this.#watchGitFence(pass.fenced.reasons));
    if ((pass.pendingRetirements?.blocked.length ?? 0) > 0) delays.push(HELD_WORK_RETRY_MS);
    if (retriesFailedWrites(pass.projection)) {
      delays.push(FAILED_PASS_RETRIES_MS[this.#passesWithFailedWrites] ?? HELD_WORK_RETRY_MS);
      this.#passesWithFailedWrites += 1;
    } else this.#passesWithFailedWrites = 0;
    const holds = this.#holds;
    const recheck = recheckKey(holds);
    if (recheck !== '' && recheck !== this.#recheckedHolds) delays.push(HOLD_RECHECK_MS);
    this.#recheckedHolds = recheck;
    this.#watchHolds(holds);
    this.#armPassWakeup(Math.min(...delays));
  }

  #watchHolds(holds: StandingHolds): void {
    if (!holds.store && recheckKey(holds) === '') {
      this.#stopStoreWatch?.();
      this.#stopStoreWatch = undefined;
    } else {
      this.#stopStoreWatch ??= this.#options.storage.docRegistry.onChange(() => {
        if (this.#storeWakeup !== undefined || !this.#wakeable()) return;
        this.#storeWakeup = this.#wakeAfter(STORE_HOLD_SETTLE_MS, () => {
          this.#storeWakeup = undefined;
          this.#schedule?.();
        });
      });
    }
    if (holds.links.length === 0) return;
    const probe = (): void => {
      this.#holdProbe = undefined;
      if (!this.#wakeable()) return;
      if (this.#holdMayHaveLifted(holds)) this.#schedule?.();
      else this.#holdProbe = this.#wakeAfter(HOLD_PROBE_MS, probe);
    };
    this.#holdProbe = this.#wakeAfter(HOLD_PROBE_MS, probe);
  }

  #holdMayHaveLifted({ links }: StandingHolds): boolean {
    return links.some((hold) => linkedHoldLifted(this.#options.root.path, hold));
  }

  #armAfterFailedPass(elapsedMs: number): void {
    this.#stopWakeups();
    const retryMs = FAILED_PASS_RETRIES_MS[this.#failedPasses] ?? this.#safetyDelayMs(elapsedMs);
    this.#failedPasses += 1;
    if (this.#wakeable()) this.#armPassWakeup(retryMs);
  }

  #watchGitFence(reasons: readonly string[]): number {
    if (onlyGitTransitionFences(reasons)) return GIT_FENCE_POLL_MS;
    const gitFence = this.#options.gitFence;
    if (gitFence === undefined) return HELD_WORK_RETRY_MS;
    const baseline = gitFence.operationMark();
    const poll = (): void => {
      this.#fencePoll = undefined;
      if (!this.#wakeable()) return;
      if (gitFence.operationMark() === baseline)
        this.#fencePoll = this.#wakeAfter(GIT_FENCE_POLL_MS, poll);
      else this.#schedule?.();
    };
    this.#fencePoll = this.#wakeAfter(GIT_FENCE_POLL_MS, poll);
    return HELD_WORK_RETRY_MS;
  }

  #untrackedFile(relPath: string): boolean {
    return (
      !isStructurallyUnwatched(relPath) &&
      !isPagePath(relPath) &&
      !ATOMIC_TEMP_PATH_RE.test(relPath) &&
      this.#options.filter.isPathIgnored?.(relPath) !== true
    );
  }

  async #run(tolerate?: (relPath: string) => boolean): Promise<LocalFileSyncPass> {
    this.#clearWakeups();
    this.#unexamined.clear();
    const startedAt = this.#clock.now();
    let pass: LocalFileSyncPass;
    try {
      pass = await this.#pass(tolerate);
    } catch (error) {
      if (error instanceof PassStopped) return stoppedPass();
      if (error instanceof BrainFolderGoneError) throw this.#stopForGoneFolder(error);
      if (!(error instanceof GitTransitionDuringPass)) {
        this.#passFailed = true;
        this.#armAfterFailedPass(this.#clock.now() - startedAt);
        throw error;
      }
      pass = fencedPass([GIT_TRANSITION_FENCE], this.#pendingRetirements());
    }
    this.#passFailed = false;
    this.#lastPass = pass;
    this.#reportFence(pass.fenced?.reasons);
    this.#armAfterPass(pass, this.#clock.now() - startedAt);
    await this.#options.onPass?.(pass);
    return pass;
  }

  async #rewriteMovedReferences(): Promise<void> {
    await this.#options.rewriteReferences?.(this.#unrewrittenMoves.take());
  }

  #pendingRetirements(): PendingResidentRetirements | undefined {
    const snapshot = this.#options.pendingResidentRetirements?.();
    return snapshot === undefined
      ? undefined
      : { retired: this.#drainedRetirements, blocked: snapshot.blocked };
  }

  #reportShadowed(relPath: string, ownerPath: string): void {
    if (this.#reportedShadowed.has(relPath)) return;
    this.#reportedShadowed.add(relPath);
    const docName = importedDocNameForFile(relPath);
    const effective = importedSuffixForFile(ownerPath);
    const hidden = importedSuffixForFile(relPath);
    log.warn(
      { docName, effective, shadowed: hidden, relPath, outcome: 'shadowed-sibling' },
      `docName "${docName}" has both "${effective}" and "${hidden}" on disk; "${effective}" wins. Rename or delete one to disambiguate.`,
    );
  }

  #reportHeldNames(
    held: ReadonlyMap<string, HeldName>,
    unreadable: readonly HeldEntryUnreadable[],
  ): void {
    const names = [...held.keys()].sort();
    this.#reportLeftOutNames(
      held,
      names.filter((name) => held.get(name)?.hazard !== 'file-type'),
      unreadable,
    );
    this.#reportHeldPagePaths(names.filter((name) => held.get(name)?.hazard === 'file-type'));
  }

  #reportLeftOutNames(
    held: ReadonlyMap<string, HeldName>,
    leftOut: readonly string[],
    unreadable: readonly HeldEntryUnreadable[],
  ): void {
    const key = JSON.stringify([
      leftOut.map((name) => [name, held.get(name)?.hazard, held.get(name)?.clashesWith]),
      unreadable,
    ]);
    if (key === this.#heldNames) return;
    this.#heldNames = key;
    if (leftOut.length === 0 && unreadable.length === 0) {
      log.info(
        { outcome: 'held-names-released' },
        'No file is left out of the project for its name any more',
      );
      return;
    }
    const clashes = leftOut.flatMap((relPath) => {
      const clashesWith = held.get(relPath)?.clashesWith;
      return clashesWith === undefined ? [] : [{ relPath, clashesWith }];
    });
    log.warn(
      {
        outcome: 'held-names',
        heldNameCount: leftOut.length,
        names: leftOut.slice(0, LOGGED_HELD_NAMES),
        hazards: [...new Set(leftOut.map((name) => held.get(name)?.hazard))].sort(),
        ...(clashes.length > 0 ? { clashes: clashes.slice(0, LOGGED_HELD_NAMES) } : {}),
        ...(unreadable.length > 0
          ? { heldUnreadable: unreadable.slice(0, LOGGED_HELD_NAMES) }
          : {}),
      },
      'Files and folders the project does not accept on this computer are left out until they are renamed, their extra hard links are removed, or a symbolic link is replaced by the file or folder itself',
    );
  }

  #reportHeldPagePaths(pagePaths: readonly string[]): void {
    const key = JSON.stringify(pagePaths);
    if (key === this.#heldPagePaths) return;
    this.#heldPagePaths = key;
    if (pagePaths.length === 0) {
      log.info(
        { outcome: 'held-page-paths-released' },
        "No page's save is waiting on a path that is not the file or folder it needs any more",
      );
      return;
    }
    log.warn(
      {
        outcome: 'held-page-paths',
        heldPathCount: pagePaths.length,
        paths: pagePaths.slice(0, LOGGED_HELD_NAMES),
      },
      "A page's save is waiting on a path that is not the file or folder it needs; renaming or removing what is there releases the page",
    );
  }

  #reportFence(reasons: readonly string[] | undefined): void {
    const now = Date.now();
    if (
      reasons === undefined ||
      !gitFenceClearsByItself(reasons) ||
      onlyGitTransitionFences(reasons)
    )
      this.#shortFenceSince = undefined;
    if (reasons === undefined) {
      if (this.#fencedSince !== undefined)
        log.info(
          { durationMs: now - this.#fencedSince, outcome: 'git-fence-cleared' },
          'Git finished changing the worktree, so local file sync resumed',
        );
      this.#fencedSince = undefined;
      this.#lockSince = undefined;
      this.#fenceReasons = '';
      this.#staleLockReported = false;
      return;
    }
    if (!reasons.includes(GIT_INDEX_LOCK)) {
      this.#lockSince = undefined;
      this.#staleLockReported = false;
    } else this.#lockSince ??= now;
    const key = reasons.join(',');
    if (this.#fencedSince === undefined || key !== this.#fenceReasons)
      log.info(
        { reasons, outcome: 'git-fence-entered' },
        `Local file sync is holding writes because ${describeGitFence(reasons)}`,
      );
    this.#fencedSince ??= now;
    this.#fenceReasons = key;
    if (
      !this.#staleLockReported &&
      this.#lockSince !== undefined &&
      now - this.#lockSince > STALE_INDEX_LOCK_MS
    ) {
      this.#staleLockReported = true;
      log.warn(
        { durationMs: now - this.#lockSince, outcome: 'git-fence-stale-lock' },
        'Git has held .git/index.lock for over a minute; if no Git command is running, the lock is stale and local file sync stays paused until it is removed',
      );
    }
  }

  #identityIfSigned(file: ImportedFile, stat: FileSignatureStat): string | undefined {
    const signed = this.#signedStats.get(file);
    if (
      signed !== undefined &&
      signed.stat.dev === stat.dev &&
      signed.stat.ino === stat.ino &&
      signed.stat.size === stat.size &&
      signed.stat.mtimeNs === stat.mtimeNs &&
      signed.stat.ctimeNs === stat.ctimeNs
    )
      return signed.identity;
    if (fileSignature(stat) !== file.signature) return undefined;
    const identity = `${stat.dev}:${stat.ino}`;
    this.#signedStats.set(file, { stat, identity });
    return identity;
  }

  async #pass(tolerate?: (relPath: string) => boolean): Promise<LocalFileSyncPass> {
    const {
      db,
      storage,
      root,
      filter,
      bindingId,
      projector,
      publishResident,
      embeds,
      gitFence,
      rendersAsBaseline,
    } = this.#options;
    this.#drainedRetirements = [];
    this.#racyRead = false;
    this.#unconfirmedMissing = false;
    this.#holds = NO_HOLDS;
    filter.refresh?.();
    this.#classifyAwaitingAdmission?.();
    await this.#assertRoot();
    await storage.transactCanonical(() => undefined);
    const binding = (
      await db.query<{ generation: string; binding_epoch: number; brain_id: string }>(
        "SELECT generation, binding_epoch, brain_id FROM local_projection_bindings WHERE binding_id = ? AND state = 'active'",
        [bindingId],
      )
    ).rows[0];
    if (!binding) throw new Error('Local file sync binding is not active');
    const git = gitFence?.observe();
    const lockSaved = (await gitFence?.persisted()) ?? true;
    if (git?.kind === 'busy')
      return fencedPass(git.reasons, this.#options.pendingResidentRetirements?.());
    if (gitFence !== undefined && git !== undefined) {
      if (!lockSaved) throw new LockNotSaved();
      gitFence.accept(git);
      gitFence.assertUnchanged();
    }
    this.#drainedRetirements = (await this.#options.retirePendingResidents?.())?.retired ?? [];
    const guard = (): void => gitFence?.assertUnchanged();
    const stopIfStopping = (): void => {
      if (this.#stopping) throw new PassStopped();
    };
    const step = (): Promise<void> | undefined => {
      if (eventLoopTurnDue()) return nextEventLoopTurn().then(stopIfStopping);
      stopIfStopping();
      return undefined;
    };
    const keepNewer = this.#gitKeepNewer.pass(gitFence?.historyMark());
    const recovered = await projector.recoverOwnedPublications(tolerate ? { skip: tolerate } : {});
    if (recovered.stopped === true) throw new PassStopped();
    const observed = snapshotObserved(this.#observed);
    const observedFolders = snapshotObserved(this.#observedFolders);
    const settle = (
      snapshot: Map<string, ObservedEvents[]>,
      queue: Map<string, ObservedEvents[]>,
      relPath: string,
      decide: (type: NativeFolderEvent['type']) => Parameters<WatcherDecisionRecorder>[0],
    ): void =>
      settleObservedEvents(snapshot, queue, relPath, decide, this.#options.recordWatcherDecision);
    const recordObserved = (
      relPath: string,
      decide: (type: NativeFolderEvent['type']) => Parameters<WatcherDecisionRecorder>[0],
    ): void => settle(observed, this.#observed, relPath, decide);
    const settleObserved = (file: ImportedFile): void =>
      recordObserved(file.relPath, () =>
        this.#ingested.get(file.relPath) === file.signature ? 'dispatched' : 'self-write-skip',
      );
    const ingest = (file: ImportedFile): void => {
      if (this.#options.recordWatcherDecision !== undefined)
        this.#ingested.set(file.relPath, file.signature);
    };
    const ingestRemoval = (relPath: string): void => {
      if (this.#options.recordWatcherDecision === undefined) return;
      this.#ingestedRemovals.delete(relPath);
      this.#ingestedRemovals.add(relPath);
      for (const oldest of this.#ingestedRemovals) {
        if (this.#ingestedRemovals.size <= OBSERVED_PATH_CAPACITY) break;
        this.#ingestedRemovals.delete(oldest);
      }
    };
    const obligationsSeen =
      (
        await db.query<{ operation_id: number | null }>(
          'SELECT MAX(operation_id) AS operation_id FROM local_projection_obligations WHERE binding_id = ?',
          [bindingId],
        )
      ).rows[0]?.operation_id ?? 0;
    const workspaceId = `${bindingId}:${binding.generation}:${binding.binding_epoch}`;
    const mappings = (
      await db.query<{
        doc_id: string;
        rel_path: string;
        deleted_at: number | null;
        file_identity: string | null;
        file_birth: string | null;
        content_hash: string | null;
      }>(
        'SELECT m.doc_id, m.rel_path, m.file_identity, m.file_birth, m.content_hash, d.deleted_at FROM doc_mapping m JOIN docs d ON d.doc_id = m.doc_id WHERE m.workspace_id = ?',
        [workspaceId],
      )
    ).rows;
    const byPath = new Map(mappings.map((mapping) => [mapping.rel_path, mapping]));
    const storedFolders = new Set([
      ...storage.docRegistry.folderGraph().map((entry) => entry.path),
      ...(
        await db.query<{ rel_path: string }>(
          'SELECT rel_path FROM local_projected_folders WHERE binding_id = ? AND generation = ? AND binding_epoch = ?',
          [bindingId, binding.generation, binding.binding_epoch],
        )
      ).rows.map((entry) => entry.rel_path),
    ]);
    const [publicationsAtStart, ownedLinks] = await storage.transactCanonical((tx) => {
      const custody = CustodyStore.fromTransaction(tx);
      return [
        custody.listPublications(workspaceId),
        bufferedLinkCustody(custody.symlinks.list(workspaceId)).custody,
      ] as const;
    });
    const publicationPaths = publicationsAtStart.map(({ record }) => record.relPath);
    const insidePublicationPath = (relPath: string): boolean =>
      publicationPaths.some((destination) => relPath.startsWith(`${destination}/`));
    const ownRemovals = new Set<string>();
    if ([...observed.values()].some((events) => events.some(({ type }) => type === 'delete'))) {
      const removing = new Set(
        publicationsAtStart.flatMap(({ record }) =>
          record.sourceRemoval === null ? [] : [record.sourceRemoval.relPath],
        ),
      );
      for (const relPath of observed.keys()) {
        const mapping = byPath.get(relPath);
        if (
          removing.has(relPath) ||
          (mapping === undefined
            ? storage.docRegistry.idForName(importedDocNameForFile(relPath)) === undefined
            : mapping.deleted_at !== null)
        )
          ownRemovals.add(relPath);
      }
    }
    const baseSeqs = new Map(
      (await db.query<{ doc_id: string; seq: number }>(BASE_SEQS_TEXT, [workspaceId])).rows.map(
        (row) => [row.doc_id, row.seq],
      ),
    );
    const reused = new Set<ImportedFile>();
    const reuse: InventoryReuse = (relPath, stat) => {
      const hit = this.#unchanged.get(relPath);
      const mapping = byPath.get(relPath);
      if (
        !hit ||
        !mapping ||
        mapping.deleted_at !== null ||
        mapping.doc_id !== hit.docId ||
        baseSeqs.get(hit.docId) !== hit.baseSeq ||
        mapping.file_identity !== this.#identityIfSigned(hit.file, stat)
      )
        return undefined;
      reused.add(hit.file);
      return hit.file;
    };
    const namespaceBinding = {
      bindingId,
      generation: binding.generation,
      bindingEpoch: binding.binding_epoch,
      projectId: binding.brain_id,
      ...this.#writerField(),
    };
    const seen = new Set<string>();
    const namespaceChanges: string[] = [];
    const shadowed: string[] = [];
    const conflicts: string[] = [];
    let accepted = 0;
    const files: ImportedFile[] = [];
    const directories = new Set<string>();
    const directoryIdentities = new Map<string, FolderIdentity>();
    const directoryListings = new Map<string, ReadonlySet<string>>();
    const nestedRepositories = new Set<string>();
    const ownedOrDocument = (file: ImportedFile): boolean =>
      byPath.get(file.relPath)?.deleted_at === null ||
      mappings.some(
        (mapping) =>
          mapping.deleted_at === null && mapping.file_identity === `${file.device}:${file.inode}`,
      ) ||
      inImportScope(file, false);
    const held = new Set<string>();
    const heldAliases = new Set<string>();
    const unreadableDocuments = new Set<string>();
    const mappingsByDoc = new Map(mappings.map((mapping) => [mapping.doc_id, mapping]));
    const ownedPublicationAlias = async (relPath: string, entry: BigIntStats): Promise<boolean> => {
      const docId = await ownedPublicationAliasDocId(
        root,
        storage,
        workspaceId,
        mappingsByDoc,
        relPath,
        entry,
      );
      if (docId === undefined) return false;
      heldAliases.add(docId);
      return true;
    };
    const excludedPath = (relPath: string): boolean =>
      filter.isExcluded(relPath) ||
      relPath
        .split('/')
        .slice(0, -1)
        .some((_, index, parts) => filter.isDirExcluded(parts.slice(0, index + 1).join('/')));
    const absentFromDisk = async (relPath: string): Promise<boolean> => {
      try {
        await lstat(join(root.path, relPath));
        return false;
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code;
        return code === 'ENOENT' || code === 'ENOTDIR';
      }
    };
    const ignoredButOnDisk = async (relPath: string): Promise<boolean> =>
      filter.isDirExcluded(relPath) && !(await absentFromDisk(relPath));
    const liveSkillFolders = new Set(
      mappings
        .filter(
          (mapping) =>
            mapping.deleted_at === null &&
            foldCase(posix.basename(mapping.rel_path)) === foldCase(SKILL_MANIFEST),
        )
        .map((mapping) => posix.dirname(mapping.rel_path)),
    );
    const inVanishedSkillFolder = async (relPath: string): Promise<boolean> => {
      const parts = relPath.split('/');
      for (let depth = parts.length - 1; depth > 0; depth--) {
        const folder = parts.slice(0, depth).join('/');
        if (liveSkillFolders.has(folder)) return absentFromDisk(folder);
      }
      return false;
    };
    const onUntracked = this.#options.onUntrackedFileChange;
    const untrackedNames = new Set<string>();
    const heldNames = new Map<string, HeldName>();
    const diskLinks = new Set<string>();
    const heldIdentities = new Map<string, string>();
    const unreadableEntries: UnreadableEntry[] = [];
    let unreadableHold: UnreadableHold | undefined;
    const nameHeldDocs = new Map<string, NameHold>();
    const nameHeldPaths = new Set<string>();
    const nameHoldOf = (mapping: (typeof mappings)[number]): NameHold | undefined => {
      const previous = this.#nameHeldDocs.get(mapping.doc_id);
      const heldAt =
        [...heldNames.keys()].find((held) => pathCovers(held, mapping.rel_path)) ??
        (mapping.file_identity === null ? undefined : heldIdentities.get(mapping.file_identity)) ??
        (previous?.hazard === 'held-unreadable' ? undefined : previous?.relPath);
      return (heldAt === undefined ? undefined : heldNames.get(heldAt)) ?? unreadableHold;
    };
    const walk = async (): Promise<void> => {
      for (let attempt = 0; ; attempt++) {
        files.length = 0;
        directories.clear();
        directoryIdentities.clear();
        directoryListings.clear();
        nestedRepositories.clear();
        reused.clear();
        heldAliases.clear();
        untrackedNames.clear();
        heldNames.clear();
        diskLinks.clear();
        heldIdentities.clear();
        unreadableDocuments.clear();
        unreadableEntries.length = 0;
        unreadableHold = undefined;
        try {
          for await (const batch of inventoryImportedDocBatches(root, filter, {
            names: this.#names,
            onDirectory: (path) => {
              if (!publicationPaths.includes(path) && !insidePublicationPath(path))
                directories.add(path);
            },
            encoding: 'bytes',
            reuse,
            holdAlias: ownedPublicationAlias,
            ...(onUntracked === undefined
              ? {}
              : {
                  onOtherFile: (relPath: string) => {
                    if (this.#untrackedFile(relPath)) untrackedNames.add(relPath);
                  },
                }),
            onDirectoryIdentity: (path, identity) => directoryIdentities.set(path, identity),
            onDirectoryListing: (directory, names) => {
              directoryListings.set(directory, names);
              const nested = relative(root.path, directory).split(sep).join('/');
              if (nested !== '' && names.has('.git')) nestedRepositories.add(nested);
            },
            onHeldName: (relPath, hazard, entry) => {
              const held: HeldName =
                hazard === 'name-clash'
                  ? { relPath, hazard, kind: entry.kind, clashesWith: entry.clashesWith }
                  : { relPath, hazard, kind: entry.kind };
              heldNames.set(relPath, held);
              for (const identity of entry.fileIdentities) heldIdentities.set(identity, relPath);
              if (entry.unreadable !== undefined)
                unreadableEntries.push({ unreadable: entry.unreadable, held });
            },
            ...(this.#options.holdUnreadableDocuments === true
              ? { onUnreadableDocument: (relPath: string) => unreadableDocuments.add(relPath) }
              : {}),
            isStored: (relPath, kind) =>
              kind === 'folder'
                ? storedFolders.has(relPath)
                : byPath.get(relPath)?.deleted_at === null,
            ownsLink: (relPath) => ownsDiskLink(root.path, workspaceId, ownedLinks, relPath),
            onLink: (relPath) => diskLinks.add(relPath),
            ...(this.#options.nameRules === undefined
              ? {}
              : { nameRules: this.#options.nameRules }),
          })) {
            for (const file of batch) {
              const turn = step();
              if (turn !== undefined) await turn;
              if (ownedOrDocument(file) && !insidePublicationPath(file.relPath)) files.push(file);
            }
          }
          unreadableHold = unreadableHoldOf(unreadableEntries);
          return;
        } catch (error) {
          if (!(error instanceof InventoryChangedError) || attempt >= 2) throw error;
          await setImmediate();
        }
      }
    };
    const awaitingConfirmation = (): Set<string> => {
      const walkedPaths = new Set(files.map((file) => file.relPath));
      let identities: Set<string> | undefined;
      const walkedIdentities = (): Set<string> =>
        (identities ??= new Set(files.map((file) => `${file.device}:${file.inode}`)));
      return new Set(
        mappings
          .filter(
            (mapping) =>
              mapping.deleted_at === null &&
              !this.#leftLive.has(mapping.doc_id) &&
              !heldAliases.has(mapping.doc_id) &&
              nameHoldOf(mapping) === undefined &&
              !walkedPaths.has(mapping.rel_path) &&
              !unreadableDocuments.has(mapping.rel_path) &&
              (mapping.file_identity === null || !walkedIdentities().has(mapping.file_identity)) &&
              !excludedPath(mapping.rel_path),
          )
          .map((mapping) => mapping.doc_id),
      );
    };
    const unconfirmed = new Set<string>();
    await walk();
    await yieldIfEventLoopStarved();
    let missed = awaitingConfirmation();
    await yieldIfEventLoopStarved();
    for (let confirmation = 1; missed.size > 0; confirmation++) {
      const previous = missed;
      await walk();
      missed = awaitingConfirmation();
      const fresh = [...missed].filter((docId) => !previous.has(docId));
      if (fresh.length === 0) break;
      if (confirmation >= CONFIRMING_WALK_LIMIT) {
        for (const docId of fresh) unconfirmed.add(docId);
        break;
      }
    }
    this.#unconfirmedMissing = unconfirmed.size > 0;
    if (gitFence !== undefined) {
      for (const nested of nestedRepositories) gitFence.learnNestedRoot(nested);
      guard();
    }
    this.#racyRead = !(await this.#onlyHostWrites(
      files.filter((file) => !reused.has(file) && readInsideSettleWindow(file)),
      byPath,
      workspaceId,
    ));
    await yieldIfEventLoopStarved();
    if (onUntracked !== undefined) {
      const previous = this.#untrackedNames;
      this.#untrackedNames = untrackedNames;
      if (previous !== undefined) {
        const changed = [
          ...[...untrackedNames].filter((relPath) => !previous.has(relPath)),
          ...[...previous].filter((relPath) => !untrackedNames.has(relPath)),
        ];
        if (changed.length > 0) onUntracked(changed);
      }
    }
    const carriedFolders: FolderMove[] = [];
    for (const move of movedFolders(
      await recordedFolders(db, binding, bindingId),
      directories,
      directoryIdentities,
      storedFolders,
    )) {
      if (
        !(await absentFromDisk(move.from)) ||
        publicationsAtStart.some(({ record }) =>
          [record.relPath, record.sourceRemoval?.relPath].some(
            (relPath) => relPath !== undefined && pathCovers(move.from, relPath),
          ),
        )
      )
        continue;
      guard();
      await this.#assertRoot();
      const moved = await renameLocalFolder(storage, namespaceBinding, move);
      if (moved === undefined) continue;
      carriedFolders.push(move);
      accepted++;
      this.#unrewrittenMoves.folder({ fromFolder: move.from, toFolder: move.to });
      for (const asset of moved.assets) this.#unrewrittenMoves.asset(asset);
      for (const { from, to, moved: lifetime } of moved.docs) {
        this.#unrewrittenMoves.doc(from, to, 'rebase');
        this.#options.onNamespaceChange?.({ kind: 'renamed', from, to });
        await retireResident(this.#options, from, { status: 'renamed', newPath: to }, lifetime);
      }
      for (const destination of renamedDestinationNames(moved.docs))
        await retireUnboundResident(this.#options, destination);
    }
    if (carriedFolders.length > 0) {
      for (const move of carriedFolders)
        for (const mapping of mappings)
          if (mapping.rel_path.startsWith(`${move.from}/`))
            mapping.rel_path = movedFolderPath(move, mapping.rel_path);
      byPath.clear();
      for (const mapping of mappings) byPath.set(mapping.rel_path, mapping);
    }
    const undecodable = new Set<string>();
    const undecodableDocs = new Set<string>();
    const toleratedUndecodable = new Set<string>();
    for (const file of files) {
      if (reused.has(file) || yieldsToPageSibling(file)) continue;
      let valid = true;
      try {
        new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(file.bytes);
      } catch {
        valid = false;
      }
      if (valid) continue;
      if (tolerate?.(file.relPath) === true) {
        toleratedUndecodable.add(file.relPath);
        continue;
      }
      const docId = byPath.get(file.relPath)?.doc_id ?? `unmapped:${file.namespaceKey}`;
      await storage.transactCanonical((tx) => {
        CustodyStore.fromTransaction(tx).captureFile(
          { workspaceId, docId },
          file.relPath,
          file.bytes,
          'invalid-utf8',
        );
      });
      conflicts.push(docId);
      undecodable.add(file.relPath);
      undecodableDocs.add(docId);
      for (const mapping of mappings) {
        if (
          mapping.rel_path === file.relPath ||
          mapping.file_identity === `${file.device}:${file.inode}`
        )
          held.add(mapping.doc_id);
      }
    }
    await yieldIfEventLoopStarved();
    if (files.some((file) => file.shadowed))
      files.sort((a, b) => Number(a.shadowed) - Number(b.shadowed));
    for (const file of files) {
      seen.add(file.relPath);
      this.#ingestedRemovals.delete(file.relPath);
    }
    await yieldIfEventLoopStarved();
    const renamed = new Set<string>();
    const unplaced = new Set<string>();
    const releasedOnDisk = new Set<string>();
    const yielding = new Set<string>();
    const claimed: ClaimedLocalFile[] = [];
    const claim = (relPath: string, guard: ClaimedLocalFile['guard']): void => {
      claimed.push({ relPath, guard });
      log.debug({ guard }, 'File sync deferred a file the store changed during the pass');
    };
    for (const file of files) {
      if (!yieldsToPageSibling(file)) continue;
      const mapping = byPath.get(file.relPath);
      if (mapping === undefined || mapping.deleted_at !== null) continue;
      if (this.#options.holdDocument?.(mapping.doc_id) === true) {
        yielding.add(file.relPath);
        continue;
      }
      guard();
      if (await this.#releaseTextDocument(namespaceBinding, mapping)) accepted++;
      else yielding.add(file.relPath);
    }
    for (const path of directories) {
      if (storage.docRegistry.resolveAssetPath(path) === undefined) continue;
      guard();
      await this.#options.retireAssetForFolder?.(path);
    }
    for (const file of files) {
      const turn = step();
      if (turn !== undefined) await turn;
      if (yieldsToPageSibling(file)) continue;
      const displaced = yielding.size === 0 ? undefined : textSiblingOfPage(file.relPath);
      if (displaced !== undefined && yielding.has(displaced)) {
        namespaceChanges.push(file.relPath);
        continue;
      }
      if (undecodable.has(file.relPath) || toleratedUndecodable.has(file.relPath)) continue;
      const mapping = byPath.get(file.relPath);
      if (!reused.has(file)) guard();
      if (!mapping) {
        const admission = await projector.admitPublicationDestination(
          file,
          storage.docRegistry.idForName(importedDocNameForFile(file.relPath)),
        );
        if (admission.kind !== 'unrelated') {
          if (admission.kind === 'accounted') settleObserved(file);
          if (admission.kind === 'conflict') conflicts.push(admission.docId);
          continue;
        }
        const sameFile = mappings.filter(
          (entry) =>
            entry.deleted_at === null &&
            !seen.has(entry.rel_path) &&
            !pathCovers(entry.rel_path, file.relPath) &&
            !renamed.has(entry.doc_id) &&
            entry.file_identity === `${file.device}:${file.inode}` &&
            birthsAgree(entry.file_birth, file.birthNs),
        );
        const candidates: typeof sameFile = [];
        for (const entry of sameFile)
          if (
            bornTogether(entry.file_birth, file.birthNs) ||
            (await holdsSyncedBytes(db, workspaceId, entry.doc_id, file.bytes))
          )
            candidates.push(entry);
        const candidate = candidates.length === 1 ? candidates[0] : undefined;
        if (candidate) {
          const outcome = await renameLocalFile(
            storage,
            namespaceBinding,
            root.path,
            candidate,
            file,
            this.#options.holdDocument?.(candidate.doc_id) === true
              ? { intake: 'held' }
              : { intake: 'take-in', embeds },
          );
          if (outcome !== 'diverged') {
            if (outcome) {
              ingest(file);
              ingestRemoval(candidate.rel_path);
              renamed.add(candidate.doc_id);
              accepted++;
              const from = importedDocNameForFile(candidate.rel_path);
              const to = importedDocNameForFile(file.relPath);
              if (!outcome.adopted) {
                const destination = posix.dirname(file.relPath);
                const wholeFolderMoved =
                  destination !== '.' &&
                  !storedFolders.has(destination) &&
                  !carriedFolders.some((move) => pathCovers(move.to, destination)) &&
                  (await absentFromDisk(posix.dirname(candidate.rel_path)));
                this.#unrewrittenMoves.doc(from, to, wholeFolderMoved ? 'keep' : 'rebase');
              }
              this.#options.onNamespaceChange?.({ kind: 'renamed', from, to });
              await retireResident(
                this.#options,
                from,
                { status: 'renamed', newPath: to },
                outcome.moved,
              );
              for (const destination of renamedDestinationNames([{ from, to }]))
                await retireUnboundResident(this.#options, destination);
              const { decision } = outcome;
              if (decision.kind === 'accepted') await publishResident(candidate.doc_id, decision);
              else if (decision.kind !== 'unchanged' && decision.kind !== 'held')
                conflicts.push(candidate.doc_id);
            } else namespaceChanges.push(file.relPath);
            continue;
          }
        }
        const owner = storage.docRegistry.idForName(importedDocNameForFile(file.relPath));
        const ownerPath = owner === undefined ? undefined : storage.docRegistry.pathForId(owner);
        if (ownerPath !== undefined && textSiblingOfPage(ownerPath) === file.relPath) continue;
        if (owner !== undefined && ownerPath !== undefined && ownerPath !== file.relPath) {
          await storage.transactCanonical((tx) => {
            CustodyStore.fromTransaction(tx).captureFile(
              { workspaceId, docId: `unmapped:${file.namespaceKey}` },
              file.relPath,
              file.bytes,
              'shadowed-sibling',
            );
          });
          shadowed.push(file.relPath);
          this.#reportShadowed(file.relPath, ownerPath);
          continue;
        }
        if (owner !== undefined) {
          const ownerMapping = mappingsByDoc.get(owner);
          if (ownerMapping?.deleted_at === null && ownerMapping.rel_path !== file.relPath) continue;
          if (this.#options.holdDocument?.(owner) === true) {
            namespaceChanges.push(file.relPath);
            continue;
          }
          const adopted = await adoptUnwrittenPage(storage, namespaceBinding, owner, file, embeds);
          if (adopted !== undefined) {
            if (adopted.kind === 'accepted') {
              accepted++;
              await publishResident(owner, adopted);
            } else if (adopted.kind !== 'unchanged') conflicts.push(owner);
            continue;
          }
        }
        if (storage.docRegistry.resolveAssetPath(file.relPath) !== undefined) {
          await this.#options.retireAssetForDocument?.(file.relPath);
          if (storage.docRegistry.resolveAssetPath(file.relPath) !== undefined) continue;
        }
        const created = await createLocalFile(
          storage,
          namespaceBinding,
          root.path,
          file,
          embeds,
          obligationsSeen,
        );
        if (created === true) {
          ingest(file);
          accepted++;
          this.#options.onNamespaceChange?.({
            kind: 'created',
            name: importedDocNameForFile(file.relPath),
          });
        } else if (created === false) namespaceChanges.push(file.relPath);
        else claim(file.relPath, created);
        continue;
      }
      if (mapping.deleted_at !== null) continue;
      if (reused.has(file)) {
        settleObserved(file);
        continue;
      }
      if (
        this.#options.holdIntake?.(file.relPath) === true ||
        this.#options.holdDocument?.(mapping.doc_id) === true
      )
        continue;
      const docId = parseDocId(mapping.doc_id);
      const decision = await storage.transactCanonical((tx) => {
        const doc = tx.query<{ current_epoch: string }>(
          'SELECT current_epoch FROM docs WHERE doc_id = ?',
          [docId],
        ).rows[0];
        if (!doc) throw new Error('Local file mapping has no canonical document');
        return reconcileLocalFile(
          tx,
          localFileProposal(
            tx,
            {
              bindingId,
              generation: binding.generation,
              bindingEpoch: binding.binding_epoch,
              ...this.#writerField(),
            },
            docId,
            doc.current_epoch,
            file,
            keepNewer,
          ),
          embeds,
          rendersAsBaseline,
        );
      });
      const baseSeq = baseSeqs.get(docId);
      if (decision.kind === 'unchanged' && baseSeq !== undefined && settledRead(file))
        this.#unchanged.set(file.relPath, { docId, baseSeq, file: { ...file, bytes: NO_BYTES } });
      else this.#unchanged.delete(file.relPath);
      if (decision.kind === 'unchanged') settleObserved(file);
      if (decision.kind === 'accepted') {
        ingest(file);
        accepted++;
        await publishResident(docId, decision);
      } else if (decision.kind !== 'unchanged') conflicts.push(docId);
    }
    await yieldIfEventLoopStarved();
    for (const relPath of this.#unchanged.keys()) {
      if (!seen.has(relPath)) this.#unchanged.delete(relPath);
    }
    for (const relPath of this.#ingested.keys()) {
      if (!seen.has(relPath)) this.#ingested.delete(relPath);
    }
    await yieldIfEventLoopStarved();
    const publications = await storage.transactCanonical((tx) =>
      CustodyStore.fromTransaction(tx).listPublications(workspaceId),
    );
    const publishing = new Set(publications.map(({ key }) => key.docId));
    const leftLive = new Set<string>();
    const trashedThisPass: {
      readonly relPath: string;
      readonly kind: 'doc' | 'folder';
      readonly id: string;
    }[] = [];
    const joinedUnder = (folder: string) => {
      const under = trashedThisPass.filter((removal) => removal.relPath.startsWith(`${folder}/`));
      return {
        docIds: under.filter((removal) => removal.kind === 'doc').map((removal) => removal.id),
        folderIds: under
          .filter((removal) => removal.kind === 'folder')
          .map((removal) => removal.id),
      };
    };
    for (const mapping of mappings) {
      if (
        !seen.has(mapping.rel_path) &&
        mapping.deleted_at === null &&
        !renamed.has(mapping.doc_id) &&
        !held.has(mapping.doc_id) &&
        !heldAliases.has(mapping.doc_id) &&
        !unconfirmed.has(mapping.doc_id) &&
        !unreadableDocuments.has(mapping.rel_path)
      ) {
        const nameHold = nameHoldOf(mapping);
        if (nameHold !== undefined) {
          if (
            nameHold.hazard !== 'symlink' ||
            nameHold.relPath !== mapping.rel_path ||
            storage.docRegistry.pathForId(parseDocId(mapping.doc_id)) === mapping.rel_path
          ) {
            held.add(mapping.doc_id);
            nameHeldPaths.add(mapping.rel_path);
            nameHeldDocs.set(mapping.doc_id, nameHold);
          }
          continue;
        }
        const withheldSidecar =
          isAppleDoubleSidecarPath(mapping.rel_path) && excludedPath(mapping.rel_path);
        if (
          !withheldSidecar &&
          excludedPath(mapping.rel_path) &&
          !(await inVanishedSkillFolder(mapping.rel_path))
        ) {
          namespaceChanges.push(mapping.rel_path);
          releasedOnDisk.add(mapping.rel_path);
          unplaced.add(mapping.doc_id);
          continue;
        }
        if (publishing.has(mapping.doc_id)) {
          conflicts.push(mapping.doc_id);
          leftLive.add(mapping.doc_id);
          continue;
        }
        if (this.#options.holdDocument?.(mapping.doc_id) === true) {
          leftLive.add(mapping.doc_id);
          namespaceChanges.push(mapping.rel_path);
          unplaced.add(mapping.doc_id);
          continue;
        }
        await step();
        guard();
        await this.#assertRoot();
        const deletion = withheldSidecar
          ? await retireLocalFile(storage, namespaceBinding, mapping)
          : await deleteLocalFile(storage, namespaceBinding, mapping, {
              rendersAsBaseline,
              deletes: 'trash',
            });
        if (deletion === 'kept') leftLive.add(mapping.doc_id);
        else if (deletion === false) {
          leftLive.add(mapping.doc_id);
          namespaceChanges.push(mapping.rel_path);
          unplaced.add(mapping.doc_id);
        } else {
          if (!withheldSidecar)
            trashedThisPass.push({ relPath: mapping.rel_path, kind: 'doc', id: mapping.doc_id });
          ingestRemoval(mapping.rel_path);
          accepted++;
          const name = importedDocNameForFile(mapping.rel_path);
          this.#options.onNamespaceChange?.({ kind: 'deleted', name });
          await retireResident(
            this.#options,
            name,
            { status: 'deleted-upstream' },
            deletion.removed,
          );
        }
      }
    }
    this.#leftLive = leftLive;
    await yieldIfEventLoopStarved();
    const folderMappings = [...(await recordedFolders(db, binding, bindingId))].reverse();
    const walkedFolders = [...directoryIdentities];
    const movedAsideFolders: MovedAsideFolderHold[] = [];
    let listingsMatch: boolean | undefined;
    for (const mapping of folderMappings) {
      if (mapping.path !== mapping.rel_path) continue;
      if (await ignoredButOnDisk(mapping.rel_path)) continue;
      if (directories.has(mapping.rel_path)) {
        const current = directoryIdentities.get(mapping.rel_path);
        if (current !== undefined && !holdsRecordedFolder(current, mapping)) {
          const movedTo = walkedFolders.find(([, walked]) =>
            holdsRecordedFolder(walked, mapping),
          )?.[0];
          if (movedTo !== undefined) {
            movedAsideFolders.push({
              relPath: mapping.rel_path,
              hazard: 'folder-moved-aside',
              movedTo,
              recorded: { device: mapping.device, inode: mapping.inode, birth: mapping.birth },
            });
          } else {
            listingsMatch ??= await directoryListingsMatch(directoryListings);
            if (listingsMatch)
              await adoptRecreatedFolder(storage, namespaceBinding, mapping, current);
          }
        }
        continue;
      }
      const descendants = storage.docRegistry
        .folderGraph()
        .filter(
          (folder) => folder.path === mapping.path || folder.path.startsWith(`${mapping.path}/`),
        );
      if (descendants.some((folder) => folder.docs.length > 0)) {
        const contained = descendants.flatMap((folder) =>
          folder.docs.map((name) => storage.docRegistry.idForName(name)),
        );
        if (
          contained.some((id) => id === undefined || unplaced.has(id) || conflicts.includes(id))
        ) {
          namespaceChanges.push(mapping.rel_path);
          if (!contained.includes(undefined)) releasedOnDisk.add(mapping.rel_path);
          continue;
        }
        await this.#assertRoot();
        await storage.transactCanonical((tx) => {
          tx.query(
            'DELETE FROM local_projected_folders WHERE binding_id = ? AND generation = ? AND binding_epoch = ? AND folder_id = ? AND rel_path = ?',
            [
              bindingId,
              binding.generation,
              binding.binding_epoch,
              mapping.folder_id,
              mapping.rel_path,
            ],
          );
        });
        continue;
      }
      await this.#assertRoot();
      if (
        await deleteEmptyLocalFolder(
          storage,
          namespaceBinding,
          mapping,
          joinedUnder(mapping.rel_path),
        )
      )
        trashedThisPass.push({
          relPath: mapping.rel_path,
          kind: 'folder',
          id: mapping.folder_id,
        });
      else namespaceChanges.push(mapping.rel_path);
    }
    const renamedFrom = new Set(
      folderMappings
        .filter((mapping) => mapping.path !== mapping.rel_path)
        .map((mapping) => mapping.rel_path),
    );
    if (renamedFrom.size > 0) {
      const unprojected = (
        await db.query<{ folder_id: string; path: string }>(
          `${LIVE_FOLDER_PATHS} SELECT paths.folder_id, paths.path FROM paths
          WHERE NOT EXISTS (SELECT 1 FROM local_projected_folders m
            WHERE m.binding_id = ? AND m.generation = ? AND m.binding_epoch = ? AND m.folder_id = paths.folder_id)`,
          [binding.brain_id, bindingId, binding.generation, binding.binding_epoch],
        )
      ).rows;
      for (const folder of unprojected)
        if (
          renamedFrom.has(folder.path) &&
          !directories.has(folder.path) &&
          !(await ignoredButOnDisk(folder.path))
        ) {
          await this.#assertRoot();
          await deleteEmptyLocalFolder(storage, namespaceBinding, folder, joinedUnder(folder.path));
        }
    }
    await yieldIfEventLoopStarved();
    guard();
    await this.#importDiskLinks(
      [...diskLinks, ...(await toolRootLinks(root.path))],
      namespaceBinding,
    );
    const mappedFolders = new Set(
      (
        await db.query<{ rel_path: string }>(
          'SELECT rel_path FROM local_projected_folders WHERE binding_id = ? AND generation = ? AND binding_epoch = ?',
          [bindingId, binding.generation, binding.binding_epoch],
        )
      ).rows.map((entry) => entry.rel_path),
    );
    const canonicalFolders = new Set(storage.docRegistry.folderGraph().map((entry) => entry.path));
    for (const path of directories) {
      if (isReservedBrainStatePath(path) || mappedFolders.has(path) || canonicalFolders.has(path))
        continue;
      const result = await createLocalFolder(storage, namespaceBinding, root.path, path);
      if (!result.ok) namespaceChanges.push(path);
    }
    for (const relPath of observed.keys())
      recordObserved(relPath, (type) =>
        type === 'delete' && !this.#ingestedRemovals.delete(relPath) && ownRemovals.has(relPath)
          ? 'self-removal-skip'
          : 'dispatched',
      );
    for (const relPath of observedFolders.keys())
      settle(observedFolders, this.#observedFolders, relPath, () => 'dispatched');
    await this.#assertRoot();
    const blocking = tolerate
      ? namespaceChanges.filter((path) => !tolerate(path))
      : namespaceChanges;
    for (const docId of unplaced) held.add(docId);
    const heldPaths = new Set([...undecodable, ...blocking, ...nameHeldPaths]);
    if (heldPaths.size > 0) {
      const pending = (
        await db.query<{ doc_id: string; rel_path: string }>(
          'SELECT doc_id, rel_path FROM local_projection_obligations WHERE binding_id = ? AND settled_at IS NULL AND superseded_by IS NULL',
          [bindingId],
        )
      ).rows;
      const pathsOf = new Map<string, Set<string>>();
      const relate = (docId: string, relPath: string | undefined): void => {
        if (relPath === undefined) return;
        const paths = pathsOf.get(docId) ?? new Set<string>();
        paths.add(relPath);
        pathsOf.set(docId, paths);
      };
      for (const mapping of mappings) {
        relate(mapping.doc_id, mapping.rel_path);
        relate(mapping.doc_id, storage.docRegistry.pathForId(parseDocId(mapping.doc_id)));
      }
      for (const row of pending) relate(row.doc_id, row.rel_path);
      for (const { key, record } of publications) {
        relate(key.docId, record.relPath);
        relate(key.docId, record.sourceRemoval?.relPath);
      }
      const touchesHeld = (relPath: string): boolean =>
        [...heldPaths].some(
          (heldPath) => pathCovers(heldPath, relPath) || pathCovers(relPath, heldPath),
        );
      const expanded = new Set<string>();
      for (let grew = true; grew; ) {
        grew = false;
        for (const [docId, paths] of pathsOf) {
          if (expanded.has(docId) || !(held.has(docId) || [...paths].some(touchesHeld))) continue;
          expanded.add(docId);
          held.add(docId);
          for (const path of paths) heldPaths.add(path);
          grew = true;
        }
        for (const folder of folderMappings) {
          if (
            folder.path === folder.rel_path ||
            (heldPaths.has(folder.rel_path) && heldPaths.has(folder.path)) ||
            ![...heldPaths].some(
              (heldPath) =>
                pathCovers(folder.rel_path, heldPath) || pathCovers(folder.path, heldPath),
            )
          )
            continue;
          heldPaths.add(folder.rel_path);
          heldPaths.add(folder.path);
          grew = true;
        }
      }
    }
    const skip =
      heldPaths.size === 0
        ? tolerate
        : (relPath: string) =>
            tolerate?.(relPath) === true ||
            [...heldPaths].some(
              (heldPath) => pathCovers(heldPath, relPath) || pathCovers(relPath, heldPath),
            );
    const heldOnly = [...held].filter((docId) => !conflicts.includes(docId));
    await this.#rewriteMovedReferences();
    guard();
    keepNewer.settle();
    const projection = await projector.drain(skip ? { skip } : {});
    for (const relPath of this.#reportedShadowed)
      if (!shadowed.includes(relPath)) this.#reportedShadowed.delete(relPath);
    for (const held of projection.heldNames ?? []) {
      const found = heldNames.get(held.relPath);
      if (found === undefined) heldNames.set(held.relPath, held);
      else if (held.atNewPath === true && found.hazard === held.hazard)
        heldNames.set(held.relPath, held);
    }
    if (projection.fenced !== true && projection.stopped !== true)
      this.#reportHeldNames(
        heldNames,
        unreadableEntries.map(({ unreadable }) => unreadable),
      );
    this.#nameHeldDocs = nameHeldDocs;
    this.#movedAsideFolders = movedAsideFolders;
    const pendingRetirements = this.#pendingRetirements();
    const heldConflicts = [
      ...new Set([
        ...conflicts.filter((docId) => !undecodableDocs.has(docId)),
        ...projection.conflicts,
      ]),
    ].sort();
    this.#holds = standingHolds({
      heldNames,
      heldIdentities,
      conflicts: heldConflicts,
      claimed: claimed.map(({ relPath }) => relPath),
      storeRefusedNames: namespaceChanges.some((path) => !releasedOnDisk.has(path)),
      heldFolders: (projection.heldFolders?.length ?? 0) > 0,
    });
    return {
      accepted,
      conflicts,
      namespaceChanges: blocking,
      ...(blocking.length < namespaceChanges.length
        ? { toleratedNamespaceChanges: namespaceChanges.filter((path) => !blocking.includes(path)) }
        : {}),
      ...(claimed.length > 0 ? { claimed } : {}),
      ...(heldOnly.length > 0 ? { held: heldOnly } : {}),
      ...(undecodable.size > 0 ? { unreadable: [...undecodable].sort() } : {}),
      ...(heldNames.size > 0
        ? {
            heldNames: [...heldNames.values()].sort((a, b) =>
              a.relPath < b.relPath ? -1 : a.relPath > b.relPath ? 1 : 0,
            ),
          }
        : {}),
      ...(this.#refusedLinks.size > 0
        ? { refusedLinks: [...this.#refusedLinks.keys()].sort() }
        : {}),
      shadowed,
      projection,
      ...(projection.fenced === true ? { fenced: { reasons: [GIT_TRANSITION_FENCE] } } : {}),
      ...(pendingRetirements === undefined ? {} : { pendingRetirements }),
    };
  }
}

interface RecordedFolder extends FolderIdentity {
  readonly folder_id: string;
  readonly rel_path: string;
  readonly path: string;
}

async function recordedFolders(
  db: ProjectDb,
  binding: {
    readonly generation: string;
    readonly binding_epoch: number;
    readonly brain_id: string;
  },
  bindingId: string,
): Promise<readonly RecordedFolder[]> {
  return (
    await db.query<RecordedFolder>(
      `${LIVE_FOLDER_PATHS} SELECT m.folder_id, m.rel_path, paths.path, m.device, m.inode, m.birth FROM local_projected_folders m
      JOIN paths ON paths.folder_id = m.folder_id
      WHERE m.binding_id = ? AND m.generation = ? AND m.binding_epoch = ?
      ORDER BY length(m.rel_path)`,
      [binding.brain_id, bindingId, binding.generation, binding.binding_epoch],
    )
  ).rows;
}

function movedFolders(
  recorded: readonly RecordedFolder[],
  walked: ReadonlySet<string>,
  identities: ReadonlyMap<string, FolderIdentity>,
  known: ReadonlySet<string>,
): FolderMove[] {
  const moves: FolderMove[] = [];
  for (const folder of recorded) {
    if (folder.path !== folder.rel_path) continue;
    const relPath = carriedPath(moves, folder.rel_path);
    if (walked.has(relPath)) continue;
    const holders = [...identities].filter(
      ([path, identity]) =>
        walked.has(path) &&
        !known.has(path) &&
        !isReservedBrainStatePath(path) &&
        holdsRecordedFolder(identity, folder),
    );
    const [holder] = holders;
    if (holders.length === 1 && holder !== undefined)
      moves.push({ folderId: folder.folder_id, from: relPath, to: holder[0] });
  }
  return moves;
}

function carriedPath(moves: readonly FolderMove[], relPath: string): string {
  let carried = relPath;
  for (const move of moves)
    if (pathCovers(move.from, carried)) carried = movedFolderPath(move, carried);
  return carried;
}

class PassStopped extends Error {
  constructor() {
    super('Local file sync stopped a pass for shutdown');
    this.name = 'PassStopped';
  }
}

interface SyncedFile {
  readonly bytes: Uint8Array;
  readonly fileIdentity: string | null;
}

type FullPassReason =
  | 'no-clean-pass'
  | 'last-pass-held'
  | 'intake-pending'
  | 'outside-change-reported'
  | 'disk-differs-from-custody'
  | 'git-busy'
  | 'git-changed'
  | 'projection-held'
  | 'retirement-blocked';

function isMissingEntry(error: unknown): boolean {
  const code = boundedErrnoCode(error);
  return code === 'ENOENT' || code === 'ENOTDIR';
}

async function syncedFileOnDisk(
  path: string,
  synced: SyncedFile,
): Promise<BigIntStats | undefined> {
  let entry: BigIntStats;
  try {
    entry = await lstat(path, { bigint: true });
  } catch (error) {
    if (isMissingEntry(error)) return undefined;
    throw error;
  }
  if (
    !entry.isFile() ||
    entry.nlink !== 1n ||
    (synced.fileIdentity !== null && `${entry.dev}:${entry.ino}` !== synced.fileIdentity)
  )
    return undefined;
  let file: Awaited<ReturnType<typeof readPublicationFile>>;
  try {
    file = await readPublicationFile(path);
  } catch (error) {
    if (error instanceof PublicationFileError) return undefined;
    throw error;
  }
  return file !== null && equalPublicationBytes(file.bytes, synced.bytes) ? entry : undefined;
}

async function nothingOnDisk(path: string): Promise<boolean> {
  try {
    await lstat(path);
    return false;
  } catch (error) {
    if (isMissingEntry(error)) return true;
    throw error;
  }
}

const LEFT_HELD = {
  accepted: () => false,
  shadowed: () => false,
  conflicts: (pass, standing) => pass.conflicts.some((docId) => !standing.has(docId)),
  namespaceChanges: (pass) => pass.namespaceChanges.length > 0,
  toleratedNamespaceChanges: (pass) => (pass.toleratedNamespaceChanges?.length ?? 0) > 0,
  claimed: (pass) => (pass.claimed?.length ?? 0) > 0,
  held: (pass) => (pass.held?.length ?? 0) > 0,
  unreadable: (pass) => (pass.unreadable?.length ?? 0) > 0,
  heldNames: (pass) => (pass.heldNames?.length ?? 0) > 0,
  refusedLinks: () => false,
  fenced: (pass) => pass.fenced !== undefined,
  pendingRetirements: (pass) => (pass.pendingRetirements?.blocked.length ?? 0) > 0,
  projection: (pass, standing) => !projectedEverything(pass.projection, standing),
} as const satisfies Record<
  keyof LocalFileSyncPass,
  (pass: LocalFileSyncPass, standing: ReadonlySet<string>) => boolean
>;

function intakeLeftNothingHeld(pass: LocalFileSyncPass, standing: ReadonlySet<string>): boolean {
  return Object.values(LEFT_HELD).every((leftHeld) => !leftHeld(pass, standing));
}

function projectedEverything(projection: ProjectionPass, standing: ReadonlySet<string>): boolean {
  return (
    projection.conflicts.every((docId) => standing.has(docId)) &&
    (projection.failedPublications?.length ?? 0) === 0 &&
    (projection.heldNames?.length ?? 0) === 0 &&
    (projection.heldFolders?.length ?? 0) === 0 &&
    projection.fenced !== true &&
    projection.stopped !== true
  );
}

function stoppedPass(): LocalFileSyncPass {
  return {
    accepted: 0,
    conflicts: [],
    namespaceChanges: [],
    shadowed: [],
    projection: { settled: 0, conflicts: [], stopped: true },
  };
}

function fencedPass(
  reasons: readonly string[],
  pendingRetirements?: PendingResidentRetirements,
): LocalFileSyncPass {
  return {
    accepted: 0,
    conflicts: [],
    namespaceChanges: [],
    shadowed: [],
    projection: { settled: 0, conflicts: [] },
    fenced: { reasons },
    ...(pendingRetirements === undefined ? {} : { pendingRetirements }),
  };
}

function isPagePath(relPath: string): boolean {
  return fileRouteOfName(relPath) === 'page';
}

function dispatchedKind(
  relPath: string,
  event: NativeFolderEvent,
  knownFolder: (relPath: string) => boolean,
): string | undefined {
  if (isPagePath(relPath)) return event.type;
  if (isSupportedAssetFile(relPath, LINKABLE_ASSET_EXTENSIONS))
    return event.type === 'delete' ? 'asset-delete' : 'asset-create';
  if (event.type === 'delete') return knownFolder(relPath) ? 'folder-delete' : 'file-delete';
  let directory: boolean;
  try {
    directory = lstatSync(event.path).isDirectory();
  } catch {
    return undefined;
  }
  if (directory) return 'folder-create';
  return event.type === 'create' ? 'file-create' : 'file-update';
}

export function passHolds(pass: LocalFileSyncPass): {
  readonly documents: readonly string[];
  readonly folders: readonly string[];
} {
  return {
    documents: [
      ...new Set([
        ...pass.conflicts,
        ...(pass.held ?? []),
        ...pass.projection.conflicts,
        ...(pass.projection.failedPublications?.map(({ docId }) => docId) ?? []),
        ...(pass.pendingRetirements?.blocked.flatMap((block) =>
          block.docId === undefined ? [] : [block.docId],
        ) ?? []),
      ]),
    ].sort(),
    folders: heldFolderPaths(pass.projection),
  };
}

function failedPublicationHold(
  projection: ProjectionPass,
  docId: string,
  relPath: string,
): PublicationFailedHold | undefined {
  const page = projection.failedPublications?.find((failed) => failed.docId === docId);
  if (page !== undefined)
    return { relPath: page.relPath, hazard: 'publication-failed', kind: 'document', failure: page };
  const folder = projection.heldFolders?.find(
    (held) => held.reason === 'publication-failed' && pathCovers(held.relPath, relPath),
  );
  return folder?.reason === 'publication-failed'
    ? {
        relPath: folder.relPath,
        hazard: 'publication-failed',
        kind: 'folder',
        failure: folder.failure,
      }
    : undefined;
}

function retriesFailedWrites(projection: ProjectionPass): boolean {
  return (
    (projection.failedPublications ?? []).some((failed) => failed.needs === undefined) ||
    (projection.heldFolders ?? []).some(
      (held) => held.reason === 'publication-failed' && held.failure.needs === undefined,
    )
  );
}

export function replacedFolderPaths(projection: ProjectionPass): readonly string[] {
  return [
    ...new Set(
      (projection.heldFolders ?? [])
        .filter(({ reason }) => reason === 'folder-replaced')
        .map(({ relPath }) => relPath),
    ),
  ].sort();
}

export function unwrittenPaths(projection: ProjectionPass): {
  readonly retried: readonly string[];
  readonly awaitingDiskChange: readonly string[];
} {
  const failedFolders = new Map(
    (projection.heldFolders ?? []).flatMap((held) =>
      held.reason === 'publication-failed' ? [[held.folderId, held] as const] : [],
    ),
  );
  const entries = [
    ...(projection.failedPublications ?? []).map((failed) => ({
      relPath: failed.relPath,
      label: escapeNameForDisplay(failed.relPath),
      failure: failed,
    })),
    ...[...failedFolders.values()].map((held) => ({
      relPath: held.relPath,
      label: `${escapeNameForDisplay(held.relPath)}/`,
      failure: held.failure,
    })),
  ];
  const retried: string[] = [];
  const awaitingDiskChange: string[] = [];
  for (const { relPath, label, failure } of entries) {
    const error = describePublicationFailure(failure);
    if (failure.needs !== undefined)
      awaitingDiskChange.push(`${label} (${error}; ${diskChangeFound(failure.needs, relPath)})`);
    else if (failure.waitsOn !== undefined)
      retried.push(`${label} (${error}; ${folderWaitFound(failure.waitsOn, relPath)})`);
    else retried.push(`${label} (${error})`);
  }
  return { retried, awaitingDiskChange };
}

function folderWaitFound(wait: FolderWait, relPath: string): string {
  switch (wait.kind) {
    case 'content-moving': {
      const verb = wait.holding.count === 1 ? 'is' : 'are';
      return `${namesLeft(wait.holding)} in ${escapeNameForDisplay(wait.relPath)} ${verb} still moving to ${listedPlaces(wait.movingTo)}`;
    }
    case 'folder-moving-away':
      return `the folder ${escapeNameForDisplay(wait.movingTo)} is still moving out of ${escapeNameForDisplay(relPath)}`;
  }
}

function listedPlaces(places: readonly string[]): string {
  const named = places.map((place) =>
    place === '' ? 'the top of the brain' : escapeNameForDisplay(place),
  );
  return named.length < 2 ? named.join('') : `${named.slice(0, -1).join(', ')} and ${named.at(-1)}`;
}

function diskChangeFound(needs: DiskChange, relPath: string): string {
  switch (needs.kind) {
    case 'folder-at-path':
      return 'a folder is at that path';
    case 'file-in-path':
      return 'a file is where a folder in that path should be';
    case 'link-loop':
      return 'a symbolic link in that path leads back to itself';
    case 'old-folder-on-disk': {
      const found = `the folder ${escapeNameForDisplay(needs.relPath)} is still on disk next to ${escapeNameForDisplay(relPath)}`;
      return needs.holding === undefined ? found : `${found}, holding ${namesLeft(needs.holding)}`;
    }
  }
}

function namesLeft({ names, count }: EntriesLeft): string {
  const named = names.map(escapeNameForDisplay).join(', ');
  return count > names.length ? `${named} and ${count - names.length} more` : named;
}

function diskChangeRelease(needs: DiskChange, relPath: string): string {
  switch (needs.kind) {
    case 'folder-at-path':
      return 'moving or renaming that folder releases the page';
    case 'file-in-path':
      return 'moving or renaming that file releases the page';
    case 'link-loop':
      return 'replacing that link releases the page';
    case 'old-folder-on-disk': {
      const [old, name] = [escapeNameForDisplay(needs.relPath), escapeNameForDisplay(relPath)];
      return `once ${old} is gone, for example after moving what is left in it into ${name}, OpenKnowledge takes ${name} as the folder, which releases the page`;
    }
  }
}

function describeHeldFolder(relPath: string, ...passes: readonly ProjectionPass[]): string {
  const failed = passes
    .flatMap((pass) => pass.heldFolders ?? [])
    .find((held) => held.relPath === relPath && held.reason === 'publication-failed');
  return failed?.reason === 'publication-failed'
    ? `folder ${relPath} not written (${describePublicationFailure(failed.failure)})`
    : `replaced folder ${relPath}`;
}

function heldFolderPaths(...passes: readonly ProjectionPass[]): readonly string[] {
  return [
    ...new Set(passes.flatMap((pass) => (pass.heldFolders ?? []).map(({ relPath }) => relPath))),
  ].sort();
}

function underHeldFolder(folders: readonly string[], path: string | undefined): boolean {
  return path !== undefined && folders.some((folder) => pathCovers(folder, path));
}

async function retireResident(
  options: Pick<LocalFileSyncOptions, 'invalidateResident'>,
  name: string,
  removal: ResidentRemoval,
  removed: DocLifetime | undefined,
): Promise<void> {
  try {
    await options.invalidateResident?.(name, removal, removed);
  } catch (error) {
    if (!isRecognizedResidentRetirement(error)) throw error;
  }
}

async function retireUnboundResident(
  options: Pick<LocalFileSyncOptions, 'invalidateUnboundResident'>,
  name: string,
): Promise<void> {
  try {
    await options.invalidateUnboundResident?.(name);
  } catch (error) {
    if (!isRecognizedResidentRetirement(error)) throw error;
  }
}

function heldDocuments(pass: LocalFileSyncPass): Set<string> {
  return new Set(passHolds(pass).documents);
}

function unresolvedChangesError(
  pass: LocalFileSyncPass,
  pathOf: (id: string) => string,
  subject = 'Local files have unresolved changes',
): Error {
  const parts: string[] = [];
  if (pass.fenced !== undefined) parts.push(describeGitFence(pass.fenced.reasons));
  if (pass.unreadable && pass.unreadable.length > 0)
    parts.push(`files that are not valid UTF-8: ${pass.unreadable.join(', ')}`);
  if (pass.namespaceChanges.length > 0)
    parts.push(`unplaced paths: ${pass.namespaceChanges.join(', ')}`);
  const unwrittenDocs = new Set(pass.projection.failedPublications?.map(({ docId }) => docId));
  const conflicts = [...pass.conflicts, ...pass.projection.conflicts].filter(
    (docId) => !unwrittenDocs.has(docId),
  );
  if (conflicts.length > 0) parts.push(`conflicting docs: ${conflicts.map(pathOf).join(', ')}`);
  const retiring = describeResidentRetirementBlocks(pass.pendingRetirements?.blocked ?? []);
  if (retiring.length > 0) parts.push(retiring);
  const replaced = replacedFolderPaths(pass.projection);
  if (replaced.length > 0) parts.push(`replaced folders: ${replaced.join(', ')}`);
  const { retried, awaitingDiskChange } = unwrittenPaths(pass.projection);
  if (retried.length > 0)
    parts.push(
      `files and folders OpenKnowledge could not write, retried on every pass: ${retried.join(', ')}`,
    );
  if (awaitingDiskChange.length > 0)
    parts.push(
      `files and folders OpenKnowledge cannot write until they change on disk: ${awaitingDiskChange.join(', ')}`,
    );
  const unaccepted: string[] = [];
  const clashing: string[] = [];
  const inPageFolder: string[] = [];
  const linked: string[] = [];
  const linkedAtNewPath: string[] = [];
  const symlinked: string[] = [];
  const symlinkedAtNewPath: string[] = [];
  const wrongType: string[] = [];
  for (const held of pass.heldNames ?? []) {
    if (held.kind === 'file') continue;
    switch (held.hazard) {
      case 'name-clash': {
        if (held.relPath.startsWith(`${held.clashesWith}/`)) {
          inPageFolder.push(
            `${escapeNameForDisplay(held.relPath)} (in the folder ${escapeNameForDisplay(held.clashesWith)})`,
          );
          break;
        }
        const [relPath, clashesWith] = spellClash(held.relPath, held.clashesWith);
        clashing.push(`${relPath} (clashes with ${clashesWith})`);
        break;
      }
      case 'hard-link':
        (held.atNewPath === true ? linkedAtNewPath : linked).push(
          escapeNameForDisplay(held.relPath),
        );
        break;
      case 'symlink':
        (held.atNewPath === true ? symlinkedAtNewPath : symlinked).push(
          escapeNameForDisplay(held.relPath),
        );
        break;
      case 'file-type':
        wrongType.push(
          `${escapeNameForDisplay(held.relPath)} (not a ${held.kind === 'folder' ? 'folder' : 'file'})`,
        );
        break;
      default: {
        const hazard: LocalDiskNameHazard = held.hazard;
        unaccepted.push(`${escapeNameForDisplay(held.relPath)} (${hazard})`);
      }
    }
  }
  if (unaccepted.length > 0)
    parts.push(
      `names the brain does not accept on this computer, held until renamed: ${unaccepted.join(', ')}`,
    );
  if (clashing.length > 0)
    parts.push(
      `names that differ from another's only by letter case or Unicode form, held until one is renamed: ${clashing.join(', ')}`,
    );
  if (inPageFolder.length > 0)
    parts.push(
      `files in a folder at a page's file path, held until the folder or the page is renamed: ${inPageFolder.join(', ')}`,
    );
  if (linked.length > 0)
    parts.push(
      `files with more than one hard link, held until the extra links are removed: ${linked.join(', ')}`,
    );
  if (linkedAtNewPath.length > 0)
    parts.push(
      `files with more than one hard link at a page's new path, held until each is renamed or removed: ${linkedAtNewPath.join(', ')}`,
    );
  if (symlinked.length > 0)
    parts.push(
      `symbolic links, held until each is replaced by the file or folder itself: ${symlinked.join(', ')}`,
    );
  if (symlinkedAtNewPath.length > 0)
    parts.push(
      `symbolic links at a page's new path, held until each is removed or replaced by a file that holds exactly the page's text: ${symlinkedAtNewPath.join(', ')}`,
    );
  if (wrongType.length > 0)
    parts.push(
      `paths that are not the file or folder a page needs, held until each is renamed or removed: ${wrongType.join(', ')}`,
    );
  return new Error(`${subject}${parts.length > 0 ? ` (${parts.join('; ')})` : ''}`);
}

function spellClash(relPath: string, clashesWith: string): [string, string] {
  if (relPath.normalize('NFC') !== clashesWith.normalize('NFC'))
    return [escapeNameForDisplay(relPath), escapeNameForDisplay(clashesWith)];
  const theirs = clashesWith.split('/');
  const spelled = (path: string, other: readonly string[]): string =>
    path
      .split('/')
      .map((segment, index) =>
        segment === other[index] ? escapeNameForDisplay(segment) : spellNameByCodePoint(segment),
      )
      .join('/');
  return [spelled(relPath, theirs), spelled(clashesWith, relPath.split('/'))];
}

function describeHeldPath(hold: PathHold): string {
  if (hold.hazard === 'held-unreadable') return describeUnreadableHold(hold);
  if (hold.hazard === 'publication-failed') {
    const name = escapeNameForDisplay(hold.relPath);
    const failure = describePublicationFailure(hold.failure);
    const { needs, waitsOn } = hold.failure;
    if (waitsOn !== undefined) {
      const moved =
        waitsOn.kind === 'content-moving' && waitsOn.holding.count > 1 ? 'they have' : 'it has';
      return `OpenKnowledge has not finished updating the folder ${name} on disk (${failure}): ${folderWaitFound(waitsOn, hold.relPath)}; OpenKnowledge finishes the folder on its own once ${moved}`;
    }
    if (needs !== undefined) {
      const change = `${diskChangeFound(needs, hold.relPath)}; ${diskChangeRelease(needs, hold.relPath)}`;
      return hold.kind === 'folder'
        ? `OpenKnowledge cannot update the folder ${name} on disk (${failure}) until it changes there: ${change}`
        : `OpenKnowledge cannot write ${name} (${failure}) until it changes on disk: ${change}`;
    }
    return hold.kind === 'folder'
      ? `OpenKnowledge could not update the folder ${name} on disk (${failure}) and tries again on every pass; clearing that error releases the page`
      : `OpenKnowledge could not write ${name} (${failure}) and tries again on every pass; clearing that error, for example by closing an app that holds the file open, releases the page`;
  }
  if (hold.hazard === 'folder-moved-aside') {
    const [relPath, movedTo] = [
      escapeNameForDisplay(hold.relPath),
      escapeNameForDisplay(hold.movedTo),
    ];
    return `the folder OpenKnowledge saved at ${relPath} is now at ${movedTo}, and a different folder is at ${relPath}; removing ${movedTo} or moving it out of the brain, or removing ${relPath}, releases the page`;
  }
  if (hold.hazard === 'outside-file')
    return `${escapeNameForDisplay(hold.relPath)} is a file OpenKnowledge did not write, ${hold.page === 'new' ? 'at the path of a new page it has not written yet' : 'at the path the page is being renamed to'}, and it comes in as a page of its own if renamed; renaming or removing that file, or making it hold exactly the page's text, releases the page`;
  return describeHeldName(hold);
}

function describeStoppedPublicationHold(
  hold: RecoveryHold['hold'],
  stoppedAfterAMove: string | undefined,
): string {
  const name = escapeNameForDisplay(hold.relPath);
  const newPath =
    stoppedAfterAMove === undefined
      ? "the page's new path"
      : `${escapeNameForDisplay(stoppedAfterAMove)}, the path an earlier rename of the page stopped at,`;
  switch (hold.hazard) {
    case 'outside-file':
      return `${name} changed outside OpenKnowledge while the page was being renamed to it, and it comes in as a page of its own if renamed; renaming or removing that file, or making it hold exactly the page's text, releases the page`;
    case 'symlink':
      if (hold.kind === 'document') return describeNewPathHold('symlink', hold.relPath);
      return stoppedAfterAMove === undefined
        ? `${name} is a symbolic link; replacing it with the folder itself releases the page`
        : `${name} is a symbolic link where ${newPath} needs a folder; replacing it with the folder itself releases the page`;
    case 'hard-link':
      return `${name} has more than one hard link; removing the extra links releases the page`;
    case 'file-type':
      return hold.kind === 'document'
        ? `${name} is not a file; renaming or removing what is there releases the page`
        : `${name} is not a folder, though ${newPath} needs one there; removing it releases the page`;
  }
}

function describeNewPathHold(hazard: 'symlink' | 'hard-link', relPath: string): string {
  const name = escapeNameForDisplay(relPath);
  return hazard === 'symlink'
    ? `${name} is a symbolic link; removing it, or replacing it with a file that holds exactly the page's text, releases the page`
    : `${name} has more than one hard link; renaming or removing that file releases the page`;
}

const EITHER = new Intl.ListFormat('en', { type: 'disjunction' });
const BOTH = new Intl.ListFormat('en', { type: 'conjunction' });

function describeUnreadableHold({ entries }: UnreadableHold): string {
  const unreadable = entries.map(
    ({ unreadable }) => `${escapeNameForDisplay(unreadable.relPath)} (${unreadable.code})`,
  );
  const held = entries.map(({ held }) => escapeNameForDisplay(held.relPath));
  return `OpenKnowledge cannot read ${EITHER.format(unreadable)}, so it cannot tell whether the page's file is in ${EITHER.format(held)}; making all of ${BOTH.format(held)} readable releases the page, unless the page's file is there: ${entries.map(({ held }) => describeHeldName(held)).join('; or ')}`;
}

function describeHeldName(held: HeldName): string {
  switch (held.hazard) {
    case 'name-clash': {
      const [relPath, clashesWith] = spellClash(held.relPath, held.clashesWith);
      return `the name ${relPath} differs from ${clashesWith} only by letter case or Unicode form; renaming one of them releases the page`;
    }
    case 'hard-link':
      return held.atNewPath === true
        ? describeNewPathHold('hard-link', held.relPath)
        : `${escapeNameForDisplay(held.relPath)} has more than one hard link; removing the extra links releases the page`;
    case 'symlink':
      return held.atNewPath === true
        ? describeNewPathHold('symlink', held.relPath)
        : `${escapeNameForDisplay(held.relPath)} is a symbolic link; replacing it with the ${held.kind === 'folder' ? 'folder' : 'file'} itself releases the page`;
    case 'file-type':
      return `${escapeNameForDisplay(held.relPath)} is not a ${held.kind === 'folder' ? 'folder' : 'file'}; renaming or removing what is there releases the page`;
    default: {
      const hazard: LocalDiskNameHazard = held.hazard;
      return `the brain does not accept the name ${escapeNameForDisplay(held.relPath)} on this computer (${hazard}); renaming it releases the page`;
    }
  }
}
