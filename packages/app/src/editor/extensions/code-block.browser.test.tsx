import { act } from '@testing-library/react';
import { Editor } from '@tiptap/core';
import { expect, onTestFinished, test } from 'vitest';
import { cdp } from 'vitest/browser';
import { renderWithPersonalSettings } from '@/test-utils/personal-settings.test-helper';
import { EditorContent } from '../EditorContent';
import { sharedExtensions } from './shared';

async function layoutCount() {
  const { metrics } = await cdp().send('Performance.getMetrics');
  const layouts = metrics.find((metric) => metric.name === 'LayoutCount');
  if (!layouts) throw new Error('Chromium did not report LayoutCount');
  return layouts.value;
}

function mountEditor() {
  const editor = new Editor({ extensions: sharedExtensions });
  onTestFinished(() => editor.destroy());
  const view = renderWithPersonalSettings(<EditorContent editor={editor} />);
  onTestFinished(() => view.unmount());
  return editor;
}

test('mounts code blocks without a layout per block when the selection is empty', async () => {
  const editor = mountEditor();
  document.getSelection()?.removeAllRanges();
  expect(document.getSelection()?.rangeCount).toBe(0);

  const lines = Array.from({ length: 32 }, (_, i) => `const n = ${i}`);
  await cdp().send('Performance.enable');
  onTestFinished(async () => {
    await cdp().send('Performance.disable');
  });
  const before = await layoutCount();
  await act(async () => {
    editor.commands.setContent({
      type: 'doc',
      content: lines.map((text) => ({
        type: 'codeBlock',
        content: [{ type: 'text', text }],
      })),
    });
  });
  expect(editor.view.dom.getBoundingClientRect().height).toBeGreaterThan(0);
  const layouts = (await layoutCount()) - before;

  expect(Array.from(editor.view.dom.querySelectorAll('pre code'), (el) => el.textContent)).toEqual(
    lines,
  );
  expect(layouts).toBeGreaterThan(0);
  expect(layouts).toBeLessThan(lines.length);
});

test('keeps a text selection inside a code block as its content mounts', async () => {
  const editor = mountEditor();
  editor.view.focus();
  await act(async () => {
    editor.commands.setContent({
      type: 'doc',
      content: [
        { type: 'paragraph' },
        { type: 'codeBlock', content: [{ type: 'text', text: 'beta' }] },
      ],
    });
    editor.commands.setTextSelection({ from: 3, to: 7 });
  });

  expect(editor.view.dom.querySelector('pre code')?.textContent).toBe('beta');
  expect(document.getSelection()?.toString()).toBe('beta');
});
