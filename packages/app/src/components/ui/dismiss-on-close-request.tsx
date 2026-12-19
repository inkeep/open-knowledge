import { useEffect, useEffectEvent, useLayoutEffect, useRef } from 'react';
import { useCoarsePointer } from '@/hooks/use-coarse-pointer';
import { deepActiveElement } from '@/lib/focus-return';
import { isOverlayLayerOpen } from '@/lib/overlay-layers';

type CloseWatcherHandle = EventTarget & { destroy(): void };
type CloseWatcherConstructor = new () => CloseWatcherHandle;

// precedent #project-scope-as-one-unit app-wide: the portal roots of the modals open in this window, which share its one close watcher
const openModals = new Set<Element>();

type CloseLayer = 'settings' | 'pane';

// precedent #project-scope-as-one-unit app-wide: this window's requested settings and covered pane, registered only while active
const closeLayers = new Map<CloseLayer, () => void>();

// precedent #project-scope-as-one-unit app-wide: the window dispatches a close request to at most one layer
let watcher: CloseWatcherHandle | null = null;

// precedent #project-scope-as-one-unit app-wide: waits for a change in the window's modal portals after a close request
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
    if (isOverlayLayerOpen() || closeLayers.size > 0) watchCloseRequests();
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

function watchCloseRequests(modalOpen = openModals.size > 0 && isOverlayLayerOpen()): void {
  stopWaitingForModalChange();
  const { CloseWatcher } = globalThis as { CloseWatcher?: CloseWatcherConstructor };
  if (!modalOpen && closeLayers.size === 0) {
    watcher?.destroy();
    watcher = null;
    if (openModals.size > 0) waitForModalChange();
    return;
  }
  if (!CloseWatcher || watcher !== null) return;
  const armed = new CloseWatcher();
  watcher = armed;
  armed.addEventListener('close', () => {
    watcher = null;
    if (isOverlayLayerOpen()) {
      if (openModals.size > 0) waitForModalChange();
      pressEscape();
      if (openModals.size === 0) watchCloseRequests();
      return;
    }
    const settings = closeLayers.get('settings');
    if (settings) {
      closeLayers.delete('settings');
      watchCloseRequests();
      settings();
      return;
    }
    closeLayers.get('pane')?.();
  });
}

export function useDismissOnCloseRequest(
  layer: CloseLayer,
  active: boolean,
  dismiss: () => void,
): void {
  const coarse = useCoarsePointer();
  const onDismiss = useEffectEvent(dismiss);
  useLayoutEffect(() => {
    if (!active || !coarse) return;
    const close = () => onDismiss();
    closeLayers.set(layer, close);
    if (modalChange === null || !isOverlayLayerOpen()) watchCloseRequests();
    return () => {
      if (closeLayers.get(layer) !== close) return;
      closeLayers.delete(layer);
      if (modalChange === null) watchCloseRequests();
    };
  }, [layer, active, coarse]);
}

export function DismissOnCloseRequest() {
  const marker = useRef<HTMLSpanElement>(null);
  useEffect(() => {
    const root = marker.current?.parentElement;
    if (!root) return;
    openModals.add(root);
    watchCloseRequests(true);
    return () => {
      openModals.delete(root);
      watchCloseRequests();
    };
  }, []);
  return <span ref={marker} hidden />;
}
