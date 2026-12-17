import type { EditorView } from '@codemirror/view';
import type { FullPageCmHost } from './document-scrollports';
import type { HeldInput } from './rename-focus-held-input';

export interface FullPageCmCommands {
  replayHeldInput(view: EditorView, input: readonly HeldInput[]): void;
  revealRange(view: EditorView, range: { from: number; to: number } | null): void;
  formatJson(view: EditorView): 'formatted' | 'invalid';
  openFind(view: EditorView): void;
}

export interface FullPageCmEntry {
  view: EditorView;
  host: FullPageCmHost;
  commands: FullPageCmCommands | null;
}

const cmViewsByDoc = new Map<string, FullPageCmEntry>();
const listeners = new Set<() => void>();

function notifyListeners(): void {
  for (const listener of listeners) listener();
}

export function registerFullPageCmView(
  documentPath: string,
  view: EditorView,
  host: FullPageCmHost,
  commands: FullPageCmCommands | null = null,
): void {
  cmViewsByDoc.set(documentPath, { view, host, commands });
  notifyListeners();
}

export function unregisterFullPageCmView(documentPath: string, view: EditorView): void {
  if (cmViewsByDoc.get(documentPath)?.view === view) {
    cmViewsByDoc.delete(documentPath);
    notifyListeners();
  }
}

export function getMarkdownSourceViewForDoc(documentPath: string): EditorView | null {
  const entry = cmViewsByDoc.get(documentPath);
  return entry?.host === 'sourceEditor' ? entry.view : null;
}

export function getFullPageCmEntryForDoc(documentPath: string): FullPageCmEntry | null {
  return cmViewsByDoc.get(documentPath) ?? null;
}

export function subscribeFullPageCmViewRegistry(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}
