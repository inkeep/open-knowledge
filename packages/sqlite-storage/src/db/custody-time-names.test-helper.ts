export const CUSTODY_TIME_NAMES: Readonly<Record<string, string>> = {
  created_ms: 'created_at',
  first_seen_ms: 'first_seen_at',
  local_mtime_ms: 'local_file_modified_at',
  mtime_ms: 'file_modified_at',
  next_retry_at_ms: 'next_retry_at',
  not_linked_since_ms: 'not_linked_since',
  resolved_at_ms: 'resolved_at',
};
