import type { BrainTransaction } from './contract.ts';
import { NEW_ASSET_VERSION_ID_SQL } from './schema.ts';

export const ASSET_VERSIONS_MIGRATION_MILLIS = 1793163566799;

export function seedAssetVersions(conn: BrainTransaction): void {
  conn.query(
    `INSERT INTO asset_versions
       (asset_id, seq, version_id, sha256, digest_kind, part_size, stored_key, ext, content_type,
        byte_length, name, executable, scan_verdict, source, actor, on_behalf_of, session,
        created_at, restored_from_seq)
     WITH latest_content_event AS (
       SELECT asset_id, actor, session, on_behalf_of,
         row_number() OVER (PARTITION BY asset_id ORDER BY actor_timestamp DESC, rowid DESC) AS rank
         FROM catalog_events
        WHERE asset_id IS NOT NULL AND op IN ('create', 'replace')
     )
     SELECT a.asset_id, 1, ${NEW_ASSET_VERSION_ID_SQL}, a.sha256, a.digest_kind, a.part_size,
       CASE a.stored_key WHEN '' THEN 'assets/sha256-' || a.sha256 || '.' || a.ext
         ELSE a.stored_key END,
       a.ext, a.content_type, a.byte_length, a.name, a.executable, a.scan_verdict, 'existing',
       coalesce(e.actor, a.uploaded_by),
       coalesce(e.on_behalf_of,
         CASE WHEN substr(coalesce(e.actor, a.uploaded_by), 1, 6) = 'agent-' THEN run.principal END),
       coalesce(e.session, a.uploaded_via, 'upload'), a.content_modified_at, NULL
       FROM assets a
       LEFT JOIN latest_content_event e ON e.asset_id = a.asset_id AND e.rank = 1
       LEFT JOIN runs run ON run.run_id = coalesce(e.session, a.uploaded_via, 'upload')
      WHERE a.deleted_at IS NULL
        AND NOT EXISTS (SELECT 1 FROM asset_versions v WHERE v.asset_id = a.asset_id)`,
  );
}
