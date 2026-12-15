import { type RefObject, useEffect, useSyncExternalStore } from 'react';

const unreadable = new Map<string, Set<string>>();
const listeners = new Set<() => void>();

export function markVersionUnreadable(docName: string, version: string): void {
  const versions = unreadable.get(docName) ?? new Set<string>();
  if (versions.has(version)) return;
  versions.add(version);
  unreadable.set(docName, versions);
  for (const listener of listeners) listener();
}

function subscribe(callback: () => void): () => void {
  listeners.add(callback);
  return () => {
    listeners.delete(callback);
  };
}

function isVersionUnreadable(docName: string, version: string): boolean {
  return unreadable.get(docName)?.has(version) === true;
}

export function useVersionUnreadable(docName: string, version: string): boolean {
  const isUnreadable = () => isVersionUnreadable(docName, version);
  return useSyncExternalStore(subscribe, isUnreadable, isUnreadable);
}

export function useFocusLeavesWhenUnreadable(
  docName: string,
  version: string,
  from: RefObject<HTMLElement | null>,
  to: RefObject<HTMLElement | null>,
): void {
  useEffect(
    () =>
      subscribe(() => {
        const focused = from.current;
        if (focused === null || document.activeElement !== focused) return;
        if (!isVersionUnreadable(docName, version)) return;
        to.current?.focus();
      }),
    [docName, version, from, to],
  );
}
