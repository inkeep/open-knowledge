import { useSyncExternalStore } from 'react';
import {
  getPageListCache,
  type PageListCacheSnapshot,
  subscribePageListCache,
} from './page-list-cache';

function subscribe(onChange: () => void): () => void {
  return subscribePageListCache(() => onChange());
}

export function usePageListCacheValue<T>(read: (cache: PageListCacheSnapshot | null) => T): T {
  const readCache = () => read(getPageListCache());
  return useSyncExternalStore(subscribe, readCache, readCache);
}

export function usePageListCache(): PageListCacheSnapshot | null {
  return useSyncExternalStore(subscribe, getPageListCache, getPageListCache);
}
