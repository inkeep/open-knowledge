import { parseBrainSkillBundleDoc, type SearchSuccess } from '@inkeep/openknowledge-core';
import { SearchIndexBuildingError } from '@inkeep/openknowledge-core/public-api/search-refused';
import type { SearchService } from '@inkeep/openknowledge-server/brain-runtime';
import {
  extractPageTitle,
  getLogger,
  isSystemDoc,
  parseDocId,
} from '@inkeep/openknowledge-server/storage-runtime';
import {
  type BrainDb,
  type BrainTransaction,
  type BrainTransactionOptions,
  derivedTransaction,
  type Synchronous,
} from './db/contract.ts';
import { dbErrorFields } from './db/error-fields.ts';
import { jsonArrayBatches } from './db/json-batches.ts';
import { LINK_PAGE_STATE } from './db/link-page-state.ts';
import { clearPageLinks } from './link-tables/catalog.ts';
import { LIVE_RENAME_WAITS_SQL, releaseRenameWait } from './link-tables/rename-wait.ts';
import { rewritePageLinks, skillLinkSources } from './link-tables/writer.ts';
import {
  DEFAULT_MAX_WAIT_MS,
  DEFAULT_TRAILING_MS,
  deriveStoredHead,
  type MirroredHeadInput,
  traceHeadMirrorWrite,
  writeHeadMirrorTransaction,
  writeMirroredHead,
} from './persistence/head-mirror.ts';
import {
  readMarkdownChunks,
  type StoredMarkdownHead,
  StoredMarkdownManifestError,
} from './persistence/payloads.ts';
import { RebuildRefusedError } from './persistence/rebuild-guard.ts';
import { sqlDeleteHead } from './registry/heads/head-statements.ts';
import {
  SEARCH_JOB_MAX_ATTEMPTS,
  SEARCH_JOB_QUARANTINE_MS,
  sqlClaimSearchJob,
  sqlEnqueueSearchJob,
  sqlEnqueueSearchJobs,
  sqlFinishSearchJob,
  sqlRetrySearchJob,
} from './registry/search-jobs/search-job-statements.ts';

import {
  documentPathSql,
  documentPathsSql,
  headDocumentPathSql,
  linkRewritePagePathSql,
  runSearchQuery,
  searchSuccess,
} from './search-query.ts';

const log = getLogger('sqlite-storage:search-projection');

export interface SearchDebounce {
  readonly trailingMs: number;
  readonly maxWaitMs: number;
}

export const DEFAULT_SEARCH_DEBOUNCE: SearchDebounce = {
  trailingMs: DEFAULT_TRAILING_MS,
  maxWaitMs: DEFAULT_MAX_WAIT_MS,
};

interface SearchJob {
  doc_id: string;
  epoch: string;
  through_seq: number;
  generation: string;
  attempts: number;
}

const MIRROR_LANE_BATCH = 128;
const ALARM_SCHEDULING = { alarmScheduling: true } as const;
const LIVE_DOCUMENT_SQL =
  'SELECT doc_id FROM docs WHERE doc_id=? AND current_epoch=? AND deleted_at IS NULL';

function yieldToEventLoop(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, 0));
}

class CorruptStoredHeadError extends Error {
  constructor(docId: string, cause: unknown) {
    super(`Stored markdown head for ${docId} failed validation and was discarded for replay`, {
      cause,
    });
    this.name = 'CorruptStoredHeadError';
  }
}

function linkRewritablePath(
  current: { readonly path: string } | undefined,
): current is { readonly path: string } {
  return current !== undefined && !isSystemDoc(current.path);
}

function admittedPath(current: { readonly path: string } | undefined): boolean {
  return linkRewritablePath(current) && parseBrainSkillBundleDoc(current.path)?.kind !== 'skill';
}

export function searchAdmitted(tx: BrainTransaction, docId: string, epoch: string): boolean {
  return admittedPath(tx.query<{ path: string }>(documentPathSql, [docId, epoch]).rows[0]);
}

export function linkSourceAdmitted(tx: BrainTransaction, docId: string, epoch: string): boolean {
  return (
    searchAdmitted(tx, docId, epoch) || (skillLinkSources(tx) && headAdmitted(tx, docId, epoch))
  );
}

export function headAdmitted(tx: BrainTransaction, docId: string, epoch: string): boolean {
  return linkRewritablePath(
    tx.query<{ path: string }>(headDocumentPathSql, [docId, epoch]).rows[0],
  );
}

export function searchAdmittedDocuments(
  tx: BrainTransaction,
  documents: readonly { readonly docId: string; readonly epoch: string }[],
): ReadonlySet<string> {
  const admitted = new Set<string>();
  for (const batch of jsonArrayBatches(documents.map(({ docId, epoch }) => [docId, epoch])))
    for (const row of tx.query<{ doc_id: string; path: string }>(documentPathsSql, [batch]).rows)
      if (admittedPath(row)) admitted.add(row.doc_id);
  return admitted;
}

export function linkRewriteAdmitted(tx: BrainTransaction, docId: string, epoch: string): boolean {
  return linkRewritablePath(
    tx.query<{ path: string }>(linkRewritePagePathSql, [docId, epoch]).rows[0],
  );
}

export interface HeadMirrorState {
  readonly epoch: string;
  readonly headSeq: number;
  readonly deleted: boolean;
  readonly mirrorLags: boolean;
}

export function readHeadMirrorState(
  tx: BrainTransaction,
  docId: string,
): HeadMirrorState | undefined {
  const row = tx.query<{
    epoch: string;
    deleted_at: unknown;
    head_seq: number | null;
    mirror_epoch: string | null;
    mirror_seq: number | null;
  }>(
    `SELECT d.current_epoch AS epoch, d.deleted_at, s.head_seq,
        m.epoch AS mirror_epoch, m.seq AS mirror_seq
       FROM docs d
       LEFT JOIN doc_log_state s ON s.doc_id = d.doc_id AND s.epoch = d.current_epoch
       LEFT JOIN doc_md_heads m ON m.doc_id = d.doc_id
      WHERE d.doc_id = ?`,
    [docId],
  ).rows[0];
  if (row === undefined) return undefined;
  const headSeq = Number(row.head_seq ?? 0);
  return {
    epoch: row.epoch,
    headSeq,
    deleted: row.deleted_at !== null,
    mirrorLags:
      headSeq > 0 && (row.mirror_epoch !== row.epoch || Number(row.mirror_seq ?? 0) < headSeq),
  };
}

function linksUnmirrored(tx: BrainTransaction, docId: string): boolean {
  return (
    tx.query('SELECT 1 FROM lg_doc WHERE doc_id=? AND indexed=?', [
      docId,
      LINK_PAGE_STATE.unmirrored,
    ]).rowCount > 0
  );
}

function dropHead(tx: BrainTransaction, docId: string): void {
  sqlDeleteHead(tx, docId);
  clearPageLinks(tx, docId);
}

export function reconcileMovedHeadMirrors(
  tx: BrainTransaction,
  docIds: readonly string[],
  now: number,
): void {
  for (const docId of docIds) {
    const head = readHeadMirrorState(tx, docId);
    if (head === undefined) {
      dropHead(tx, docId);
      continue;
    }
    if (!headAdmitted(tx, docId, head.epoch)) {
      dropHead(tx, docId);
      if (!head.deleted) releaseRenameWait(tx, docId, head.epoch);
      continue;
    }
    const searchable = linkSourceAdmitted(tx, docId, head.epoch);
    if (!searchable) {
      clearPageLinks(tx, docId);
      releaseRenameWait(tx, docId, head.epoch);
    }
    if (head.mirrorLags || (searchable && head.headSeq > 0 && linksUnmirrored(tx, docId)))
      HeadMirrorProjection.enqueue(tx, docId, head.epoch, head.headSeq, now);
  }
}

export function enqueueRevivedHeads(
  tx: BrainTransaction,
  docIds: readonly string[],
  now: number,
): void {
  for (const docId of docIds) {
    const head = readHeadMirrorState(tx, docId);
    if (head?.mirrorLags && !head.deleted && headAdmitted(tx, docId, head.epoch))
      HeadMirrorProjection.enqueue(tx, docId, head.epoch, head.headSeq, now);
  }
}

export function reconcileRevivedRenameWaits(
  tx: BrainTransaction,
  docIds: readonly string[],
  now: number,
): void {
  for (const batch of jsonArrayBatches(docIds)) {
    const waiting = tx.query<{ doc_id: string }>(
      `SELECT p.doc_id ${LIVE_RENAME_WAITS_SQL}
        AND p.doc_id IN (SELECT value FROM json_each(?))`,
      [batch],
    ).rows;
    reconcileMovedHeadMirrors(
      tx,
      waiting.map(({ doc_id }) => doc_id),
      now,
    );
  }
}

export function searchDocumentTitle(chunks: readonly { readonly mdText: string }[]): string {
  const first = chunks[0];
  if (!first) return '';
  const fromFirstChunk = extractPageTitle(first.mdText, '');
  if (fromFirstChunk || chunks.length === 1) return fromFirstChunk;
  return extractPageTitle(chunks.map((chunk) => chunk.mdText).join(''), '');
}

export interface HeadMirrorProjectionBatching {
  readonly jobsPerAlarm?: number;
  readonly jobBatch?: number;
  readonly mirrorWriteBatch?: number;
  readonly jobLog?: 'per-job' | 'per-batch' | 'failures';
  readonly sliceMs?: number;
  readonly stopOnMirrorSlice?: boolean;
}

export interface HeadMirrorProjectionOptions extends HeadMirrorProjectionBatching {
  readonly derivedCommits?: boolean;
  readonly yieldToWrites?: () => Promise<number>;
}

interface MirrorHeadInput extends Omit<MirroredHeadInput, 'docId'> {
  readonly docId: string;
}

interface PreparedSearchJob {
  readonly job: SearchJob;
  readonly live: boolean;
  readonly admitted: boolean;
  readonly head: { readonly mdText: string; readonly replayedRows: number } | undefined;
  readonly quarantined?: true;
  readonly indexed: { chunks: number; derivedHead: boolean; linkRowsWritten: number };
}

function replayedRowsOf(heads: readonly { readonly replayedRows: number }[]): number {
  return heads.reduce((rows, head) => rows + head.replayedRows, 0);
}

export class HeadMirrorProjection {
  protected readonly db: BrainDb;
  private readonly jobsPerAlarm: number;
  private readonly jobBatch: number;
  private readonly mirrorWriteBatch: number;
  private readonly jobLog: NonNullable<HeadMirrorProjectionBatching['jobLog']>;
  private readonly sliceMs: number | undefined;
  private readonly stopOnMirrorSlice: boolean;
  private readonly derivedCommits: boolean;
  private readonly yieldToWrites: (() => Promise<number>) | undefined;
  private finishMsPerJob = 0;
  private writeMsPerHead = 0;
  private claiming = true;

  constructor(db: BrainDb, options: HeadMirrorProjectionOptions = {}) {
    this.db = db;
    this.jobsPerAlarm = options.jobsPerAlarm ?? 8;
    this.jobBatch = options.jobBatch ?? 1;
    this.mirrorWriteBatch = options.mirrorWriteBatch ?? 1;
    this.jobLog = options.jobLog ?? 'per-job';
    this.sliceMs = options.sliceMs;
    this.stopOnMirrorSlice = options.stopOnMirrorSlice === true;
    this.derivedCommits = options.derivedCommits === true;
    this.yieldToWrites = options.yieldToWrites;
  }

  private commit<T>(
    fn: (tx: BrainTransaction) => Synchronous<T>,
    options: Omit<BrainTransactionOptions, 'durability'> = {},
  ): Promise<T> {
    return this.derivedCommits
      ? derivedTransaction(this.db, fn, options)
      : this.db.transaction(fn, options);
  }

  private async yieldToWork(): Promise<number> {
    await yieldToEventLoop();
    return (await this.yieldToWrites?.()) ?? 0;
  }

  stopClaiming(): void {
    this.claiming = false;
  }

  private writeMirroredHead(tx: BrainTransaction, input: MirrorHeadInput): number | undefined {
    const head = { ...input, docId: parseDocId(input.docId) };
    if (linkSourceAdmitted(tx, input.docId, input.epoch))
      return writeMirroredHead(tx, head, this.db.now());
    if (!writeHeadMirrorTransaction(tx, head)) return undefined;
    clearPageLinks(tx, input.docId);
    releaseRenameWait(tx, input.docId, input.epoch);
    return 0;
  }

  private sliceSpent(since: number, pendingWriteMs: number): boolean {
    return this.sliceMs !== undefined && performance.now() - since + pendingWriteMs >= this.sliceMs;
  }

  static enqueueMany(
    tx: BrainTransaction,
    heads: readonly { readonly docId: string; readonly epoch: string; readonly headSeq: number }[],
    now: number,
    debounce: SearchDebounce = DEFAULT_SEARCH_DEBOUNCE,
  ): void {
    sqlEnqueueSearchJobs(
      tx,
      heads.map((head) => ({ docId: head.docId, epoch: head.epoch, throughSeq: head.headSeq })),
      { now, availableAt: now + debounce.trailingMs, deadline: now + debounce.maxWaitMs },
    );
  }

  static enqueue(
    tx: BrainTransaction,
    docId: string,
    epoch: string,
    throughSeq: number,
    now: number,
    debounce: SearchDebounce = DEFAULT_SEARCH_DEBOUNCE,
  ): void {
    sqlEnqueueSearchJob(tx, {
      docId,
      epoch,
      throughSeq,
      now,
      availableAt: now + debounce.trailingMs,
      deadline: now + debounce.maxWaitMs,
    });
  }

  protected indexStoredHead(
    _tx: BrainTransaction,
    _job: SearchJob,
    _stored: StoredMarkdownHead,
  ): void {}

  protected discardIndexedHead(_tx: BrainTransaction, _docId: string): void {}

  protected markQueueDrained?(tx: BrainTransaction): void;

  async mirrorLaggingHeads(): Promise<{ mirrored: number; failed: number }> {
    const started = performance.now();
    const lagging = await this.db.transaction(
      (tx) =>
        tx.query<{ doc_id: string; epoch: string; through_seq: number }>(
          `SELECT j.doc_id, j.epoch, j.through_seq FROM search_jobs j
             JOIN docs d ON d.doc_id = j.doc_id AND d.current_epoch = j.epoch AND d.deleted_at IS NULL
             LEFT JOIN doc_md_heads m ON m.doc_id = j.doc_id AND m.epoch = j.epoch
            WHERE j.available_at <= ? AND j.attempts <= ? AND (m.seq IS NULL OR m.seq < j.through_seq)
            ORDER BY j.available_at, j.doc_id LIMIT ?`,
          [this.db.now(), SEARCH_JOB_MAX_ATTEMPTS, MIRROR_LANE_BATCH],
        ).rows,
      { mode: 'deferred' },
    );
    let mirrored = 0;
    let failed = 0;
    let linkRowsWritten = 0;
    let waitedForWritesMs = 0;
    const countWritten = (linkRows: number | undefined): void => {
      if (linkRows === undefined) return;
      mirrored++;
      linkRowsWritten += linkRows;
    };
    const leftLane = (job: (typeof lagging)[number], error: unknown): void => {
      failed++;
      log.warn(
        { docId: job.doc_id, epoch: job.epoch, err: dbErrorFields(error) },
        'head mirror lane left a document for its search job',
      );
    };
    const writeHead = (
      tx: BrainTransaction,
      { job, mdText }: { job: (typeof lagging)[number]; mdText: string },
    ): number | undefined =>
      headAdmitted(tx, job.doc_id, job.epoch)
        ? this.writeMirroredHead(tx, {
            docId: job.doc_id,
            epoch: job.epoch,
            seq: job.through_seq,
            mdText,
          })
        : undefined;
    type DerivedHead = { job: (typeof lagging)[number]; mdText: string; replayedRows: number };
    const commitHeads = (heads: readonly DerivedHead[]) =>
      traceHeadMirrorWrite(
        replayedRowsOf(heads),
        () => this.commit((tx) => heads.map((entry) => writeHead(tx, entry))),
        (wrote) => wrote.some((linkRows) => linkRows !== undefined),
      );
    const writeBatch = async (batch: readonly DerivedHead[]): Promise<void> => {
      try {
        const wrote = await commitHeads(batch);
        for (const linkRows of wrote) countWritten(linkRows);
      } catch (error) {
        if (batch.length === 1 && batch[0]) leftLane(batch[0].job, error);
        else {
          log.warn(
            { heads: batch.length, err: dbErrorFields(error) },
            'head mirror lane batch write failed; writing each head on its own',
          );
          for (const entry of batch) {
            try {
              const [linkRows] = await commitHeads([entry]);
              countWritten(linkRows);
            } catch (single) {
              leftLane(entry.job, single);
            }
          }
        }
      }
    };
    let derived: DerivedHead[] = [];
    let sliceStarted = performance.now();
    const writeAndYield = async (): Promise<void> => {
      const batch = derived;
      derived = [];
      if (batch.length > 0) {
        const writeStarted = performance.now();
        await writeBatch(batch);
        this.writeMsPerHead = (performance.now() - writeStarted) / batch.length;
      }
      waitedForWritesMs += await this.yieldToWork();
      sliceStarted = performance.now();
    };
    const reportYield = (remaining: number): void => {
      log.info(
        {
          mirrored,
          failed,
          lagging: lagging.length,
          remaining,
          linkRowsWritten,
          durationMs: Math.round(performance.now() - started),
          waitedForWritesMs: Math.round(waitedForWritesMs),
          yielded: true,
        },
        'head mirror lane finished',
      );
    };
    for (const [index, job] of lagging.entries()) {
      if (!this.claiming) break;
      try {
        const admitted = await this.db.transaction(
          (tx) => headAdmitted(tx, job.doc_id, job.epoch),
          { mode: 'deferred' },
        );
        if (admitted) {
          const head = await deriveStoredHead(
            this.db,
            parseDocId(job.doc_id),
            job.epoch,
            job.through_seq,
            'mirror-lagging',
          );
          derived.push({ job, mdText: head.mdText, replayedRows: head.replayedRows });
        }
      } catch (error) {
        if (!(error instanceof RebuildRefusedError)) leftLane(job, error);
      }
      const sliceReached = this.sliceSpent(sliceStarted, derived.length * this.writeMsPerHead);
      if (derived.length >= this.mirrorWriteBatch || sliceReached) {
        await writeAndYield();
        if (sliceReached && this.stopOnMirrorSlice) {
          reportYield(lagging.length - index - 1);
          return { mirrored, failed };
        }
      }
    }
    if (derived.length > 0) await writeAndYield();
    if (lagging.length > 0)
      log.info(
        {
          mirrored,
          failed,
          lagging: lagging.length,
          linkRowsWritten,
          durationMs: Math.round(performance.now() - started),
          waitedForWritesMs: Math.round(waitedForWritesMs),
        },
        'head mirror lane finished',
      );
    return { mirrored, failed };
  }

  async alarm(): Promise<void> {
    const projected = await this.projectDueJobs().then(
      () => undefined,
      (error: unknown) => ({ error }),
    );
    try {
      await this.mirrorLaggingHeads();
    } catch (laneError) {
      if (!projected) throw laneError;
      log.warn(
        { err: dbErrorFields(laneError) },
        'head mirror lane failed after a search job failed',
      );
    }
    if (projected) throw projected.error;
  }

  private async projectDueJobs(): Promise<void> {
    for (let claimed = 0; claimed < this.jobsPerAlarm && this.claiming; ) {
      const limit = Math.min(this.jobBatch, this.jobsPerAlarm - claimed);
      const claims = await this.commit((tx) => {
        const now = this.db.now();
        const due = tx.query<SearchJob>(
          'SELECT * FROM search_jobs WHERE available_at<=? ORDER BY available_at,doc_id LIMIT ?',
          [now, limit],
        ).rows;
        if (due.length === 0) {
          this.markDrainedWhenNothingOwed(tx);
          return [];
        }
        return due.map((job) => ({
          job,
          quarantined:
            sqlClaimSearchJob(tx, { docId: job.doc_id, attempts: job.attempts }, now) ===
            'quarantined',
        }));
      }, ALARM_SCHEDULING);
      if (claims.length === 0) return;
      const started = performance.now();
      const logJob = this.jobLog === 'per-job' ? log.info.bind(log) : undefined;
      let prepared: PreparedSearchJob[] = [];
      let finished = 0;
      let waitedForWritesMs = 0;
      let failure: { error: unknown } | undefined;
      const retry = (job: SearchJob): Promise<void> =>
        this.commit(
          (tx) =>
            sqlRetrySearchJob(
              tx,
              { docId: job.doc_id, generation: job.generation, attempts: job.attempts },
              this.db.now(),
            ),
          ALARM_SCHEDULING,
        );
      const reschedule = async (job: SearchJob, error: unknown): Promise<void> => {
        log.warn(
          {
            docId: job.doc_id,
            epoch: job.epoch,
            attempts: job.attempts,
            err: dbErrorFields(error),
          },
          'search projection job failed and was rescheduled',
        );
        await retry(job);
        failure ??= { error };
      };
      const finishPrepared = async (): Promise<void> => {
        const batch = prepared;
        prepared = [];
        const finishStarted = performance.now();
        const outcomes = await this.finishSearchJobs(batch);
        if (batch.length > 0)
          this.finishMsPerJob = (performance.now() - finishStarted) / batch.length;
        for (const [index, outcome] of outcomes.entries()) {
          const entry = batch[index];
          if (!entry) continue;
          const { job, indexed } = entry;
          if (outcome === undefined) {
            finished++;
            logJob?.(
              { docId: job.doc_id, epoch: job.epoch, attempts: job.attempts, ...indexed },
              'search projection job finished',
            );
            continue;
          }
          await reschedule(job, outcome);
        }
      };
      let sliceStarted = started;
      for (const { job, quarantined } of claims) {
        const batch = claimed++;
        if (quarantined) {
          log.warn(
            {
              docId: job.doc_id,
              epoch: job.epoch,
              attempts: job.attempts,
              retryAfterMs: SEARCH_JOB_QUARANTINE_MS,
            },
            'search projection job quarantined after repeated unfinished attempts',
          );
          continue;
        }
        logJob?.(
          {
            docId: job.doc_id,
            epoch: job.epoch,
            throughSeq: job.through_seq,
            attempts: job.attempts,
            batch,
          },
          'search projection job started',
        );
        try {
          prepared.push(await this.prepareSearchJob(job));
        } catch (error) {
          if (error instanceof RebuildRefusedError && error.reason === 'busy') await retry(job);
          else await reschedule(job, error);
        }
        if (this.sliceSpent(sliceStarted, prepared.length * this.finishMsPerJob)) {
          await finishPrepared();
          waitedForWritesMs += await this.yieldToWork();
          sliceStarted = performance.now();
        }
      }
      await finishPrepared();
      if (!failure) waitedForWritesMs += await this.yieldToWork();
      if (this.jobLog === 'per-batch')
        log.info(
          {
            claimed: claims.length,
            finished,
            durationMs: Math.round(performance.now() - started),
            waitedForWritesMs: Math.round(waitedForWritesMs),
          },
          'search projection batch finished',
        );
      if (failure) throw failure.error;
    }
    if (this.claiming && this.markQueueDrained)
      await this.commit((tx) => this.markDrainedWhenNothingOwed(tx), ALARM_SCHEDULING);
  }

  private markDrainedWhenNothingOwed(tx: BrainTransaction): void {
    if (!this.markQueueDrained) return;
    if (
      tx.query('SELECT doc_id FROM search_jobs WHERE attempts<=? LIMIT 1', [
        SEARCH_JOB_MAX_ATTEMPTS,
      ]).rowCount === 0
    )
      this.markQueueDrained(tx);
  }

  private async prepareSearchJob(job: SearchJob): Promise<PreparedSearchJob> {
    const live = (await this.db.query(LIVE_DOCUMENT_SQL, [job.doc_id, job.epoch])).rowCount > 0;
    const admitted =
      live &&
      linkRewritablePath(
        (await this.db.query<{ path: string }>(headDocumentPathSql, [job.doc_id, job.epoch]))
          .rows[0],
      );
    const storedSeq = admitted
      ? (
          await this.db.query<{ seq: number }>(
            'SELECT seq FROM doc_md_heads WHERE doc_id=? AND epoch=?',
            [job.doc_id, job.epoch],
          )
        ).rows[0]?.seq
      : undefined;
    const indexed = { chunks: 0, derivedHead: false, linkRowsWritten: 0 };
    let head: PreparedSearchJob['head'];
    try {
      head =
        admitted && (storedSeq === undefined || storedSeq < job.through_seq)
          ? await deriveStoredHead(
              this.db,
              parseDocId(job.doc_id),
              job.epoch,
              job.through_seq,
              'search-projection',
            )
          : undefined;
    } catch (error) {
      if (!(error instanceof RebuildRefusedError) || error.reason !== 'quarantined') throw error;
      return { job, live, admitted, head: undefined, quarantined: true, indexed };
    }
    return { job, live, admitted, head, indexed };
  }

  private projectSearchJob(
    tx: BrainTransaction,
    entry: PreparedSearchJob,
    onMirrored: () => void,
  ): Error | undefined {
    const { job, live, admitted, head, indexed } = entry;
    const projectHead = (): Error | undefined => {
      if (!live || entry.quarantined) return undefined;
      if (!headAdmitted(tx, job.doc_id, job.epoch)) {
        dropHead(tx, job.doc_id);
        if (tx.query(LIVE_DOCUMENT_SQL, [job.doc_id, job.epoch]).rowCount > 0)
          releaseRenameWait(tx, job.doc_id, job.epoch);
        return undefined;
      }
      if (!admitted)
        return new Error(`Search admission for ${job.doc_id} changed during projection`);
      if (head) {
        const linkRows = this.writeMirroredHead(tx, {
          docId: job.doc_id,
          epoch: job.epoch,
          seq: job.through_seq,
          mdText: head.mdText,
        });
        if (linkRows !== undefined) onMirrored();
        indexed.linkRowsWritten = linkRows ?? 0;
      }
      if (!searchAdmitted(tx, job.doc_id, job.epoch)) {
        this.discardIndexedHead(tx, job.doc_id);
        releaseRenameWait(tx, job.doc_id, job.epoch);
        return undefined;
      }
      if (!head && linksUnmirrored(tx, job.doc_id)) rewritePageLinks(tx, job.doc_id, this.db.now());
      let stored: StoredMarkdownHead | undefined;
      try {
        stored = readMarkdownChunks(tx, job.doc_id);
      } catch (error) {
        if (!(error instanceof StoredMarkdownManifestError)) throw error;
        dropHead(tx, job.doc_id);
        this.discardIndexedHead(tx, job.doc_id);
        log.warn(
          { docId: job.doc_id, epoch: job.epoch, err: dbErrorFields(error) },
          'search projection discarded a stored head that failed manifest validation',
        );
        return new CorruptStoredHeadError(job.doc_id, error);
      }
      if (!stored)
        return new Error(`Stored markdown head for ${job.doc_id} is missing after projection`);
      indexed.derivedHead = head !== undefined;
      indexed.chunks = stored.chunks.length;
      this.indexStoredHead(tx, job, stored);
      return undefined;
    };
    const failure = projectHead();
    if (!failure) sqlFinishSearchJob(tx, { docId: job.doc_id, generation: job.generation });
    return failure;
  }

  private commitSearchJobs(
    prepared: readonly PreparedSearchJob[],
  ): Promise<readonly (Error | undefined)[]> {
    let mirrored = false;
    const commit = () =>
      this.commit(
        (tx) =>
          prepared.map((entry) =>
            this.projectSearchJob(tx, entry, () => {
              mirrored = true;
            }),
          ),
        ALARM_SCHEDULING,
      );
    const heads = prepared.flatMap((entry) => (entry.head ? [entry.head] : []));
    return heads.length === 0
      ? commit()
      : traceHeadMirrorWrite(replayedRowsOf(heads), commit, () => mirrored);
  }

  private async finishSearchJobs(
    prepared: readonly PreparedSearchJob[],
  ): Promise<readonly unknown[]> {
    if (prepared.length === 0) return [];
    try {
      return await this.commitSearchJobs(prepared);
    } catch (error) {
      if (prepared.length === 1) return [error];
      log.warn(
        { jobs: prepared.length, err: dbErrorFields(error) },
        'search projection batch failed; finishing each job on its own',
      );
      const outcomes: unknown[] = [];
      for (const entry of prepared) {
        try {
          const [outcome] = await this.commitSearchJobs([entry]);
          outcomes.push(outcome);
        } catch (single) {
          outcomes.push(single);
        }
      }
      return outcomes;
    }
  }
}

export class SearchProjection extends HeadMirrorProjection implements SearchService {
  private readonly brainId: string | undefined;

  constructor(db: BrainDb, brainId?: string, options?: HeadMirrorProjectionOptions) {
    super(db, options);
    this.brainId = brainId;
  }

  async owesIndexing(): Promise<boolean> {
    const { rows } = await this.db.query('SELECT 1 FROM search_jobs WHERE attempts<=? LIMIT 1', [
      SEARCH_JOB_MAX_ATTEMPTS,
    ]);
    return rows.length > 0;
  }

  static queueUnindexedBatch(
    tx: BrainTransaction,
    now: number,
    after: string | undefined,
    pageSize: number,
  ): { queued: number; next: string | undefined } {
    const rows = tx.query<{ doc_id: string; epoch: string; head_seq: number }>(
      `SELECT d.doc_id AS doc_id, d.current_epoch AS epoch, s.head_seq AS head_seq
         FROM docs d JOIN doc_log_state s ON s.doc_id = d.doc_id AND s.epoch = d.current_epoch
        WHERE d.deleted_at IS NULL AND d.doc_id > ?
          AND NOT EXISTS (SELECT 1 FROM search_documents m WHERE m.doc_id = d.doc_id AND m.epoch = d.current_epoch)
          AND NOT EXISTS (SELECT 1 FROM search_jobs j WHERE j.doc_id = d.doc_id)
        ORDER BY d.doc_id LIMIT ?`,
      [after ?? '', pageSize],
    ).rows;
    const admitted = searchAdmittedDocuments(
      tx,
      rows.map((row) => ({ docId: row.doc_id, epoch: row.epoch })),
    );
    const unindexed = rows.filter((row) => admitted.has(row.doc_id));
    for (const row of unindexed)
      HeadMirrorProjection.enqueue(tx, row.doc_id, row.epoch, Number(row.head_seq), now);
    return {
      queued: unindexed.length,
      next: rows.length === pageSize ? rows.at(-1)?.doc_id : undefined,
    };
  }

  prewarm(): void {}

  protected override indexStoredHead(
    tx: BrainTransaction,
    job: SearchJob,
    stored: StoredMarkdownHead,
  ): void {
    tx.query('DELETE FROM search_documents WHERE doc_id=?', [job.doc_id]);
    tx.query('INSERT INTO search_documents(doc_id,epoch,seq,title) VALUES(?,?,?,?)', [
      job.doc_id,
      stored.epoch,
      stored.seq,
      searchDocumentTitle(stored.chunks),
    ]);
  }

  protected override discardIndexedHead(tx: BrainTransaction, docId: string): void {
    tx.query('DELETE FROM search_documents WHERE doc_id=?', [docId]);
  }

  protected override markQueueDrained(tx: BrainTransaction): void {
    tx.query('UPDATE brains SET search_initialized=1 WHERE search_initialized<>1');
  }

  async buildSearchResponse(
    params: Parameters<SearchService['buildSearchResponse']>[0],
  ): Promise<SearchSuccess> {
    return this.db.transaction((tx) => {
      const brains = this.brainId
        ? [this.brainId]
        : tx
            .query<{ brain_id: string }>('SELECT brain_id FROM brains LIMIT 2')
            .rows.map((row) => row.brain_id);
      if (brains.length !== 1) throw new Error('Search requires an unambiguous brain identity');
      const brainId = brains[0];
      if (!brainId) throw new Error('Search brain is missing');
      const pending =
        tx.query(
          `SELECT j.doc_id FROM search_jobs j JOIN docs d ON d.doc_id=j.doc_id WHERE d.brain_id=? AND j.attempts<=? LIMIT 1`,
          [brainId, SEARCH_JOB_MAX_ATTEMPTS],
        ).rowCount > 0;
      let ready =
        tx.query<{ search_initialized: number }>(
          'SELECT search_initialized FROM brains WHERE brain_id=?',
          [brainId],
        ).rows[0]?.search_initialized === 1;
      if (!pending && !ready) {
        tx.query('UPDATE brains SET search_initialized=1 WHERE brain_id=?', [brainId]);
        ready = true;
      }
      if (!ready) throw new SearchIndexBuildingError();
      return searchSuccess(runSearchQuery(tx, params, brainId));
    });
  }
}
