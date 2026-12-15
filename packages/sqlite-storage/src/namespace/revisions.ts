import type { BrainTransaction } from '../db/contract.ts';
import { ROOT_PARENT_SENTINEL } from '../db/schema.ts';

export const DOCUMENT_CONTENT_MODIFIED_RESOLUTION_MS = 10_000;

function directoryKey(parentFolderId: string | null): string {
  return parentFolderId ?? ROOT_PARENT_SENTINEL;
}

function bumpBrain(tx: BrainTransaction, brainId: string): void {
  const result = tx.query(
    'UPDATE brains SET namespace_revision = namespace_revision + 1 WHERE brain_id = ?',
    [brainId],
  );
  if (result.rowCount !== 1) throw new Error(`Namespace revision brain is missing: ${brainId}`);
}

function bumpDirectory(
  tx: BrainTransaction,
  parentFolderId: string | null,
  childDelta: -1 | 0 | 1,
  timestamp: number,
): void {
  const key = directoryKey(parentFolderId);
  const result = tx.query(
    `UPDATE directory_revisions SET revision = revision + 1, child_count = child_count + ?,
       updated_at = ? WHERE parent_folder_key = ? AND child_count + ? >= 0`,
    [childDelta, timestamp, key, childDelta],
  );
  if (result.rowCount === 1) return;
  const live = tx.query<{ child_count: number }>(
    `SELECT
       (SELECT COUNT(*) FROM folders WHERE parent_folder_id IS ? AND deleted_at IS NULL) +
       (SELECT COUNT(*) FROM docs WHERE parent_folder_id IS ? AND deleted_at IS NULL) +
       (SELECT COUNT(*) FROM assets WHERE parent_folder_id IS ? AND deleted_at IS NULL) +
       (SELECT COUNT(*) FROM symlinks WHERE parent_folder_id IS ? AND deleted_at IS NULL) +
       (SELECT COUNT(*) FROM uploads WHERE parent_folder_id IS ?
          AND state IN ('uploading', 'unfinished') AND replace_expected_etag IS NULL
          AND sync_operation_id IS NULL)
       AS child_count`,
    [parentFolderId, parentFolderId, parentFolderId, parentFolderId, parentFolderId],
  ).rows[0]?.child_count;
  if (live === undefined) throw new Error(`Directory child count cannot be rebuilt: ${key}`);
  tx.query(
    `INSERT INTO directory_revisions(parent_folder_key, revision, child_count, updated_at)
     VALUES(?, 1, ?, ?)
     ON CONFLICT(parent_folder_key) DO UPDATE SET
       revision = directory_revisions.revision + 1,
       child_count = excluded.child_count,
       updated_at = excluded.updated_at`,
    [key, live, timestamp],
  );
}

function touchContainingFolder(
  tx: BrainTransaction,
  parentFolderId: string | null,
  timestamp: number,
): void {
  if (parentFolderId === null) return;
  const parent = tx.query<{ parent_folder_id: string | null }>(
    `SELECT parent_folder_id FROM folders
     WHERE folder_id = ? AND deleted_at IS NULL`,
    [parentFolderId],
  ).rows[0];
  if (parent === undefined) throw new Error(`Containing folder is missing: ${parentFolderId}`);
  tx.query('UPDATE folders SET content_modified_at = ? WHERE folder_id = ?', [
    timestamp,
    parentFolderId,
  ]);
  tx.wrote('folder');
  bumpDirectory(tx, parent.parent_folder_id, 0, timestamp);
}

export function rebuildDirectoryRevision(
  tx: BrainTransaction,
  folderId: string,
  timestamp: number,
): void {
  tx.query('DELETE FROM directory_revisions WHERE parent_folder_key = ?', [folderId]);
  bumpDirectory(tx, folderId, 0, timestamp);
}

export function ensureDirectoryRevision(
  tx: BrainTransaction,
  folderId: string,
  timestamp: number,
): void {
  tx.query(
    `INSERT INTO directory_revisions(parent_folder_key, revision, child_count, updated_at)
     VALUES(?, 0, 0, ?) ON CONFLICT(parent_folder_key) DO NOTHING`,
    [folderId, timestamp],
  );
}

export function recordNamespaceCreate(
  tx: BrainTransaction,
  input: {
    readonly brainId: string;
    readonly parentFolderId: string | null;
    readonly folderId?: string;
    readonly timestamp: number;
  },
): void {
  if (input.folderId !== undefined) ensureDirectoryRevision(tx, input.folderId, input.timestamp);
  bumpDirectory(tx, input.parentFolderId, 1, input.timestamp);
  touchContainingFolder(tx, input.parentFolderId, input.timestamp);
  bumpBrain(tx, input.brainId);
}

export function recordNamespaceDelete(
  tx: BrainTransaction,
  input: {
    readonly brainId: string;
    readonly parentFolderId: string | null;
    readonly timestamp: number;
  },
): void {
  bumpDirectory(tx, input.parentFolderId, -1, input.timestamp);
  touchContainingFolder(tx, input.parentFolderId, input.timestamp);
  bumpBrain(tx, input.brainId);
}

export function recordNamespaceRename(
  tx: BrainTransaction,
  input: {
    readonly brainId: string;
    readonly sourceParentFolderId: string | null;
    readonly targetParentFolderId: string | null;
    readonly timestamp: number;
  },
): void {
  if (input.sourceParentFolderId === input.targetParentFolderId) {
    bumpDirectory(tx, input.sourceParentFolderId, 0, input.timestamp);
  } else {
    bumpDirectory(tx, input.sourceParentFolderId, -1, input.timestamp);
    bumpDirectory(tx, input.targetParentFolderId, 1, input.timestamp);
    touchContainingFolder(tx, input.sourceParentFolderId, input.timestamp);
    touchContainingFolder(tx, input.targetParentFolderId, input.timestamp);
  }
  bumpBrain(tx, input.brainId);
}

export function recordNamespaceContentChange(
  tx: BrainTransaction,
  input: {
    readonly brainId: string;
    readonly parentFolderId: string | null;
    readonly timestamp: number;
  },
): void {
  bumpDirectory(tx, input.parentFolderId, 0, input.timestamp);
  bumpBrain(tx, input.brainId);
}

export function touchDocumentNamespaceContent(
  tx: BrainTransaction,
  docId: string,
  epoch: string,
  timestamp: number,
): boolean {
  let doc:
    | {
        content_modified_at: number;
        parent_folder_id: string | null;
        brain_id: string;
      }
    | undefined;
  try {
    doc = tx.query<{
      content_modified_at: number;
      parent_folder_id: string | null;
      brain_id: string;
    }>(
      `SELECT brain_id, parent_folder_id, content_modified_at FROM docs
       WHERE doc_id = ? AND current_epoch = ? AND deleted_at IS NULL`,
      [docId, epoch],
    ).rows[0];
  } catch (error) {
    if (String(error).includes('no such column: content_modified_at')) return false;
    throw error;
  }
  if (
    doc === undefined ||
    doc.content_modified_at + DOCUMENT_CONTENT_MODIFIED_RESOLUTION_MS > timestamp
  )
    return false;
  tx.query('UPDATE docs SET content_modified_at = ? WHERE doc_id = ?', [timestamp, docId]);
  tx.wrote('document');
  recordNamespaceContentChange(tx, {
    brainId: doc.brain_id,
    parentFolderId: doc.parent_folder_id,
    timestamp,
  });
  return true;
}
