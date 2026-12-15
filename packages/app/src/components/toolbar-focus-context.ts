import { createContext } from 'react';

export const ToolbarFocusContext = createContext<(() => HTMLElement | null) | null>(null);

export function visibleToolbarTrigger(
  group: Element | null,
  action: 'share' | 'download' | 'update',
) {
  return (
    group?.querySelector<HTMLButtonElement>(
      `[data-action="${action}"]:not([inert]) button, [data-more-width] button`,
    ) ?? null
  );
}
