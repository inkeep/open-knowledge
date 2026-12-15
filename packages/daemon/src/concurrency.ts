export async function mapWithConcurrency<T, R>(
  items: readonly T[],
  limit: number,
  fn: (item: T, index: number) => Promise<R>,
): Promise<R[]> {
  const results = new Array<R>(items.length);
  if (items.length === 0) return results;

  const width = Math.max(1, Math.min(Math.floor(limit), items.length));
  let next = 0;
  let failed = false;
  let failedIndex = Number.POSITIVE_INFINITY;
  let failedErr: unknown;

  const worker = async (): Promise<void> => {
    while (!failed) {
      const index = next++;
      if (index >= items.length) return;
      try {
        results[index] = await fn(items[index], index);
      } catch (err) {
        if (index < failedIndex) {
          failedIndex = index;
          failedErr = err;
        }
        failed = true;
      }
    }
  };

  await Promise.all(Array.from({ length: width }, () => worker()));
  if (failed) throw failedErr;
  return results;
}
