import { Buffer } from 'node:buffer';
import type { DocId } from '@inkeep/openknowledge-server/storage-runtime';
import * as Y from 'yjs';
import type { BrainDb, BrainQueryable } from '../db/contract.ts';
import { insertKeyframe } from '../persistence/payloads.ts';
import { replayDocState } from '../persistence/replay.ts';

export interface LogHead {
  readonly doc: string;
  readonly epoch: string;
  readonly head: number;
}

async function heads(db: BrainQueryable, sql: string): Promise<LogHead[]> {
  const { rows } = await db.query<{ doc: string; epoch: string; head: number }>(sql);
  return rows.map((row) => ({ doc: row.doc, epoch: row.epoch, head: Number(row.head) }));
}

export function storedLogHeads(db: BrainQueryable): Promise<LogHead[]> {
  return heads(
    db,
    'SELECT doc_id AS doc, epoch, head_seq AS head FROM doc_log_state ORDER BY doc_id, epoch',
  );
}

export function highestLogSeqs(db: BrainQueryable): Promise<LogHead[]> {
  return heads(
    db,
    'SELECT doc_id AS doc, epoch, MAX(seq) AS head FROM doc_updates GROUP BY doc_id, epoch ORDER BY doc_id, epoch',
  );
}

export function lowestLogSeqs(db: BrainQueryable): Promise<LogHead[]> {
  return heads(
    db,
    'SELECT doc_id AS doc, epoch, MIN(seq) AS head FROM doc_updates GROUP BY doc_id, epoch ORDER BY doc_id, epoch',
  );
}

export async function pruneLogThroughHead(
  db: BrainDb,
  doc: { readonly id: DocId; readonly epoch: string },
  head: number,
): Promise<void> {
  const snapshot = new Y.Doc();
  await replayDocState(db, snapshot, doc.id, doc.epoch, head);
  const bytes = Buffer.from(Y.encodeStateAsUpdate(snapshot));
  snapshot.destroy();
  await db.transaction((tx) => {
    insertKeyframe(tx, { docId: doc.id, epoch: doc.epoch, uptoSeq: head, bytes });
    tx.query('DELETE FROM doc_update_chunks WHERE doc_id = ?', [doc.id]);
    tx.query('DELETE FROM doc_updates WHERE doc_id = ?', [doc.id]);
  });
}
