import { CC1_MAX_SCOPED_DIRECTORIES } from '@inkeep/openknowledge-core/schemas/cc1';
import type { DerivedViewChannel } from '@/lib/cc1';
import type { DocumentsChangedScope } from '@/lib/documents-events';

export const DERIVED_VIEW_SIGNAL_INTERVAL_MS = 2_000;

type SignalScope = ReadonlySet<string> | 'unscoped';

interface ChannelSlot {
  lastEmittedAt: number;
  pending: SignalScope | null;
  timer: ReturnType<typeof setTimeout> | null;
}

export interface DerivedViewSignalThrottle {
  signal: (channel: DerivedViewChannel, dirs?: readonly string[]) => void;
  dispose: () => void;
}

function scopeOf(dirs: readonly string[] | undefined): SignalScope {
  return dirs === undefined || dirs.length === 0 ? 'unscoped' : new Set(dirs);
}

function mergeScopes(pending: SignalScope | null, incoming: SignalScope): SignalScope {
  if (pending === null) return incoming;
  if (pending === 'unscoped' || incoming === 'unscoped') return 'unscoped';
  const merged = new Set([...pending, ...incoming]);
  return merged.size > CC1_MAX_SCOPED_DIRECTORIES ? 'unscoped' : merged;
}

export function createDerivedViewSignalThrottle(
  emit: (channels: DerivedViewChannel[], scope?: DocumentsChangedScope) => void,
  intervalMs = DERIVED_VIEW_SIGNAL_INTERVAL_MS,
): DerivedViewSignalThrottle {
  const slots = new Map<DerivedViewChannel, ChannelSlot>();
  let disposed = false;

  const fire = (channel: DerivedViewChannel, slot: ChannelSlot, scope: SignalScope): void => {
    slot.lastEmittedAt = Date.now();
    emit([channel], scope === 'unscoped' ? undefined : { dirs: [...scope] });
  };

  return {
    signal(channel, dirs) {
      if (disposed) return;
      let slot = slots.get(channel);
      if (slot === undefined) {
        slot = { lastEmittedAt: Number.NEGATIVE_INFINITY, pending: null, timer: null };
        slots.set(channel, slot);
      }
      const wait = slot.lastEmittedAt + intervalMs - Date.now();
      if (slot.timer === null && wait <= 0) {
        fire(channel, slot, scopeOf(dirs));
        return;
      }
      slot.pending = mergeScopes(slot.pending, scopeOf(dirs));
      if (slot.timer !== null) return;
      const scheduled = slot;
      scheduled.timer = setTimeout(() => {
        scheduled.timer = null;
        const pending = scheduled.pending;
        scheduled.pending = null;
        if (pending !== null) fire(channel, scheduled, pending);
      }, wait);
    },
    dispose() {
      disposed = true;
      for (const slot of slots.values()) {
        if (slot.timer !== null) clearTimeout(slot.timer);
      }
      slots.clear();
    },
  };
}
