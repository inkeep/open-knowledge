import type { ArchiveStore } from '../archive/archive.ts';
import type { BrainDb, BrainTransaction } from '../db/contract.ts';
import { stageReceipt, uploadChecked } from './archive-seal.ts';
import { ArchiveSourceChecker } from './archive-source-check.ts';
import {
  type ArchiveLineage,
  type ArchiveWriterDeps,
  type ArchiveWriterSettings,
  buildPayloadFragments,
  DEFAULT_ARCHIVE_WRITER_SETTINGS,
} from './archive-writer.ts';
import { BufferMeter } from './payload-slices.ts';

export interface AnchorAttempt extends ArchiveLineage {
  readonly seq: number;
  readonly plannedAt: number;
}

export type AnchorCopy =
  | { readonly ok: true; readonly objects: number; readonly adopted: number }
  | { readonly ok: false; readonly outcome: 'backoff' | 'stale' }
  | {
      readonly ok: false;
      readonly outcome: 'verify-failed' | 'conflict';
      readonly detail: string;
    };

export interface CopyAnchorOptions {
  readonly db: Pick<BrainDb, 'transaction' | 'now'>;
  readonly archive: ArchiveStore;
  readonly attempt: AnchorAttempt;
  readonly inFlight: number;
  readonly writer?: ArchiveWriterSettings;
  readonly deps?: ArchiveWriterDeps;
  readonly meter?: BufferMeter;
}

export function hasCommittedAnchor(
  tx: BrainTransaction,
  docId: string,
  epoch: string,
  seq: number,
): boolean {
  const row = tx.query<{
    objects: number;
    bytes: number;
    total: number | null;
    last: number | null;
  }>(
    `SELECT COUNT(*) AS objects, COALESCE(SUM(uncompressed_bytes), 0) AS bytes,
            MAX(payload_total) AS total, MAX(fragment_index) AS last
       FROM doc_archive_objects
      WHERE doc_id = ? AND epoch = ? AND kind = 'fragment' AND payload_type = 'keyframe'
        AND from_seq = ? AND committed_at IS NOT NULL`,
    [docId, epoch, seq],
  ).rows[0];
  return (
    row !== undefined &&
    Number(row.objects) > 0 &&
    Number(row.bytes) === Number(row.total) &&
    Number(row.objects) === Number(row.last) + 1
  );
}

function attemptIsCurrent(tx: BrainTransaction, attempt: AnchorAttempt): boolean {
  const row = tx.query<{ through_seq: number; started_at: number }>(
    'SELECT through_seq, started_at FROM doc_prune_attempts WHERE doc_id = ? AND epoch = ?',
    [attempt.docId, attempt.epoch],
  ).rows[0];
  return (
    row !== undefined &&
    Number(row.through_seq) === attempt.seq &&
    Number(row.started_at) === attempt.plannedAt
  );
}

function discardStagedAnchor(tx: BrainTransaction, attempt: AnchorAttempt): void {
  if (!attemptIsCurrent(tx, attempt)) return;
  tx.query(
    `DELETE FROM doc_archive_objects
      WHERE doc_id = ? AND epoch = ? AND kind = 'fragment' AND payload_type = 'keyframe'
        AND from_seq = ? AND attempt_planned_at = ? AND committed_at IS NULL`,
    [attempt.docId, attempt.epoch, attempt.seq, attempt.plannedAt],
  );
}

function commitAnchor(tx: BrainTransaction, attempt: AnchorAttempt, at: number): boolean {
  if (!attemptIsCurrent(tx, attempt)) return false;
  const staged = tx.query<{
    objects: number;
    bytes: number;
    total: number | null;
    last: number | null;
  }>(
    `SELECT COUNT(*) AS objects, COALESCE(SUM(uncompressed_bytes), 0) AS bytes,
            MAX(payload_total) AS total, MAX(fragment_index) AS last
       FROM doc_archive_objects
      WHERE doc_id = ? AND epoch = ? AND kind = 'fragment' AND payload_type = 'keyframe'
        AND from_seq = ? AND attempt_planned_at = ? AND committed_at IS NULL`,
    [attempt.docId, attempt.epoch, attempt.seq, attempt.plannedAt],
  ).rows[0];
  if (
    staged === undefined ||
    Number(staged.objects) === 0 ||
    Number(staged.bytes) !== Number(staged.total) ||
    Number(staged.objects) !== Number(staged.last) + 1
  ) {
    return false;
  }
  tx.query(
    `UPDATE doc_archive_objects SET committed_at = ?
      WHERE doc_id = ? AND epoch = ? AND kind = 'fragment' AND payload_type = 'keyframe'
        AND from_seq = ? AND attempt_planned_at = ? AND committed_at IS NULL`,
    [at, attempt.docId, attempt.epoch, attempt.seq, attempt.plannedAt],
  );
  return true;
}

export async function copyAnchor(options: CopyAnchorOptions): Promise<AnchorCopy> {
  const { db, archive, attempt } = options;
  await db.transaction((tx) => discardStagedAnchor(tx, attempt), { mode: 'immediate' });
  const checker = new ArchiveSourceChecker(db, attempt);
  await checker.expectPayload({ kind: 'keyframe', seq: attempt.seq });
  const upload = await uploadChecked(
    {
      db,
      archive,
      inFlight: options.inFlight,
      stage: (object) =>
        db.transaction(
          (tx) => {
            if (attemptIsCurrent(tx, attempt)) {
              stageReceipt(tx, attempt, object.key, object.receipt);
            }
          },
          { mode: 'immediate' },
        ),
    },
    checker,
    buildPayloadFragments(
      db,
      attempt,
      { kind: 'keyframe', seq: attempt.seq },
      options.meter ?? new BufferMeter(),
      options.writer ?? DEFAULT_ARCHIVE_WRITER_SETTINGS,
      options.deps,
    ),
  );
  if (!upload.ok) {
    if (upload.outcome === 'backoff') return { ok: false, outcome: 'backoff' };
    return upload.outcome === 'verify-failed'
      ? { ok: false, outcome: 'verify-failed', detail: upload.problem }
      : { ok: false, outcome: 'conflict', detail: upload.detail };
  }
  const committed = await db.transaction((tx) => commitAnchor(tx, attempt, db.now()), {
    mode: 'immediate',
  });
  if (!committed) return { ok: false, outcome: 'stale' };
  return { ok: true, objects: upload.totals.objects, adopted: upload.totals.adopted };
}
