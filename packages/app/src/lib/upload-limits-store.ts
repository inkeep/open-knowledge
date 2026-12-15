import { CLOUD_UPLOAD_LIMITS, type UploadLimits } from '@inkeep/openknowledge-core/uploads';
import { useSyncExternalStore } from 'react';
import { registerBrainScopeReset } from './brain-scope';

let snapshot: UploadLimits | undefined;
const listeners = new Set<() => void>();

function sameLimits(a: UploadLimits | undefined, b: UploadLimits | undefined): boolean {
  if (a === undefined || b === undefined) return a === b;
  return (
    a.maxSize === b.maxSize &&
    a.singlePartMaxSize === b.singlePartMaxSize &&
    a.partSize === b.partSize &&
    a.maxConcurrentParts === b.maxConcurrentParts
  );
}

export function getUploadLimits(): UploadLimits | undefined {
  return snapshot;
}

export function advertisedOrCompiledUploadLimits(): UploadLimits {
  return snapshot ?? CLOUD_UPLOAD_LIMITS;
}

export function setUploadLimits(next: UploadLimits | undefined): void {
  if (sameLimits(snapshot, next)) return;
  snapshot = next;
  for (const listener of listeners) {
    try {
      listener();
    } catch (e) {
      console.warn('[upload-limits-store] subscriber threw:', e);
    }
  }
}

registerBrainScopeReset(() => {
  setUploadLimits(undefined);
});

export function subscribeToUploadLimits(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function useUploadLimits(): UploadLimits | undefined {
  return useSyncExternalStore(subscribeToUploadLimits, getUploadLimits, getUploadLimits);
}

export function __resetUploadLimitsForTests(): void {
  snapshot = undefined;
  listeners.clear();
}
