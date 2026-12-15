import { useSyncExternalStore } from 'react';

// precedent #scoped-storage-names: app-global by intent, a personal display preference that holds no notification data and follows the user into every workspace.
const INBOX_UNREAD_ONLY_KEY = 'ok-inbox-unread-only-v1';

const listeners = new Set<() => void>();
// precedent #project-scope-as-one-unit app-wide: a personal display preference that follows the user into every project.
let savedUnreadOnly: boolean | null = null;

function readSavedUnreadOnly(): boolean {
  try {
    return window.localStorage.getItem(INBOX_UNREAD_ONLY_KEY) === 'true';
  } catch {
    return false;
  }
}

function snapshot(): boolean {
  savedUnreadOnly ??= readSavedUnreadOnly();
  return savedUnreadOnly;
}

function onStorage(event: StorageEvent): void {
  if (event.key !== INBOX_UNREAD_ONLY_KEY && event.key !== null) return;
  savedUnreadOnly = null;
  for (const listener of listeners) listener();
}

function subscribe(listener: () => void): () => void {
  if (listeners.size === 0) window.addEventListener('storage', onStorage);
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
    if (listeners.size > 0) return;
    window.removeEventListener('storage', onStorage);
    savedUnreadOnly = null;
  };
}

export function setInboxUnreadOnly(unreadOnly: boolean): void {
  savedUnreadOnly = unreadOnly;
  try {
    window.localStorage.setItem(INBOX_UNREAD_ONLY_KEY, unreadOnly ? 'true' : 'false');
  } catch {}
  for (const listener of listeners) listener();
}

export function useInboxUnreadOnly(): boolean {
  return useSyncExternalStore(subscribe, snapshot, () => false);
}
