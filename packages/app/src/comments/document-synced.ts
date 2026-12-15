import type { HocuspocusProvider } from '@hocuspocus/provider';
import { useSyncExternalStore } from 'react';

export function useCommentDocumentSynced(provider: HocuspocusProvider | null): boolean {
  return useSyncExternalStore(
    (listener) => {
      if (provider === null) return () => {};
      provider.on('synced', listener);
      return () => {
        provider.off('synced', listener);
      };
    },
    () => provider?.isSynced === true,
    () => false,
  );
}
