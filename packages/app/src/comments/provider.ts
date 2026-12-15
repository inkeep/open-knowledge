import { useSyncExternalStore } from 'react';
import { registerBrainScopeReset } from '@/lib/brain-scope';
import { trackCommentsTransitions } from './machines/transition-telemetry';

export type CommentsServed = 'unknown' | 'served' | 'not-served';

export type CommentsServedCause =
  | 'capabilities-answered'
  | 'capabilities-unread'
  | 'capabilities-rereading'
  | 'project-switched';

let served: CommentsServed = 'unknown';
const listeners = new Set<() => void>();
const transitions = trackCommentsTransitions<CommentsServed, CommentsServedCause>(
  'availability',
  served,
);

export function commentsServed(): CommentsServed {
  return served;
}

export function commentsAvailable(): boolean {
  return served === 'served';
}

export function commentsAvailabilityKnown(): boolean {
  return served !== 'unknown';
}

export function __resetCommentsAvailabilityForTests(): void {
  served = 'unknown';
}

export function setCommentsServed(next: CommentsServed, cause: CommentsServedCause): void {
  if (served === next) return;
  transitions.enter(next, cause);
  served = next;
  for (const listener of listeners) listener();
}

export function setCommentsAvailable(
  next: boolean,
  cause: Extract<
    CommentsServedCause,
    'capabilities-answered' | 'capabilities-unread'
  > = 'capabilities-answered',
): void {
  setCommentsServed(next ? 'served' : 'not-served', cause);
}

export function subscribeCommentsAvailable(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

export function useCommentsAvailable(): boolean {
  return useSyncExternalStore(subscribeCommentsAvailable, commentsAvailable, commentsAvailable);
}

export function useCommentsServed(): CommentsServed {
  return useSyncExternalStore(subscribeCommentsAvailable, commentsServed, commentsServed);
}

registerBrainScopeReset(() => setCommentsServed('unknown', 'project-switched'));
