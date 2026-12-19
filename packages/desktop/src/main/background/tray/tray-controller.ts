import {
  type BackgroundHostPaths,
  type ControlClient,
  type LaunchLimitCause,
  type MenuAction,
  type MenuHost,
  type MenuIcon,
  type MenuLayout,
  type MenuLayoutView,
  type MenuTone,
  menuLayout,
} from '@inkeep/openknowledge-core/server';
import type { MenuItemConstructorOptions } from 'electron';
import { type TrayIconFiles, trayIconFiles } from './icons/select.ts';
import { trayMenuTemplate } from './menu-template.ts';
import {
  type MenuLog,
  parseMenuView,
  trayLinkArgs,
  trayMenuHost,
  trayReportBugLink,
  traySettingsLink,
  traySignInLink,
} from './tray-view.ts';

export interface TrayHandle<Menu, Image> {
  setImage(image: Image): void;
  setToolTip(text: string): void;
  setContextMenu(menu: Menu | null): void;
  popUpContextMenu(menu: Menu): void;
  on(event: 'click' | 'right-click', listener: () => void): void;
  destroy(): void;
}

type TrayImage = NonNullable<MenuItemConstructorOptions['icon']>;

interface TrayElectron<Menu, Image extends TrayImage> {
  readonly createTray: (image: Image | null) => TrayHandle<Menu, Image>;
  readonly buildMenu: (template: MenuItemConstructorOptions[]) => Menu;
  readonly loadIcon: (files: TrayIconFiles) => Image | null;
  readonly menuIcon: (icon: MenuIcon, tone: MenuTone | null, darkMenu: boolean) => Image | null;
}

interface TrayFacts {
  readonly newerHost: boolean;
  readonly unverified: boolean;
  readonly launchLimit: LaunchLimitCause | null;
}

export interface TrayControllerDeps<Menu, Image extends TrayImage> {
  readonly platform: 'win32' | 'linux';
  readonly productName: string;
  readonly cliCommandName?: string;
  readonly protocolScheme: string;
  readonly paths: BackgroundHostPaths;
  readonly electron: TrayElectron<Menu, Image>;
  readonly facts: () => TrayFacts;
  readonly control: () => Pick<ControlClient, 'request'> | null;
  readonly darkTaskbar: () => boolean;
  readonly darkMenu: () => boolean;
  readonly now: () => number;
  readonly every: (ms: number, run: () => void) => void;
  readonly openApp: (args: string[]) => void;
  readonly copy: (text: string) => void;
  readonly revealLog: (path: string) => void;
  readonly tryAgain: () => void;
  readonly reopen: () => void;
  readonly quit: () => void;
  readonly log: MenuLog;
}

export interface TrayController {
  readonly show: () => void;
  readonly recreate: () => void;
  readonly hostEvent: () => void;
  readonly render: () => void;
  readonly refresh: (menuOpen: boolean) => Promise<void>;
  readonly disconnected: () => void;
}

const AGE_RENDER_MS = 60_000;

export function createTrayController<Menu, Image extends TrayImage>(
  deps: TrayControllerDeps<Menu, Image>,
): TrayController {
  let tray: TrayHandle<Menu, Image> | null = null;
  let shownIcon: string | null = null;
  let shownMenu: string | null = null;
  let view: MenuLayoutView | null = null;
  let ageing = false;

  const host = (): MenuHost => trayMenuHost({ ...deps.facts(), view });

  const layout = (): MenuLayout => {
    const current = host();
    return menuLayout(current, {
      product: deps.productName,
      cliCommand: deps.cliCommandName,
      platform: deps.platform,
      logPath: deps.paths.logPath,
      now: deps.now(),
    });
  };

  const openLink = (link: string) => {
    const args = trayLinkArgs(link, deps.protocolScheme);
    if (args === null)
      return deps.log(
        { scheme: deps.protocolScheme },
        'tray refused a host link outside the app scheme open route',
      );
    deps.openApp(args);
  };

  const remove = () => {
    tray?.destroy();
    tray = null;
    shownIcon = null;
    shownMenu = null;
  };

  const perform = (action: MenuAction): void => {
    switch (action.kind) {
      case 'open-link':
        openLink(action.link);
        break;
      case 'open-app':
        deps.openApp([]);
        break;
      case 'sign-in':
        openLink(traySignInLink(deps.protocolScheme));
        break;
      case 'open-settings':
        openLink(traySettingsLink(deps.protocolScheme, action.section));
        break;
      case 'try-again':
        deps.tryAgain();
        render();
        break;
      case 'show-log':
        deps.revealLog(action.path);
        break;
      case 'report-problem':
        openLink(trayReportBugLink(deps.protocolScheme));
        break;
      case 'reopen-client':
        deps.reopen();
        break;
      case 'copy':
        deps.copy(action.text);
        break;
      case 'quit':
        deps.quit();
        break;
      default:
        action satisfies never;
    }
  };

  const menu = (current: MenuLayout, darkMenu: boolean): Menu =>
    deps.electron.buildMenu(
      trayMenuTemplate(current, perform, (icon, tone) =>
        deps.electron.menuIcon(icon, tone, darkMenu),
      ),
    );

  const showIcon = (handle: TrayHandle<Menu, Image>, current: MenuLayout) => {
    const files = trayIconFiles(current.glyph, deps.platform, deps.darkTaskbar());
    if (files.file === shownIcon) return;
    const image = deps.electron.loadIcon(files);
    if (image === null) return;
    handle.setImage(image);
    shownIcon = files.file;
  };

  function render(): void {
    const handle = tray;
    if (handle === null) return;
    const current = layout();
    if (deps.platform === 'linux') {
      const darkMenu = deps.darkMenu();
      const shown = JSON.stringify(
        { darkMenu, items: current.items, submenus: current.submenus },
        (key, value: unknown) => (key === 'lastSeen' || key === 'pid' ? undefined : value),
      );
      if (shown !== shownMenu) {
        handle.setContextMenu(menu(current, darkMenu));
        shownMenu = shown;
      }
    }
    handle.setToolTip(current.accessibilityLabel);
    showIcon(handle, current);
  }

  const refresh = async (menuOpen: boolean): Promise<void> => {
    const client = deps.control();
    if (client === null) return;
    try {
      const raw = await client.request('menu-view', menuOpen ? { menuOpen: true } : {});
      if (deps.control() !== client) return;
      view = parseMenuView(raw, deps.log);
    } catch (err) {
      deps.log({ err }, 'tray status refresh failed');
    }
    render();
  };

  const popUp = () => {
    const handle = tray;
    if (handle === null) return;
    void refresh(true);
    handle.popUpContextMenu(menu(layout(), deps.darkMenu()));
  };

  const show = () => {
    if (tray !== null) return;
    const first = trayIconFiles(layout().glyph, deps.platform, deps.darkTaskbar());
    const image = deps.electron.loadIcon(first);
    try {
      tray = deps.electron.createTray(image);
    } catch (err) {
      deps.log(
        { err },
        'no system tray is available; the background process keeps running without one',
      );
      return;
    }
    if (image !== null) shownIcon = first.file;
    tray.on('click', () => deps.openApp([]));
    if (deps.platform === 'win32') tray.on('right-click', popUp);
    else if (!ageing) {
      ageing = true;
      deps.every(AGE_RENDER_MS, render);
    }
    render();
  };

  return {
    show,
    recreate: () => {
      if (tray === null) return;
      remove();
      show();
    },
    hostEvent: () => void refresh(false),
    render,
    refresh,
    disconnected: () => {
      view = null;
      render();
    },
  };
}
