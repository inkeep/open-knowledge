export async function pollUntil(
  predicate: () => Promise<boolean>,
  timeoutMs = 15_000,
): Promise<void> {
  const start = Date.now();
  for (;;) {
    if (await predicate()) return;
    if (Date.now() - start > timeoutMs) {
      throw new Error('conformance: timed out waiting for the expected state to become observable');
    }
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
}
