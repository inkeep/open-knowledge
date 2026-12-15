import type { MessageDescriptor } from '@lingui/core';
import { type ReactElement, useSyncExternalStore } from 'react';

export interface InstallerBanner {
  readonly body: MessageDescriptor;
  readonly detail?: MessageDescriptor | ReactElement;
  readonly action: { readonly kind: 'act' | 'retry'; readonly label: MessageDescriptor };
  readonly busy?: boolean;
  readonly onAction: () => void;
  readonly onDismiss: () => void;
}

export interface InstallerBannerStore {
  readonly publish: (next: InstallerBanner | null) => void;
  readonly getSnapshot: () => InstallerBanner | null;
  readonly subscribe: (listener: () => void) => () => void;
}

export function createInstallerBannerStore(): InstallerBannerStore {
  let shown: InstallerBanner | null = null;
  const listeners = new Set<() => void>();
  return {
    publish: (next) => {
      shown = next;
      for (const listener of listeners) listener();
    },
    getSnapshot: () => shown,
    subscribe: (listener) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
  };
}

export function useInstallerBanner(store: InstallerBannerStore): InstallerBanner | null {
  return useSyncExternalStore(store.subscribe, store.getSnapshot, store.getSnapshot);
}
