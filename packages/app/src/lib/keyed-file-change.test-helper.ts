export function sentFileChange<Change = Record<string, unknown>>(body: unknown): Change {
  const { idempotencyKey: _key, ...change } = JSON.parse(String(body)) as Record<string, unknown>;
  return change as Change;
}

export function idempotencyKeyOf(body: unknown): unknown {
  return (JSON.parse(String(body)) as Record<string, unknown>).idempotencyKey;
}
