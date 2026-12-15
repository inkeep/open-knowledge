import { randomUUID } from 'node:crypto';
import { alarmSchedulingTransaction, type BrainDb, type BrainTransaction } from '../db/contract.ts';
import { BRAIN_FEED_KINDS, type BrainFeedKind } from '../db/schema.ts';

export const BRAIN_FEED_BACKFILL_BATCH = 500;

export interface BrainFeedState {
  readonly feedId: string;
  readonly headPos: number;
  readonly pruneFloor: number;
  readonly enabled: boolean;
  readonly suspended: boolean;
  readonly backfillKind: BrainFeedKind;
  readonly backfillEntityId: string;
  readonly backfillComplete: boolean;
}

export type BrainFeedEnableOutcome = 'rotated' | 'already-enabled' | 'deferred-to-import-seal';

export type BrainFeedDisableOutcome = 'disabled' | 'already-disabled';

const ENTITY_TABLES: Record<BrainFeedKind, { readonly table: string; readonly id: string }> = {
  asset: { table: 'assets', id: 'asset_id' },
  doc: { table: 'docs', id: 'doc_id' },
  folder: { table: 'folders', id: 'folder_id' },
  symlink: { table: 'symlinks', id: 'symlink_id' },
};

const STAMPED_AT_SQL = "CAST(unixepoch('subsec') * 1000 AS INTEGER)";

interface StateRow {
  feed_id: string;
  head_pos: number;
  prune_floor: number;
  enabled: number;
  suspended: number;
  backfill_kind: BrainFeedKind;
  backfill_entity_id: string;
  backfill_complete: number;
}

export function readBrainFeedState(tx: BrainTransaction): BrainFeedState | undefined {
  const row = tx.query<StateRow>(
    `SELECT feed_id, head_pos, prune_floor, enabled, suspended, backfill_kind, backfill_entity_id,
            backfill_complete
       FROM brain_feed_state WHERE id = 1`,
  ).rows[0];
  if (!row) return undefined;
  return {
    feedId: row.feed_id,
    headPos: Number(row.head_pos),
    pruneFloor: Number(row.prune_floor),
    enabled: Number(row.enabled) === 1,
    suspended: Number(row.suspended) === 1,
    backfillKind: row.backfill_kind,
    backfillEntityId: row.backfill_entity_id,
    backfillComplete: Number(row.backfill_complete) === 1,
  };
}

export function rotateBrainFeed(tx: BrainTransaction): string {
  const feedId = randomUUID();
  tx.query('DELETE FROM brain_feed');
  tx.query('DELETE FROM brain_feed_consumers');
  tx.query(
    `INSERT INTO brain_feed_state
       (id, feed_id, head_pos, prune_floor, enabled, suspended, backfill_kind, backfill_entity_id,
        backfill_complete)
     VALUES (1, ?, 0, 0, 1, 0, ?, '', 0)
     ON CONFLICT(id) DO UPDATE SET
       feed_id = excluded.feed_id, head_pos = 0, prune_floor = 0, enabled = 1, suspended = 0,
       backfill_kind = excluded.backfill_kind, backfill_entity_id = '', backfill_complete = 0`,
    [feedId, BRAIN_FEED_KINDS[0]],
  );
  return feedId;
}

export function ensureBrainFeedEnabled(tx: BrainTransaction): BrainFeedEnableOutcome {
  const state = readBrainFeedState(tx);
  if (state?.enabled) return 'already-enabled';
  if (state?.suspended) {
    tx.query('UPDATE brain_feed_state SET enabled = 1 WHERE id = 1');
    return 'deferred-to-import-seal';
  }
  rotateBrainFeed(tx);
  return 'rotated';
}

export function disableBrainFeed(tx: BrainTransaction): BrainFeedDisableOutcome {
  return tx.query('UPDATE brain_feed_state SET enabled = 0 WHERE id = 1 AND enabled = 1').rowCount >
    0
    ? 'disabled'
    : 'already-disabled';
}

export function pauseBrainFeedStamping(tx: BrainTransaction): void {
  tx.query('UPDATE brain_feed_state SET suspended = 1 WHERE id = 1');
}

export function suspendBrainFeedForImport(tx: BrainTransaction): void {
  tx.query(
    `INSERT INTO brain_feed_state (id, feed_id, enabled, suspended) VALUES (1, ?, 0, 1)
     ON CONFLICT(id) DO UPDATE SET suspended = 1`,
    [randomUUID()],
  );
}

export function resumeBrainFeedAfterReset(tx: BrainTransaction): void {
  const state = readBrainFeedState(tx);
  if (!state) return;
  if (state.enabled) rotateBrainFeed(tx);
  else tx.query('UPDATE brain_feed_state SET suspended = 0 WHERE id = 1');
}

export interface BrainFeedBackfillStep {
  readonly stamped: number;
  readonly complete: boolean;
}

export function stepBrainFeedBackfill(
  tx: BrainTransaction,
  limit: number = BRAIN_FEED_BACKFILL_BATCH,
): BrainFeedBackfillStep {
  const state = readBrainFeedState(tx);
  if (!state?.enabled || state.suspended || state.backfillComplete)
    return { stamped: 0, complete: state?.backfillComplete ?? false };
  let kindIndex = BRAIN_FEED_KINDS.indexOf(state.backfillKind);
  let after = state.backfillEntityId;
  let remaining = Math.max(1, limit);
  let stamped = 0;
  let complete = false;
  while (remaining > 0) {
    const kind = BRAIN_FEED_KINDS[kindIndex] as BrainFeedKind;
    const { table, id } = ENTITY_TABLES[kind];
    const span = tx.query<{ n: number; last: string | null }>(
      `SELECT COUNT(*) AS n, MAX(${id}) AS last
         FROM (SELECT ${id} FROM ${table} WHERE ${id} > ? ORDER BY ${id} LIMIT ?)`,
      [after, remaining],
    ).rows[0];
    const count = Number(span?.n ?? 0);
    if (count > 0 && span?.last != null) {
      tx.query(
        `INSERT INTO brain_feed (kind, entity_id, feed_pos, stamped_at, deleted)
         SELECT ?, ${id}, (SELECT head_pos FROM brain_feed_state WHERE id = 1)
                  + row_number() OVER (ORDER BY ${id}), ${STAMPED_AT_SQL}, 0
           FROM ${table} WHERE ${id} > ? AND ${id} <= ?
         ON CONFLICT(kind, entity_id) DO UPDATE SET
           feed_pos = excluded.feed_pos, stamped_at = excluded.stamped_at, deleted = 0`,
        [kind, after, span.last],
      );
      tx.query('UPDATE brain_feed_state SET head_pos = head_pos + ? WHERE id = 1', [count]);
      after = span.last;
      stamped += count;
    }
    if (count === remaining) break;
    remaining -= count;
    if (kindIndex === BRAIN_FEED_KINDS.length - 1) {
      complete = true;
      break;
    }
    kindIndex += 1;
    after = '';
  }
  tx.query(
    `UPDATE brain_feed_state
        SET backfill_kind = ?, backfill_entity_id = ?, backfill_complete = ? WHERE id = 1`,
    [BRAIN_FEED_KINDS[kindIndex], after, complete ? 1 : 0],
  );
  return { stamped, complete };
}

export async function runBrainFeedBackfill(
  db: BrainDb,
  limit: number = BRAIN_FEED_BACKFILL_BATCH,
): Promise<BrainFeedBackfillStep | undefined> {
  const due = await db.query<{ due: number }>(brainFeedBackfillDueQuery().due);
  if (due.rows.length === 0) return undefined;
  return alarmSchedulingTransaction(db, (tx) => stepBrainFeedBackfill(tx, limit));
}

export function brainFeedBackfillDueQuery(): {
  readonly tables: readonly string[];
  readonly due: string;
} {
  return {
    tables: ['brain_feed_state'],
    due: `SELECT ${STAMPED_AT_SQL} AS due FROM brain_feed_state WHERE id = 1 AND enabled = 1 AND suspended = 0 AND backfill_complete = 0`,
  };
}
