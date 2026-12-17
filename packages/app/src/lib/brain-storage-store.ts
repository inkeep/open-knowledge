import { useSyncExternalStore } from 'react';

const refusedDocs = new Set<string>();
const listeners = new Set<() => void>();

function notify(): void {
  for (const listener of listeners) listener();
}

export function markDocRefusedForStorage(documentPath: string): void {
  if (refusedDocs.has(documentPath)) return;
  refusedDocs.add(documentPath);
  notify();
}

export function clearDocRefusedForStorage(documentPath: string): void {
  if (!refusedDocs.delete(documentPath)) return;
  notify();
}

export function isDocRefusedForStorage(documentPath: string): boolean {
  return refusedDocs.has(documentPath);
}

export function docRefusedForStorage(): string | null {
  for (const documentPath of refusedDocs) return documentPath;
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
