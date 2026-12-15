import type { OkSettingsSection } from '@inkeep/openknowledge-core/desktop-bridge';
import { createContext, use } from 'react';

export const SettingsPageOpenerContext = createContext<
  ((section: OkSettingsSection | null) => Promise<void>) | null
>(null);

export function useSettingsPageOpener() {
  const openPage = use(SettingsPageOpenerContext);
  const desktop = window.okDesktop;
  if (desktop && (desktop.windowKind === 'note' || desktop.windowKind === 'lone-file')) {
    return (section: OkSettingsSection | null) =>
      desktop.menu.dispatch({
        kind: 'command',
        command: 'open-settings',
        ...(section === null ? {} : { section }),
      });
  }
  return openPage;
}
