import type * as Y from 'yjs';
import type { AgentFlashEntry } from '../types/awareness';

export const FLASH_DURATION_MS = 2000;

export const FLASH_DEBOUNCE_MS = 500;

export const ACTIVITY_TTL_MS = 30_000;

export function evictStaleEntries(activityMap: Y.Map<unknown>): void {
  const now = Date.now();
  for (const [key, value] of activityMap.entries()) {
    const timestamp = usableTimestamp(value);
    if (timestamp !== undefined && now - timestamp > ACTIVITY_TTL_MS) {
      activityMap.delete(key);
    }
  }
}

function usableTimestamp(value: unknown): number | undefined {
  if (typeof value !== 'object' || value === null || !('timestamp' in value)) return undefined;
  return typeof value.timestamp === 'number' && value.timestamp ? value.timestamp : undefined;
}

export function hasNewEntries(activityMap: Y.Map<unknown>, since: number): boolean {
  const now = Date.now();
  for (const [, value] of activityMap.entries()) {
    const timestamp = usableTimestamp(value);
    if (timestamp !== undefined && timestamp > since && now - timestamp <= ACTIVITY_TTL_MS) {
      return true;
    }
  }
  return false;
}

export function latestActivityEntry(
  activityMap: Y.Map<unknown>,
): Partial<AgentFlashEntry> | undefined {
  let latest: { entry: Partial<AgentFlashEntry>; timestamp: number } | undefined;
  for (const [, value] of activityMap.entries()) {
    const timestamp = usableTimestamp(value);
    if (timestamp !== undefined && (!latest || timestamp > latest.timestamp)) {
      latest = { entry: value as Partial<AgentFlashEntry>, timestamp };
    }
  }
  return latest?.entry;
}

export function changedBlockRange(
  before: readonly string[],
  after: readonly string[],
): { from: number; to: number } | null {
  const n = before.length;
  const m = after.length;
  let start = 0;
  while (start < n && start < m && before[start] === after[start]) start++;
  let endBefore = n;
  let endAfter = m;
  while (endBefore > start && endAfter > start && before[endBefore - 1] === after[endAfter - 1]) {
    endBefore--;
    endAfter--;
  }
  if (endAfter <= start) return null;
  return { from: start, to: endAfter };
}
