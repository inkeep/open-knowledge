import { type RefObject, useRef } from 'react';

const ITEM_IDENTITY_ATTRIBUTE = 'data-item-path';

export function deepActiveElement(): HTMLElement | null {
  if (typeof document === 'undefined') return null;
  let active = document.activeElement;
  while (active instanceof HTMLElement) {
    const nested = active.shadowRoot?.activeElement;
    if (!(nested instanceof HTMLElement)) break;
    active = nested;
  }
  return active instanceof HTMLElement ? active : null;
}

export function containsComposed(host: Node, node: EventTarget | null | undefined): boolean {
  for (let current = node instanceof Node ? node : null; current !== null; ) {
    if (host.contains(current)) return true;
    const root = current.getRootNode();
    current = root instanceof ShadowRoot ? root.host : null;
  }
  return false;
}

function itemShowing(
  root: Node,
  identity: string,
  role: string | null,
  remembered: HTMLElement,
): HTMLElement | null {
  if (remembered.isConnected && remembered.getAttribute(ITEM_IDENTITY_ATTRIBUTE) === identity) {
    return remembered;
  }
  if (!(root instanceof Document || root instanceof ShadowRoot) || !root.isConnected) return null;
  for (const candidate of root.querySelectorAll<HTMLElement>(`[${ITEM_IDENTITY_ATTRIBUTE}]`)) {
    if (
      candidate.getAttribute(ITEM_IDENTITY_ATTRIBUTE) === identity &&
      candidate.getAttribute('role') === role
    ) {
      return candidate;
    }
  }
  return null;
}

export function captureFocusReturn(): (() => void) | null {
  const remembered = deepActiveElement();
  if (remembered === null || remembered === document.body) return null;
  const identity = remembered.getAttribute(ITEM_IDENTITY_ATTRIBUTE);
  const role = remembered.getAttribute('role');
  const root = remembered.getRootNode();
  return () => {
    const target = identity === null ? remembered : itemShowing(root, identity, role, remembered);
    if (target?.isConnected) target.focus();
  };
}

function restoreFocusIfDropped(restore: (() => void) | null): void {
  queueMicrotask(() => {
    const focused = deepActiveElement();
    if (focused === null || focused === document.body) restore?.();
  });
}

export interface DialogFocusReturn {
  remember(): void;
  restore(): false;
}

export function useDialogFocusReturn(
  open: boolean | undefined,
  popup: RefObject<HTMLElement | null>,
): DialogFocusReturn {
  const target = useRef<(() => void) | null>(null);
  return {
    remember: () => {
      if (popup.current !== null && containsComposed(popup.current, deepActiveElement())) return;
      target.current = captureFocusReturn();
    },
    restore: () => {
      if (open === true) return false;
      restoreFocusIfDropped(target.current);
      target.current = null;
      return false;
    },
  };
}
