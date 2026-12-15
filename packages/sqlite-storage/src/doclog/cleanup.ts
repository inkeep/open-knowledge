import { type DocumentPath, storedDocumentPath } from '@inkeep/openknowledge-core';
import { traceOperation } from '@inkeep/openknowledge-server/operation-tracing';
import { type DocId, getLogger } from '@inkeep/openknowledge-server/storage-core';
import type { ArchivePrefixDelete } from '../archive/archive.ts';
import { docObjectPrefixesForDeletion } from '../archive/object-codec.ts';
import type { BrainDb, BrainTransaction } from '../db/contract.ts';
import { sqlDeleteHead } from '../registry/heads/head-statements.ts';
import { eraseDueAt } from './cleanup-purged.ts';
import { docHasCleanupJob } from './cleanup-restore.ts';
import { erasedItemRecorder } from './erased-items.ts';
import { readFenceToken } from './fence.ts';
import { doclogSpanOutcome } from './span-outcome.ts';

const log = getLogger('sqlite-storage:cleanup');

export const DOC_CLEANUP_EVENT = 'doclog.cleanup';

const MIB = 1024 * 1024;

const ARCHIVE_DELETE_KEYS = 1000;

const ARCHIVE_DELETE_CALLS_PER_RUN = 10;

export interface CleanupSettings {
  readonly maxRunBytes: number;
  readonly maxBatchBytes: number;
  readonly maxBatchRows: number;
}

export const DEFAULT_CLEANUP_SETTINGS: CleanupSettings = Object.freeze({
  maxRunBytes: 24 * MIB,
  maxBatchBytes: 8 * MIB,
  maxBatchRows: 4096,
});

export interface CleanupJob {
  readonly brainId: string;
  readonly docId: DocId;
}

export type CleanupParkCause = 'repeated-errors';

export type CleanupRefusal = 'fence-token' | 'stale';

export type CleanupStep = 'started' | 'erased-archive' | 'erased-batch' | 'erased';

export type CleanupStepObserver = (step: CleanupStep, job: CleanupJob) => void | Promise<void>;

export interface CleanupTotals {
  readonly objects: number;
  readonly batches: number;
  readonly rows: number;
  readonly keyframes: number;
  readonly bytes: number;
}

export type CleanupRun =
  | {
      readonly outcome: 'idle';
      readonly reason: 'not-due' | 'not-deleted' | 'parked' | 'unsettled';
    }
  | ({ readonly outcome: 'progressed'; readonly job: CleanupJob } & CleanupTotals)
  | ({ readonly outcome: 'erased'; readonly job: CleanupJob } & CleanupTotals)
  | { readonly outcome: 'unavailable'; readonly job: CleanupJob }
  | { readonly outcome: 'refused'; readonly job: CleanupJob; readonly reason: CleanupRefusal };

export interface PageEraseGate {
  readonly settledSql: string;
  readonly onErased: (tx: BrainTransaction, docId: string) => void;
}

export interface CleanupOptions {
  readonly db: Pick<BrainDb, 'transaction' | 'now' | 'rebuildGuard'>;
  readonly archive: ArchivePrefixDelete;
  readonly leaseKey: string;
  readonly docId: DocId;
  readonly now?: () => number;
  readonly settings?: CleanupSettings;
  readonly onStep?: CleanupStepObserver;
  readonly gate?: PageEraseGate;
  readonly recordsErasedItems?: boolean;
}

interface CleanupDocState {
  readonly brain_id: string;
  readonly deleted_at: number | null;
  readonly restorable_until: number | null;
}

interface JobRow {
  readonly retry_at: number | null;
  readonly parked: CleanupParkCause | null;
}

type CleanupPlan =
  | { readonly planned: true; readonly job: CleanupJob; readonly fenceToken: number | null }
  | { readonly planned: false; readonly run: CleanupRun };

function planCleanup(tx: BrainTransaction, options: CleanupOptions, now: number): CleanupPlan {
  const { docId } = options;
  const state = tx.query<CleanupDocState>(
    'SELECT brain_id, deleted_at, restorable_until FROM docs WHERE doc_id = ?',
    [docId],
  ).rows[0];
  if (state === undefined || state.deleted_at === null) {
    return { planned: false, run: { outcome: 'idle', reason: 'not-deleted' } };
  }
  if (
    now <
    eraseDueAt({
      deletedAt: Number(state.deleted_at),
      restorableUntil: state.restorable_until === null ? null : Number(state.restorable_until),
    })
  ) {
    return { planned: false, run: { outcome: 'idle', reason: 'not-due' } };
  }
  const job = tx.query<JobRow>('SELECT retry_at, parked FROM doc_cleanup WHERE doc_id = ?', [docId])
    .rows[0];
  if (job === undefined) {
    if (
      options.gate !== undefined &&
      tx.query(`SELECT 1 FROM docs d WHERE d.doc_id = ? AND (${options.gate.settledSql})`, [docId])
        .rows.length === 0
    )
      return { planned: false, run: { outcome: 'idle', reason: 'unsettled' } };
    tx.query('INSERT INTO doc_cleanup (doc_id) VALUES (?)', [docId]);
  } else if (job.parked !== null) {
    if (job.retry_at !== null && Number(job.retry_at) > now) {
      return { planned: false, run: { outcome: 'idle', reason: 'parked' } };
    }
    tx.query('UPDATE doc_cleanup SET parked = NULL WHERE doc_id = ?', [docId]);
  }
  sqlDeleteHead(tx, docId);
  return {
    planned: true,
    fenceToken: readFenceToken(tx, options.leaseKey),
    job: { brainId: state.brain_id, docId },
  };
}

interface CleanupContext {
  readonly db: Pick<BrainDb, 'transaction' | 'now' | 'rebuildGuard'>;
  readonly archive: ArchivePrefixDelete;
  readonly leaseKey: string;
  readonly job: CleanupJob;
  readonly fenceToken: number | null;
  readonly now: () => number;
  readonly recordsErasedItems: boolean;
  readonly settings: CleanupSettings;
  readonly onStep: CleanupStepObserver | undefined;
  readonly gate: PageEraseGate | undefined;
  readonly totals: {
    objects: number;
    batches: number;
    rows: number;
    keyframes: number;
    bytes: number;
  };
}

function eraseRefusal(tx: BrainTransaction, ctx: CleanupContext): CleanupRefusal | undefined {
  if (readFenceToken(tx, ctx.leaseKey) !== ctx.fenceToken) return 'fence-token';
  if (!docHasCleanupJob(tx, ctx.job.docId)) return 'stale';
  return undefined;
}

interface HistoryRow {
  readonly epoch: string;
  readonly seq: number;
  readonly total_bytes: number;
}

function pickHistory(
  tx: BrainTransaction,
  table: 'doc_updates' | 'doc_keyframes',
  docId: DocId,
  settings: CleanupSettings,
): HistoryRow[] {
  const seq = table === 'doc_updates' ? 'seq' : 'upto_seq';
  const rows = tx.query<HistoryRow>(
    `SELECT epoch, ${seq} AS seq, total_bytes FROM ${table} WHERE doc_id = ?
      ORDER BY epoch, ${seq} LIMIT ?`,
    [docId, settings.maxBatchRows],
  ).rows;
  const chosen: HistoryRow[] = [];
  let bytes = 0;
  for (const row of rows) {
    chosen.push(row);
    bytes += Number(row.total_bytes);
    if (bytes >= settings.maxBatchBytes) break;
  }
  return chosen;
}

function eraseHistory(
  tx: BrainTransaction,
  table: 'doc_updates' | 'doc_keyframes',
  docId: DocId,
  chosen: readonly HistoryRow[],
): number {
  const chunks = table === 'doc_updates' ? 'doc_update_chunks' : 'doc_keyframe_chunks';
  const seq = table === 'doc_updates' ? 'seq' : 'upto_seq';
  const throughByEpoch = new Map<string, number>();
  let bytes = 0;
  for (const row of chosen) {
    throughByEpoch.set(row.epoch, Math.max(throughByEpoch.get(row.epoch) ?? 0, Number(row.seq)));
    bytes += Number(row.total_bytes);
  }
  for (const [epoch, through] of throughByEpoch) {
    const position = [docId, epoch, through];
    tx.query(`DELETE FROM ${chunks} WHERE doc_id = ? AND epoch = ? AND ${seq} <= ?`, position);
    tx.query(`DELETE FROM ${table} WHERE doc_id = ? AND epoch = ? AND ${seq} <= ?`, position);
    if (table === 'doc_updates') {
      const erased = chosen
        .filter((row) => row.epoch === epoch)
        .reduce((sum, row) => sum + Number(row.total_bytes), 0);
      tx.query(
        'UPDATE doc_log_state SET live_bytes = MAX(0, live_bytes - ?) WHERE doc_id = ? AND epoch = ?',
        [erased, docId, epoch],
      );
    }
  }
  return bytes;
}

type EraseBatch =
  | {
      readonly ok: true;
      readonly rows: number;
      readonly keyframes: number;
      readonly bytes: number;
      readonly historyLeft: boolean;
    }
  | { readonly ok: false; readonly reason: CleanupRefusal };

function eraseBatch(tx: BrainTransaction, ctx: CleanupContext): EraseBatch {
  const refusal = eraseRefusal(tx, ctx);
  if (refusal !== undefined) return { ok: false, reason: refusal };
  const { docId } = ctx.job;
  const rows = pickHistory(tx, 'doc_updates', docId, ctx.settings);
  const keyframes = pickHistory(tx, 'doc_keyframes', docId, ctx.settings);
  const bytes =
    eraseHistory(tx, 'doc_updates', docId, rows) +
    eraseHistory(tx, 'doc_keyframes', docId, keyframes);
  tx.query('UPDATE doc_cleanup SET purged_bytes = purged_bytes + ? WHERE doc_id = ?', [
    bytes,
    docId,
  ]);
  const left = tx.query<{ left: number }>(
    `SELECT EXISTS (SELECT 1 FROM doc_updates WHERE doc_id = ?)
         OR EXISTS (SELECT 1 FROM doc_keyframes WHERE doc_id = ?) AS left`,
    [docId, docId],
  ).rows[0];
  return {
    ok: true,
    rows: rows.length,
    keyframes: keyframes.length,
    bytes,
    historyLeft: Number(left?.left) === 1,
  };
}

const DOC_NAME = `WITH RECURSIVE up(folder_id, path, depth) AS (
    SELECT d.parent_folder_id, d.name, 0 FROM docs d WHERE d.doc_id = ?
    UNION ALL
    SELECT f.parent_folder_id, f.name || '/' || up.path, up.depth + 1
      FROM folders f JOIN up ON f.folder_id = up.folder_id
     WHERE up.depth < 1024
  ) SELECT path FROM up WHERE folder_id IS NULL`;

export function removedPageEntryName(
  tx: BrainTransaction,
  docId: string,
): DocumentPath | undefined {
  const name = tx.query<{ path: string }>(DOC_NAME, [docId]).rows[0]?.path;
  if (name === undefined) return undefined;
  const sharedName = tx.query(
    `SELECT 1 FROM docs other JOIN docs erased ON erased.doc_id = ?
      WHERE other.doc_id <> erased.doc_id AND other.name = erased.name
        AND other.parent_folder_id IS erased.parent_folder_id LIMIT 1`,
    [docId],
  ).rows;
  return sharedName.length > 0 ? undefined : storedDocumentPath(name);
}

function eraseRemovedPageEntry(tx: BrainTransaction, docId: DocId, brainId: string): void {
  const name = removedPageEntryName(tx, docId);
  if (name === undefined) return;
  tx.query(
    "DELETE FROM removed_docs_journal WHERE brain_id = ? AND doc_name = ? AND kind = 'deleted'",
    [brainId, name],
  );
}

const PAGE_TABLES = [
  'doc_md_chunks',
  'doc_md_heads',
  'search_jobs',
  'recent_writes',
  'doc_archive_objects',
  'doc_seal_attempts',
  'doc_prune_attempts',
  'doc_log_state',
  'lg_mirror_wait',
  'lg_backfill_retry',
  'catalog_events',
] as const;

function eraseRow(tx: BrainTransaction, ctx: CleanupContext): CleanupRefusal | undefined {
  const refusal = eraseRefusal(tx, ctx);
  if (refusal !== undefined) return refusal;
  const { docId, brainId } = ctx.job;
  for (const entity of [
    'document',
    'document-head',
    'document-log',
    'search-job',
    'link-index',
  ] as const)
    tx.wrote(entity);
  if (ctx.recordsErasedItems) erasedItemRecorder(tx, ctx.now()).record('document', docId);
  tx.query('DELETE FROM comment_threads WHERE doc_id = ?', [docId]);
  eraseRemovedPageEntry(tx, docId, brainId);
  for (const table of PAGE_TABLES) tx.query(`DELETE FROM ${table} WHERE doc_id = ?`, [docId]);
  tx.query('DELETE FROM doc_cleanup WHERE doc_id = ?', [docId]);
  tx.query('DELETE FROM docs WHERE doc_id = ?', [docId]);
  ctx.gate?.onErased(tx, docId);
  return undefined;
}

function spent(ctx: CleanupContext): boolean {
  return ctx.totals.bytes >= ctx.settings.maxRunBytes;
}

async function eraseArchive(ctx: CleanupContext): Promise<CleanupRun | undefined> {
  const { job } = ctx;
  const prefixes = docObjectPrefixesForDeletion({ project: job.brainId, doc: job.docId });
  let remainingCalls = ARCHIVE_DELETE_CALLS_PER_RUN;
  for (const prefix of prefixes) {
    for (;;) {
      if (remainingCalls === 0) return { outcome: 'progressed', job, ...ctx.totals };
      remainingCalls--;
      const deleted = await ctx.archive.deletePrefix(prefix, ARCHIVE_DELETE_KEYS, '/');
      if (!deleted.ok) return { outcome: 'unavailable', job };
      ctx.totals.objects += deleted.deleted;
      if (!deleted.more) break;
    }
  }
  await ctx.onStep?.('erased-archive', job);
  return undefined;
}

async function eraseStage(ctx: CleanupContext): Promise<CleanupRun> {
  const { db, job } = ctx;
  const archived = await eraseArchive(ctx);
  if (archived !== undefined) return archived;
  for (;;) {
    const batch = await db.transaction((tx) => eraseBatch(tx, ctx), { mode: 'immediate' });
    if (!batch.ok) return { outcome: 'refused', job, reason: batch.reason };
    ctx.totals.batches += 1;
    ctx.totals.rows += batch.rows;
    ctx.totals.keyframes += batch.keyframes;
    ctx.totals.bytes += batch.bytes;
    await ctx.onStep?.('erased-batch', job);
    if (!batch.historyLeft) break;
    if (spent(ctx)) return { outcome: 'progressed', job, ...ctx.totals };
  }
  const refusal = await db.transaction((tx) => eraseRow(tx, ctx), { mode: 'immediate' });
  if (refusal !== undefined) return { outcome: 'refused', job, reason: refusal };
  db.rebuildGuard?.forget(job.docId);
  await ctx.onStep?.('erased', job);
  return { outcome: 'erased', job, ...ctx.totals };
}

export async function cleanupDocument(options: CleanupOptions): Promise<CleanupRun> {
  return traceOperation('doclog.cleanup', {}, async (span) => {
    const result = await cleanupDocumentInner(options);
    span.set({ doclog_result: result.outcome, outcome: doclogSpanOutcome(result.outcome) });
    if (result.outcome === 'erased' || result.outcome === 'progressed') {
      span.set({ rows: result.rows, bytes: result.bytes });
    }
    return result;
  });
}

async function cleanupDocumentInner(options: CleanupOptions): Promise<CleanupRun> {
  const { db, leaseKey, archive } = options;
  const now = options.now ?? db.now;
  const startedAt = now();
  const plan = await db.transaction((tx) => planCleanup(tx, options, startedAt), {
    mode: 'immediate',
  });
  if (!plan.planned) return plan.run;
  const { job } = plan;
  const ctx: CleanupContext = {
    db,
    archive,
    leaseKey,
    job,
    fenceToken: plan.fenceToken,
    now,
    recordsErasedItems: options.recordsErasedItems ?? true,
    settings: options.settings ?? DEFAULT_CLEANUP_SETTINGS,
    onStep: options.onStep,
    gate: options.gate,
    totals: { objects: 0, batches: 0, rows: 0, keyframes: 0, bytes: 0 },
  };
  await options.onStep?.('started', job);
  const run = await eraseStage(ctx);
  reportCleanup(run, job, Math.max(0, now() - startedAt));
  return run;
}

function reportCleanup(run: CleanupRun, job: CleanupJob, durationMs: number): void {
  const fields = {
    event: DOC_CLEANUP_EVENT,
    outcome: run.outcome,
    docId: job.docId,
    ...(run.outcome === 'erased' || run.outcome === 'progressed'
      ? {
          objects: run.objects,
          batches: run.batches,
          rows: run.rows,
          keyframes: run.keyframes,
          bytes: run.bytes,
        }
      : {}),
    ...('reason' in run ? { reason: run.reason } : {}),
    durationMs,
  };
  if (run.outcome === 'erased') log.info(fields, 'deleted document erased');
  else if (run.outcome === 'progressed') log.info(fields, 'deleted document erase progressed');
  else if (run.outcome === 'refused' || run.outcome === 'unavailable') {
    log.warn(fields, 'deleted document erase did not finish');
  }
}
