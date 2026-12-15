export interface HostCount<Key> {
  readonly host: (key: Key) => () => void;
  readonly hosted: (key: Key) => boolean;
  readonly subscribe: (listener: () => void) => () => void;
}

export function createHostCount<Key>(): HostCount<Key> {
  const counts = new Map<Key, number>();
  const listeners = new Set<() => void>();
  const notify = () => {
    for (const listener of listeners) listener();
  };
  return {
    host: (key) => {
      counts.set(key, (counts.get(key) ?? 0) + 1);
      notify();
      let hosted = true;
      return () => {
        if (!hosted) return;
        hosted = false;
        const remaining = (counts.get(key) ?? 1) - 1;
        if (remaining === 0) counts.delete(key);
        else counts.set(key, remaining);
        notify();
      };
    },
    hosted: (key) => counts.has(key),
    subscribe: (listener) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
  };
}
