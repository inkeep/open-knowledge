import { type RefObject, useEffect } from 'react';

export function useFocusKeptAfterRemoval(
  scope: RefObject<HTMLElement | null>,
  target: RefObject<HTMLElement | null> = scope,
): void {
  useEffect(() => {
    const root = scope.current;
    if (root === null) return;
    let held: Element | null = null;
    const hold = (event: FocusEvent) => {
      held = event.target instanceof Element ? event.target : null;
    };
    const release = (event: FocusEvent) => {
      const left = event.target;
      queueMicrotask(() => {
        if (held !== null && held === left && held.isConnected) held = null;
      });
    };
    const observer = new MutationObserver(() => {
      if (held === null || held.isConnected) return;
      held = null;
      const active = document.activeElement;
      if (active === null || active === document.body) (target.current ?? root).focus();
    });
    root.addEventListener('focusin', hold);
    root.addEventListener('focusout', release);
    observer.observe(root, { childList: true, subtree: true });
    return () => {
      observer.disconnect();
      root.removeEventListener('focusin', hold);
      root.removeEventListener('focusout', release);
    };
  }, [scope, target]);
}
