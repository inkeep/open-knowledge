import type { Editor } from '@tiptap/core';

export type EditorTeardownCause = 'closed' | 'renamed';

// precedent #project-scope-as-one-unit app-wide: keyed by the editor instance, so an entry leaves with its project's editor.
const teardownCauses = new WeakMap<Editor, EditorTeardownCause>();

export function recordEditorTeardownCause(editor: Editor, cause: EditorTeardownCause): void {
  teardownCauses.set(editor, cause);
}

export function destroyEditor(editor: Editor, cause: EditorTeardownCause): void {
  recordEditorTeardownCause(editor, cause);
  editor.destroy();
}

export function editorTeardownCause(editor: Editor): EditorTeardownCause {
  return teardownCauses.get(editor) ?? 'closed';
}
