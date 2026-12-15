import { deepActiveElement } from '@/lib/focus-return';
import { isOverlayLayerOpen } from '@/lib/overlay-layers';

const INTERACTIVE_FOCUS_SELECTOR =
  'button, a[href], input, textarea, select, [contenteditable="true"], [role="button"], [role="menuitem"]';

function isFocusedControl(active: Element | null): boolean {
  return active !== null && active !== document.body && active.matches(INTERACTIVE_FOCUS_SELECTOR);
}

export function focusIsOnAControl(): boolean {
  return typeof document !== 'undefined' && isFocusedControl(document.activeElement);
}

export function gameMayHandleKey(options: { allowWhileFocused?: boolean } = {}): boolean {
  if (isOverlayLayerOpen()) return false;
  if (options.allowWhileFocused) return true;
  return !focusIsOnAControl() && !isFocusedControl(deepActiveElement());
}
