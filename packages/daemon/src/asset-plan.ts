import {
  type UploadListingState,
  type UploadPartRange,
  uploadPartRange,
} from '@inkeep/openknowledge-core/uploads';
import {
  type AssetDivergence,
  type AssetHold,
  type AssetId,
  type AssetNoticeReason,
  type AssetRecord,
  type AssetSettlement,
  type AssetUploadRow,
  type CloudEtag,
  cloudEquivalent,
  cloudNameFold,
  cloudSpelledAs,
  conflictSiblingName,
  type DivergenceCause,
  type HoldReason,
  type HoldSubject,
  hasContent,
  isFullCaseVariant,
  isLeafFullCaseVariant,
  isRefusedInbound,
  movedInCloud,
  type PathFold,
  parkedOriginOf,
  parkingPath,
  pathFold,
  type RelPath,
  type Sha256Hex,
  type StatHints,
  type SyncMode,
  sameListedBytes,
  sameStatHints,
  settledEtag,
  startedByAnother,
  type UploadServerPlan,
} from './asset-model.ts';
import type { FileId } from './file-id.ts';
import type { HostNameRules } from './windows-names.ts';

export type Digest =
  | { readonly kind: 'known'; readonly sha256: Sha256Hex }
  | { readonly kind: 'unread' }
  | { readonly kind: 'oversize' };

export type DiskState =
  | { readonly kind: 'excluded'; readonly free: boolean }
  | { readonly kind: 'absent'; readonly absentForMs: number }
  | { readonly kind: 'settling' }
  | { readonly kind: 'symlink' }
  | { readonly kind: 'present'; readonly hints: StatHints; readonly digest: Digest };

export interface AssetObservation {
  readonly relPath: RelPath;
  readonly fold: PathFold;
  readonly state: DiskState;
}

export interface BusySet {
  readonly assetIds: ReadonlySet<AssetId>;
  readonly folds: ReadonlySet<PathFold>;
}

export type UploadLegView =
  | { readonly kind: 'open' }
  | {
      readonly kind: 'closed';
      readonly untilMs: number;
      readonly cause: 'throttled' | 'storage-full' | 'unserved';
    };

export interface UploadSuspension {
  readonly leg: UploadLegView;
  readonly pathBackoffUntilMs: ReadonlyMap<PathFold, number>;
}

export interface CountBytesBudget {
  readonly count: number;
  readonly bytes: number;
}

export type UploadKnowledge =
  | { readonly kind: 'unverified' }
  | { readonly kind: 'ask' }
  | { readonly kind: 'open'; readonly received: ReadonlySet<number> }
  | { readonly kind: 'complete' }
  | { readonly kind: 'changed' };

export interface UploadView {
  readonly row: AssetUploadRow;
  readonly knowledge: UploadKnowledge;
  readonly sending: ReadonlySet<number>;
  readonly busy: boolean;
  readonly uploaderRefused: boolean;
}

export interface TickBudget {
  readonly downloads: CountBytesBudget;
  readonly uploads: CountBytesBudget;
  readonly digests: CountBytesBudget;
}

export interface AssetPlanInput {
  readonly mode: SyncMode;
  readonly now: number;
  readonly actor: string;
  readonly manifest: readonly AssetRecord[] | null;
  readonly settlements: readonly AssetSettlement[];
  readonly holds: readonly AssetHold[];
  readonly divergences: readonly AssetDivergence[];
  readonly disk: ReadonlyMap<PathFold, AssetObservation>;
  readonly busy: BusySet;
  readonly uploads: UploadSuspension;
  readonly uploadViews: readonly UploadView[];
  readonly listedUploads: ReadonlyMap<PathFold, UploadListingState>;
  readonly maxPartsPerUpload: number;
  readonly docClaimed: ReadonlySet<PathFold>;
  readonly cloudDocuments: ReadonlySet<PathFold>;
  readonly cloudNames: ReadonlySet<string>;
  readonly caseRenames: ReadonlyMap<PathFold, AssetId>;
  readonly diskSpellings: ReadonlyMap<PathFold, RelPath>;
  readonly settledAliases: ReadonlyMap<AssetId, RelPath>;
  readonly renameRecovered: ReadonlySet<AssetId>;
  readonly pairWindowMs: number;
  readonly budget: TickBudget;
  readonly downloadsPausedUntilMs: number;
  readonly uploadFirst: ReadonlySet<PathFold>;
  readonly drainMarked: ReadonlySet<PathFold>;
  readonly linkedFolds: ReadonlySet<PathFold>;
  readonly principal: string | null;
  readonly hostNames: HostNameRules;
}

export const PHASE_ORDER = [
  'bookkeeping',
  'park',
  'rename',
  'free',
  'materialize',
  'redownload',
  'upload',
  'delete',
] as const;

export type Phase = (typeof PHASE_ORDER)[number];

export type SettleCause = 'adopt' | 'rehint' | 'confirm' | 'moved';

export type DeletionNames = Pick<AssetSettlement, 'relPath' | 'cloudPath' | 'cloudSpellingUnknown'>;

export type MaterializeContext =
  | { readonly cause: 'new'; readonly deletedNames?: never }
  | { readonly cause: 'restore'; readonly deletedNames: DeletionNames };

export interface Occupant {
  readonly relPath: RelPath;
  readonly sha256: Sha256Hex | null;
  readonly hints: StatHints;
  readonly siblingRelPath: RelPath;
}

export type AssetAction =
  | { readonly kind: 'settle'; readonly row: AssetSettlement; readonly cause: SettleCause }
  | { readonly kind: 'forget'; readonly assetId: AssetId }
  | { readonly kind: 'open-hold'; readonly hold: AssetHold }
  | { readonly kind: 'release-hold'; readonly subject: HoldSubject }
  | {
      readonly kind: 'notice';
      readonly reason: AssetNoticeReason;
      readonly relPath: RelPath;
      readonly detail: RelPath | null;
      readonly assetId: AssetId | null;
      readonly key: string;
    }
  | {
      readonly kind: 'move-local';
      readonly settlement: AssetSettlement;
      readonly record: AssetRecord;
      readonly from: RelPath;
      readonly to: RelPath;
    }
  | {
      readonly kind: 'park-local';
      readonly settlement: AssetSettlement;
      readonly record: AssetRecord;
      readonly from: RelPath;
      readonly to: RelPath;
    }
  | {
      readonly kind: 'rename-remote';
      readonly settlement: AssetSettlement;
      readonly record: AssetRecord;
      readonly to: RelPath;
    }
  | ({
      readonly kind: 'materialize';
      readonly record: AssetRecord;
      readonly occupant: Occupant | null;
    } & MaterializeContext)
  | {
      readonly kind: 'redownload';
      readonly settlement: AssetSettlement;
      readonly record: AssetRecord;
      readonly at: RelPath;
    }
  | {
      readonly kind: 'diverge';
      readonly settlement: AssetSettlement;
      readonly record: AssetRecord;
      readonly at: RelPath;
      readonly localSha256: Sha256Hex | null;
      readonly siblingRelPath: RelPath;
      readonly cause: DivergenceCause;
    }
  | {
      readonly kind: 'mint';
      readonly relPath: RelPath;
      readonly name: RelPath;
      readonly sha256: Sha256Hex;
      readonly byteLength: number;
      readonly hints: StatHints;
      readonly supersedes: AssetId | null;
    }
  | {
      readonly kind: 'replace';
      readonly settlement: AssetSettlement;
      readonly record: AssetRecord;
      readonly at: RelPath;
      readonly sha256: Sha256Hex;
      readonly byteLength: number;
      readonly hints: StatHints;
      readonly ifMatch: CloudEtag;
    }
  | { readonly kind: 'upload-create'; readonly upload: AssetUploadRow }
  | {
      readonly kind: 'upload-status';
      readonly upload: AssetUploadRow;
      readonly server: UploadServerPlan;
    }
  | {
      readonly kind: 'upload-part';
      readonly upload: AssetUploadRow;
      readonly server: UploadServerPlan;
      readonly range: UploadPartRange;
    }
  | {
      readonly kind: 'upload-complete';
      readonly upload: AssetUploadRow;
      readonly server: UploadServerPlan;
    }
  | {
      readonly kind: 'upload-discard';
      readonly upload: AssetUploadRow;
      readonly server: UploadServerPlan;
    }
  | { readonly kind: 'upload-drop'; readonly upload: AssetUploadRow }
  | { readonly kind: 'upload-exclude'; readonly upload: AssetUploadRow }
  | { readonly kind: 'trash-local'; readonly settlement: AssetSettlement }
  | { readonly kind: 'drain'; readonly settlement: AssetSettlement; readonly hints: StatHints }
  | {
      readonly kind: 'tombstone-remote';
      readonly settlement: AssetSettlement;
      readonly record: AssetRecord;
    };

export interface PlannedStep {
  readonly phase: Phase;
  readonly action: AssetAction;
}

export interface AssetPlan {
  readonly steps: readonly PlannedStep[];
  readonly wantDigest: readonly RelPath[];
  readonly deferred: number;
}

export const EMPTY_PLAN: AssetPlan = { steps: [], wantDigest: [], deferred: 0 };

export function assetNoticeKey(
  reason: AssetNoticeReason,
  assetId: AssetId | null,
  fold: PathFold,
): string {
  return `${reason}\u0000${assetId ?? ''}\u0000${fold}`;
}

type DigestPriority = 1 | 2 | 3 | 4;

interface PresentObservation {
  readonly relPath: RelPath;
  readonly fold: PathFold;
  readonly hints: StatHints;
  readonly digest: Digest;
}

type LocalState =
  | { readonly kind: 'unobserved' }
  | { readonly kind: 'busy' }
  | { readonly kind: 'unconfirmed-absent' }
  | { readonly kind: 'vanished'; readonly absentForMs: number; readonly hints: StatHints }
  | { readonly kind: 'clean'; readonly hints: StatHints; readonly rehint: boolean }
  | { readonly kind: 'edited'; readonly hints: StatHints; readonly sha256: Sha256Hex }
  | { readonly kind: 'edited-unsendable'; readonly hints: StatHints; readonly reason: Unsendable }
  | { readonly kind: 'unknown'; readonly observation: PresentObservation }
  | { readonly kind: 'foreign' };

type CloudState =
  | { readonly kind: 'deleted' }
  | { readonly kind: 'same'; readonly record: AssetRecord; readonly moved: boolean }
  | { readonly kind: 'replaced'; readonly record: AssetRecord; readonly moved: boolean };

type Occupancy =
  | { readonly kind: 'free' }
  | { readonly kind: 'unobserved' }
  | { readonly kind: 'busy' }
  | { readonly kind: 'leaving' }
  | { readonly kind: 'settled-other' }
  | { readonly kind: 'own'; readonly observation: PresentObservation; readonly sha256: Sha256Hex }
  | { readonly kind: 'unread'; readonly observation: PresentObservation }
  | {
      readonly kind: 'foreign';
      readonly observation: PresentObservation;
      readonly sha256: Sha256Hex | null;
    }
  | { readonly kind: 'variant'; readonly spelling: RelPath };

type OccupancyMode = 'rename' | 'materialize';

function assertNeverOccupancy(occupancy: never): never {
  throw new TypeError(`unhandled occupancy: ${JSON.stringify(occupancy)}`);
}

interface Row {
  readonly settlement: AssetSettlement;
  readonly local: LocalState;
  readonly cloud: CloudState;
}

type PendingMaterialize = {
  readonly record: AssetRecord;
  readonly settlement: AssetSettlement | null;
} & MaterializeContext;

interface Mover {
  readonly row: Row;
  readonly record: AssetRecord;
  readonly target: PathFold;
}

interface CycleBreak {
  readonly breaker: Mover;
  readonly taker: AssetId;
}

interface MutableStep {
  phase: Phase;
  readonly action: AssetAction;
  readonly first: boolean;
}

interface DigestWant {
  readonly priority: DigestPriority;
  readonly relPath: RelPath;
  readonly bytes: number;
}

interface BudgetUse {
  count: number;
  bytes: number;
}

interface Tick {
  readonly input: AssetPlanInput;
  readonly ledger: Ledger;
  readonly uploadOnly: boolean;
  readonly manifest: readonly AssetRecord[];
  readonly records: ReadonlyMap<AssetId, AssetRecord>;
  readonly owners: ReadonlyMap<PathFold, AssetSettlement>;
  readonly contested: ReadonlyMap<PathFold, PresentObservation>;
  readonly heldPaths: ReadonlyMap<PathFold, AssetHold>;
  readonly heldAssets: ReadonlyMap<AssetId, AssetHold>;
  readonly mayLeave: ReadonlySet<PathFold>;
}

interface Pairing {
  readonly pairs: ReadonlyMap<AssetId, PresentObservation>;
  readonly claimed: Set<PathFold>;
}

interface RowOutcomes {
  readonly pending: PendingMaterialize[];
  readonly forgottenOnMint: Map<PathFold, AssetId>;
}

type SettledCloud = Exclude<CloudState, { readonly kind: 'deleted' }>;

type AbsentLocal = Extract<LocalState, { readonly kind: 'unconfirmed-absent' | 'vanished' }>;

class Ledger {
  readonly steps: MutableStep[] = [];
  readonly wants = new Map<PathFold, DigestWant>();
  readonly leavingFolds = new Set<PathFold>();
  readonly parkedFolds = new Map<PathFold, AssetId>();
  readonly trashByFold = new Map<PathFold, MutableStep>();
  readonly input: AssetPlanInput;
  deferred = 0;
  readonly downloads: BudgetUse = { count: 0, bytes: 0 };
  readonly uploads: BudgetUse = { count: 0, bytes: 0 };
  readonly firstUploads: BudgetUse = { count: 0, bytes: 0 };

  constructor(input: AssetPlanInput) {
    this.input = input;
  }

  add(phase: Phase, action: AssetAction, first = false): MutableStep {
    const step: MutableStep = { phase, action, first };
    this.steps.push(step);
    return step;
  }

  want(priority: DigestPriority, observation: PresentObservation): void {
    const prior = this.wants.get(observation.fold);
    if (prior !== undefined && prior.priority <= priority) return;
    this.wants.set(observation.fold, {
      priority,
      relPath: observation.relPath,
      bytes: observation.hints.size,
    });
  }

  withinDownloadBudget(bytes: number): boolean {
    if (this.input.now < this.input.downloadsPausedUntilMs) return false;
    return this.admit(this.downloads, this.input.budget.downloads, bytes);
  }

  withinUploadBudget(bytes: number, first = false): boolean {
    return this.admit(first ? this.firstUploads : this.uploads, this.input.budget.uploads, bytes);
  }

  admit(used: BudgetUse, budget: CountBytesBudget, bytes: number): boolean {
    if (used.count >= budget.count || (used.count > 0 && used.bytes + bytes > budget.bytes)) {
      this.deferred += 1;
      return false;
    }
    used.count += 1;
    used.bytes += bytes;
    return true;
  }

  notice(
    reason: AssetNoticeReason,
    assetId: AssetId | null,
    relPath: RelPath,
    detail: RelPath | null,
  ): void {
    const key = assetNoticeKey(reason, assetId, pathFold(relPath));
    this.add('bookkeeping', { kind: 'notice', reason, relPath, detail, assetId, key });
  }

  finish(): AssetPlan {
    const steps = this.steps
      .toSorted(
        (a, b) =>
          PHASE_ORDER.indexOf(a.phase) - PHASE_ORDER.indexOf(b.phase) ||
          Number(b.first) - Number(a.first),
      )
      .map(({ phase, action }) => ({ phase, action }));
    const ranked = [...this.wants.values()].sort((a, b) => a.priority - b.priority);
    const { count, bytes } = this.input.budget.digests;
    const wantDigest: RelPath[] = [];
    let digestBytes = 0;
    for (const want of ranked) {
      if (
        wantDigest.length >= count ||
        (wantDigest.length > 0 && digestBytes + want.bytes > bytes)
      ) {
        this.deferred += 1;
        continue;
      }
      wantDigest.push(want.relPath);
      digestBytes += want.bytes;
    }
    return { steps, wantDigest, deferred: this.deferred };
  }
}

export function planAssetTick(input: AssetPlanInput): AssetPlan {
  if (input.manifest === null) return EMPTY_PLAN;
  const ledger = new Ledger(input);
  const records = new Map<AssetId, AssetRecord>(
    input.manifest.map((record) => [record.assetId, record]),
  );
  const { owners, contested } = foldOwners(input.settlements, input.disk);
  const { heldPaths, heldAssets } = planHolds(ledger, input, records);
  planUploads(ledger, input, heldPaths);
  noticeContested(ledger, contested);
  const index = {
    input,
    ledger,
    uploadOnly: input.mode === 'upload-only',
    manifest: input.manifest,
    records,
    owners,
    contested,
    heldPaths,
    heldAssets,
  };
  const { rows, excludedSettlements } = classifyRows(index);
  const tick: Tick = { ...index, mayLeave: foldsThatMayLeave(rows) };
  const candidates = uploadCandidates(tick);
  const pairing = pairVanished(tick, rows, candidates);
  const parked = parkRenameCycles(tick, rows, pairing.pairs);
  const { pending: rowPending, forgottenOnMint } = planRows(tick, rows, pairing, parked);
  const pending = rowPending.concat(manifestMaterializations(tick, excludedSettlements));
  const adoptedVariants = planMaterializations(tick, pending, candidates);
  planCreates(tick, rows, candidates, {
    claimed: pairing.claimed,
    adoptedVariants,
    forgottenOnMint,
  });
  return ledger.finish();
}

function planHolds(
  ledger: Ledger,
  input: AssetPlanInput,
  records: ReadonlyMap<AssetId, AssetRecord>,
): {
  readonly heldPaths: ReadonlyMap<PathFold, AssetHold>;
  readonly heldAssets: ReadonlyMap<AssetId, AssetHold>;
} {
  const contentFolds = new Set<PathFold>(
    input.settlements
      .filter((settlement) => hasContent(settlement.sha256))
      .map((settlement) => settlement.relPathFold),
  );
  const guardsNoContent = (hold: AssetHold): boolean =>
    hold.reason === 'empty-file' &&
    hold.subject.kind === 'path' &&
    !contentFolds.has(hold.subject.fold);
  const heldPaths = new Map<PathFold, AssetHold>();
  const heldAssets = new Map<AssetId, AssetHold>();
  for (const hold of input.holds) {
    if (!fingerprintHolds(hold, input, records) || guardsNoContent(hold)) {
      const refit = tooLargeOnCurrentStat(hold, input);
      if (refit === null) {
        ledger.add('bookkeeping', { kind: 'release-hold', subject: hold.subject });
      } else {
        ledger.add('bookkeeping', { kind: 'open-hold', hold: refit });
        heldPaths.set(refit.subject.fold, refit);
      }
      continue;
    }
    if (hold.subject.kind === 'path') {
      heldPaths.set(hold.subject.fold, hold);
      const observation = presentAt(input, hold.subject.fold);
      if (hold.fingerprint.kind === 'bytes' && observation?.digest.kind === 'unread') {
        ledger.want(4, observation);
      }
    } else {
      heldAssets.set(hold.subject.assetId, hold);
    }
  }
  return { heldPaths, heldAssets };
}

function noticeContested(
  ledger: Ledger,
  contested: ReadonlyMap<PathFold, PresentObservation>,
): void {
  for (const present of contested.values()) {
    if (present.digest.kind === 'unread') ledger.want(1, present);
    else ledger.notice('asset-path-contested', null, present.relPath, null);
  }
}

function classifyRows(tick: Omit<Tick, 'mayLeave'>): {
  readonly rows: readonly Row[];
  readonly excludedSettlements: ReadonlySet<AssetId>;
} {
  const { input, ledger, uploadOnly, records, owners, contested, heldAssets } = tick;
  const rows: Row[] = [];
  const excludedSettlements = new Set<AssetId>();
  for (const settlement of [...input.settlements].sort(byAssetId)) {
    if (isBusy(input, settlement)) continue;
    const aliasOf = input.settledAliases.get(settlement.assetId);
    if (aliasOf !== undefined) {
      ledger.add('bookkeeping', { kind: 'forget', assetId: settlement.assetId });
      const record = records.get(settlement.assetId);
      if (record !== undefined && !heldAssets.has(record.assetId)) {
        ledger.add('bookkeeping', {
          kind: 'open-hold',
          hold: {
            subject: { kind: 'asset', assetId: record.assetId },
            relPath: record.path,
            reason: 'name-clash',
            fingerprint: { kind: 'clash', path: record.path, clashesWith: aliasOf },
            firstSeenMs: input.now,
          },
        });
      }
      continue;
    }
    if (
      !uploadOnly &&
      !records.has(settlement.assetId) &&
      input.cloudDocuments.has(settlement.relPathFold)
    )
      continue;
    if (input.disk.get(settlement.relPathFold)?.state.kind === 'excluded') {
      excludedSettlements.add(settlement.assetId);
      continue;
    }
    if (contested.has(settlement.relPathFold)) {
      if (!records.has(settlement.assetId)) {
        ledger.add('bookkeeping', { kind: 'forget', assetId: settlement.assetId });
      }
      continue;
    }
    const owner = owners.get(settlement.relPathFold);
    const displaced = owner !== undefined && owner.assetId !== settlement.assetId;
    rows.push({
      settlement,
      local: displaced
        ? classifyDisplaced(settlement, input.pairWindowMs)
        : classifyLocal(settlement, input.disk.get(settlement.relPathFold)),
      cloud: classifyCloud(settlement, records.get(settlement.assetId)),
    });
  }
  return { rows, excludedSettlements };
}

function foldsThatMayLeave(rows: readonly Row[]): ReadonlySet<PathFold> {
  return new Set<PathFold>(
    rows
      .filter(({ cloud }) => cloud.kind === 'deleted' || cloud.moved)
      .map(({ settlement }) => settlement.relPathFold),
  );
}

function uploadCandidates({ input, uploadOnly, manifest }: Tick): PresentObservation[] {
  const recordFolds = new Set<PathFold>(manifest.map((record) => pathFold(record.path)));
  const settledFolds = new Set<PathFold>(
    input.settlements.map((settlement) => settlement.relPathFold),
  );
  const busyInodes = new Set<FileId>();
  for (const settlement of input.settlements) {
    if (isBusy(input, settlement) && settlement.hints !== null)
      busyInodes.add(settlement.hints.ino);
  }
  const candidates: PresentObservation[] = [];
  for (const observation of [...input.disk.values()].sort(byFold)) {
    const present = asPresent(observation);
    if (present === null) continue;
    const { fold } = present;
    if (
      settledFolds.has(fold) ||
      input.drainMarked.has(fold) ||
      (!uploadOnly && recordFolds.has(fold)) ||
      input.busy.folds.has(fold) ||
      busyInodes.has(present.hints.ino)
    ) {
      continue;
    }
    candidates.push(present);
  }
  return candidates;
}

function pairVanished(
  { input, ledger, uploadOnly }: Tick,
  rows: readonly Row[],
  candidates: readonly PresentObservation[],
): Pairing {
  const siblingFolds = new Set<PathFold>(
    input.divergences.map((divergence) => pathFold(divergence.siblingRelPath)),
  );
  const pairable = candidates.filter((candidate) => !siblingFolds.has(candidate.fold));
  const vanished = uploadOnly
    ? []
    : rows.filter(
        (row) => row.local.kind === 'vanished' || row.local.kind === 'unconfirmed-absent',
      );
  const pairs = new Map<AssetId, PresentObservation>();
  const claimed = new Set<PathFold>();
  for (const row of vanished) {
    if (row.local.kind !== 'vanished') continue;
    const { hints } = row.local;
    const match = pairable.find(
      (candidate) => !claimed.has(candidate.fold) && movedOnInode(row, hints, candidate),
    );
    if (match !== undefined) {
      pairs.set(row.settlement.assetId, match);
      claimed.add(match.fold);
    }
  }
  const unpairedWithContent = (row: Row): boolean =>
    !pairs.has(row.settlement.assetId) && hasContent(row.settlement.sha256);
  for (const row of vanished) {
    if (!unpairedWithContent(row)) continue;
    const match = pairable.find(
      (candidate) =>
        !claimed.has(candidate.fold) &&
        candidate.digest.kind === 'known' &&
        candidate.digest.sha256 === row.settlement.sha256,
    );
    if (match !== undefined) {
      pairs.set(row.settlement.assetId, match);
      claimed.add(match.fold);
    }
  }
  if (vanished.some(unpairedWithContent)) {
    for (const candidate of pairable) {
      if (!claimed.has(candidate.fold) && candidate.digest.kind === 'unread') {
        ledger.want(1, candidate);
      }
    }
  }
  return { pairs, claimed };
}

function parkRenameCycles(
  { ledger, uploadOnly }: Tick,
  rows: readonly Row[],
  pairs: ReadonlyMap<AssetId, PresentObservation>,
): ReadonlySet<AssetId> {
  const movers = new Map<PathFold, Mover>();
  for (const row of uploadOnly ? [] : rows) {
    const { settlement, local, cloud } = row;
    if (cloud.kind === 'deleted' || !cloud.moved || pairs.has(settlement.assetId)) continue;
    if (!isMovable(local)) continue;
    movers.set(settlement.relPathFold, {
      row,
      record: cloud.record,
      target: pathFold(cloud.record.path),
    });
  }
  const parked = new Set<AssetId>();
  for (const { breaker, taker } of renameCycleBreaks(movers)) {
    const { settlement } = breaker.row;
    ledger.add('park', {
      kind: 'park-local',
      settlement,
      record: breaker.record,
      from: settlement.relPath,
      to: parkingPath(settlement.relPath, settlement.assetId),
    });
    ledger.parkedFolds.set(settlement.relPathFold, taker);
    parked.add(settlement.assetId);
  }
  return parked;
}

function planRows(
  tick: Tick,
  rows: readonly Row[],
  { pairs, claimed }: Pairing,
  parked: ReadonlySet<AssetId>,
): RowOutcomes {
  const { input, ledger, uploadOnly, heldPaths, heldAssets } = tick;
  const divergedIds = new Set<AssetId>(input.divergences.map((divergence) => divergence.assetId));
  const outcomes: RowOutcomes = { pending: [], forgottenOnMint: new Map() };
  for (const row of rows) {
    const { settlement, local, cloud } = row;
    if (uploadOnly) {
      const held = heldAssets.has(settlement.assetId) || heldPaths.has(settlement.relPathFold);
      planStagedRow(ledger, row, held);
      continue;
    }
    if (parked.has(settlement.assetId)) continue;
    if (cloud.kind !== 'deleted' && isRefusedInbound(cloud.record, input.hostNames)) continue;
    const paired = pairs.get(settlement.assetId);
    if (paired !== undefined) {
      if (cloud.kind === 'deleted') {
        outcomes.forgottenOnMint.set(paired.fold, settlement.assetId);
        claimed.delete(paired.fold);
      } else {
        planPairedRow(tick, row, cloud, paired, claimed);
      }
      continue;
    }

    if (local.kind === 'unobserved' || local.kind === 'busy') continue;

    if (local.kind === 'unconfirmed-absent' || local.kind === 'vanished') {
      const materialize = planAbsentRow(tick, row, local, divergedIds.has(settlement.assetId));
      if (materialize !== null) outcomes.pending.push(materialize);
      continue;
    }

    if (local.kind === 'foreign') {
      if (cloud.kind === 'deleted') {
        ledger.add('bookkeeping', { kind: 'forget', assetId: settlement.assetId });
      } else {
        outcomes.pending.push({ record: cloud.record, cause: 'new', settlement });
      }
      continue;
    }

    if (cloud.kind !== 'deleted' && cloud.moved) {
      planMoveLocal(
        tick,
        row,
        cloud.record,
        { relPath: settlement.relPath, fold: settlement.relPathFold },
        local,
      );
      continue;
    }

    planContent(tick, row, local, null);
  }
  return outcomes;
}

function planPairedRow(
  tick: Tick,
  row: Row,
  cloud: SettledCloud,
  paired: PresentObservation,
  claimed: Set<PathFold>,
): void {
  const { ledger } = tick;
  const { settlement, local } = row;
  const { record } = cloud;
  const localAtPair = classifyAgainst(settlement, paired);
  if (
    paired.fold === pathFold(record.path) ||
    (cloud.moved && cloudEquivalent(paired.relPath, record.path))
  ) {
    ledger.add('rename', {
      kind: 'settle',
      row: pathOnly(settlement, paired.relPath, record),
      cause: 'moved',
    });
    planContent(tick, row, localAtPair, paired.relPath);
  } else if (
    local.kind === 'unconfirmed-absent' ||
    cloud.moved ||
    parkedOriginOf(paired.relPath, settlement.assetId) !== null
  ) {
    if (planMoveLocal(tick, row, record, paired, localAtPair) === 'own') {
      claimed.delete(paired.fold);
    }
  } else {
    if (!renameRejected(tick, settlement.assetId, paired.relPath)) {
      releaseRenameHold(tick, settlement.assetId);
      ledger.add('rename', { kind: 'rename-remote', settlement, record, to: paired.relPath });
    }
    planContent(tick, row, localAtPair, paired.relPath);
  }
}

function releaseRenameHold({ ledger, heldAssets }: Tick, assetId: AssetId): void {
  if (heldAssets.get(assetId)?.fingerprint.kind !== 'rename') return;
  ledger.add('bookkeeping', { kind: 'release-hold', subject: { kind: 'asset', assetId } });
}

function renameRejected({ heldAssets }: Tick, assetId: AssetId, to: RelPath): boolean {
  const hold = heldAssets.get(assetId);
  return hold?.fingerprint.kind === 'rename' && hold.relPath === to;
}

function planAbsentRow(
  { input, ledger, heldAssets }: Tick,
  { settlement, cloud }: Row,
  local: AbsentLocal,
  diverged: boolean,
): PendingMaterialize | null {
  const settledLongEnough =
    local.kind === 'unconfirmed-absent' || local.absentForMs >= input.pairWindowMs;
  if (cloud.kind === 'deleted') {
    if (settledLongEnough) {
      ledger.add('bookkeeping', { kind: 'forget', assetId: settlement.assetId });
    }
    return null;
  }
  const { record } = cloud;
  if (local.kind === 'unconfirmed-absent' || diverged) {
    return { record, cause: 'new', settlement };
  }
  if (!settledLongEnough) return null;
  if (cloud.kind === 'same' && !cloud.moved) {
    if (heldAssets.get(settlement.assetId)?.reason !== 'cloud-rejected') {
      ledger.add('delete', { kind: 'tombstone-remote', settlement, record });
    }
    return null;
  }
  return {
    record,
    cause: 'restore',
    deletedNames: {
      relPath: settlement.relPath,
      cloudPath: settlement.cloudPath,
      cloudSpellingUnknown: settlement.cloudSpellingUnknown,
    },
    settlement,
  };
}

function planContent(tick: Tick, row: Row, local: LocalState, at: RelPath | null): void {
  const { input, ledger, heldPaths, heldAssets } = tick;
  const { settlement, cloud } = row;
  const relPath = at ?? settlement.relPath;
  const fold = pathFold(relPath);
  switch (local.kind) {
    case 'clean': {
      if (cloud.kind === 'same') {
        const versionChanged =
          cloud.record.etag !== undefined && cloud.record.etag !== settledEtag(settlement);
        if ((local.rehint || versionChanged) && at === null) {
          ledger.add('bookkeeping', {
            kind: 'settle',
            row: settleRow(
              cloud.record,
              settlement.relPath,
              local.hints,
              settlement,
              settlement.sha256,
            ),
            cause: settlement.hints === null ? 'confirm' : 'rehint',
          });
        }
      } else if (cloud.kind === 'replaced') {
        if (ledger.withinDownloadBudget(cloud.record.byteLength ?? 0)) {
          ledger.add('redownload', {
            kind: 'redownload',
            settlement,
            record: cloud.record,
            at: relPath,
          });
        }
      } else if (at === null) {
        const step = ledger.add('delete', { kind: 'trash-local', settlement });
        ledger.trashByFold.set(fold, step);
        ledger.leavingFolds.add(fold);
      }
      return;
    }
    case 'edited': {
      const uploadable =
        !heldOnBytes(heldPaths.get(fold), local.sha256) && uploadsAllowed(input, fold);
      if (cloud.kind === 'same') {
        const rejected = heldAssets.get(settlement.assetId)?.reason === 'cloud-rejected';
        if (uploadable && !rejected && ledger.withinUploadBudget(0)) {
          ledger.add('upload', {
            kind: 'replace',
            settlement,
            record: cloud.record,
            at: relPath,
            sha256: local.sha256,
            byteLength: local.hints.size,
            hints: local.hints,
            ifMatch: cloud.record.etag ?? settledEtag(settlement),
          });
        }
      } else if (cloud.kind === 'replaced') {
        if (local.sha256 === cloud.record.sha256) {
          ledger.add('bookkeeping', {
            kind: 'settle',
            row: settleRow(cloud.record, relPath, local.hints, settlement, local.sha256),
            cause: 'adopt',
          });
        } else if (ledger.withinDownloadBudget(cloud.record.byteLength ?? 0)) {
          ledger.add('redownload', {
            kind: 'diverge',
            settlement,
            record: cloud.record,
            at: relPath,
            localSha256: local.sha256,
            siblingRelPath: siblingOf(input, originOf(relPath, settlement)),
            cause: 'download',
          });
        }
      } else if (uploadable && ledger.withinUploadBudget(0)) {
        ledger.add('bookkeeping', { kind: 'forget', assetId: settlement.assetId });
        ledger.add('upload', {
          kind: 'mint',
          relPath,
          name: originOf(relPath, settlement),
          sha256: local.sha256,
          byteLength: local.hints.size,
          hints: local.hints,
          supersedes: settlement.assetId,
        });
      }
      return;
    }
    case 'edited-unsendable': {
      if (cloud.kind === 'replaced') {
        if (ledger.withinDownloadBudget(cloud.record.byteLength ?? 0)) {
          ledger.add('redownload', {
            kind: 'diverge',
            settlement,
            record: cloud.record,
            at: relPath,
            localSha256: null,
            siblingRelPath: siblingOf(input, originOf(relPath, settlement)),
            cause: 'download',
          });
        }
        return;
      }
      holdUnsendable(ledger, heldPaths, relPath, fold, local.hints, local.reason);
      return;
    }
    case 'unknown':
      ledger.want(3, local.observation);
      return;
    default:
      return;
  }
}

function planMoveLocal(
  tick: Tick,
  row: Row,
  record: AssetRecord,
  from: { readonly relPath: RelPath; readonly fold: PathFold },
  local: LocalState,
): Occupancy['kind'] {
  const { input, ledger } = tick;
  const { settlement } = row;
  const target = respelledInPlace(input, from, record)
    ? ({ kind: 'free' } as const)
    : occupancyAt(tick, pathFold(record.path), record, 'rename');
  switch (target.kind) {
    case 'free':
      ledger.add('rename', {
        kind: 'move-local',
        settlement,
        record,
        from: from.relPath,
        to: record.path,
      });
      ledger.leavingFolds.add(from.fold);
      planContent(tick, row, local, record.path);
      break;
    case 'own':
      ledger.add('rename', {
        kind: 'settle',
        row: settleRow(
          record,
          target.observation.relPath,
          target.observation.hints,
          settlement,
          target.sha256,
        ),
        cause: 'moved',
      });
      break;
    case 'unread':
      ledger.want(2, target.observation);
      break;
    case 'foreign':
    case 'settled-other':
      ledger.notice('asset-rename-target-occupied', record.assetId, record.path, from.relPath);
      break;
    case 'leaving':
    case 'busy':
    case 'unobserved':
    case 'variant':
      break;
    default:
      assertNeverOccupancy(target);
  }
  return target.kind;
}

function respelledInPlace(
  input: AssetPlanInput,
  from: { readonly relPath: RelPath; readonly fold: PathFold },
  record: AssetRecord,
): boolean {
  if (!isLeafFullCaseVariant(from.relPath, record.path)) return false;
  const source = presentAt(input, from.fold);
  const target = presentAt(input, pathFold(record.path));
  return source !== null && target !== null && source.hints.ino === target.hints.ino;
}

function occupancyAt(
  { input, ledger, owners, contested, mayLeave }: Tick,
  fold: PathFold,
  record: AssetRecord,
  mode: OccupancyMode,
): Occupancy {
  if (input.busy.folds.has(fold) || contested.has(fold)) return { kind: 'busy' };
  if (ledger.parkedFolds.get(fold) === record.assetId) return { kind: 'free' };
  const observation = input.disk.get(fold);
  if (observation === undefined) return { kind: 'unobserved' };
  if (observation.state.kind === 'excluded') {
    return mode === 'materialize' && observation.state.free ? { kind: 'free' } : { kind: 'busy' };
  }
  if (observation.state.kind === 'absent') return { kind: 'free' };
  const present = asPresent(observation);
  if (present === null) return { kind: 'busy' };
  const occupantSettlement = owners.get(fold);
  if (occupantSettlement !== undefined && occupantSettlement.assetId !== record.assetId) {
    if (mode === 'materialize') {
      return ledger.leavingFolds.has(fold) ? { kind: 'free' } : { kind: 'settled-other' };
    }
    return mayLeave.has(fold) ? { kind: 'leaving' } : { kind: 'settled-other' };
  }
  const spelling = mode === 'materialize' ? input.diskSpellings.get(fold) : undefined;
  if (spelling !== undefined) {
    const spellingOwner = owners.get(pathFold(spelling));
    return spellingOwner !== undefined && spellingOwner.assetId !== record.assetId
      ? { kind: 'variant', spelling }
      : variantOccupancy(present, record, spelling);
  }
  switch (present.digest.kind) {
    case 'known':
      return present.digest.sha256 === record.sha256
        ? { kind: 'own', observation: present, sha256: present.digest.sha256 }
        : { kind: 'foreign', observation: present, sha256: present.digest.sha256 };
    case 'oversize':
      return { kind: 'foreign', observation: present, sha256: null };
    case 'unread':
      return { kind: 'unread', observation: present };
  }
}

function manifestMaterializations(
  tick: Tick,
  excludedSettlements: ReadonlySet<AssetId>,
): PendingMaterialize[] {
  const { input, ledger, uploadOnly, manifest, heldAssets } = tick;
  const settledIds = new Set<AssetId>(input.settlements.map((settlement) => settlement.assetId));
  const pending: PendingMaterialize[] = [];
  for (const record of uploadOnly ? [] : [...manifest].sort(byAssetId)) {
    if (input.busy.assetIds.has(record.assetId)) continue;
    if (settledIds.has(record.assetId)) {
      if (!excludedSettlements.has(record.assetId)) continue;
      if (occupancyAt(tick, pathFold(record.path), record, 'materialize').kind !== 'free') continue;
    }
    if (isRefusedInbound(record, input.hostNames)) continue;
    if (input.docClaimed.has(pathFold(record.path))) {
      ledger.notice('asset-path-held-by-document', record.assetId, record.path, null);
      continue;
    }
    if (heldAssets.has(record.assetId)) continue;
    pending.push({ record, cause: 'new', settlement: null });
  }
  return pending;
}

function planMaterializations(
  tick: Tick,
  pending: readonly PendingMaterialize[],
  candidates: readonly PresentObservation[],
): ReadonlySet<PathFold> {
  const { input, ledger } = tick;
  const adoptedVariants = new Set<PathFold>();
  for (const { record, settlement, ...context } of pending) {
    const fold = pathFold(record.path);
    const target = occupancyAt(tick, fold, record, 'materialize');
    if (target.kind === 'own' && target.observation.fold !== fold) {
      adoptedVariants.add(target.observation.fold);
    }
    switch (target.kind) {
      case 'free': {
        const trash = ledger.trashByFold.get(fold);
        if (trash !== undefined) trash.phase = 'free';
        if (ledger.withinDownloadBudget(record.byteLength ?? 0)) {
          ledger.add('materialize', { kind: 'materialize', record, occupant: null, ...context });
        }
        break;
      }
      case 'own':
        ledger.add('bookkeeping', {
          kind: 'settle',
          row: settleRow(
            record,
            target.observation.relPath,
            target.observation.hints,
            settlement,
            target.sha256,
          ),
          cause: 'adopt',
        });
        break;
      case 'foreign':
        if (ledger.withinDownloadBudget(record.byteLength ?? 0)) {
          ledger.add('materialize', {
            kind: 'materialize',
            record,
            occupant: {
              relPath: target.observation.relPath,
              sha256: target.sha256,
              hints: target.observation.hints,
              siblingRelPath: siblingOf(input, target.observation.relPath),
            },
            ...context,
          });
        }
        break;
      case 'unread':
        ledger.want(2, target.observation);
        break;
      case 'variant':
        holdVariantClash(tick, record, target.spelling, candidates);
        break;
      case 'busy':
      case 'unobserved':
      case 'settled-other':
      case 'leaving':
        break;
      default:
        assertNeverOccupancy(target);
    }
  }
  return adoptedVariants;
}

function holdVariantClash(
  { input, ledger, heldPaths }: Tick,
  record: AssetRecord,
  spelling: RelPath,
  candidates: readonly PresentObservation[],
): void {
  const variantFold = pathFold(spelling);
  const listedThere =
    heldPaths.has(variantFold) ||
    candidates.some((candidate) => candidate.fold === variantFold) ||
    input.uploadViews.some(({ row }) => row.relPathFold === variantFold);
  if (listedThere) return;
  ledger.add('bookkeeping', {
    kind: 'open-hold',
    hold: {
      subject: { kind: 'asset', assetId: record.assetId },
      relPath: record.path,
      reason: 'name-clash',
      fingerprint: { kind: 'clash', path: record.path, clashesWith: spelling },
      firstSeenMs: input.now,
    },
  });
}

function planCreates(
  tick: Tick,
  rows: readonly Row[],
  candidates: readonly PresentObservation[],
  {
    claimed,
    adoptedVariants,
    forgottenOnMint,
  }: {
    readonly claimed: ReadonlySet<PathFold>;
    readonly adoptedVariants: ReadonlySet<PathFold>;
    readonly forgottenOnMint: ReadonlyMap<PathFold, AssetId>;
  },
): void {
  const { input, ledger, heldPaths } = tick;
  const parkOrigins = new Map<PathFold, RelPath>(
    input.settlements.map((settlement) => [
      pathFold(parkingPath(settlement.relPath, settlement.assetId)),
      settlement.relPath,
    ]),
  );
  const spellingTwins = rowsOnDiskByInode(rows);
  for (const candidate of createOrder(candidates, input)) {
    const first = input.uploadFirst.has(candidate.fold);
    if (claimed.has(candidate.fold) || adoptedVariants.has(candidate.fold)) continue;
    const twin = sameFileUnderAnotherSpelling(candidate, spellingTwins);
    if (twin !== null) {
      planCaseRename(tick, twin, candidate);
      continue;
    }
    if (heldPaths.has(candidate.fold)) continue;
    const verdict = sendability(candidate);
    if (verdict.kind === 'hold') {
      holdUnsendable(
        ledger,
        heldPaths,
        candidate.relPath,
        candidate.fold,
        candidate.hints,
        verdict.reason,
      );
      continue;
    }
    if (verdict.kind === 'read') {
      ledger.want(4, candidate);
      continue;
    }
    if (input.listedUploads.get(candidate.fold) === 'uploading') continue;
    if (!uploadsAllowed(input, candidate.fold)) continue;
    if (!ledger.withinUploadBudget(0, first)) continue;
    const superseded = forgottenOnMint.get(candidate.fold);
    if (superseded !== undefined) {
      ledger.add('bookkeeping', { kind: 'forget', assetId: superseded });
    }
    ledger.add(
      'upload',
      {
        kind: 'mint',
        relPath: candidate.relPath,
        name: parkOrigins.get(candidate.fold) ?? candidate.relPath,
        sha256: verdict.sha256,
        byteLength: candidate.hints.size,
        hints: candidate.hints,
        supersedes: superseded ?? null,
      },
      first,
    );
  }
}

function planCaseRename(tick: Tick, twin: Row, candidate: PresentObservation): void {
  const { input, ledger, uploadOnly } = tick;
  const { settlement, cloud } = twin;
  if (uploadOnly || cloud.kind === 'deleted' || cloud.moved) return;
  if (input.caseRenames.get(candidate.fold) !== settlement.assetId) return;
  if (candidate.fold === pathFold(cloud.record.path)) {
    ledger.add('rename', {
      kind: 'settle',
      row: pathOnly(settlement, candidate.relPath, cloud.record),
      cause: 'moved',
    });
    return;
  }
  if (renameRejected(tick, settlement.assetId, candidate.relPath)) return;
  releaseRenameHold(tick, settlement.assetId);
  ledger.add('rename', {
    kind: 'rename-remote',
    settlement,
    record: cloud.record,
    to: candidate.relPath,
  });
}

function settleRow(
  record: AssetRecord,
  relPath: RelPath,
  hints: StatHints,
  prior: AssetSettlement | null,
  sha256: Sha256Hex,
): AssetSettlement {
  return {
    assetId: record.assetId,
    relPath,
    relPathFold: pathFold(relPath),
    sha256,
    byteLength: record.byteLength ?? hints.size,
    hints,
    seq: prior?.seq ?? 0,
    etag: record.etag ?? (prior?.sha256 === sha256 ? prior.etag : undefined),
    ...cloudSpelledAs(relPath, record.path),
  };
}

function pathOnly(
  { cloudPath: _prior, cloudSpellingUnknown: _unknown, ...settlement }: AssetSettlement,
  relPath: RelPath,
  record: AssetRecord,
): AssetSettlement {
  return {
    ...settlement,
    relPath,
    relPathFold: pathFold(relPath),
    ...cloudSpelledAs(relPath, record.path),
  };
}

function siblingOf(input: AssetPlanInput, relPath: RelPath): RelPath {
  return conflictSiblingName(relPath, new Date(input.now), input.actor);
}

function originOf(relPath: RelPath, settlement: AssetSettlement): RelPath {
  return parkedOriginOf(relPath, settlement.assetId) ?? relPath;
}

function isBusy(input: AssetPlanInput, settlement: AssetSettlement): boolean {
  return (
    input.busy.assetIds.has(settlement.assetId) || input.busy.folds.has(settlement.relPathFold)
  );
}

function planStagedRow(ledger: Ledger, { settlement, local, cloud }: Row, held: boolean): void {
  switch (local.kind) {
    case 'vanished':
      if (local.absentForMs >= ledger.input.pairWindowMs) {
        ledger.add('bookkeeping', { kind: 'forget', assetId: settlement.assetId });
      }
      return;
    case 'unconfirmed-absent':
      ledger.add('bookkeeping', { kind: 'forget', assetId: settlement.assetId });
      return;
    case 'clean':
      if (local.rehint) {
        ledger.add('bookkeeping', {
          kind: 'settle',
          row: {
            ...settlement,
            byteLength:
              cloud.kind === 'deleted'
                ? settlement.byteLength
                : (cloud.record.byteLength ?? local.hints.size),
            hints: local.hints,
          },
          cause: settlement.hints === null ? 'confirm' : 'rehint',
        });
        return;
      }
      if (!held && !ledger.input.linkedFolds.has(settlement.relPathFold)) {
        ledger.add('delete', { kind: 'drain', settlement, hints: local.hints });
      }
      return;
    case 'unknown':
      ledger.want(3, local.observation);
      return;
    default:
      return;
  }
}

function createOrder<T extends { readonly fold: PathFold }>(
  items: readonly T[],
  input: AssetPlanInput,
): T[] {
  const rank = (item: T) =>
    (input.uploadFirst.has(item.fold) ? 0 : 2) + (input.linkedFolds.has(item.fold) ? 0 : 1);
  return [...items].sort((a, b) => rank(a) - rank(b));
}

function byAssetId(a: { readonly assetId: AssetId }, b: { readonly assetId: AssetId }): number {
  return a.assetId < b.assetId ? -1 : a.assetId > b.assetId ? 1 : 0;
}

function isMovable(local: LocalState): boolean {
  switch (local.kind) {
    case 'clean':
    case 'edited':
    case 'edited-unsendable':
    case 'unknown':
      return true;
    default:
      return false;
  }
}

function renameCycleBreaks(movers: ReadonlyMap<PathFold, Mover>): CycleBreak[] {
  const breaks: CycleBreak[] = [];
  const visited = new Set<PathFold>();
  for (const start of movers.keys()) {
    if (visited.has(start)) continue;
    const path: PathFold[] = [];
    let fold: PathFold | undefined = start;
    while (fold !== undefined && !visited.has(fold)) {
      visited.add(fold);
      path.push(fold);
      fold = movers.get(fold)?.target;
    }
    const entry = fold === undefined ? -1 : path.indexOf(fold);
    if (entry < 0) continue;
    const cycle = path.slice(entry).map((member) => movers.get(member) as Mover);
    const breaker = cycle.toSorted((a, b) => byAssetId(a.row.settlement, b.row.settlement))[0];
    const taker = cycle.find((member) => member.target === breaker.row.settlement.relPathFold);
    if (taker === undefined) continue;
    breaks.push({ breaker, taker: taker.row.settlement.assetId });
  }
  return breaks;
}

function byFold(a: AssetObservation, b: AssetObservation): number {
  return a.fold < b.fold ? -1 : a.fold > b.fold ? 1 : 0;
}

function asPresent(observation: AssetObservation): PresentObservation | null {
  const { state } = observation;
  if (state.kind !== 'present') return null;
  return {
    relPath: observation.relPath,
    fold: observation.fold,
    hints: state.hints,
    digest: state.digest,
  };
}

function presentAt(input: AssetPlanInput, fold: PathFold): PresentObservation | null {
  const observation = input.disk.get(fold);
  return observation === undefined ? null : asPresent(observation);
}

function uploadsAllowed(input: AssetPlanInput, fold: PathFold): boolean {
  const { leg } = input.uploads;
  if (leg.kind === 'closed' && input.now < leg.untilMs) return false;
  return pathOpen(input, fold);
}

function pathOpen(input: AssetPlanInput, fold: PathFold): boolean {
  const backoff = input.uploads.pathBackoffUntilMs.get(fold);
  return backoff === undefined || input.now >= backoff;
}

type UploadLocal = 'same' | 'changed' | 'wait' | 'excluded';

function uploadLocal(view: UploadView, observation: AssetObservation | undefined): UploadLocal {
  if (observation === undefined) return 'wait';
  const { state } = observation;
  switch (state.kind) {
    case 'excluded':
      return 'excluded';
    case 'settling':
      return 'wait';
    case 'absent':
    case 'symlink':
      return 'changed';
    case 'present':
      return sameStatHints(view.row.hints, state.hints) && view.knowledge.kind !== 'changed'
        ? 'same'
        : 'changed';
  }
}

function createsFirst(input: AssetPlanInput, view: UploadView): boolean {
  return view.row.server === null && input.uploadFirst.has(view.row.relPathFold);
}

function createsLinked(input: AssetPlanInput, view: UploadView): boolean {
  return view.row.server === null && input.linkedFolds.has(view.row.relPathFold);
}

function remainingBytes(view: UploadView): number {
  const { row, knowledge } = view;
  if (knowledge.kind !== 'open' || row.server === null) return row.hints.size;
  return Math.max(0, row.hints.size - knowledge.received.size * row.server.partSize);
}

interface PartQueue {
  readonly upload: AssetUploadRow;
  readonly server: UploadServerPlan;
  readonly sending: number;
  readonly missing: readonly number[];
}

function heldFromAnotherAccount(
  ledger: Ledger,
  input: AssetPlanInput,
  heldPaths: ReadonlyMap<PathFold, AssetHold>,
  upload: AssetUploadRow,
): boolean {
  const held = heldPaths.get(upload.relPathFold)?.reason === 'not-uploader';
  if (!startedByAnother(upload, input.principal)) return held;
  if (!held) {
    ledger.add('bookkeeping', {
      kind: 'open-hold',
      hold: {
        subject: { kind: 'path', fold: upload.relPathFold },
        relPath: upload.relPath,
        reason: 'not-uploader',
        fingerprint: { kind: 'uploader' },
        firstSeenMs: input.now,
      },
    });
  }
  return true;
}

function planUploads(
  ledger: Ledger,
  input: AssetPlanInput,
  heldPaths: ReadonlyMap<PathFold, AssetHold>,
): void {
  const queues: PartQueue[] = [];
  const views = [...input.uploadViews].sort(
    (a, b) =>
      Number(createsFirst(input, b)) - Number(createsFirst(input, a)) ||
      Number(createsLinked(input, b)) - Number(createsLinked(input, a)) ||
      remainingBytes(a) - remainingBytes(b) ||
      a.row.createdMs - b.row.createdMs,
  );
  for (const view of views) {
    const { row: upload } = view;
    if (view.busy) continue;
    const local = uploadLocal(view, input.disk.get(upload.relPathFold));
    if (local === 'excluded') {
      if (view.sending.size > 0 || !pathOpen(input, upload.relPathFold)) continue;
      ledger.add('upload', { kind: 'upload-exclude', upload });
      continue;
    }
    const { knowledge } = view;
    if (knowledge.kind === 'unverified') continue;
    if (heldPaths.get(upload.relPathFold)?.reason === 'lost-access') continue;
    if (heldFromAnotherAccount(ledger, input, heldPaths, upload)) continue;
    if (local === 'wait') continue;
    const { server } = upload;
    if (server !== null && knowledge.kind === 'ask') {
      if (pathOpen(input, upload.relPathFold))
        ledger.add('upload', { kind: 'upload-status', upload, server });
      continue;
    }
    if (local === 'changed' && knowledge.kind !== 'complete') {
      if (view.sending.size > 0) continue;
      if (server === null) ledger.add('upload', { kind: 'upload-drop', upload });
      else if (pathOpen(input, upload.relPathFold))
        ledger.add('upload', { kind: 'upload-discard', upload, server });
      continue;
    }
    if (server === null) {
      const first = createsFirst(input, view);
      if (uploadsAllowed(input, upload.relPathFold) && ledger.withinUploadBudget(0, first)) {
        ledger.add('upload', { kind: 'upload-create', upload }, first);
      }
      continue;
    }
    if (!pathOpen(input, upload.relPathFold)) continue;
    const missing =
      knowledge.kind === 'open'
        ? Array.from({ length: server.partCount }, (_, index) => index + 1).filter(
            (partNumber) => !knowledge.received.has(partNumber) && !view.sending.has(partNumber),
          )
        : [];
    if (missing.length === 0) {
      if (view.sending.size === 0)
        ledger.add('upload', { kind: 'upload-complete', upload, server });
      continue;
    }
    queues.push({ upload, server, sending: view.sending.size, missing });
  }
  for (let round = 0; round < input.maxPartsPerUpload; round++) {
    for (const queue of queues) {
      const partNumber = queue.missing[round];
      if (partNumber === undefined || queue.sending + round >= input.maxPartsPerUpload) continue;
      const range = uploadPartRange(
        {
          mode: queue.server.mode,
          size: queue.upload.hints.size,
          partSize: queue.server.partSize,
          partCount: queue.server.partCount,
        },
        partNumber,
      );
      if (range === undefined || !ledger.withinUploadBudget(range.end - range.start)) continue;
      ledger.add('upload', {
        kind: 'upload-part',
        upload: queue.upload,
        server: queue.server,
        range,
      });
    }
  }
}

type Unsendable = Extract<HoldReason, 'too-large' | 'empty-file'>;

type Sendability =
  | { readonly kind: 'send'; readonly sha256: Sha256Hex }
  | { readonly kind: 'read' }
  | { readonly kind: 'hold'; readonly reason: Unsendable };

function sendability({ digest }: PresentObservation): Sendability {
  if (digest.kind === 'oversize') return { kind: 'hold', reason: 'too-large' };
  return digest.kind === 'unread' ? { kind: 'read' } : { kind: 'send', sha256: digest.sha256 };
}

function heldOnBytes(hold: AssetHold | undefined, sha256: Sha256Hex): boolean {
  return hold?.fingerprint.kind === 'bytes' && hold.fingerprint.sha256 === sha256;
}

function holdUnsendable(
  ledger: Ledger,
  heldPaths: ReadonlyMap<PathFold, AssetHold>,
  relPath: RelPath,
  fold: PathFold,
  hints: StatHints,
  reason: Unsendable,
): void {
  if (heldPaths.get(fold)?.reason === reason) return;
  ledger.add('bookkeeping', {
    kind: 'open-hold',
    hold: {
      subject: { kind: 'path', fold },
      relPath,
      reason,
      fingerprint: { kind: 'stat', hints },
      firstSeenMs: ledger.input.now,
    },
  });
}

interface FoldOwnership {
  readonly owners: ReadonlyMap<PathFold, AssetSettlement>;
  readonly contested: ReadonlyMap<PathFold, PresentObservation>;
}

function foldOwners(
  settlements: readonly AssetSettlement[],
  disk: ReadonlyMap<PathFold, AssetObservation>,
): FoldOwnership {
  const grouped = new Map<PathFold, AssetSettlement[]>();
  for (const settlement of settlements) {
    const group = grouped.get(settlement.relPathFold);
    if (group === undefined) grouped.set(settlement.relPathFold, [settlement]);
    else group.push(settlement);
  }
  const unsettledInodes = new Set<FileId>();
  for (const observation of disk.values()) {
    const present = asPresent(observation);
    if (present !== null && !grouped.has(present.fold)) unsettledInodes.add(present.hints.ino);
  }
  const owners = new Map<PathFold, AssetSettlement>();
  const contested = new Map<PathFold, PresentObservation>();
  for (const [fold, group] of grouped) {
    const observation = disk.get(fold);
    const present = observation === undefined ? null : asPresent(observation);
    const single = group.length === 1 ? group[0] : undefined;
    if (present === null) {
      if (single !== undefined) owners.set(fold, single);
      continue;
    }
    const owner = single ?? holderOfFile(group, present, unsettledInodes);
    if (owner !== undefined) owners.set(fold, owner);
    else contested.set(fold, present);
  }
  return { owners, contested };
}

function holderOfFile(
  group: readonly AssetSettlement[],
  present: PresentObservation,
  unsettledInodes: ReadonlySet<FileId>,
): AssetSettlement | undefined {
  const { hints, digest } = present;
  const identified =
    group.find((settlement) => sameStatHints(settlement.hints, hints)) ??
    group.find((settlement) => settlement.hints?.ino === hints.ino) ??
    (digest.kind === 'known' && hasContent(digest.sha256)
      ? group.find((settlement) => settlement.sha256 === digest.sha256)
      : undefined);
  if (identified !== undefined) return identified;
  const stayed = group.filter(
    (settlement) => settlement.hints === null || !unsettledInodes.has(settlement.hints.ino),
  );
  return stayed.length === 1 ? stayed[0] : undefined;
}

function classifyDisplaced(settlement: AssetSettlement, pairWindowMs: number): LocalState {
  return settlement.hints === null
    ? { kind: 'unconfirmed-absent' }
    : { kind: 'vanished', absentForMs: pairWindowMs, hints: settlement.hints };
}

function classifyLocal(
  settlement: AssetSettlement,
  observation: AssetObservation | undefined,
): LocalState {
  if (observation === undefined) return { kind: 'unobserved' };
  const { state } = observation;
  switch (state.kind) {
    case 'excluded':
      return { kind: 'unobserved' };
    case 'settling':
    case 'symlink':
      return { kind: 'busy' };
    case 'absent':
      return settlement.hints === null
        ? { kind: 'unconfirmed-absent' }
        : { kind: 'vanished', absentForMs: state.absentForMs, hints: settlement.hints };
    case 'present': {
      const present = asPresent(observation);
      if (present === null) return { kind: 'unobserved' };
      if (settlement.hints !== null) return classifyAgainst(settlement, present);
      if (present.digest.kind === 'known' && present.digest.sha256 === settlement.sha256) {
        return { kind: 'clean', hints: present.hints, rehint: true };
      }
      if (present.digest.kind === 'unread') return { kind: 'unknown', observation: present };
      return { kind: 'foreign' };
    }
  }
}

function classifyAgainst(settlement: AssetSettlement, present: PresentObservation): LocalState {
  if (sameStatHints(settlement.hints, present.hints)) {
    return { kind: 'clean', hints: present.hints, rehint: false };
  }
  if (present.hints.size === 0 && hasContent(settlement.sha256)) {
    return { kind: 'edited-unsendable', hints: present.hints, reason: 'empty-file' };
  }
  const verdict = sendability(present);
  switch (verdict.kind) {
    case 'hold':
      return { kind: 'edited-unsendable', hints: present.hints, reason: verdict.reason };
    case 'read':
      return { kind: 'unknown', observation: present };
    case 'send':
      return verdict.sha256 === settlement.sha256
        ? { kind: 'clean', hints: present.hints, rehint: true }
        : { kind: 'edited', hints: present.hints, sha256: verdict.sha256 };
  }
}

export function cloudBytesSame(settlement: AssetSettlement, record: AssetRecord): boolean {
  if (record.sha256 !== null) return record.sha256 === settlement.sha256;
  if (record.etag !== undefined) return record.etag === settledEtag(settlement);
  return record.byteLength === undefined || record.byteLength === settlement.byteLength;
}

function classifyCloud(settlement: AssetSettlement, record: AssetRecord | undefined): CloudState {
  if (record === undefined) return { kind: 'deleted' };
  const moved = movedInCloud(settlement, record);
  return cloudBytesSame(settlement, record)
    ? { kind: 'same', record, moved }
    : { kind: 'replaced', record, moved };
}

function variantOccupancy(
  present: PresentObservation,
  record: AssetRecord,
  spelling: RelPath,
): Occupancy {
  if (present.digest.kind === 'unread') return { kind: 'unread', observation: present };
  if (present.digest.kind === 'known' && present.digest.sha256 === record.sha256) {
    return {
      kind: 'own',
      observation: { ...present, relPath: spelling, fold: pathFold(spelling) },
      sha256: present.digest.sha256,
    };
  }
  return { kind: 'variant', spelling };
}

function movedOnInode(row: Row, hints: StatHints, candidate: PresentObservation): boolean {
  if (candidate.hints.ino !== hints.ino) return false;
  return (
    sameStatHints(candidate.hints, hints) ||
    cloudEquivalent(candidate.relPath, row.settlement.relPath) ||
    (row.cloud.kind !== 'deleted' && cloudEquivalent(candidate.relPath, row.cloud.record.path))
  );
}

function rowsOnDiskByInode(rows: readonly Row[]): ReadonlyMap<FileId, readonly Row[]> {
  const byInode = new Map<FileId, Row[]>();
  for (const row of rows) {
    const { settlement, local } = row;
    if (
      settlement.hints === null ||
      local.kind === 'vanished' ||
      local.kind === 'unconfirmed-absent' ||
      local.kind === 'unobserved'
    ) {
      continue;
    }
    const sharing = byInode.get(settlement.hints.ino);
    if (sharing === undefined) byInode.set(settlement.hints.ino, [row]);
    else sharing.push(row);
  }
  return byInode;
}

function sameFileUnderAnotherSpelling(
  candidate: PresentObservation,
  rowsByInode: ReadonlyMap<FileId, readonly Row[]>,
): Row | null {
  for (const row of rowsByInode.get(candidate.hints.ino) ?? []) {
    if (isFullCaseVariant(row.settlement.relPath, candidate.relPath)) return row;
  }
  return null;
}

type PathHold = AssetHold & { readonly subject: Extract<HoldSubject, { kind: 'path' }> };

function tooLargeOnCurrentStat(hold: AssetHold, input: AssetPlanInput): PathHold | null {
  const { subject } = hold;
  if (subject.kind !== 'path' || hold.reason !== 'too-large') return null;
  const present = presentAt(input, subject.fold);
  if (present?.digest.kind !== 'oversize') return null;
  return {
    ...hold,
    subject,
    relPath: present.relPath,
    fingerprint: { kind: 'stat', hints: present.hints },
  };
}

function carriesLocalChange(assetId: AssetId, input: AssetPlanInput): boolean {
  const settlement = input.settlements.find((candidate) => candidate.assetId === assetId);
  if (settlement === undefined) return false;
  return classifyLocal(settlement, input.disk.get(settlement.relPathFold)).kind !== 'clean';
}

function backAtSyncedName(assetId: AssetId, input: AssetPlanInput): boolean {
  const settlement = input.settlements.find((candidate) => candidate.assetId === assetId);
  return (
    settlement !== undefined &&
    input.renameRecovered.has(assetId) &&
    input.disk.get(settlement.relPathFold)?.state.kind === 'present'
  );
}

function fingerprintHolds(
  hold: AssetHold,
  input: AssetPlanInput,
  records: ReadonlyMap<AssetId, AssetRecord>,
): boolean {
  const { fingerprint, subject } = hold;
  if (fingerprint.kind === 'spelling') {
    return subject.kind === 'path' && !input.disk.has(subject.fold);
  }
  if (subject.kind === 'path' && input.disk.get(subject.fold)?.state.kind === 'excluded') {
    return false;
  }
  if (subject.kind === 'asset') {
    const record = records.get(subject.assetId);
    if (record === undefined) return false;
    switch (fingerprint.kind) {
      case 'record':
        return (
          sameListedBytes(record, fingerprint) &&
          pathFold(record.path) === pathFold(fingerprint.path) &&
          (hold.reason !== 'cloud-rejected' || carriesLocalChange(subject.assetId, input))
        );
      case 'rename':
        return (
          sameListedBytes(record, fingerprint) &&
          pathFold(record.path) === pathFold(fingerprint.path) &&
          !backAtSyncedName(subject.assetId, input)
        );
      case 'name':
        return pathFold(record.path) === pathFold(fingerprint.path);
      case 'clash':
        return (
          pathFold(record.path) === pathFold(fingerprint.path) &&
          input.diskSpellings.get(pathFold(record.path)) === fingerprint.clashesWith
        );
      case 'bytes':
        return record.sha256 === fingerprint.sha256;
      case 'stat':
        return true;
      case 'uploader':
      case 'churn':
        return false;
    }
  }
  if (fingerprint.kind === 'uploader') {
    const view = input.uploadViews.find(({ row }) => row.relPathFold === subject.fold);
    return (
      view !== undefined &&
      (input.principal === null ||
        view.uploaderRefused ||
        startedByAnother(view.row, input.principal))
    );
  }
  const observation = input.disk.get(subject.fold);
  if (observation === undefined) return true;
  const { state } = observation;
  if (state.kind === 'absent') return false;
  if (state.kind === 'settling') return true;
  switch (fingerprint.kind) {
    case 'name':
    case 'churn':
      return true;
    case 'clash':
      return input.cloudNames.has(cloudNameFold(fingerprint.clashesWith));
    case 'stat':
      return state.kind === 'present' && sameStatHints(state.hints, fingerprint.hints);
    case 'bytes':
      return (
        state.kind === 'present' &&
        (state.digest.kind === 'unread' ||
          (state.digest.kind === 'known' && state.digest.sha256 === fingerprint.sha256))
      );
    case 'record':
      return true;
    case 'rename':
      return false;
  }
}
