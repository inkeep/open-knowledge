import { type RefObject, useEffect, useSyncExternalStore } from 'react';

const unreadable = new Map<string, Set<string>>();
const listeners = new Set<() => void>();

export function markVersionUnreadable(documentPath: string, version: string): void {
  const versions = unreadable.get(documentPath) ?? new Set<string>();
  if (versions.has(version)) return;
  versions.add(version);
  unreadable.set(documentPath, versions);
  for (const listener of listeners) listener();
}

function subscribe(callback: () => void): () => void {
  listeners.add(callback);
  return () => {
    listeners.delete(callback);
  };
}

function isVersionUnreadable(documentPath: string, version: string): boolean {
  return unreadable.get(documentPath)?.has(version) === true;
}

export function useVersionUnreadable(documentPath: string, version: string): boolean {
  const isUnreadable = () => isVersionUnreadable(documentPath, version);
  return useSyncExternalStore(subscribe, isUnreadable, isUnreadable);
}

export function useFocusLeavesWhenUnreadable(
  documentPath: string,
  version: string,
  from: RefObject<HTMLElement | null>,
  to: RefObject<HTMLElement | null>,
): void {
  useEffect(
    () =>
      subscribe(() => {
        const focused = from.current;
        if (focused === null || document.activeElement !== focused) return;
        if (!isVersionUnreadable(documentPath, version)) return;
        to.current?.focus();
      }),
    [documentPath, version, from, to],
  );
}
