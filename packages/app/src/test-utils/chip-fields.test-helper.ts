import { within } from '@testing-library/react';

function entryLabels(field: HTMLElement): HTMLElement[] {
  const list = field.closest<HTMLElement>('[data-slot="tag-pill-input"]');
  if (list === null) throw new Error('the field is not part of a tag pill input');
  return within(list).queryAllByRole('button', { name: /^Edit / });
}

export function tagPillEntries(field: HTMLElement): (string | null)[] {
  return entryLabels(field).map((label) => label.textContent);
}

export function flaggedTagPillEntries(field: HTMLElement): (string | null)[] {
  return entryLabels(field)
    .filter((label) => label.closest('[data-tag-problem="true"]') !== null)
    .map((label) => label.textContent);
}

export function pasteText(field: HTMLElement, text: string): boolean {
  const data = new DataTransfer();
  data.setData('text/plain', text);
  return field.dispatchEvent(
    new ClipboardEvent('paste', { clipboardData: data, bubbles: true, cancelable: true }),
  );
}
