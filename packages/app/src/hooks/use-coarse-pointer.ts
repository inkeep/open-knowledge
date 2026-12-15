import { useSyncExternalStore } from 'react';
import { COARSE_POINTER_QUERY, coarsePointer } from '@/lib/coarse-pointer';

function subscribeCoarsePointer(listener: () => void): () => void {
  const query = window.matchMedia(COARSE_POINTER_QUERY);
  query.addEventListener('change', listener);
  return () => query.removeEventListener('change', listener);
}

export function useCoarsePointer(): boolean {
  return useSyncExternalStore(subscribeCoarsePointer, coarsePointer, () => false);
}
