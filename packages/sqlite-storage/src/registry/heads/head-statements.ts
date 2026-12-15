import type { BrainTransaction } from '../../db/contract.ts';

export interface HeadChunk {
  readonly index: number;
  readonly mdText: string;
  readonly overlap: string;
}

export interface HeadPayload {
  readonly docId: string;
  readonly epoch: string;
  readonly seq: number;
  readonly totalBytes: number;
  readonly chunks: readonly HeadChunk[];
}

function sqlInsertChunks(tx: BrainTransaction, docId: string, chunks: readonly HeadChunk[]): void {
  for (const chunk of chunks)
    tx.query('INSERT INTO doc_md_chunks (doc_id,chunk_index,md_text,overlap) VALUES (?,?,?,?)', [
      docId,
      chunk.index,
      chunk.mdText,
      chunk.overlap,
    ]);
}

export function sqlWriteLiveHead(tx: BrainTransaction, head: HeadPayload): boolean {
  tx.wrote('document-head');
  const inserted = tx.query(
    `INSERT INTO doc_md_heads (doc_id,epoch,seq,total_bytes,chunk_count)
       SELECT ?,?,?,?,? WHERE EXISTS (SELECT 1 FROM docs WHERE doc_id=? AND current_epoch=? AND deleted_at IS NULL)
       ON CONFLICT(doc_id) DO UPDATE SET epoch=excluded.epoch,seq=excluded.seq,total_bytes=excluded.total_bytes,chunk_count=excluded.chunk_count,updated_at=excluded.updated_at
       WHERE excluded.epoch<>doc_md_heads.epoch OR excluded.seq>doc_md_heads.seq
       RETURNING doc_id`,
    [head.docId, head.epoch, head.seq, head.totalBytes, head.chunks.length, head.docId, head.epoch],
  );
  if (inserted.rows.length === 0) return false;
  tx.query('DELETE FROM doc_md_chunks WHERE doc_id=?', [head.docId]);
  sqlInsertChunks(tx, head.docId, head.chunks);
  return true;
}

export function sqlReplaceReplicaHead(tx: BrainTransaction, head: HeadPayload): void {
  tx.wrote('document-head');
  tx.query('DELETE FROM doc_md_chunks WHERE doc_id=?', [head.docId]);
  tx.query(
    `INSERT INTO doc_md_heads(doc_id,epoch,seq,total_bytes,chunk_count) VALUES(?,?,?,?,?)
     ON CONFLICT(doc_id) DO UPDATE SET epoch=excluded.epoch, seq=excluded.seq,
       total_bytes=excluded.total_bytes, chunk_count=excluded.chunk_count`,
    [head.docId, head.epoch, head.seq, head.totalBytes, head.chunks.length],
  );
  sqlInsertChunks(tx, head.docId, head.chunks);
}

export function sqlDeleteHead(tx: BrainTransaction, docId: string): void {
  if (tx.query('DELETE FROM doc_md_heads WHERE doc_id=?', [docId]).rowCount > 0)
    tx.wrote('document-head');
}

export function sqlDeleteReplicaHead(tx: BrainTransaction, docId: string): void {
  tx.wrote('document-head');
  tx.query('DELETE FROM doc_md_chunks WHERE doc_id=?', [docId]);
  tx.query('DELETE FROM doc_md_heads WHERE doc_id=?', [docId]);
}

export function sqlDeleteTombstonedHeads(tx: BrainTransaction, brainId: string): number {
  tx.wrote('document-head');
  return tx.query(
    `DELETE FROM doc_md_heads
     WHERE EXISTS (
       SELECT 1
       FROM docs d
       WHERE d.doc_id = doc_md_heads.doc_id
         AND d.brain_id = $1
         AND d.deleted_at IS NOT NULL
     )`,
    [brainId],
  ).rowCount;
}

export function sqlSetHeadPageMeta(
  tx: BrainTransaction,
  docId: string,
  meta: { readonly title: string | null; readonly icon: string | null },
): void {
  tx.wrote('document-head');
  tx.query('UPDATE doc_md_heads SET page_title=?, page_icon=? WHERE doc_id=?', [
    meta.title,
    meta.icon,
    docId,
  ]);
}
