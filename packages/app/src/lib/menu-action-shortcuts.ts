import type { OkMenuAction } from './desktop-bridge-types';
import { type KeyboardShortcutId, matchesRendererShortcut } from './keyboard-shortcuts';
import { emitLocalMenuAction } from './local-menu-action-bus';
import { isOverlayLayerOpen } from './overlay-layers';
import { getViewMenuState } from './view-menu-state-store';

const MENU_ACTION_SHORTCUTS: readonly {
  readonly shortcut: KeyboardShortcutId;
  readonly action: OkMenuAction;
}[] = [{ shortcut: 'toggle-show-hidden-files', action: 'toggle-show-hidden-files' }];

export function installMenuActionShortcuts(target: Window): () => void {
  const hasNativeMenu = target.okDesktop != null;
  const onKeyDown = (event: KeyboardEvent) => {
    const bound = MENU_ACTION_SHORTCUTS.find(({ shortcut }) =>
      matchesRendererShortcut(event, shortcut, hasNativeMenu),
    );
    if (bound === undefined || !getViewMenuState().canChangeShowHiddenFiles) return;
    if (isOverlayLayerOpen()) return;
    event.preventDefault();
    emitLocalMenuAction(bound.action);
  };
  target.addEventListener('keydown', onKeyDown);
  return () => target.removeEventListener('keydown', onKeyDown);
}
