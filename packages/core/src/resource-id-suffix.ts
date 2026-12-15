const ALPHABET = '0123456789abcdefghjkmnpqrstvwxyz';
const SUFFIX_LENGTH = 26;
export const UUID_PATTERN =
  '[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}';
const UUID = new RegExp(`^${UUID_PATTERN}$`);

const UNIX_MS_SHIFT = 80n;
const UUID_V7_VERSION_BITS = 0x7n << 76n;
const RFC_9562_VARIANT_BITS = 0b10n << 62n;
const RAND_A_BITS = 0xfffn << 64n;
const RAND_B_BITS = (1n << 62n) - 1n;

export const RESOURCE_ID_SUFFIX_PATTERN = '[0-7][0-9a-hjkmnp-tv-z]{25}';

const SUFFIX = new RegExp(`^${RESOURCE_ID_SUFFIX_PATTERN}$`);

function encodeValue(value: bigint): string {
  let remaining = value;
  let suffix = '';
  for (let index = 0; index < SUFFIX_LENGTH; index += 1) {
    suffix = ALPHABET.charAt(Number(remaining & 31n)) + suffix;
    remaining >>= 5n;
  }
  return suffix;
}

export function encodeResourceIdSuffix(uuid: string): string {
  if (!UUID.test(uuid)) throw new TypeError('Expected a UUID to encode as a resource ID suffix.');
  return encodeValue(BigInt(`0x${uuid.replaceAll('-', '')}`));
}

export function decodeResourceIdSuffix(suffix: string): string {
  if (!SUFFIX.test(suffix)) throw new TypeError('Expected a resource ID suffix to decode.');
  let value = 0n;
  for (const char of suffix) value = (value << 5n) | BigInt(ALPHABET.indexOf(char));
  return dashedUuidOfHex(value.toString(16).padStart(32, '0'));
}

export function dashedUuidOfHex(hex: string): string {
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

export function mintResourceIdSuffix(): string {
  const randomHex = Array.from(crypto.getRandomValues(new Uint8Array(16)), (byte) =>
    byte.toString(16).padStart(2, '0'),
  ).join('');
  const random = BigInt(`0x${randomHex}`);
  return encodeValue(
    (BigInt(Date.now()) << UNIX_MS_SHIFT) |
      UUID_V7_VERSION_BITS |
      (random & RAND_A_BITS) |
      RFC_9562_VARIANT_BITS |
      (random & RAND_B_BITS),
  );
}
