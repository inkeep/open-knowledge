import { useSyncExternalStore } from 'react';
import { subscribeSyncStatusHosts, syncStatusHosted } from '@/editor/recovery-copy-offers';
import { resolveStorageNamespace } from '@/lib/brain-capabilities';
import { registerBrainScopeReset } from '@/lib/brain-scope';
import { createHostCount } from '@/lib/host-count';
import type { SyncDotStatusKind } from '@/lib/sync-status';

let shownKind: SyncDotStatusKind | null = null;
const listeners = new Set<() => void>();

export function publishShownSyncStatus(kind: SyncDotStatusKind | null): void {
  if (shownKind === kind) return;
  shownKind = kind;
  for (const listener of listeners) listener();
}

export function subscribeSyncDotShownStatus(listener: () => void): () => void {
  listeners.add(listener);
  const stopHosts = subscribeSyncStatusHosts(listener);
  return () => {
    listeners.delete(listener);
    stopHosts();
  };
}

export function syncDotCanShowRecoveryFailure(): boolean {
  return shownKind !== null && syncStatusHosted(resolveStorageNamespace());
}

export function updateRequiredShownOnSyncDot(): boolean {
  return shownKind === 'update-required' && syncStatusHosted(resolveStorageNamespace());
}

registerBrainScopeReset(() => publishShownSyncStatus(null));

// precedent #project-scope-as-one-unit app-wide: counts mounted sync dots that toast account problems, which unmount with their project.
const accountHosts = createHostCount<null>();

export function hostSyncDotAccountProblems(): () => void {
  return accountHosts.host(null);
}

export function syncDotShowsAccountProblems(): boolean {
  return accountHosts.hosted(null);
}

export function useSyncDotShowsAccountProblems(): boolean {
  return useSyncExternalStore(
    accountHosts.subscribe,
    syncDotShowsAccountProblems,
    syncDotShowsAccountProblems,
  );
}
