import { useSyncExternalStore } from 'react';
import { registerBrainScopeReset } from './brain-scope';
import { emitDocumentsChanged } from './documents-events';

let presented: string | null = null;
const listeners = new Set<() => void>();

export function presentPendingBrain(brainId: string | null): void {
  if (presented === brainId) return;
  const leftPending = presented !== null && brainId === null;
  presented = brainId;
  for (const listener of listeners) listener();
  if (leftPending) emitDocumentsChanged(['files', 'backlinks', 'graph']);
}

export function presentedPendingBrain(): string | null {
  return presented;
}

export function subscribePresentedPendingBrain(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

export function usePresentedPendingBrain(): string | null {
  return useSyncExternalStore(
    subscribePresentedPendingBrain,
    presentedPendingBrain,
    presentedPendingBrain,
  );
}

registerBrainScopeReset(() => presentPendingBrain(null));
