import { useSyncExternalStore } from 'react';

// precedent #scoped-storage-names: app-global by intent, a personal layout preference like the file sidebar's side that follows the user into every workspace.
const SHELL_SIDEBAR_OPEN_KEY = 'ok-shell-sidebar-open-v1';

const listeners = new Set<() => void>();
// precedent #project-scope-as-one-unit app-wide: a personal layout preference that follows the user into every project.
let savedOpen: boolean | null = null;

function readSavedOpen(): boolean {
  try {
    return window.localStorage.getItem(SHELL_SIDEBAR_OPEN_KEY) !== 'false';
  } catch {
    return true;
  }
}

function snapshot(): boolean {
  savedOpen ??= readSavedOpen();
  return savedOpen;
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

export function setShellSidebarSavedOpen(open: boolean): void {
  savedOpen = open;
  try {
    window.localStorage.setItem(SHELL_SIDEBAR_OPEN_KEY, open ? 'true' : 'false');
  } catch {}
  for (const listener of listeners) listener();
}

export function useShellSidebarSavedOpen(): boolean {
  return useSyncExternalStore(subscribe, snapshot, () => true);
}
