import { sharedExtensions } from '@inkeep/openknowledge-core/extensions/shared';
import { MarkdownManager } from '@inkeep/openknowledge-core/markdown';
import { Editor } from '@tiptap/core';
import { EditorContent } from '@tiptap/react';
import { expect, onTestFinished, test, vi } from 'vitest';
import { userEvent } from 'vitest/browser';
import { renderWithI18n } from '../../../tests/foundation/render-with-i18n.test-helper';
import { JsxComponent } from './jsx-component';

const SOURCE = '<Callout>\n\nInside the callout\n\n</Callout>\n';
const manager = new MarkdownManager({ extensions: sharedExtensions });

function mountEditor(): Editor {
  const extensions = sharedExtensions.map((extension) =>
    extension.name === 'jsxComponent' ? JsxComponent : extension,
  );
  const editor = new Editor({
    extensions,
    content: manager.parse(SOURCE),
  });
  renderWithI18n(<EditorContent editor={editor} />);
  onTestFinished(() => editor.destroy());
  return editor;
}

function textPosition(editor: Editor, text: string): number {
  let found = -1;
  editor.state.doc.descendants((node, pos) => {
    if (found !== -1) return false;
    if (node.isText && node.text?.includes(text)) {
      found = pos + node.text.indexOf(text) + text.length;
    }
    return true;
  });
  if (found === -1) throw new Error(`no text "${text}" in the document`);
  return found;
}

async function calloutParagraph(): Promise<HTMLElement> {
  return vi.waitFor(() => {
    const paragraph = document.querySelector('[data-component-name="Callout"] p');
    if (!(paragraph instanceof HTMLElement)) throw new Error('the callout has not rendered');
    return paragraph;
  });
}

test('clicking a Callout keeps the model caret for the first key while focus sync is held', async () => {
  const editor = mountEditor();
  const position = textPosition(editor, 'Inside the callout');
  editor.commands.setTextSelection(position);
  expect(editor.state.selection.empty).toBe(true);
  expect(editor.state.selection.head).toBe(position);
  expect(editor.view.hasFocus()).toBe(false);

  let focusSyncHeld = false;
  const holdFocusSync = () => {
    if (focusSyncHeld) return;
    vi.useFakeTimers({ toFake: ['setTimeout'] });
    focusSyncHeld = true;
  };
  document.addEventListener('focus', holdFocusSync, true);
  onTestFinished(() => {
    document.removeEventListener('focus', holdFocusSync, true);
    vi.useRealTimers();
  });

  const paragraph = await calloutParagraph();
  await userEvent.click(paragraph);

  expect(focusSyncHeld).toBe(true);
  expect(vi.getTimerCount()).toBeGreaterThan(0);
  const nativeSelection = document.getSelection();
  expect(nativeSelection?.rangeCount).toBe(1);
  expect(nativeSelection?.anchorNode).not.toBeNull();
  expect(paragraph.contains(nativeSelection?.anchorNode ?? null)).toBe(true);

  await userEvent.keyboard('!');
  expect(editor.getText()).toContain('Inside the callout!');
});
