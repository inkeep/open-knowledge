const EDITOR_FOCUS_TARGETS = ['[contenteditable="true"]', '.cm-content'] as const;

export function focusEditorWithin(scope: HTMLElement | null): boolean {
  if (scope === null) return false;
  for (const selector of EDITOR_FOCUS_TARGETS) {
    for (const target of scope.querySelectorAll<HTMLElement>(selector)) {
      target.focus();
      if (document.activeElement === target) return true;
    }
  }
  const region = scope.closest<HTMLElement>('[data-editor-region]');
  if (region === null) return false;
  region.focus();
  return document.activeElement === region;
}
