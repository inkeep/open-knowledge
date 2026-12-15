const listeners = new Set<() => void>();

export function noteNavigationStayed(): void {
  for (const listener of listeners) listener();
}

export function nextNavigationStay(held: () => boolean): {
  readonly stayed: Promise<true>;
  readonly stop: () => void;
} {
  const { promise, resolve } = Promise.withResolvers<true>();
  const listener = () => {
    if (!held()) return;
    listeners.delete(listener);
    resolve(true);
  };
  listeners.add(listener);
  return {
    stayed: promise,
    stop: () => {
      listeners.delete(listener);
    },
  };
}
