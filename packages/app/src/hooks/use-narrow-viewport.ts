import { useSyncExternalStore } from 'react';

const NARROW_VIEWPORT_QUERY = '(width < 48rem)';

function subscribeNarrowViewport(listener: () => void): () => void {
  const query = window.matchMedia(NARROW_VIEWPORT_QUERY);
  query.addEventListener('change', listener);
  return () => query.removeEventListener('change', listener);
}

function narrowViewportSnapshot(): boolean {
  return window.matchMedia(NARROW_VIEWPORT_QUERY).matches;
}

export function useNarrowViewport(): boolean {
  return useSyncExternalStore(subscribeNarrowViewport, narrowViewportSnapshot, () => false);
}
