import { useSyncExternalStore } from 'react';
import { registerBrainScopeReset } from '@/lib/brain-scope';
import { desktopWindowKind } from '@/lib/note-window-mode';

export type LocalSingleFileHost = 'desktop' | 'browser';

let browserSession = false;
let servedSingleFile = false;
const listeners = new Set<() => void>();

function notify(): void {
  for (const listener of listeners) listener();
}

export function readLocalSingleFileHost(): LocalSingleFileHost | null {
  if (desktopWindowKind() === 'lone-file') return 'desktop';
  return browserSession ? 'browser' : null;
}

export function setBrowserSingleFileSession(next: boolean): void {
  if (browserSession === next) return;
  browserSession = next;
  notify();
}

export function setServedSingleFile(next: boolean): void {
  if (servedSingleFile === next) return;
  servedSingleFile = next;
  notify();
}

function readServedSingleFile(): boolean {
  return servedSingleFile;
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function useLocalSingleFileHost(): LocalSingleFileHost | null {
  return useSyncExternalStore(subscribe, readLocalSingleFileHost, readLocalSingleFileHost);
}

export function useServedSingleFile(): boolean {
  return useSyncExternalStore(subscribe, readServedSingleFile, readServedSingleFile);
}

registerBrainScopeReset(() => {
  setServedSingleFile(false);
  setBrowserSingleFileSession(false);
});
