import type { ReactElement } from 'react';
import { createHostCount } from '@/lib/host-count';

export interface RecoveryVersion {
  readonly number: number;
  readonly excerpt: string;
}

export interface RecoveryCopyActions {
  readonly version?: RecoveryVersion;
  readonly documentPath: string;
  readonly onSave: (() => void) | undefined;
  readonly onDownload: () => void;
  readonly onDiscard: () => Promise<boolean | undefined>;
  readonly saving?: boolean;
  readonly preferDownload?: boolean;
}

export type RecoveryCopyOffer = RecoveryCopyActions & {
  readonly id: string;
  readonly namespace: string | null;
} & (
    | { readonly refused: true; readonly detail: string | ReactElement | undefined }
    | { readonly refused: false; readonly detail: string | ReactElement }
  );

const NONE: readonly RecoveryCopyOffer[] = [];
// precedent #project-scope-as-one-unit app-wide: a recovery copy offered to the dot outlives a brain switch like its stored copy does; each names its brain's namespace, and the dot shows only the shown brain's.
let recoveries: readonly RecoveryCopyOffer[] = NONE;
const listeners = new Set<() => void>();

function publish(next: readonly RecoveryCopyOffer[]): void {
  recoveries = next.length === 0 ? NONE : next;
  for (const listener of listeners) listener();
}

export function offerRecoveryCopy(recovery: RecoveryCopyOffer): void {
  const index = recoveries.findIndex((shown) => shown.id === recovery.id);
  publish(
    index === -1
      ? [...recoveries, recovery]
      : recoveries.map((shown, at) => (at === index ? recovery : shown)),
  );
}

export function retireRecoveryCopy(id: string): void {
  if (!recoveries.some((shown) => shown.id === id)) return;
  publish(recoveries.filter((shown) => shown.id !== id));
}

export function recoveryCopyOffers(): readonly RecoveryCopyOffer[] {
  return recoveries;
}

// precedent #project-scope-as-one-unit app-wide: counts the sync status indicators mounted on this page per brain namespace; each unmounts with its brain's view.
const syncStatusHosts = createHostCount<string | null>();

export function hostSyncStatus(namespace: string | null): () => void {
  return syncStatusHosts.host(namespace);
}

export function syncStatusHosted(namespace: string | null): boolean {
  return syncStatusHosts.hosted(namespace);
}

export function subscribeSyncStatusHosts(listener: () => void): () => void {
  return syncStatusHosts.subscribe(listener);
}

export function subscribeRecoveryCopyOffers(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}
