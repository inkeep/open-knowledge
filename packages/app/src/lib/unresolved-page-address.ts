import { useSyncExternalStore } from 'react';
import { currentRoute, subscribeRoute } from './app-route';
import { registerBrainScopeReset } from './brain-scope';
import { subscribeHashWrites } from './doc-hash';

export type UnresolvedPageAddress = 'not-found' | 'awaiting-listing';

let unresolved: { readonly hash: string; readonly kind: UnresolvedPageAddress } | null = null;
const listeners = new Set<() => void>();

function setUnresolved(next: typeof unresolved): void {
  if (unresolved?.hash === next?.hash && unresolved?.kind === next?.kind) return;
  unresolved = next;
  for (const listener of Array.from(listeners)) listener();
}

export function markPageAddressNotFound(hash: string): void {
  setUnresolved({ hash, kind: 'not-found' });
}

export function markPageAddressAwaitingListing(hash: string): void {
  setUnresolved({ hash, kind: 'awaiting-listing' });
}

export function clearUnresolvedPageAddress(): void {
  setUnresolved(null);
}

function clearWhenAddressChanged(): void {
  if (unresolved !== null && unresolved.hash !== currentRoute()) clearUnresolvedPageAddress();
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

function currentUnresolvedAddress(): UnresolvedPageAddress | null {
  return unresolved !== null && unresolved.hash === currentRoute() ? unresolved.kind : null;
}

export function useUnresolvedPageAddress(): UnresolvedPageAddress | null {
  return useSyncExternalStore(subscribe, currentUnresolvedAddress, () => null);
}

registerBrainScopeReset(clearUnresolvedPageAddress);
subscribeHashWrites(clearWhenAddressChanged);
if (typeof window !== 'undefined') subscribeRoute(clearWhenAddressChanged);
