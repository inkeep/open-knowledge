import type { Editor } from '@tiptap/core';

export function dispatchPaste(
  editor: Editor,
  data: Readonly<Record<string, string>>,
  files: readonly File[],
): void {
  const clipboardData = new DataTransfer();
  for (const [type, value] of Object.entries(data)) clipboardData.setData(type, value);
  for (const file of files) clipboardData.items.add(file);
  editor.view.dom.dispatchEvent(
    new ClipboardEvent('paste', { clipboardData, bubbles: true, cancelable: true }),
  );
}
