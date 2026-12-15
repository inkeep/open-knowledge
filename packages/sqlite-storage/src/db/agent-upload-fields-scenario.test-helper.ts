import type { BrainQueryable } from './contract.ts';

export const AGENT_UPLOAD_COLUMNS = [
  'channel',
  'request_id',
  'agent_hold',
  'part_sha256_claims',
  'part_token_hash',
  'part_token_expires_at',
  'part_token_subject',
  'part_token_grant_id',
  'part_token_owner_id',
] as const;

export const AGENT_UPLOAD_INDEXES = [
  'uploads_part_token_hash_unique',
  'uploads_request_by_principal',
] as const;

export const UPLOAD_BEFORE_AGENT_FIELDS = {
  upload_id: 'u-held',
  state: 'uploading',
  name: 'Photo.png',
  idempotency_key: 'k',
  sha256_claim: 'a'.repeat(64),
  usage_before_committed_bytes: 7,
} as const;

export const NO_AGENT_FIELDS = Object.fromEntries(
  AGENT_UPLOAD_COLUMNS.map((column) => [column, null]),
) as Record<(typeof AGENT_UPLOAD_COLUMNS)[number], null>;

export async function seedUploadBeforeAgentFields(
  db: BrainQueryable,
  brainId = 'p',
): Promise<void> {
  await db.query(
    `INSERT INTO brains (brain_id, name) VALUES (?, ?) ON CONFLICT (brain_id) DO NOTHING`,
    [brainId, brainId],
  );
  await db.query(
    `INSERT INTO uploads (upload_id, brain_id, asset_id, state, mode, declared_size,
       declared_content_type, declared_ext, name, name_fold, sha256_claim, part_size, part_count,
       uploaded_by, idempotency_key, request_hash, created_at, last_progress_at, expires_at,
       hard_expires_at, usage_before_committed_bytes, usage_before_reserved_bytes)
     VALUES (?, ?, 'a-held', ?, 'single', 3, 'image/png', 'png', ?, 'photo.png', ?, 3, 1,
       'principal', ?, 'h', 0, 0, 1, 1, ?, 0)`,
    [
      UPLOAD_BEFORE_AGENT_FIELDS.upload_id,
      brainId,
      UPLOAD_BEFORE_AGENT_FIELDS.state,
      UPLOAD_BEFORE_AGENT_FIELDS.name,
      UPLOAD_BEFORE_AGENT_FIELDS.sha256_claim,
      UPLOAD_BEFORE_AGENT_FIELDS.idempotency_key,
      UPLOAD_BEFORE_AGENT_FIELDS.usage_before_committed_bytes,
    ],
  );
}

export async function uploadsWithAgentFields(db: BrainQueryable): Promise<unknown[]> {
  return (
    await db.query(
      `SELECT ${Object.keys(UPLOAD_BEFORE_AGENT_FIELDS).join(', ')}, ${AGENT_UPLOAD_COLUMNS.join(', ')}
         FROM uploads ORDER BY upload_id`,
    )
  ).rows;
}

export async function agentUploadIndexes(db: BrainQueryable): Promise<string[]> {
  return (
    await db.query<{ name: string }>(
      `SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name = 'uploads'
         AND name IN (${AGENT_UPLOAD_INDEXES.map((name) => `'${name}'`).join(', ')})
       ORDER BY name`,
    )
  ).rows.map((row) => row.name);
}
