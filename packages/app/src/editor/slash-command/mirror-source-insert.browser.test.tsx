import { Editor } from '@tiptap/core';
import { NodeSelection } from '@tiptap/pm/state';
import { assert, describe, expect, onTestFinished, test } from 'vitest';
import { sharedExtensions } from '../extensions/shared';
import { getSharedMarkdownManager } from '../utils/md-singleton.ts';
import { applySlashCommandItem } from './apply-item';
import { getComponentItems } from './component-items';

function mountEditor(headingText: string | null): Editor {
  const container = document.createElement('div');
  document.body.appendChild(container);
  onTestFinished(() => container.remove());
  const content = [
    ...(headingText === null
      ? []
      : [{ type: 'heading', attrs: { level: 2 }, content: [{ type: 'text', text: headingText }] }]),
    { type: 'paragraph' },
  ];
  const editor = new Editor({
    element: container,
    extensions: sharedExtensions,
    editable: true,
    content: { type: 'doc', content },
  });
  onTestFinished(() => editor.destroy());
  return editor;
}

async function insertMirrorSourceAtEnd(editor: Editor): Promise<void> {
  const item = getComponentItems().find((candidate) => candidate.name === 'component-MirrorSource');
  assert(item, 'the Mirror Source item is listed in the slash menu');
  editor.commands.insertContentAt(editor.state.doc.content.size, { type: 'paragraph' });
  editor.commands.setTextSelection(editor.state.doc.content.size - 1);
  const from = editor.state.selection.from;
  editor.commands.insertContent('/mirrorsource');
  applySlashCommandItem({ editor, item, range: { from, to: editor.state.selection.from } });
  await expect.poll(() => editor.state.selection).toBeInstanceOf(NodeSelection);
}

function savedMarkdown(editor: Editor): string {
  return getSharedMarkdownManager().serialize(editor.getJSON());
}

describe('inserting a Mirror Source from the slash menu', () => {
  test('names it after the heading above', async () => {
    const editor = mountEditor('Plans');
    await insertMirrorSourceAtEnd(editor);
    expect(savedMarkdown(editor)).toContain('<MirrorSource name="plans">');
  });

  test('a second one under the same heading gets its own name', async () => {
    const editor = mountEditor('Plans');
    await insertMirrorSourceAtEnd(editor);
    await insertMirrorSourceAtEnd(editor);
    const saved = savedMarkdown(editor);
    expect(saved).toMatch(/^<MirrorSource name="plans">$/m);
    expect(saved).toMatch(/^<MirrorSource name="plans-1">$/m);
  });

  test('without a heading above, it is named `source`', async () => {
    const editor = mountEditor(null);
    await insertMirrorSourceAtEnd(editor);
    expect(savedMarkdown(editor)).toContain('<MirrorSource name="source">');
  });
});
