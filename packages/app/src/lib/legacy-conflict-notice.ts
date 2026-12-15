import { storageName } from '@inkeep/openknowledge-core/names';
import { useSyncExternalStore } from 'react';
import { registerBrainScopeReset } from '@/lib/brain-scope';
import { localItem, type StoredItem } from '@/lib/browser-storage/web-storage';
import { brainStorageScope, subscribePageBrain } from '@/lib/storage-scope';

const DISMISSED_BASE = 'legacy-conflict-notice-dismissed-v1';

let reported = false;
// precedent #project-scope-as-one-unit app-wide: holds project-scoped storage keys, so a dismissal never answers for another project.
const dismissedThisSession = new Set<string>();
const listeners = new Set<() => void>();

function notify(): void {
  for (const listener of listeners) listener();
}

function shownDismissal(): { readonly name: string; readonly item: StoredItem } | undefined {
  const scope = brainStorageScope();
  if (scope === undefined) return undefined;
  const name = storageName(DISMISSED_BASE, scope);
  const item = localItem(DISMISSED_BASE, scope);
  return name === undefined || item === undefined ? undefined : { name, item };
}

function dismissed(): boolean {
  const dismissal = shownDismissal();
  if (dismissal === undefined) return false;
  return dismissedThisSession.has(dismissal.name) || dismissal.item.read() !== null;
}

export function setLegacyConflictRecords(value: boolean): void {
  if (reported === value) return;
  reported = value;
  notify();
}

registerBrainScopeReset(() => {
  setLegacyConflictRecords(false);
});

export function dismissLegacyConflictNotice(): void {
  const dismissal = shownDismissal();
  if (dismissal !== undefined) {
    dismissedThisSession.add(dismissal.name);
    dismissal.item.write('1');
  }
  notify();
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  const unsubscribeBrain = subscribePageBrain(listener);
  return () => {
    listeners.delete(listener);
    unsubscribeBrain();
  };
}

export function getLegacyConflictNoticeSnapshot(): boolean {
  return reported && !dismissed();
}

function hidden(): boolean {
  return false;
}

export function useLegacyConflictNotice(): boolean {
  return useSyncExternalStore(subscribe, getLegacyConflictNoticeSnapshot, hidden);
}

export function resetLegacyConflictNoticeForTests(): void {
  reported = false;
  dismissedThisSession.clear();
  notify();
}
