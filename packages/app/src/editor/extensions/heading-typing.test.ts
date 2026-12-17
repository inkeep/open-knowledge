import { Editor, flattenExtensions } from '@tiptap/core';
import { EditorState, TextSelection } from '@tiptap/pm/state';
import StarterKit from '@tiptap/starter-kit';
import { expect, onTestFinished, test } from 'vitest';
import { HeadingAnchors } from './heading-anchors';
import { HeadingCopyLink } from './heading-copy-link';

function decorationCount(state: EditorState): number {
  let count = 0;
  for (const plugin of state.plugins) {
    const decorations = plugin.props.decorations?.call(plugin, state);
    decorations?.forEachSet((set) => {
      count += set.find().length;
    });
  }
  return count;
}

function headingTextsReadDuringEdit(sectionCount: number): number {
  const nodes = flattenExtensions([StarterKit]).filter((extension) =>
    ['doc', 'paragraph', 'heading', 'text'].includes(extension.name),
  );
  const editor = new Editor({
    element: null,
    enableCoreExtensions: false,
    extensions: [...nodes, HeadingAnchors, HeadingCopyLink.configure({ documentPath: 'notes' })],
    content: { type: 'doc', content: [{ type: 'paragraph' }] },
  });
  onTestFinished(() => editor.destroy());

  const titlesRead = new Set<string>();
  const headings = Array.from({ length: sectionCount }, (_, index) => {
    const title = `Section ${index + 1}`;
    const text = editor.schema.text(title);
    Object.defineProperty(text, 'text', {
      get() {
        titlesRead.add(title);
        return title;
      },
    });
    return editor.schema.node('heading', { level: 2 }, text);
  });
  const doc = editor.schema.node('doc', null, [...headings, editor.schema.node('paragraph')]);
  titlesRead.clear();
  const before = EditorState.create({
    doc,
    plugins: editor.extensionManager.plugins,
    selection: TextSelection.atEnd(doc),
  });
  expect(decorationCount(before)).toBe(sectionCount * 2);
  expect(titlesRead.size).toBe(sectionCount);

  titlesRead.clear();
  const after = before.apply(before.tr.insertText('x'));
  expect(after.doc.lastChild?.textContent).toBe('x');
  expect(decorationCount(after)).toBe(sectionCount * 2);
  return titlesRead.size;
}

test('typing in the final paragraph keeps heading text reads independent of earlier section count', () => {
  const shortNote = headingTextsReadDuringEdit(1);
  expect(headingTextsReadDuringEdit(600)).toBeLessThanOrEqual(shortNote);
});
