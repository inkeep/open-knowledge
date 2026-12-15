import type { BaseUIEvent } from '@base-ui/react/types';
import type { ClipboardEvent, KeyboardEvent } from 'react';
import { hasEmailListSeparator } from '@/lib/email-list';
import { isImeCompositionKey } from '@/lib/ime-composition';
import { insertAtSelection } from '@/lib/insert-at-selection';

export function handleChipsInputKey(
  event: BaseUIEvent<KeyboardEvent<HTMLInputElement>>,
  query: string,
  commitTyped: ((text: string) => boolean) | undefined,
  enter: () => void,
): void {
  if (isImeCompositionKey(event)) return;
  if (event.key === 'Escape' && event.currentTarget.getAttribute('aria-expanded') === 'false') {
    event.preventBaseUIHandler();
    return;
  }
  if (event.key === 'Enter') {
    event.preventDefault();
    enter();
    return;
  }
  if ((event.key === ',' || event.key === ';') && commitTyped?.(query)) event.preventDefault();
}

export function handleChipsInputPaste(
  event: ClipboardEvent<HTMLInputElement>,
  query: string,
  commitTyped: ((text: string) => boolean) | undefined,
): void {
  const pasted = event.clipboardData.getData('text');
  if (!hasEmailListSeparator(pasted)) return;
  if (commitTyped?.(insertAtSelection(event.currentTarget, query, pasted))) event.preventDefault();
}
