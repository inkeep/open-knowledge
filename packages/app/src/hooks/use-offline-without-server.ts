import { useSyncExternalStore } from 'react';
import { offlineWithoutServer, subscribeOfflineWithoutServer } from '@/lib/server-reachability';

export function useOfflineWithoutServer(): boolean {
  return useSyncExternalStore(subscribeOfflineWithoutServer, offlineWithoutServer, () => false);
}
