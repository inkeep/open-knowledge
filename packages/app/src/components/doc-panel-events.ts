import type { PanelTab } from './DocPanel';

const DOC_PANEL_TAB_EVENT = 'openknowledge:doc-panel-tab';
let pendingRequestedTab: PanelTab | null = null;

type DocPanelTabEventTarget = Pick<Window, 'dispatchEvent'> | EventTarget;

interface DocPanelTabDetail {
  readonly tab: PanelTab;
}

function defaultTarget(): EventTarget {
  return typeof window === 'undefined' ? new EventTarget() : window;
}

export function consumePendingDocPanelTabRequest(): PanelTab | null {
  const next = pendingRequestedTab;
  pendingRequestedTab = null;
  return next;
}

export function requestDocPanelTab(
  tab: PanelTab,
  target: DocPanelTabEventTarget = defaultTarget(),
): void {
  if (typeof window === 'undefined' || target === window) pendingRequestedTab = tab;
  target.dispatchEvent(
    new CustomEvent<DocPanelTabDetail>(DOC_PANEL_TAB_EVENT, { detail: { tab } }),
  );
}

export function subscribeToDocPanelTabRequests(
  onRequest: (tab: PanelTab) => void,
  target: Pick<Window, 'addEventListener' | 'removeEventListener'> | EventTarget = defaultTarget(),
): () => void {
  const listener = (event: Event) => {
    const detail =
      event instanceof CustomEvent ? (event as CustomEvent<DocPanelTabDetail>).detail : undefined;
    if (detail?.tab) onRequest(detail.tab);
  };
  target.addEventListener(DOC_PANEL_TAB_EVENT, listener as EventListener);
  return () => target.removeEventListener(DOC_PANEL_TAB_EVENT, listener as EventListener);
}
