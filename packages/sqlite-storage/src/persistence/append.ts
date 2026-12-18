import { AsyncLocalStorage } from 'node:async_hooks';
import { createHash } from 'node:crypto';
import {
  type CommittedCommand,
  type DocId,
  getLogger,
  SEGMENT_REFUSED_ERROR_NAME,
  type SegmentRefusalCause,
  StaleStagedWriteError,
  type WorkspaceUpdateActorMetadata,
} from '@inkeep/openknowledge-server/storage-runtime';
import * as Y from 'yjs';
import { alarmSchedulingTransaction, type BrainDb, type BrainTransaction } from '../db/contract.ts';
import { dbErrorFields } from '../db/error-fields.ts';
import {
  isCapacityFailure,
  isClosedHandleError,
  isDeterministicDataFailure,
  isUniqueViolation,
} from '../db/errors.ts';
import { appendLogUpdates, assertLiveSessionSize, type LogUpdate } from '../doclog/append.ts';
import { readLogHead } from '../doclog/log-state.ts';
import { type DuplicateGuard, readCommittedCommand } from '../doclog/recent-writes.ts';
import { FenceTokenChangedError, type SyncLeaseQueryExecutor } from '../lease/lease.ts';
import {
  DEFAULT_SEARCH_DEBOUNCE,
  HeadMirrorProjection,
  type SearchDebounce,
} from '../search-projection.ts';

const log = getLogger('sqlite-storage:append');

export interface CommandFingerprint {
  readonly hash: string;
}

export function fingerprintCommand(command: string, stdinDigest?: string): CommandFingerprint {
  return {
    hash:
      stdinDigest === undefined
        ? createHash('sha256').update(command).digest('hex')
        : `stdin-v1:${createHash('sha256')
            .update(JSON.stringify([command, stdinDigest]))
            .digest('hex')}`,
  };
}

export interface ExpectedHead {
  readonly doc: DocId;
  readonly epoch: string;
  readonly seq: number;
}

export class StaleLineageAppendError extends StaleStagedWriteError {
  readonly doc: DocId;
  readonly epoch: string;

  constructor(doc: DocId, epoch: string) {
    super();
    this.name = 'StaleLineageAppendError';
    this.message = `durable append refused: ${doc} no longer has a live document at epoch ${epoch}`;
    this.doc = doc;
    this.epoch = epoch;
  }
}

function assertLiveLineage(conn: BrainTransaction, doc: DocId, epoch: string): void {
  const row = conn.query<{ current_epoch: string; deleted_at: number | null }>(
    'SELECT current_epoch, deleted_at FROM docs WHERE doc_id = ?',
    [doc],
  ).rows[0];
  if (row === undefined || row.deleted_at !== null || row.current_epoch !== epoch)
    throw new StaleLineageAppendError(doc, epoch);
}

function assertExpectedHeads(conn: BrainTransaction, expected: readonly ExpectedHead[]): void {
  for (const head of expected) {
    const row = conn.query<{ current_epoch: string; deleted_at: number | null }>(
      'SELECT current_epoch, deleted_at FROM docs WHERE doc_id = ?',
      [head.doc],
    ).rows[0];
    if (
      !row ||
      row.deleted_at !== null ||
      row.current_epoch !== head.epoch ||
      readLogHead(conn, head.doc, head.epoch) !== head.seq
    )
      throw new StaleStagedWriteError();
  }
}

export class DuplicateCommandError extends Error {
  readonly duplicateOf: CommittedCommand;

  constructor(duplicateOf: CommittedCommand) {
    super('an identical command from this connection already committed within the window');
    this.name = 'DuplicateCommandError';
    this.duplicateOf = duplicateOf;
  }
}

export interface AppendInput {
  readonly epoch: string;
  readonly bytes: Uint8Array;
  readonly metadata: WorkspaceUpdateActorMetadata;
  readonly command?: CommandFingerprint;
}

export interface AppendResult {
  readonly rows: number;
  readonly bytes: number;
  readonly firstSeq: number | null;
  readonly lastSeq: number | null;
}

export interface SegmentAppendResult extends AppendResult {
  readonly doc: DocId;
  readonly epoch: string;
}

interface PendingSegment {
  readonly key: string;
  readonly doc: DocId;
  readonly epoch: string;
  readonly inputs: AppendInput[];
}

export type AppendFailurePolicy = 'fail-fast' | 'retain';

export type MutationOutcome =
  | { readonly kind: 'applied'; readonly bytes: Uint8Array | undefined }
  | { readonly kind: 'failed'; readonly bytes: Uint8Array | undefined; readonly error: unknown };

export interface AuthorizedMutationResult {
  readonly append: AppendResult;
  readonly failure: { readonly error: unknown } | undefined;
}

const authorityFailures = new WeakSet<object>();

function assertAuthorityCurrent(authority: { assertCurrent(): void }): void {
  try {
    authority.assertCurrent();
  } catch (error) {
    if (typeof error === 'object' && error !== null) authorityFailures.add(error);
    throw error;
  }
}

export function isAuthorityFailure(error: unknown): boolean {
  return typeof error === 'object' && error !== null && authorityFailures.has(error);
}

export type AppendFailureCause = 'fence' | 'deterministic' | 'unusable' | 'capacity' | 'transient';

export function classifyAppendFailure(err: unknown): AppendFailureCause {
  if (err instanceof FenceTokenChangedError) return 'fence';
  if (isClosedHandleError(err)) return 'unusable';
  if (isCapacityFailure(err)) return 'capacity';
  if (isDeterministicDataFailure(err)) return 'deterministic';
  return 'transient';
}

function isSeqCollision(err: unknown): boolean {
  return isUniqueViolation(err);
}

export type ParkCause = SegmentRefusalCause;

const PARK_CAUSE_MESSAGE: Record<ParkCause, string> = {
  transient:
    'cloud append exhausted retries; segment now refusing new writes — the retained head re-attempts on a slow cadence and the refusal clears when it lands',
  deterministic:
    'cloud append hit a deterministic fault; segment now refusing new writes — the retained head cannot land without intervention and the refusal persists until the process restarts',
  capacity:
    'cloud append ran out of database storage; segment now refusing new writes — the retained head cannot land until space is freed; until the segment turns a write away, each non-shutdown drain retries it and the refusal clears when it lands; once it turns a write away, the refusal persists until the process restarts',
  unusable:
    'cloud append reached a database handle this process can no longer write through; segment now refusing new writes — no retry can reach a dead handle, so the refusal persists until the process restarts',
  fence:
    'cloud append fenced out: the lease moved to another holder; segment now refusing new writes — this process can no longer commit writes and the refusal persists until restart',
};

export class SegmentRefusedError extends Error {
  readonly doc: DocId;
  readonly epoch: string;

  constructor(doc: DocId, epoch: string) {
    super(`durable append refused: the segment for ${doc} is not accepting writes`);
    this.doc = doc;
    this.epoch = epoch;
    this.name = SEGMENT_REFUSED_ERROR_NAME;
  }
}

export interface FenceGuard {
  assertFenceTokenSync(executor: SyncLeaseQueryExecutor): undefined;
}

export interface AppendRetryTuning {
  readonly hotAttempts?: number;
  readonly backoffMs?: (retry: number) => number;
  readonly sleep?: (ms: number) => Promise<void>;
  readonly onRetryAttempt?: () => void;
  readonly parkCadenceMs?: number;
  readonly parkSleep?: (ms: number) => Promise<void>;
  readonly onRefusal?: (cause: ParkCause) => void;
  readonly onDiscard?: (cause: ParkCause, episode: DiscardTotals, delta: DiscardTotals) => void;
}

export interface DiscardTotals {
  readonly updates: number;
  readonly bytes: number;
}

const DEFAULT_HOT_ATTEMPTS = 4;
const defaultBackoffMs = (retry: number): number => {
  const base = Math.min(25 * 2 ** (retry - 1), 500);
  return Math.round(base / 2 + Math.random() * (base / 2));
};
const defaultSleep = (ms: number): Promise<void> =>
  new Promise((resolve) => {
    setTimeout(resolve, ms).unref();
  });

const DEFAULT_PARK_CADENCE_MS = 5_000;

interface HeldSeed {
  bytes: Uint8Array;
  readonly owners: Set<object>;
}

interface ParkedSegment {
  readonly doc: DocId;
  readonly epoch: string;
  cause: ParkCause;
  readonly queue: Array<readonly AppendInput[]>;
  discardedUpdates: number;
  discardedBytes: number;
  nextDiscardLogAt: number;
  wakeLoop: (() => void) | undefined;
  requestedPass: PromiseWithResolvers<void> | undefined;
}

export interface UpdateAppenderOptions {
  readonly db: BrainDb;
  readonly fence: FenceGuard;
  readonly retry?: AppendRetryTuning;
  readonly searchDebounce?: SearchDebounce;
}

function logUpdates(inputs: readonly AppendInput[]): LogUpdate[] {
  return inputs.map(({ bytes, metadata, command }) => ({
    bytes,
    principal: metadata.onBehalfOf ?? metadata.actor,
    session: metadata.session,
    ...(metadata.writer === undefined ? {} : { writer: metadata.writer }),
    brainId: metadata.workspace,
    actorTimestamp: metadata.timestamp,
    summary: metadata.summary,
    command,
  }));
}

function segmentKey(doc: string, epoch: string): string {
  return `${doc} ${epoch}`;
}

export class UpdateAppender {
  private readonly db: BrainDb;
  private readonly fence: FenceGuard;
  private readonly searchDebounce: SearchDebounce;
  private readonly chains = new Map<string, Promise<unknown>>();
  private readonly hotAttempts: number;
  private readonly backoffMs: (retry: number) => number;
  private readonly sleep: (ms: number) => Promise<void>;
  private readonly onRetryAttempt: (() => void) | undefined;
  private readonly parked = new Map<string, ParkedSegment>();
  private readonly parkCadenceMs: number;
  private readonly injectedParkSleep: ((ms: number) => Promise<void>) | undefined;
  private readonly onRefusal: ((cause: ParkCause) => void) | undefined;
  private readonly onDiscard:
    | ((cause: ParkCause, episode: DiscardTotals, delta: DiscardTotals) => void)
    | undefined;
  private readonly parkWaiters = new Set<() => void>();
  private readonly parkLoops = new Map<ParkedSegment, Promise<void>>();
  private readonly retainedLandedListeners = new Set<
    (doc: DocId, epoch: string, rows: number, bytes: number) => void
  >();
  private readonly segmentClearedListeners = new Set<(doc: DocId, epoch: string) => void>();
  private readonly segmentRefusedListeners = new Set<
    (doc: DocId, epoch: string, cause: ParkCause) => void
  >();
  private readonly writeLandedListeners = new Set<(doc: DocId, epoch: string) => void>();
  private readonly heldForFirstWrite = new Map<string, HeldSeed>();
  private destroyed = false;

  constructor(options: UpdateAppenderOptions) {
    this.db = options.db;
    this.fence = options.fence;
    this.searchDebounce = options.searchDebounce ?? DEFAULT_SEARCH_DEBOUNCE;
    const retry = options.retry ?? {};
    this.hotAttempts = retry.hotAttempts ?? DEFAULT_HOT_ATTEMPTS;
    this.backoffMs = retry.backoffMs ?? defaultBackoffMs;
    this.sleep = retry.sleep ?? defaultSleep;
    this.onRetryAttempt = retry.onRetryAttempt;
    this.parkCadenceMs = retry.parkCadenceMs ?? DEFAULT_PARK_CADENCE_MS;
    this.injectedParkSleep = retry.parkSleep;
    this.onRefusal = retry.onRefusal;
    this.onDiscard = retry.onDiscard;
  }

  onRetainedLanded(
    listener: (doc: DocId, epoch: string, rows: number, bytes: number) => void,
  ): void {
    this.retainedLandedListeners.add(listener);
  }

  onSegmentCleared(listener: (doc: DocId, epoch: string) => void): void {
    this.segmentClearedListeners.add(listener);
  }

  onSegmentRefused(listener: (doc: DocId, epoch: string, cause: ParkCause) => void): void {
    this.segmentRefusedListeners.add(listener);
  }

  onWriteLanded(listener: (doc: DocId, epoch: string) => void): void {
    this.writeLandedListeners.add(listener);
  }

  holdForFirstWrite(doc: DocId, epoch: string, owner: object, bytes: Uint8Array): void {
    const key = segmentKey(doc, epoch);
    const held = this.heldForFirstWrite.get(key);
    if (held === undefined) {
      this.heldForFirstWrite.set(key, { bytes, owners: new Set([owner]) });
      return;
    }
    held.bytes = Y.mergeUpdates([held.bytes, bytes]);
    held.owners.add(owner);
  }

  heldSeed(doc: DocId, epoch: string): Uint8Array | undefined {
    return this.heldForFirstWrite.get(segmentKey(doc, epoch))?.bytes;
  }

  releaseHeld(doc: DocId, epoch: string, owner: object): Promise<void> {
    const key = segmentKey(doc, epoch);
    if (!this.heldForFirstWrite.get(key)?.owners.has(owner)) return Promise.resolve();
    return this.runExclusive(key, async () => {
      this.heldForFirstWrite.get(key)?.owners.delete(owner);
      this.dropUnownedHeld(key);
    });
  }

  private dropUnownedHeld(key: string): void {
    if (this.heldForFirstWrite.get(key)?.owners.size === 0 && !this.parked.has(key))
      this.heldForFirstWrite.delete(key);
  }

  private withHeld(
    key: string,
    inputs: readonly AppendInput[],
  ): { readonly updates: LogUpdate[]; readonly held: Uint8Array | undefined } {
    const held = this.heldForFirstWrite.get(key)?.bytes;
    const [first, ...rest] = inputs;
    if (held === undefined || first === undefined) return { updates: logUpdates(inputs), held };
    return {
      updates: logUpdates([{ ...first, bytes: Y.mergeUpdates([held, first.bytes]) }, ...rest]),
      held,
    };
  }

  private settleHeld(key: string, held: Uint8Array | undefined): void {
    if (held !== undefined && this.heldForFirstWrite.get(key)?.bytes === held)
      this.heldForFirstWrite.delete(key);
  }

  isRefusing(doc: DocId, epoch: string): boolean {
    return this.parked.has(segmentKey(doc, epoch));
  }

  refusalCause(doc: DocId, epoch: string): ParkCause | undefined {
    return this.parked.get(segmentKey(doc, epoch))?.cause;
  }

  destroy(): void {
    this.destroyed = true;
    for (const wake of this.parkWaiters) wake();
    this.parkWaiters.clear();
  }

  async drain(timeoutMs: number, { stop = true }: { readonly stop?: boolean } = {}): Promise<void> {
    let timedOut = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const deadline = new Promise<void>((resolve) => {
      timer = setTimeout(() => {
        timedOut = true;
        resolve();
      }, timeoutMs);
      timer.unref?.();
    });

    const work = (async () => {
      await this.flush();
      if (timedOut) return;
      if (!stop) {
        await Promise.all([
          ...[...this.parkLoops].map(([seg, loop]) => Promise.race([this.requestPass(seg), loop])),
          ...[...this.parked]
            .filter(([, seg]) => seg.cause === 'capacity')
            .map(([key, seg]) => this.retryCapacity(key, seg)),
        ]);
        return;
      }
      this.destroy();
      await Promise.allSettled(this.parkLoops.values());
      if (timedOut) return;
      for (const [key, seg] of this.parked) {
        for (let head = seg.queue[0]; head !== undefined; head = seg.queue[0]) {
          if (timedOut) return;
          try {
            await this.commit(key, seg.doc, seg.epoch, head);
          } catch (err) {
            if (err instanceof StaleLineageAppendError) {
              log.warn(
                { doc: seg.doc, epoch: seg.epoch, retainedBatches: seg.queue.length },
                'cloud append dropped a retained head whose document lineage was deleted or replaced',
              );
              seg.queue.shift();
              continue;
            }
            log.error(
              {
                err,
                doc: seg.doc,
                epoch: seg.epoch,
                cause: seg.cause,
                retainedBatches: seg.queue.length,
                discardedUpdates: seg.discardedUpdates,
                discardedBytes: seg.discardedBytes,
              },
              "cloud append shutdown drain could not land a retained head; this segment's retained bytes are lost on exit (retainedBatches counts the abandoned tail; discarded* counts writes already turned away during the episode)",
            );
            break;
          }
          seg.queue.shift();
        }
        if (seg.queue.length === 0) {
          this.parked.delete(key);
          this.dropUnownedHeld(key);
        }
      }
    })();

    await Promise.race([work, deadline]);
    if (timer !== undefined) clearTimeout(timer);
    if (timedOut) {
      const undrained = [...this.parked.values()]
        .filter((s) => s.queue.length > 0)
        .map((s) => ({
          doc: s.doc,
          epoch: s.epoch,
          cause: s.cause,
          retainedBatches: s.queue.length,
          discardedUpdates: s.discardedUpdates,
          discardedBytes: s.discardedBytes,
        }));
      if (undrained.length === 0) return;
      if (stop) {
        log.error(
          { undrained },
          'cloud append shutdown drain exceeded its bound; retained bytes for these segments are lost on exit',
        );
      } else {
        log.warn(
          { undrained },
          'cloud append drain exceeded its bound; these segments keep their retained bytes in memory, and transient ones keep retrying in the background',
        );
      }
    }
  }

  append(input: AppendInput, policy: AppendFailurePolicy = 'retain'): Promise<AppendResult> {
    return this.appendBatch([input], policy);
  }

  appendAuthorized(
    input: AppendInput,
    authority: { assertCurrent(): void },
    policy: AppendFailurePolicy = 'retain',
  ): Promise<AppendResult> {
    const doc = input.metadata.doc;
    const key = segmentKey(doc, input.epoch);
    return this.runExclusive(key, () => {
      if (this.parked.has(key)) throw new SegmentRefusedError(doc, input.epoch);
      if (policy === 'fail-fast')
        return this.commit(key, doc, input.epoch, [input], () => assertAuthorityCurrent(authority));
      return this.runAppend(key, doc, input.epoch, [input], 'retain', {
        isCallerFailure: isAuthorityFailure,
        retained: () => [],
        commit: () =>
          this.commit(key, doc, input.epoch, [input], () => assertAuthorityCurrent(authority)),
      });
    });
  }

  appendAuthorizedMutation(
    input: Omit<AppendInput, 'bytes'>,
    authority: { assertCurrent(): void },
    mutate: () => MutationOutcome,
  ): Promise<AuthorizedMutationResult> {
    const doc = input.metadata.doc;
    const key = segmentKey(doc, input.epoch);
    return this.runExclusive(key, async () => {
      if (this.parked.has(key)) throw new SegmentRefusedError(doc, input.epoch);
      const outsideTransaction = AsyncLocalStorage.snapshot();
      let callerFailure = false;
      let mutation:
        | { readonly applied: AppendInput | undefined; readonly outcome: MutationOutcome }
        | undefined;
      const ranOutcome = (): MutationOutcome | undefined => mutation?.outcome;
      const commitMutation = async (): Promise<AppendResult> => {
        let result: AppendResult = { rows: 0, bytes: 0, firstSeq: null, lastSeq: null };
        let settled: Uint8Array | undefined;
        await alarmSchedulingTransaction(this.db, (conn) => {
          this.fence.assertFenceTokenSync(conn);
          assertLiveLineage(conn, doc, input.epoch);
          let outcome: MutationOutcome;
          try {
            assertAuthorityCurrent(authority);
            outcome = outsideTransaction(mutate);
          } catch (error) {
            callerFailure = true;
            throw error;
          }
          mutation = { applied: outcome.bytes && { ...input, bytes: outcome.bytes }, outcome };
          if (!mutation.applied) return;
          const { updates, held } = this.withHeld(key, [mutation.applied]);
          settled = held;
          result = appendLogUpdates(conn, {
            docId: doc,
            epoch: input.epoch,
            updates,
            maxBoundParameters: this.db.maxBoundParameters,
          });
          if (result.lastSeq !== null)
            HeadMirrorProjection.enqueue(
              conn,
              doc,
              input.epoch,
              result.lastSeq,
              this.db.now(),
              this.searchDebounce,
            );
        });
        this.settleHeld(key, settled);
        return result;
      };
      const result = await this.runAppend(key, doc, input.epoch, [], 'retain', {
        isCallerFailure: () => callerFailure,
        retained: () => (mutation?.applied ? [mutation.applied] : []),
        commit: () => {
          if (!mutation) return commitMutation();
          if (!mutation.applied)
            return Promise.resolve({ rows: 0, bytes: 0, firstSeq: null, lastSeq: null });
          return this.commit(key, doc, input.epoch, [mutation.applied]);
        },
      });
      const outcome = ranOutcome();
      return {
        append: result,
        failure: outcome?.kind === 'failed' ? { error: outcome.error } : undefined,
      };
    });
  }

  appendBatch(
    inputs: readonly AppendInput[],
    policy: AppendFailurePolicy = 'retain',
  ): Promise<AppendResult> {
    const first = inputs[0];
    if (first === undefined) {
      return Promise.resolve({ rows: 0, bytes: 0, firstSeq: null, lastSeq: null });
    }
    const doc = first.metadata.doc;
    const { epoch } = first;
    for (const input of inputs) {
      if (input.metadata.doc !== doc || input.epoch !== epoch) {
        throw new Error('appendBatch requires every update in the same (doc, epoch) segment');
      }
    }
    const key = segmentKey(doc, epoch);
    return this.runExclusive(key, () => this.runAppend(key, doc, epoch, inputs, policy));
  }

  appendAtomic(
    inputs: readonly AppendInput[],
    duplicate?: DuplicateGuard,
    catalog?: (conn: BrainTransaction) => void,
    expected: readonly ExpectedHead[] = [],
    complete?: (conn: BrainTransaction) => void,
  ): Promise<readonly SegmentAppendResult[]> {
    const byKey = new Map<string, PendingSegment>();
    for (const input of inputs) {
      const { doc } = input.metadata;
      const key = segmentKey(doc, input.epoch);
      const pending = byKey.get(key);
      if (pending) pending.inputs.push(input);
      else byKey.set(key, { key, doc, epoch: input.epoch, inputs: [input] });
    }
    const ordered = [...byKey.values()].sort((a, b) => (a.key < b.key ? -1 : 1));
    if (ordered.length === 0 && !catalog) return Promise.resolve([]);
    const lockKeys = [
      ...new Set([
        ...ordered.map(({ key }) => key),
        ...expected.map(({ doc, epoch }) => segmentKey(doc, epoch)),
      ]),
    ].sort();
    const commit =
      ordered.length === 0
        ? () =>
            alarmSchedulingTransaction(this.db, (conn) => {
              this.fence.assertFenceTokenSync(conn);
              const earlier = duplicate && readCommittedCommand(conn, duplicate);
              if (earlier) throw new DuplicateCommandError(earlier);
              assertExpectedHeads(conn, expected);
              catalog?.(conn);
              complete?.(conn);
            }).then((): readonly SegmentAppendResult[] => [])
        : () => this.commitSegments(ordered, duplicate, catalog, expected, complete);
    const locked = lockKeys.reduceRight<() => Promise<readonly SegmentAppendResult[]>>(
      (inner, key) => () => this.runExclusive(key, inner),
      commit,
    );
    return locked();
  }

  async settleSegment(
    doc: DocId,
    epoch: string,
    timeoutMs: number,
    { retryParked = false }: { readonly retryParked?: boolean } = {},
  ): Promise<boolean> {
    const key = segmentKey(doc, epoch);
    let timedOut = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const deadline = new Promise<void>((resolve) => {
      timer = setTimeout(() => {
        timedOut = true;
        resolve();
      }, timeoutMs);
      timer.unref?.();
    });
    const work = (async () => {
      for (let chain = this.chains.get(key); chain !== undefined; ) {
        await chain;
        const next = this.chains.get(key);
        if (next === chain) break;
        chain = next;
      }
      const seg = this.parked.get(key);
      if (seg === undefined || timedOut) return;
      const loop = this.parkLoops.get(seg);
      if (loop !== undefined) await Promise.race([this.requestPass(seg), loop]);
      else if (retryParked) await this.retryParked(key, seg);
      else if (seg.cause === 'capacity') await this.retryCapacity(key, seg);
    })();
    try {
      await Promise.race([work, deadline]);
    } finally {
      if (timer !== undefined) clearTimeout(timer);
    }
    return !timedOut && !this.parked.has(key);
  }

  async flush(): Promise<void> {
    const awaited = new Set<Promise<unknown>>();
    for (;;) {
      const pending = [...this.chains.values()].filter((p) => !awaited.has(p));
      if (pending.length === 0) return;
      for (const p of pending) awaited.add(p);
      await Promise.allSettled(pending);
    }
  }

  private async runAppend(
    key: string,
    doc: DocId,
    epoch: string,
    inputs: readonly AppendInput[],
    policy: AppendFailurePolicy,
    authorized?: {
      readonly commit: () => Promise<AppendResult>;
      readonly isCallerFailure: (err: unknown) => boolean;
      readonly retained: () => readonly AppendInput[];
    },
  ): Promise<AppendResult> {
    if (policy === 'retain') {
      for (const input of inputs) assertLiveSessionSize(input.metadata.session);
    }
    const park = this.parked.get(key);
    if (park) {
      if (policy === 'retain') {
        if (park.cause === 'transient') {
          park.queue.push(inputs);
        } else {
          let discardedBytes = 0;
          for (const input of inputs) discardedBytes += input.bytes.byteLength;
          park.discardedUpdates += inputs.length;
          park.discardedBytes += discardedBytes;
          this.onDiscard?.(
            park.cause,
            { updates: park.discardedUpdates, bytes: park.discardedBytes },
            { updates: inputs.length, bytes: discardedBytes },
          );
          if (park.discardedUpdates >= park.nextDiscardLogAt) {
            park.nextDiscardLogAt *= 10;
            log.warn(
              {
                doc,
                epoch,
                cause: park.cause,
                discardedUpdates: park.discardedUpdates,
                discardedBytes: park.discardedBytes,
              },
              'cloud append turned away a write for a segment that can never land from this process; it is applied in memory but will not persist (cumulative for this refusal episode)',
            );
          }
        }
      }
      throw new SegmentRefusedError(doc, epoch);
    }
    if (policy === 'fail-fast') return this.commit(key, doc, epoch, inputs);
    let attempt = 0;
    for (;;) {
      try {
        return await (authorized?.commit() ?? this.commit(key, doc, epoch, inputs));
      } catch (err) {
        if (authorized?.isCallerFailure(err)) throw err;
        if (err instanceof StaleLineageAppendError) throw err;
        const retained = authorized ? authorized.retained() : inputs;
        const cause = classifyAppendFailure(err);
        if (cause === 'fence') {
          this.park(key, doc, epoch, retained, 'fence', err);
          throw err;
        }
        if (cause === 'unusable') {
          this.park(key, doc, epoch, retained, 'unusable', err);
          throw err;
        }
        if (retained.length === 0 && (cause !== 'transient' || attempt + 1 >= this.hotAttempts)) {
          log.error(
            { err: dbErrorFields(err), doc, epoch, cause },
            'cloud append failed for an authorized write; staged bytes were not applied or retained',
          );
        }
        if (cause === 'capacity') {
          if (retained.length > 0) this.park(key, doc, epoch, retained, 'capacity');
          throw err;
        }
        if (cause === 'deterministic') {
          if (retained.length > 0 && !isSeqCollision(err))
            this.park(key, doc, epoch, retained, 'deterministic');
          throw err;
        }
        attempt += 1;
        this.onRetryAttempt?.();
        if (attempt >= this.hotAttempts) {
          if (retained.length > 0) this.park(key, doc, epoch, retained, 'transient');
          throw err;
        }
        await this.sleep(this.backoffMs(attempt));
      }
    }
  }

  private park(
    key: string,
    doc: DocId,
    epoch: string,
    inputs: readonly AppendInput[],
    cause: ParkCause,
    err?: unknown,
  ): void {
    const seg: ParkedSegment = {
      doc,
      epoch,
      cause,
      queue: inputs.length > 0 ? [inputs] : [],
      discardedUpdates: 0,
      discardedBytes: 0,
      nextDiscardLogAt: 1,
      wakeLoop: undefined,
      requestedPass: undefined,
    };
    this.parked.set(key, seg);
    this.onRefusal?.(cause);
    this.announceRefusal(doc, epoch, cause);
    log.error(
      { doc, epoch, cause, ...(err === undefined ? {} : { err: dbErrorFields(err) }) },
      inputs.length > 0
        ? PARK_CAUSE_MESSAGE[cause]
        : `${PARK_CAUSE_MESSAGE[cause]}; no staged bytes were applied or retained.`,
    );
    if (cause === 'transient') {
      const loop = this.runParkLoop(key).catch((err: unknown) => {
        log.error(
          { err: dbErrorFields(err), doc, epoch },
          'cloud append park loop crashed unexpectedly',
        );
      });
      this.parkLoops.set(seg, loop);
      void loop.finally(() => this.parkLoops.delete(seg));
    }
  }

  private async runParkLoop(key: string): Promise<void> {
    for (;;) {
      if (this.destroyed) return;
      const seg = this.parked.get(key);
      if (!seg) return;
      if (seg.queue.length === 0) {
        this.unpark(key, seg);
        return;
      }
      await this.parkWait(seg);
      seg.wakeLoop = undefined;
      if (this.destroyed) return;
      const pass = seg.requestedPass;
      seg.requestedPass = undefined;
      if (!(await this.landRetained(key, seg))) return;
      pass?.resolve();
    }
  }

  private recause(seg: ParkedSegment, cause: ParkCause): void {
    if (seg.cause === cause) return;
    seg.cause = cause;
    this.announceRefusal(seg.doc, seg.epoch, cause);
  }

  private announceRefusal(doc: DocId, epoch: string, cause: ParkCause): void {
    for (const listener of this.segmentRefusedListeners) listener(doc, epoch, cause);
  }

  private announceLanded(key: string, doc: DocId, epoch: string): void {
    if (this.parked.has(key)) return;
    for (const listener of this.writeLandedListeners) listener(doc, epoch);
  }

  private retryCapacity(key: string, seg: ParkedSegment): Promise<void> {
    return this.runExclusive(key, async () => {
      if (this.parked.get(key) === seg && seg.cause === 'capacity' && seg.discardedUpdates === 0)
        await this.landRetained(key, seg);
    });
  }

  private retryParked(key: string, seg: ParkedSegment): Promise<void> {
    return this.runExclusive(key, async () => {
      if (this.parked.get(key) === seg && !this.parkLoops.has(seg))
        await this.landRetained(key, seg);
    });
  }

  private unpark(key: string, seg: ParkedSegment): void {
    if (this.parked.get(key) !== seg) return;
    this.parked.delete(key);
    this.dropUnownedHeld(key);
    for (const listener of this.segmentClearedListeners) listener(seg.doc, seg.epoch);
  }

  private async landRetained(key: string, seg: ParkedSegment): Promise<boolean> {
    const { doc, epoch } = seg;
    for (let head = seg.queue[0]; head !== undefined; head = seg.queue[0]) {
      if (this.destroyed) return false;
      let landed: AppendResult;
      try {
        landed = await this.commit(key, doc, epoch, head);
      } catch (err) {
        if (this.destroyed) return false;
        if (err instanceof StaleLineageAppendError) {
          log.warn(
            { doc, epoch, retainedBatches: seg.queue.length },
            'cloud append dropped a retained head whose document lineage was deleted or replaced',
          );
          seg.queue.shift();
          continue;
        }
        const cause = classifyAppendFailure(err);
        if (cause === 'fence') {
          this.recause(seg, 'fence');
          log.error(
            { err: dbErrorFields(err), doc, epoch },
            'cloud append retry halted: the lease fence moved to another holder',
          );
          return false;
        }
        if (cause === 'unusable') {
          this.recause(seg, 'unusable');
          log.error(
            { err: dbErrorFields(err), doc, epoch, cause },
            'cloud append retry halted: the database handle can no longer be written through',
          );
          return false;
        }
        if (cause === 'capacity') {
          this.recause(seg, 'capacity');
          log.error(
            { err: dbErrorFields(err), doc, epoch, cause },
            'cloud append could not land a retained head: the database ran out of storage; until the segment turns a write away, each non-shutdown drain retries it and the refusal clears when it lands; once it turns a write away, the refusal persists until the process restarts',
          );
          return false;
        }
        if (cause === 'deterministic' && !isSeqCollision(err)) {
          this.recause(seg, 'deterministic');
          log.error(
            { err: dbErrorFields(err), doc, epoch, cause },
            'cloud append retry halted: the retained head hit a deterministic fault and cannot land',
          );
          return false;
        }
        if (seg.cause === 'capacity')
          log.warn(
            {
              err: dbErrorFields(err),
              doc,
              epoch,
              cause: seg.cause,
              retainedBatches: seg.queue.length,
            },
            'cloud append retry of a storage refusal failed for another reason; the segment keeps refusing for storage and its retained head stays queued',
          );
        this.onRetryAttempt?.();
        return true;
      }
      seg.queue.shift();
      for (const listener of this.retainedLandedListeners) {
        listener(doc, epoch, landed.rows, landed.bytes);
      }
    }
    this.unpark(key, seg);
    return true;
  }

  private requestPass(seg: ParkedSegment): Promise<void> {
    seg.requestedPass ??= Promise.withResolvers<void>();
    seg.wakeLoop?.();
    return seg.requestedPass.promise;
  }

  private parkWait(seg: ParkedSegment): Promise<void> {
    if (seg.requestedPass) return Promise.resolve();
    const injected = this.injectedParkSleep;
    if (injected) {
      return new Promise<void>((resolve, reject) => {
        seg.wakeLoop = resolve;
        injected(this.parkCadenceMs).then(resolve, reject);
      });
    }
    return new Promise<void>((resolve) => {
      if (this.destroyed) {
        resolve();
        return;
      }
      let timer: ReturnType<typeof setTimeout>;
      const done = (): void => {
        clearTimeout(timer);
        this.parkWaiters.delete(done);
        resolve();
      };
      const delay = Math.round(this.parkCadenceMs * (0.75 + Math.random() * 0.5));
      timer = setTimeout(done, delay);
      timer.unref?.();
      this.parkWaiters.add(done);
      seg.wakeLoop = done;
    });
  }

  private async commit(
    key: string,
    doc: DocId,
    epoch: string,
    inputs: readonly AppendInput[],
    assertCurrent?: () => void,
  ): Promise<AppendResult> {
    let settled: Uint8Array | undefined;
    let committed: AppendResult;
    try {
      committed = await alarmSchedulingTransaction(this.db, (conn) => {
        this.fence.assertFenceTokenSync(conn);
        assertCurrent?.();
        assertLiveLineage(conn, doc, epoch);
        const { updates, held } = this.withHeld(key, inputs);
        settled = held;
        const result = appendLogUpdates(conn, {
          docId: doc,
          epoch,
          updates,
          maxBoundParameters: this.db.maxBoundParameters,
        });
        if (result.lastSeq !== null)
          HeadMirrorProjection.enqueue(
            conn,
            doc,
            epoch,
            result.lastSeq,
            this.db.now(),
            this.searchDebounce,
          );
        return result;
      });
    } catch (err) {
      if (classifyAppendFailure(err) === 'capacity') this.announceRefusal(doc, epoch, 'capacity');
      throw err;
    }
    this.settleHeld(key, settled);
    this.announceLanded(key, doc, epoch);
    return committed;
  }

  private async commitSegments(
    ordered: readonly PendingSegment[],
    duplicate: DuplicateGuard | undefined,
    catalog?: (conn: BrainTransaction) => void,
    expected: readonly ExpectedHead[] = [],
    complete?: (conn: BrainTransaction) => void,
  ): Promise<readonly SegmentAppendResult[]> {
    for (const { key, doc, epoch } of ordered) {
      if (this.parked.has(key)) throw new SegmentRefusedError(doc, epoch);
    }
    const settled = new Map<string, Uint8Array | undefined>();
    const committed = await alarmSchedulingTransaction(this.db, (conn) => {
      this.fence.assertFenceTokenSync(conn);
      const earlier = duplicate && readCommittedCommand(conn, duplicate);
      if (earlier) throw new DuplicateCommandError(earlier);
      assertExpectedHeads(conn, expected);
      catalog?.(conn);
      const results = ordered.map((segment) => {
        assertLiveLineage(conn, segment.doc, segment.epoch);
        const { updates, held } = this.withHeld(segment.key, segment.inputs);
        settled.set(segment.key, held);
        const result = appendLogUpdates(conn, {
          docId: segment.doc,
          epoch: segment.epoch,
          updates,
          maxBoundParameters: this.db.maxBoundParameters,
        });
        if (result.lastSeq !== null)
          HeadMirrorProjection.enqueue(
            conn,
            segment.doc,
            segment.epoch,
            result.lastSeq,
            this.db.now(),
            this.searchDebounce,
          );
        return { ...result, doc: segment.doc, epoch: segment.epoch };
      });
      complete?.(conn);
      return results;
    });
    for (const [key, held] of settled) this.settleHeld(key, held);
    for (const { key, doc, epoch } of ordered) this.announceLanded(key, doc, epoch);
    return committed;
  }

  private runExclusive<T>(key: string, fn: () => Promise<T>): Promise<T> {
    const prev = this.chains.get(key) ?? Promise.resolve();
    const run = prev.then(fn, fn);
    const tail = run.then(
      () => undefined,
      () => undefined,
    );
    this.chains.set(key, tail);
    void tail.then(() => {
      if (this.chains.get(key) === tail) this.chains.delete(key);
    });
    return run;
  }
}
