import { act, cleanup, screen } from '@testing-library/react';
import { Editor } from '@tiptap/core';
import { afterEach, beforeEach, expect, onTestFinished, test, vi } from 'vitest';
import { page, userEvent } from 'vitest/browser';
import { renderWithI18n } from '../../../tests/foundation/render-with-i18n.test-helper';
import { sharedExtensions } from '../extensions/shared';
import { openEmojiPickerForEditor } from '../slash-command/emoji-picker-event';
import { EmojiInsertPopover, insertEmojiAtCaret } from './EmojiInsertPopover';

const documentContext = vi.hoisted(() => ({ activeDocName: 'notes/today' }));
vi.mock('@/editor/DocumentContext', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/editor/DocumentContext')>()),
  useOptionalDocumentContext: () => ({ activeDocName: documentContext.activeDocName }),
}));

const anchor = () => page.getByTestId('emoji-picker-anchor');
const search = () => page.getByPlaceholder('Search emoji');

beforeEach(() => {
  const fetch = globalThis.fetch;
  vi.stubGlobal('fetch', (input: RequestInfo | URL, init?: RequestInit) => {
    const url = input instanceof Request ? input.url : String(input);
    const base = 'https://cdn.jsdelivr.net/npm/emojibase-data@latest/en/';
    if (url === `${base}data.json`) {
      return Promise.resolve(
        Response.json([{ emoji: '🎉', group: 8, label: 'party popper', version: 0.6 }]),
      );
    }
    if (url === `${base}messages.json`) {
      return Promise.resolve(
        Response.json({
          groups: [{ key: 'activities', message: 'activities', order: 8 }],
          subgroups: [],
          skinTones: [],
        }),
      );
    }
    return fetch(input, init);
  });
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  localStorage.removeItem('frimousse/data/en');
  sessionStorage.removeItem('frimousse/metadata');
  documentContext.activeDocName = 'notes/today';
});

function mountEditor() {
  const container = document.createElement('div');
  container.style.margin = '48px';
  document.body.appendChild(container);
  const editor = new Editor({
    element: container,
    extensions: sharedExtensions,
    editable: true,
    content: '<p>before after</p>',
  });
  onTestFinished(() => {
    if (!editor.isDestroyed) editor.destroy();
    container.remove();
  });
  editor.commands.setTextSelection(1 + 'before'.length);
  return { editor, container };
}

async function openPicker(editor: Editor) {
  act(() => openEmojiPickerForEditor({ editor }));
  await expect.element(search()).toHaveFocus();
}

test('the open event mounts the picker anchored at the caret', async () => {
  const { editor } = mountEditor();
  renderWithI18n(<EmojiInsertPopover />);
  expect(anchor().query()).toBeNull();
  const caret = editor.view.coordsAtPos(editor.state.selection.from);

  await openPicker(editor);

  const rect = anchor().element().getBoundingClientRect();
  expect(rect.left).toBeCloseTo(caret.left, 0);
  expect(rect.top).toBeCloseTo(caret.top, 0);
  expect(rect.height).toBeCloseTo(caret.bottom - caret.top, 0);
});

test('insertEmojiAtCaret lands the emoji as plain text at the caret', () => {
  const { editor } = mountEditor();

  insertEmojiAtCaret(editor, '🎉');

  expect(editor.state.doc.textContent).toBe('before🎉 after');
});

test('the open event with a destroyed editor mounts nothing', () => {
  const { editor, container } = mountEditor();
  renderWithI18n(<EmojiInsertPopover />);
  editor.destroy();
  container.remove();

  act(() => openEmojiPickerForEditor({ editor }));

  expect(anchor().query()).toBeNull();
});

test('dismissing after the editor was destroyed closes without throwing', async () => {
  const { editor, container } = mountEditor();
  renderWithI18n(<EmojiInsertPopover />);
  await openPicker(editor);

  editor.destroy();
  container.remove();
  await userEvent.keyboard('{Escape}');

  await expect.element(anchor()).not.toBeInTheDocument();
});

test('dismissing the popover unmounts it and refocuses the editor', async () => {
  const { editor } = mountEditor();
  renderWithI18n(<EmojiInsertPopover />);
  await openPicker(editor);

  await userEvent.keyboard('{Escape}');

  await expect.element(anchor()).not.toBeInTheDocument();
  await expect.element(page.elementLocator(editor.view.dom)).toHaveFocus();
});

test('a click outside closes the picker without moving focus back to the editor', async () => {
  const { editor } = mountEditor();
  renderWithI18n(
    <>
      <button type="button">Elsewhere</button>
      <EmojiInsertPopover />
    </>,
  );
  await openPicker(editor);

  const elsewhere = page.getByRole('button', { name: 'Elsewhere' });
  await elsewhere.click();

  await expect.element(anchor()).not.toBeInTheDocument();
  expect(document.activeElement).toBe(elsewhere.element());
  expect(editor.isFocused).toBe(false);
});

test('moving to another document closes the picker without focusing the editor it was opened from', async () => {
  const { editor } = mountEditor();
  const view = renderWithI18n(<EmojiInsertPopover />);
  await openPicker(editor);

  documentContext.activeDocName = 'notes/tomorrow';
  view.rerender(<EmojiInsertPopover />);

  expect(screen.queryByTestId('emoji-picker-anchor')).toBeNull();
  expect(editor.isFocused).toBe(false);
});
