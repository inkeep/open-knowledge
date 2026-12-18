import type { LocalApiOutputs } from '@inkeep/openknowledge-core/local-api';
import {
  type FolderSync,
  type FolderSyncPause,
  FolderSyncPauseSchema,
} from '@inkeep/openknowledge-core/schemas/cc1';
import { useSyncExternalStore } from 'react';
import { registerBrainScopeReset } from './brain-scope';

let current: FolderSync | null = null;
let currentKey = 'null';
const listeners = new Set<() => void>();

export function getFolderSync(): FolderSync | null {
  return current;
}

type FolderSyncReport = FolderSync | LocalApiOutputs['folderSync']['get'];

function reportedState(next: FolderSyncReport | undefined): FolderSync | null {
  if (next === undefined || next.kind === 'unknown') return null;
  if (next.kind === 'syncing') return next;
  const pauses: FolderSyncPause[] = [];
  for (const pause of next.pauses) {
    const reported = 'raw' in pause ? FolderSyncPauseSchema.safeParse(pause.raw).data : pause;
    if (reported === undefined) return null;
    pauses.push(reported);
  }
  return { ...next, pauses };
}

export function setFolderSync(next: FolderSyncReport | undefined): void {
  const value = reportedState(next);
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
