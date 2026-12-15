import { useSyncExternalStore } from 'react';
import { brainSessionLeaving, brainSessionSigningOut } from '@/lib/brain-session-ended';
import { signedInAccountHoldsUnacknowledgedWriting } from '@/lib/pending-brain-record';
import {
  type CreationWatchEvent,
  NO_CREATIONS,
  transitionWatchedCreations,
  type WatchedCreation,
} from './creation-watch-state';

// precedent #project-scope-as-one-unit app-wide: a creation belongs to the tab that started it, and its failure must outlive the Home, dialog or Brain that was showing when it settled.
let watched: readonly WatchedCreation[] = NO_CREATIONS;
const listeners = new Set<() => void>();

export function noteCreation(event: CreationWatchEvent): void {
  const next = transitionWatchedCreations(watched, event);
  if (next === watched) return;
  watched = next;
  for (const listener of listeners) listener();
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

export function watchedCreations(): readonly WatchedCreation[] {
  return watched;
}

export function useWatchedCreations(): readonly WatchedCreation[] {
  return useSyncExternalStore(subscribe, watchedCreations, watchedCreations);
}

export function installCreationUnloadHandler(): () => void {
  const handleBeforeUnload = (event: BeforeUnloadEvent) => {
    if (brainSessionSigningOut() || brainSessionLeaving()) return;
    if (
      !watched.some((creation) => creation.phase === 'pending') &&
      !signedInAccountHoldsUnacknowledgedWriting()
    )
      return;
    event.preventDefault();
  };
  window.addEventListener('beforeunload', handleBeforeUnload);
  return () => window.removeEventListener('beforeunload', handleBeforeUnload);
}

export function resetWatchedCreationsForTests(): void {
  watched = NO_CREATIONS;
  listeners.clear();
}
