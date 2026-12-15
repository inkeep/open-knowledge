import type { BrainOpenCheckFailure, BrainOpenPhase } from '@inkeep/openknowledge-core/schemas/cc1';
import { useSyncExternalStore } from 'react';
import { registerBrainScopeReset } from './brain-scope';

export type BrainOpenState =
  | { readonly phase: 'open' }
  | { readonly phase: 'checking'; readonly done: number; readonly total: number }
  | {
      readonly phase: 'failed';
      readonly failures: readonly [BrainOpenCheckFailure, ...BrainOpenCheckFailure[]];
      readonly failureCount: number;
    };

export const BRAIN_OPEN: BrainOpenState = Object.freeze({ phase: 'open' });

let current: BrainOpenState = BRAIN_OPEN;
const listeners = new Set<() => void>();

export function brainOpenStateOf(payload: BrainOpenPhase | undefined): BrainOpenState {
  switch (payload?.phase) {
    case undefined:
      return BRAIN_OPEN;
    case 'checking':
      return { phase: 'checking', done: payload.done, total: payload.total };
    case 'open':
      return BRAIN_OPEN;
    case 'failed':
      return {
        phase: 'failed',
        failures: payload.failures,
        failureCount: payload.failureCount,
      };
  }
}

export function getBrainOpenState(): BrainOpenState {
  return current;
}

export function brainOpenAllowsEditing(): boolean {
  return current.phase === 'open';
}

export function setBrainOpenState(next: BrainOpenState): void {
  if (next === current) return;
  current = next;
  for (const listener of listeners) listener();
}

export function subscribeBrainOpenState(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function subscribeEditingResumed(listener: () => void): () => void {
  let held = !brainOpenAllowsEditing();
  return subscribeBrainOpenState(() => {
    const wasHeld = held;
    held = !brainOpenAllowsEditing();
    if (wasHeld && !held) listener();
  });
}

export function useBrainOpenState(): BrainOpenState {
  return useSyncExternalStore(subscribeBrainOpenState, getBrainOpenState, getBrainOpenState);
}

registerBrainScopeReset(() => setBrainOpenState(BRAIN_OPEN));
