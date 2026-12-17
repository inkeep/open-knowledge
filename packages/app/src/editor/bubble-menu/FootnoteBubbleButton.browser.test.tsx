import { sharedExtensions } from '@inkeep/openknowledge-core/extensions/shared';
import { Editor, type JSONContent } from '@tiptap/core';
import StarterKit from '@tiptap/starter-kit';
import { describe, expect, onTestFinished, test } from 'vitest';
import { page } from 'vitest/browser';
import { TooltipProvider } from '@/components/ui/tooltip';
import { renderWithI18n } from '../../../tests/foundation/render-with-i18n.test-helper';
import { FootnoteBubbleButton } from './FootnoteBubbleButton';

function renderButton({ withFootnotes = true, from = 1, to = 6, withReference = false } = {}) {
  const firstParagraph: JSONContent[] = [{ type: 'text', text: 'First' }];
  if (withReference) {
    firstParagraph.push({ type: 'footnoteReference', attrs: { identifier: '1', label: '1' } });
  }
  const editor = new Editor({
    extensions: withFootnotes ? sharedExtensions : [StarterKit],
    content: {
      type: 'doc',
      content: [
        { type: 'paragraph', content: firstParagraph },
        { type: 'paragraph', content: [{ type: 'text', text: 'Second' }] },
      ],
    },
  });
  onTestFinished(() => editor.destroy());
  expect(editor.commands.setTextSelection({ from, to })).toBe(true);

  renderWithI18n(
    <TooltipProvider>
      <FootnoteBubbleButton editor={editor} />
    </TooltipProvider>,
  );
  return page.getByRole('button', { name: 'Convert selection to footnote' });
}

describe('FootnoteBubbleButton — disabled gating', () => {
  test('disabled when schema lacks footnoteReference / footnoteDefinition', async () => {
    await expect.element(renderButton({ withFootnotes: false })).toBeDisabled();
  });

  test('disabled when selection is empty', async () => {
    await expect.element(renderButton({ to: 1 })).toBeDisabled();
  });

  test('disabled when selection spans an existing footnoteReference atom', async () => {
    await expect.element(renderButton({ to: 7, withReference: true })).toBeDisabled();
  });

  test('disabled when selection crosses textblock boundaries', async () => {
    await expect.element(renderButton({ to: 10 })).toBeDisabled();
  });

  test('enabled when schema present + non-empty single-block selection without refs', async () => {
    await expect.element(renderButton()).toBeEnabled();
  });
});
