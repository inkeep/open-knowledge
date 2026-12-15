import { describe, expect, test } from 'vitest';
import { clickMenuItemInMain, focusWindowInMain, type MenuClickMain } from './app-menu';

interface StandInItem {
  readonly label: string;
  readonly accelerator?: string;
  readonly enabled: boolean;
  readonly submenu?: { readonly items: readonly StandInItem[] };
  readonly click: () => void;
}

function standInMain(options: {
  readonly focusedId: number | null;
  readonly targetId: number | null;
  readonly items: (calls: string[]) => readonly StandInItem[];
}): { readonly main: MenuClickMain; readonly calls: string[] } {
  const calls: string[] = [];
  const target =
    options.targetId === null
      ? null
      : {
          id: options.targetId,
          show: () => calls.push('window.show'),
          focus: () => calls.push('window.focus'),
        };
  const items = options.items(calls);
  const main = {
    app: { focus: (focus: { steal: boolean }) => calls.push(`app.focus steal=${focus.steal}`) },
    BrowserWindow: {
      fromId: (id: number) => (target !== null && target.id === id ? target : null),
      getFocusedWindow: () => (options.focusedId === null ? null : { id: options.focusedId }),
    },
    Menu: { getApplicationMenu: () => ({ items }) },
  };
  return { main: main as unknown as MenuClickMain, calls };
}

function terminalMenu(calls: string[]): readonly StandInItem[] {
  const item = (label: string, enabled: boolean, accelerator?: string): StandInItem => ({
    label,
    accelerator,
    enabled,
    click: () => calls.push(`click ${label}`),
  });
  return [
    item('File', true),
    {
      ...item('Terminal', true),
      submenu: {
        items: [item('New Terminal', true, 'CmdOrCtrl+T'), item('Kill Terminal', false)],
      },
    },
  ];
}

describe('clickMenuItemInMain', () => {
  test('makes the app active and focuses its window, clicking nothing, while no window of the app has focus', () => {
    const { main, calls } = standInMain({ focusedId: null, targetId: 2, items: terminalMenu });

    expect(
      clickMenuItemInMain(main, { label: 'New Terminal', accelerator: null, windowId: 2 }),
    ).toBe('focusing');
    expect(calls).toEqual(['app.focus steal=true', 'window.show', 'window.focus']);
  });

  test('takes focus back, clicking nothing, while another window of the app has it', () => {
    const { main, calls } = standInMain({ focusedId: 1, targetId: 2, items: terminalMenu });

    expect(
      clickMenuItemInMain(main, { label: 'New Terminal', accelerator: null, windowId: 2 }),
    ).toBe('focusing');
    expect(calls).toEqual(['app.focus steal=true', 'window.show', 'window.focus']);
  });

  test('clicks the item it finds by label or accelerator in a submenu once its window has focus', () => {
    const byLabel = standInMain({ focusedId: 2, targetId: 2, items: terminalMenu });
    expect(
      clickMenuItemInMain(byLabel.main, { label: 'New Terminal', accelerator: null, windowId: 2 }),
    ).toBe('clicked');
    expect(byLabel.calls).toEqual(['click New Terminal']);

    const byAccelerator = standInMain({ focusedId: 2, targetId: 2, items: terminalMenu });
    expect(
      clickMenuItemInMain(byAccelerator.main, {
        label: null,
        accelerator: 'CmdOrCtrl+T',
        windowId: 2,
      }),
    ).toBe('clicked');
    expect(byAccelerator.calls).toEqual(['click New Terminal']);
  });

  test('clicks neither a disabled item nor one the menu does not have, and says which', () => {
    const disabled = standInMain({ focusedId: 2, targetId: 2, items: terminalMenu });
    expect(
      clickMenuItemInMain(disabled.main, {
        label: 'Kill Terminal',
        accelerator: null,
        windowId: 2,
      }),
    ).toBe('disabled');

    const missing = standInMain({ focusedId: 2, targetId: 2, items: terminalMenu });
    expect(
      clickMenuItemInMain(missing.main, { label: 'Close Tab', accelerator: null, windowId: 2 }),
    ).toBe('missing');
    expect([...disabled.calls, ...missing.calls]).toEqual([]);
  });

  test('touches nothing once its window has closed', () => {
    const { main, calls } = standInMain({ focusedId: 1, targetId: null, items: terminalMenu });

    expect(
      clickMenuItemInMain(main, { label: 'New Terminal', accelerator: null, windowId: 2 }),
    ).toBe('window-closed');
    expect(calls).toEqual([]);
  });
});

describe('focusWindowInMain', () => {
  test('makes the app active and focuses the window while it lacks focus', () => {
    const { main, calls } = standInMain({ focusedId: null, targetId: 2, items: terminalMenu });

    expect(focusWindowInMain(main, 2)).toBe('focusing');
    expect(calls).toEqual(['app.focus steal=true', 'window.show', 'window.focus']);
  });

  test('says the window is focused, and does nothing, once it has focus', () => {
    const { main, calls } = standInMain({ focusedId: 2, targetId: 2, items: terminalMenu });

    expect(focusWindowInMain(main, 2)).toBe('focused');
    expect(calls).toEqual([]);
  });

  test('touches nothing once the window has closed', () => {
    const { main, calls } = standInMain({ focusedId: null, targetId: null, items: terminalMenu });

    expect(focusWindowInMain(main, 2)).toBe('window-closed');
    expect(calls).toEqual([]);
  });
});
