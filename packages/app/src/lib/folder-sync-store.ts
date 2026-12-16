import type { UnknownVariant } from '@inkeep/openknowledge-core/public-api';
import type { FolderSync } from '@inkeep/openknowledge-core/schemas/cc1';
import { useSyncExternalStore } from 'react';
import { registerBrainScopeReset } from './brain-scope';

let current: FolderSync | null = null;
let currentKey = 'null';
const listeners = new Set<() => void>();

export function getFolderSync(): FolderSync | null {
  return current;
}

export function setFolderSync(next: FolderSync | UnknownVariant | undefined): void {
  const value = next === undefined || next.kind === 'unknown' ? null : next;
  const key = JSON.stringify(value);
  if (key === currentKey) return;
  current = value;
  currentKey = key;
  for (const listener of listeners) listener();
}

export function subscribeFolderSync(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function useFolderSync(): FolderSync | null {
  return useSyncExternalStore(subscribeFolderSync, getFolderSync, getFolderSync);
}

registerBrainScopeReset(() => setFolderSync(undefined));
