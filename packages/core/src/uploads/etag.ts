import type { UploadDigest } from '../schemas/api/uploads.ts';

const SHA256_ETAG = /^"sha256-([0-9a-f]{64})"$/;

const PARTS_ETAG = /^"sha256-parts-([1-9][0-9]{0,15})-([0-9a-f]{64})"$/;

export function formatUploadEtag(digest: UploadDigest): string {
  return digest.kind === 'sha256'
    ? `"sha256-${digest.value}"`
    : `"sha256-parts-${digest.partSize}-${digest.value}"`;
}

export function parseUploadEtag(raw: string): UploadDigest | undefined {
  const value = raw.trim();
  const whole = SHA256_ETAG.exec(value);
  if (whole?.[1] !== undefined) return { kind: 'sha256', value: whole[1] };
  const parts = PARTS_ETAG.exec(value);
  const partSize = Number(parts?.[1]);
  if (parts?.[2] === undefined || !Number.isSafeInteger(partSize)) return undefined;
  return { kind: 'sha256_parts', value: parts[2], partSize };
}
