const MAX_CACHE_BYTES = 1024 * 1024;

function unsharedCopy(text: string): string {
  return ` ${text}`.slice(1);
}

export function createJsxSourceCache<T>(entryLimit: number, valueChars: (value: T) => number) {
  const entries = new Map<string, { key: string; value: T; bytes: number }>();
  let retainedBytes = 0;

  return (key: string, compute: (ownedKey: string) => T): T => {
    if (entryLimit <= 0) return compute(key);

    const hit = entries.get(key);
    if (hit) {
      entries.delete(hit.key);
      entries.set(hit.key, hit);
      return hit.value;
    }
    if (2 * key.length > MAX_CACHE_BYTES) return compute(key);

    const ownedKey = unsharedCopy(key);
    const value = compute(ownedKey);
    const bytes = 2 * ownedKey.length + 2 * valueChars(value);
    if (bytes > MAX_CACHE_BYTES) return value;

    for (const [oldest, entry] of entries) {
      if (entries.size < entryLimit && retainedBytes + bytes <= MAX_CACHE_BYTES) break;
      entries.delete(oldest);
      retainedBytes -= entry.bytes;
    }
    entries.set(ownedKey, { key: ownedKey, value, bytes });
    retainedBytes += bytes;
    return value;
  };
}
