import { fireEvent } from '@testing-library/react';
import { Editor, EditorContent } from '@tiptap/react';
import StarterKit from '@tiptap/starter-kit';
import { assert, describe, expect, onTestFinished, test } from 'vitest';
import { page } from 'vitest/browser';
import { renderWithI18n } from '../../../tests/foundation/render-with-i18n.test-helper';
import { Tag } from '../extensions/tag-view';

async function renderPlaceholder() {
  const editor = new Editor({
    extensions: [StarterKit, Tag],
    content: {
      type: 'doc',
      content: [{ type: 'paragraph', content: [{ type: 'tag', attrs: { value: '' } }] }],
    },
  });
  onTestFinished(() => editor.destroy());
  renderWithI18n(<EditorContent editor={editor} />);
  const tagInput = page.getByRole('textbox', { name: 'Tag value' });
  await expect.element(tagInput).toHaveFocus();
  const input = tagInput.element();
  assert(input instanceof HTMLInputElement);
  return { input, editor };
}

describe('TagView placeholder — IME composition', () => {
  test('keeps an in-progress composition the tag grammar would reject', async () => {
    const { input } = await renderPlaceholder();
    fireEvent.compositionStart(input);
    fireEvent.input(input, { target: { value: "ni'hao" }, isComposing: true });
    expect(input.value).toBe("ni'hao");
  });

  test('a confirmed composition that is a valid tag stays in the draft', async () => {
    const { input, editor } = await renderPlaceholder();
    fireEvent.compositionStart(input);
    fireEvent.input(input, { target: { value: 'にほんご' }, isComposing: true });
    fireEvent.input(input, { target: { value: '日本語' }, isComposing: true });
    fireEvent.compositionEnd(input, { data: '日本語' });
    expect(input.value).toBe('日本語');
    expect(editor.state.doc.nodeAt(1)?.attrs.value).toBe('');
  });

  test('a confirmed composition outside the grammar reverts to the last valid draft', async () => {
    const { input } = await renderPlaceholder();
    fireEvent.input(input, { target: { value: 'tag' } });
    fireEvent.compositionStart(input);
    fireEvent.input(input, { target: { value: 'tag。' }, isComposing: true });
    fireEvent.compositionEnd(input, { target: { value: 'tag。' } });
    expect(input.value).toBe('tag');
  });

  test('Enter and Space that confirm an IME candidate do not commit the tag', async () => {
    const { input, editor } = await renderPlaceholder();
    fireEvent.input(input, { target: { value: 'にほん' } });
    expect(fireEvent.keyDown(input, { key: 'Enter', isComposing: true })).toBe(true);
    expect(fireEvent.keyDown(input, { key: ' ', isComposing: true })).toBe(true);
    expect(fireEvent.keyDown(input, { key: 'Enter', keyCode: 229 })).toBe(true);
    expect(input.value).toBe('にほん');
    expect(editor.state.doc.nodeAt(1)?.attrs.value).toBe('');
    expect(fireEvent.keyDown(input, { key: 'Enter' })).toBe(false);
    expect(editor.state.doc.nodeAt(1)?.attrs.value).toBe('にほん');
  });
});
