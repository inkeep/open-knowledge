import { useEffect, useEffectEvent } from 'react';
import { isOverlayLayerOpen } from '@/lib/overlay-layers';
import { isSettingsShortcut, useOpenSettings } from '@/lib/use-settings-route';

export function SettingsShortcutHandler() {
  const openSettings = useOpenSettings();
  const handleSettingsShortcut = useEffectEvent((e: KeyboardEvent) => {
    if (openSettings === null) return;
    e.preventDefault();
    openSettings();
  });
  useEffect(() => {
    function onKeyDown(e: KeyboardEvent) {
      const target = e.target as { tagName?: string; isContentEditable?: boolean } | null;
      if (
        isSettingsShortcut({
          target,
          metaKey: e.metaKey,
          ctrlKey: e.ctrlKey,
          altKey: e.altKey,
          key: e.key,
        }) &&
        !isOverlayLayerOpen()
      ) {
        handleSettingsShortcut(e);
      }
    }

    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, []);

  return null;
}
