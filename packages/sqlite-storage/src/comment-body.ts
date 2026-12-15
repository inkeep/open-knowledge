import { createHash } from 'node:crypto';

export function hashCommentBody(body: string): string {
  return createHash('sha256').update(body).digest('hex');
}

export const PRESERVE_ORIGINAL_BODY_HASH =
  'original_body_hash = COALESCE(original_body_hash, CASE WHEN updated_at = created_at THEN ? END)';
