import {
  addSchemaIncompatibilityNotice,
  attachUpdateSubscribers,
  type UpdateNotice,
} from '@/components/UpdateNotices.shared';
import { isSubscribeCombinedEligible, subscribeCardStore } from '@/lib/subscribe-card-store';
import {
  getV1UpgradeState,
  shouldShowV1CornerToast,
  subscribeV1UpgradeState,
} from '@/lib/v1-upgrade-store';

let notices: UpdateNotice[] = [];
const listeners = new Set<() => void>();
let attached = false;
let detachSubscribers: (() => void) | null = null;

function notify(): void {
  for (const l of listeners) l();
}

function addNotice(notice: UpdateNotice): void {
  const idx = notices.findIndex((n) => n.id === notice.id);
  if (idx === -1) {
    notices = [...notices, notice];
  } else {
    const next = notices.slice();
    next[idx] = notice;
    notices = next;
  }
  notify();
}

export function dismissNotice(id: string): void {
  const next = notices.filter((n) => n.id !== id);
  if (next.length === notices.length) return;
  notices = next;
  notify();
}

export function getNoticesSnapshot(): UpdateNotice[] {
  return notices;
}

export function subscribeToNotices(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function installUpdateNoticesBridge(): void {
  if (attached) return;
  if (typeof window === 'undefined') return;
  const bridge = window.okDesktop;
  if (!bridge) return;
  attached = true;
  detachSubscribers = attachUpdateSubscribers(
    bridge,
    addNotice,
    dismissNotice,
    undefined,
    {
      isEligible: (version) =>
        isSubscribeCombinedEligible(subscribeCardStore.getSnapshot(), version),
      onShown: (version) => subscribeCardStore.recordShown(version),
    },
    undefined,
    {
      isUp: () => shouldShowV1CornerToast(getV1UpgradeState().snapshot),
      subscribe: subscribeV1UpgradeState,
    },
  );
  bridge.state.query().then(
    (snapshot) => {
      if (snapshot.schemaIncompatibility) {
        addSchemaIncompatibilityNotice(
          bridge,
          snapshot.schemaIncompatibility,
          addNotice,
          dismissNotice,
        );
      }
    },
    (err: unknown) => {
      console.warn('[update-notices-store] bridge.state.query() failed', err);
    },
  );
}

export function resetUpdateNoticesStoreForTests(): void {
  detachSubscribers?.();
  detachSubscribers = null;
  attached = false;
  notices = [];
  listeners.clear();
}
