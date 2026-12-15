import type { DocId } from '@inkeep/openknowledge-server/storage-runtime';
import {
  getLogger,
  incrementHeadMirrorReclaimError,
  incrementHeadMirrorSweepError,
  parseDocId,
  recordHeadMirrorSweepDurationMs,
} from '@inkeep/openknowledge-server/storage-runtime';
import { derivedTransaction } from '../db/contract.ts';
import { dbErrorFields } from '../db/error-fields.ts';
import type { BrainDb } from '../db/open.ts';
import { storedLogHeadSql } from '../doclog/log-state.ts';
import { sqlDeleteTombstonedHeads } from '../registry/heads/head-statements.ts';
import type { HeadMirrorProjector } from './head-mirror.ts';

const log = getLogger('sqlite-storage:head-mirror-sweep');

const DEFAULT_CONCURRENCY = 4;

const PROGRESS_LOG_INTERVAL_MS = 30_000;

export function yieldToEventLoop(): Promise<void> {
  return new Promise((resolve) => {
    setImmediate(resolve);
  });
}

const HEAD_MIRROR_STALE_REASONS = ['missing', 'behind', 'epoch-mismatch'] as const;
type HeadMirrorStaleReason = (typeof HEAD_MIRROR_STALE_REASONS)[number];

function parseStaleReason(value: unknown): HeadMirrorStaleReason {
  const found = HEAD_MIRROR_STALE_REASONS.find((reason) => reason === value);
  if (found === undefined) {
    throw new Error(`head mirror stale-set query returned an unknown reason: ${String(value)}`);
  }
  return found;
}

function expectString(value: unknown, column: string): string {
  if (typeof value !== 'string') {
    throw new TypeError(`head mirror stale-set query returned a non-string ${column}`);
  }
  return value;
}

function expectNumber(value: unknown, column: string): number {
  if (typeof value !== 'number') {
    throw new TypeError(`head mirror stale-set query returned a non-number ${column}`);
  }
  return value;
}

export interface HeadMirrorStaleDoc {
  readonly docId: DocId;
  readonly epoch: string;
  readonly headSeq: number;
  readonly reason: HeadMirrorStaleReason;
}

export interface HeadMirrorSweepSummary {
  readonly stale: number;
  readonly projected: number;
  readonly skipped: number;
  readonly failed: number;
  readonly reclaimed: number;
  readonly aborted: boolean;
  readonly staleSetUnavailable: boolean;
  readonly reclaimFailed: boolean;
}

export const STALE_HEAD_MIRRORS_SQL = `WITH head AS MATERIALIZED (
  SELECT
    d.doc_id,
    d.current_epoch,
    ${storedLogHeadSql('d.doc_id', 'd.current_epoch')} AS head_seq
  FROM docs d
  WHERE d.brain_id = $1
    AND d.deleted_at IS NULL
)
SELECT
  head.doc_id AS doc_id,
  head.current_epoch AS epoch,
  head.head_seq AS head_seq,
  CASE
    WHEN m.doc_id IS NULL THEN 'missing'
    WHEN m.epoch <> head.current_epoch THEN 'epoch-mismatch'
    ELSE 'behind'
  END AS reason
FROM head
LEFT JOIN doc_md_heads m ON m.doc_id = head.doc_id
WHERE head.head_seq IS NOT NULL
  AND (
    m.doc_id IS NULL
    OR m.epoch <> head.current_epoch
    OR m.seq < head.head_seq
  )`;

export async function selectStaleHeadMirrorDocs(
  db: BrainDb,
  brainId: string,
): Promise<readonly HeadMirrorStaleDoc[]> {
  const { rows } = await db.query<Record<string, unknown>>(STALE_HEAD_MIRRORS_SQL, [brainId]);
  return rows.map((row) => ({
    docId: parseDocId(expectString(row.doc_id, 'doc_id')),
    epoch: expectString(row.epoch, 'epoch'),
    headSeq: expectNumber(row.head_seq, 'head_seq'),
    reason: parseStaleReason(row.reason),
  }));
}

async function reclaimTombstonedHeadMirrorRows(db: BrainDb, brainId: string): Promise<number> {
  return derivedTransaction(db, (tx) => sqlDeleteTombstonedHeads(tx, brainId));
}

function countReasons(stale: readonly HeadMirrorStaleDoc[]): Record<HeadMirrorStaleReason, number> {
  const counts: Record<HeadMirrorStaleReason, number> = {
    missing: 0,
    behind: 0,
    'epoch-mismatch': 0,
  };
  for (const entry of stale) counts[entry.reason] += 1;
  return counts;
}

export interface HeadMirrorSweepOptions {
  readonly db: BrainDb;
  readonly brainId: string;
  readonly projector: Pick<HeadMirrorProjector, 'project'>;
  readonly concurrency?: number;
  readonly signal?: AbortSignal;
  readonly progressIntervalMs?: number;
  readonly yieldToWrites?: () => Promise<number>;
}

export async function sweepHeadMirror(
  options: HeadMirrorSweepOptions,
): Promise<HeadMirrorSweepSummary> {
  const {
    db,
    brainId,
    projector,
    concurrency = DEFAULT_CONCURRENCY,
    signal,
    progressIntervalMs = PROGRESS_LOG_INTERVAL_MS,
    yieldToWrites,
  } = options;
  const startedAtMono = performance.now();
  const isAborted = (): boolean => signal?.aborted === true;
  let reclaimed = 0;
  let reclaimFailed = false;
  let waitedForWritesMs = 0;
  const complete = (
    stale: readonly HeadMirrorStaleDoc[],
    { projected, skipped, failed }: { projected: number; skipped: number; failed: number },
    aborted: boolean,
  ): HeadMirrorSweepSummary => {
    const durationMs = Math.round(performance.now() - startedAtMono);
    recordHeadMirrorSweepDurationMs(durationMs);
    log.info(
      {
        brainId,
        stale: stale.length,
        projected,
        skipped,
        failed,
        reclaimed,
        aborted,
        reasons: countReasons(stale),
        durationMs,
        waitedForWritesMs: Math.round(waitedForWritesMs),
      },
      'head mirror sweep complete',
    );
    return {
      stale: stale.length,
      projected,
      skipped,
      failed,
      reclaimed,
      aborted,
      staleSetUnavailable: false,
      reclaimFailed,
    };
  };
  const nothingRepaired = { projected: 0, skipped: 0, failed: 0 };

  if (isAborted()) return complete([], nothingRepaired, true);
  try {
    reclaimed = await reclaimTombstonedHeadMirrorRows(db, brainId);
  } catch (error) {
    reclaimFailed = true;
    incrementHeadMirrorReclaimError();
    log.warn(
      { err: dbErrorFields(error), brainId },
      'head mirror sweep could not reclaim tombstoned rows; continuing to the repair leg',
    );
  }

  if (isAborted()) return complete([], nothingRepaired, true);
  let stale: readonly HeadMirrorStaleDoc[] = [];
  try {
    stale = await selectStaleHeadMirrorDocs(db, brainId);
  } catch (error) {
    incrementHeadMirrorSweepError();
    log.error(
      { err: dbErrorFields(error), brainId },
      'head mirror sweep could not derive its stale set; nothing was repaired',
    );
    return {
      stale: 0,
      projected: 0,
      skipped: 0,
      failed: 0,
      reclaimed,
      aborted: false,
      staleSetUnavailable: true,
      reclaimFailed,
    };
  }

  log.info(
    { brainId, stale: stale.length, reclaimed, reasons: countReasons(stale) },
    'head mirror sweep started',
  );

  let projected = 0;
  let skipped = 0;
  let failed = 0;
  let cursor = 0;
  let lastProgressAtMono = startedAtMono;
  const logProgressIfDue = (): void => {
    const nowMono = performance.now();
    if (nowMono - lastProgressAtMono < progressIntervalMs) return;
    lastProgressAtMono = nowMono;
    log.info(
      {
        brainId,
        done: projected + skipped + failed,
        stale: stale.length,
        projected,
        skipped,
        failed,
        elapsedMs: Math.round(nowMono - startedAtMono),
        waitedForWritesMs: Math.round(waitedForWritesMs),
      },
      'head mirror sweep in progress',
    );
  };
  const worker = async (): Promise<void> => {
    while (cursor < stale.length && !isAborted()) {
      const entry = stale[cursor++];
      if (entry === undefined) return;
      const outcome = await projector.project(entry.docId, 'derived');
      if (outcome.projected) projected += 1;
      else if (outcome.reason === 'error') failed += 1;
      else skipped += 1;
      logProgressIfDue();
      await yieldToEventLoop();
      waitedForWritesMs += (await yieldToWrites?.()) ?? 0;
    }
  };
  await Promise.all(Array.from({ length: Math.max(1, concurrency) }, worker));

  return complete(
    stale,
    { projected, skipped, failed },
    isAborted() && projected + skipped + failed < stale.length,
  );
}
