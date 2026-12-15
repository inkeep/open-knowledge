import type { KeyboardEvent } from 'react';
import { isImeCompositionKey } from '@/lib/ime-composition';

const NATIVE_ENTER_CONTROLS = 'button, a[href]';

export function activateFocusedControlOnEnter(event: KeyboardEvent<HTMLDivElement>): void {
  if (event.key !== 'Enter' || event.defaultPrevented || isImeCompositionKey(event)) return;
  const control = event.target;
  if (!(control instanceof HTMLElement) || !control.matches(NATIVE_ENTER_CONTROLS)) return;
  if (control.closest('[cmdk-item]') !== null) return;
  event.preventDefault();
  control.click();
}

export function keepCaretKeysInInput(event: KeyboardEvent<HTMLInputElement>): void {
  if (event.key === 'Home' || event.key === 'End') event.stopPropagation();
}

export function backspaceAtInputStart(event: KeyboardEvent<HTMLInputElement>): boolean {
  if (event.key !== 'Backspace' || isImeCompositionKey(event)) return false;
  const { selectionStart, selectionEnd } = event.currentTarget;
  return selectionStart === 0 && selectionEnd === 0;
}
