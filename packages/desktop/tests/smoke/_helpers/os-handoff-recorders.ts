import { realpathSync } from 'node:fs';
import type { ElectronApplication } from '@playwright/test';
import type { MessageBoxOptions, Menu as NativeMenu, PopupOptions } from 'electron';
import { expect } from './smoke-test';

export interface RecordedNativeDialog {
  readonly kind: 'message-box' | 'error-box';
  readonly title: string;
  readonly detail: string;
}

interface PoppedNativeMenu {
  readonly menu: NativeMenu;
  readonly onClose: (() => void) | undefined;
}

export async function recordOpenedPaths(app: ElectronApplication): Promise<void> {
  const installed = await app.evaluate(({ shell }) => {
    const store = globalThis as unknown as { __okOpenedPaths?: string[] };
    store.__okOpenedPaths = [];
    const open = (path: string) => {
      store.__okOpenedPaths?.push(path);
      return Promise.resolve('');
    };
    shell.openPath = open;
    return shell.openPath === open;
  });
  expect(installed, 'shell.openPath could not be replaced in main').toBe(true);
}

export function openedPaths(app: ElectronApplication): Promise<string[]> {
  return app.evaluate(
    () => (globalThis as unknown as { __okOpenedPaths?: string[] }).__okOpenedPaths ?? [],
  );
}

export async function openedFiles(app: ElectronApplication): Promise<string[]> {
  return (await openedPaths(app)).map((path) => realpathSync.native(path));
}

export async function recordNativeDialogs(app: ElectronApplication): Promise<void> {
  const installed = await app.evaluate(({ dialog }) => {
    const store = globalThis as unknown as { __okNativeDialogs?: RecordedNativeDialog[] };
    store.__okNativeDialogs = [];
    const showMessageBox = (...args: unknown[]) => {
      const options = (args.length > 1 ? args[1] : args[0]) as MessageBoxOptions;
      store.__okNativeDialogs?.push({
        kind: 'message-box',
        title: options.title || options.message,
        detail: options.detail ?? '',
      });
      const cancelButton = (options.buttons ?? []).findIndex((label) =>
        /^(cancel|no)$/i.test(label),
      );
      const response = options.cancelId ?? (cancelButton === -1 ? 0 : cancelButton);
      return Promise.resolve({ response, checkboxChecked: false });
    };
    const showErrorBox = (title: string, content: string) => {
      store.__okNativeDialogs?.push({ kind: 'error-box', title, detail: content });
    };
    dialog.showMessageBox = showMessageBox;
    dialog.showErrorBox = showErrorBox;
    return dialog.showMessageBox === showMessageBox && dialog.showErrorBox === showErrorBox;
  });
  expect(installed, 'the native dialogs could not be replaced in main').toBe(true);
}

export function nativeDialogsShown(app: ElectronApplication): Promise<RecordedNativeDialog[]> {
  return app.evaluate(
    () =>
      (globalThis as unknown as { __okNativeDialogs?: RecordedNativeDialog[] }).__okNativeDialogs ??
      [],
  );
}

export async function recordNativeDialogsSeenByARefusal(
  app: ElectronApplication,
  notMarkdown: string,
  options: { readonly timeout: number },
): Promise<number> {
  await recordNativeDialogs(app);
  await app.evaluate(({ app: electronApp }, file) => {
    electronApp.emit('open-file', { preventDefault() {} }, file);
  }, notMarkdown);
  await expect
    .poll(async () => (await nativeDialogsShown(app)).map((shown) => shown.title), {
      timeout: options.timeout,
      message:
        'main recorded no dialog for a file that is not Markdown, so the dialog recorder cannot vouch for an absence',
    })
    .toContain('Cannot open this file');
  return (await nativeDialogsShown(app)).length;
}

export async function recordNativeMenus(app: ElectronApplication): Promise<void> {
  const installed = await app.evaluate(({ Menu }) => {
    const store = globalThis as unknown as { __okPoppedMenus?: PoppedNativeMenu[] };
    store.__okPoppedMenus = [];
    const popup = function recordPopup(this: InstanceType<typeof Menu>, options?: PopupOptions) {
      store.__okPoppedMenus?.push({ menu: this, onClose: options?.callback });
    };
    Menu.prototype.popup = popup;
    return Menu.prototype.popup === popup;
  });
  expect(installed, 'Menu.prototype.popup could not be replaced in main').toBe(true);
}

export function poppedNativeMenus(app: ElectronApplication): Promise<string[][]> {
  return app.evaluate(() =>
    ((globalThis as unknown as { __okPoppedMenus?: PoppedNativeMenu[] }).__okPoppedMenus ?? []).map(
      ({ menu }) => menu.items.map((item) => item.label),
    ),
  );
}

export async function chooseInPoppedMenu(
  app: ElectronApplication,
  choice: { readonly menu: number; readonly item: string },
): Promise<void> {
  const outcome = await app.evaluate((_electron, { menu, item }) => {
    const popped = (globalThis as unknown as { __okPoppedMenus?: PoppedNativeMenu[] })
      .__okPoppedMenus?.[menu];
    if (popped === undefined) return 'no menu was popped at that position';
    const chosen = popped.menu.items.find((candidate) => candidate.label === item);
    if (chosen === undefined) return 'the menu has no item with that label';
    chosen.click();
    popped.onClose?.();
    return 'chosen';
  }, choice);
  expect(outcome, `choosing "${choice.item}" in popped menu ${choice.menu}`).toBe('chosen');
}
