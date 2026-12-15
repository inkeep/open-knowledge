import { Extension } from '@tiptap/core';
import { type EditorState, Plugin } from '@tiptap/pm/state';
import { Decoration, DecorationSet } from '@tiptap/pm/view';

function codeExitPosition(state: EditorState): number | null {
  const code = state.schema.marks.code;
  const { selection, storedMarks } = state;
  if (!code || !selection.empty || !storedMarks || code.isInSet(storedMarks)) return null;
  const { nodeBefore, nodeAfter, pos } = selection.$head;
  if (!nodeBefore || !code.isInSet(nodeBefore.marks)) return null;
  if (nodeAfter && code.isInSet(nodeAfter.marks)) return null;
  return pos;
}

function createCaretAnchor(): HTMLElement {
  const anchor = document.createElement('img');
  anchor.className = 'ProseMirror-separator';
  anchor.setAttribute('alt', '');
  return anchor;
}

export const CodeExitCaret = Extension.create({
  name: 'codeExitCaret',

  addProseMirrorPlugins() {
    return [
      new Plugin({
        props: {
          decorations(state) {
            const pos = codeExitPosition(state);
            if (pos === null) return null;
            return DecorationSet.create(state.doc, [
              Decoration.widget(pos, createCaretAnchor, {
                side: -1,
                marks: [],
                key: 'code-exit-caret',
              }),
            ]);
          },
        },
      }),
    ];
  },
});
