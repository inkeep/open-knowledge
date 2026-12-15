import { isDocExtension } from '@inkeep/openknowledge-core';
import type { DocumentPath } from '@inkeep/openknowledge-core/document-path';
import type { DocId, StoredHeadVersion } from '@inkeep/openknowledge-server/storage-runtime';
import {
  extractDeclaredPageTitle,
  extractPageIcon,
  getLogger,
  incrementHeadMirrorGuardRejection,
  incrementHeadMirrorProjectionError,
  isSystemDoc,
  withSpan,
} from '@inkeep/openknowledge-server/storage-runtime';
import * as Y from 'yjs';
import { type BrainTransaction, derivedTransaction } from '../db/contract.ts';
import { dbErrorFields, redactDbError } from '../db/error-fields.ts';
import { isDeterministicDataFailure } from '../db/errors.ts';
import type { BrainDb } from '../db/open.ts';
import { readLogHead } from '../doclog/log-state.ts';
import { acknowledgeRenameWait } from '../link-tables/rename-wait.ts';
import { writePageLinks } from '../link-tables/writer.ts';
import { docFileSuffix } from '../registry/catalog/names.ts';
import { sqlSetHeadPageMeta, sqlWriteLiveHead } from '../registry/heads/head-statements.ts';
import { markdownChunks, readMarkdownHead, StoredPayloadIntegrityError } from './payloads.ts';
import { guardRebuild, type RebuildCaller } from './rebuild-guard.ts';
import { replayDocState } from './replay.ts';
import { readStoredBytes } from './stored-state-size.ts';

const log = getLogger('sqlite-storage:head-mirror');

const HEAD_MIRROR_SPAN = 'persistence.cloud.head_mirror.write';
const ATTR_HEAD_MIRROR_OUTCOME = 'persistence.cloud.head_mirror.outcome';
const ATTR_HEAD_MIRROR_REPLAY_ROWS = 'persistence.cloud.head_mirror.replay_rows';

function deriveMdText(doc: Y.Doc): string {
  return doc.getText('source').toString();
}

function isCloseCancellation(db: BrainDb, error: unknown): boolean {
  const signal = db.closeSignal;
  return signal?.aborted === true && error instanceof Error && error.cause === signal.reason;
}

async function redactingDbFailure<T>(db: BrainDb, run: () => Promise<T>): Promise<T> {
  try {
    return await run();
  } catch (error) {
    if (isCloseCancellation(db, error)) throw error;
    if (error instanceof StoredPayloadIntegrityError) throw error;
    throw redactDbError(error);
  }
}

export const DEFAULT_TRAILING_MS = 2_000;
export const DEFAULT_MAX_WAIT_MS = 20_000;
const RETRY_FLOOR_MS = 1_000;
const RETRY_CEILING_MS = 300_000;

export interface HeadMirrorRegistry {
  pathForId(id: DocId): DocumentPath | undefined;
  lookupForLoad(name: DocumentPath): { readonly id: DocId; readonly epoch: string } | undefined;
  onChange?(listener: () => void): () => void;
}

export interface HeadMirrorProjectorOptions {
  readonly db: BrainDb;
  readonly registry: HeadMirrorRegistry;
  readonly trailingMs?: number;
  readonly maxWaitMs?: number;
  readonly maxConcurrent?: number;
  readonly onProjected?: (docId: DocId, markdownBytes: number, version: StoredHeadVersion) => void;
  readonly hold?: () => Promise<void>;
}

export type HeadMirrorOutcome =
  | { readonly projected: true; readonly epoch: string; readonly seq: number }
  | { readonly projected: false; readonly reason: 'debounced' }
  | { readonly projected: false; readonly reason: 'not-admitted' }
  | { readonly projected: false; readonly reason: 'unregistered' }
  | { readonly projected: false; readonly reason: 'no-updates' }
  | { readonly projected: false; readonly reason: 'superseded' }
  | { readonly projected: false; readonly reason: 'aborted' }
  | { readonly projected: false; readonly reason: 'error'; readonly error: unknown };

export interface HeadMirrorAppendInput {
  readonly docId: DocId;
  readonly epoch: string;
  readonly count: number;
}

const DEFAULT_MAX_CONCURRENT_PROJECTIONS = 4;
const MAX_AWAITING_REGISTRATION = 65_536;

interface PendingProjection {
  timer: ReturnType<typeof setTimeout> | null;
  readonly deadline: number;
  retryNow: boolean;
}

type ProjectionTarget =
  | { readonly ok: true; readonly name: DocumentPath; readonly epoch: string }
  | { readonly ok: false; readonly reason: 'not-admitted' | 'unregistered' };

export interface MirroredHeadInput {
  readonly docId: DocId;
  readonly epoch: string;
  readonly seq: number;
  readonly mdText: string;
}

export type HeadMirrorCommit = 'full' | 'derived';

export function traceHeadMirrorWrite<T>(
  replayedRows: number,
  write: () => Promise<T>,
  projected: (result: T) => boolean,
): Promise<T> {
  return withSpan(
    HEAD_MIRROR_SPAN,
    { attributes: { [ATTR_HEAD_MIRROR_REPLAY_ROWS]: replayedRows } },
    async (span) => {
      const result = await write();
      span.setAttribute(ATTR_HEAD_MIRROR_OUTCOME, projected(result) ? 'projected' : 'superseded');
      return result;
    },
  );
}

export async function writeHeadMirrorRow(
  db: BrainDb,
  input: MirroredHeadInput,
  commit: HeadMirrorCommit = 'full',
): Promise<boolean> {
  const write = (tx: BrainTransaction) => writeMirroredHead(tx, input, db.now()) !== undefined;
  const written = await (commit === 'derived'
    ? derivedTransaction(db, write)
    : db.transaction(write));
  if (!written) incrementHeadMirrorGuardRejection();
  return written;
}

function logIsAhead(tx: BrainTransaction, input: MirroredHeadInput): boolean {
  return (
    tx.query('SELECT 1 FROM doc_log_state WHERE doc_id = ? AND epoch = ? AND head_seq > ?', [
      input.docId,
      input.epoch,
      input.seq,
    ]).rowCount > 0
  );
}

export function writeMirroredHead(
  tx: BrainTransaction,
  input: MirroredHeadInput,
  now: number,
): number | undefined {
  if (!writeHeadMirrorTransaction(tx, input)) return undefined;
  if (logIsAhead(tx, input)) return 0;
  const rows = writePageLinks(tx, { ...input, now });
  acknowledgeRenameWait(tx, input);
  return rows;
}

export function writeHeadMirrorTransaction(
  tx: BrainTransaction,
  input: MirroredHeadInput,
): boolean {
  const payload = markdownChunks(input.mdText);
  const written = sqlWriteLiveHead(tx, {
    docId: input.docId,
    epoch: input.epoch,
    seq: input.seq,
    totalBytes: payload.totalBytes,
    chunks: payload.chunks.map((mdText, index) => ({
      index,
      mdText,
      overlap: payload.overlaps[index] ?? '',
    })),
  });
  if (!written) return false;
  writeHeadPageMeta(tx, input.docId, input.mdText);
  return true;
}

export function refreshHeadPageMeta(tx: BrainTransaction, docId: string): void {
  const head = readMarkdownHead(tx, docId);
  if (head !== undefined) writeHeadPageMeta(tx, docId, head.mdText);
}

function isMarkdownPage(tx: BrainTransaction, docId: string): boolean {
  const fileName = tx.query<{ name: string }>('SELECT name FROM docs WHERE doc_id=?', [docId])
    .rows[0]?.name;
  return fileName === undefined || isDocExtension(docFileSuffix(fileName));
}

export function writeHeadPageMeta(tx: BrainTransaction, docId: string, mdText: string): void {
  const page = isMarkdownPage(tx, docId);
  sqlSetHeadPageMeta(tx, docId, {
    title: page ? (extractDeclaredPageTitle(mdText) ?? null) : null,
    icon: page ? (extractPageIcon(mdText) ?? null) : null,
  });
}

export async function deriveStoredHead(
  db: BrainDb,
  docId: DocId,
  epoch: string,
  throughSeq: number,
  caller: RebuildCaller,
): Promise<{ mdText: string; replayedRows: number }> {
  return guardRebuild(
    db.rebuildGuard,
    {
      caller,
      docId,
      epoch,
      readStoredBytes: () => readStoredBytes(db, docId, epoch, throughSeq),
    },
    async () => {
      const scratch = new Y.Doc({ guid: docId });
      try {
        const { rows: replayedRows } = await replayDocState(db, scratch, docId, epoch, throughSeq);
        return { mdText: deriveMdText(scratch), replayedRows };
      } finally {
        scratch.destroy();
      }
    },
  );
}

export class HeadMirrorProjector {
  private readonly db: BrainDb;
  private readonly registry: HeadMirrorRegistry;
  private readonly trailingMs: number;
  private readonly maxWaitMs: number;
  private readonly maxConcurrent: number;
  private readonly onProjected: HeadMirrorProjectorOptions['onProjected'];
  private readonly hold: (() => Promise<void>) | undefined;
  private readonly pending = new Map<DocId, PendingProjection>();
  private readonly inFlight = new Map<DocId, Promise<HeadMirrorOutcome>>();
  private readonly failureStreak = new Map<DocId, number>();
  private running = 0;
  private readonly waiting: (() => void)[] = [];
  private stopped = false;
  private readonly awaitingRegistration = new Map<DocId, HeadMirrorAppendInput>();
  private unwatchRegistry: (() => void) | undefined;
  private evictedAwaiting = 0;
  private readonly onDbClosed = (): void => this.stop();

  constructor(options: HeadMirrorProjectorOptions) {
    this.db = options.db;
    this.registry = options.registry;
    this.trailingMs = options.trailingMs ?? DEFAULT_TRAILING_MS;
    this.maxWaitMs = options.maxWaitMs ?? DEFAULT_MAX_WAIT_MS;
    this.maxConcurrent = Math.max(1, options.maxConcurrent ?? DEFAULT_MAX_CONCURRENT_PROJECTIONS);
    this.onProjected = options.onProjected;
    this.hold = options.hold;
    this.db.closeSignal?.addEventListener('abort', this.onDbClosed, { once: true });
    if (this.db.closeSignal?.aborted) this.stop();
  }

  async recordAppend(input: HeadMirrorAppendInput): Promise<HeadMirrorOutcome> {
    if (this.stopped) return { projected: false, reason: 'aborted' };
    const target = this.resolveTarget(input.docId);
    if (!target.ok) {
      if (target.reason === 'unregistered') this.awaitRegistration(input);
      return { projected: false, reason: target.reason };
    }

    const existing = this.pending.get(input.docId);
    if (existing?.retryNow) {
      this.clearPending(input.docId);
      return this.project(input.docId);
    }

    if (existing?.timer) clearTimeout(existing.timer);
    const now = Date.now();
    const deadline = existing ? existing.deadline : now + this.maxWaitMs;
    const delay = Math.max(0, Math.min(this.trailingMs, deadline - now));
    const timer = setTimeout(() => {
      void this.project(input.docId);
    }, delay);
    timer.unref?.();
    this.pending.set(input.docId, { timer, deadline, retryNow: false });
    return { projected: false, reason: 'debounced' };
  }

  flush(docId: DocId): Promise<HeadMirrorOutcome> {
    this.clearPending(docId);
    const signal = this.db.closeSignal;
    if (signal?.aborted) {
      return Promise.resolve(this.reportFailure(docId, undefined, signal.reason));
    }
    return this.project(docId);
  }

  async flushAll(
    timeoutMs: number,
    { stop = true }: { readonly stop?: boolean } = {},
  ): Promise<boolean> {
    const started = timeoutMs > 0;
    const flushed = started ? await this.flushWithin(timeoutMs) : undefined;
    const timedOut = flushed === 'timed-out';
    const owed = { pending: this.pending.size, inFlight: this.inFlight.size };
    if (stop) this.stop();
    const skipped = !started && (owed.pending > 0 || owed.inFlight > 0);
    if (timedOut) {
      log.warn(
        owed,
        stop
          ? 'head mirror shutdown flush exceeded its bound; the next boot sweep repairs the rest'
          : 'head mirror flush exceeded its bound; the projections it started finish in the background',
      );
    } else if (skipped) {
      log.warn(owed, 'head mirror flush skipped: it was called with no time left for it');
    }
    return started ? flushed === 'flushed' : !skipped;
  }

  private async flushWithin(timeoutMs: number): Promise<'flushed' | 'failed' | 'timed-out'> {
    let timedOut = false;
    let failed = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const deadline = new Promise<void>((resolve) => {
      timer = setTimeout(() => {
        timedOut = true;
        resolve();
      }, timeoutMs);
      timer.unref?.();
    });

    const work = (async () => {
      await new Promise<void>((resolve) => {
        setImmediate(resolve);
      });
      const outcomes = await Promise.all(
        [...this.pending.keys()].map((docId) => this.flush(docId)),
      );
      while (this.inFlight.size > 0) outcomes.push(...(await Promise.all(this.inFlight.values())));
      failed = outcomes.some(
        (outcome) =>
          !outcome.projected && (outcome.reason === 'error' || outcome.reason === 'aborted'),
      );
    })();

    await Promise.race([work, deadline]);
    if (timer !== undefined) clearTimeout(timer);
    if (timedOut) return 'timed-out';
    return failed ? 'failed' : 'flushed';
  }

  async settled(): Promise<void> {
    while (this.inFlight.size > 0) {
      await Promise.all(this.inFlight.values());
    }
  }

  pendingDocIds(): readonly DocId[] {
    return [...this.pending.keys()];
  }

  project(docId: DocId, commit: HeadMirrorCommit = 'full'): Promise<HeadMirrorOutcome> {
    if (this.stopped) return Promise.resolve({ projected: false, reason: 'aborted' });
    const running = this.inFlight.get(docId);
    const run = (): Promise<HeadMirrorOutcome> => this.runProjection(docId, commit);
    const next = running ? running.then(run, run) : run();
    this.inFlight.set(docId, next);
    const forget = (): void => {
      if (this.inFlight.get(docId) === next) this.inFlight.delete(docId);
    };
    void next.then(forget, forget);
    return next;
  }

  private stop(): void {
    this.stopped = true;
    for (const docId of this.pending.keys()) this.clearPending(docId);
    this.awaitingRegistration.clear();
    this.unwatchRegistry?.();
    this.unwatchRegistry = undefined;
    this.db.closeSignal?.removeEventListener('abort', this.onDbClosed);
  }

  private acquire(): Promise<() => void> {
    const release = (): void => {
      const next = this.waiting.shift();
      if (next) next();
      else this.running -= 1;
    };
    if (this.running < this.maxConcurrent) {
      this.running += 1;
      return Promise.resolve(release);
    }
    return new Promise((resolve) => {
      this.waiting.push(() => resolve(release));
    });
  }

  private async runProjection(docId: DocId, commit: HeadMirrorCommit): Promise<HeadMirrorOutcome> {
    let release: (() => void) | undefined;
    let epoch: string | undefined;
    try {
      this.clearPending(docId);

      const target = this.resolveTarget(docId);
      if (!target.ok) {
        this.failureStreak.delete(docId);
        return { projected: false, reason: target.reason };
      }
      epoch = target.epoch;

      if (this.hold) await this.hold();
      release = await this.acquire();
      if (this.stopped) return { projected: false, reason: 'aborted' };
      const projectionEpoch = target.epoch;
      const outcome = await withSpan(
        HEAD_MIRROR_SPAN,
        undefined,
        async (span): Promise<HeadMirrorOutcome> => {
          try {
            const { seq, mirrored } = await redactingDbFailure(this.db, () =>
              this.headSeq(docId, projectionEpoch),
            );
            if (seq === 0) {
              span.setAttribute(ATTR_HEAD_MIRROR_OUTCOME, 'no-updates');
              return { projected: false, reason: 'no-updates' };
            }
            if (mirrored) {
              incrementHeadMirrorGuardRejection();
              span.setAttribute(ATTR_HEAD_MIRROR_OUTCOME, 'superseded');
              return { projected: false, reason: 'superseded' };
            }

            const { mdText, replayedRows } = await redactingDbFailure(this.db, () =>
              this.deriveHead(docId, projectionEpoch, seq),
            );
            span.setAttribute(ATTR_HEAD_MIRROR_REPLAY_ROWS, replayedRows);
            const written = await redactingDbFailure(this.db, () =>
              writeHeadMirrorRow(this.db, { docId, epoch: projectionEpoch, seq, mdText }, commit),
            );
            if (!written) {
              span.setAttribute(ATTR_HEAD_MIRROR_OUTCOME, 'superseded');
              return { projected: false, reason: 'superseded' };
            }
            this.onProjected?.(docId, new TextEncoder().encode(mdText).byteLength, {
              epoch: projectionEpoch,
              seq,
            });
            span.setAttribute(ATTR_HEAD_MIRROR_OUTCOME, 'projected');
            return { projected: true, epoch: projectionEpoch, seq };
          } catch (error) {
            if (!isCloseCancellation(this.db, error)) throw error;
            span.setAttribute(ATTR_HEAD_MIRROR_OUTCOME, 'aborted');
            return { projected: false, reason: 'aborted' };
          }
        },
      );
      this.failureStreak.delete(docId);
      return outcome;
    } catch (error) {
      return this.reportFailure(docId, epoch, error);
    } finally {
      release?.();
    }
  }

  private reportFailure(
    docId: DocId,
    epoch: string | undefined,
    error: unknown,
  ): HeadMirrorOutcome {
    incrementHeadMirrorProjectionError();
    const failures = (this.failureStreak.get(docId) ?? 0) + 1;
    this.failureStreak.set(docId, failures);
    const concurrent = this.pending.get(docId);
    const retryInMs =
      concurrent?.timer || !this.retriesOnItsOwn(error) ? null : this.retryDelay(failures);
    log.warn(
      { docId, epoch, failures, retryInMs, err: dbErrorFields(error) },
      'head mirror projection failed',
    );
    if (!this.stopped) {
      this.pending.set(docId, {
        timer:
          concurrent?.timer ?? (retryInMs === null ? null : this.scheduleRetry(docId, retryInMs)),
        deadline: concurrent?.deadline ?? Date.now() + this.maxWaitMs,
        retryNow: failures === 1,
      });
    }
    return { projected: false, reason: 'error', error };
  }

  private retriesOnItsOwn(error: unknown): boolean {
    return !(
      this.stopped ||
      this.db.closed ||
      error instanceof StoredPayloadIntegrityError ||
      isDeterministicDataFailure(error)
    );
  }

  private retryDelay(failures: number): number {
    return Math.min(
      RETRY_CEILING_MS,
      Math.max(this.trailingMs, RETRY_FLOOR_MS) * 2 ** (failures - 1),
    );
  }

  private scheduleRetry(docId: DocId, delayMs: number): ReturnType<typeof setTimeout> {
    const timer = setTimeout(() => {
      if (!this.db.closed) void this.project(docId);
    }, delayMs);
    timer.unref?.();
    return timer;
  }

  private awaitRegistration(input: HeadMirrorAppendInput): void {
    if (this.stopped || !this.registry.onChange) return;
    this.awaitingRegistration.delete(input.docId);
    if (this.awaitingRegistration.size >= MAX_AWAITING_REGISTRATION) {
      const [oldest] = this.awaitingRegistration.keys();
      if (oldest !== undefined) this.awaitingRegistration.delete(oldest);
      if (this.evictedAwaiting++ === 0) queueMicrotask(() => this.reportEvictions());
    }
    this.awaitingRegistration.set(input.docId, input);
    this.unwatchRegistry ??= this.registry.onChange(() => this.registryChanged());
  }

  private reportEvictions(): void {
    log.warn(
      { evicted: this.evictedAwaiting, limit: MAX_AWAITING_REGISTRATION },
      'head mirror stopped waiting for pages to register; the next boot sweep projects them',
    );
    this.evictedAwaiting = 0;
  }

  private registryChanged(): void {
    for (const [docId, input] of Array.from(this.awaitingRegistration)) {
      const target = this.resolveTarget(docId);
      if (!target.ok && target.reason === 'unregistered') continue;
      this.awaitingRegistration.delete(docId);
      this.recordAppend(input).catch((error: unknown) => {
        log.warn(
          { docId, err: dbErrorFields(error) },
          'head mirror could not schedule a page once it registered',
        );
      });
    }
    if (this.awaitingRegistration.size > 0) return;
    this.unwatchRegistry?.();
    this.unwatchRegistry = undefined;
  }

  private clearPending(docId: DocId): void {
    const existing = this.pending.get(docId);
    if (existing?.timer) clearTimeout(existing.timer);
    this.pending.delete(docId);
  }

  private resolveTarget(docId: DocId): ProjectionTarget {
    const name = this.registry.pathForId(docId);
    if (name === undefined) return { ok: false, reason: 'unregistered' };
    if (isSystemDoc(name)) return { ok: false, reason: 'not-admitted' };
    const lineage = this.registry.lookupForLoad(name);
    if (!lineage) return { ok: false, reason: 'unregistered' };
    return { ok: true, name, epoch: lineage.epoch };
  }

  private headSeq(
    docId: DocId,
    epoch: string,
  ): Promise<{ readonly seq: number; readonly mirrored: boolean }> {
    return this.db.transaction(
      (tx) => {
        const seq = readLogHead(tx, docId, epoch);
        const mirror = tx.query<{ seq: number }>(
          'SELECT seq FROM doc_md_heads WHERE doc_id = ? AND epoch = ?',
          [docId, epoch],
        ).rows[0];
        return { seq, mirrored: mirror !== undefined && Number(mirror.seq) >= seq };
      },
      { mode: 'deferred' },
    );
  }

  private async deriveHead(
    docId: DocId,
    epoch: string,
    throughSeq: number,
  ): Promise<{ mdText: string; replayedRows: number }> {
    return deriveStoredHead(this.db, docId, epoch, throughSeq, 'search-projection');
  }
}
