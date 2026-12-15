export async function restoreTestTelemetryAfter(
  cleanup: () => Promise<void>,
  restore: () => void,
): Promise<void> {
  try {
    await cleanup();
  } finally {
    restore();
  }
}
