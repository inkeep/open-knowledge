export async function withCleanup(
  body: () => Promise<void>,
  cleanups: readonly (() => Promise<void>)[],
): Promise<void> {
  const failures: unknown[] = [];
  try {
    await body();
  } catch (error) {
    failures.push(error);
  }
  for (const cleanup of cleanups) {
    try {
      await cleanup();
    } catch (error) {
      failures.push(error);
    }
  }
  if (failures.length === 1) throw failures[0];
  if (failures.length > 1)
    throw new AggregateError(failures, 'Test or cleanup failed', { cause: failures[0] });
}
