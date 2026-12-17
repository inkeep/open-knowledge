import type { Editor } from '@tiptap/core';
import { useSyncExternalStore } from 'react';
import { getEditorView } from '@/editor/utils/get-editor-view';

const editors = new Map<string, Editor>();
const listeners = new Set<() => void>();

function notifyListeners(): void {
  for (const listener of listeners) listener();
}

export function registerEditor(documentPath: string, editor: Editor): void {
  editors.set(documentPath, editor);
  notifyListeners();
}

export function unregisterEditor(documentPath: string, editor: Editor): void {
  if (editors.get(documentPath) === editor) {
    editors.delete(documentPath);
    notifyListeners();
  }
}

export function getEditorForDoc(documentPath: string): Editor | null {
  return editors.get(documentPath) ?? null;
}

export function getVisibleEditorForDoc(documentPath: string): Editor | null {
  const editor = editors.get(documentPath);
  if (!editor || editor.isDestroyed) return null;
  const dom = getEditorView(editor)?.dom;
  if (!dom?.isConnected) return null;
  return dom.getClientRects().length > 0 ? editor : null;
}

export function subscribeEditorRegistry(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

export function useVisibleEditorForDoc(documentPath: string): Editor | null {
  return useSyncExternalStore(
    subscribeEditorRegistry,
    () => getVisibleEditorForDoc(documentPath),
    () => null,
  );
}
