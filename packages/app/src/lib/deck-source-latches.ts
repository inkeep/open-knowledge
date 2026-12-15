import { docNameForTabId, docTabId } from '@/editor/editor-tabs';
import { registerBrainScopeReset } from './brain-scope';

const NONE: ReadonlySet<string> = new Set();

let openDocNames: ReadonlySet<string> = NONE;
let latchedDocNames: ReadonlySet<string> = NONE;
const listeners = new Set<() => void>();

function notify(): void {
  for (const listener of listeners) listener();
}

function setLatched(next: ReadonlySet<string>): void {
  latchedDocNames = next;
  notify();
}

export function subscribeDeckSourceLatches(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function isOpenDoc(docName: string): boolean {
  return openDocNames.has(docName);
}

export function isLatchedDoc(docName: string): boolean {
  return latchedDocNames.has(docName);
}

export function latchOpenDoc(docName: string): void {
  if (!openDocNames.has(docName) || latchedDocNames.has(docName)) return;
  setLatched(new Set([...latchedDocNames, docName]));
}

export function releaseLatch(docName: string): void {
  if (!latchedDocNames.has(docName)) return;
  setLatched(new Set([...latchedDocNames].filter((name) => name !== docName)));
}

export function publishOpenDocNames(next: ReadonlySet<string>): void {
  if (next.size === openDocNames.size && [...next].every((name) => openDocNames.has(name))) return;
  openDocNames = new Set(next);
  const kept = [...latchedDocNames].filter((name) => openDocNames.has(name));
  if (kept.length === latchedDocNames.size) {
    notify();
    return;
  }
  setLatched(new Set(kept));
}

export function carrySourceLatches(remap: (tabId: string) => string | null): void {
  const carried = new Set<string>();
  for (const docName of latchedDocNames) {
    const mapped = remap(docTabId(docName));
    const next = mapped === null ? null : docNameForTabId(mapped);
    if (next !== null) carried.add(next);
  }
  if (carried.size === latchedDocNames.size && [...carried].every((n) => latchedDocNames.has(n)))
    return;
  setLatched(carried);
}

registerBrainScopeReset(() => {
  openDocNames = NONE;
  latchedDocNames = NONE;
  notify();
});
