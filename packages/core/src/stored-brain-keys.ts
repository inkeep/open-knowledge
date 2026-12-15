export type StoredKeyPairs = Readonly<Record<string, string>>;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function readStoredBrainKeys(value: unknown, pairs: StoredKeyPairs): unknown {
  return readStoredBrainRecord(value, pairs) ?? value;
}

export function readStoredBrainRecord(
  value: unknown,
  pairs: StoredKeyPairs,
): Record<string, unknown> | undefined {
  if (!isRecord(value)) return undefined;
  const read: Record<string, unknown> = { ...value };
  for (const [earlier, brain] of Object.entries(pairs)) {
    if (!Object.hasOwn(read, brain)) continue;
    read[earlier] = read[brain];
    delete read[brain];
  }
  return read;
}

export function writeStoredBrainKeys(
  value: object,
  pairs: StoredKeyPairs,
): Record<string, unknown> {
  const written: Record<string, unknown> = Object.fromEntries(Object.entries(value));
  for (const [earlier, brain] of Object.entries(pairs)) {
    if (written[earlier] === undefined) delete written[brain];
    else written[brain] = written[earlier];
  }
  return written;
}
