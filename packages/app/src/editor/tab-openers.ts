import type { EditorPaneId, EditorPaneState, EditorWorkspaceState } from './editor-panes';

export interface TabOpener {
  tabId: string;
  openerTabId: string;
}

function activeTabOf(pane: EditorPaneState): string | null {
  return pane.activeTabId ?? pane.activeNewTabId;
}

function paneHasTab(pane: EditorPaneState, tabId: string): boolean {
  return pane.openTabs.includes(tabId) || pane.newTabIds.includes(tabId);
}

function nextTabOpener(
  previous: EditorPaneState | undefined,
  next: EditorPaneState,
  opener: TabOpener | undefined,
): TabOpener | undefined {
  if (previous === undefined) return undefined;
  const previousActive = activeTabOf(previous);
  const nextActive = activeTabOf(next);
  if (previousActive === null || nextActive === null) return undefined;
  if (nextActive === previousActive) return opener;
  if (paneHasTab(previous, nextActive)) return undefined;
  if (paneHasTab(next, previousActive)) return { tabId: nextActive, openerTabId: previousActive };
  return opener?.tabId === previousActive
    ? { tabId: nextActive, openerTabId: opener.openerTabId }
    : undefined;
}

export function remapTabOpeners(
  openers: ReadonlyMap<EditorPaneId, TabOpener>,
  remap: (tabId: string) => string | null,
): Map<EditorPaneId, TabOpener> {
  const remapped = new Map<EditorPaneId, TabOpener>();
  for (const [paneId, opener] of openers) {
    const openerTabId = remap(opener.openerTabId);
    if (openerTabId !== null) remapped.set(paneId, { ...opener, openerTabId });
  }
  return remapped;
}

export function trackTabOpeners(
  previous: EditorWorkspaceState,
  next: EditorWorkspaceState,
  openers: ReadonlyMap<EditorPaneId, TabOpener>,
): Map<EditorPaneId, TabOpener> {
  const tracked = new Map<EditorPaneId, TabOpener>();
  for (const pane of next.panes) {
    const previousPane = previous.panes.find((candidate) => candidate.id === pane.id);
    const opener = nextTabOpener(previousPane, pane, openers.get(pane.id));
    if (opener) tracked.set(pane.id, opener);
  }
  return tracked;
}
