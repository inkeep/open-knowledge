import type { ArchiveStore } from '../archive/archive.ts';
import type { BrainDb, BrainTransaction } from '../db/contract.ts';

export interface CoverageTarget {
  readonly docId: string;
  readonly epoch: string;
  readonly through: number;
  readonly anchorSeq?: number;
}

export type CoverageCheck =
  | { readonly ok: true; readonly verifiedThrough: number; readonly heads: number }
  | { readonly ok: false; readonly outcome: 'unavailable'; readonly heads: number }
  | {
      readonly ok: false;
      readonly outcome: 'missing' | 'mismatch';
      readonly key: string | null;
      readonly detail: string;
      readonly heads: number;
    };

interface Receipt {
  readonly object_key: string;
  readonly kind: 'rows' | 'fragment';
  readonly from_seq: number;
  readonly through_seq: number;
  readonly stored_bytes: number;
  readonly sha256: string;
}

type HeadCheck =
  | 'ok'
  | 'unavailable'
  | { readonly outcome: 'missing' | 'mismatch'; readonly detail: string };

async function headCheck(archive: ArchiveStore, receipt: Receipt): Promise<HeadCheck> {
  const head = await archive.head(receipt.object_key);
  if (!head.ok) {
    return head.reason === 'unavailable'
      ? 'unavailable'
      : { outcome: 'missing', detail: `${receipt.object_key} is not in the archive` };
  }
  if (head.sha256 !== receipt.sha256 || head.size !== Number(receipt.stored_bytes)) {
    return {
      outcome: 'mismatch',
      detail: `${receipt.object_key} holds ${head.size} bytes with checksum ${head.sha256 ?? 'none'}, not the ${receipt.stored_bytes} bytes recorded at upload`,
    };
  }
  return 'ok';
}

function readVerifiedThrough(tx: BrainTransaction, target: CoverageTarget): number {
  const row = tx.query<{ verified_through: number }>(
    'SELECT verified_through FROM doc_log_state WHERE doc_id = ? AND epoch = ?',
    [target.docId, target.epoch],
  ).rows[0];
  return Number(row?.verified_through ?? 0);
}

function readNextRowsObject(
  tx: BrainTransaction,
  target: CoverageTarget,
  after: number,
): { readonly object: Receipt | undefined; readonly fragments: readonly Receipt[] } {
  const object = tx.query<Receipt>(
    `SELECT object_key, kind, from_seq, through_seq, stored_bytes, sha256 FROM doc_archive_objects
      WHERE doc_id = ? AND epoch = ? AND kind = 'rows' AND committed_at IS NOT NULL
        AND through_seq > ? ORDER BY from_seq LIMIT 1`,
    [target.docId, target.epoch, after],
  ).rows[0];
  if (object === undefined) return { object, fragments: [] };
  const fragments = tx.query<Receipt>(
    `SELECT object_key, kind, from_seq, through_seq, stored_bytes, sha256 FROM doc_archive_objects
      WHERE doc_id = ? AND epoch = ? AND kind = 'fragment' AND payload_type = 'row'
        AND committed_at IS NOT NULL AND verified_at IS NULL AND from_seq >= ? AND from_seq <= ?
      ORDER BY from_seq, fragment_index`,
    [target.docId, target.epoch, object.from_seq, object.through_seq],
  ).rows;
  return { object, fragments };
}

export async function verifyCoverage(
  db: Pick<BrainDb, 'transaction' | 'now'>,
  archive: ArchiveStore,
  target: CoverageTarget,
): Promise<CoverageCheck> {
  let heads = 0;
  const check = async (receipt: Receipt): Promise<CoverageCheck | undefined> => {
    heads += 1;
    const result = await headCheck(archive, receipt);
    if (result === 'ok') return undefined;
    if (result === 'unavailable') return { ok: false, outcome: 'unavailable', heads };
    return { ok: false, ...result, key: receipt.object_key, heads };
  };
  let verified = await db.transaction((tx) => readVerifiedThrough(tx, target), {
    mode: 'deferred',
  });
  while (verified < target.through) {
    const next = await db.transaction((tx) => readNextRowsObject(tx, target, verified), {
      mode: 'deferred',
    });
    const { object } = next;
    if (object === undefined || Number(object.from_seq) !== verified + 1) {
      return {
        ok: false,
        outcome: 'missing',
        key: null,
        detail: `no committed object archives row ${verified + 1}`,
        heads,
      };
    }
    for (const receipt of [...next.fragments, object]) {
      const failed = await check(receipt);
      if (failed !== undefined) return failed;
    }
    const through = Number(object.through_seq);
    await db.transaction(
      (tx) => {
        const at = db.now();
        for (const fragment of next.fragments) {
          tx.query(
            'UPDATE doc_archive_objects SET verified_at = ? WHERE doc_id = ? AND epoch = ? AND object_key = ?',
            [at, target.docId, target.epoch, fragment.object_key],
          );
        }
        tx.query(
          `UPDATE doc_archive_objects SET verified_at = ? WHERE doc_id = ? AND epoch = ? AND object_key = ?`,
          [at, target.docId, target.epoch, object.object_key],
        );
        tx.query(
          'UPDATE doc_log_state SET verified_through = MAX(verified_through, ?) WHERE doc_id = ? AND epoch = ?',
          [through, target.docId, target.epoch],
        );
      },
      { mode: 'immediate' },
    );
    verified = through;
  }
  if (target.anchorSeq !== undefined) {
    const anchors = await db.transaction(
      (tx) =>
        tx.query<Receipt>(
          `SELECT object_key, kind, from_seq, through_seq, stored_bytes, sha256 FROM doc_archive_objects
            WHERE doc_id = ? AND epoch = ? AND kind = 'fragment' AND payload_type = 'keyframe'
              AND from_seq = ? AND committed_at IS NOT NULL AND verified_at IS NULL
            ORDER BY fragment_index`,
          [target.docId, target.epoch, target.anchorSeq],
        ).rows,
      { mode: 'deferred' },
    );
    for (const anchor of anchors) {
      const failed = await check(anchor);
      if (failed !== undefined) return failed;
      await db.transaction(
        (tx) =>
          tx.query(
            'UPDATE doc_archive_objects SET verified_at = ? WHERE doc_id = ? AND epoch = ? AND object_key = ?',
            [db.now(), target.docId, target.epoch, anchor.object_key],
          ),
        { mode: 'immediate' },
      );
    }
  }
  return { ok: true, verifiedThrough: verified, heads };
}
