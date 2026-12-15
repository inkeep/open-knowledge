import {
  fileDependencyKeys,
  getLogger,
  incrementLinkResolveQuarantinedSource,
  incrementLinkResolveStuckChunk,
} from '@inkeep/openknowledge-server/storage-runtime';
import type { BrainDb, BrainTransaction } from '../db/contract.ts';
import { dbErrorFields } from '../db/error-fields.ts';
import { jsonArrayBatches } from '../db/json-batches.ts';
import { syncLinkCatalog } from './catalog.ts';
import {
  changedNameKeys,
  enqueueDependents,
  enqueueKeys,
  enqueueLinkDependents,
  enqueueMovedDocs,
  enqueueMovedPages,
  LINK_RESOLVE_BATCH,
  type PendingChunkKind,
  splitPending,
  transactionShare,
} from './enqueue.ts';
import { classifyLinkFailure } from './failures.ts';
import { writeLinkIndex } from './index-write.ts';
import { parseDependencyKeys, parseDocIds } from './link-state.ts';
import { reresolveSources } from './writer.ts';

const log = getLogger('sqlite-storage:link-resolve-queue');

export const LINK_RESOLVE_PASS_BUDGET_MS = 100;
export const LINK_RESOLVE_MAX_ATTEMPTS = 8;
export const LINK_RESOLVE_PARKED_AT = Number.MAX_SAFE_INTEGER;
export const LINK_SOURCE_QUARANTINED_EVENT = 'link-resolve.source.quarantined';
export const LINK_CHUNK_STUCK_EVENT = 'link-resolve.chunk.stuck';

const GIVEN_UP_SQL = `attempts >= ${LINK_RESOLVE_MAX_ATTEMPTS}`;

export const LINK_RESOLUTION_QUEUED_SQL = `EXISTS (SELECT 1 FROM link_resolve_queue WHERE NOT (${GIVEN_UP_SQL}))
    OR EXISTS (SELECT 1 FROM link_resolve_pending)`;

function givenUp(attempts: number): boolean {
  return attempts >= LINK_RESOLVE_MAX_ATTEMPTS;
}

export type LinkResolveStep =
  | { readonly kind: 'idle' }
  | { readonly kind: 'expanded'; readonly keys: number; readonly chunksLeft: number }
  | {
      readonly kind: 'expansion-deferred';
      readonly chunkId: number;
      readonly chunkKind: PendingChunkKind;
      readonly attempts: number;
      readonly retryAfterMs?: number;
    }
  | {
      readonly kind: 'resolved';
      readonly batch: number;
      readonly deferred: number;
      readonly quarantined: number;
      readonly queue: number;
      readonly oldest: number;
    };

export interface LinkResolvePass {
  readonly steps: readonly LinkResolveStep[];
  readonly settled: boolean;
}

export interface LinkResolvePassOptions {
  readonly budgetMs?: number;
  readonly betweenSteps?: () => Promise<void>;
}

function retryAfterMs(attempts: number): number {
  return Math.min(300_000, 1_000 * 2 ** (attempts - 1));
}

function takeDue(tx: BrainTransaction, now: number, limit: number): number[] {
  return tx
    .query<{ source_id: number }>(
      `SELECT source_id FROM link_resolve_queue WHERE available_at <= ?
        ORDER BY available_at, source_id LIMIT ?`,
      [now, limit],
    )
    .rows.map((row) => row.source_id);
}

function resolveQueued(tx: BrainTransaction, sourceIds: readonly number[]): void {
  reresolveSources(tx, sourceIds);
  for (const batch of jsonArrayBatches(sourceIds))
    writeLinkIndex(
      tx,
      'DELETE FROM link_resolve_queue WHERE source_id IN (SELECT value FROM json_each(?))',
      [batch],
    );
}

export function catalogPages(tx: BrainTransaction, docIds: readonly string[], now: number): void {
  const changes = syncLinkCatalog(tx, docIds);
  if (changes.length === 0) return;
  enqueueMovedPages(
    tx,
    changes
      .filter((change) => change.before !== null && change.after !== null)
      .map((change) => change.docId),
    now,
  );
  enqueueKeys(tx, changedNameKeys(changes), now);
}

export function catalogFiles(
  tx: BrainTransaction,
  contentRootRelativePaths: readonly string[],
  now: number,
): void {
  enqueueKeys(tx, contentRootRelativePaths.flatMap(fileDependencyKeys), now);
}

export function catalogLinks(
  tx: BrainTransaction,
  linkPaths: readonly string[],
  now: number,
): void {
  enqueueLinkDependents(tx, linkPaths, now);
}

export function settleCatalogLinks(tx: BrainTransaction, now: number): void {
  if (!transactionShare(tx).enqueued || splitPending(tx)) return;
  const queued = takeDue(tx, now, LINK_RESOLVE_BATCH + 1);
  if (queued.length === 0 || queued.length > LINK_RESOLVE_BATCH) return;
  try {
    tx.nested(() => resolveQueued(tx, queued));
  } catch (error) {
    if (classifyLinkFailure(error) === 'infrastructure') throw error;
    log.warn(
      { sources: queued.length, err: dbErrorFields(error) },
      'link re-resolution left a catalog change queued for the alarm after an inline failure',
    );
  }
}

export function stuckLinkChunks(tx: BrainTransaction): number {
  return (
    tx.query<{ stuck: number }>(
      `SELECT count(*) AS stuck FROM link_resolve_pending WHERE ${GIVEN_UP_SQL}`,
    ).rows[0]?.stuck ?? 0
  );
}

export function linkResolveQueueDueQuery(): {
  readonly tables: readonly string[];
  readonly due: string;
} {
  return {
    tables: ['link_resolve_queue', 'link_resolve_pending'],
    due: `SELECT MIN(available_at) AS due FROM link_resolve_queue
        WHERE available_at < ${LINK_RESOLVE_PARKED_AT}
      UNION ALL SELECT MIN(available_at) AS due FROM link_resolve_pending
        WHERE available_at < ${LINK_RESOLVE_PARKED_AT}`,
  };
}

interface DueChunk {
  readonly chunk_id: number;
  readonly kind: PendingChunkKind;
  readonly items: string;
  readonly attempts: number;
}

interface SourceFailure extends DeferredSource {
  readonly sourceId: number;
  readonly error: unknown;
}

interface DeferredSource {
  readonly attempts: number;
  readonly retryAfterMs?: number;
  readonly docId?: string;
  readonly brainId?: string;
}

interface StepResult {
  readonly step: LinkResolveStep;
  readonly failures: readonly SourceFailure[];
  readonly chunkError?: unknown;
  readonly brainId?: string;
}

function dueChunk(tx: BrainTransaction, now: number): DueChunk | undefined {
  return tx.query<DueChunk>(
    `SELECT chunk_id, kind, items, attempts FROM link_resolve_pending WHERE available_at <= ?
      ORDER BY chunk_id LIMIT 1`,
    [now],
  ).rows[0];
}

function expandChunk(tx: BrainTransaction, chunk: DueChunk, now: number): number {
  let expanded: number;
  if (chunk.kind === 'keys') {
    const keys = parseDependencyKeys('link_resolve_pending', chunk.chunk_id, chunk.items);
    enqueueDependents(tx, keys, now);
    expanded = keys.length;
  } else {
    const docIds = parseDocIds('link_resolve_pending', chunk.chunk_id, chunk.items);
    enqueueMovedDocs(tx, docIds, now);
    expanded = docIds.length;
  }
  writeLinkIndex(tx, 'DELETE FROM link_resolve_pending WHERE chunk_id = ?', [chunk.chunk_id]);
  return expanded;
}

function deferChunk(
  tx: BrainTransaction,
  chunk: DueChunk,
  now: number,
): Extract<LinkResolveStep, { readonly kind: 'expansion-deferred' }> {
  const attempts = chunk.attempts + 1;
  const retryAfter = givenUp(attempts) ? undefined : retryAfterMs(attempts);
  tx.query('UPDATE link_resolve_pending SET attempts = ?, available_at = ? WHERE chunk_id = ?', [
    attempts,
    retryAfter === undefined ? LINK_RESOLVE_PARKED_AT : now + retryAfter,
    chunk.chunk_id,
  ]);
  return {
    kind: 'expansion-deferred',
    chunkId: chunk.chunk_id,
    chunkKind: chunk.kind,
    attempts,
    ...(retryAfter === undefined ? {} : { retryAfterMs: retryAfter }),
  };
}

function stepPending(tx: BrainTransaction, chunk: DueChunk, now: number): StepResult {
  try {
    const keys = tx.nested(() => expandChunk(tx, chunk, now));
    const chunksLeft =
      tx.query<{ chunks: number }>('SELECT count(*) AS chunks FROM link_resolve_pending').rows[0]
        ?.chunks ?? 0;
    return { step: { kind: 'expanded', keys, chunksLeft }, failures: [] };
  } catch (error) {
    if (classifyLinkFailure(error) !== 'page') throw error;
    const step = deferChunk(tx, chunk, now);
    const brainId = givenUp(step.attempts)
      ? tx.query<{ brain_id: string }>('SELECT brain_id FROM brains').rows[0]?.brain_id
      : undefined;
    return {
      step,
      failures: [],
      chunkError: error,
      ...(brainId === undefined ? {} : { brainId }),
    };
  }
}

function oldestQueued(tx: BrainTransaction): number | undefined {
  return (
    tx.query<{ oldest: number | null }>('SELECT MIN(enqueued_at) AS oldest FROM link_resolve_queue')
      .rows[0]?.oldest ?? undefined
  );
}

function queueLength(tx: BrainTransaction): number {
  return (
    tx.query<{ queue: number }>('SELECT count(*) AS queue FROM link_resolve_queue').rows[0]
      ?.queue ?? 0
  );
}

function deferSource(tx: BrainTransaction, sourceId: number, now: number): DeferredSource {
  const queued = tx.query<{
    attempts: number;
    doc_id: string | null;
    brain_id: string | null;
  }>(
    `SELECT q.attempts, l.doc_id, d.brain_id FROM link_resolve_queue q
       LEFT JOIN lg_doc l ON l.id = q.source_id LEFT JOIN docs d ON d.doc_id = l.doc_id
      WHERE q.source_id = ?`,
    [sourceId],
  ).rows[0];
  const attempts = (queued?.attempts ?? 0) + 1;
  const retryAfter = givenUp(attempts) ? undefined : retryAfterMs(attempts);
  tx.query('UPDATE link_resolve_queue SET attempts = ?, available_at = ? WHERE source_id = ?', [
    attempts,
    retryAfter === undefined ? LINK_RESOLVE_PARKED_AT : now + retryAfter,
    sourceId,
  ]);
  return {
    attempts,
    ...(retryAfter === undefined ? {} : { retryAfterMs: retryAfter }),
    ...(queued?.doc_id == null ? {} : { docId: queued.doc_id }),
    ...(queued?.brain_id == null ? {} : { brainId: queued.brain_id }),
  };
}

function resolveBatch(
  tx: BrainTransaction,
  sourceIds: readonly number[],
  now: number,
): SourceFailure[] {
  try {
    tx.nested(() => resolveQueued(tx, sourceIds));
    return [];
  } catch (error) {
    if (classifyLinkFailure(error) !== 'page') throw error;
  }
  const failures: SourceFailure[] = [];
  for (const sourceId of sourceIds) {
    try {
      tx.nested(() => resolveQueued(tx, [sourceId]));
    } catch (error) {
      if (classifyLinkFailure(error) !== 'page') throw error;
      failures.push({ sourceId, ...deferSource(tx, sourceId, now), error });
    }
  }
  return failures;
}

function stepQueue(tx: BrainTransaction, now: number): StepResult {
  const chunk = dueChunk(tx, now);
  if (chunk !== undefined) return stepPending(tx, chunk, now);
  const queued = takeDue(tx, now, LINK_RESOLVE_BATCH);
  if (queued.length === 0) return { step: { kind: 'idle' }, failures: [] };
  const oldest = oldestQueued(tx) ?? now;
  const failures = resolveBatch(tx, queued, now);
  const quarantined = failures.filter((failure) => givenUp(failure.attempts)).length;
  return {
    step: {
      kind: 'resolved',
      batch: queued.length,
      deferred: failures.length - quarantined,
      quarantined,
      queue: queueLength(tx),
      oldest,
    },
    failures,
  };
}

function reportFailures({ step, failures, chunkError, brainId }: StepResult): void {
  if (step.kind === 'expansion-deferred') {
    const stuck = step.attempts === LINK_RESOLVE_MAX_ATTEMPTS;
    if (stuck) incrementLinkResolveStuckChunk();
    log.warn(
      {
        ...(stuck ? { event: LINK_CHUNK_STUCK_EVENT } : {}),
        chunkId: step.chunkId,
        chunkKind: step.chunkKind,
        attempts: step.attempts,
        retryAfterMs: step.retryAfterMs,
        ...(brainId === undefined ? {} : { brainId }),
        err: dbErrorFields(chunkError),
      },
      givenUp(step.attempts)
        ? 'link re-resolution stopped retrying a pending chunk that keeps failing to expand; it stays pending until the brain restarts and readiness keeps refusing'
        : 'link re-resolution could not expand pending keys and retries them later',
    );
  }
  for (const { sourceId, attempts, retryAfterMs, docId, brainId, error } of failures) {
    const quarantined = attempts === LINK_RESOLVE_MAX_ATTEMPTS;
    if (quarantined) incrementLinkResolveQuarantinedSource();
    log.warn(
      {
        ...(quarantined ? { event: LINK_SOURCE_QUARANTINED_EVENT } : {}),
        sourceId,
        attempts,
        retryAfterMs,
        docId,
        brainId,
        err: dbErrorFields(error),
      },
      givenUp(attempts)
        ? 'link re-resolution quarantined a source after repeated failures; it keeps its last link rows and is retried only when the brain restarts'
        : 'link re-resolution could not re-resolve a source and retries it later',
    );
  }
}

export function rearmParkedLinkWork(tx: BrainTransaction, now: number): number {
  return (
    tx.query('UPDATE link_resolve_queue SET available_at = ? WHERE available_at = ?', [
      now,
      LINK_RESOLVE_PARKED_AT,
    ]).rowCount +
    tx.query('UPDATE link_resolve_pending SET available_at = ? WHERE available_at = ?', [
      now,
      LINK_RESOLVE_PARKED_AT,
    ]).rowCount
  );
}

export async function stepLinkResolveQueue(db: BrainDb): Promise<LinkResolveStep> {
  const result = await db.transaction((tx) => stepQueue(tx, db.now()), { mode: 'immediate' });
  reportFailures(result);
  return result.step;
}

async function workDue(db: BrainDb): Promise<boolean> {
  const now = db.now();
  return (
    (
      await db.query<{ due: number }>(
        `SELECT EXISTS (SELECT 1 FROM link_resolve_queue WHERE available_at <= ?)
           OR EXISTS (SELECT 1 FROM link_resolve_pending WHERE available_at <= ?) AS due`,
        [now, now],
      )
    ).rows[0]?.due === 1
  );
}

function yieldToEventLoop(): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, 0);
  });
}

export async function runLinkResolveQueue(
  db: BrainDb,
  options: LinkResolvePassOptions = {},
): Promise<LinkResolvePass> {
  const budgetMs = options.budgetMs ?? LINK_RESOLVE_PASS_BUDGET_MS;
  const started = performance.now();
  const withinBudget = () => performance.now() - started < budgetMs;
  const steps: LinkResolveStep[] = [];
  for (;;) {
    if (steps.length > 0) {
      await yieldToEventLoop();
      if (!withinBudget()) return { steps, settled: false };
      await options.betweenSteps?.();
      if (!withinBudget()) return { steps, settled: false };
    }
    if (!(await workDue(db))) return { steps, settled: true };
    const stepStarted = performance.now();
    const step = await stepLinkResolveQueue(db);
    if (step.kind === 'idle') return { steps, settled: true };
    steps.push(step);
    const durationMs = Math.round(performance.now() - stepStarted);
    if (step.kind === 'resolved') {
      const { kind: _, ...fields } = step;
      log.info({ ...fields, durationMs }, 'link re-resolution batch');
    } else if (step.kind === 'expanded')
      log.info(
        { keys: step.keys, chunksLeft: step.chunksLeft, durationMs },
        'link re-resolution keys expanded',
      );
  }
}
