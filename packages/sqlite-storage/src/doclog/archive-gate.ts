export const ARCHIVE_GATE_FIELDS = ['archive_mismatches', 'archive_unverified'] as const;

const INTEGRITY_PARKS = `'object-missing', 'object-mismatch'`;

export const ARCHIVE_GATE_SQL = `SELECT
    COALESCE(SUM(s.prune_parked IN (${INTEGRITY_PARKS})), 0) AS archive_mismatches,
    COALESCE(SUM(CASE
      WHEN s.prune_parked IS NOT NULL THEN s.prune_parked NOT IN (${INTEGRITY_PARKS})
      WHEN s.block_cause IS NOT NULL THEN 1
      ELSE s.prune_errors > 0
        OR MAX(s.truncated_through, s.verified_through) < s.archived_through
        OR s.pending_since <= ?
    END), 0) AS archive_unverified
  FROM doc_log_state s
  JOIN docs d ON d.doc_id = s.doc_id AND d.current_epoch = s.epoch AND d.deleted_at IS NULL`;
