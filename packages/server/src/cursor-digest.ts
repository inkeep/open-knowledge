import { createHash } from 'node:crypto';

export const CURSOR_DIGEST_PATTERN = /^[\w-]{16}$/;

export function cursorDigest(value: string): string {
  return createHash('sha256').update(value).digest('base64url').slice(0, 16);
}
