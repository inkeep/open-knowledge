import type { BrainTransaction } from '../db/contract.ts';

const PAGE_TRACE_TABLES = [
  'recovery_version',
  'conflict_record',
  'tombstone',
  'notice',
  'doc_status',
  'incident_history',
  'quarantine',
  'replica',
  'base_content',
  'pending_op',
  'echo_marker',
  'doc_mapping',
  'local_projection_obligations',
  'local_import_files',
  'local_displaced_versions',
  'search_documents',
] as const;

const PAGE_TRACE_STATEMENTS: readonly string[] = [
  ...PAGE_TRACE_TABLES.map((table) => `DELETE FROM ${table} WHERE doc_id = ?`),
  'UPDATE assets SET demoted_from_doc_id = NULL WHERE demoted_from_doc_id = ?',
  'UPDATE uploads SET demoted_from_doc_id = NULL WHERE demoted_from_doc_id = ?',
  "DELETE FROM brain_feed WHERE kind = 'doc' AND entity_id = ?",
];

export function eraseLocalPageTraces(tx: BrainTransaction, docId: string): number {
  let rows = 0;
  for (const statement of PAGE_TRACE_STATEMENTS) rows += tx.query(statement, [docId]).rowCount;
  return rows;
}

export function eraseLocalAssetTraces(tx: BrainTransaction, assetId: string): void {
  tx.query('DELETE FROM asset_custody WHERE asset_id = ?', [assetId]);
  tx.query("DELETE FROM brain_feed WHERE kind = 'asset' AND entity_id = ?", [assetId]);
}
