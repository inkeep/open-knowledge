import { useSyncExternalStore } from 'react';

const refusedDocs = new Set<string>();
const listeners = new Set<() => void>();

function notify(): void {
  for (const listener of listeners) listener();
}

export function markDocRefusedForStorage(docName: string): void {
  if (refusedDocs.has(docName)) return;
  refusedDocs.add(docName);
  notify();
}

export function clearDocRefusedForStorage(docName: string): void {
  if (!refusedDocs.delete(docName)) return;
  notify();
}

export function isDocRefusedForStorage(docName: string): boolean {
  return refusedDocs.has(docName);
}

export function docRefusedForStorage(): string | null {
  for (const docName of refusedDocs) return docName;
  return null;
}

export function subscribeBrainStorage(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

function snapshot(): boolean {
  return refusedDocs.size > 0;
}

export function useBrainStorageFull(): boolean {
  return useSyncExternalStore(subscribeBrainStorage, snapshot, snapshot);
}

export function resetBrainStorageStoreForTests(): void {
  refusedDocs.clear();
  notify();
}
