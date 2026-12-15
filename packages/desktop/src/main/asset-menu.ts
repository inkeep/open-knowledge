import { menuLabelForPlatform, NATIVE_MENU_LABELS } from '@inkeep/openknowledge-core';
import type { OkAssetMenuRendererAction } from '@inkeep/openknowledge-core/desktop-bridge';
import type { BrowserWindow, Menu, MenuItemConstructorOptions } from 'electron';
import type { OkDesktopWindowKind } from '../shared/bridge-contract.ts';
import { getLogger } from './desktop-logger.ts';
import { type MenuTranslator, translateEnglish } from './menu-translator.ts';

type AssetMenuKind = 'asset' | 'wiki-link' | 'image';

interface AssetMenuActions {
  readonly reveal: () => void | Promise<void>;
  readonly openInDefault: () => void | Promise<void>;
  readonly copyLink: () => void | Promise<void>;
}

function runAssetMenuAction(name: keyof AssetMenuActions, action: () => void | Promise<void>) {
  const report = (err: unknown) => {
    getLogger('asset-context-menu').warn({ err, action: name }, 'asset menu action failed');
  };
  try {
    void Promise.resolve(action()).catch(report);
  } catch (err) {
    report(err);
  }
}

export function revealMenuLabel(platform: NodeJS.Platform): string {
  return menuLabelForPlatform('revealInFinder', platform);
}

interface BuildAssetMenuTemplateParams {
  readonly kind: AssetMenuKind;
  readonly platform: NodeJS.Platform;
  readonly actions: AssetMenuActions;
  readonly translate?: MenuTranslator;
}

export function buildAssetMenuTemplate(
  params: BuildAssetMenuTemplateParams,
): MenuItemConstructorOptions[] {
  const { platform, actions } = params;
  const translate = params.translate ?? translateEnglish;
  return [
    {
      label: translate(revealMenuLabel(platform)),
      click: () => {
        runAssetMenuAction('reveal', actions.reveal);
      },
    },
    {
      label: translate(NATIVE_MENU_LABELS.openInDefaultApp),
      click: () => {
        runAssetMenuAction('openInDefault', actions.openInDefault);
      },
    },
    { type: 'separator' },
    {
      label: translate(NATIVE_MENU_LABELS.copyLink),
      click: () => {
        runAssetMenuAction('copyLink', actions.copyLink);
      },
    },
  ];
}

interface PopAssetMenuDeps {
  readonly Menu: Pick<typeof Menu, 'buildFromTemplate'>;
  readonly window: BrowserWindow;
}

export function popAssetMenu(
  deps: PopAssetMenuDeps,
  params: BuildAssetMenuTemplateParams,
  onClose?: () => void,
): boolean {
  if (deps.window.isDestroyed()) return false;
  const template = buildAssetMenuTemplate(params);
  const menu = deps.Menu.buildFromTemplate(template);
  menu.popup(
    onClose === undefined ? { window: deps.window } : { window: deps.window, callback: onClose },
  );
  return true;
}

interface ShowAssetMenuParams extends BuildAssetMenuTemplateParams {
  readonly caller: OkDesktopWindowKind | undefined;
}

export function showAssetMenu(
  deps: PopAssetMenuDeps,
  params: ShowAssetMenuParams,
): Promise<OkAssetMenuRendererAction | null> {
  if (params.caller !== 'lone-file') {
    popAssetMenu(deps, params);
    return Promise.resolve(null);
  }
  const { promise, resolve } = Promise.withResolvers<OkAssetMenuRendererAction | null>();
  const actions = { ...params.actions, openInDefault: () => resolve('open-linked-file') };
  if (!popAssetMenu(deps, { ...params, actions }, () => resolve(null))) resolve(null);
  return promise;
}
