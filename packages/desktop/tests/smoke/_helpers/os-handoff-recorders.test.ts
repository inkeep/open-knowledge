import type { ElectronApplication } from '@playwright/test';
import type { BrowserWindow, Menu, MenuItemConstructorOptions } from 'electron';
import { afterEach, expect, test } from 'vitest';
import { showAssetMenu } from '../../../src/main/asset-menu';
import { chooseInPoppedMenu, poppedNativeMenus, recordNativeMenus } from './os-handoff-recorders';

class StandInMenuItem {
  readonly label: string;
  readonly click: () => void;

  constructor(options: MenuItemConstructorOptions) {
    this.label = options.label ?? '';
    this.click = () => (options.click as (() => void) | undefined)?.();
  }
}

class StandInMenu {
  readonly items: StandInMenuItem[];

  constructor(items: StandInMenuItem[]) {
    this.items = items;
  }

  static buildFromTemplate(template: MenuItemConstructorOptions[]): StandInMenu {
    return new StandInMenu(template.map((options) => new StandInMenuItem(options)));
  }

  popup(): void {
    throw new Error('the menu reached the OS instead of the recorder');
  }
}

const mainProcess = {
  evaluate: async (
    fn: (electron: { Menu: typeof StandInMenu }, arg: unknown) => unknown,
    arg?: unknown,
  ) => fn({ Menu: StandInMenu }, arg),
} as unknown as ElectronApplication;

const menuDeps = {
  Menu: StandInMenu as unknown as Pick<typeof Menu, 'buildFromTemplate'>,
  window: { isDestroyed: () => false } as unknown as BrowserWindow,
};

function assetActions(openedInMain: string[]) {
  return {
    reveal: () => {},
    openInDefault: () => {
      openedInMain.push('gear.md');
    },
    copyLink: () => {},
  };
}

afterEach(() => {
  Reflect.deleteProperty(globalThis, '__okPoppedMenus');
});

test('choosing Open in default app in a lone-file window runs the item before the menu closes, so the window is told to open the file', async () => {
  await recordNativeMenus(mainProcess);
  const openedInMain: string[] = [];
  const answer = showAssetMenu(menuDeps, {
    kind: 'wiki-link',
    platform: 'darwin',
    caller: 'lone-file',
    actions: assetActions(openedInMain),
  });

  const popped = await poppedNativeMenus(mainProcess);
  expect(popped).toHaveLength(1);
  expect(popped[0]).toContain('Open in default app');
  await chooseInPoppedMenu(mainProcess, { menu: 0, item: 'Open in default app' });

  await expect(answer).resolves.toBe('open-linked-file');
  expect(openedInMain).toEqual([]);
});

test("choosing Open in default app in a brain window runs main's own open, as the native menu would", async () => {
  await recordNativeMenus(mainProcess);
  const openedInMain: string[] = [];
  const answer = showAssetMenu(menuDeps, {
    kind: 'wiki-link',
    platform: 'darwin',
    caller: 'main',
    actions: assetActions(openedInMain),
  });
  await expect(answer).resolves.toBeNull();

  await chooseInPoppedMenu(mainProcess, { menu: 0, item: 'Open in default app' });

  expect(openedInMain).toEqual(['gear.md']);
});
