import {
  getLogger,
  incrementHeadMirrorGuardRejection,
  parseDocId,
} from '@inkeep/openknowledge-server/storage-runtime';
import type { BrainDb, BrainTransaction } from '../db/contract.ts';
import { dbErrorFields } from '../db/error-fields.ts';
import { jsonArrayBatches } from '../db/json-batches.ts';
import { readLiveDocumentLogHeads } from '../doclog/log-state.ts';
import {
  deriveStoredHead,
  type MirroredHeadInput,
  traceHeadMirrorWrite,
  writeMirroredHead,
} from '../persistence/head-mirror.ts';
import { yieldToEventLoop } from '../persistence/head-mirror-sweep.ts';
import { RebuildRefusedError } from '../persistence/rebuild-guard.ts';
import { sqlDeleteHead } from '../registry/heads/head-statements.ts';
import { SEARCH_JOB_MAX_ATTEMPTS } from '../registry/search-jobs/search-job-statements.ts';
import {
  HeadMirrorProjection,
  searchAdmitted,
  searchAdmittedDocuments,
} from '../search-projection.ts';
import { markLinkTablesBuilt } from './built-marker.ts';
import { syncLinkCatalog } from './catalog.ts';
import { writeLinkIndex } from './index-write.ts';
import { LIVE_RENAME_WAITS_SQL } from './rename-wait.ts';

const log = getLogger('sqlite-storage:link-mirror-wait');

export type MirrorWaitCause = 'import' | 'backfill' | 'rename';

export const MIRROR_WAIT_RELEASED_EVENT = 'link-tables.mirror-wait.released';

export function mirrorWaitingSql(cause: MirrorWaitCause): string {
  if (cause === 'rename') return `EXISTS (SELECT 1 ${LIVE_RENAME_WAITS_SQL})`;
  return `EXISTS (SELECT 1 FROM lg_mirror_wait WHERE cause = '${cause}')`;
}

const REPORTED_RENAME_WAITS = 5;

export function waitingRenameReferrers(tx: BrainTransaction): readonly string[] {
  return tx
    .query<{ doc_id: string }>(
      `SELECT p.doc_id ${LIVE_RENAME_WAITS_SQL} ORDER BY p.doc_id LIMIT ?`,
      [REPORTED_RENAME_WAITS],
    )
    .rows.map((row) => row.doc_id);
}

const ACTIVE_JOB_SQL = `attempts <= ${SEARCH_JOB_MAX_ATTEMPTS}`;

const MIRROR_WAITS_SQL = `FROM lg_mirror_wait p
  LEFT JOIN docs d ON d.doc_id = p.doc_id AND d.current_epoch = p.epoch
  LEFT JOIN doc_md_heads m ON m.doc_id = p.doc_id AND m.epoch = p.epoch`;

const JOB_GIVEN_UP_SQL = `NOT EXISTS (SELECT 1 FROM search_jobs j
  WHERE j.doc_id = p.doc_id AND j.${ACTIVE_JOB_SQL})`;

const SETTLED_MIRROR_WAITS_SQL = `SELECT p.cause, p.doc_id ${MIRROR_WAITS_SQL}
  WHERE d.doc_id IS NULL OR (d.deleted_at IS NULL AND ${JOB_GIVEN_UP_SQL})
    OR (p.cause <> 'rename' AND (d.deleted_at IS NOT NULL OR m.seq >= p.seq))`;

const RELEASED_UNMIRRORED_SQL = `SELECT d.brain_id AS brainId, p.cause, p.doc_id AS docId ${MIRROR_WAITS_SQL}
  WHERE d.doc_id IS NOT NULL AND d.deleted_at IS NULL
    AND (p.cause = 'rename' OR m.seq IS NULL OR m.seq < p.seq) AND ${JOB_GIVEN_UP_SQL}`;

export function mirrorWaitDueQuery(): {
  readonly tables: readonly string[];
  readonly due: string;
} {
  return {
    tables: ['lg_mirror_wait', 'search_jobs', 'docs'],
    due: `SELECT CAST(unixepoch('subsec') * 1000 AS INTEGER) AS due
      WHERE EXISTS (
        SELECT 1 ${MIRROR_WAITS_SQL} WHERE p.cause <> 'rename' OR d.deleted_at IS NULL
      )
        AND NOT EXISTS (SELECT 1 FROM search_jobs WHERE ${ACTIVE_JOB_SQL})`,
  };
}

function waitForMirror(
  tx: BrainTransaction,
  cause: Exclude<MirrorWaitCause, 'rename'>,
  head: { readonly docId: string; readonly epoch: string; readonly headSeq: number },
): void {
  tx.query(
    'INSERT OR REPLACE INTO lg_mirror_wait (cause, doc_id, epoch, seq) VALUES (?, ?, ?, ?)',
    [cause, head.docId, head.epoch, head.headSeq],
  );
}

function waitForImportedMirrors(
  tx: BrainTransaction,
  heads: readonly { readonly docId: string; readonly epoch: string; readonly headSeq: number }[],
): void {
  for (const batch of jsonArrayBatches(heads.map((head) => [head.docId, head.epoch, head.headSeq])))
    tx.query(
      `INSERT OR REPLACE INTO lg_mirror_wait (cause, doc_id, epoch, seq)
       SELECT 'import', j.value ->> 0, j.value ->> 1, j.value ->> 2 FROM json_each(?) j`,
      [batch],
    );
}

function liveDocIds(
  tx: BrainTransaction,
  range?: { readonly after: string; readonly through: string },
): string[] {
  return tx
    .query<{ doc_id: string }>(
      `SELECT doc_id FROM docs WHERE deleted_at IS NULL${range === undefined ? '' : ' AND doc_id > ? AND doc_id <= ?'} ORDER BY doc_id`,
      range === undefined ? [] : [range.after, range.through],
    )
    .rows.map((row) => row.doc_id);
}

export function syncImportedLinkCatalog(
  tx: BrainTransaction,
  range: { readonly after: string; readonly through: string },
): void {
  syncLinkCatalog(tx, liveDocIds(tx, range));
}

export function openImportWindow(
  tx: BrainTransaction,
  options: { readonly catalogSynced?: boolean } = {},
): number {
  if (options.catalogSynced !== true) syncLinkCatalog(tx, liveDocIds(tx));
  const heads = readLiveDocumentLogHeads(tx);
  const admitted = searchAdmittedDocuments(tx, heads);
  const waiting = heads.filter((head) => admitted.has(head.docId));
  waitForImportedMirrors(tx, waiting);
  markLinkTablesBuilt(tx);
  return waiting.length;
}

export function replayStoredHead(tx: BrainTransaction, docId: string, now: number): boolean {
  const head = tx.query<{ epoch: string; head_seq: number }>(
    `SELECT d.current_epoch AS epoch, s.head_seq FROM docs d
       JOIN doc_log_state s ON s.doc_id = d.doc_id AND s.epoch = d.current_epoch
      WHERE d.doc_id = ? AND d.deleted_at IS NULL`,
    [docId],
  ).rows[0];
  sqlDeleteHead(tx, docId);
  if (head === undefined || !searchAdmitted(tx, docId, head.epoch)) return false;
  const headSeq = Number(head.head_seq);
  HeadMirrorProjection.enqueue(tx, docId, head.epoch, headSeq, now);
  waitForMirror(tx, 'backfill', { docId, epoch: head.epoch, headSeq });
  return true;
}

const WAITING_HEADS_BATCH = 32;

const UNMIRRORED_WAITS_SQL = `SELECT p.doc_id AS docId, d.current_epoch AS epoch, s.head_seq AS headSeq
  FROM lg_mirror_wait p
  JOIN docs d ON d.doc_id = p.doc_id AND d.deleted_at IS NULL AND d.current_epoch = p.epoch
  JOIN doc_log_state s ON s.doc_id = d.doc_id AND s.epoch = d.current_epoch
  LEFT JOIN doc_md_heads m ON m.doc_id = p.doc_id AND m.epoch = p.epoch
  WHERE m.seq IS NULL OR m.seq < p.seq
  ORDER BY p.doc_id LIMIT ?`;

const WAITING_HEADS_SLICE_MS = 10;

type WaitingHeadWrite = 'written' | 'not-admitted' | 'refused';

function writeWaitingHead(db: BrainDb, input: MirroredHeadInput): Promise<WaitingHeadWrite> {
  return db.transaction((tx) => {
    if (!searchAdmitted(tx, input.docId, input.epoch)) return 'not-admitted';
    return writeMirroredHead(tx, input, db.now()) === undefined ? 'refused' : 'written';
  });
}

export async function mirrorWaitingHeads(db: BrainDb, budgetMs: number): Promise<number> {
  const deadline = performance.now() + budgetMs;
  const passed = new Set<string>();
  let mirrored = 0;
  let sliceStarted = performance.now();
  const yieldOnceSliceSpent = async () => {
    if (performance.now() - sliceStarted < WAITING_HEADS_SLICE_MS) return;
    await yieldToEventLoop();
    sliceStarted = performance.now();
  };
  while (performance.now() < deadline) {
    const waiting = (
      await db.transaction(
        (tx) =>
          tx.query<{ docId: string; epoch: string; headSeq: number }>(UNMIRRORED_WAITS_SQL, [
            WAITING_HEADS_BATCH + passed.size,
          ]).rows,
        { mode: 'deferred' },
      )
    ).filter((page) => !passed.has(page.docId));
    if (waiting.length === 0) break;
    const before = mirrored + passed.size;
    for (const page of waiting) {
      if (performance.now() >= deadline) break;
      await yieldOnceSliceSpent();
      const docId = parseDocId(page.docId);
      const seq = Number(page.headSeq);
      try {
        const { mdText, replayedRows } = await deriveStoredHead(
          db,
          docId,
          page.epoch,
          seq,
          'mirror-wait',
        );
        const write = await traceHeadMirrorWrite(
          replayedRows,
          () => writeWaitingHead(db, { docId, epoch: page.epoch, seq, mdText }),
          (outcome) => outcome === 'written',
        );
        if (write === 'written') mirrored += 1;
        else passed.add(page.docId);
        if (write === 'refused') incrementHeadMirrorGuardRejection();
      } catch (error) {
        passed.add(page.docId);
        if (error instanceof RebuildRefusedError) continue;
        log.warn(
          { docId, err: dbErrorFields(error) },
          'a link read could not mirror a page the link tables wait for; its search job retries or quarantines it',
        );
      }
    }
    if (mirrored + passed.size === before) break;
    await yieldToEventLoop();
    sliceStarted = performance.now();
  }
  return mirrored;
}

export function sharedWaitingHeadMirror(db: BrainDb, budgetMs: number): () => Promise<number> {
  let running: Promise<number> | undefined;
  return () => {
    running ??= mirrorWaitingHeads(db, budgetMs).finally(() => {
      running = undefined;
    });
    return running;
  };
}

export interface MirrorWaitSettlement {
  readonly settled: number;
  readonly remaining: number;
}

export async function settleMirrorWaits(db: BrainDb): Promise<MirrorWaitSettlement | undefined> {
  if ((await db.query('SELECT 1 FROM lg_mirror_wait LIMIT 1')).rowCount === 0) return undefined;
  const settlement = await db.transaction(
    (tx) => {
      const released = tx.query<{ brainId: string; cause: MirrorWaitCause; docId: string }>(
        RELEASED_UNMIRRORED_SQL,
      ).rows;
      const settled = writeLinkIndex<{ cause: MirrorWaitCause }>(
        tx,
        `DELETE FROM lg_mirror_wait WHERE (cause, doc_id) IN (${SETTLED_MIRROR_WAITS_SQL})
           RETURNING cause`,
      ).rows;
      const remaining = tx.query<{ cause: MirrorWaitCause; pages: number }>(
        'SELECT cause, count(*) AS pages FROM lg_mirror_wait GROUP BY cause',
      ).rows;
      return { released, settled, remaining };
    },
    { mode: 'immediate' },
  );
  for (const { brainId, cause, docId } of settlement.released)
    log.warn(
      { event: MIRROR_WAIT_RELEASED_EVENT, brainId, cause, docId },
      "link tables stopped waiting for a page whose mirror job is quarantined; link reads now answer with that page's links as they were",
    );
  for (const cause of ['import', 'backfill'] as const) {
    const settled = settlement.settled.filter((row) => row.cause === cause).length;
    const remaining = settlement.remaining.find((row) => row.cause === cause)?.pages ?? 0;
    if (settled > 0 && remaining === 0)
      log.info({ cause, settled }, 'link tables stopped waiting for the mirror');
  }
  return {
    settled: settlement.settled.length,
    remaining: settlement.remaining.reduce((sum, row) => sum + row.pages, 0),
  };
}
