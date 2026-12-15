const V8_MIN_SLICED_STRING_LENGTH = 13;

export function copyDetachedFromSource(value: string): string {
  if (value.length < V8_MIN_SLICED_STRING_LENGTH) return value;
  return Buffer.from(value, 'utf16le').toString('utf16le');
}
