import { matchesPrimaryModifier, type ShortcutPlatform } from '@/lib/keyboard-shortcuts';

let installed: (() => void) | null = null;

function isSaveKey(event: KeyboardEvent): boolean {
  const key = event.key.toLowerCase();
  if (key === 's') return true;
  return event.code === 'KeyS' && !/^[a-z]$/.test(key);
}

export function installBrowserSaveShortcutGuard(platform?: ShortcutPlatform): () => void {
  if (typeof window === 'undefined') return () => {};
  if (installed !== null) return installed;
  const controller = new AbortController();
  window.addEventListener(
    'keydown',
    (event: KeyboardEvent) => {
      if (!matchesPrimaryModifier(event, platform) || event.altKey || event.shiftKey) return;
      if (!isSaveKey(event)) return;
      event.preventDefault();
    },
    { capture: true, signal: controller.signal },
  );
  installed = () => {
    controller.abort();
    installed = null;
  };
  return installed;
}
