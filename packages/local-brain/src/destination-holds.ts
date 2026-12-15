import { CustodyStore, type DocKey } from '@inkeep/openknowledge-daemon';
import type { BrainTransaction as ProjectTransaction } from '@inkeep/openknowledge-sqlite-storage/db/contract';

const OUTSIDE_EDIT = 'external-edit';
const DESTINATION_CONFLICTS: ReadonlySet<string> = new Set([OUTSIDE_EDIT, 'external-deletion']);
const RENAME_SOURCE_CONFLICT = 'rename-versus-external-edit';

interface LatestObligation {
  readonly operation_id: number;
  readonly rel_path: string;
  readonly deleted: number;
}

export function latestObligation(
  tx: ProjectTransaction,
  bindingId: string,
  docId: string,
): LatestObligation | undefined {
  return tx.query<LatestObligation>(
    `SELECT o.operation_id, o.rel_path, o.deleted FROM local_projection_obligations o
      JOIN local_projection_bindings b ON b.binding_id = o.binding_id
        AND b.generation = o.generation AND b.binding_epoch = o.binding_epoch AND b.state = 'active'
      WHERE o.binding_id = ? AND o.doc_id = ? AND o.superseded_by IS NULL
      ORDER BY o.operation_id DESC LIMIT 1`,
    [bindingId, docId],
  ).rows[0];
}

function isDestinationConflict(reason: string): boolean {
  return DESTINATION_CONFLICTS.has(reason);
}

function conflictPaths(
  tx: ProjectTransaction,
  bindingId: string,
  key: DocKey,
  admits: (reason: string) => boolean,
): string[] | undefined {
  const paths: string[] = [];
  for (const conflict of CustodyStore.fromTransaction(tx).readConflicts(key)) {
    if (!admits(conflict.reason) || conflict.createdSeq === null) return undefined;
    const raisedAt = tx.query<{ rel_path: string }>(
      'SELECT rel_path FROM local_projection_obligations WHERE binding_id = ? AND doc_id = ? AND operation_id = ?',
      [bindingId, key.docId, conflict.createdSeq],
    ).rows[0]?.rel_path;
    if (raisedAt === undefined) return undefined;
    paths.push(raisedAt);
  }
  return paths;
}

export function destinationConflictPaths(
  tx: ProjectTransaction,
  bindingId: string,
  key: DocKey,
): string[] | undefined {
  return conflictPaths(tx, bindingId, key, isDestinationConflict);
}

export function destinationHoldPath(
  tx: ProjectTransaction,
  bindingId: string,
  key: DocKey,
): string | undefined {
  const raisedAt = destinationConflictPaths(tx, bindingId, key);
  if (raisedAt === undefined || raisedAt.length === 0) return undefined;
  const latest = latestObligation(tx, bindingId, key.docId);
  if (latest === undefined || latest.deleted !== 0) return undefined;
  return raisedAt.every((relPath) => relPath === latest.rel_path) ? latest.rel_path : undefined;
}

export function heldOnlyByFileAt(
  tx: ProjectTransaction,
  bindingId: string,
  key: DocKey,
  relPath: string,
): boolean {
  const custody = CustodyStore.fromTransaction(tx);
  const conflicts = custody.readConflicts(key);
  if (conflicts.length === 0) return false;
  if (conflicts.every(({ reason }) => reason === RENAME_SOURCE_CONFLICT))
    return custody.readPublication(key) === null;
  if (destinationHoldPath(tx, bindingId, key) === relPath) return true;
  if (custody.readPublication(key) !== null) return false;
  const latest = latestObligation(tx, bindingId, key.docId);
  if (latest === undefined || latest.deleted !== 0) return false;
  return conflictPaths(tx, bindingId, key, () => true)?.every((path) => path === relPath) === true;
}

export function outsideEditAwaitsIntake(
  tx: ProjectTransaction,
  key: DocKey,
  relPath: string,
): boolean {
  const custody = CustodyStore.fromTransaction(tx);
  const conflicts = custody.readConflicts(key);
  return (
    custody.readPublication(key) === null &&
    custody.readMapping(key)?.relPath === relPath &&
    conflicts.length > 0 &&
    conflicts.every(({ reason }) => reason === OUTSIDE_EDIT)
  );
}
