import { sharedExtensions } from '@inkeep/openknowledge-core/extensions/shared';
import { MarkdownManager } from '@inkeep/openknowledge-core/markdown';
import { Editor } from '@tiptap/core';
import { GapCursor } from '@tiptap/pm/gapcursor';
import { NodeSelection, type Selection } from '@tiptap/pm/state';
import { describe, expect, onTestFinished, test } from 'vitest';
import { JsxComponent } from './jsx-component';

const manager = new MarkdownManager({ extensions: sharedExtensions });

const IMAGE_BETWEEN_PARAGRAPHS =
  'Paragraph above\n\n<img src="missing.png" alt="Pixel" />\n\nParagraph below\n';

function caretPlacedInsideTheImage(editable: boolean): { selection: Selection; imagePos: number } {
  const editor = new Editor({
    extensions: sharedExtensions.map((extension) =>
      extension.name === 'jsxComponent' ? JsxComponent : extension,
    ),
    content: manager.parse(IMAGE_BETWEEN_PARAGRAPHS),
    editable,
  });
  onTestFinished(() => editor.destroy());
  const state = editor.state.reconfigure({ plugins: editor.extensionManager.plugins });
  let imagePos = -1;
  state.doc.forEach((node, offset) => {
    if (node.type.name === 'jsxComponent' && node.attrs.componentName === 'img') imagePos = offset;
  });
  if (imagePos === -1) throw new Error('no image block');
  const caret = new GapCursor(state.doc.resolve(imagePos + 1));
  return {
    selection: state.applyTransaction(state.tr.setSelection(caret)).state.selection,
    imagePos,
  };
}

describe('a caret that lands inside a self-closing component', () => {
  test('becomes a selection of the whole component in an editor that takes edits', () => {
    const { selection, imagePos } = caretPlacedInsideTheImage(true);

    expect(selection).toBeInstanceOf(NodeSelection);
    expect(selection.from).toBe(imagePos);
  });

  test('stays where it landed in an editor that takes no edits', () => {
    const { selection, imagePos } = caretPlacedInsideTheImage(false);

    expect(selection).toBeInstanceOf(GapCursor);
    expect(selection.head).toBe(imagePos + 1);
  });
});
