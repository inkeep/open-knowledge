import type { BrainTransaction } from '../db/open.ts';

export const DOC_CLEANUP_RESTORE_ABORT = 'doc_cleanup_restore_refused';

export class RestoreArchivedError extends Error {
  readonly id: string;

  constructor(id: string) {
    super(`Deleted item can no longer be restored: ${id}`);
    this.name = 'RestoreArchivedError';
    this.id = id;
  }
}

export interface ArchivedRestoreCheck {
  readonly deletedDocCleanup: boolean;
  readonly restorableUntil: number;
  readonly now: number;
  readonly hasCleanupJob: () => boolean;
}

export function restorableUntil(row: {
  readonly deletedAt: number;
  readonly restorableUntil: number | null;
}): number {
  return row.restorableUntil ?? row.deletedAt;
}

export function restoreRefusedAsArchived(check: ArchivedRestoreCheck): boolean {
  if (!check.deletedDocCleanup) return false;
  return check.now >= check.restorableUntil || check.hasCleanupJob();
}

export function docHasCleanupJob(conn: BrainTransaction, docId: string): boolean {
  return conn.query('SELECT 1 FROM doc_cleanup WHERE doc_id = $1', [docId]).rows.length > 0;
}

export function isDocCleanupRestoreViolation(err: unknown): boolean {
  let current: unknown = err;
  for (let depth = 0; depth < 4; depth += 1) {
    if (current === null || typeof current !== 'object') return false;
    const candidate = current as { message?: unknown; cause?: unknown };
    if (
      typeof candidate.message === 'string' &&
      candidate.message.includes(DOC_CLEANUP_RESTORE_ABORT)
    )
      return true;
    current = candidate.cause;
  }
  return false;
}
