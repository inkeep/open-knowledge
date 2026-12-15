import {
  type CommittedCommand,
  type DocId,
  DUPLICATE_WINDOW_MS,
} from '@inkeep/openknowledge-server/storage-runtime';
import type { BrainTransaction } from '../db/contract.ts';
import { isResidualEchoSession } from '../writer-sessions.ts';

const RECENT_WRITES_RETENTION_MS = 3 * DUPLICATE_WINDOW_MS;

interface RecentWrite {
  readonly docId: DocId;
  readonly session: string;
  readonly principal: string;
  readonly commandHash: string | null;
  readonly actorTimestamp: number;
}

export interface DuplicateGuard {
  readonly session: string;
  readonly principal: string;
  readonly hash: string;
  readonly since: number;
}

function writeKey(write: RecentWrite): string {
  return JSON.stringify([write.docId, write.session, write.principal, write.commandHash]);
}

export function recordRecentWrites(tx: BrainTransaction, writes: readonly RecentWrite[]): void {
  const newestByKey = new Map<string, RecentWrite>();
  for (const write of writes) {
    if (isResidualEchoSession(write.session)) continue;
    const key = writeKey(write);
    const seen = newestByKey.get(key);
    if (!seen || seen.actorTimestamp < write.actorTimestamp) newestByKey.set(key, write);
  }
  if (newestByKey.size === 0) return;
  let newest = Number.NEGATIVE_INFINITY;
  for (const write of newestByKey.values()) {
    tx.query(
      'INSERT INTO recent_writes (doc_id, session, principal, command_hash, actor_timestamp) VALUES (?, ?, ?, ?, ?)',
      [write.docId, write.session, write.principal, write.commandHash, write.actorTimestamp],
    );
    newest = Math.max(newest, write.actorTimestamp);
  }
  tx.query('DELETE FROM recent_writes WHERE actor_timestamp < ?', [
    newest - RECENT_WRITES_RETENTION_MS,
  ]);
}

const GUARDED_WRITES =
  'FROM recent_writes WHERE session = $1 AND actor_timestamp >= $2 AND command_hash = $3 AND principal = $4';

export function readCommittedCommand(
  tx: BrainTransaction,
  guard: DuplicateGuard,
): CommittedCommand | undefined {
  const params = [guard.session, guard.since, guard.hash, guard.principal];
  const [row] = tx.query<{ committed_at: number | null; files: number }>(
    `SELECT MAX(actor_timestamp) AS committed_at, COUNT(DISTINCT doc_id) AS files ${GUARDED_WRITES}`,
    params,
  ).rows;
  if (row?.committed_at == null) return undefined;
  const committedAt = Number(row.committed_at);
  const [changed] = tx.query<{ changed: number }>(
    `SELECT COUNT(DISTINCT doc_id) AS changed FROM recent_writes WHERE actor_timestamp > $5 AND doc_id IN (SELECT doc_id ${GUARDED_WRITES})`,
    [...params, committedAt],
  ).rows;
  const changedSince = Number(changed?.changed ?? 0);
  return {
    committedAt,
    files: Number(row.files),
    ...(changedSince > 0 ? { changedSince } : {}),
  };
}

export function readRecentlyWrittenDocIds(
  tx: BrainTransaction,
  session: string,
  since: number,
): string[] {
  return tx
    .query<{ doc_id: string }>(
      'SELECT DISTINCT doc_id FROM recent_writes WHERE session = ? AND actor_timestamp >= ?',
      [session, since],
    )
    .rows.map((row) => row.doc_id);
}
