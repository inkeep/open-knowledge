import { useEffect, useRef } from 'react';
import { deepActiveElement } from '@/lib/focus-return';
import { isOverlayLayerOpen } from '@/lib/overlay-layers';

type CloseWatcherHandle = EventTarget & { destroy(): void };
type CloseWatcherConstructor = new () => CloseWatcherHandle;

// precedent #project-scope-as-one-unit app-wide: the portal roots of the modals open in this window, which share its one close watcher
const openModals = new Set<Element>();

// precedent #project-scope-as-one-unit app-wide: the window's one close watcher, so a back gesture presses Escape once
let watcher: CloseWatcherHandle | null = null;

// precedent #project-scope-as-one-unit app-wide: after a back gesture, waits for an open modal to change before arming again
let modalChange: MutationObserver | null = null;

function pressEscape(): void {
  (deepActiveElement() ?? document.body).dispatchEvent(
    new KeyboardEvent('keydown', {
      key: 'Escape',
      code: 'Escape',
      bubbles: true,
      cancelable: true,
      composed: true,
    }),
  );
}

function stopWaitingForModalChange(): void {
  modalChange?.disconnect();
  modalChange = null;
}

function waitForModalChange(): void {
  modalChange = new MutationObserver(() => {
    if (isOverlayLayerOpen()) watchCloseRequests();
  });
  for (const root of openModals) {
    modalChange.observe(root, {
      attributes: true,
      characterData: true,
      childList: true,
      subtree: true,
    });
  }
}

function watchCloseRequests(): void {
  stopWaitingForModalChange();
  const { CloseWatcher } = globalThis as { CloseWatcher?: CloseWatcherConstructor };
  if (!CloseWatcher || watcher !== null || openModals.size === 0) return;
  const armed = new CloseWatcher();
  watcher = armed;
  armed.addEventListener('close', () => {
    watcher = null;
    waitForModalChange();
    pressEscape();
  });
}

export function DismissOnCloseRequest() {
  const marker = useRef<HTMLSpanElement>(null);
  useEffect(() => {
    const root = marker.current?.parentElement;
    if (!root) return;
    openModals.add(root);
    watchCloseRequests();
    return () => {
      openModals.delete(root);
      if (openModals.size > 0) {
        watchCloseRequests();
        return;
      }
      stopWaitingForModalChange();
      watcher?.destroy();
      watcher = null;
    };
  }, []);
  return <span ref={marker} hidden />;
}
