import { cleanup, screen, waitFor } from '@testing-library/react';
import { Editor } from '@tiptap/core';
import { afterEach, expect, test, vi } from 'vitest';
import { userEvent } from 'vitest/browser';
import { renderWithI18n } from '../../../tests/foundation/render-with-i18n.test-helper';
import { sharedExtensions } from '../extensions/shared';
import { openEmojiPickerForEditor } from '../slash-command/emoji-picker-event';
import { EmojiInsertPopover } from './EmojiInsertPopover';

vi.mock('@/components/emoji-picker', () => ({ FrimousseEmojiPicker: () => null }));

const documentContext = vi.hoisted(() => ({ activeDocName: 'notes/today' }));
vi.mock('@/editor/DocumentContext', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/editor/DocumentContext')>()),
  useOptionalDocumentContext: () => ({ activeDocName: documentContext.activeDocName }),
}));

function mountEditor(): { editor: Editor; container: HTMLDivElement } {
  const container = document.createElement('div');
  document.body.appendChild(container);
  const editor = new Editor({
    element: container,
    extensions: sharedExtensions,
    editable: true,
    content: { type: 'doc', content: [{ type: 'paragraph' }] },
  });
  return { editor, container };
}

afterEach(() => {
  cleanup();
  documentContext.activeDocName = 'notes/today';
});

test('a click outside closes the picker without moving focus back to the editor', async () => {
  const { editor, container } = mountEditor();
  try {
    renderWithI18n(
      <>
        <button type="button">Elsewhere</button>
        <EmojiInsertPopover />
      </>,
    );
    openEmojiPickerForEditor({ editor });
    await screen.findByTestId('emoji-picker-popover');

    const elsewhere = screen.getByRole('button', { name: 'Elsewhere' });
    await userEvent.click(elsewhere);

    await waitFor(() => expect(screen.queryByTestId('emoji-picker-anchor')).toBeNull());
    expect(document.activeElement).toBe(elsewhere);
    expect(editor.isFocused).toBe(false);
  } finally {
    editor.destroy();
    container.remove();
  }
});

test('moving to another document closes the picker without focusing the editor it was opened from', async () => {
  const { editor, container } = mountEditor();
  try {
    const view = renderWithI18n(<EmojiInsertPopover />);
    openEmojiPickerForEditor({ editor });
    await screen.findByTestId('emoji-picker-popover');

    documentContext.activeDocName = 'notes/tomorrow';
    view.rerender(<EmojiInsertPopover />);

    expect(screen.queryByTestId('emoji-picker-anchor')).toBeNull();
    expect(editor.isFocused).toBe(false);
  } finally {
    editor.destroy();
    container.remove();
  }
});
