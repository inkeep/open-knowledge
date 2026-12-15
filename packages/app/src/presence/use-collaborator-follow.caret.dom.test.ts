import { Editor, Extension } from '@tiptap/core';
import { absolutePositionToRelativePosition, ySyncPlugin, ySyncPluginKey } from '@tiptap/y-tiptap';
import { afterEach, expect, test } from 'vitest';
import * as Y from 'yjs';
import { sharedExtensions } from '@/editor/extensions/shared';
import { remoteCaretPosition } from './use-collaborator-follow';

const editors: Editor[] = [];

afterEach(() => {
  for (const editor of editors.splice(0)) editor.destroy();
});

function syncedEditor(text: string): { editor: Editor; fragment: Y.XmlFragment } {
  const ydoc = new Y.Doc();
  const fragment = ydoc.getXmlFragment('default');
  const editor = new Editor({
    element: document.createElement('div'),
    extensions: [
      ...sharedExtensions,
      Extension.create({
        name: 'testYSync',
        addProseMirrorPlugins: () => [ySyncPlugin(fragment)],
      }),
    ],
  });
  editors.push(editor);
  editor.commands.setContent(`<p>${text}</p>`);
  return { editor, fragment };
}

function remoteCursorAt(editor: Editor, fragment: Y.XmlFragment, pos: number) {
  const mapping = ySyncPluginKey.getState(editor.state)?.binding?.mapping;
  if (!mapping) throw new Error('The editor is not bound to the Yjs fragment');
  const relative = Y.relativePositionToJSON(
    absolutePositionToRelativePosition(pos, fragment, mapping),
  );
  return { user: { type: 'human', name: 'Ada' }, cursor: { anchor: relative, head: relative } };
}

test("a followed collaborator's caret resolves to the same editor position", () => {
  const { editor, fragment } = syncedEditor('hello world');
  const state = remoteCursorAt(editor, fragment, 7);

  expect(remoteCaretPosition(editor.view, state)).toBe(7);
});

test('the caret keeps pointing at the same text after an earlier insertion', () => {
  const { editor, fragment } = syncedEditor('hello world');
  const state = remoteCursorAt(editor, fragment, 7);

  editor.commands.insertContentAt(1, 'well ');

  expect(remoteCaretPosition(editor.view, state)).toBe(12);
});

test('a collaborator without a published caret has nothing to scroll to', () => {
  const { editor } = syncedEditor('hello world');

  expect(remoteCaretPosition(editor.view, { user: { type: 'human', name: 'Ada' } })).toBeNull();
});
