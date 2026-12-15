import { useSyncExternalStore } from 'react';
import { registerBrainScopeReset } from '@/lib/brain-scope';

export interface HeldTreeRow<Row> {
  update(row: Row): void;
  release(): void;
}

export interface HeldTreeRows<Row> {
  hold(row: Row): HeldTreeRow<Row>;
  useRows(): readonly Row[];
}

export function heldTreeRows<Row>(): HeldTreeRows<Row> {
  const held = new Map<HeldTreeRow<Row>, Row>();
  const listeners = new Set<() => void>();
  const none: readonly Row[] = [];
  let snapshot = none;

  function notify(): void {
    snapshot = held.size === 0 ? none : [...held.values()];
    for (const listener of listeners) listener();
  }

  registerBrainScopeReset(() => {
    if (held.size === 0) return;
    held.clear();
    notify();
  });

  function subscribe(listener: () => void): () => void {
    listeners.add(listener);
    return () => {
      listeners.delete(listener);
    };
  }

  return {
    hold(row) {
      const handle: HeldTreeRow<Row> = {
        update(next) {
          if (!held.has(handle)) return;
          held.set(handle, next);
          notify();
        },
        release() {
          if (held.delete(handle)) notify();
        },
      };
      held.set(handle, row);
      notify();
      return handle;
    },
    useRows() {
      return useSyncExternalStore(
        subscribe,
        () => snapshot,
        () => none,
      );
    },
  };
}
