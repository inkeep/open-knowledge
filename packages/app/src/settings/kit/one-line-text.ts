import type { KeyboardEvent } from 'react';
import { isImeCompositionKey } from '@/lib/ime-composition';

const LINE_BREAK = /[\r\n]/;
const LINE_BREAKS = /\r\n?|\n/;

export function foldLineBreaks(text: string): string {
  if (!LINE_BREAK.test(text)) return text;
  const lines = text.split(LINE_BREAKS);
  const last = lines.length - 1;
  return lines
    .map((line, index) => {
      const start = index === 0 ? line : line.trimStart();
      return index === last ? start : start.trimEnd();
    })
    .filter((line, index) => line !== '' || index === 0 || index === last)
    .join(' ');
}

function insertedText(event: InputEvent): string | null {
  if (event.isComposing) return null;
  if (event.inputType === 'insertText' || event.inputType === 'insertFromPaste') return event.data;
  return null;
}

export function keepOnOneLine(field: HTMLTextAreaElement): () => void {
  const onBeforeInput = (event: InputEvent) => {
    const text = insertedText(event);
    if (text === null || !LINE_BREAK.test(text)) return;
    event.preventDefault();
    // oxlint-disable-next-line typescript/no-deprecated -- execCommand is the only way to edit a text field that keeps the browser's undo history
    field.ownerDocument.execCommand('insertText', false, foldLineBreaks(text));
  };
  field.addEventListener('beforeinput', onBeforeInput);
  return () => field.removeEventListener('beforeinput', onBeforeInput);
}

export function submitOnEnter(event: KeyboardEvent<HTMLElement>) {
  if (event.key !== 'Enter' || isImeCompositionKey(event)) return;
  event.preventDefault();
  event.currentTarget.closest('form')?.requestSubmit();
}
