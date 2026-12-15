import type { DocumentPath } from '@inkeep/openknowledge-core/document-path';
import type {
  DocId,
  StoredKeyframe,
  StoredStateSize,
} from '@inkeep/openknowledge-server/storage-runtime';
import type { BrainDb, BrainTransaction } from '../db/open.ts';
import type { DocLineageResolver } from './capture.ts';

export function readLatestKeyframe(
  tx: BrainTransaction,
  docId: DocId,
  epoch: string,
  throughSeq: number,
): StoredKeyframe | undefined {
  const row = tx.query<{ upto_seq: number; total_bytes: number }>(
    'SELECT upto_seq,total_bytes FROM doc_keyframes WHERE doc_id=? AND epoch=? AND upto_seq<=? ORDER BY upto_seq DESC LIMIT 1',
    [docId, epoch, throughSeq],
  ).rows[0];
  return row === undefined
    ? undefined
    : { uptoSeq: Number(row.upto_seq), bytes: Number(row.total_bytes) };
}

export function readStoredStateSize(
  tx: BrainTransaction,
  docId: DocId,
  epoch: string,
  throughSeq: number,
): StoredStateSize {
  const keyframe = readLatestKeyframe(tx, docId, epoch, throughSeq);
  const tail = tx.query<{ tail_rows: number; tail_bytes: number }>(
    'SELECT count(*) AS tail_rows,coalesce(sum(total_bytes),0) AS tail_bytes FROM doc_updates WHERE doc_id=? AND epoch=? AND seq>? AND seq<=?',
    [docId, epoch, keyframe?.uptoSeq ?? -1, throughSeq],
  ).rows[0];
  const tailRows = Number(tail?.tail_rows ?? 0);
  const tailBytes = Number(tail?.tail_bytes ?? 0);
  return { keyframe, tailRows, tailBytes, storedBytes: (keyframe?.bytes ?? 0) + tailBytes };
}

export function readStoredBytes(
  db: Pick<BrainDb, 'transaction'>,
  docId: DocId,
  epoch: string,
  throughSeq: number,
): Promise<number> {
  return db.transaction((tx) => readStoredStateSize(tx, docId, epoch, throughSeq).storedBytes, {
    mode: 'deferred',
  });
}

export function createStoredStateSizeReader(options: {
  readonly db: BrainDb;
  readonly registry: DocLineageResolver;
}): (name: DocumentPath) => Promise<StoredStateSize | undefined> {
  const { db, registry } = options;
  return async (name) => {
    const lineage = registry.lookupForLoad(name);
    if (lineage === undefined) return undefined;
    return db.transaction(
      (tx) => readStoredStateSize(tx, lineage.id, lineage.epoch, Number.MAX_SAFE_INTEGER),
      { mode: 'deferred' },
    );
  };
}
