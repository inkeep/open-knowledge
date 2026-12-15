import { currentCloudBrainUrl } from '@inkeep/openknowledge-core/cloud-brain-url';
import type { BrowserWindow } from 'electron';
import { afterEach, describe, expect, test, vi } from 'vitest';
import { type AppWindowId, createAppWindowRegistry } from '../app-windows/registry.ts';
import { brainId, CLOUD_SERVER, cloudBrainRef } from '../landing/references.test-helper.ts';
import { translateEnglish } from '../menu-translator.ts';
import { bringWindowToFront } from '../window-manager.ts';
import { createShellWindowStates } from '../window-states/window-states.ts';
import { createCloudFolderDialogs, dialogParentFor } from './folder-dialogs.ts';
import { createShownCloudWindows } from './shown-cloud-windows.ts';

vi.mock('../desktop-logger.ts', () => ({
  getLogger: () => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn() }),
}));

afterEach(() => vi.unstubAllEnvs());

describe('Cloud folder dialog ownership', () => {
  test('each brain owns its picker and upload confirmation', async () => {
    vi.stubEnv('OK_DESKTOP_E2E_SMOKE', '');
    const older = { isDestroyed: () => false } as BrowserWindow;
    const invoking = { isDestroyed: () => false } as BrowserWindow;
    const showOpenDialog = vi.fn(async () => ({ canceled: false, filePaths: ['/synthetic'] }));
    const showMessageBox = vi.fn(async () => ({ response: 0, checkboxChecked: false }));
    const windows = new Map([
      ['older', older],
      ['invoking', invoking],
    ]);
    const dialogs = createCloudFolderDialogs({
      dialog: { showOpenDialog, showMessageBox },
      showWindowFor: (brain) => windows.get(brain) ?? null,
      translate: () => translateEnglish,
    });

    expect(await dialogs.promptFolder({ projectUrl: 'invoking', defaultPath: '/start' })).toBe(
      '/synthetic',
    );
    expect(showOpenDialog).toHaveBeenCalledWith(invoking, {
      title: 'Choose folder',
      properties: ['openDirectory', 'createDirectory', 'showHiddenFiles'],
      defaultPath: '/start',
    });
    expect(
      await dialogs.confirmSeedFolder({
        projectUrl: 'invoking',
        projectName: 'Invoking',
        folder: '/synthetic',
      }),
    ).toBe(true);
    expect(showMessageBox).toHaveBeenCalledWith(
      invoking,
      expect.objectContaining({
        buttons: ['Upload folder', 'Cancel'],
        defaultId: 1,
        cancelId: 1,
      }),
    );

    await dialogs.promptFolder({ projectUrl: 'older' });
    expect(showOpenDialog).toHaveBeenLastCalledWith(older, expect.any(Object));
  });

  test.each(['missing', 'destroyed'])(
    'a %s brain window cancels without using another window',
    async (state) => {
      const destroyed = { isDestroyed: () => true } as BrowserWindow;
      const showOpenDialog = vi.fn(async () => ({ canceled: false, filePaths: ['/synthetic'] }));
      const showMessageBox = vi.fn(async () => ({ response: 0, checkboxChecked: false }));
      const dialogs = createCloudFolderDialogs({
        dialog: { showOpenDialog, showMessageBox },
        showWindowFor: () => (state === 'missing' ? null : destroyed),
        translate: () => translateEnglish,
      });
      expect(await dialogs.promptFolder({ projectUrl: 'invoking' })).toBeNull();
      expect(
        await dialogs.confirmSeedFolder({
          projectUrl: 'invoking',
          projectName: 'Invoking',
          folder: '/synthetic',
        }),
      ).toBe(false);
      expect(showOpenDialog).not.toHaveBeenCalled();
      expect(showMessageBox).not.toHaveBeenCalled();
    },
  );
});

function shellWindow(id: number, options: { minimized?: boolean } = {}) {
  const calls: string[] = [];
  let minimized = options.minimized ?? false;
  return {
    calls,
    id,
    isDestroyed: () => false,
    isMinimized: () => minimized,
    restore: () => {
      minimized = false;
      calls.push('restore');
    },
    show: () => calls.push('show'),
    isFocused: () => false,
    moveTop: () => calls.push('moveTop'),
    focus: () => calls.push('focus'),
    webContents: {
      id: 1000 + id,
      getURL: () => 'ok-app://localhost/',
      isDestroyed: () => false,
      send: () => undefined,
    },
  };
}

function shellRig() {
  vi.stubEnv('OK_DESKTOP_E2E_SMOKE', '');
  const { registry, add } = createAppWindowRegistry<ReturnType<typeof shellWindow>>();
  const states = createShellWindowStates();
  const seam = createShownCloudWindows({
    windowByContents: (webContentsId) => registry.byWebContents(webContentsId),
    view: (window) => states.window(window)?.view,
    noteBrain: () => undefined,
    showing: (brain) => states.showing(brain),
  });
  const showOpenDialog = vi.fn(async () => ({ canceled: false, filePaths: ['/synthetic'] }));
  const showMessageBox = vi.fn(async () => ({ response: 0, checkboxChecked: false }));
  const dialogs = createCloudFolderDialogs({
    dialog: { showOpenDialog, showMessageBox },
    translate: () => translateEnglish,
    showWindowFor: dialogParentFor({
      showing: (brainUrl) => seam.showing(brainUrl),
      bringToFront: (id) => {
        const win = registry.window(id)?.window;
        if (win !== undefined) bringWindowToFront(win, () => undefined);
      },
      windowOf: (id) => registry.window(id)?.window as unknown as BrowserWindow | undefined,
    }),
  });
  const showBrain = (win: ReturnType<typeof shellWindow>, n: number) => {
    add(win, 'main', null);
    states.report(win.id as AppWindowId, {
      view: { kind: 'brain', brain: cloudBrainRef(n), name: `Brain ${n}` },
      toasts: null,
    });
  };
  return { dialogs, showOpenDialog, showBrain };
}

const STORED_BRAIN_ONE = currentCloudBrainUrl(`${CLOUD_SERVER}/projects/${brainId(1)}`);

describe("the window a Cloud brain's folder dialogs attach to", () => {
  test('is the shell window that shows the brain, restored and focused before its picker opens', async () => {
    const rig = shellRig();
    const showing = shellWindow(1, { minimized: true });
    const other = shellWindow(2);
    rig.showBrain(showing, 1);
    rig.showBrain(other, 2);

    expect(await rig.dialogs.promptFolder({ projectUrl: STORED_BRAIN_ONE })).toBe('/synthetic');

    expect(rig.showOpenDialog).toHaveBeenCalledWith(showing, expect.any(Object));
    expect(showing.calls.indexOf('restore')).toBeGreaterThanOrEqual(0);
    expect(showing.calls.indexOf('restore')).toBeLessThan(showing.calls.indexOf('focus'));
    expect(other.calls).toEqual([]);
  });

  test('with no shell window showing the brain, no folder is chosen and no picker opens', async () => {
    const rig = shellRig();
    const other = shellWindow(2);
    rig.showBrain(other, 2);

    expect(await rig.dialogs.promptFolder({ projectUrl: STORED_BRAIN_ONE })).toBeNull();

    expect(rig.showOpenDialog).not.toHaveBeenCalled();
    expect(other.calls).toEqual([]);
  });
});
