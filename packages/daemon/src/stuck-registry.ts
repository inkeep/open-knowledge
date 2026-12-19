import { randomUUID } from 'node:crypto';
import {
  type CloudCopyCheck,
  type CloudFolderHistoryRow,
  type CloudFolderRecoveryRearmCause,
  type CloudFolderRecoveryState,
  type CloudFolderRecoveryStop,
  type CloudFolderStuckDoc,
  cloudFolderWaitingForOpenDocument,
} from '@inkeep/openknowledge-core/desktop-bridge';
import {
  type RecoveryEpisode,
  type RecoveryEvidence,
  unknownRecoveryEvidence,
} from '@inkeep/openknowledge-sqlite-storage/local-projection/recovery-state';
import { type HeldStuckFacts, pathFold } from './asset-model.ts';
import type { CustodyStore, DocKey, DocStatusRow } from './custody-store.ts';
import type { ConflictShape, DaemonEvent, StuckOwner, StuckReason, UnstuckHow } from './events.ts';
import { DEFAULT_OWNER, STUCK_REASONS } from './failure-classes.ts';
import {
  countDocStuck,
  countDocUnstuck,
  countRecoveryRearm,
  countRecoveryStop,
} from './telemetry.ts';

export const DEFAULT_RETRY_BACKOFF_MS: readonly number[] = [
  2_000, 10_000, 30_000, 120_000, 300_000,
];

export const SLOW_RETRY_BACKOFF_MS: readonly number[] = [600_000, 1_200_000, 2_400_000, 3_600_000];

export const LOCAL_DELETE_ORIGIN = 'local-delete';
export const LOCAL_RENAME_ORIGIN = 'local-rename';

export const RETRY_ESCALATION_ATTEMPTS = 6;

export const RETRY_ESCALATION_MS = 15 * 60_000;

export const RETRY_MAX_PER_TICK = 4;

const JITTER_SPREAD = 0.4;

const JITTER_FLOOR = 0.8;

export function isResidentLimitRefusal(entry: Pick<StuckEntry, 'reason' | 'detail'>): boolean {
  return entry.reason === 'cloud-edit-capacity' || cloudFolderWaitingForOpenDocument(entry);
}

export type DownloadOrigin = NonNullable<DocStatusRow['origin']>;

export function isBestEffortDownload(entry: Pick<StuckEntry, 'origin' | 'recovery'>): boolean {
  return entry.origin === 'excluded-download' && entry.recovery.origin !== 'original';
}

export function isLiveEditRefusal(entry: Pick<StuckEntry, 'reason'>): boolean {
  return entry.reason === 'cloud-edit-too-large' || entry.reason === 'cloud-edit-capacity';
}

export function retriesUntilResolved(
  entry: Pick<StuckEntry, 'owner' | 'reason' | 'detail' | 'recovery'>,
): boolean {
  return (
    entry.owner === 'system' &&
    entry.reason === 'unreachable' &&
    !isResidentLimitRefusal(entry) &&
    entry.recovery.origin !== 'legacy-unknown' &&
    entry.recovery.outcome !== 'identity-uncertain'
  );
}

export function jitterBackoff(baseMs: number, random: () => number): number {
  return Math.round(baseMs * (JITTER_FLOOR + random() * JITTER_SPREAD));
}

export function jitterAbove(floorMs: number, random: () => number): number {
  return Math.round(floorMs * (1 + random() * JITTER_SPREAD));
}

const REASONS: ReadonlySet<string> = new Set(STUCK_REASONS);

const OWNERS: ReadonlySet<string> = new Set(['system', 'user']);

const SHAPES: ReadonlySet<string> = new Set(['both-modified', 'modify-delete', 'delete-modify']);

const HOWS: ReadonlySet<string> = new Set(['retry', 'repair', 'resolve', 'server', 'local']);

export interface StuckEntry {
  readonly incidentId: string;
  readonly docId: string;
  documentPath: string;
  relPath: string;
  reason: StuckReason;
  owner: StuckOwner;
  shape: ConflictShape | null;
  detail: string | null;
  limitBytes: number | null;
  clashesWith: string | null;
  lastSyncedAt?: number | null;
  failedCheck?: CloudCopyCheck;
  automaticRecheck?: HeldStuckFacts['automaticRecheck'];
  canKeepAsFile?: boolean;
  attempts: number;
  firstSeenMs: number;
  nextRetryAtMs: number | null;
  emitted: boolean;
  origin?: DocStatusRow['origin'];
  recovery: RecoveryEpisode;
}

interface Reattempt {
  readonly incidentId: string;
  readonly firstSeenMs: number;
  readonly relPath: string;
  readonly reason: StuckReason;
  readonly limitBytes: number | null;
  readonly clashesWith: string | null;
}

export interface AdmittedCloudMove {
  readonly operationId: string;
  readonly cloudIdentity: string;
  readonly documentPath: string;
}

export interface StuckMark extends HeldStuckFacts {
  readonly docId: string;
  readonly relPath: string;
  readonly reason: StuckReason;
  readonly owner: StuckOwner;
  readonly shape?: ConflictShape | null;
  readonly detail?: string | null;
  readonly limitBytes?: number;
  readonly retryAfterMs?: number;
  readonly attempts?: number;
  readonly trigger?: string;
  readonly originalOperationId?: string;
  readonly failedCloudMove?: AdmittedCloudMove;
  readonly evidence?: FailureEvidence;
  readonly confirmedCloudRevision?: string;
  readonly stopped?: StuckEntry;
}

export type ObservedEvidence = Partial<Pick<RecoveryEvidence, 'local' | 'cloudRevision'>>;

export type FailureEvidence = ObservedEvidence &
  Partial<Pick<RecoveryEvidence, 'prerequisiteGeneration'>>;

export interface RetryEscalation {
  readonly attempts: number;
  readonly ms: number;
}

export interface RestoredStuckFacts extends HeldStuckFacts {
  readonly limitBytes: number | null;
}

export interface StuckRegistryConfig {
  readonly custody: CustodyStore;
  readonly workspaceId: string;
  readonly emit: (event: DaemonEvent) => void;
  readonly reachable: () => boolean;
  readonly now?: () => number;
  readonly random?: () => number;
  readonly backoffMs?: readonly number[];
  readonly escalation?: RetryEscalation;
  readonly canKeepAsFile?: (entry: Pick<StuckEntry, 'reason' | 'relPath'>) => boolean | undefined;
  readonly subjectRecheck?: (entry: StuckEntry) => CloudFolderStuckDoc['automaticRecheck'];
  readonly restoredFactsOf?: (
    entry: Pick<StuckEntry, 'docId' | 'reason' | 'detail'>,
  ) => RestoredStuckFacts;
  readonly scope?: () => { readonly accountId: string | null; readonly bindingId: string };
  readonly paused?: () => boolean;
}

export class StuckRegistry {
  readonly #custody: CustodyStore;
  readonly #workspaceId: string;
  readonly #emit: (event: DaemonEvent) => void;
  readonly #scope: StuckRegistryConfig['scope'];
  readonly #paused: () => boolean;
  readonly #reachable: () => boolean;
  readonly #now: () => number;
  readonly #random: () => number;
  readonly #backoffMs: readonly number[];
  readonly #escalation: RetryEscalation;
  readonly #longestWaitMs: number;
  readonly #canKeepAsFile: StuckRegistryConfig['canKeepAsFile'];
  readonly #subjectRecheck: StuckRegistryConfig['subjectRecheck'];
  readonly #restoredFactsOf: (
    entry: Pick<StuckEntry, 'docId' | 'reason' | 'detail'>,
  ) => RestoredStuckFacts;
  readonly #entries = new Map<string, StuckEntry>();
  readonly #reattempts = new Map<string, Reattempt>();
  readonly #suspendedRetries = new Set<string>();

  constructor(config: StuckRegistryConfig) {
    this.#custody = config.custody;
    this.#workspaceId = config.workspaceId;
    this.#emit = config.emit;
    this.#scope = config.scope;
    this.#paused = config.paused ?? (() => false);
    this.#reachable = config.reachable;
    this.#now = config.now ?? (() => Date.now());
    this.#random = config.random ?? (() => Math.random());
    this.#backoffMs =
      config.backoffMs !== undefined && config.backoffMs.length > 0
        ? config.backoffMs
        : DEFAULT_RETRY_BACKOFF_MS;
    this.#escalation = config.escalation ?? {
      attempts: RETRY_ESCALATION_ATTEMPTS,
      ms: RETRY_ESCALATION_MS,
    };
    this.#canKeepAsFile = config.canKeepAsFile;
    this.#subjectRecheck = config.subjectRecheck;
    this.#restoredFactsOf = config.restoredFactsOf ?? (() => ({ limitBytes: null }));
    this.#longestWaitMs = Math.round(
      Math.max(...this.#backoffMs, ...SLOW_RETRY_BACKOFF_MS) * (JITTER_FLOOR + JITTER_SPREAD),
    );
  }

  hydrate(): void {
    this.#custody.adoptLegacyIncidents();
    for (const row of this.#custody.allDocStatus(this.#workspaceId)) {
      const recovery = this.#custody.readRecoveryEpisode({
        workspaceId: this.#workspaceId,
        docId: row.docId,
      });
      if (recovery === null) throw new Error('Persisted incident has no recovery episode');
      const entry = toEntry(row, recovery);
      if (entry === null) continue;
      const facts = this.#restoredFactsOf(entry);
      entry.limitBytes = facts.limitBytes;
      if (facts.clashesWith !== undefined) entry.clashesWith = facts.clashesWith;
      if (facts.lastSyncedAt !== undefined) entry.lastSyncedAt = facts.lastSyncedAt;
      if (facts.failedCheck !== undefined) entry.failedCheck = facts.failedCheck;
      if (facts.automaticRecheck !== undefined) entry.automaticRecheck = facts.automaticRecheck;
      this.#entries.set(entry.docId, entry);
      const mapping = this.#custody.readMapping({
        workspaceId: this.#workspaceId,
        docId: entry.docId,
      });
      if (mapping !== null && entry.reason !== 'name-refused')
        this.relocate(entry.docId, mapping.relPath);
      this.#capRestoredWait(entry.docId);
      this.#captureCapability(entry);
    }
    this.#migrateUntrackedRecords();
  }

  #capRestoredWait(docId: string): void {
    const previous = this.#entries.get(docId);
    if (previous === undefined) return;
    const entry = this.#refresh(previous);
    const latest = this.#now() + this.#longestWaitMs;
    if (
      entry.recovery.lifecycle !== 'scheduled' ||
      entry.nextRetryAtMs === null ||
      entry.nextRetryAtMs <= latest
    )
      return;
    entry.nextRetryAtMs = latest;
    this.#persist(entry);
  }

  announce(): void {
    for (const entry of this.#entries.values()) {
      if (entry.emitted) continue;
      entry.emitted = true;
      countDocStuck(entry.reason, entry.owner);
      this.#emitStuck(entry);
    }
  }

  get size(): number {
    return this.#entries.size;
  }

  get escalation(): RetryEscalation {
    return this.#escalation;
  }

  get(docId: string): StuckEntry | null {
    const entry = this.#entries.get(docId);
    return entry === undefined ? null : this.#refresh(entry);
  }

  byPath(documentPath: string): StuckEntry | null {
    const entries = [...this.#entries.values()];
    const exact = entries.find((entry) => entry.documentPath === documentPath);
    if (exact !== undefined) return this.#refresh(exact);
    const fold = pathFold(documentPath);
    const [only, ...others] = entries.filter((entry) => pathFold(entry.documentPath) === fold);
    return only !== undefined && others.length === 0 ? this.#refresh(only) : null;
  }

  all(): StuckEntry[] {
    return [...this.#entries.values()].map((entry) => this.#refresh(entry));
  }

  snapshot(): CloudFolderStuckDoc[] {
    return this.all().map((entry) => this.#stuckDoc(entry));
  }

  #automaticRecheckOf(entry: StuckEntry): CloudFolderStuckDoc['automaticRecheck'] {
    return entry.automaticRecheck ?? this.#subjectRecheck?.(entry);
  }

  #stuckDoc(entry: StuckEntry): CloudFolderStuckDoc {
    const automaticRecheck = this.#automaticRecheckOf(entry);
    return {
      incidentId: entry.incidentId,
      documentPath: entry.documentPath,
      relPath: entry.relPath,
      reason: entry.reason,
      owner: entry.owner,
      shape: entry.shape,
      detail: entry.detail,
      ...factsOf(entry),
      ...(automaticRecheck === undefined ? {} : { automaticRecheck }),
      attempts: entry.attempts,
      since: entry.firstSeenMs,
      nextRetryAt: this.#nextRetryAt(entry),
      ...this.#recoveryOf(entry),
    };
  }

  history(): CloudFolderHistoryRow[] {
    const rows: CloudFolderHistoryRow[] = [];
    for (const row of this.#custody.readIncidentHistory(this.#workspaceId)) {
      if (!REASONS.has(row.reason) || !OWNERS.has(row.owner) || !HOWS.has(row.outcome)) continue;
      rows.push({
        incidentId: row.incidentId,
        documentPath: row.relPath,
        relPath: row.relPath,
        reason: row.reason as StuckReason,
        owner: row.owner as StuckOwner,
        outcome: row.outcome as UnstuckHow,
        since: row.firstSeenMs,
        resolvedAt: row.resolvedAtMs,
      });
    }
    return rows;
  }

  mark(input: StuckMark, origin?: DownloadOrigin): StuckEntry {
    if (origin === undefined) return this.#mark(input);
    const episode =
      this.get(input.docId)?.recovery ??
      this.#custody.readRecoveryEpisode({ workspaceId: this.#workspaceId, docId: input.docId });
    const admittedDownload =
      episode?.origin === 'original' && !this.#hasExcludedDownloadRetirementObligation(input.docId);
    return this.#mark(input, admittedDownload ? origin : undefined);
  }

  restoreScheduledAfterProbe(operationId: string, scheduled: RecoveryEpisode): void {
    const receipt = this.#custody.readRecoveryOperation(operationId);
    const entry = this.get(scheduled.docId);
    if (
      scheduled.lifecycle !== 'scheduled' ||
      scheduled.nextDueAtMs === null ||
      receipt === null ||
      receipt.completedAtMs !== null ||
      receipt.workspaceId !== this.#workspaceId ||
      receipt.workspaceId !== scheduled.workspaceId ||
      receipt.docId !== scheduled.docId ||
      receipt.incidentId !== scheduled.incidentId ||
      (receipt.origin !== 'server-change' && receipt.origin !== 'startup-mapping') ||
      entry === null ||
      entry.incidentId !== scheduled.incidentId ||
      entry.recovery.lifecycle !== 'running' ||
      entry.attempts !== scheduled.attempts + 1 ||
      entry.recovery.accountId !== receipt.accountId ||
      entry.recovery.bindingId !== receipt.bindingId ||
      !retriesUntilResolved(entry)
    )
      throw new Error('The rejected metadata probe does not own the running recovery attempt');
    const restored: StuckEntry = {
      ...entry,
      attempts: scheduled.attempts,
      nextRetryAtMs: scheduled.nextDueAtMs,
      recovery: {
        ...entry.recovery,
        lifecycle: 'scheduled',
        outcome: scheduled.outcome,
        evidence: scheduled.evidence,
      },
    };
    this.#persist(restored, operationId, this.#retryingSlowly(restored));
  }

  reattempt(docId: string): void {
    const entry = this.#entries.get(docId);
    if (entry === undefined) return;
    this.#reattempts.set(docId, {
      incidentId: entry.incidentId,
      firstSeenMs: entry.firstSeenMs,
      relPath: entry.relPath,
      reason: entry.reason,
      limitBytes: entry.limitBytes,
      clashesWith: entry.clashesWith,
    });
  }

  settledAt(relPath: string): void {
    this.#endReattemptsAt(relPath);
  }

  unlinkedAt(relPath: string): void {
    this.#endReattemptsAt(relPath);
  }

  #endReattemptsAt(relPath: string): void {
    for (const [docId, reattempt] of this.#reattempts) {
      if (reattempt.relPath === relPath) this.#reattempts.delete(docId);
    }
  }

  markExcludedDownload(input: Omit<StuckMark, 'owner'>): StuckEntry {
    const existing = this.#entries.get(input.docId);
    if (existing !== undefined && existing.origin !== 'excluded-download') return existing;
    const retained = this.#hasExcludedDownloadRetirementObligation(input.docId);
    if (existing !== undefined && retained) {
      const next = this.#refresh(existing);
      delete next.origin;
      this.republishingRecheck(input.docId, () => this.#persist(next));
      return next;
    }
    if (existing !== undefined && !isBestEffortDownload(existing)) return existing;
    return this.#mark({ ...input, owner: 'user' }, retained ? undefined : 'excluded-download');
  }

  clearExcludedDownload(docId: string, incidentId: string | undefined): StuckEntry | null {
    const entry = this.#entries.get(docId);
    if (
      entry?.origin !== 'excluded-download' ||
      entry.incidentId !== incidentId ||
      this.#hasExcludedDownloadRetirementObligation(docId)
    )
      return null;
    return this.clear(docId, 'server');
  }

  #conflictOutlasts(existing: StuckEntry, reason: StuckReason): boolean {
    return (
      existing.reason === 'conflict' &&
      existing.owner === 'user' &&
      reason !== 'conflict' &&
      this.#custody.readConflicts({ workspaceId: this.#workspaceId, docId: existing.docId })
        .length > 0
    );
  }

  #hasExcludedDownloadRetirementObligation(docId: string): boolean {
    const key: DocKey = { workspaceId: this.#workspaceId, docId };
    return this.#custody.hasExcludedDownloadRetirementObligation(key);
  }

  #mark(input: StuckMark, origin?: DownloadOrigin): StuckEntry {
    const now = this.#now();
    const shape = input.shape ?? null;
    const detail = input.detail ?? null;
    const limitBytes = input.limitBytes ?? null;
    const clashesWith = input.clashesWith ?? null;
    const canKeepAsFile = this.#canKeepAsFile?.(input);
    const previous = this.#entries.get(input.docId);
    const existing = previous === undefined ? undefined : this.#refresh(previous);
    let admitted =
      existing?.recovery ??
      this.#custody.readRecoveryEpisode({
        workspaceId: this.#workspaceId,
        docId: input.docId,
      });
    if (input.originalOperationId !== undefined) {
      const receipt = this.#custody.readRecoveryOperation(input.originalOperationId);
      if (
        receipt === null ||
        receipt.workspaceId !== this.#workspaceId ||
        receipt.docId !== input.docId ||
        (existing !== undefined && receipt.incidentId !== existing.incidentId) ||
        receipt.outcome === 'succeeded'
      )
        throw new Error('Failure does not belong to an admitted original operation');
      if (existing !== undefined && receipt.outcome === 'failed') return existing;
      if (
        input.confirmedCloudRevision !== undefined &&
        receipt.completedAtMs === null &&
        admitted?.incidentId === receipt.incidentId
      ) {
        admitted = {
          ...admitted,
          evidence: { ...admitted.evidence, cloudRevision: input.confirmedCloudRevision },
        };
        if (existing !== undefined) existing.recovery = admitted;
      }
      const move = input.failedCloudMove;
      if (
        move?.operationId === receipt.operationId &&
        receipt.completedAtMs === null &&
        admitted?.incidentId === receipt.incidentId &&
        admitted.evidence.cloudIdentity === move.cloudIdentity
      ) {
        admitted = {
          ...admitted,
          evidence: { ...admitted.evidence, failedCloudMoveName: move.documentPath },
        };
        if (existing !== undefined) existing.recovery = admitted;
      }
    }
    const reattempt = this.#reattempts.get(input.docId);
    this.#reattempts.delete(input.docId);
    if (existing === undefined) {
      const same =
        reattempt !== undefined &&
        reattempt.relPath === input.relPath &&
        reattempt.reason === input.reason &&
        reattempt.limitBytes === limitBytes &&
        reattempt.clashesWith === clashesWith;
      const scope = this.#scope?.();
      const startedAtMs = same ? reattempt.firstSeenMs : now;
      const recovery: RecoveryEpisode = admitted ?? {
        incidentId: same ? reattempt.incidentId : randomUUID(),
        workspaceId: this.#workspaceId,
        docId: input.docId,
        accountId: scope?.accountId ?? null,
        bindingId: scope?.bindingId ?? null,
        evidence: { ...unknownRecoveryEvidence(), ...input.evidence },
        origin: input.owner === 'system' ? 'observed-system' : 'observed-user',
        trigger: input.trigger ?? 'observed-failure',
        lifecycle: 'running',
        stage: 'ordinary',
        attempts: input.attempts ?? 1,
        startedAtMs,
        deadlineAtMs: startedAtMs + this.#escalation.ms,
        nextDueAtMs: null,
        replacementId: null,
        outcome: null,
        checkpointRefs: [],
      };
      const entry: StuckEntry = {
        incidentId: recovery.incidentId,
        docId: input.docId,
        documentPath: input.relPath,
        relPath: input.relPath,
        reason: input.reason,
        owner: input.owner,
        shape,
        detail,
        limitBytes,
        clashesWith,
        ...(canKeepAsFile === undefined ? {} : { canKeepAsFile }),
        ...(input.lastSyncedAt === undefined ? {} : { lastSyncedAt: input.lastSyncedAt }),
        ...(input.failedCheck === undefined ? {} : { failedCheck: input.failedCheck }),
        ...(input.automaticRecheck === undefined
          ? {}
          : { automaticRecheck: input.automaticRecheck }),
        attempts: input.attempts ?? recovery.attempts,
        firstSeenMs: recovery.startedAtMs,
        nextRetryAtMs: null,
        emitted: true,
        ...(origin !== undefined && { origin }),
        recovery,
      };
      this.#applySchedule(entry, now, input.retryAfterMs);
      this.#persist(entry, input.originalOperationId);
      countDocStuck(entry.reason, entry.owner);
      this.#emitStuck(entry);
      return entry;
    }

    if (
      existing.recovery.origin === 'legacy-unknown' ||
      (existing.recovery.outcome === 'identity-uncertain' &&
        input.originalOperationId === undefined) ||
      existing.recovery.lifecycle === 'exhausted' ||
      (existing.owner === 'system' &&
        existing.recovery.lifecycle === 'blocked' &&
        input.owner === 'system' &&
        input.originalOperationId === undefined)
    ) {
      if (
        origin === undefined &&
        existing.origin !== undefined &&
        existing.recovery.lifecycle === 'exhausted'
      ) {
        delete existing.origin;
        this.#persist(existing);
      }
      return existing;
    }

    if (this.#conflictOutlasts(existing, input.reason)) {
      if (input.originalOperationId !== undefined)
        this.#persist(existing, input.originalOperationId);
      return existing;
    }

    const recheckBefore = this.#automaticRecheckOf(existing);
    if (origin === undefined) delete existing.origin;
    else existing.origin = origin;
    if (input.originalOperationId === undefined && input.evidence !== undefined)
      existing.recovery = {
        ...existing.recovery,
        evidence: { ...existing.recovery.evidence, ...input.evidence },
      };
    const settledUserEntry =
      existing.owner === 'user' &&
      input.owner === 'user' &&
      existing.reason === input.reason &&
      existing.shape === shape;
    const wasAtResidentLimit = isResidentLimitRefusal(existing);
    const atResidentLimit = isResidentLimitRefusal({ reason: input.reason, detail });
    const leftResidentLimit = wasAtResidentLimit && !atResidentLimit;
    const factsChanged =
      existing.relPath !== input.relPath ||
      existing.canKeepAsFile !== canKeepAsFile ||
      existing.limitBytes !== limitBytes ||
      existing.clashesWith !== clashesWith ||
      existing.lastSyncedAt !== input.lastSyncedAt ||
      existing.failedCheck !== input.failedCheck ||
      existing.automaticRecheck !== input.automaticRecheck ||
      (input.attempts !== undefined && existing.attempts !== input.attempts);
    existing.relPath = input.relPath;
    existing.documentPath = input.relPath;
    existing.detail = detail;
    existing.limitBytes = limitBytes;
    existing.clashesWith = clashesWith;
    if (canKeepAsFile === undefined) delete existing.canKeepAsFile;
    else existing.canKeepAsFile = canKeepAsFile;
    if (input.lastSyncedAt === undefined) delete existing.lastSyncedAt;
    else existing.lastSyncedAt = input.lastSyncedAt;
    if (input.failedCheck === undefined) delete existing.failedCheck;
    else existing.failedCheck = input.failedCheck;
    if (input.automaticRecheck === undefined) delete existing.automaticRecheck;
    else existing.automaticRecheck = input.automaticRecheck;
    if (settledUserEntry) {
      if (input.originalOperationId !== undefined) existing.attempts = existing.recovery.attempts;
      else if (input.attempts !== undefined) existing.attempts = input.attempts;
      existing.nextRetryAtMs = null;
      existing.recovery = { ...existing.recovery, lifecycle: 'blocked' };
      this.#persist(existing, input.originalOperationId);
      if (
        existing.emitted &&
        (factsChanged || this.#automaticRecheckOf(existing) !== recheckBefore)
      )
        this.#emitStuck(existing);
      return existing;
    }

    const quiet = input.reason === 'unreachable' && !this.#reachable();
    existing.reason = input.reason;
    existing.owner = input.owner;
    existing.shape = shape;
    if (input.stopped?.incidentId === existing.incidentId) {
      this.#restoreStopped(existing, input.stopped);
      this.#persist(existing, input.originalOperationId);
      this.#emitStuck(existing);
      return existing;
    }
    if (leftResidentLimit) {
      existing.attempts = 1;
      existing.firstSeenMs = now;
      existing.recovery = { ...existing.recovery, deadlineAtMs: now + this.#escalation.ms };
    } else if (input.originalOperationId !== undefined) {
      existing.attempts = existing.recovery.attempts;
    } else if (input.attempts !== undefined) existing.attempts = input.attempts;
    else if (
      existing.recovery.origin === 'original' &&
      existing.nextRetryAtMs !== null &&
      existing.nextRetryAtMs > now
    ) {
      this.#persist(existing);
      this.#emitStuck(existing);
      return existing;
    } else if (!quiet) existing.attempts += 1;
    this.#applySchedule(existing, now, input.retryAfterMs);
    this.#persist(
      existing,
      input.originalOperationId,
      (wasAtResidentLimit && atResidentLimit) || this.#retryingSlowly(existing),
    );
    this.#emitStuck(existing);
    return existing;
  }

  relocate(docId: string, relPath: string, cloudRevision?: string): boolean {
    const previous = this.#entries.get(docId);
    if (previous === undefined || previous.relPath === relPath) return false;
    const entry = this.#refresh(previous);
    entry.relPath = relPath;
    entry.documentPath = relPath;
    if (cloudRevision !== undefined)
      entry.recovery = {
        ...entry.recovery,
        evidence: { ...entry.recovery.evidence, cloudRevision },
      };
    this.#persist(entry);
    if (entry.emitted) this.#emitStuck(entry);
    return true;
  }

  reshape(docId: string, shape: ConflictShape): boolean {
    const previous = this.#entries.get(docId);
    if (previous === undefined) return false;
    const entry = this.#refresh(previous);
    if (entry.origin !== undefined) {
      delete entry.origin;
      this.#persist(entry);
    }
    if (entry.shape === shape) return false;
    entry.shape = shape;
    this.#persist(entry);
    return true;
  }

  reannounce(docId: string): StuckEntry | null {
    const previous = this.#entries.get(docId);
    if (previous === undefined) return null;
    const entry = this.#refresh(previous);
    this.#emitStuck(entry);
    return entry;
  }

  clear(docId: string, how: UnstuckHow): StuckEntry | null {
    const entry = this.#entries.get(docId);
    if (entry === undefined) return null;
    if (this.#currentRecovery(entry).origin === 'legacy-unknown' && grantsWork(how))
      throw new Error('Legacy recovery hold requires verified evidence and current eligibility');
    this.#custody.resolveRecoveryIncident(this.#workspaceId, {
      incidentId: entry.incidentId,
      docId: entry.docId,
      relPath: entry.relPath,
      reason: entry.reason,
      owner: entry.owner,
      outcome: how,
      firstSeenMs: entry.firstSeenMs,
      resolvedAtMs: this.#now(),
    });
    this.#entries.delete(docId);
    this.#suspendedRetries.delete(docId);
    countDocUnstuck(how);
    if (entry.emitted) {
      this.#emit({
        kind: 'doc-unstuck',
        incidentId: entry.incidentId,
        documentPath: entry.documentPath,
        relPath: entry.relPath,
        how,
      });
    }
    return entry;
  }

  resetForManualRetry(docId: string): StuckEntry | null {
    const previous = this.#entries.get(docId);
    if (previous === undefined) return null;
    const entry = this.#refresh(previous);
    if (
      entry.recovery.origin === 'legacy-unknown' ||
      entry.recovery.outcome === 'identity-uncertain'
    )
      return previous;
    delete entry.origin;
    this.#suspendedRetries.delete(docId);
    entry.attempts = 0;
    entry.owner = DEFAULT_OWNER[entry.reason];
    entry.firstSeenMs = this.#now();
    entry.nextRetryAtMs = this.#now();
    entry.recovery = {
      ...entry.recovery,
      lifecycle: 'scheduled',
      deadlineAtMs: entry.firstSeenMs + this.#escalation.ms,
    };
    this.#persist(entry);
    this.#emitStuck(entry);
    return entry;
  }

  holdStopped(docId: string, stopped: StuckEntry): StuckEntry | null {
    const previous = this.#entries.get(docId);
    if (previous === undefined || previous.incidentId !== stopped.incidentId) return null;
    const entry = this.#refresh(previous);
    if (
      entry.nextRetryAtMs === null &&
      (entry.recovery.lifecycle === 'blocked' || entry.recovery.lifecycle === 'exhausted')
    )
      return entry;
    entry.reason = stopped.reason;
    entry.owner = stopped.owner;
    this.#restoreStopped(entry, stopped);
    this.#persist(entry);
    this.#emitStuck(entry);
    return entry;
  }

  #restoreStopped(entry: StuckEntry, stopped: StuckEntry): void {
    const uncertain = entry.recovery.outcome === 'identity-uncertain';
    const { evidence } = entry.recovery;
    entry.attempts = stopped.attempts;
    entry.firstSeenMs = stopped.firstSeenMs;
    entry.nextRetryAtMs = null;
    entry.recovery = {
      ...entry.recovery,
      lifecycle: uncertain ? 'blocked' : stopped.recovery.lifecycle,
      outcome:
        uncertain || stopped.recovery.outcome === 'identity-uncertain'
          ? entry.recovery.outcome
          : stopped.recovery.outcome,
      deadlineAtMs: stopped.recovery.deadlineAtMs,
      evidence: {
        ...evidence,
        local: restoredLocal(evidence.local, stopped.recovery.evidence.local),
      },
    };
  }

  setRetryEnabled(docId: string, enabled: boolean): void {
    const previous = this.#entries.get(docId);
    if (previous === undefined) return;
    const entry = this.#refresh(previous);
    const recheckBefore = this.#automaticRecheckOf(entry);
    if (enabled) this.#suspendedRetries.delete(docId);
    else this.#suspendedRetries.add(docId);
    if (enabled || (entry.owner === 'user' && entry.nextRetryAtMs === null)) {
      if (entry.emitted && this.#automaticRecheckOf(entry) !== recheckBefore)
        this.#emitStuck(entry);
      return;
    }
    entry.owner = 'user';
    entry.nextRetryAtMs = null;
    entry.recovery = { ...entry.recovery, lifecycle: 'blocked' };
    this.#persist(entry);
    if (entry.emitted) this.#emitStuck(entry);
  }

  republishingRecheck(docId: string, change: () => void): void {
    const entry = this.#entries.get(docId);
    const before = entry === undefined ? undefined : this.#automaticRecheckOf(entry);
    change();
    const after = this.#entries.get(docId);
    if (after?.emitted && this.#automaticRecheckOf(after) !== before) this.#emitStuck(after);
  }

  retriesSuspended(docId: string): boolean {
    return this.#suspendedRetries.has(docId);
  }

  #nextRetryAt(entry: StuckEntry): number | null {
    return this.#suspendedRetries.has(entry.docId) ? null : entry.nextRetryAtMs;
  }

  hasScheduledRetry(docId?: string): boolean {
    const entries = docId === undefined ? this.#entries.values() : [this.#entries.get(docId)];
    for (const entry of entries)
      if (
        entry !== undefined &&
        entry.owner === 'system' &&
        entry.recovery.lifecycle === 'scheduled' &&
        entry.nextRetryAtMs !== null &&
        !this.#suspendedRetries.has(entry.docId)
      )
        return true;
    return false;
  }

  settleManualRetry(docId: string): void {
    const previous = this.#entries.get(docId);
    if (previous === undefined) return;
    const entry = this.#refresh(previous);
    if (entry.owner !== 'user' || entry.recovery.lifecycle !== 'scheduled') return;
    entry.nextRetryAtMs = null;
    entry.recovery = { ...entry.recovery, lifecycle: 'blocked', nextDueAtMs: null };
    this.#persist(entry);
    this.#emitStuck(entry);
  }

  dueForRetry(limit: number): StuckEntry[] {
    const now = this.#now();
    return this.all()
      .filter((entry) => !this.#suspendedRetries.has(entry.docId) && isDue(entry, now))
      .sort(
        (a, b) =>
          Number(this.#retryingSlowly(a)) - Number(this.#retryingSlowly(b)) ||
          (a.nextRetryAtMs ?? 0) - (b.nextRetryAtMs ?? 0),
      )
      .slice(0, limit);
  }

  retryingSlowly(docId: string): boolean {
    const entry = this.get(docId);
    return entry !== null && this.#retryingSlowly(entry);
  }

  attemptLimit(docId: string): number {
    const entry = this.#entries.get(docId);
    return entry !== undefined && retriesUntilResolved(entry)
      ? Number.POSITIVE_INFINITY
      : this.#escalation.attempts;
  }

  #retryingSlowly(entry: StuckEntry): boolean {
    return retriesUntilResolved(entry) && entry.attempts >= this.#escalation.attempts;
  }

  hasEntryNotDue(docId: string, now = this.#now()): boolean {
    const entry = this.#entries.get(docId);
    return (
      entry !== undefined &&
      (this.#suspendedRetries.has(docId) || !isDue(this.#refresh(entry), now))
    );
  }

  sweepEscalations(): void {
    if (this.#paused()) return;
    const now = this.#now();
    for (const entry of this.all()) {
      if (entry.owner !== 'system') continue;
      if (this.#suspendedRetries.has(entry.docId)) continue;
      if (
        entry.recovery.lifecycle !== 'scheduled' ||
        entry.recovery.origin === 'legacy-unknown' ||
        entry.recovery.outcome === 'identity-uncertain'
      )
        continue;
      if (entry.reason === 'unreachable' && !this.#reachable()) continue;
      if (isResidentLimitRefusal(entry)) continue;
      if (now < entry.recovery.deadlineAtMs) continue;
      if (retriesUntilResolved(entry)) {
        entry.recovery = { ...entry.recovery, deadlineAtMs: now + this.#escalation.ms };
        this.#persist(entry);
        continue;
      }
      this.#stop(entry, 'deadline');
      entry.nextRetryAtMs = null;
      this.#persist(entry);
      this.#emitStuck(entry);
    }
  }

  shiftDeadlines(pausedMs: number): void {
    if (pausedMs <= 0) return;
    for (const entry of this.all()) {
      const { lifecycle, origin, outcome } = entry.recovery;
      if (
        entry.owner !== 'system' ||
        (lifecycle !== 'scheduled' && lifecycle !== 'running') ||
        origin === 'legacy-unknown' ||
        outcome === 'identity-uncertain'
      )
        continue;
      entry.recovery = {
        ...entry.recovery,
        deadlineAtMs: entry.recovery.deadlineAtMs + pausedMs,
      };
      this.#persist(entry);
    }
  }

  rearmForBuild(build: string | null): void {
    if (build === null) return;
    for (const entry of this.all()) {
      const recorded = entry.recovery.evidence.build;
      if (
        entry.owner !== 'system' ||
        (entry.recovery.lifecycle !== 'exhausted' && entry.recovery.lifecycle !== 'scheduled') ||
        entry.recovery.origin === 'legacy-unknown' ||
        recorded === null ||
        recorded === build
      )
        continue;
      this.#rearmInPlace(entry, 'build-change');
    }
  }

  learnEvidence(docId: string, observed: ObservedEvidence): void {
    const previous = this.#entries.get(docId);
    if (previous === undefined) return;
    const entry = this.#refresh(previous);
    if (entry.recovery.origin === 'legacy-unknown') return;
    const recorded = entry.recovery.evidence;
    const returned =
      recorded.local.kind === 'absent' &&
      observed.local?.kind === 'present' &&
      observed.local.digest === recorded.local.lastDigest;
    const local =
      (recorded.local.kind === 'unknown' || returned) && observed.local !== undefined
        ? observed.local
        : recorded.local;
    const cloudRevision = recorded.cloudRevision ?? observed.cloudRevision ?? null;
    if (local === recorded.local && cloudRevision === recorded.cloudRevision) return;
    entry.recovery = { ...entry.recovery, evidence: { ...recorded, local, cloudRevision } };
    this.#persist(entry);
    if (returned && entry.emitted) this.#emitStuck(entry);
  }

  rearmable(
    docId: string,
    cause: CloudFolderRecoveryRearmCause | null = null,
    now?: number,
  ): StuckEntry | null {
    const entry = this.get(docId);
    if (entry === null || isBestEffortDownload(entry)) return null;
    const capacityCause = cause === 'capacity-restored' || cause === 'capacity-round';
    if (capacityCause && !isResidentLimitRefusal(entry)) return null;
    if (cause === 'capacity-round' && !this.#capacityRoundSpentAndDue(entry, now)) return null;
    const { lifecycle, origin, outcome } = entry.recovery;
    const reopensScheduled = cause === 'access-restored' || capacityCause;
    if (
      lifecycle !== 'exhausted' &&
      lifecycle !== 'blocked' &&
      !(lifecycle === 'scheduled' && (reopensScheduled || this.#retryingSlowly(entry)))
    )
      return null;
    if (origin === 'legacy-unknown' || outcome === 'identity-uncertain') return null;
    if (entry.reason === 'conflict' || entry.reason === 'cloud-conflict-markers') return null;
    return entry;
  }

  #capacityRoundSpentAndDue(entry: StuckEntry, now = this.#now()): boolean {
    return (
      isDue(entry, now) &&
      (entry.attempts >= this.#escalation.attempts || now >= entry.recovery.deadlineAtMs)
    );
  }

  rearm(docId: string, cause: CloudFolderRecoveryRearmCause, now?: number): StuckEntry | null {
    const entry = this.rearmable(docId, cause, now);
    if (entry === null) return null;
    const ownerBefore = entry.owner;
    const recheckBefore = this.#automaticRecheckOf(entry);
    this.#rearmInPlace(entry, cause);
    if (
      entry.emitted &&
      (entry.owner !== ownerBefore || this.#automaticRecheckOf(entry) !== recheckBefore)
    )
      this.#emitStuck(entry);
    return entry;
  }

  #rearmInPlace(entry: StuckEntry, cause: CloudFolderRecoveryRearmCause): void {
    countRecoveryRearm(cause);
    const now = this.#now();
    if (cause === 'access-restored' && !this.#suspendedRetries.has(entry.docId))
      entry.owner = 'system';
    entry.attempts = 0;
    entry.firstSeenMs = now;
    entry.nextRetryAtMs = now;
    entry.recovery = {
      ...entry.recovery,
      lifecycle: 'scheduled',
      trigger: `rearm:${cause}`,
      outcome: null,
      deadlineAtMs: now + this.#escalation.ms,
    };
    this.#persist(entry);
  }

  #stop(entry: StuckEntry, limit: CloudFolderRecoveryStop): void {
    countRecoveryStop(limit);
    entry.recovery = { ...entry.recovery, lifecycle: 'exhausted', outcome: limit };
  }

  #applySchedule(entry: StuckEntry, now: number, retryAfterMs = 0): void {
    if (this.#suspendedRetries.has(entry.docId)) entry.owner = 'user';
    if (entry.recovery.outcome === 'identity-uncertain') {
      entry.recovery = { ...entry.recovery, lifecycle: 'blocked' };
      entry.nextRetryAtMs = null;
      return;
    }
    if (entry.recovery.origin === 'legacy-unknown' || entry.recovery.lifecycle === 'exhausted') {
      entry.nextRetryAtMs = null;
      return;
    }
    const frozen =
      (entry.reason === 'unreachable' && !this.#reachable()) || isResidentLimitRefusal(entry);
    const spent = entry.attempts >= this.#escalation.attempts;
    const escalated =
      !frozen &&
      !retriesUntilResolved(entry) &&
      entry.owner === 'system' &&
      (spent || (now >= entry.recovery.deadlineAtMs && !this.#paused()));
    if (escalated) this.#stop(entry, spent ? 'attempts' : 'deadline');
    else
      entry.recovery = {
        ...entry.recovery,
        lifecycle: entry.owner !== 'system' ? 'blocked' : 'scheduled',
        deadlineAtMs: entry.recovery.deadlineAtMs + retryAfterMs,
      };
    entry.nextRetryAtMs =
      entry.owner === 'system' && !escalated
        ? now + Math.max(this.#backoff(entry), retryAfterMs)
        : null;
  }

  #backoff(entry: StuckEntry): number {
    const slowStep = entry.attempts - this.#escalation.attempts;
    const base = this.#retryingSlowly(entry)
      ? SLOW_RETRY_BACKOFF_MS[Math.min(slowStep, SLOW_RETRY_BACKOFF_MS.length - 1)]
      : this.#backoffMs[Math.min(Math.max(entry.attempts, 1) - 1, this.#backoffMs.length - 1)];
    return jitterBackoff(base ?? DEFAULT_RETRY_BACKOFF_MS[0] ?? 2_000, this.#random);
  }

  #persist(entry: StuckEntry, originalOperationId?: string, retireSettledAttempts = false): void {
    const recovery = {
      ...entry.recovery,
      attempts: entry.attempts,
      startedAtMs: entry.firstSeenMs,
      nextDueAtMs: entry.nextRetryAtMs,
    };
    this.#custody.recordRecoveryIncident(
      this.#workspaceId,
      {
        docId: entry.docId,
        incidentId: entry.incidentId,
        relPath: entry.relPath,
        reason: entry.reason,
        owner: entry.owner,
        shape: entry.shape,
        detail: entry.detail,
        attempts: entry.attempts,
        firstSeenMs: entry.firstSeenMs,
        nextRetryAtMs: entry.nextRetryAtMs,
        ...(entry.origin !== undefined && { origin: entry.origin }),
      },
      recovery,
      originalOperationId === undefined
        ? undefined
        : {
            operationId: originalOperationId,
            completedAtMs: this.#now(),
            retireSettledAttempts,
          },
    );
    entry.recovery = { ...recovery, evidence: this.#currentRecovery(entry).evidence };
    this.#entries.set(entry.docId, entry);
  }

  #currentRecovery(entry: StuckEntry): RecoveryEpisode {
    const recovery = this.#custody.readRecoveryEpisodeById(entry.incidentId);
    if (recovery === null) throw new Error('Incident has no durable recovery episode');
    return recovery;
  }

  #refresh(entry: StuckEntry): StuckEntry {
    const recovery = this.#currentRecovery(entry);
    return {
      ...entry,
      recovery,
      attempts: recovery.attempts,
      firstSeenMs: recovery.startedAtMs,
      nextRetryAtMs: recovery.nextDueAtMs,
    };
  }

  #captureCapability(entry: StuckEntry): void {
    const canKeepAsFile = this.#canKeepAsFile?.(entry);
    if (canKeepAsFile === undefined) delete entry.canKeepAsFile;
    else entry.canKeepAsFile = canKeepAsFile;
  }

  #emitStuck(entry: StuckEntry): void {
    this.#captureCapability(entry);
    entry.emitted = true;
    this.#emit({ kind: 'doc-stuck', ...this.#stuckDoc(entry) });
  }

  #recoveryOf(entry: StuckEntry): { recovery?: CloudFolderRecoveryState } {
    const { lifecycle, stage, outcome, deadlineAtMs, evidence, origin } = entry.recovery;
    if (lifecycle === 'completed') return {};
    const localCopy = evidence.local.kind === 'unknown' ? undefined : evidence.local.kind;
    const deletionNotSent =
      origin === 'original' &&
      localCopy === 'absent' &&
      this.#custody.firstRecoveryOperation(entry.incidentId)?.origin === LOCAL_DELETE_ORIGIN;
    return {
      recovery: {
        lifecycle,
        stage,
        stop: isStop(outcome) ? outcome : null,
        identityUncertain: outcome === 'identity-uncertain',
        maxAttempts: this.#escalation.attempts,
        deadlineAt: deadlineAtMs,
        ...((lifecycle === 'scheduled' || lifecycle === 'running') && retriesUntilResolved(entry)
          ? { retriesUntilResolved: true as const }
          : {}),
        ...(localCopy === undefined ? {} : { localCopy }),
        ...(deletionNotSent ? { unsentLocalChange: 'deletion' as const } : {}),
      },
    };
  }

  #migrateUntrackedRecords(): void {
    const now = this.#now();
    const seed = (docId: string, reason: StuckReason): void => {
      if (this.#entries.has(docId)) return;
      const mapping = this.#custody.readMapping({ workspaceId: this.#workspaceId, docId });
      const relPath = mapping?.relPath ?? docId;
      const entry: StuckEntry = {
        incidentId: randomUUID(),
        docId,
        documentPath: relPath,
        relPath,
        reason,
        owner: 'user',
        shape: reason === 'conflict' ? 'both-modified' : null,
        detail: null,
        limitBytes: null,
        clashesWith: null,
        attempts: 1,
        firstSeenMs: now,
        nextRetryAtMs: null,
        emitted: false,
        recovery: {
          incidentId: '',
          workspaceId: this.#workspaceId,
          docId,
          accountId: null,
          bindingId: null,
          evidence: unknownRecoveryEvidence(),
          origin: 'legacy-user',
          trigger: null,
          lifecycle: 'blocked',
          stage: 'ordinary',
          attempts: 1,
          startedAtMs: now,
          deadlineAtMs: now + this.#escalation.ms,
          nextDueAtMs: null,
          replacementId: null,
          outcome: null,
          checkpointRefs: [],
        },
      };
      entry.recovery.incidentId = entry.incidentId;
      this.#persist(entry);
    };
    for (const docId of this.#custody.docIdsWithConflicts(this.#workspaceId)) {
      seed(docId, 'conflict');
    }
    for (const docId of this.#custody.docIdsWithQuarantine(this.#workspaceId)) {
      seed(docId, 'cloud-conflict-markers');
    }
  }
}

const STOPS: ReadonlySet<string> = new Set<CloudFolderRecoveryStop>(['attempts', 'deadline']);

function isStop(outcome: string | null): outcome is CloudFolderRecoveryStop {
  return outcome !== null && STOPS.has(outcome);
}

function grantsWork(how: UnstuckHow): boolean {
  return how === 'retry' || how === 'repair';
}

function isDue(entry: StuckEntry, now: number): boolean {
  return (
    entry.owner === 'system' &&
    entry.recovery.lifecycle === 'scheduled' &&
    entry.nextRetryAtMs !== null &&
    entry.nextRetryAtMs <= now
  );
}

function factsOf(
  entry: Pick<
    StuckEntry,
    'limitBytes' | 'clashesWith' | 'lastSyncedAt' | 'failedCheck' | 'canKeepAsFile'
  >,
): {
  limitBytes?: number;
  clashesWith?: string;
  lastSyncedAt?: number | null;
  failedCheck?: CloudCopyCheck;
  canKeepAsFile?: boolean;
} {
  return {
    ...(entry.canKeepAsFile === undefined ? {} : { canKeepAsFile: entry.canKeepAsFile }),
    ...(entry.limitBytes === null ? {} : { limitBytes: entry.limitBytes }),
    ...(entry.clashesWith === null ? {} : { clashesWith: entry.clashesWith }),
    ...(entry.lastSyncedAt === undefined ? {} : { lastSyncedAt: entry.lastSyncedAt }),
    ...(entry.failedCheck === undefined ? {} : { failedCheck: entry.failedCheck }),
  };
}

function toEntry(row: DocStatusRow, recovery: RecoveryEpisode): StuckEntry | null {
  if (!REASONS.has(row.reason) || !OWNERS.has(row.owner)) return null;
  const shape = row.shape !== null && SHAPES.has(row.shape) ? (row.shape as ConflictShape) : null;
  return {
    incidentId: row.incidentId,
    docId: row.docId,
    documentPath: row.relPath,
    relPath: row.relPath,
    reason: row.reason as StuckReason,
    owner: row.owner as StuckOwner,
    shape,
    detail: row.detail,
    limitBytes: null,
    clashesWith: null,
    attempts: recovery.attempts,
    firstSeenMs: recovery.startedAtMs,
    nextRetryAtMs: recovery.nextDueAtMs,
    emitted: false,
    ...(row.origin !== undefined && { origin: row.origin }),
    recovery,
  };
}

function restoredLocal(
  observed: RecoveryEvidence['local'],
  stopped: RecoveryEvidence['local'],
): RecoveryEvidence['local'] {
  if (observed.kind === 'present') return observed;
  if (observed.kind === 'unknown') return stopped;
  if (stopped.kind === 'present')
    return {
      kind: 'absent',
      lastDigest: stopped.digest,
      lastIdentity: stopped.identity,
      lastBirth: stopped.birth,
    };
  return stopped.kind === 'absent' ? stopped : observed;
}
