import { useSyncExternalStore } from 'react';

// precedent #project-scope-as-one-unit app-wide: the highest delivery number among the links this window finished handling, which each window report names.
let settled = 0;
const listeners = new Set<() => void>();

function settle(next: number): void {
  if (next === settled) return;
  settled = next;
  for (const listener of listeners) listener();
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

export function settledWindowTarget(): number {
  return settled;
}

export function useSettledWindowTarget(): number {
  return useSyncExternalStore(subscribe, settledWindowTarget, settledWindowTarget);
}

export function noteWindowTargetSettled(delivery: number): void {
  settle(Math.max(settled, delivery));
}

export function forgetSettledWindowTargets(): void {
  settle(0);
}
