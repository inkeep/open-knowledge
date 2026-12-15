import { storageName } from '@inkeep/openknowledge-core/names';
import { useSyncExternalStore } from 'react';
import { registerBrainScopeReset } from '@/lib/brain-scope';
import { localItem, type StoredItem } from '@/lib/browser-storage/web-storage';
import { brainStorageScope, subscribePageBrain } from '@/lib/storage-scope';

const REBUILT_DISMISSED_BASE = 'rebuilt-brain-notice-dismissed-v1';
const SET_ASIDE_DISMISSED_BASE = 'set-aside-brain-notice-dismissed-v1';
const EARLIER_DISMISSED_BASE = 'earlier-brains-notice-dismissed-v1';
const PATH_SEPARATOR = '\n';

interface FolderNotice {
  set(value: string | undefined): void;
  dismiss(): void;
  snapshot(): string | undefined;
  subscribe(listener: () => void): () => void;
  reset(): void;
}

function folderNotice(dismissedBase: string): FolderNotice {
  let reported: string | undefined;
  const dismissedThisSession = new Map<string, string>();
  const listeners = new Set<() => void>();
  const notify = (): void => {
    for (const listener of listeners) listener();
  };
  const shownDismissal = (): { readonly name: string; readonly item: StoredItem } | undefined => {
    const scope = brainStorageScope();
    if (scope === undefined) return undefined;
    const name = storageName(dismissedBase, scope);
    const item = localItem(dismissedBase, scope);
    return name === undefined || item === undefined ? undefined : { name, item };
  };
  const dismissed = (value: string): boolean => {
    const dismissal = shownDismissal();
    if (dismissal === undefined) return false;
    return dismissedThisSession.get(dismissal.name) === value || dismissal.item.read() === value;
  };
  return {
    set(value) {
      if (reported === value) return;
      reported = value;
      notify();
    },
    dismiss() {
      if (reported === undefined) return;
      const dismissal = shownDismissal();
      if (dismissal !== undefined) {
        dismissedThisSession.set(dismissal.name, reported);
        dismissal.item.write(reported);
      }
      notify();
    },
    snapshot() {
      return reported !== undefined && !dismissed(reported) ? reported : undefined;
    },
    subscribe(listener) {
      listeners.add(listener);
      const unsubscribeBrain = subscribePageBrain(listener);
      return () => {
        listeners.delete(listener);
        unsubscribeBrain();
      };
    },
    reset() {
      reported = undefined;
      dismissedThisSession.clear();
      notify();
    },
  };
}

const rebuilt = folderNotice(REBUILT_DISMISSED_BASE);
const setAside = folderNotice(SET_ASIDE_DISMISSED_BASE);
const earlier = folderNotice(EARLIER_DISMISSED_BASE);

registerBrainScopeReset(() => {
  rebuilt.reset();
  setAside.reset();
  earlier.reset();
});

function hidden(): undefined {
  return undefined;
}

export function setRebuildBackup(path: string | undefined): void {
  rebuilt.set(path);
}

export function setSetAsideBrainDatabase(path: string | undefined): void {
  setAside.set(path === '' ? undefined : path);
}

export function setEarlierBrainDatabases(paths: readonly string[] | undefined): void {
  earlier.set(paths === undefined || paths.length === 0 ? undefined : paths.join(PATH_SEPARATOR));
}

export function dismissRebuiltBrainNotice(): void {
  rebuilt.dismiss();
}

export function dismissSetAsideBrainNotice(): void {
  setAside.dismiss();
}

export function dismissEarlierBrainsNotice(): void {
  earlier.dismiss();
}

export function getRebuiltBrainNoticeSnapshot(): string | undefined {
  return rebuilt.snapshot();
}

export function getSetAsideBrainNoticeSnapshot(): string | undefined {
  return setAside.snapshot();
}

export function getEarlierBrainsNoticeSnapshot(): readonly string[] | undefined {
  return earlier.snapshot()?.split(PATH_SEPARATOR);
}

export function useRebuiltBrainNotice(): string | undefined {
  return useSyncExternalStore(rebuilt.subscribe, rebuilt.snapshot, hidden);
}

export function useSetAsideBrainNotice(): string | undefined {
  return useSyncExternalStore(setAside.subscribe, setAside.snapshot, hidden);
}

export function useEarlierBrainsNotice(): readonly string[] | undefined {
  return useSyncExternalStore(earlier.subscribe, earlier.snapshot, hidden)?.split(PATH_SEPARATOR);
}

export function resetLocalHostUpgradeNoticesForTests(): void {
  rebuilt.reset();
  setAside.reset();
  earlier.reset();
}
