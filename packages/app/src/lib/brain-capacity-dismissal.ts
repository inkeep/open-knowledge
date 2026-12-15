import { useSyncExternalStore } from 'react';
import { localItem, type StoredItem } from '@/lib/browser-storage/web-storage';
import { brainStorageScope, subscribePageBrain } from '@/lib/storage-scope';

const DISMISSED_BASE = 'capacity-warning-dismissed-v1';
const DISMISSED = '1';

const listeners = new Set<() => void>();

function notify(): void {
  for (const listener of listeners) listener();
}

function shownDismissal(): StoredItem | undefined {
  const scope = brainStorageScope();
  return scope === undefined ? undefined : localItem(DISMISSED_BASE, scope);
}

function isDismissed(): boolean {
  return (shownDismissal()?.read() ?? null) !== null;
}

export function dismissBrainCapacityWarning(): void {
  shownDismissal()?.write(DISMISSED);
  notify();
}

export function forgetBrainCapacityWarningDismissal(): void {
  const dismissal = shownDismissal();
  if (dismissal === undefined || dismissal.read() === null) return;
  dismissal.remove();
  notify();
}

function watchShownDismissal(listener: () => void): () => void {
  return shownDismissal()?.watch(listener) ?? (() => {});
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  let stopWatching = watchShownDismissal(listener);
  const stopBrain = subscribePageBrain(() => {
    stopWatching();
    stopWatching = watchShownDismissal(listener);
    listener();
  });
  return () => {
    listeners.delete(listener);
    stopBrain();
    stopWatching();
  };
}

export function useBrainCapacityWarningDismissed(): boolean {
  return useSyncExternalStore(subscribe, isDismissed, () => false);
}
