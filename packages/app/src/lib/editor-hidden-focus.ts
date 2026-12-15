const EDITOR_BUTTON = '[data-header-pane-button="editor"]';

export function focusAwayFromHiddenEditor(): void {
  document.querySelector<HTMLElement>(EDITOR_BUTTON)?.focus();
}

export function focusIsOnEditorButton(): boolean {
  return document.activeElement?.closest(EDITOR_BUTTON) != null;
}

export function focusWaitsForEditor(): boolean {
  const active = document.activeElement;
  if (active == null || active === document.body) return true;
  return focusIsOnEditorButton();
}
