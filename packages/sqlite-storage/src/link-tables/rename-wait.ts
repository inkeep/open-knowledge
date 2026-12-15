import type { BrainTransaction } from '../db/contract.ts';
import { writeLinkIndex } from './index-write.ts';

export const LIVE_RENAME_WAITS_SQL = `FROM lg_mirror_wait p
  JOIN docs d ON d.doc_id = p.doc_id AND d.current_epoch = p.epoch
  WHERE p.cause = 'rename' AND d.deleted_at IS NULL`;

export function waitForRenameMirror(
  tx: BrainTransaction,
  head: { readonly docId: string; readonly epoch: string; readonly headSeq: number },
): void {
  writeLinkIndex(
    tx,
    `INSERT INTO lg_mirror_wait (cause, doc_id, epoch, seq) VALUES ('rename', ?, ?, ?)
       ON CONFLICT (cause, doc_id) DO UPDATE SET epoch = excluded.epoch, seq = excluded.seq
       WHERE lg_mirror_wait.epoch <> excluded.epoch OR lg_mirror_wait.seq < excluded.seq
       RETURNING cause`,
    [head.docId, head.epoch, head.headSeq],
  );
}

export function acknowledgeRenameWait(
  tx: BrainTransaction,
  { docId, epoch, seq }: { readonly docId: string; readonly epoch: string; readonly seq: number },
): void {
  writeLinkIndex(
    tx,
    `DELETE FROM lg_mirror_wait
      WHERE cause = 'rename' AND doc_id = ? AND epoch = ? AND seq <= ?
      RETURNING cause`,
    [docId, epoch, seq],
  );
}

export function releaseRenameWait(tx: BrainTransaction, docId: string, epoch: string): void {
  writeLinkIndex(
    tx,
    `DELETE FROM lg_mirror_wait
      WHERE cause = 'rename' AND doc_id = ? AND epoch = ?
      RETURNING cause`,
    [docId, epoch],
  );
}
