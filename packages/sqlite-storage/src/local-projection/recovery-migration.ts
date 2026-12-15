const KNOWN_USER_REASONS = [
  'conflict',
  'cloud-conflict-markers',
  'cloud-open-too-large',
  'page-too-large',
  'page-not-utf8',
  'cloud-edit-too-large',
  'path-refused',
  'permission',
  'too-large',
  'unsupported-file',
  'name-refused',
  'reserved-path',
  'cloud-copy-damaged',
  'cloud-redirected',
  'empty-file',
  'local-copy-damaged',
  'cloud-removed-by-member',
  'cloud-folder-deleted',
  'not-uploader',
  'lost-access',
  'changes-too-often',
  'symlink',
  'special-file',
  'inbound-floor',
  'secret-floor',
  'name-clash',
  'name-unsupported-here',
]
  .map((reason) => `'${reason}'`)
  .join(', ');

export const LEGACY_RECOVERY_EPISODES = `
INSERT INTO recovery_episode
  (incident_id, workspace_id, doc_id, account_id, binding_id, evidence, origin, trigger,
   lifecycle, stage, attempts, started_at, deadline_at, next_due_at,
   replacement_id, outcome, checkpoint_refs)
SELECT incident_id, workspace_id, doc_id, NULL, NULL,
  '{"local":{"kind":"unknown"},"cloudRevision":null,"cloudIdentity":null,"prerequisiteGeneration":null,"build":null}',
  CASE
    WHEN reason IN ('internal', 'unreachable') THEN 'legacy-system'
    WHEN reason IN (${KNOWN_USER_REASONS}) THEN 'legacy-user'
    WHEN owner = 'system' THEN 'legacy-system'
    ELSE 'legacy-unknown'
  END,
  NULL,
  CASE
    WHEN reason IN ('internal', 'unreachable')
      OR (owner = 'system' AND reason NOT IN (${KNOWN_USER_REASONS}))
      THEN CASE WHEN owner = 'system' AND next_retry_at IS NOT NULL THEN 'scheduled' ELSE 'exhausted' END
    ELSE 'blocked'
  END,
  'ordinary', attempts, first_seen_at, first_seen_at + 900000,
  CASE WHEN owner = 'system' AND reason NOT IN (${KNOWN_USER_REASONS}) THEN next_retry_at ELSE NULL END,
  NULL, NULL, '[]'
FROM doc_status
WHERE NOT EXISTS (SELECT 1 FROM recovery_episode e WHERE e.incident_id = doc_status.incident_id
  AND e.workspace_id = doc_status.workspace_id AND e.doc_id = doc_status.doc_id);
`;
