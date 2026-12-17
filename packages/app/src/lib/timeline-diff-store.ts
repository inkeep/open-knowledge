import { useSyncExternalStore } from 'react';

export interface TimelineDiffView {
  documentPath: string;
  version: string;
  parentVersion: string | null;
  laterEdits: number;
  authorLabel: string;
  timestamp: string;
}

let current: TimelineDiffView | null = null;
const listeners = new Set<() => void>();

function notify(): void {
  for (const listener of listeners) listener();
}

export function openTimelineDiff(view: TimelineDiffView): void {
  current = view;
  notify();
}

export function closeTimelineDiff(): void {
  if (current !== null) {
    current = null;
    notify();
  }
}

function subscribe(callback: () => void): () => void {
  listeners.add(callback);
  return () => {
    listeners.delete(callback);
  };
}

export function getTimelineDiffSnapshot(): TimelineDiffView | null {
  return current;
}

export function useTimelineDiffView(): TimelineDiffView | null {
  return useSyncExternalStore(subscribe, getTimelineDiffSnapshot, getTimelineDiffSnapshot);
}
