import { createHash } from 'node:crypto';
import { DISPLACED_VERSION_TTL_MS } from '@inkeep/openknowledge-core';
import type { BrainTransaction as ProjectTransaction } from '@inkeep/openknowledge-sqlite-storage/db/contract';

interface DisplacedDocument {
  readonly workspaceId: string;
  readonly docId: string;
}

function contentHash(bytes: Uint8Array): string {
  return createHash('sha256').update(bytes).digest('hex');
}

export function recordDisplacedVersion(
  tx: ProjectTransaction,
  document: DisplacedDocument,
  displaced: Uint8Array | undefined,
  written: Uint8Array,
): void {
  const now = Date.now();
  const writtenHash = contentHash(written);
  tx.query(
    `DELETE FROM local_displaced_versions WHERE displaced_at <= ?
    OR (workspace_id = ? AND doc_id = ? AND content_hash = ?)`,
    [now - DISPLACED_VERSION_TTL_MS, document.workspaceId, document.docId, writtenHash],
  );
  if (displaced === undefined) return;
  const displacedHash = contentHash(displaced);
  if (displacedHash === writtenHash) return;
  tx.query(
    `INSERT INTO local_displaced_versions (workspace_id, doc_id, content_hash, displaced_at)
    VALUES (?, ?, ?, ?)
    ON CONFLICT (workspace_id, doc_id, content_hash) DO UPDATE SET displaced_at = excluded.displaced_at`,
    [document.workspaceId, document.docId, displacedHash, now],
  );
}

export function isDisplacedVersion(
  tx: ProjectTransaction,
  document: DisplacedDocument,
  bytes: Uint8Array,
): boolean {
  return (
    tx.query(
      `SELECT 1 FROM local_displaced_versions
      WHERE workspace_id = ? AND doc_id = ? AND content_hash = ? AND displaced_at > ?`,
      [
        document.workspaceId,
        document.docId,
        contentHash(bytes),
        Date.now() - DISPLACED_VERSION_TTL_MS,
      ],
    ).rows.length > 0
  );
}

export function forgetDisplacedVersions(tx: ProjectTransaction, docId?: string): void {
  if (docId === undefined) tx.query('DELETE FROM local_displaced_versions');
  else tx.query('DELETE FROM local_displaced_versions WHERE doc_id = ?', [docId]);
}
