import type { WindowView } from '@inkeep/openknowledge-core/shell-bridge';

// precedent #project-scope-as-one-unit app-wide: the view main last applied for this window; the next applied report replaces it, a brain switch does not reset it.
let applied: WindowView | null = null;
const listeners = new Set<() => void>();

export function noteAppliedReport(view: WindowView): void {
  applied = view;
  for (const listener of listeners) listener();
}

export function appliedWindowView(): WindowView | null {
  return applied;
}

export function subscribeAppliedWindowView(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function _resetAppliedWindowView(): void {
  applied = null;
}
