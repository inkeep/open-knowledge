import type { OkDeepLinkPayload } from '@inkeep/openknowledge-core/desktop-bridge';

export function createDeepLinkDelivery() {
  const listeners = new Set<(payload: OkDeepLinkPayload) => void>();
  let pending: OkDeepLinkPayload | null = null;
  return {
    receive(payload: OkDeepLinkPayload): void {
      if (listeners.size === 0) {
        if (payload.cloudProjectUrl !== undefined) pending = payload;
        return;
      }
      for (const listener of listeners) listener(payload);
    },
    subscribe(listener: (payload: OkDeepLinkPayload) => void): () => void {
      listeners.add(listener);
      if (pending !== null) {
        const payload = pending;
        pending = null;
        listener(payload);
      }
      return () => {
        listeners.delete(listener);
      };
    },
  };
}
