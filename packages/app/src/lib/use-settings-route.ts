import { linkOptions } from '@tanstack/react-router';
import { use } from 'react';
import { DEVICE_ABOUT_SECTION, SETTINGS_FOLDER_SYNC_SECTION } from '@/cloud-web/settings-sections';
import {
  SettingsPageOpenerContext,
  useSettingsPageOpener,
} from '@/components/settings/settings-page-opener';
import {
  isEditableShortcutTarget,
  matchesKeyboardShortcut,
  type ShortcutEventLike,
} from '@/lib/keyboard-shortcuts';
import { useLocalSingleFileHost } from '@/lib/local-single-file-host';
import { openBrainSettingsPanel } from '@/settings/today/brain-settings-panel-store';
export function cloudFolderSettingsTarget(params: {
  readonly workspace?: string;
  readonly brain?: string;
}) {
  const { workspace, brain } = params;
  if (workspace === undefined || brain === undefined) return null;
  return linkOptions({
    to: '/$workspace/$brain/',
    params: { workspace, brain },
    search: { settings: SETTINGS_FOLDER_SYNC_SECTION },
  });
}

export function useOpenSettings(): (() => void) | null {
  const openPage = useSettingsPageOpener();
  const singleFileHost = useLocalSingleFileHost();
  if (openPage === null) {
    return singleFileHost === 'browser' ? null : () => openBrainSettingsPanel();
  }
  return () => {
    void openPage(null);
  };
}

export function useOpenAboutSettings(): () => void {
  const openPage = use(SettingsPageOpenerContext);
  return () => {
    if (window.okDesktop?.windowKind === 'main' && openPage !== null)
      void openPage(DEVICE_ABOUT_SECTION.id);
    else
      void window.okDesktop?.menu.dispatch({
        kind: 'command',
        command: 'open-settings',
        section: DEVICE_ABOUT_SECTION.id,
      });
  };
}

export function isSettingsShortcut(e: ShortcutEventLike): boolean {
  if (isEditableShortcutTarget(e.target)) return false;
  return matchesKeyboardShortcut(e, 'settings');
}
