import { useSyncExternalStore } from 'react';
import { registerBrainScopeReset } from './brain-scope';

let storeOwnsDocIdentity = false;
const listeners = new Set<() => void>();

export function getStoreOwnsDocIdentitySnapshot(): boolean {
  return storeOwnsDocIdentity;
}

export function setStoreOwnsDocIdentity(value: boolean): void {
  if (value === storeOwnsDocIdentity) return;
  storeOwnsDocIdentity = value;
  for (const listener of listeners) {
    try {
      listener();
    } catch (e) {
      console.warn('[doc-identity-capability-store] subscriber threw:', e);
    }
  }
}

registerBrainScopeReset(() => {
  setStoreOwnsDocIdentity(false);
});

export function subscribeToStoreOwnsDocIdentity(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function useStoreOwnsDocIdentity(): boolean {
  return useSyncExternalStore(
    subscribeToStoreOwnsDocIdentity,
    getStoreOwnsDocIdentitySnapshot,
    getStoreOwnsDocIdentitySnapshot,
  );
}

export function __resetDocIdentityCapabilityStoreForTests(): void {
  storeOwnsDocIdentity = false;
  listeners.clear();
}
