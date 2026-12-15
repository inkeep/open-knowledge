import type { ReceivedWarning } from '@inkeep/openknowledge-core/public-api';
import type { StorageUsage } from '@inkeep/openknowledge-core/uploads';
import { registerBrainScopeReset } from './brain-scope';

let snapshot: StorageUsage | undefined;
let warnedSinceBelow = false;
const listeners = new Set<() => void>();

registerBrainScopeReset(() => {
  snapshot = undefined;
  warnedSinceBelow = false;
  for (const listener of listeners) listener();
});

export function getStorageUsage(): StorageUsage | undefined {
  return snapshot;
}

export function setStorageUsage(next: StorageUsage): void {
  if (next.usedBytes < next.warnAtBytes) warnedSinceBelow = false;
  snapshot = next;
  for (const listener of listeners) listener();
}

type CreateStorageVerdict =
  | { readonly kind: 'warn'; readonly detail: string }
  | { readonly kind: 'quiet' };

export function recordCreateStorageWarning(
  warnings: readonly ReceivedWarning[] | undefined,
): CreateStorageVerdict {
  const nearLimit = warnings?.find((warning) => warning.code === 'storage_near_limit');
  if (nearLimit === undefined) {
    warnedSinceBelow = false;
    return { kind: 'quiet' };
  }
  if (warnedSinceBelow) return { kind: 'quiet' };
  warnedSinceBelow = true;
  return { kind: 'warn', detail: nearLimit.detail };
}

export function subscribeStorageUsage(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function __resetStorageUsageForTests(): void {
  snapshot = undefined;
  warnedSinceBelow = false;
}
