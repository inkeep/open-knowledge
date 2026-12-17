import { Editor } from '@tiptap/core';
import StarterKit from '@tiptap/starter-kit';
import { afterEach, describe, expect, test } from 'vitest';
import { userEvent } from 'vitest/browser';
import { registerEditor, unregisterEditor } from './active-editor';
import {
  beginDomOwnedRenameFocus,
  cancelRenameFocusIntent,
  claimRenameFocus,
  clearRenameFocusIdentity,
  publishRenameFocusIdentity,
} from './rename-focus-intent';

const editors: Array<{ documentPath: string; editor: Editor }> = [];

function mountEditor(documentPath: string, content: string, editable = true): Editor {
  const element = document.createElement('div');
  document.body.append(element);
  const editor = new Editor({ element, extensions: [StarterKit], content, editable });
  registerEditor(documentPath, editor);
  editors.push({ documentPath, editor });
  return editor;
}

function focusAtEnd(editor: Editor): void {
  editor.commands.setTextSelection(editor.state.doc.content.size - 1);
  editor.view.focus();
}

function destroyEditor(documentPath: string): void {
  const index = editors.findIndex((entry) => entry.documentPath === documentPath);
  const entry = editors[index];
  if (!entry) return;
  editors.splice(index, 1);
  unregisterEditor(documentPath, entry.editor);
  entry.editor.view.dom.parentElement?.remove();
  entry.editor.destroy();
}

afterEach(() => {
  clearRenameFocusIdentity();
  cancelRenameFocusIntent();
  while (editors[0]) destroyEditor(editors[0].documentPath);
  document.body.replaceChildren();
});

describe('keys typed while a visual-editor document swaps to its renamed document', () => {
  test('replay into the renamed visual editor through its own text input and keymap', async () => {
    const source = mountEditor('old', '<p>old</p>');
    publishRenameFocusIdentity({ documentPath: 'old', mode: 'wysiwyg' });
    focusAtEnd(source);
    expect(source.view.dom.contains(document.activeElement)).toBe(true);

    beginDomOwnedRenameFocus('old', 'new');
    await userEvent.keyboard('ab{Enter}c');
    destroyEditor('old');
    await userEvent.keyboard('d');

    const destination = mountEditor('new', '<p>new</p>');
    destination.commands.setTextSelection(destination.state.doc.content.size - 1);
    publishRenameFocusIdentity({ documentPath: 'new', mode: 'wysiwyg' });
    claimRenameFocus('new', 'wysiwyg', true, {}, destination.view.dom, true, () =>
      destination.view.focus(),
    );
    await userEvent.keyboard('e');

    expect(destination.getHTML()).toBe('<p>newab</p><p>cde</p>');
  });

  test.each([
    { typed: 'ab{Backspace}{ArrowLeft}c', html: '<p>newca</p>' },
    { typed: 'xy{ArrowLeft}{ArrowLeft}{Delete}', html: '<p>newy</p>' },
    { typed: 'ab{Home}c', html: '<p>cnewab</p>' },
    { typed: 'ab{Shift>}{ArrowLeft}{ArrowLeft}{/Shift}c', html: '<p>newc</p>' },
  ])(
    'held delete and caret keys $typed take effect mid-text in the renamed visual editor',
    async ({ typed, html }) => {
      const source = mountEditor('old', '<p>old</p>');
      publishRenameFocusIdentity({ documentPath: 'old', mode: 'wysiwyg' });
      focusAtEnd(source);

      beginDomOwnedRenameFocus('old', 'new');
      await userEvent.keyboard(typed);
      destroyEditor('old');

      const destination = mountEditor('new', '<p>new</p>');
      destination.commands.setTextSelection(destination.state.doc.content.size - 1);
      publishRenameFocusIdentity({ documentPath: 'new', mode: 'wysiwyg' });
      claimRenameFocus('new', 'wysiwyg', true, {}, destination.view.dom, true, () =>
        destination.view.focus(),
      );

      expect(destination.getHTML()).toBe(html);
    },
  );

  test.each([
    {
      label:
        'an Alt chord, whose edit depends on the platform, is left to the page instead of held',
      content: '<p>new</p>',
      caret: 'end',
      typed: 'ab{Alt>}{Backspace}{/Alt}c',
      text: 'newabc',
    },
    {
      label: 'ArrowLeft in right-to-left text moves the caret leftward on screen',
      content: '<p>אבג</p>',
      caret: 1,
      typed: '{ArrowLeft}c',
      text: 'אcבג',
    },
    {
      label: 'Backspace deletes a whole emoji with its skin tone',
      content: '<p>new👍🏽</p>',
      caret: 'end',
      typed: '{Backspace}c',
      text: 'newc',
    },
    {
      label: 'ArrowLeft steps over a whole flag',
      content: '<p>new🇫🇷</p>',
      caret: 'end',
      typed: '{ArrowLeft}c',
      text: 'newc🇫🇷',
    },
  ] as const)('$label', async ({ content, caret, typed, text }) => {
    const source = mountEditor('old', '<p>old</p>');
    publishRenameFocusIdentity({ documentPath: 'old', mode: 'wysiwyg' });
    focusAtEnd(source);

    beginDomOwnedRenameFocus('old', 'new');
    await userEvent.keyboard(typed);
    destroyEditor('old');

    const destination = mountEditor('new', content);
    destination.commands.setTextSelection(
      caret === 'end' ? destination.state.doc.content.size - 1 : caret,
    );
    publishRenameFocusIdentity({ documentPath: 'new', mode: 'wysiwyg' });
    claimRenameFocus('new', 'wysiwyg', true, {}, destination.view.dom, true, () =>
      destination.view.focus(),
    );

    expect(destination.state.doc.textContent).toBe(text);
  });

  test.each([
    { content: '<p>first</p><p>new</p>', caret: 'end', typed: 'ab{ArrowUp}c', moved: 0, kept: 1 },
    { content: '<p>new</p><p>last</p>', caret: 4, typed: 'ab{ArrowDown}c', moved: 1, kept: 0 },
  ] as const)(
    'a held $typed moves the caret to the other line of the renamed visual editor',
    async ({ content, caret, typed, moved, kept }) => {
      const source = mountEditor('old', '<p>old</p>');
      publishRenameFocusIdentity({ documentPath: 'old', mode: 'wysiwyg' });
      focusAtEnd(source);

      beginDomOwnedRenameFocus('old', 'new');
      await userEvent.keyboard(typed);
      destroyEditor('old');

      const destination = mountEditor('new', content);
      destination.commands.setTextSelection(
        caret === 'end' ? destination.state.doc.content.size - 1 : caret,
      );
      publishRenameFocusIdentity({ documentPath: 'new', mode: 'wysiwyg' });
      claimRenameFocus('new', 'wysiwyg', true, {}, destination.view.dom, true, () =>
        destination.view.focus(),
      );

      const original = new Editor({ extensions: [StarterKit], content });
      const movedTo = destination.state.doc.child(moved).textContent;
      expect(movedTo).toContain('c');
      expect(movedTo.replace('c', '')).toBe(original.state.doc.child(moved).textContent);
      expect(destination.state.doc.child(kept).textContent).toBe(
        `${original.state.doc.child(kept).textContent}ab`,
      );
      original.destroy();
    },
  );

  test('keys held for a swap the member abandons land in the renamed editor once it mounts', async () => {
    const source = mountEditor('old', '<p>old</p>');
    publishRenameFocusIdentity({ documentPath: 'old', mode: 'wysiwyg' });
    focusAtEnd(source);

    beginDomOwnedRenameFocus('old', 'new');
    destroyEditor('old');
    await userEvent.keyboard('xy');
    const outside = document.createElement('input');
    document.body.append(outside);
    outside.focus();

    const destination = mountEditor('new', '<p>new</p>');
    destination.commands.setTextSelection(destination.state.doc.content.size - 1);
    claimRenameFocus('new', 'wysiwyg', false, {}, destination.view.dom, true, () =>
      destination.view.focus(),
    );

    expect(destination.getHTML()).toBe('<p>newxy</p>');
    expect(document.activeElement).toBe(outside);
  });

  test('keys held for a swap into a read-only document are not written into it', async () => {
    const source = mountEditor('old', '<p>old</p>');
    publishRenameFocusIdentity({ documentPath: 'old', mode: 'wysiwyg' });
    focusAtEnd(source);

    beginDomOwnedRenameFocus('old', 'new');
    await userEvent.keyboard('xy');
    destroyEditor('old');

    const destination = mountEditor('new', '<p>new</p>', false);
    publishRenameFocusIdentity({ documentPath: 'new', mode: 'wysiwyg' });
    claimRenameFocus('new', 'wysiwyg', true, {}, destination.view.dom, true, () =>
      destination.view.focus(),
    );

    expect(destination.getHTML()).toBe('<p>new</p>');
  });
});
