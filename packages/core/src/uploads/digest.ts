import type { UploadDigest, UploadMode } from '../schemas/api/uploads.ts';

const SHA256_HEX = /^[0-9a-f]{64}$/;

function toHex(bytes: Uint8Array): string {
  let out = '';
  for (const byte of bytes) out += byte.toString(16).padStart(2, '0');
  return out;
}

function fromHex(hex: string): Uint8Array<ArrayBuffer> {
  if (!SHA256_HEX.test(hex)) throw new TypeError('expected a 64-hex SHA-256');
  const bytes = new Uint8Array(32);
  for (let index = 0; index < 32; index++)
    bytes[index] = Number.parseInt(hex.slice(index * 2, index * 2 + 2), 16);
  return bytes;
}

export function contentAddressedAssetLeaf(sha256: string, ext: string): string {
  return `assets/sha256-${sha256}.${ext}`;
}

const UPLOAD_OBJECT_KEY = /^assets\/upload-([^/.]+)\.([^/.]+)$/;

export function uploadObjectKey(uploadId: string, ext: string): string {
  return `assets/upload-${uploadId}.${ext}`;
}

export function uploadObjectKeyParts(
  storedKey: string,
): { readonly uploadId: string; readonly ext: string } | undefined {
  const [, uploadId, ext] = UPLOAD_OBJECT_KEY.exec(storedKey) ?? [];
  return uploadId === undefined || ext === undefined ? undefined : { uploadId, ext };
}

export async function sha256Hex(bytes: Uint8Array<ArrayBuffer> | ArrayBuffer): Promise<string> {
  return toHex(new Uint8Array(await crypto.subtle.digest('SHA-256', bytes)));
}

export async function partsDigest(
  partSha256s: readonly string[],
  partSize: number,
): Promise<Extract<UploadDigest, { kind: 'sha256_parts' }>> {
  const joined = new Uint8Array(partSha256s.length * 32);
  for (const [index, hex] of partSha256s.entries()) joined.set(fromHex(hex), index * 32);
  return { kind: 'sha256_parts', value: await sha256Hex(joined), partSize };
}

export async function uploadDigestOf(
  mode: UploadMode,
  partSha256s: readonly string[],
  partSize: number,
): Promise<UploadDigest> {
  if (mode === 'parts') return partsDigest(partSha256s, partSize);
  const [whole] = partSha256s;
  if (partSha256s.length !== 1 || whole === undefined || !SHA256_HEX.test(whole))
    throw new TypeError('a single-mode upload has exactly one part hash');
  return { kind: 'sha256', value: whole };
}

export function sameUploadDigest(left: UploadDigest, right: UploadDigest): boolean {
  if (left.kind !== right.kind || left.value !== right.value) return false;
  return (
    left.kind === 'sha256' || (right.kind === 'sha256_parts' && left.partSize === right.partSize)
  );
}
