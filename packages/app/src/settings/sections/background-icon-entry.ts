import type { BackgroundHostIconPlace } from '@inkeep/openknowledge-core/desktop-bridge';

export const BACKGROUND_ICON_ENTRIES = {
  'menu-bar': 'background.showIconMenuBar',
  tray: 'background.showIconTray',
  none: 'background.keepRunning',
} as const satisfies Record<BackgroundHostIconPlace, string>;

export function backgroundIconEntry(
  place: BackgroundHostIconPlace,
): (typeof BACKGROUND_ICON_ENTRIES)[BackgroundHostIconPlace] {
  return BACKGROUND_ICON_ENTRIES[place];
}
