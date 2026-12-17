const ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';
const NOT_IN_ALPHABET = 64;
const SEXTET_BY_CODE = new Uint8Array(128).fill(NOT_IN_ALPHABET);
for (let index = 0; index < ALPHABET.length; index++)
  SEXTET_BY_CODE[ALPHABET.charCodeAt(index)] = index;

export type Base64TrailingBits = 'reject-nonzero' | 'ignore';

export function decodeBase64(
  text: string,
  { trailingBits }: { trailingBits: Base64TrailingBits },
): Uint8Array<ArrayBuffer> | undefined {
  if (text.length % 4 !== 0) return undefined;
  const padding = text.endsWith('==') ? 2 : text.endsWith('=') ? 1 : 0;
  const end = text.length - padding;
  const bytes = new Uint8Array((text.length / 4) * 3 - padding);
  let written = 0;
  let pending = 0;
  let pendingBits = 0;
  for (let index = 0; index < end; index++) {
    const code = text.charCodeAt(index);
    const sextet = code < 128 ? SEXTET_BY_CODE[code] : NOT_IN_ALPHABET;
    if (sextet === NOT_IN_ALPHABET) return undefined;
    pending = (pending << 6) | sextet;
    pendingBits += 6;
    if (pendingBits >= 8) {
      pendingBits -= 8;
      bytes[written++] = pending >> pendingBits;
      pending &= (1 << pendingBits) - 1;
    }
  }
  if (trailingBits === 'reject-nonzero' && pending !== 0) return undefined;
  return bytes;
}
