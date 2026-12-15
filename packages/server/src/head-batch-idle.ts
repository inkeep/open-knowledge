import { setTimeout as sleep } from 'node:timers/promises';

export async function waitForHeadBatchIdle(
  state: { isBatchInProgress(): boolean },
  budgetMs: number,
  options: { readonly pollMs?: number; readonly now?: () => number } = {},
): Promise<boolean> {
  const now = options.now ?? Date.now;
  const deadline = now() + budgetMs;
  while (state.isBatchInProgress()) {
    if (now() >= deadline) return false;
    await sleep(options.pollMs ?? 100);
  }
  return true;
}
