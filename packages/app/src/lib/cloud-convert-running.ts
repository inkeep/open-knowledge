import { useSyncExternalStore } from 'react';
import { registerBrainScopeReset } from './brain-scope';
import { isConvertStageTerminal } from './cloud-convert';
import type { CloudConvertStatus } from './desktop-bridge-types';

let running = false;
const listeners = new Set<() => void>();

function setRunning(next: boolean): void {
  if (next === running) return;
  running = next;
  for (const listener of listeners) listener();
}

export function reportCloudConvertStatus(status: CloudConvertStatus | null): void {
  setRunning(status !== null && !isConvertStageTerminal(status.stage));
}

function getCloudConvertRunning(): boolean {
  return running;
}

function subscribeCloudConvertRunning(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function useCloudConvertRunning(): boolean {
  return useSyncExternalStore(
    subscribeCloudConvertRunning,
    getCloudConvertRunning,
    getCloudConvertRunning,
  );
}

registerBrainScopeReset(() => setRunning(false));
