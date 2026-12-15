import { randomUUID } from 'node:crypto';
import {
  cloudFolderReviewStaleNeedsFileRepair,
  cloudFolderReviewStaleRemedy,
} from '@inkeep/openknowledge-core/desktop-bridge';
import { CONTROL_MAX_FRAME_BYTES } from '@inkeep/openknowledge-core/server';
import {
  type ActivitySettler,
  createActivitySettler,
  type DirtyHint,
  type DirtySet,
  type RelevanceToken,
  type RelevanceVerdict,
  type SettlerClock,
  type SettlerTimers,
  type SignalRelevance,
} from './activity-settler.ts';
import { type ApprovedBatchRunner, requiredVariants } from './approved-batch.ts';
import type { BindingSafetyGate } from './binding-safety/binding-safety-gate.ts';
import type { BindingReviewStore } from './binding-safety/review-store.ts';
import type { SafetyHoldDetail, SafetyStatus } from './binding-safety/safety-model.ts';
import { DETECTOR_POLICY, DETECTOR_POLICY_VERSION } from './bulk-policy.ts';
import { locateDocTarget } from './doc-target.ts';
import { messageOf } from './error-message.ts';
import type { ReviewCloudPort } from './folder-sync/review-cloud.ts';
import { REVIEW_FAILURE_MESSAGE, reviewCheckFailureCode } from './folder-sync/review-failure.ts';
import {
  countReviewEvent,
  recordPublicationLatency,
  recordSettlingWait,
  type SettlingEnd,
} from './folder-sync-telemetry.ts';
import { encodeFsIdentity, probeFsIdentity } from './fs-identity.ts';
import type { DaemonLogger } from './logger.ts';
import { classifyOutboundPlan } from './outbound-plan.ts';
import type {
  ReviewCommandRefusal,
  ReviewCommandResult,
  ReviewEventSummary,
  ReviewExpectation,
  ReviewFreshness,
  ReviewKeepPausedResult,
  ReviewPageRequest,
  ReviewPageResult,
  ReviewRefusalReason,
  ReviewRevisionExpectation,
  ReviewStaleness,
  ReviewStatusResult,
  ReviewSummary,
  SettlingDetail,
} from './review-commands.ts';
import type { ReviewRevertOutcome, ReviewRevertStop } from './review-revert.ts';
import {
  buildReviewSnapshot,
  type CloudGuard,
  type CloudItemPresence,
  classifyReviewInvalidation,
  type DependencyGap,
  type FreshReviewObservation,
  isZeroChangeReview,
  type LocalEffect,
  type LocalPresence,
  pageReview,
  type ReviewCheckScope,
  type ReviewOperation,
  type ReviewPageEntry,
  type ReviewSnapshot,
  restoreReviewSnapshot,
  type StagedConflictChoice,
} from './review-snapshot.ts';
import { RootUnavailableError, type SettledObservation } from './settled-inventory.ts';
import { buildSettledPlan, type CloudSnapshotSource, type SettledPlan } from './settled-plan.ts';

const REVIEW_PAGE_MAX_BYTES = CONTROL_MAX_FRAME_BYTES - 16 * 1024;

const PROLONGED_WAIT_MS = 5_000;

const REVIEW_QUIET_WAIT_MS = 15_000;

const REVIEW_HOLD = 'bulk-review-required';

const INTERRUPTED_HOLD = 'batch-interrupted';

interface RejectStop {
  readonly cause: string;
  readonly remedy: string;
  readonly retry?: string;
  readonly refusal: Pick<ReviewCommandRefusal, 'reason' | 'staleReasons' | 'failureCode'>;
}

const REJECT_STOP: Readonly<Record<ReviewRevertStop, (path: string) => RejectStop>> = {
  'local-changed': (path) => ({
    cause: `${path} changed after the review was shown`,
    remedy: 'Review the changes again.',
    refusal: { reason: 'review-stale', staleReasons: [{ code: 'local-changed', subject: path }] },
  }),
  'local-unreadable': (path) => ({
    cause: `${path} could not be read`,
    remedy: 'Make the file readable or remove it from the folder, then review the changes again.',
    refusal: {
      reason: 'review-stale',
      staleReasons: [{ code: 'local-path-refused', subject: path }],
    },
  }),
  'publication-pending': (path) => ({
    cause: `${path} is still being published`,
    remedy: 'Wait until it is published, then review the changes again.',
    retry: 'Try again shortly.',
    refusal: { reason: 'failed' },
  }),
  held: (path) => ({
    cause: `folder sync paused for another reason before ${path} was put back`,
    remedy: 'Resolve that pause, then review the changes again.',
    refusal: { reason: 'failed', failureCode: 'held' },
  }),
  'state-changed': (path) => ({
    cause: `the folder sync state changed before ${path} was put back`,
    remedy: 'Review the changes again.',
    refusal: { reason: 'stale' },
  }),
  failed: (path) => ({
    cause: `${path} could not be put back`,
    remedy: 'Review the changes again.',
    retry: 'Try again.',
    refusal: { reason: 'failed' },
  }),
};

interface DirtyEntry {
  scope: 'path' | 'subtree';
  pending: number;
  relevant: boolean;
}

export interface StagedReviewContent {
  readonly choices: readonly StagedConflictChoice[];
  readonly operations: readonly ReviewOperation[];
  readonly effects: readonly LocalEffect[];
  readonly local: ReadonlyMap<string, LocalPresence>;
  readonly reserved: ReadonlySet<string>;
}

export type ReviewItemSide =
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

export interface ReviewItemContent {
  readonly local: ReviewItemSide;
  readonly cloud: ReviewItemSide;
}

export interface ReviewItemRequest {
  readonly bindingId: string;
  readonly reviewId: string;
  readonly revision: string;
  readonly itemKey: string;
}

export type ReviewItemResult =
  | ({ readonly ok: true } & ReviewItemContent)
  | {
      readonly ok: false;
      readonly reason: 'stale-review' | 'not-found' | 'stopping' | 'wrong-binding' | 'failed';
      readonly message: string;
    };

interface GatheredReview {
  readonly operations: readonly ReviewOperation[];
  readonly gaps: readonly DependencyGap[];
  readonly staged: StagedReviewContent;
}

const NO_STAGED_CONTENT: StagedReviewContent = {
  choices: [],
  operations: [],
  effects: [],
  local: new Map(),
  reserved: new Set(),
};

export interface SettlingHost {
  schedule<T>(task: () => Promise<T>): Promise<T>;
  observe(dirty: DirtySet): Promise<SettledObservation>;
  inventory(): number;
  cloud(): CloudSnapshotSource;
  refreshCloud(onlyIfUnknown: boolean): Promise<void>;
  publish(observation: SettledObservation): Promise<boolean>;
  afterSettled(): void;
  stopping(): boolean;
  statusChanged(): void;
  reviewCloud?(): ReviewCloudPort | null;
  retireDeletionsDoneInCloud?(operations: readonly ReviewOperation[]): Promise<boolean>;
  stagedReview?(): Promise<StagedReviewContent>;
  stagedCount?(): number;
  heldLinks?(): readonly {
    readonly path: string;
    readonly cause: 'link-held' | 'link-cloud-not-empty';
  }[];
  reviewRetired?(): void;
  itemContent?(entry: ReviewPageEntry, snapshot: ReviewSnapshot): Promise<ReviewItemContent>;
  revertReview?(snapshot: ReviewSnapshot, generation: number): Promise<ReviewRevertOutcome>;
}

export interface BindingSettlingConfig {
  readonly gate: BindingSafetyGate;
  readonly reviews: BindingReviewStore;
  readonly host: SettlingHost;
  readonly logger: DaemonLogger;
  readonly runner: ApprovedBatchRunner;
  readonly clock?: SettlerClock;
  readonly timers?: SettlerTimers;
  readonly wallClock?: () => number;
}

const realTimers: SettlerTimers = {
  set: (callback, delayMs) => {
    const handle = setTimeout(callback, delayMs);
    handle.unref?.();
    return handle;
  },
  clear: (handle) => clearTimeout(handle as ReturnType<typeof setTimeout>),
};

const realClock: SettlerClock = { now: () => performance.now() };

export class BindingSettling {
  readonly #gate: BindingSafetyGate;
  readonly #reviews: BindingReviewStore;
  readonly #host: SettlingHost;
  readonly #log: DaemonLogger;
  readonly #runner: ApprovedBatchRunner;
  readonly #clock: SettlerClock;
  readonly #timers: SettlerTimers;
  readonly #wallClock: () => number;
  readonly #settler: ActivitySettler;
  readonly #waiters: (() => void)[] = [];
  readonly #tokenKeys = new WeakMap<RelevanceToken, string>();
  #dirty: Map<string, DirtyEntry> | null = new Map();
  #current: ReviewSnapshot | null = null;
  #currentUnreadable = false;
  #stale: boolean | null = null;
  #established: boolean | null = null;
  #publishing = false;
  #passActive = false;
  #classificationOwed = false;
  readonly #unsubscribeGate: () => void;
  #reviewCommandInFlight = false;
  #classificationFailures = 0;
  #classificationRetryAt = 0;
  #classificationRetryTimer: unknown = null;
  #classificationError: string | null = null;
  #settlingSince: number | null = null;
  #waitStartedAt: number | null = null;
  #activePath: string | null = null;
  #prolongedTimer: unknown = null;
  #disposed = false;
  #stagedChoicesRevision = randomUUID();

  constructor(config: BindingSettlingConfig) {
    this.#gate = config.gate;
    this.#reviews = config.reviews;
    this.#host = config.host;
    this.#log = config.logger;
    this.#runner = config.runner;
    this.#clock = config.clock ?? realClock;
    this.#timers = config.timers ?? realTimers;
    this.#wallClock = config.wallClock ?? Date.now;
    this.#settler = createActivitySettler({
      clock: this.#clock,
      timers: this.#timers,
      onQuiet: () => this.#onQuiet(),
    });
    this.#unsubscribeGate = this.#gate.onChange(() => this.#admitOwedClassification());
    this.#loadReview();
    this.#initializeInventory();
    if (
      this.#gate
        .causes('state-repair-needed')
        .some((hold) => hold.detail.cause === 'classification-failed')
    )
      this.signal({ scope: 'binding' }, 'relevant');
  }

  get settler(): ActivitySettler {
    return this.#settler;
  }

  get currentReview(): ReviewSnapshot | null {
    return this.#current;
  }

  signal(hint: DirtyHint, relevance: SignalRelevance = 'pending'): RelevanceToken | null {
    const token = this.#settler.signal(hint, relevance);
    this.#trackDirty(hint, relevance, token);
    this.#gate.enterSettling();
    this.#settlingSince ??= this.#wallClock();
    this.#waitStartedAt ??= this.#clock.now();
    this.#armProlongedTimer();
    if (relevance === 'relevant') this.#noteRelevant(hint);
    return token;
  }

  resolve(tokens: readonly RelevanceToken[], verdict: RelevanceVerdict, relPath?: string): void {
    for (const token of tokens) {
      if (!this.#settler.resolve(token, verdict)) continue;
      const key = this.#tokenKeys.get(token);
      const entry = key === undefined ? undefined : this.#dirty?.get(key);
      if (entry === undefined) continue;
      entry.pending = Math.max(0, entry.pending - 1);
      if (verdict === 'relevant') entry.relevant = true;
    }
    if (verdict === 'relevant') {
      if (relPath !== undefined) this.#activePath = relPath;
      if (this.#current !== null && this.#gate.has(REVIEW_HOLD)) this.#stale = true;
    }
    this.#maybeReopen();
  }

  covers(relPath: string): boolean {
    const dirty = this.#dirty;
    if (dirty === null) return true;
    const active = (key: string, scope: 'path' | 'subtree'): boolean => {
      const entry = dirty.get(key);
      return entry !== undefined && entry.scope === scope && (entry.relevant || entry.pending > 0);
    };
    if (active(relPath, 'path') || active(relPath, 'subtree')) return true;
    for (
      let slash = relPath.lastIndexOf('/');
      slash > 0;
      slash = relPath.lastIndexOf('/', slash - 1)
    )
      if (active(relPath.slice(0, slash), 'subtree')) return true;
    return false;
  }

  isSettled(): boolean {
    return this.#settler.isOutboundOpen() && !this.#publishing && !this.#gate.settling;
  }

  whenSettled(): Promise<void> {
    if (this.#idle()) return Promise.resolve();
    return new Promise((resolve) => this.#waiters.push(resolve));
  }

  notifyIdle(): void {
    if (!this.#idle()) return;
    for (const resolve of this.#waiters.splice(0)) resolve();
  }

  detail(): SettlingDetail {
    const status = this.#settler.status();
    const since = this.#settlingSince;
    const prolonged = since !== null && this.#wallClock() - since >= PROLONGED_WAIT_MS;
    return {
      phase: status.phase,
      generation: status.generation,
      outboundOpen: status.outboundOpen,
      waitingSinceMs: since,
      activePath: prolonged ? this.#activePath : null,
      pendingRelevance: status.pendingRelevance,
      rescanRequired: status.rescanRequired,
      hintCount: status.hintCount,
    };
  }

  eventSummary(): ReviewEventSummary | null {
    const current = this.#current;
    if (current === null) {
      return this.#currentUnreadable || this.#gate.has(REVIEW_HOLD)
        ? {
            reviewId: null,
            revision: null,
            sequence: null,
            counts: null,
            stale: true,
            zeroChange: null,
          }
        : null;
    }
    return {
      reviewId: current.reviewId,
      revision: current.revision,
      sequence: current.sequence,
      counts: current.counts,
      stale: this.#stale,
      zeroChange: isZeroChangeReview(current),
    };
  }

  dispose(): void {
    this.#disposed = true;
    this.#unsubscribeGate();
    this.#settler.dispose();
    if (this.#classificationRetryTimer !== null) this.#timers.clear(this.#classificationRetryTimer);
    this.#clearProlongedTimer();
    for (const resolve of this.#waiters.splice(0)) resolve();
  }

  async reviewStatus(expect: ReviewExpectation): Promise<ReviewStatusResult> {
    const refused = this.#refuseBinding(expect, false);
    if (refused !== null) return refused;
    const history = this.#history();
    if (this.#current === null)
      return {
        ok: true,
        status: this.#gate.status,
        review: null,
        freshness: this.#gate.has(REVIEW_HOLD) ? { checked: false, why: 'no-snapshot' } : null,
        settling: this.detail(),
        history,
      };
    let freshness: ReviewFreshness;
    if (this.#gate.rootHeld()) freshness = { checked: false, why: 'root-unavailable' };
    else if (!this.#quietNow()) freshness = { checked: false, why: 'settling' };
    else {
      const snapshot = this.#current;
      freshness = await this.#host.schedule(async () => this.#check(snapshot));
    }
    return {
      ok: true,
      status: this.#gate.status,
      review: this.#summary(),
      freshness,
      settling: this.detail(),
      history,
    };
  }

  reviewPage(request: ReviewPageRequest): ReviewPageResult {
    const refused = this.#refuseBinding(request, false);
    if (refused !== null) return refused;
    const snapshot = this.#snapshotAt(request.revision);
    if (snapshot === null)
      return this.#refuse(
        request.revision === undefined ? 'no-review' : 'review-mismatch',
        request.revision === undefined
          ? 'there is no review to page through'
          : 'that review revision is not available',
      );
    let paged: ReturnType<typeof pageReview>;
    try {
      paged = pageReview(snapshot, {
        cursor: request.cursor ?? null,
        maxBytes: REVIEW_PAGE_MAX_BYTES,
      });
    } catch (error) {
      return this.#refuse('failed', messageOf(error));
    }
    switch (paged.kind) {
      case 'page':
        return { ok: true, status: this.#gate.status, review: this.#summary(), page: paged.page };
      case 'stale-cursor':
        return this.#refuse('stale-cursor', 'the review changed since that page; start again');
      case 'invalid-cursor':
        return this.#refuse('invalid-cursor', 'that page cursor is not valid');
    }
  }

  async reviewRefresh(expect: ReviewExpectation): Promise<ReviewCommandResult> {
    const refused = this.#refuseBinding(expect, true);
    if (refused !== null) return refused;
    if (!this.#gate.has(REVIEW_HOLD) && this.#current === null)
      return this.#refuse('no-review', 'folder sync is not waiting for a review');
    if (this.#gate.rootHeld())
      return this.#refuse('root-unavailable', 'the folder is missing, so it cannot be reviewed');
    const deadline = this.#clock.now() + REVIEW_QUIET_WAIT_MS;
    for (;;) {
      if (!(await this.#awaitQuiet(deadline)))
        return this.#refuse(
          'settling',
          'local changes are still being made; the review refreshes once they stop',
        );
      const outcome = await this.#host.schedule(() => this.#refreshPass());
      if (outcome === 'built') {
        countReviewEvent('refreshed');
        return { ok: true, status: this.#gate.status, review: this.#summary() };
      }
      if (outcome !== 'invalidated')
        return this.#refuse(outcome, 'the review could not be refreshed');
    }
  }

  reviewKeepPaused(expect: ReviewExpectation): ReviewKeepPausedResult {
    const refused = this.#refuseBinding(expect, true);
    if (refused !== null) return refused;
    const current = this.#current;
    if (current === null) return this.#refuse('no-review', 'there is no review to keep paused');
    try {
      const kept = this.#reviews.keepPaused(current.revision);
      countReviewEvent('kept-paused');
      this.#host.statusChanged();
      return {
        ok: true,
        status: this.#gate.status,
        review: this.#summary(),
        keptPausedAtMs: kept.atMs,
      };
    } catch (error) {
      this.#log.error({ err: error }, 'the keep-paused choice could not be recorded');
      return this.#refuse('persist-failed', 'the choice could not be recorded');
    }
  }

  async reviewResume(expect: ReviewRevisionExpectation): Promise<ReviewCommandResult> {
    if (this.#reviewCommandInFlight)
      return this.#refuse(
        'busy',
        'a review command is already running; try again when it finishes',
      );
    this.#reviewCommandInFlight = true;
    try {
      const ready = this.#refuseRevision(expect);
      if (ready.kind === 'refused') return ready.refusal;
      const snapshot = ready.snapshot;
      if (!isZeroChangeReview(snapshot))
        return this.#refuse(
          'not-zero-change',
          'this review has changes to apply; apply them or correct the folder and refresh',
        );
      const fresh = await this.#host.schedule(async () => this.#check(snapshot));
      if (fresh.checked && fresh.stale) return this.#refuseStale(fresh.reasons);
      for (const kind of [REVIEW_HOLD, INTERRUPTED_HOLD] as const) {
        if (this.#gate.has(kind) && !this.#gate.clear(kind))
          return this.#refuse('persist-failed', 'the resume could not be recorded');
      }
      this.#retireReview();
      countReviewEvent('resumed');
      this.#log.info(
        { bindingId: this.#gate.bindingId, revision: snapshot.revision },
        'a review with no local changes resumed folder sync',
      );
      return { ok: true, status: this.#gate.status, review: null };
    } finally {
      this.#reviewCommandInFlight = false;
    }
  }

  async reviewApprove(expect: ReviewRevisionExpectation): Promise<ReviewCommandResult> {
    if (this.#reviewCommandInFlight)
      return this.#refuse(
        'busy',
        'a review command is already running; try again when it finishes',
      );
    this.#reviewCommandInFlight = true;
    try {
      const ready = this.#refuseRevision(expect);
      if (ready.kind === 'refused') return ready.refusal;
      const snapshot = ready.snapshot;
      if (snapshot.dependencyGaps.length > 0) return this.#refuseGaps(snapshot.dependencyGaps);
      const fresh = await this.#host.schedule(async () => this.#check(snapshot));
      if (fresh.checked && fresh.stale) return this.#refuseStale(fresh.reasons);
      if (!fresh.checked && (this.#host.reviewCloud?.() ?? null) !== null)
        return {
          ...this.#refuse('failed', REVIEW_FAILURE_MESSAGE[fresh.failureCode ?? 'start-failed']),
          failureCode: fresh.failureCode ?? 'start-failed',
        };
      const executable = new Set(this.#runner.capabilities().executableVariants);
      const missing = requiredVariants(snapshot).filter((variant) => !executable.has(variant));
      if (missing.length > 0)
        return {
          ...this.#refuse('upgrade-required', 'the cloud cannot apply these reviewed changes yet'),
          missingVariants: missing,
        };
      countReviewEvent('approved');
      const outcome = await this.#runner.run({
        bindingId: snapshot.bindingId,
        safetyGeneration: this.#gate.generation,
        snapshot,
      });
      switch (outcome.kind) {
        case 'upgrade-required':
          return {
            ...this.#refuse('upgrade-required', outcome.message),
            missingVariants: outcome.missingVariants,
          };
        case 'too-large':
          return this.#refuse('too-large', outcome.message);
        case 'failed':
          return { ...this.#refuse('failed', outcome.message), failureCode: outcome.failureCode };
        case 'stale':
          return this.#refuseStale(outcome.staleReasons);
        case 'interrupted':
          if (this.#current?.revision === snapshot.revision)
            this.#gate.raise(INTERRUPTED_HOLD, { cause: 'approved-batch' });
          return this.#refuse('interrupted', outcome.message);
        case 'applied':
          if (!this.#clearReviewHolds())
            return this.#refuse('persist-failed', 'the applied review could not be recorded');
          this.#retireReview();
          return { ok: true, status: this.#gate.status, review: null };
      }
    } finally {
      this.#reviewCommandInFlight = false;
    }
  }

  async reviewReject(expect: ReviewRevisionExpectation): Promise<ReviewCommandResult> {
    if (this.#reviewCommandInFlight)
      return this.#refuse(
        'busy',
        'a review command is already running; try again when it finishes',
      );
    this.#reviewCommandInFlight = true;
    try {
      const ready = this.#refuseRevision(expect);
      if (ready.kind === 'refused') return ready.refusal;
      const snapshot = ready.snapshot;
      const revert = this.#host.revertReview;
      if (revert === undefined)
        return this.#refuse('failed', 'This folder cannot put reviewed changes back.');
      const fresh = await this.#host.schedule(async () => this.#check(snapshot, 'folder'));
      if (fresh.checked && fresh.stale) return this.#refuseStale(fresh.reasons);
      if (!fresh.checked)
        return {
          ...this.#refuse('failed', REVIEW_FAILURE_MESSAGE[fresh.failureCode ?? 'start-failed']),
          failureCode: fresh.failureCode ?? 'start-failed',
        };
      countReviewEvent('rejected');
      const outcome = await this.#host.schedule(() => revert(snapshot, expect.generation));
      switch (outcome.kind) {
        case 'refused':
          if (outcome.reason === 'held')
            return {
              ...this.#refuse(
                'failed',
                `Folder sync is paused for another reason (${outcome.holds.join(', ')}). Nothing was changed.`,
              ),
              failureCode: 'held',
            };
          return outcome.reason === 'busy'
            ? this.#refuse('busy', 'reviewed changes are being applied; try again when they finish')
            : this.#refuse(
                'stale',
                'the folder sync state changed since it was shown; review it again',
              );
        case 'stopped': {
          const { path, inTrash } = outcome;
          const stop = REJECT_STOP[outcome.reason](path);
          if (!outcome.changed)
            return {
              ...this.#refuse(
                stop.refusal.reason,
                `Nothing was put back because ${stop.cause}. ${stop.retry ?? stop.remedy}`,
              ),
              ...stop.refusal,
            };
          if (this.#current?.revision === snapshot.revision) {
            this.#stale = true;
            this.#host.statusChanged();
          }
          const left =
            inTrash.length === 0
              ? `${path} was left as it is`
              : `${inTrash.join(', ')} ${inTrash.length === 1 ? 'was' : 'were'} left in the sync trash`;
          return this.#refuse(
            'interrupted',
            `Putting the folder back stopped because ${stop.cause}. ${left}, and any files put back earlier stay that way. ${stop.remedy}`,
          );
        }
        case 'reverted':
          if (!this.#clearReviewHolds())
            return this.#refuse('persist-failed', 'the rejected review could not be recorded');
          this.#retireReview();
          this.#log.info(
            { bindingId: this.#gate.bindingId, revision: snapshot.revision },
            'a rejected review put the folder back; folder sync resumes',
          );
          return { ok: true, status: this.#gate.status, review: null };
      }
    } finally {
      this.#reviewCommandInFlight = false;
    }
  }

  async recoverReviewedChanges(recover: () => Promise<void>): Promise<void> {
    if (this.#reviewCommandInFlight) return;
    this.#reviewCommandInFlight = true;
    try {
      await recover();
    } finally {
      this.#reviewCommandInFlight = false;
    }
  }

  completeApplied(reviewId: string): boolean {
    const current = this.#current;
    if (current === null || current.reviewId !== reviewId) return false;
    if (!this.#clearReviewHolds()) return false;
    this.#retireReview();
    this.#log.info(
      { bindingId: this.#gate.bindingId, revision: current.revision },
      'an approved review finished applying before the restart; folder sync resumes',
    );
    return true;
  }

  stagedChoicesRevision(): string {
    return this.#stagedChoicesRevision;
  }

  reviewCommandRunning(): boolean {
    return this.#reviewCommandInFlight;
  }

  stagingChanged(): void {
    this.#stagedChoicesRevision = randomUUID();
    if (this.#current !== null) this.#stale = true;
    this.#host.statusChanged();
  }

  async reviewItemContent(request: ReviewItemRequest): Promise<ReviewItemResult> {
    if (this.#disposed || this.#host.stopping())
      return { ok: false, reason: 'stopping', message: 'folder sync is stopping' };
    if (this.#gate.bindingId === null || request.bindingId !== this.#gate.bindingId)
      return {
        ok: false,
        reason: 'wrong-binding',
        message: 'the command names a different folder binding',
      };
    const current = this.#current;
    if (
      current === null ||
      current.reviewId !== request.reviewId ||
      current.revision !== request.revision
    )
      return {
        ok: false,
        reason: 'stale-review',
        message: 'that review is no longer current; look at the current one',
      };
    const entry = reviewEntryFor(current, request.itemKey);
    if (entry === null || this.#host.itemContent === undefined)
      return { ok: false, reason: 'not-found', message: 'that review item does not exist' };
    const read = this.#host.itemContent;
    try {
      return { ok: true, ...(await read(entry, current)) };
    } catch (error) {
      this.#log.warn({ err: error }, 'the review item content could not be read');
      return { ok: false, reason: 'failed', message: 'the item content could not be read' };
    }
  }

  #clearReviewHolds(): boolean {
    for (const kind of [REVIEW_HOLD, INTERRUPTED_HOLD] as const)
      if (this.#gate.has(kind) && !this.#gate.clear(kind)) return false;
    return true;
  }

  #loadReview(): void {
    let stored: ReturnType<BindingReviewStore['current']>;
    try {
      stored = this.#reviews.current();
    } catch (error) {
      this.#log.error({ err: error }, 'the stored review could not be read');
      this.#currentUnreadable = true;
      return;
    }
    if (stored === null) return;
    const restored =
      stored.policyVersion === DETECTOR_POLICY_VERSION
        ? restoreReviewSnapshot(stored.snapshot)
        : null;
    if (restored === null) {
      this.#currentUnreadable = true;
      if (
        stored.policyVersion !== DETECTOR_POLICY_VERSION &&
        this.#gate.causes(REVIEW_HOLD).some((hold) => hold.detail.cause === 'bulk-change')
      )
        this.#gate.reviseHold(REVIEW_HOLD, {});
      this.#log.warn(
        { revision: stored.revision, policyVersion: stored.policyVersion },
        'the stored review is no longer valid under this detector policy; it must be refreshed',
      );
      return;
    }
    this.#current = restored;
  }

  #history(): readonly { revision: string; sequence: number }[] {
    try {
      return this.#reviews.history().map(({ revision, sequence }) => ({ revision, sequence }));
    } catch {
      return [];
    }
  }

  #snapshotAt(revision: string | undefined): ReviewSnapshot | null {
    if (revision === undefined || revision === this.#current?.revision) return this.#current;
    try {
      const prior = this.#reviews.history().find((entry) => entry.revision === revision);
      return prior === undefined ? null : restoreReviewSnapshot(prior.snapshot);
    } catch {
      return null;
    }
  }

  #summary(): ReviewSummary | null {
    const current = this.#current;
    if (current === null) return null;
    let kept: number | null = null;
    try {
      const choice = this.#reviews.keptPaused();
      kept = choice?.revision === current.revision ? choice.atMs : null;
    } catch {
      kept = null;
    }
    return {
      reviewId: current.reviewId,
      revision: current.revision,
      sequence: current.sequence,
      createdAtMs: current.createdAtMs,
      detectorVersion: current.detectorVersion,
      counts: current.counts,
      classification: current.classification,
      zeroChange: isZeroChangeReview(current),
      dependenciesPending: current.dependencyGaps.length > 0,
      keptPausedAtMs: kept,
      stale: this.#stale,
    };
  }

  #refuse(reason: ReviewRefusalReason, message: string): ReviewCommandRefusal {
    return { ok: false, reason, message, status: this.#gate.status, review: this.#summary() };
  }

  #refuseGaps(gaps: readonly DependencyGap[]): ReviewCommandRefusal {
    const shown = gaps.slice(0, 5).map((gap) => gap.path);
    const more = gaps.length > 5 ? ` and ${gaps.length - 5} more` : '';
    return {
      ...this.#refuse(
        'review-stale',
        `links to renamed items could not all be found (${shown.join(', ')}${more}), so the renames cannot be applied; resolve the dependency issue or undo the renames in the folder before reviewing again`,
      ),
      staleReasons: gaps.map((gap) => ({
        code: 'dependencies-incomplete',
        subject: gap.path,
        dependency: {
          path: gap.path,
          reason: gap.reason,
        },
      })),
    };
  }

  #refuseStale(reasons: readonly ReviewStaleness[]): ReviewCommandRefusal {
    const fileIssues = reasons.filter((reason) =>
      cloudFolderReviewStaleNeedsFileRepair(reason.code),
    );
    const message =
      fileIssues.length > 0
        ? `Some reviewed files cannot be applied: ${fileIssues.map((reason) => reason.subject).join(', ')}. This approval did not apply any changes. Remove those files from the synced folder or exclude them, or fix or replace them before reviewing again.`
        : reasons.some(
              (reason) => cloudFolderReviewStaleRemedy(reason.code) === 'resolve-dependencies',
            )
          ? 'Links to renamed items could not all be checked. Nothing was applied. Resolve the dependency issue or undo the renames before reviewing again.'
          : 'the folder or the cloud changed since this review; refresh it';
    return {
      ...this.#refuse('review-stale', message),
      staleReasons: reasons,
    };
  }

  #refuseBinding(
    expect: ReviewExpectation,
    requireGeneration: boolean,
  ): ReviewCommandRefusal | null {
    if (this.#disposed || this.#host.stopping())
      return this.#refuse('stopping', 'folder sync is stopping');
    const bindingId = this.#gate.bindingId;
    if (bindingId === null || expect.bindingId !== bindingId)
      return this.#refuse('wrong-binding', 'the command names a different folder binding');
    if (requireGeneration && expect.generation !== this.#gate.generation)
      return this.#refuse(
        'stale',
        'the folder sync state changed since it was shown; review it again',
      );
    return null;
  }

  #refuseRevision(
    expect: ReviewRevisionExpectation,
  ):
    | { readonly kind: 'ready'; readonly snapshot: ReviewSnapshot }
    | { readonly kind: 'refused'; readonly refusal: ReviewCommandRefusal } {
    const refused = this.#refuseBinding(expect, true);
    if (refused !== null) return { kind: 'refused', refusal: refused };
    const current = this.#current;
    if (current === null || !this.#gate.has(REVIEW_HOLD))
      return {
        kind: 'refused',
        refusal: this.#refuse('no-review', 'there is no review to act on'),
      };
    if (current.reviewId !== expect.reviewId || current.revision !== expect.revision)
      return {
        kind: 'refused',
        refusal: this.#refuse(
          'review-mismatch',
          'that review was replaced; look at the current one',
        ),
      };
    if (this.#gate.rootHeld())
      return {
        kind: 'refused',
        refusal: this.#refuse(
          'root-unavailable',
          'the folder is missing, so the review cannot be checked',
        ),
      };
    if (!this.#quietNow())
      return {
        kind: 'refused',
        refusal: this.#refuse(
          'settling',
          'local changes are still being made; wait for them to stop',
        ),
      };
    return { kind: 'ready', snapshot: current };
  }

  #quietNow(): boolean {
    return this.#settler.status().phase !== 'settling';
  }

  async #awaitQuiet(deadline: number): Promise<boolean> {
    for (;;) {
      if (this.#disposed) return false;
      const status = this.#settler.status();
      if (status.phase !== 'settling') return true;
      const now = this.#clock.now();
      if (now >= deadline) return false;
      const due = status.quietDueAtMs ?? now + 100;
      const waitMs = Math.max(25, Math.min(deadline - now, due - now));
      await new Promise<void>((resolve) => this.#timers.set(resolve, waitMs));
    }
  }

  #liveRootIdentity(): string | null {
    if (this.#gate.rootHeld()) return null;
    const probe = probeFsIdentity(this.#gate.rootPath);
    return probe.kind === 'present' && probe.isDirectory ? encodeFsIdentity(probe.identity) : null;
  }

  async #freshObservation(
    snapshot: ReviewSnapshot,
    scope: ReviewCheckScope,
  ): Promise<FreshReviewObservation> {
    const port = scope === 'folder' ? null : (this.#host.reviewCloud?.() ?? null);
    if (port === null && scope !== 'folder') await this.#host.refreshCloud(false);
    const observation = await this.#host.observe({ kind: 'rescan' });
    const cloud = this.#host.cloud();
    const planned = this.#planOf(observation, cloud);
    const staged = (await this.#host.stagedReview?.()) ?? NO_STAGED_CONTENT;
    const local = new Map(planned.local);
    for (const [path, presence] of staged.local) local.set(path, presence);
    const guards = reviewGuards(snapshot);
    let candidates: readonly ReviewOperation[] = [...planned.operations, ...staged.operations];
    let cloudItems = new Map<string, CloudItemPresence>();
    let cloudPaths = new Map<string, string | null>();
    let cloudPathVersions: ReadonlyMap<string, string> | undefined;
    if (port !== null) {
      const bound = await port.bind(planned.operations, staged.reserved);
      candidates = [...bound.operations, ...staged.operations];
      for (const op of bound.operations)
        if (op.local !== null && !local.has(op.local.path)) {
          const seen = op.local.presence;
          local.set(op.local.path, seen);
        }
      const seen = await port.observe(guards);
      cloudItems = new Map(seen.cloudItems);
      cloudPaths = new Map(seen.cloudPaths);
      cloudPathVersions = seen.cloudPathVersions;
    } else if (scope !== 'folder') {
      for (const guard of guards) {
        if (guard.kind === 'version') {
          const seen = cloud.item(guard.itemId);
          if (seen !== undefined) cloudItems.set(guard.itemId, seen);
        } else {
          const occupant = cloud.occupant(guard.path);
          if (occupant !== undefined) cloudPaths.set(guard.path, occupant);
        }
      }
    }
    return {
      bindingId: this.#gate.bindingId ?? '',
      safetyGeneration: this.#gate.generation,
      coveragePolicyRevision: String(this.#gate.coverageRevision()),
      rootIdentity: this.#liveRootIdentity(),
      detectorVersion: DETECTOR_POLICY_VERSION,
      local,
      cloudItems,
      cloudPaths,
      ...(cloudPathVersions === undefined ? {} : { cloudPathVersions }),
      candidates,
      stagedChoices: staged.choices,
    };
  }

  #planOf(
    observation: SettledObservation,
    cloud: CloudSnapshotSource = this.#host.cloud(),
  ): SettledPlan {
    return buildSettledPlan({
      baseline: observation.baseline,
      local: observation.local,
      excluded: observation.excluded,
      cloud,
    });
  }

  async #check(
    snapshot: ReviewSnapshot,
    scope: ReviewCheckScope = 'cloud-and-folder',
  ): Promise<ReviewFreshness> {
    let observation: FreshReviewObservation;
    try {
      observation = await this.#freshObservation(snapshot, scope);
    } catch (error) {
      this.#log.warn({ err: error }, 'the review could not be checked against the folder');
      return {
        checked: false,
        why: error instanceof RootUnavailableError ? 'root-unavailable' : 'check-failed',
        failureCode: reviewCheckFailureCode(error),
      };
    }
    const validity = classifyReviewInvalidation(snapshot, observation, scope);
    const stale = validity.kind === 'stale';
    if (
      scope === 'cloud-and-folder' &&
      this.#current?.revision === snapshot.revision &&
      this.#stale !== stale
    ) {
      this.#stale = stale;
      this.#host.statusChanged();
    }
    let reasons: readonly ReviewStaleness[] = validity.kind === 'stale' ? validity.reasons : [];
    const refused = new Set<string>();
    for (const reason of reasons) {
      if (reason.code !== 'local-unobserved' || reason.subject === null) continue;
      const target = await locateDocTarget(this.#gate.rootPath, reason.subject);
      if (target.kind === 'refused') refused.add(reason.subject);
    }
    if (refused.size > 0)
      reasons = [
        ...reasons.filter(
          (reason) =>
            reason.subject === null ||
            !refused.has(reason.subject) ||
            (reason.code !== 'local-unobserved' && reason.code !== 'candidate-removed'),
        ),
        ...[...refused].map(
          (subject): ReviewStaleness => ({ code: 'local-path-refused', subject }),
        ),
      ];
    return { checked: true, stale, reasons };
  }

  async #gatherReview(planned: SettledPlan): Promise<GatheredReview> {
    const staged = (await this.#host.stagedReview?.()) ?? NO_STAGED_CONTENT;
    const port = this.#host.reviewCloud?.() ?? null;
    if (port === null) return { operations: planned.operations, gaps: [], staged };
    try {
      const bound = await port.bind(planned.operations, staged.reserved);
      return { operations: bound.operations, gaps: bound.gaps, staged };
    } catch (error) {
      this.#log.warn(
        { err: error },
        'the cloud versions for this review could not be read; it must be refreshed before it can be applied',
      );
      return { operations: planned.operations, gaps: [], staged };
    }
  }

  #snapshotOf(gathered: GatheredReview, reviewId: string): ReviewSnapshot {
    return buildReviewSnapshot({
      reviewId,
      sequence: this.#reviews.nextSequence(),
      bindingId: this.#gate.bindingId ?? 'unbound',
      safetyGeneration: this.#gate.generation,
      coveragePolicyRevision: String(this.#gate.coverageRevision()),
      rootIdentity: this.#gate.acceptedRootIdentity ?? 'unknown',
      operations: [...gathered.operations, ...gathered.staged.operations],
      stagedChoices: gathered.staged.choices,
      localEffects: gathered.staged.effects,
      dependencyGaps: gathered.gaps,
      createdAtMs: this.#wallClock(),
    });
  }

  #record(snapshot: ReviewSnapshot): boolean {
    try {
      this.#reviews.record(snapshot);
    } catch (error) {
      this.#log.error({ err: error }, 'the review could not be recorded; folder sync stays paused');
      this.#current = null;
      this.#currentUnreadable = true;
      return false;
    }
    this.#current = snapshot;
    this.#currentUnreadable = false;
    this.#stale = false;
    return true;
  }

  #retireReview(): void {
    try {
      this.#reviews.retire();
    } catch (error) {
      this.#log.warn({ err: error }, 'the finished review could not be moved to history');
    }
    this.#current = null;
    this.#currentUnreadable = false;
    this.#stale = null;
    this.#host.reviewRetired?.();
    this.#host.statusChanged();
  }

  async #raiseReview(planned: SettledPlan, detail: SafetyHoldDetail): Promise<void> {
    const gathered = await this.#gatherReview(planned);
    this.#gate.raise(REVIEW_HOLD, detail);
    let snapshot: ReviewSnapshot;
    try {
      snapshot = this.#snapshotOf(gathered, randomUUID());
    } catch (error) {
      this.#log.error(
        { err: error },
        'the bulk review could not be built; folder sync stays paused',
      );
      this.#current = null;
      this.#currentUnreadable = true;
      return;
    }
    if (!this.#record(snapshot)) return;
    countReviewEvent('created');
    this.#log.warn(
      {
        bindingId: this.#gate.bindingId,
        revision: snapshot.revision,
        affected: snapshot.counts.affected,
        deleted: snapshot.counts.deleted,
        edited: snapshot.classification.edited,
      },
      'local changes look like a bulk change; nothing syncs until they are reviewed',
    );
  }

  async #refreshPass(): Promise<'built' | 'invalidated' | ReviewRefusalReason> {
    if (this.#host.stopping()) return 'stopping';
    const pass = this.#settler.beginPass();
    let planned: SettledPlan;
    this.#passActive = true;
    try {
      await this.#host.refreshCloud(false);
      const observation = await this.#host.observe({ kind: 'rescan' });
      planned = this.#planOf(observation);
    } catch (error) {
      this.#passActive = false;
      this.#settler.completePass(pass);
      this.#log.warn({ err: error }, 'the review refresh could not read the folder');
      return 'failed';
    }
    this.#passActive = false;
    const verdict = this.#settler.completePass(pass);
    if (verdict.kind === 'invalidated') return 'invalidated';
    this.#forgetDirty();
    const gathered = await this.#gatherReview(planned);
    let snapshot: ReviewSnapshot;
    try {
      snapshot = this.#snapshotOf(gathered, this.#current?.reviewId ?? randomUUID());
    } catch (error) {
      this.#log.error({ err: error }, 'the refreshed review could not be built');
      return 'failed';
    }
    if (!this.#gate.has(REVIEW_HOLD)) this.#gate.raise(REVIEW_HOLD, { cause: 'bulk-change' });
    if (!this.#record(snapshot)) return 'persist-failed';
    this.#maybeReopen();
    this.#host.statusChanged();
    return 'built';
  }

  #onQuiet(): void {
    if (this.#disposed) return;
    const wait = this.#classificationRetryAt - this.#clock.now();
    if (wait > 0) {
      if (this.#classificationRetryTimer === null)
        this.#classificationRetryTimer = this.#timers.set(() => {
          this.#classificationRetryTimer = null;
          this.#onQuiet();
        }, wait);
      return;
    }
    void this.#host
      .schedule(() => this.#runPass())
      .catch((error: unknown) => {
        this.#log.error({ err: error }, 'the settled classification pass failed');
      });
  }

  #heldOrChecking(): boolean {
    return this.#gate.holds().length > 0 || this.#gate.phase === 'checking';
  }

  #admitOwedClassification(): void {
    if (!this.#classificationOwed || this.#disposed || this.#gate.phase === 'checking') return;
    this.#classificationOwed = false;
    this.#onQuiet();
  }

  #carry(dirty: DirtySet): void {
    if (dirty.kind === 'rescan') {
      this.signal({ scope: 'binding' }, 'relevant');
      return;
    }
    for (const hint of dirty.hints) this.signal(hint, 'relevant');
  }

  async #runPass(): Promise<void> {
    if (this.#disposed || this.#host.stopping()) return;
    if (this.#gate.phase === 'checking') {
      this.#classificationOwed = true;
      this.#log.debug(
        { generation: this.#settler.generation() },
        'a settled classification waits for the Git check to end',
      );
      return;
    }
    if (
      this.#gate.holds().some((kind) => kind !== 'state-repair-needed') ||
      this.#gate
        .causes('state-repair-needed')
        .some((hold) => hold.detail.cause !== 'classification-failed')
    )
      return;
    this.#classificationOwed = false;
    const pass = this.#settler.beginPass();
    let observation: SettledObservation;
    let planned: SettledPlan;
    let classified: ReturnType<typeof classifyOutboundPlan>;
    let heldLinks: ReturnType<NonNullable<SettlingHost['heldLinks']>>;
    this.#passActive = true;
    let scan = 'cloud-refresh';
    try {
      if (!pass.quietAtBegin) {
        this.#passActive = false;
        this.#settler.completePass(pass);
        return;
      }
      await this.#host.refreshCloud(true);
      scan = 'folder-observation';
      observation = await this.#host.observe(pass.dirty);
      scan = 'settled-plan';
      planned = this.#planOf(observation);
      classified = classifyOutboundPlan(planned.plan);
      if (classified.classification.reviewRequired) {
        if ((await this.#host.retireDeletionsDoneInCloud?.(planned.operations)) === true) {
          scan = 'folder-observation';
          observation = await this.#host.observe(pass.dirty);
          scan = 'settled-plan';
          planned = this.#planOf(observation);
          classified = classifyOutboundPlan(planned.plan);
        }
      }
      scan = 'held-links';
      heldLinks = this.#host.heldLinks?.() ?? [];
    } catch (error) {
      this.#passActive = false;
      this.#classificationFailures += 1;
      const retryMs = Math.min(60_000, 1_000 * 2 ** Math.min(6, this.#classificationFailures - 1));
      this.#classificationRetryAt = this.#clock.now() + retryMs;
      this.#settler.signal({ scope: 'binding' }, 'relevant');
      this.#settler.completePass(pass);
      const failure = `${scan}: ${messageOf(error)}`;
      if (this.#classificationFailures === 1 || failure !== this.#classificationError)
        this.#log.warn(
          { err: error, scan, retryMs },
          'the settled folder could not be classified; retries back off while sync stays paused',
        );
      this.#classificationError = failure;
      if (this.#classificationFailures >= 3) {
        const detail = { cause: 'classification-failed', scan, error: messageOf(error) };
        if (
          this.#gate
            .causes('state-repair-needed')
            .some((hold) => hold.detail.cause === 'classification-failed')
        )
          this.#gate.reviseHold('state-repair-needed', detail);
        else this.#gate.raise('state-repair-needed', detail);
        this.#host.statusChanged();
      }
      return;
    }
    if (this.#classificationFailures > 0) {
      this.#log.info(
        { failures: this.#classificationFailures },
        'the folder classification recovered',
      );
      this.#classificationFailures = 0;
      this.#classificationError = null;
      this.#classificationRetryAt = 0;
    }
    this.#gate.clearCause('state-repair-needed', { cause: 'classification-failed' });
    this.#passActive = false;
    const verdict = this.#settler.completePass(pass);
    if (verdict.kind === 'invalidated') {
      this.#log.debug(
        { reason: verdict.reason },
        'a classification pass was overtaken by activity',
      );
      return;
    }
    this.#forgetDirty();
    if (this.#heldOrChecking()) {
      if (this.#gate.holds().length === 0) {
        this.#log.debug(
          { scope: pass.dirty.kind },
          'a Git check overtook the settled classification; its changes wait for the check to end',
        );
        this.#carry(pass.dirty);
        return;
      }
      this.#gate.finishSettling();
      this.#endWait('held');
      this.notifyIdle();
      return;
    }
    const importing = !this.#inventoryEstablished();
    this.#log.debug(
      {
        scope: pass.dirty.kind,
        affected: classified.summary.affected,
        deleted: classified.summary.deleted,
        edited: classified.summary.edited,
        reviewRequired: classified.classification.reviewRequired,
        importing,
      },
      'classified the settled local changes',
    );
    const staged = this.#host.stagedCount?.() ?? 0;
    const bulkOrStaged = (classified.classification.reviewRequired && !importing) || staged > 0;
    const [heldLink] = heldLinks;
    const review: SafetyHoldDetail | null = bulkOrStaged
      ? {
          cause:
            staged > 0 && !classified.classification.reviewRequired
              ? 'staged-choices'
              : 'bulk-change',
        }
      : heldLink === undefined
        ? null
        : { cause: heldLink.cause, path: heldLink.path };
    if (review !== null) {
      await this.#raiseReview(planned, review);
      this.#gate.finishSettling();
      this.#endWait('review');
      this.#host.statusChanged();
      this.notifyIdle();
      return;
    }
    const lastActivityAt = this.#settler.status().lastRelevantAtMs;
    this.#publishing = true;
    this.#gate.finishSettling();
    this.#endWait('published');
    this.#host.statusChanged();
    void this.#host.publish(observation).then(
      (completed) => {
        if (completed && lastActivityAt !== null)
          recordPublicationLatency(this.#clock.now() - lastActivityAt);
        this.#afterPublish(completed);
      },
      (error: unknown) => {
        this.#log.error({ err: error }, 'publishing the settled changes failed');
        this.#afterPublish(false);
      },
    );
  }

  #afterPublish(completed: boolean): void {
    this.#publishing = false;
    if (completed && this.#settler.isOutboundOpen()) {
      this.#establishInventory();
    }
    this.#maybeReopen(true);
  }

  #initializeInventory(): void {
    try {
      this.#established = this.#reviews.initializeInventory(this.#host.inventory() > 0);
    } catch (error) {
      this.#log.warn({ err: error }, 'the synced inventory record could not be read');
      this.#established = true;
    }
  }

  #inventoryEstablished(): boolean {
    if (this.#established !== null) return this.#established;
    try {
      this.#established = this.#reviews.inventoryEstablished();
    } catch {
      this.#established = true;
    }
    return this.#established;
  }

  #establishInventory(): void {
    if (this.#established === true) return;
    try {
      this.#reviews.establishInventory();
      this.#established = true;
    } catch (error) {
      this.#log.warn({ err: error }, 'the synced inventory could not be recorded as established');
    }
  }

  #maybeReopen(published = false): void {
    if (this.#passActive || this.#publishing || !this.#settler.isOutboundOpen()) return;
    this.#forgetDirty();
    const wasSettling = this.#gate.settling;
    if (wasSettling) {
      this.#gate.finishSettling();
      this.#endWait('quiet');
    }
    if ((wasSettling || published) && this.#gate.isOpen()) this.#host.afterSettled();
    this.notifyIdle();
  }

  #idle(): boolean {
    if (this.#disposed || this.#host.stopping()) return true;
    return this.#heldOrChecking() || this.isSettled();
  }

  #trackDirty(hint: DirtyHint, relevance: SignalRelevance, token: RelevanceToken | null): void {
    if (hint.scope === 'binding') {
      this.#dirty = null;
      return;
    }
    const dirty = this.#dirty;
    if (dirty === null) return;
    let entry = dirty.get(hint.relPath);
    if (entry === undefined) {
      if (dirty.size >= DETECTOR_POLICY.maxDirtyPathHints) {
        this.#dirty = null;
        return;
      }
      entry = { scope: hint.scope, pending: 0, relevant: false };
      dirty.set(hint.relPath, entry);
    }
    if (hint.scope === 'subtree') entry.scope = 'subtree';
    if (relevance === 'relevant') entry.relevant = true;
    if (token !== null) {
      entry.pending += 1;
      this.#tokenKeys.set(token, hint.relPath);
    }
  }

  #forgetDirty(): void {
    if (!this.#settler.isOutboundOpen()) return;
    this.#dirty = new Map();
  }

  #noteRelevant(hint: DirtyHint): void {
    if (hint.scope !== 'binding') this.#activePath = hint.relPath;
    if (this.#current !== null && this.#gate.has(REVIEW_HOLD)) this.#stale = true;
  }

  #endWait(outcome: SettlingEnd): void {
    const startedAt = this.#waitStartedAt;
    this.#waitStartedAt = null;
    this.#settlingSince = null;
    this.#clearProlongedTimer();
    if (startedAt !== null) recordSettlingWait(this.#clock.now() - startedAt, outcome);
  }

  #armProlongedTimer(): void {
    if (this.#prolongedTimer !== null || this.#disposed) return;
    this.#prolongedTimer = this.#timers.set(() => {
      this.#prolongedTimer = null;
      if (this.#settlingSince === null || this.#disposed) return;
      this.#host.statusChanged();
      this.#armProlongedTimer();
    }, PROLONGED_WAIT_MS);
  }

  #clearProlongedTimer(): void {
    if (this.#prolongedTimer === null) return;
    this.#timers.clear(this.#prolongedTimer);
    this.#prolongedTimer = null;
  }
}

export function safetyStatusWith(
  status: SafetyStatus,
  settling: BindingSettling,
): SafetyStatus & {
  readonly settling: SettlingDetail;
  readonly review: ReviewEventSummary | null;
  readonly stagedChoicesRevision: string;
} {
  return {
    ...status,
    settling: settling.detail(),
    review: settling.eventSummary(),
    stagedChoicesRevision: settling.stagedChoicesRevision(),
  };
}

function reviewGuards(snapshot: ReviewSnapshot): CloudGuard[] {
  const guards: CloudGuard[] = [];
  for (const op of snapshot.operations) guards.push(...op.expectedCloud);
  for (const choice of snapshot.stagedChoices) guards.push(choice.cloud);
  for (const effect of snapshot.localEffects)
    if (effect.cloudSource !== null) guards.push(effect.cloudSource);
  return guards;
}

function reviewEntryFor(snapshot: ReviewSnapshot, itemKey: string): ReviewPageEntry | null {
  const operation = snapshot.operations.find((op) => op.operationId === itemKey);
  if (operation !== undefined) return { kind: 'operation', value: operation };
  const choice = snapshot.stagedChoices.find((candidate) => candidate.conflictId === itemKey);
  if (choice !== undefined) return { kind: 'staged-choice', value: choice };
  const effect = snapshot.localEffects.find((candidate) => candidate.effectId === itemKey);
  if (effect !== undefined) return { kind: 'local-effect', value: effect };
  return null;
}
