import type { BrowserWindow, WebContents } from 'electron';
import type { MenuDispatchRole } from '../shared/ipc-channels.ts';
import type { WindowReload } from './window-reload.ts';
import type { WindowZoom } from './window-zoom.ts';

export interface MenuDispatchRoleDeps {
  quit(): void;
  showAboutPanel(): void;
  resolveWindow(sender: WebContents): BrowserWindow | null;
  reload(win: BrowserWindow, reload: WindowReload): void;
  zoom(win: BrowserWindow, zoom: WindowZoom): void;
  readonly devToolsAllowed: boolean;
}

export function applyMenuDispatchRole(
  role: MenuDispatchRole,
  sender: WebContents,
  deps: MenuDispatchRoleDeps,
): void {
  if (role === 'quit') {
    deps.quit();
    return;
  }
  if (role === 'about') {
    deps.showAboutPanel();
    return;
  }
  const win = deps.resolveWindow(sender);
  if (!win || win.isDestroyed()) return;
  const wc = win.webContents;
  switch (role) {
    case 'undo':
      wc.undo();
      return;
    case 'redo':
      wc.redo();
      return;
    case 'cut':
      wc.cut();
      return;
    case 'copy':
      wc.copy();
      return;
    case 'paste':
      wc.paste();
      return;
    case 'selectAll':
      wc.selectAll();
      return;
    case 'reload':
      deps.reload(win, 'reload');
      return;
    case 'forceReload':
      deps.reload(win, 'reload-ignoring-cache');
      return;
    case 'toggleDevTools':
      if (deps.devToolsAllowed) {
        wc.toggleDevTools();
      }
      return;
    case 'resetZoom':
    case 'zoomIn':
    case 'zoomOut':
      deps.zoom(win, role);
      return;
    case 'toggleFullScreen':
      win.setFullScreen(!win.isFullScreen());
      return;
    case 'minimize':
      win.minimize();
      return;
    case 'close':
      win.close();
      return;
    default:
      role satisfies never;
  }
}
