import {
  getLogger,
  incrementLinkTablesBackfillPageFailure,
  parseDocId,
} from '@inkeep/openknowledge-server/storage-runtime';
import type { BrainDb, BrainTransaction } from '../db/contract.ts';
import { dbErrorFields } from '../db/error-fields.ts';
import {
  deriveStoredHead,
  traceHeadMirrorWrite,
  writeHeadMirrorRow,
  writeHeadPageMeta,
} from '../persistence/head-mirror.ts';
import { yieldToEventLoop } from '../persistence/head-mirror-sweep.ts';
import { readMarkdownHead, StoredMarkdownManifestError } from '../persistence/payloads.ts';
import { RebuildRefusedError } from '../persistence/rebuild-guard.ts';
import { readHeadMirrorState, searchAdmitted } from '../search-projection.ts';
import {
  LINK_TABLES_NOT_BUILT_SQL,
  LINK_TABLES_VERSION,
  markLinkTablesBuilt,
} from './built-marker.ts';
import {
  clearPageLinks,
  forgetBackfillRetry,
  refreshCatalogKeys,
  syncLinkCatalog,
} from './catalog.ts';
import { writeLinkIndex } from './index-write.ts';
import { replayStoredHead } from './mirror-wait.ts';
import { LINK_RESOLVE_PARKED_AT } from './queue.ts';
import { writePageLinks } from './writer.ts';

const log = getLogger('sqlite-storage:link-tables-backfill');

export const LINK_TABLES_BACKFILL_PASS_BUDGET_MS = 100;
export const LINK_TABLES_CATALOG_BATCH = 250;
export const LINK_TABLES_INDEX_BATCH = 32;
const LINK_TABLES_INDEX_BYTES = 1024 * 1024;

export const LINK_TABLES_BACKFILL_MAX_ATTEMPTS = 8;

const GIVEN_UP_SQL = `attempts >= ${LINK_TABLES_BACKFILL_MAX_ATTEMPTS}`;

export const LINK_TABLES_BACKFILL_PENDING_SQL = `(${LINK_TABLES_NOT_BUILT_SQL} AND EXISTS (SELECT 1 FROM docs))
    OR EXISTS (SELECT 1 FROM lg_backfill_retry WHERE NOT (${GIVEN_UP_SQL}))`;

export const LINK_TABLES_BACKFILL_QUARANTINED_EVENT = 'link-tables.backfill.quarantined';

const CURSOR_KEY = 'backfill';

type BackfillCursor =
  | { readonly version: string; readonly phase: 'catalog'; readonly afterDoc: string }
  | { readonly version: string; readonly phase: 'index'; readonly afterSource: number };

type CatalogCursor = Extract<BackfillCursor, { phase: 'catalog' }>;
type IndexCursor = Extract<BackfillCursor, { phase: 'index' }>;

interface CursorPage {
  readonly docId: string;
  readonly after: BackfillCursor;
}

export type LinkTablesBackfillStep =
  | { readonly kind: 'idle' }
  | { readonly kind: 'cataloged'; readonly pages: number; readonly done: false }
  | { readonly kind: 'indexed'; readonly pages: number; readonly done: boolean }
  | { readonly kind: 'retried'; readonly done: false }
  | {
      readonly kind: 'deferred';
      readonly attempts: number;
      readonly retryAfterMs?: number;
      readonly done: false;
    };

export interface LinkTablesBackfillPass {
  readonly steps: readonly LinkTablesBackfillStep[];
  readonly settled: boolean;
}

export interface LinkTablesBackfillOptions {
  readonly budgetMs?: number;
  readonly betweenSteps?: () => Promise<void>;
}

const RETRY_DUE_SQL =
  'SELECT doc_id FROM lg_backfill_retry WHERE available_at <= ? ORDER BY available_at LIMIT 1';

export function linkTablesBackfillDueQuery(): {
  readonly tables: readonly string[];
  readonly due: string;
} {
  return {
    tables: ['lg_state', 'lg_backfill_retry'],
    due: `SELECT CAST(unixepoch('subsec') * 1000 AS INTEGER) AS due WHERE ${LINK_TABLES_NOT_BUILT_SQL}
      UNION ALL SELECT MIN(available_at) AS due FROM lg_backfill_retry
        WHERE available_at < ${LINK_RESOLVE_PARKED_AT}`,
  };
}

function retryAfterMs(attempts: number): number | undefined {
  return attempts >= LINK_TABLES_BACKFILL_MAX_ATTEMPTS
    ? undefined
    : Math.min(300_000, 1_000 * 2 ** (attempts - 1));
}

function readCursor(tx: BrainTransaction): BackfillCursor | undefined {
  if (tx.query(`SELECT 1 WHERE ${LINK_TABLES_NOT_BUILT_SQL}`).rowCount === 0) return undefined;
  const stored = tx.query<{ value: string }>('SELECT value FROM lg_state WHERE key = ?', [
    CURSOR_KEY,
  ]).rows[0];
  const cursor = stored === undefined ? undefined : (JSON.parse(stored.value) as BackfillCursor);
  return cursor?.version === LINK_TABLES_VERSION
    ? cursor
    : { version: LINK_TABLES_VERSION, phase: 'catalog', afterDoc: '' };
}

function openCursor(tx: BrainTransaction): BackfillCursor | undefined {
  const cursor = readCursor(tx);
  if (cursor?.phase === 'catalog' && cursor.afterDoc === '')
    writeLinkIndex(tx, 'DELETE FROM lg_backfill_retry');
  return cursor;
}

function writeCursor(tx: BrainTransaction, cursor: BackfillCursor): void {
  tx.query(
    `INSERT INTO lg_state (key, value) VALUES (?, ?)
       ON CONFLICT (key) DO UPDATE SET value = excluded.value`,
    [CURSOR_KEY, JSON.stringify(cursor)],
  );
}

function pagesAfter(tx: BrainTransaction, cursor: BackfillCursor, limit: number): CursorPage[] {
  if (cursor.phase === 'catalog')
    return tx
      .query<{ doc_id: string }>(
        'SELECT doc_id FROM docs WHERE doc_id > ? ORDER BY doc_id LIMIT ?',
        [cursor.afterDoc, limit],
      )
      .rows.map((row) => ({ docId: row.doc_id, after: { ...cursor, afterDoc: row.doc_id } }));
  return tx
    .query<{ id: number; doc_id: string }>(
      'SELECT id, doc_id FROM lg_doc WHERE id > ? ORDER BY id LIMIT ?',
      [cursor.afterSource, limit],
    )
    .rows.map((row) => ({ docId: row.doc_id, after: { ...cursor, afterSource: row.id } }));
}

function advance(
  tx: BrainTransaction,
  cursor: BackfillCursor,
  passed: readonly CursorPage[],
  exhausted: boolean,
): void {
  if (!exhausted) {
    const last = passed.at(-1);
    if (last !== undefined) writeCursor(tx, last.after);
  } else if (cursor.phase === 'catalog')
    writeCursor(tx, { version: cursor.version, phase: 'index', afterSource: 0 });
  else {
    markLinkTablesBuilt(tx);
    tx.query('DELETE FROM lg_state WHERE key = ?', [CURSOR_KEY]);
  }
}

function catalogStep(
  tx: BrainTransaction,
  cursor: CatalogCursor,
  limit: number,
): LinkTablesBackfillStep {
  const pages = pagesAfter(tx, cursor, limit);
  const docIds = pages.map((page) => page.docId);
  syncLinkCatalog(tx, docIds);
  refreshCatalogKeys(tx, docIds);
  advance(tx, cursor, pages, pages.length < limit);
  return { kind: 'cataloged', pages: pages.length, done: false };
}

function mirroredMarkdown(tx: BrainTransaction, docId: string, now: number): string | undefined {
  try {
    return readMarkdownHead(tx, docId)?.mdText;
  } catch (error) {
    if (!(error instanceof StoredMarkdownManifestError)) throw error;
    const replaying = replayStoredHead(tx, docId, now);
    log.warn(
      { docId, replaying, err: dbErrorFields(error) },
      'link tables backfill discarded a stored head that failed manifest validation and waits for the mirror to replay it',
    );
    return undefined;
  }
}

function indexStep(
  tx: BrainTransaction,
  cursor: IndexCursor,
  limit: number,
  now: number,
): LinkTablesBackfillStep {
  const pages = pagesAfter(tx, cursor, limit);
  const visited: CursorPage[] = [];
  let bytes = 0;
  for (const page of pages) {
    if (bytes >= LINK_TABLES_INDEX_BYTES) break;
    visited.push(page);
    const mdText = mirroredMarkdown(tx, page.docId, now);
    if (mdText === undefined) continue;
    bytes += mdText.length;
    clearPageLinks(tx, page.docId);
    writePageLinks(tx, { docId: page.docId, mdText, now });
    writeHeadPageMeta(tx, page.docId, mdText);
  }
  const done = pages.length < limit && visited.length === pages.length;
  advance(tx, cursor, visited, done);
  return { kind: 'indexed', pages: visited.length, done };
}

function rebuildPage(tx: BrainTransaction, docId: string, now: number): void {
  syncLinkCatalog(tx, [docId]);
  refreshCatalogKeys(tx, [docId]);
  if (tx.query('SELECT 1 FROM lg_doc WHERE doc_id = ?', [docId]).rowCount === 0) return;
  const mdText = mirroredMarkdown(tx, docId, now);
  if (mdText === undefined) return;
  clearPageLinks(tx, docId);
  writePageLinks(tx, { docId, mdText, now });
  writeHeadPageMeta(tx, docId, mdText);
}

function retryStep(tx: BrainTransaction, now: number): LinkTablesBackfillStep {
  const due = tx.query<{ doc_id: string }>(RETRY_DUE_SQL, [now]).rows[0];
  if (due === undefined) return { kind: 'idle' };
  rebuildPage(tx, due.doc_id, now);
  forgetBackfillRetry(tx, due.doc_id);
  return { kind: 'retried', done: false };
}

function backfillStep(
  tx: BrainTransaction,
  now: number,
  limits: { readonly catalog: number; readonly index: number },
): LinkTablesBackfillStep {
  const cursor = openCursor(tx);
  if (cursor === undefined) return retryStep(tx, now);
  return cursor.phase === 'catalog'
    ? catalogStep(tx, cursor, limits.catalog)
    : indexStep(tx, cursor, limits.index, now);
}

function skipFailingPage(tx: BrainTransaction, now: number): string | undefined {
  const cursor = openCursor(tx);
  if (cursor === undefined)
    return tx.query<{ doc_id: string }>(RETRY_DUE_SQL, [now]).rows[0]?.doc_id;
  const pages = pagesAfter(tx, cursor, 1);
  advance(tx, cursor, pages, pages.length === 0);
  return pages[0]?.docId;
}

type FailedPage =
  | {
      readonly outcome: 'retrying';
      readonly docId: string;
      readonly attempts: number;
      readonly retryAfterMs: number;
    }
  | {
      readonly outcome: 'parked';
      readonly docId: string;
      readonly attempts: number;
      readonly alert: boolean;
      readonly brainId?: string;
    };

function deferFailingPage(tx: BrainTransaction, now: number): FailedPage | undefined {
  const docId = skipFailingPage(tx, now);
  if (docId === undefined) return undefined;
  const attempts =
    (tx.query<{ attempts: number }>('SELECT attempts FROM lg_backfill_retry WHERE doc_id = ?', [
      docId,
    ]).rows[0]?.attempts ?? 0) + 1;
  const retryAfter = retryAfterMs(attempts);
  tx.query(
    `INSERT INTO lg_backfill_retry (doc_id, attempts, available_at) VALUES (?, ?, ?)
       ON CONFLICT (doc_id) DO UPDATE SET attempts = excluded.attempts, available_at = excluded.available_at`,
    [docId, attempts, retryAfter === undefined ? LINK_RESOLVE_PARKED_AT : now + retryAfter],
  );
  if (retryAfter !== undefined)
    return { outcome: 'retrying', docId, attempts, retryAfterMs: retryAfter };
  const brainId = tx.query<{ brain_id: string }>('SELECT brain_id FROM brains').rows[0]?.brain_id;
  return {
    outcome: 'parked',
    docId,
    attempts,
    alert: attempts === LINK_TABLES_BACKFILL_MAX_ATTEMPTS,
    ...(brainId === undefined ? {} : { brainId }),
  };
}

export function rearmParkedBackfillPages(tx: BrainTransaction, now: number): number {
  return tx.query('UPDATE lg_backfill_retry SET available_at = ? WHERE available_at = ?', [
    now,
    LINK_RESOLVE_PARKED_AT,
  ]).rowCount;
}

const ONE_PAGE = { catalog: 1, index: 1 } as const;

interface LaggingHead {
  readonly docId: string;
  readonly epoch: string;
  readonly headSeq: number;
}

function pagesAboutToIndex(tx: BrainTransaction, now: number, limit: number): string[] {
  const cursor = readCursor(tx);
  if (cursor === undefined)
    return tx.query<{ doc_id: string }>(RETRY_DUE_SQL, [now]).rows.map((row) => row.doc_id);
  return cursor.phase === 'index' ? pagesAfter(tx, cursor, limit).map((page) => page.docId) : [];
}

function laggingHeads(tx: BrainTransaction, docIds: readonly string[]): LaggingHead[] {
  return docIds.flatMap((docId) => {
    const head = readHeadMirrorState(tx, docId);
    return head !== undefined &&
      !head.deleted &&
      head.mirrorLags &&
      searchAdmitted(tx, docId, head.epoch)
      ? [{ docId, epoch: head.epoch, headSeq: head.headSeq }]
      : [];
  });
}

async function mirrorHeadsBeforeIndexing(db: BrainDb, limit: number): Promise<void> {
  const lagging = await db.transaction(
    (tx) => laggingHeads(tx, pagesAboutToIndex(tx, db.now(), limit)),
    { mode: 'deferred' },
  );
  for (const head of lagging) {
    const docId = parseDocId(head.docId);
    try {
      const { mdText, replayedRows } = await deriveStoredHead(
        db,
        docId,
        head.epoch,
        head.headSeq,
        'link-backfill',
      );
      await traceHeadMirrorWrite(
        replayedRows,
        () => writeHeadMirrorRow(db, { docId, epoch: head.epoch, seq: head.headSeq, mdText }),
        (written) => written,
      );
    } catch (error) {
      if (error instanceof RebuildRefusedError) continue;
      log.warn(
        { docId, err: dbErrorFields(error) },
        'link tables backfill could not derive a lagging head; its links wait for the mirror, which retries or quarantines it',
      );
    }
  }
}

export async function stepLinkTablesBackfill(db: BrainDb): Promise<LinkTablesBackfillStep> {
  try {
    await mirrorHeadsBeforeIndexing(db, LINK_TABLES_INDEX_BATCH);
    return await db.transaction(
      (tx) =>
        backfillStep(tx, db.now(), {
          catalog: LINK_TABLES_CATALOG_BATCH,
          index: LINK_TABLES_INDEX_BATCH,
        }),
      { mode: 'immediate' },
    );
  } catch (batchError) {
    log.warn(
      { err: dbErrorFields(batchError) },
      'link tables backfill batch failed; retrying it one page at a time',
    );
    try {
      await mirrorHeadsBeforeIndexing(db, ONE_PAGE.index);
      return await db.transaction((tx) => backfillStep(tx, db.now(), ONE_PAGE), {
        mode: 'immediate',
      });
    } catch (error) {
      const deferred = await db.transaction((tx) => deferFailingPage(tx, db.now()), {
        mode: 'immediate',
      });
      if (deferred === undefined) throw error;
      incrementLinkTablesBackfillPageFailure();
      if (deferred.outcome === 'retrying') {
        const { docId, attempts, retryAfterMs } = deferred;
        log.warn(
          { docId, attempts, retryAfterMs, err: dbErrorFields(error) },
          'link tables backfill could not rebuild a page and retries it later; link reads keep refusing',
        );
        return { kind: 'deferred', attempts, retryAfterMs, done: false };
      }
      const { docId, attempts, alert, brainId } = deferred;
      log.warn(
        {
          ...(alert ? { event: LINK_TABLES_BACKFILL_QUARANTINED_EVENT } : {}),
          docId,
          attempts,
          ...(brainId === undefined ? {} : { brainId }),
          err: dbErrorFields(error),
        },
        'link tables backfill quarantined a page after repeated failures; an edit that rewrites its links or deleting it clears it, a restart retries it, and link reads answer with its last indexed links',
      );
      return { kind: 'deferred', attempts, done: false };
    }
  }
}

export async function runLinkTablesBackfill(
  db: BrainDb,
  options: LinkTablesBackfillOptions = {},
): Promise<LinkTablesBackfillPass> {
  if (
    (await db.query(`SELECT 1 WHERE ${LINK_TABLES_NOT_BUILT_SQL}`)).rowCount === 0 &&
    (await db.query(RETRY_DUE_SQL, [db.now()])).rowCount === 0
  )
    return { steps: [], settled: true };
  const budgetMs = options.budgetMs ?? LINK_TABLES_BACKFILL_PASS_BUDGET_MS;
  const started = performance.now();
  const steps: LinkTablesBackfillStep[] = [];
  for (;;) {
    if (steps.length > 0) {
      await yieldToEventLoop();
      await options.betweenSteps?.();
      if (performance.now() - started >= budgetMs) return { steps, settled: false };
    }
    const stepStarted = performance.now();
    const step = await stepLinkTablesBackfill(db);
    if (step.kind === 'idle') return { steps, settled: true };
    steps.push(step);
    if (step.kind === 'cataloged' || step.kind === 'indexed')
      log.info(
        {
          linkTablesVersion: LINK_TABLES_VERSION,
          phase: step.kind,
          pages: step.pages,
          done: step.done,
          durationMs: Math.round(performance.now() - stepStarted),
        },
        'link tables backfill step',
      );
    if (step.done) return { steps, settled: true };
  }
}
