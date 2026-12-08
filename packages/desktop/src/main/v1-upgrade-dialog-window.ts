import type { SettingsSurfaceDeps } from './settings-surface.ts';

export interface V1UpgradeDialogWindow {
  isMinimized(): boolean;
  restore(): void;
  focus(): void;
}

export interface OpenedProjectsWindow {
  webContents: { once(event: 'did-finish-load', listener: () => void): void };
}

export interface V1UpgradeDialogWindowDeps<
  TWindow extends V1UpgradeDialogWindow,
  TOpened extends OpenedProjectsWindow,
> extends SettingsSurfaceDeps<TWindow> {
  openNavigator: () => TOpened;
}

export function deliverToV1UpgradeDialogWindow<
  TWindow extends V1UpgradeDialogWindow,
  TOpened extends OpenedProjectsWindow,
>(
  deps: V1UpgradeDialogWindowDeps<TWindow, TOpened>,
  deliver: (win: TWindow | TOpened) => void,
): void {
  const runsApp = (win: TWindow): boolean => deps.kindOf(win) !== 'other';
  const focused = deps.getFocusedWindow();
  if (focused !== null && runsApp(focused)) {
    deliver(focused);
    return;
  }
  const firstAppWindow = deps.getAllWindows().find(runsApp);
  if (firstAppWindow === undefined) {
    const projects = deps.openNavigator();
    projects.webContents.once('did-finish-load', () => deliver(projects));
    return;
  }
  if (firstAppWindow.isMinimized()) firstAppWindow.restore();
  firstAppWindow.focus();
  deliver(firstAppWindow);
}
