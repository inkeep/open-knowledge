const SESSION_TABS_HOST_ATTRIBUTE = 'data-session-tabs-host';

export function markSessionTabsHost(element: HTMLElement): void {
  element.setAttribute(SESSION_TABS_HOST_ATTRIBUTE, '');
}

export function sessionTabsHostHasFocus(): boolean {
  return document.activeElement?.closest(`[${SESSION_TABS_HOST_ATTRIBUTE}]`) != null;
}
