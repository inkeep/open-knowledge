import type { Editor } from '@tiptap/core';

const listeners = new WeakMap<Editor, Set<(sourceMode: boolean) => void>>();

const editorSourceMode = new WeakMap<Editor, boolean>();
const editorSingleFileMode = new WeakMap<Editor, boolean>();

export function setEditorSourceMode(editor: Editor, isSourceMode: boolean): void {
  if (getEditorSourceMode(editor) === isSourceMode) return;
  editorSourceMode.set(editor, isSourceMode);
  for (const listener of listeners.get(editor) ?? []) listener(isSourceMode);
}

export function getEditorSourceMode(editor: Editor): boolean {
  return editorSourceMode.get(editor) ?? false;
}

export function subscribeEditorSourceMode(
  editor: Editor,
  listener: (sourceMode: boolean) => void,
): () => void {
  const entries = listeners.get(editor) ?? new Set();
  entries.add(listener);
  listeners.set(editor, entries);
  return () => {
    entries.delete(listener);
  };
}

export function setEditorSingleFileMode(editor: Editor, singleFile: boolean): void {
  editorSingleFileMode.set(editor, singleFile);
}

export function getEditorSingleFileMode(editor: Editor): boolean {
  return editorSingleFileMode.get(editor) ?? false;
}
