import { Editor, flattenExtensions } from '@tiptap/core';
import { EditorState } from '@tiptap/pm/state';
import StarterKit from '@tiptap/starter-kit';
import { expect, test } from 'vitest';
import { HeadingAnchors } from './heading-anchors';
import { HeadingCopyLink } from './heading-copy-link';

function headingRanges(state: EditorState) {
  const ranges: [number, number][] = [];
  for (const plugin of state.plugins) {
    const decorations = plugin.props.decorations?.call(plugin, state);
    decorations?.forEachSet((set) => {
      for (const { from, to } of set.find()) ranges.push([from, to]);
    });
  }
  return ranges.sort(([left], [right]) => left - right);
}

test('typing before a heading keeps its anchor and copy link on the heading', ({
  onTestFinished,
}) => {
  const nodes = flattenExtensions([StarterKit]).filter((extension) =>
    ['doc', 'paragraph', 'heading', 'text'].includes(extension.name),
  );
  const editor = new Editor({
    element: null,
    enableCoreExtensions: false,
    extensions: [...nodes, HeadingAnchors, HeadingCopyLink.configure({ documentPath: 'notes' })],
    content: {
      type: 'doc',
      content: [
        { type: 'paragraph' },
        { type: 'heading', attrs: { level: 2 }, content: [{ type: 'text', text: 'Next' }] },
      ],
    },
  });
  onTestFinished(() => editor.destroy());
  const before = EditorState.create({
    doc: editor.state.doc,
    plugins: editor.extensionManager.plugins,
  });
  expect(headingRanges(before)).toEqual([
    [2, 8],
    [7, 7],
  ]);
  const after = before.apply(before.tr.insertText('body', 1));
  expect(after.doc.firstChild?.textContent).toBe('body');
  expect(headingRanges(after)).toEqual([
    [6, 12],
    [11, 11],
  ]);
});
