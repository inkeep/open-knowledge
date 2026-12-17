import { docTabId, documentPathForTabId } from '@/editor/editor-tabs';
import { registerBrainScopeReset } from './brain-scope';

const NONE: ReadonlySet<string> = new Set();

let openPaths: ReadonlySet<string> = NONE;
let latchedPaths: ReadonlySet<string> = NONE;
const listeners = new Set<() => void>();

function notify(): void {
  for (const listener of listeners) listener();
}

function setLatched(next: ReadonlySet<string>): void {
  latchedPaths = next;
  notify();
}

export function subscribeDeckSourceLatches(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function isOpenDoc(documentPath: string): boolean {
  return openPaths.has(documentPath);
}

export function isLatchedDoc(documentPath: string): boolean {
  return latchedPaths.has(documentPath);
}

export function latchOpenDoc(documentPath: string): void {
  if (!openPaths.has(documentPath) || latchedPaths.has(documentPath)) return;
  setLatched(new Set([...latchedPaths, documentPath]));
}

export function releaseLatch(documentPath: string): void {
  if (!latchedPaths.has(documentPath)) return;
  setLatched(new Set([...latchedPaths].filter((name) => name !== documentPath)));
}

export function publishOpenPaths(next: ReadonlySet<string>): void {
  if (next.size === openPaths.size && [...next].every((name) => openPaths.has(name))) return;
  openPaths = new Set(next);
  const kept = [...latchedPaths].filter((name) => openPaths.has(name));
  if (kept.length === latchedPaths.size) {
    notify();
    return;
  }
  setLatched(new Set(kept));
}

export function carrySourceLatches(remap: (tabId: string) => string | null): void {
  const carried = new Set<string>();
  for (const documentPath of latchedPaths) {
    const mapped = remap(docTabId(documentPath));
    const next = mapped === null ? null : documentPathForTabId(mapped);
    if (next !== null) carried.add(next);
  }
  if (carried.size === latchedPaths.size && [...carried].every((n) => latchedPaths.has(n))) return;
  setLatched(carried);
}

registerBrainScopeReset(() => {
  openPaths = NONE;
  latchedPaths = NONE;
  notify();
});
